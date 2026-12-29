// Installing the pinned dsh from the lockfile's tarballs, without npm ci: what setup and update do by default
// (install-dsh.ts installDsh), into the same partial folder, which then goes through the same checks as an install npm
// made. npm ci takes five to six minutes on Windows for the pin's 39,000 files, nearly all of it npm's own work per file
// rather than writing them; this takes well under a minute for the same tree (the CHANGELOG has the figures).
//
// It makes the tree npm ci --ignore-scripts would make, by asking npm itself wherever npm decides something, from the
// npm that ships beside the private Node:
// - what to install, and where: npm's own Arborist builds the tree from the lockfile as `npm ci` does (buildIdealTree,
//   offline, so it can only read the lockfile), and that decides the packages left out on this system: the optional
//   ones whose os, cpu, libc or engines do not fit, and what only they need (on Linux x64, @img/sharp-wasm32 and
//   @emnapi/runtime, needed only by sharp's WebAssembly builds). Nothing is listed here by hand.
// - npm's settings: read with npm's own config loader (@npmcli/config), as npm ci would read them, from the same
//   places (npm's builtin npmrc, the global and user npmrc, npm_config_* in the environment). Any setting this installer
//   does not follow (a registry other than npm's, a CA, strict-ssl off, auth, os/cpu/libc, omit, an install strategy,
//   anything it does not know) makes setup use npm ci instead, saying which setting (never its value).
// - the .bin links: npm's own bin-links, called as npm's Arborist calls it, in its order.
//
// What it does itself, as pacote and node-tar do it (their sources checked at npm 11.19, the pinned Node's):
// - each tarball comes from the lockfile's `resolved` address, which must be https://registry.npmjs.org/; a redirect
//   is followed only to another address there. Its sha512 is checked against the lockfile's `integrity` before any
//   byte of it is used: as it downloads, before it is kept in the cache, and again each time it is read from there.
//   A tarball whose sha512 differs stops the install, with no fallback: it may mean the package was tampered with.
// - unpacking: the first part of each path stripped (`package/`); only files are written (pacote drops links, and
//   folders are made only as files need them); a `.gitignore` becomes `.npmignore` unless an `.npmignore` came first
//   (pacote's rule); `.` parts of a path are resolved away; each file's mode is its mode in the tarball with 0o666
//   added, less the process's umask, as node-tar opens it for pacote (so the executable bits match npm's on Linux and
//   macOS); its modification time is when it was written (pacote's noMtime).
// - what it refuses, where npm would warn and skip or fix the path up (none of it is in a sound package, and the pin
//   gate proves the pin has none, for every system npm installs it on): a path that starts with `/`, a drive, `..`, an
//   empty part, a backslash, a control character (a newline included, which would break the list of the install's
//   files); a path twice in one tarball, unless both are alike; a header whose checksum is wrong, an entry type it does not know, an entry
//   that is not written but has a size (node-tar and this reading could then disagree on where the next entry is); on
//   Windows a name Windows cannot hold (a reserved name such as CON or NUL, a trailing dot or space, a character such
//   as `:` or `*`) or one with `~<digit>` (which could be an existing folder's 8.3 short name); on Windows and macOS,
//   two paths that differ only by case or Unicode form; a path given by two packages, or a file of one package where
//   another is placed; a lockfile entry that is a link, bundled, or has no sha512 or no registry address. A refusal
//   says to report it, and that FIELDBOOK_DSH_INSTALLER=npm installs with npm ci meanwhile.
// - writing: only inside the partial folder, which it checks is a folder and not a link, and which nothing but this
//   writes into: every file is created new (O_EXCL), so nothing already there, a link included, is ever opened or
//   followed. Long paths on Windows go through Node, which passes them on with the \\?\ prefix.
//
// - downloads: 16 at once, each ended where it waits 30 s for anything, takes 10 minutes in all, or passes its own
//   content-length (or 512 MB); tried again three times. Memory: four tarballs checked at a time, then each written
//   uncompressed once, to every place the lockfile puts it, with at most 768 MB of uncompressed tar held.
//
// The tarballs are kept in Fieldbook's cache folder (TARBALLS), by their sha512, written under a temporary name and
// renamed only once checked, so a stopped download leaves nothing under a name that is read. A cache folder that is a
// link is not used (npm ci does the install). After an install the cache keeps only this pin's tarballs for this
// system, removing nothing that is not a tarball or a download of its own. uninstall removes it.
//
// Where it cannot run (npm's settings, a proxy it cannot use, npm's modules missing, the download failing) before it
// has written any of the packages' files, it says why and the caller runs npm ci in the same folder (NpmFallback).
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { Agent, request } from 'node:https'
import { createRequire } from 'node:module'
import { dirname, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { makeOwnFolder } from '@fieldbook/shared'

/** The tarball cache's folder, in Fieldbook's cache folder. */
export const TARBALLS = 'dsh-tarballs'

/** The only registry tarballs come from: the one the lockfile names, npm's default. */
export const REGISTRY = 'https://registry.npmjs.org/'

/** npm ci's flags, as install-dsh.ts runs it; the config is read with the same, as npm ci would read it. */
export function npmCiArgs(cacheDir: string): string[] {
  return ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--prefer-offline', '--cache', cacheDir, '--loglevel', 'warn']
}

/**
 * This installer cannot do the install, and has written none of the packages' files: npm ci may do it in the same
 * folder. The message says why, for the person and the log.
 */
export class NpmFallback extends Error {
  override name = 'NpmFallback'
}

/**
 * The install is refused: a tarball whose sha512 is not the lockfile's (`integrity`), which may mean tampering, or
 * something in the lockfile or a tarball this installer does not take. Never a reason to use npm instead.
 */
export class TarballRefused extends Error {
  override name = 'TarballRefused'
  readonly integrity: boolean

  constructor(message: string, integrity = false) {
    super(message)
    this.integrity = integrity
  }
}

/** A response, as the downloads read it: https.request's, or a test's. */
export interface Response extends AsyncIterable<Buffer> {
  readonly statusCode?: number | undefined
  readonly headers: IncomingHttpHeaders
  resume(): unknown
  destroy(error?: Error): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

/** Start a GET of `url`, ending it when `signal` aborts. */
export type Get = (url: string, signal: AbortSignal) => Promise<Response>

/** The system the optional packages are judged for: npm's os, cpu and libc (tests give others). */
export interface Target {
  readonly os?: string
  readonly cpu?: string
  readonly libc?: string
}

export interface TarballInstallOptions {
  /** The partial folder, holding the pin's package.json and package-lock.json and nothing else. */
  readonly folder: string
  /** Fieldbook's cache folder: the tarballs are kept in TARBALLS there; npm's in `npm` (the --cache npm ci gets). */
  readonly cacheDir: string
  /** The private Node, beside which its npm is. */
  readonly nodePath: string
  readonly env: NodeJS.ProcessEnv
  /** A line for the log. */
  readonly onOutput: (line: string) => void
  /** Each part done, for the log with its time (install-dsh.ts took). */
  readonly took: (what: string) => void
  readonly signal?: AbortSignal
  /** The system to judge the optional packages for, where it is not this one (tests). */
  readonly target?: Target
  /** How a tarball is fetched (tests); https.request through npm's proxy, if any, otherwise. */
  readonly get?: Get
  /** Downloads at once. */
  readonly jobs?: number
  /** How long a download may wait for the server, or for its next bytes, before it is ended and tried again. */
  readonly timeoutMs?: number
  /** How long a download may take in all before it is ended and tried again. */
  readonly deadlineMs?: number
  /** Tries after the first, for a download that fails in a way that may pass. */
  readonly retries?: number
  /** The wait before the first retry; doubled before each next one. */
  readonly backoffMs?: number
}

/** What the install did, for the log and setup's words. */
export interface TarballInstallResult {
  readonly packages: number
  readonly leftOut: number
  readonly downloaded: number
  readonly downloadedBytes: number
  readonly fromCache: number
  readonly files: number
}

// ---------------------------------------------------------------------------------------------------------------------
// npm's own modules, beside the private Node.

interface ConfigLayer {
  readonly data: Record<string, unknown>
  readonly source: string
  readonly loadError?: (Error & { code?: string }) | null
}

interface NpmConfig {
  load(): Promise<void>
  readonly flat: Record<string, unknown>
  readonly data: Map<string, ConfigLayer>
}

/** A node of Arborist's tree: what is used of it. */
export interface TreeNode {
  readonly location: string
  readonly path: string
  readonly depth: number
  readonly isRoot: boolean
  readonly isLink: boolean
  readonly inert?: boolean
  readonly inBundle: boolean
  readonly resolved: string | null
  readonly integrity: string | null
  readonly package: Record<string, unknown>
  shouldOmit?(omit: Set<string>): boolean
}

interface BinLinks {
  (options: { readonly pkg: Record<string, unknown>; readonly path: string; readonly top: boolean; readonly force: boolean; readonly global: boolean }): Promise<unknown>
  resetSeen(): void
}

interface NpmModules {
  readonly root: string
  readonly cli: string
  readonly version: string
  readonly Config: new (options: Record<string, unknown>) => NpmConfig
  readonly definitions: Record<string, unknown>
  readonly flatten: unknown
  readonly nerfDarts: unknown
  readonly shorthands: unknown
  readonly Arborist: new (options: Record<string, unknown>) => { buildIdealTree(): Promise<unknown>; readonly idealTree: { readonly inventory: Map<string, TreeNode> } }
  readonly binLinks: BinLinks
  readonly localeCompare: (one: string, other: string) => number
}

/** npm's folder beside a Node as nodejs.org ships it: lib/node_modules/npm, or on Windows node_modules\npm. */
export function npmRootOf(nodePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return win32.join(win32.dirname(nodePath), 'node_modules', 'npm')
  return join(dirname(dirname(nodePath)), 'lib', 'node_modules', 'npm')
}

/** npm's modules this installer uses, from the npm beside the private Node. @throws NpmFallback where one is missing. */
function loadNpm(nodePath: string): NpmModules {
  const root = npmRootOf(nodePath)
  try {
    const load = createRequire(join(root, 'package.json'))
    const definitions = load('@npmcli/config/lib/definitions') as { definitions: Record<string, unknown>; flatten: unknown; nerfDarts: unknown; shorthands: unknown }
    const compare = load('@isaacs/string-locale-compare') as (locale: string) => (one: string, other: string) => number
    return {
      root,
      cli: join(root, 'bin', 'npm-cli.js'),
      version: String((load('./package.json') as { version?: unknown }).version),
      Config: load('@npmcli/config') as NpmModules['Config'],
      definitions: definitions.definitions,
      flatten: definitions.flatten,
      nerfDarts: definitions.nerfDarts,
      shorthands: definitions.shorthands,
      Arborist: load('@npmcli/arborist') as NpmModules['Arborist'],
      binLinks: load('bin-links') as BinLinks,
      localeCompare: compare('en'),
    }
  } catch (error) {
    throw new NpmFallback(`npm's own modules could not be loaded from ${root} (${message(error)})`)
  }
}

/** The private Node's version, system and processor, as npm would judge the packages by (it runs on that Node). */
async function nodeFacts(nodePath: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ version: string; platform: string; arch: string }> {
  const said = await new Promise<string>((resolve, reject) => {
    const child = spawn(nodePath, ['-p', 'process.version + " " + process.platform + " " + process.arch'], { env: { PATH: env['PATH'] ?? '', SystemRoot: env['SystemRoot'] ?? '' }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, ...(signal === undefined ? {} : { signal }) })
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    child.once('error', reject)
    child.once('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`it ended with ${String(code)}`))))
  }).catch((error: unknown) => {
    if (signal?.aborted === true) throw error
    throw new NpmFallback(`the private Node could not be asked its version (${message(error)})`)
  })
  const [version, platform, arch] = said.split(' ')
  if (version === undefined || platform === undefined || arch === undefined) throw new NpmFallback(`the private Node said ${JSON.stringify(said)} for its version`)
  return { version, platform, arch }
}

// ---------------------------------------------------------------------------------------------------------------------
// npm's settings.

/**
 * Settings that change nothing this installer does, or that it follows itself: how npm prints, what it saves, where
 * its own files are, its network tuning (the downloads here have their own), and the proxy (followed, as npm does).
 * And a few that no npm ci of the pin reads, but old or other tools left in many npmrc files:
 * - `python` and `msvs_version` (windows-build-tools wrote them): node-gyp's, and no install script runs here;
 * - `unsafe-perm`: how npm 6 ran install scripts as root; npm 7 and later do not read it, and none runs here;
 * - `metrics-registry`: where npm 6 sent its usage metrics; npm 7 and later do not read it.
 */
const SETTINGS_IGNORED = new Set([
  'access', 'audit', 'audit-level', 'browser', 'cache', 'cache-max', 'cache-min', 'call', 'color', 'commit-hooks', 'depth', 'description', 'diff',
  'diff-dst-prefix', 'diff-ignore-all-space', 'diff-name-only', 'diff-no-prefix', 'diff-src-prefix', 'diff-text', 'diff-unified', 'editor',
  'email', 'fetch-retries', 'fetch-retry-factor', 'fetch-retry-maxtimeout', 'fetch-retry-mintimeout', 'fetch-timeout', 'foreground-scripts',
  'fund', 'git', 'git-tag-version', 'global-prefix', 'globalconfig', 'heading', 'https-proxy', 'ignore-scripts',
  'init-author-email', 'init-author-name', 'init-author-url', 'init-license', 'init-module', 'init-private', 'init-type', 'init-version',
  'init.author.email', 'init.author.name', 'init.author.url', 'init.license', 'init.module', 'init.version', 'json', 'local-prefix', 'loglevel',
  'logs-dir', 'logs-max', 'long', 'maxsockets', 'message', 'node-gyp', 'node-options', 'noproxy', 'otp', 'pack-destination',
  'parseable', 'prefer-offline', 'prefer-online', 'prefix', 'progress', 'provenance', 'proxy', 'save', 'save-bundle', 'save-dev', 'save-exact', 'save-optional',
  'save-peer', 'save-prefix', 'save-prod', 'scope', 'script-shell', 'searchexclude', 'searchlimit', 'searchopts', 'searchstaleness', 'shell',
  'sign-git-commit', 'sign-git-tag', 'tag', 'tag-version-prefix', 'timing', 'unicode', 'update-notifier', 'usage', 'user-agent', 'userconfig',
  'version', 'versions', 'viewer', 'yes',
  'python', 'msvs_version', 'msvs-version', 'unsafe-perm', 'metrics-registry',
])

/** What the settings are judged against: npm's own names, the private Node's and npm's versions, the pin's scopes. */
export interface SettingsContext {
  /** The names npm's definitions know: only these are ever repeated. */
  readonly known: ReadonlySet<string>
  readonly nodeVersion: string
  readonly npmVersion: string
  /** The scopes of the pin's packages (`@img`, ...): a registry set for another scope changes nothing. */
  readonly scopes: ReadonlySet<string>
}

/** Settings this installer follows only at their default value (or the value npm ci gets anyway). */
const SETTINGS_AT: Record<string, (value: unknown, context: SettingsContext) => boolean> = {
  registry: (value) => sameRegistry(value),
  'replace-registry-host': (value) => value === 'npmjs',
  'strict-ssl': (value) => value === true,
  umask: (value) => value === 0,
  'bin-links': (value) => value === true,
  'package-lock': (value) => value === true,
  'engine-strict': (value) => value === false,
  offline: (value) => value === false,
  omit: (value) => Array.isArray(value) && value.length === 0,
  include: (value) => Array.isArray(value) && value.length === 0,
  // npm writes node_modules/.package-lock.json unindented with it false; this installer always indents it.
  'format-package-lock': (value) => value === true,
  // npm ci judges the optional packages' engines by these; this installer by the private Node's and its npm's own.
  'node-version': (value, context) => value === context.nodeVersion,
  'npm-version': (value, context) => value === context.npmVersion,
}

function sameRegistry(value: unknown): boolean {
  return typeof value === 'string' && value.replace(/\/*$/, '/') === REGISTRY
}

/** A registry's own settings (`//host/:<name>`) whose names may be said. */
const REGISTRY_SETTINGS = new Set(['_authToken', '_auth', 'username', '_password', 'email', 'certfile', 'keyfile', 'cafile', 'ca', 'cert', 'key', 'always-auth'])

/** The layers of npm's settings that are not npm ci's own flags or npm's defaults. */
const LAYERS = ['builtin', 'global', 'user', 'project', 'env']

/**
 * What of npm's settings this installer does not follow, a phrase each: the setting's name where npm's definitions
 * know it (anything else could be a token pasted on a line of its own, which ini reads as a name), and where it is
 * set; never its value. None where it can do the install as npm ci would.
 */
export function unfollowedSettings(config: Pick<NpmConfig, 'data'>, context: SettingsContext): string[] {
  const found: string[] = []
  const named = (key: string): string => (context.known.has(key) ? key : 'a setting Fieldbook does not know')
  for (const where of LAYERS) {
    const layer = config.data.get(where)
    if (layer === undefined) continue
    const place = where === 'env' ? 'the environment (npm_config_*)' : layer.source
    if (layer.loadError !== undefined && layer.loadError !== null && layer.loadError.code !== 'ENOENT') found.push(`${place} could not be read (${layer.loadError.code ?? 'an error'})`)
    for (const [key, value] of Object.entries(layer.data)) {
      if (key.startsWith('//')) {
        // A registry's own setting: auth, or a certificate (`//host/:_authToken`, `//host/:cafile`, ...).
        const which = key.slice(key.lastIndexOf(':') + 1)
        found.push(`a registry's ${REGISTRY_SETTINGS.has(which) ? which : 'setting'} (in ${place})`)
      } else if (key.endsWith(':registry')) {
        // A scope's registry matters only for the pin's own scopes, whose names may be said.
        const scope = key.slice(0, -':registry'.length)
        if (context.scopes.has(scope) && !sameRegistry(value)) found.push(`the registry for ${scope} (in ${place})`)
      } else if (Object.hasOwn(SETTINGS_AT, key)) {
        if (!(SETTINGS_AT[key]?.(value, context) ?? false)) found.push(`${key} (in ${place})`)
      } else if (!SETTINGS_IGNORED.has(key)) {
        found.push(`${named(key)} (in ${place})`)
      }
    }
  }
  return found
}

/**
 * The proxy npm would use for the registry's https addresses, from its settings and the environment, as npm's agent
 * chooses it: https-proxy, else proxy, else HTTPS_PROXY (in any case; HTTP_PROXY is not used for an https address,
 * by npm or here); none where NO_PROXY (or npm's noproxy) covers registry.npmjs.org, by npm's rule (its domain parts
 * from the right).
 * @returns the proxy, or none; `unsupported` for one this installer cannot use (socks, or not an address).
 */
export function proxyFor(flat: Readonly<Record<string, unknown>>, env: NodeJS.ProcessEnv, registry = REGISTRY): { readonly url?: URL; readonly unsupported?: string } {
  const fromEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    const lower = key.toLowerCase()
    if (value !== undefined && ['https_proxy', 'http_proxy', 'proxy', 'no_proxy'].includes(lower)) fromEnv[lower] = value
  }
  const set = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)
  const proxy = set(flat['httpsProxy']) ?? set(flat['proxy']) ?? set(fromEnv['https_proxy'])
  const noProxy = set(flat['noProxy']) ?? set(fromEnv['no_proxy'])
  if (proxy === undefined) return {}
  const host = new URL(registry).hostname.split('.').reverse()
  const covered = (noProxy ?? '').split(',').map((part) => part.trim()).filter(Boolean).some((rule) => {
    const parts = rule.split('.').filter(Boolean).reverse()
    return parts.length > 0 && parts.every((part, index) => host[index] === part)
  })
  if (covered) return {}
  let url: URL
  try {
    url = new URL(proxy)
  } catch {
    return { unsupported: 'the proxy setting is not an address' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // Named only where it is a scheme proxies use: a setting without one (token:x@host:3128) parses with its first part
    // as the scheme, which may be a secret.
    const scheme = url.protocol.replace(/:$/, '')
    return { unsupported: /^socks[45]?h?$/.test(scheme) ? `a ${scheme} proxy` : 'a proxy that is not an http or https address' }
  }
  return { url }
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan: what to install, where, from which tarball.

/** A tarball to fetch and check: by its sha512. */
interface Tarball {
  readonly hex: string
  readonly sha512: Buffer
  readonly resolved: string
  /** A name for messages: the first package placed from it. */
  readonly label: string
}

interface Placed {
  readonly node: TreeNode
  readonly tarball: Tarball
}

/** The sha512 of a lockfile `integrity`, which may list several hashes: npm checks the strongest, here sha512. */
function sha512Of(integrity: string | null): Buffer | undefined {
  for (const part of (integrity ?? '').trim().split(/\s+/)) {
    const match = /^sha512-([A-Za-z0-9+/]+={0,2})(\?.*)?$/.exec(part)
    if (match?.[1] !== undefined) {
      const bytes = Buffer.from(match[1], 'base64')
      if (bytes.length === 64) return bytes
    }
  }
  return undefined
}

/** A lockfile location as npm writes it: node_modules/<name>, nested under others; nothing else. */
const LOCATION = /^node_modules\/(?:@[^/@.][^/]*\/)?[^/@.][^/]*(?:\/node_modules\/(?:@[^/@.][^/]*\/)?[^/@.][^/]*)*$/

/**
 * What npm ci would install, by npm's own tree: every node it keeps, each from a registry tarball with a sha512.
 * @throws TarballRefused for a node this installer does not install; NpmFallback where npm's tree cannot be made
 * without the network (it would have to look something up, which npm ci would do).
 */
async function plan(npm: NpmModules, folder: string, flat: Record<string, unknown>, node: { version: string; platform: string; arch: string }, target: Target | undefined): Promise<{ placed: Placed[]; leftOut: string[] }> {
  const arborist = new npm.Arborist({
    ...flat,
    nodeVersion: node.version,
    npmVersion: npm.version,
    os: target?.os ?? node.platform,
    cpu: target?.cpu ?? node.arch,
    ...(target?.libc === undefined ? {} : { libc: target.libc }),
    packageLock: true,
    path: folder,
    save: false,
    offline: true,
    ignoreScripts: true,
    audit: false,
    fund: false,
  })
  try {
    await arborist.buildIdealTree()
  } catch (error) {
    throw new NpmFallback(`npm's tree of the install could not be made from the lockfile alone (${message(error)})`)
  }
  const lock = JSON.parse(await readFile(join(folder, 'package-lock.json'), 'utf8')) as { packages?: Record<string, { resolved?: unknown; integrity?: unknown }> }
  const omit = new Set(Array.isArray(flat['omit']) ? (flat['omit'] as string[]) : [])
  const tarballs = new Map<string, Tarball>()
  const placed: Placed[] = []
  const leftOut: string[] = []
  for (const tree of arborist.idealTree.inventory.values()) {
    if (tree.isRoot) continue
    if (tree.inert === true || tree.shouldOmit?.(omit) === true) {
      leftOut.push(tree.location)
      continue
    }
    const where = tree.location
    if (tree.isLink) throw new TarballRefused(`the lockfile's ${where} is a link, which this installer does not install`)
    if (tree.inBundle) throw new TarballRefused(`the lockfile's ${where} is bundled inside another package, which this installer does not install`)
    if (!LOCATION.test(where) || where.split('/').some((part) => part === '..' || part === '.')) throw new TarballRefused(`the lockfile places a package at ${JSON.stringify(where)}, which is not a node_modules path`)
    const entry = lock.packages?.[where]
    if (entry === undefined || entry.resolved !== tree.resolved || entry.integrity !== tree.integrity) throw new TarballRefused(`npm's tree has ${where} other than the lockfile has it`)
    const resolved = tree.resolved ?? ''
    if (!resolved.startsWith(REGISTRY) || !URL.canParse(resolved) || new URL(resolved).origin !== new URL(REGISTRY).origin) throw new TarballRefused(`the lockfile's ${where} is not from ${REGISTRY} (${resolved === '' ? 'no address' : resolved})`)
    const sha512 = sha512Of(tree.integrity)
    if (sha512 === undefined) throw new TarballRefused(`the lockfile's ${where} has no sha512 to check its tarball by`)
    const hex = sha512.toString('hex')
    let tarball = tarballs.get(hex)
    if (tarball === undefined) {
      tarball = { hex, sha512, resolved, label: where.replace(/^.*node_modules\//, '') }
      tarballs.set(hex, tarball)
    }
    placed.push({ node: tree, tarball })
  }
  return { placed, leftOut }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tarballs: their entries, and which of them are written where.

/** A file to write from a tarball: where in its package, and where its bytes are in the tar. */
export interface TarFile {
  readonly path: string
  readonly offset: number
  readonly size: number
  readonly mode: number
}

const FILE_TYPES = new Set(['0', '', '7'])
/** Entries pacote does not write (links, folders, devices, a GNU dump folder), whose data is skipped. */
const SKIPPED_TYPES = new Set(['1', '2', '3', '4', '5', '6', 'D'])
/** Attributes a global pax header may set: none that changes what is written. */
const GLOBAL_PAX_OK = new Set(['comment', 'charset', 'hdrcharset', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'])

/** A string field of a tar header, as node-tar reads it: UTF-8, up to the first NUL. */
function field(buffer: Buffer, start: number, length: number): string {
  return buffer.subarray(start, start + length).toString('utf8').replace(/\0.*/s, '')
}

/** A number field: octal, or base-256 where its first byte's top bit is set (positive only). */
function numberField(buffer: Buffer, start: number, length: number): number | undefined {
  if (((buffer[start] ?? 0) & 0x80) !== 0) {
    if (((buffer[start] ?? 0) & 0x40) !== 0) return undefined
    let value = (buffer[start] ?? 0) & 0x7f
    for (let index = start + 1; index < start + length; index += 1) value = value * 256 + (buffer[index] ?? 0)
    return Number.isSafeInteger(value) ? value : undefined
  }
  const text = field(buffer, start, length).trim()
  if (text === '') return undefined
  if (!/^[0-7]+$/.test(text)) return undefined
  return parseInt(text, 8)
}

/** A pax extended header's records. @throws TarballRefused where it is not well formed. */
function paxRecords(data: Buffer, what: string): Map<string, string> {
  const records = new Map<string, string>()
  let at = 0
  while (at < data.length) {
    const space = data.indexOf(0x20, at)
    const length = Number(data.subarray(at, space).toString('latin1'))
    if (space === -1 || !Number.isSafeInteger(length) || length <= space - at + 1 || at + length > data.length || data[at + length - 1] !== 0x0a) throw new TarballRefused(`${what}: a pax header is not well formed`)
    const record = data.subarray(space + 1, at + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals <= 0) throw new TarballRefused(`${what}: a pax header is not well formed`)
    records.set(record.slice(0, equals), record.slice(equals + 1))
    at += length
  }
  return records
}

/** Windows' reserved names, with or without an extension. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.[^.]*)?$/i

/** Why Windows cannot hold a name, or nothing where it can. */
function windowsCannotHold(name: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[<>:"|?*\u0000-\u001f]/.test(name)) return 'a character Windows does not allow in a name'
  if (/[. ]$/.test(name)) return 'a trailing dot or space, which Windows drops'
  if (WINDOWS_RESERVED.test(name.replace(/ +(\.|$)/, '$1'))) return 'a name Windows reserves for a device'
  return undefined
}

/**
 * The files a package's tar writes, by path in the package, as pacote and node-tar would write them; each path once
 * (the last entry for it, as a later one overwrites an earlier).
 * @param what - the package, for messages.
 * @param platform - whose names are refused (Windows').
 * @throws TarballRefused for what this installer does not take (see the top).
 */
export function tarFiles(tar: Buffer, what: string, platform: NodeJS.Platform = process.platform): TarFile[] {
  const files = new Map<string, TarFile>()
  const sawNpmignore = new Set<string>()
  let globalPax = new Map<string, string>()
  let pax: Map<string, string> | undefined
  let longName: string | undefined
  let offset = 0
  let nulls = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      // Two blocks of zeros end the archive (node-tar's rule); one alone is skipped.
      nulls += 1
      offset += 512
      if (nulls === 2) break
      continue
    }
    nulls = 0
    let sum = 8 * 0x20
    for (let index = 0; index < 512; index += 1) if (index < 148 || index >= 156) sum += header[index] ?? 0
    if (numberField(header, 148, 8) !== sum) throw new TarballRefused(`${what}: a tar header's checksum is wrong`)
    const type = field(header, 156, 1)
    const headerSize = numberField(header, 124, 12) ?? 0
    const paxSize = pax?.get('size')
    const meta = type === 'x' || type === 'g' || type === 'L' || type === 'K'
    // node-tar applies a pax header to the next entry of a normal type only; one before another header is refused.
    if (meta && (pax !== undefined || (longName !== undefined && type !== 'K'))) throw new TarballRefused(`${what}: a pax header or long name is followed by another header`)
    // The size, where node-tar and this reading agree on it, and refused where they could not: node-tar takes a pax
    // size for every normal type and sets a folder's size (and that of a file named with a trailing /, which it takes
    // for a folder) to 0, skipping no data. So an entry not written must have no size at all, nor a pax size.
    const named = pax?.get('path') ?? longName ?? field(header, 0, 100)
    const asFolder = type === '5' || (FILE_TYPES.has(type) && named.endsWith('/'))
    let size: number
    if (meta) size = headerSize
    else if (FILE_TYPES.has(type) && !asFolder) size = paxSize !== undefined ? Number(paxSize) : headerSize
    else if (SKIPPED_TYPES.has(type) || asFolder) {
      if (headerSize !== 0 || paxSize !== undefined) throw new TarballRefused(`${what}: a tar entry that is not a file (type ${JSON.stringify(type)}) has a size`)
      size = 0
    } else throw new TarballRefused(`${what}: a tar entry of a type this installer does not know (${JSON.stringify(type)}): ${JSON.stringify(named)}`)
    if (!Number.isSafeInteger(size) || size < 0) throw new TarballRefused(`${what}: a tar entry's size is not a number`)
    const dataStart = offset + 512
    if (dataStart + size > tar.length) throw new TarballRefused(`${what}: the tar ends inside an entry`)
    const data = tar.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / 512) * 512
    if (type === 'x') {
      pax = paxRecords(data, what)
      continue
    }
    if (type === 'g') {
      globalPax = new Map([...globalPax, ...paxRecords(data, what)])
      const unexpected = [...globalPax.keys()].filter((key) => !GLOBAL_PAX_OK.has(key))
      if (unexpected.length > 0) throw new TarballRefused(`${what}: a global pax header sets ${unexpected.join(', ')}`)
      continue
    }
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*/s, '')
      continue
    }
    if (type === 'K') {
      // The long target of the link that follows, which is not written.
      continue
    }
    // The entry's path: a pax path or a GNU long name, else the ustar prefix and the name (node-tar's reading).
    let path = pax?.get('path') ?? longName
    if (path === undefined) {
      path = field(header, 0, 100)
      if (header.subarray(257, 265).toString('latin1') === 'ustar\u000000') {
        const prefix = header[475] !== 0 ? field(header, 345, 155) : field(header, 345, 130)
        if (prefix !== '') path = `${prefix}/${path}`
      }
    }
    const paxMode = pax?.get('mode')
    const mode = paxMode !== undefined ? parseInt(paxMode, 8) : (numberField(header, 100, 8) ?? 0)
    pax = undefined
    longName = undefined
    if (SKIPPED_TYPES.has(type) || asFolder || path.endsWith('/')) continue
    // pacote's rule: a .gitignore is written as .npmignore, unless an .npmignore came before it.
    const base = path.slice(path.lastIndexOf('/') + 1)
    if (base === '.npmignore') sawNpmignore.add(path)
    else if (base === '.gitignore') {
      const renamed = `${path.slice(0, -'.gitignore'.length)}.npmignore`
      if (sawNpmignore.has(renamed)) continue
      path = renamed
    }
    const inside = packagePath(path, what, platform)
    if (inside === undefined) continue
    // node-tar for pacote: the mode with 0o666 added (pacote's fmode, with 0o600 always), within 0o7777; the umask
    // takes from it as the file is made.
    const file = { path: inside, offset: dataStart, size, mode: ((Number.isFinite(mode) ? mode : 0) | 0o666) & 0o7777 }
    // A path twice: node-tar writes the later one's bytes over the earlier file, keeping the earlier's mode on Linux
    // and macOS. Taken only where both are the same bytes and mode, so that either reading gives the same file (two
    // packages of the pin, agent-base and https-proxy-agent under gaxios, have dist/index.js and ./dist/index.js
    // alike); refused otherwise.
    const before = files.get(inside)
    if (before !== undefined && (before.mode !== file.mode || !tar.subarray(before.offset, before.offset + before.size).equals(data))) {
      throw new TarballRefused(`${what}: the tar has ${JSON.stringify(inside)} twice, not alike`)
    }
    files.set(inside, file)
  }
  if (pax !== undefined || longName !== undefined) throw new TarballRefused(`${what}: the tar ends after a header for an entry that is not there`)
  return [...files.values()]
}

/**
 * Where in its package an entry's path writes: the path without its first part (node-tar's strip: 1), or nothing
 * where nothing is left (an entry at the top, which npm skips too). `.` parts are resolved away, as node-tar does
 * (`package/./dist/index.js` is dist/index.js: real tarballs have them); a path that starts with `/` or has an empty
 * part is refused, where node-tar would strip or resolve it.
 * @throws TarballRefused for a path this installer does not write (see the top).
 */
function packagePath(path: string, what: string, platform: NodeJS.Platform): string | undefined {
  const refuse = (why: string): never => {
    throw new TarballRefused(`${what}: the tar has ${JSON.stringify(path)}, ${why}`)
  }
  if (path.includes('\\')) refuse('a path with a backslash')
  // C0 and C1 controls, NUL and newline among them: none in a sound package, and a newline in a name would break the
  // line-per-file list of the install's files (.fieldbook-files).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) refuse('a control character')
  if (path.startsWith('/')) refuse('an absolute path')
  const raw = path.split('/')
  raw.shift()
  if (raw.includes('')) refuse('an empty part')
  const parts = raw.filter((part) => part !== '.')
  if (parts.length === 0) return undefined
  if (/^[A-Za-z]:/.test(parts[0] ?? '')) refuse('a path with a drive')
  for (const part of parts) {
    if (part === '..') refuse("a path with '..'")
    if (platform === 'win32') {
      const why = windowsCannotHold(part)
      if (why !== undefined) refuse(why)
      // NODE_M~1 could name an existing node_modules by its 8.3 short name, past the layout check.
      if (/~[0-9]/.test(part)) refuse('a name that could be a Windows short (8.3) name')
    }
  }
  if (parts.length > 1024) refuse('a path more than 1024 parts deep')
  return parts.join('/')
}


/**
 * Check that the files of all packages can be written as planned: no path given by two packages, no file where a
 * folder is needed (another file's, or a package's), no file of one package inside where another is placed, and on
 * Windows and macOS no two paths that differ only by case or Unicode form (which those file systems take for one).
 * @throws TarballRefused naming the first.
 */
export function checkLayout(packages: readonly { readonly location: string; readonly files: readonly string[] }[], platform: NodeJS.Platform = process.platform): void {
  const locations = new Set(packages.map((item) => item.location))
  const files = new Map<string, string>()
  const folders = new Map<string, string>()
  const folded = new Map<string, string>()
  const foldsCase = platform === 'win32' || platform === 'darwin'
  const fold = (path: string): string => path.normalize('NFC').toUpperCase().toLowerCase()
  // Paths as said: quoted, so that no character of a tarball's names reaches a terminal as it is.
  const q = (path: string): string => JSON.stringify(path)
  const noteFolded = (path: string): void => {
    if (!foldsCase) return
    const key = fold(path)
    const other = folded.get(key)
    if (other !== undefined && other !== path) throw new TarballRefused(`${q(other)} and ${q(path)} differ only by case or Unicode form, which this system takes for one name`)
    folded.set(key, path)
  }
  const noteFolder = (path: string, by: string): void => {
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) noteFolderOnly(path.slice(0, at), by)
    noteFolderOnly(path, by)
  }
  const noteFolderOnly = (path: string, by: string): void => {
    if (folders.has(path)) return
    const file = files.get(path)
    if (file !== undefined) throw new TarballRefused(`${file} has a file at ${q(path)}, where ${by} needs a folder`)
    folders.set(path, by)
    noteFolded(path)
  }
  for (const { location } of packages) noteFolder(location, location)
  for (const { location, files: inside } of packages) {
    for (const file of inside) {
      const path = `${location}/${file}`
      // A file of this package inside where another package is placed (its node_modules).
      const parts = file.split('/')
      for (let index = 0; index < parts.length - 1; index += 1) {
        if (parts[index] !== 'node_modules') continue
        const name = parts[index + 1]?.startsWith('@') === true ? parts.slice(index + 1, index + 3) : parts.slice(index + 1, index + 2)
        const nested = `${location}/${parts.slice(0, index + 1).join('/')}/${name.join('/')}`
        if (locations.has(nested)) throw new TarballRefused(`${location} has a file at ${q(path)}, inside ${nested}, which is another package`)
      }
      const other = files.get(path)
      if (other !== undefined) throw new TarballRefused(`${other} and ${location} both have ${q(path)}`)
      if (folders.has(path)) throw new TarballRefused(`${location} has a file at ${q(path)}, where ${folders.get(path) ?? ''} needs a folder`)
      noteFolder(path.slice(0, path.lastIndexOf('/')), location)
      files.set(path, location)
      noteFolded(path)
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Downloads, and the cache.

/** A download failed; `retry` where trying again may help. */
class DownloadError extends Error {
  readonly retry: boolean

  constructor(text: string, retry: boolean) {
    super(text)
    this.retry = retry
  }
}

/** Codes of failures of the network that may pass: worth another try. */
const RETRY_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_HTTP_REQUEST_TIMEOUT', 'HPE_INVALID_CHUNK_SIZE', 'ERR_PROXY_TUNNEL', 'ERR_PROXY_INVALID_CONFIG',
])

function retryable(error: unknown): boolean {
  if (error instanceof DownloadError) return error.retry
  if (error instanceof TarballRefused) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && RETRY_CODES.has(code)
}

/** https.request's GET, through the agent given (npm's proxy, where it has one). */
function httpsGet(agent: Agent): Get {
  return (url, signal) =>
    new Promise((resolve, reject) => {
      const req = request(url, { agent, signal, headers: { 'user-agent': `fieldbook-setup node/${process.version}`, accept: '*/*', 'accept-encoding': 'identity' } }, resolve)
      // (Every error of the request, not only the first: one after the answer came, an abort say, must not go unheard.)
      req.on('error', reject)
      req.end()
    })
}

interface Downloads {
  readonly cache: string
  readonly get: Get
  readonly timeoutMs: number
  readonly deadlineMs: number
  readonly retries: number
  readonly backoffMs: number
  readonly onOutput: (line: string) => void
}

/**
 * The most a tarball's download may be: the lockfile gives no sizes, and the pin's biggest is 48 MB. A download that
 * passes it, or its own content-length, is ended there, before more is written.
 */
const DOWNLOAD_MOST = 512 * 1024 * 1024

/** A wait that ends early, with the abort's reason, when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error)
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = (): void => {
      clearTimeout(timer)
      reject(signal.reason as Error)
    }
    signal.addEventListener('abort', stop, { once: true })
  })
}

/** Write all of `data` at `position`, as many writes as it takes (one write may write less). */
async function writeAll(file: FileHandle, data: Uint8Array, position: number): Promise<void> {
  for (let done = 0; done < data.length; ) {
    const { bytesWritten } = await file.write(data, done, data.length - done, position + done)
    if (bytesWritten <= 0) throw new Error(`a write wrote nothing (${done} of ${data.length} bytes)`)
    done += bytesWritten
  }
}

/**
 * Fetch a tarball into the cache, checked: a few tries, with a wait between them that doubles.
 * @returns its size.
 * @throws TarballRefused where its sha512 is not the lockfile's; DownloadError otherwise.
 */
async function download(tarball: Tarball, how: Downloads, signal: AbortSignal): Promise<number> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await downloadOnce(tarball, how, signal)
    } catch (error) {
      if (signal.aborted) throw signal.reason as Error
      if (!retryable(error) || attempt >= how.retries) throw error
      how.onOutput(`the download of ${tarball.label} failed (${message(error)}); trying again`)
      await sleep(how.backoffMs * 2 ** attempt, signal)
    }
  }
}

async function downloadOnce(tarball: Tarball, how: Downloads, outer: AbortSignal): Promise<number> {
  const stop = new AbortController()
  const end = (): void => stop.abort(outer.reason)
  outer.addEventListener('abort', end, { once: true })
  let timer: NodeJS.Timeout | undefined
  // The time limit, from the start and again from each chunk: a download that waits that long for anything is ended.
  const arm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => stop.abort(new DownloadError(`no answer for ${how.timeoutMs / 1000} s`, true)), how.timeoutMs)
  }
  arm()
  // And the whole of it: a download that trickles in is ended too.
  const deadline = setTimeout(() => stop.abort(new DownloadError(`not done after ${how.deadlineMs / 1000} s`, true)), how.deadlineMs)
  const final = join(how.cache, `${tarball.hex}.tgz`)
  const temp = join(how.cache, `${tarball.hex}.${randomBytes(6).toString('hex')}.part`)
  let response: Response | undefined
  const destroy = (): void => {
    response?.destroy(stop.signal.reason as Error)
  }
  stop.signal.addEventListener('abort', destroy, { once: true })
  try {
    let url = tarball.resolved
    for (let hops = 0; ; hops += 1) {
      response = await how.get(url, stop.signal)
      // Its errors reach the reading below (or nothing, once it is done with): an abort that destroys it after it
      // ended, or while it is skipped, must not be an error no one hears.
      response.on('error', () => undefined)
      const status = response.statusCode ?? 0
      if (![301, 302, 303, 307, 308].includes(status)) break
      response.resume()
      const location = response.headers.location
      const next = typeof location === 'string' && URL.canParse(location, url) ? new URL(location, url) : undefined
      // Followed only to the registry itself, over https: anything else is not where the lockfile says it is.
      if (next === undefined || next.origin !== new URL(REGISTRY).origin) throw new DownloadError(`redirected away from ${REGISTRY}${next === undefined ? '' : ` (to ${next.origin})`}`, false)
      if (hops >= 4) throw new DownloadError('redirected too many times', false)
      url = next.href
    }
    const status = response.statusCode ?? 0
    if (status !== 200) {
      response.resume()
      throw new DownloadError(`the registry answered ${status}`, status >= 500 || status === 408 || status === 429)
    }
    const length = Number(response.headers['content-length'] ?? Number.NaN)
    if (Number.isFinite(length) && length > DOWNLOAD_MOST) throw new DownloadError(`it is ${length} bytes, more than a package's tarball may be`, false)
    const most = Number.isFinite(length) ? length : DOWNLOAD_MOST
    const hash = createHash('sha512')
    let bytes = 0
    const file = await open(temp, 'wx', 0o600)
    try {
      for await (const chunk of response) {
        arm()
        if (bytes + chunk.length > most) throw new DownloadError(Number.isFinite(length) ? `it sent more than its ${length} bytes` : `it passed ${most} bytes, more than a package's tarball may be`, false)
        hash.update(chunk)
        await writeAll(file, chunk, bytes)
        bytes += chunk.length
      }
    } finally {
      await file.close()
    }
    if (Number.isFinite(length) && length !== bytes) throw new DownloadError(`it ended after ${bytes} of ${length} bytes`, true)
    if (!hash.digest().equals(tarball.sha512)) {
      throw new TarballRefused(
        `the tarball of ${tarball.label} from ${tarball.resolved} is not the one the lockfile names: its sha512 differs. It may have been changed on the way or at the registry; nothing of it was used`,
        true,
      )
    }
    // Retried where an antivirus holds the new file a moment (Defender scans it as it is closed), as npm's renames are.
    await retryHeld(() => rename(temp, final), { signal: outer })
    return bytes
  } catch (error) {
    if (stop.signal.aborted && !outer.aborted) throw stop.signal.reason as Error
    throw error
  } finally {
    clearTimeout(timer)
    clearTimeout(deadline)
    outer.removeEventListener('abort', end)
    stop.signal.removeEventListener('abort', destroy)
    await rm(temp, { force: true })
  }
}

/**
 * A tarball's bytes from the cache, checked against its sha512 each time it is read. One that is missing, or whose
 * sha512 differs (a disk's fault, or a change), is fetched again where `refetch` allows, and checked again.
 * @throws TarballRefused where it still differs; NpmFallback where it cannot be fetched.
 */
async function cachedBytes(tarball: Tarball, how: Downloads, signal: AbortSignal, refetch: boolean): Promise<Buffer> {
  const file = join(how.cache, `${tarball.hex}.tgz`)
  for (let fetched = false; ; fetched = true) {
    const bytes = await readFile(file).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (bytes !== undefined && createHash('sha512').update(bytes).digest().equals(tarball.sha512)) return bytes
    if (!refetch || fetched) {
      throw new TarballRefused(
        bytes === undefined
          ? `the tarball of ${tarball.label} went from the cache (${file}) after it was checked`
          : `the cached tarball of ${tarball.label} (${file}) changed after it was checked: its sha512 is no longer the lockfile's`,
        bytes !== undefined,
      )
    }
    if (bytes !== undefined) {
      how.onOutput(`the cached tarball of ${tarball.label} did not match the lockfile's sha512: removed, and fetched again`)
      await rm(file, { force: true })
    }
    await download(tarball, how, signal).catch((error: unknown) => {
      throw error instanceof TarballRefused || signal.aborted ? error : new NpmFallback(`the download of ${tarball.label} failed: ${message(error)}`)
    })
  }
}

/** The tarball cache's folder is a folder, not a link (a symbolic link, or on Windows a junction or other reparse point). */
async function cacheIsFolder(cache: string): Promise<boolean> {
  const found = await lstat(cache).catch(() => undefined)
  return found !== undefined && found.isDirectory() && !found.isSymbolicLink()
}

/** What the cache may hold: a tarball by its sha512, or a download of one under way (or cut short). */
const CACHE_NAME = /^[0-9a-f]{128}(\.tgz|\.[0-9a-f]{12}\.part)$/

/**
 * Keep only the tarballs named: remove the cache's other tarballs and downloads cut short, and nothing that is not
 * the cache's own; nothing at all where the folder has become a link since.
 */
async function pruneCache(cache: string, keep: ReadonlySet<string>, onOutput: (line: string) => void): Promise<number> {
  if (!(await cacheIsFolder(cache))) {
    onOutput(`the tarball cache ${cache} is not a folder now (a link?): nothing in it removed`)
    return 0
  }
  let removed = 0
  for (const name of await readdir(cache).catch(() => [] as string[])) {
    if (keep.has(name) || !CACHE_NAME.test(name)) continue
    await rm(join(cache, name), { force: true }).then(
      () => (removed += 1),
      () => undefined,
    )
  }
  return removed
}

// ---------------------------------------------------------------------------------------------------------------------
// The install.

/**
 * Run `work` on each item, `limit` at a time; at the first failure, the work not started is not started, the signal
 * given to the rest aborts, and once all have ended the failure is thrown.
 */
async function pool<T>(items: readonly T[], limit: number, outer: AbortSignal, work: (item: T, signal: AbortSignal) => Promise<void>): Promise<void> {
  const stop = new AbortController()
  const signal = AbortSignal.any([outer, stop.signal])
  let next = 0
  let failure: { error: unknown } | undefined
  const runner = async (): Promise<void> => {
    while (failure === undefined && !outer.aborted && next < items.length) {
      const item = items[next] as T
      next += 1
      try {
        await work(item, signal)
      } catch (error) {
        if (failure === undefined) {
          failure = { error: outer.aborted ? outer.reason : error }
          stop.abort(error)
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner))
  if (failure !== undefined) throw failure.error
  if (outer.aborted) throw outer.reason as Error
}

/** Do each of some works at once, and wait for every one to end; then throw the first failure, if any. */
async function allSettled(works: readonly Promise<unknown>[]): Promise<number> {
  const ended = await Promise.allSettled(works)
  const failed = ended.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed !== undefined) throw failed.reason
  return ended.length
}

const gunzipAsync = promisify(gunzip)

/** The most a tarball may uncompress to: the pin's biggest is 152 MB. */
const TAR_MOST = 512 * 1024 * 1024

/**
 * How much uncompressed tar the writing holds at once (each tarball is uncompressed once, and written to every place
 * the lockfile puts it); one bigger than this is still taken, alone.
 */
const TARS_HELD_MOST = 768 * 1024 * 1024

/** The tar inside a checked tarball. @throws TarballRefused where it is not gzip, or uncompresses to more than TAR_MOST. */
async function untgz(bytes: Buffer, label: string): Promise<Buffer> {
  try {
    return await gunzipAsync(bytes, { maxOutputLength: TAR_MOST })
  } catch (error) {
    throw new TarballRefused(`the tarball of ${label} could not be uncompressed (${message(error)})`)
  }
}

/**
 * Created new, never truncating or opening what is there. Not with libuv's UV_FS_O_FILEMAP on Windows, which node-tar
 * uses there for files under 512 KB: libuv then maps each file and flushes the view to disk at each write
 * (FlushViewOfFile), which made the unpacking of the pin's 39,000 files take 210 to 363 s on CI's Windows runners,
 * where plain writes take 24 to 46 s.
 */
const CREATE_NEW = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY

/** Write a file that must not be there yet: never opening, or following, anything already at its name. */
async function writeNew(path: string, data: Buffer, mode: number): Promise<void> {
  const file = await open(path, CREATE_NEW, mode)
  try {
    await writeAll(file, data, 0)
  } finally {
    await file.close()
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Do `work`, and on Windows do it again a few times, waiting longer each time, where it fails as a file held a moment
 * by an antivirus or the indexer does (EPERM, EACCES, EBUSY): as npm's Arborist does around bin-links.
 */
export async function retryHeld<T>(work: () => Promise<T>, { platform = process.platform, waitsMs = [500, 1000, 2000, 4000, 8000], signal }: { readonly platform?: NodeJS.Platform; readonly waitsMs?: readonly number[]; readonly signal?: AbortSignal } = {}): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      const wait = waitsMs[attempt]
      if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || wait === undefined) throw error
      await sleep(wait, signal ?? new AbortController().signal)
    }
  }
}

/** What prepare found: npm's tree, the tarballs checked, and what each writes. */
interface Prepared {
  readonly npm: NpmModules
  readonly flat: Record<string, unknown>
  readonly placed: Placed[]
  readonly leftOut: string[]
  readonly tarballs: Tarball[]
  readonly files: ReadonlyMap<string, TarFile[]>
  readonly tarLengths: ReadonlyMap<string, number>
  readonly how: Downloads
  readonly cache: string
  readonly downloaded: number
  readonly downloadedBytes: number
  readonly fromCache: number
}

/**
 * Everything before any file is written: npm's settings, its tree, every tarball downloaded (or found in the cache)
 * and checked, and what each holds read and checked by `platform`'s rules.
 * @throws NpmFallback, TarballRefused, or the abort's reason.
 */
async function prepare(options: TarballInstallOptions, platform: NodeJS.Platform): Promise<Prepared> {
  const { folder, env, onOutput, took } = options
  const outer = options.signal ?? new AbortController().signal
  const npm = loadNpm(options.nodePath)
  const node = await nodeFacts(options.nodePath, env, outer)
  // npm's settings, as npm ci would read them here.
  let config: NpmConfig
  try {
    config = new npm.Config({
      npmPath: npm.root,
      definitions: npm.definitions,
      flatten: npm.flatten,
      nerfDarts: npm.nerfDarts,
      shorthands: npm.shorthands,
      argv: [options.nodePath, npm.cli, ...npmCiArgs(join(options.cacheDir, 'npm'))],
      env: { ...env, npm_config_update_notifier: 'false' },
      platform: node.platform,
      execPath: options.nodePath,
      cwd: folder,
      warn: false,
    })
    await config.load()
  } catch (error) {
    throw new NpmFallback(`npm's settings could not be read (${message(error)})`)
  }
  const pinned = JSON.parse(await readFile(join(folder, 'package-lock.json'), 'utf8')) as { packages?: Record<string, unknown> }
  const scopes = new Set(Object.keys(pinned.packages ?? {}).flatMap((key) => [...key.matchAll(/node_modules\/(@[^/]+)\//g)].map((match) => match[1] ?? '')))
  const unfollowed = unfollowedSettings(config, { known: new Set(Object.keys(npm.definitions)), nodeVersion: node.version, npmVersion: npm.version, scopes })
  if (unfollowed.length > 0) throw new NpmFallback(`npm's settings have what this installer does not follow: ${unfollowed.join(', ')}`)
  const flat = { ...config.flat }
  const proxy = proxyFor(flat, env)
  if (proxy.unsupported !== undefined) throw new NpmFallback(`the proxy is one this installer cannot use (${proxy.unsupported})`)
  if (proxy.url !== undefined) onOutput(`through the proxy at ${proxy.url.host}`)
  const { placed, leftOut } = await plan(npm, folder, flat, node, options.target)
  const tarballs = [...new Map(placed.map((item) => [item.tarball.hex, item.tarball])).values()]
  took(`the install planned by npm's own tree: ${placed.length} packages, ${leftOut.length} left out for this system`)

  // Download what the cache does not have, into a cache folder that is a folder of its own, not a link elsewhere.
  const cache = join(options.cacheDir, TARBALLS)
  await makeOwnFolder(cache)
  if (!(await cacheIsFolder(cache))) throw new NpmFallback(`the tarball cache ${cache} is a link, not a folder, and is not used`)
  const there = new Set(await readdir(cache).catch(() => [] as string[]))
  const missing = tarballs.filter((tarball) => !there.has(`${tarball.hex}.tgz`))
  const agent = options.get === undefined ? new Agent({ keepAlive: true, maxSockets: options.jobs ?? 16, ...(proxy.url === undefined ? {} : { proxyEnv: { HTTPS_PROXY: proxy.url.href } }) }) : undefined
  const how: Downloads = {
    cache,
    get: options.get ?? httpsGet(agent as Agent),
    timeoutMs: options.timeoutMs ?? 30_000,
    deadlineMs: options.deadlineMs ?? 600_000,
    retries: options.retries ?? 3,
    backoffMs: options.backoffMs ?? 1000,
    onOutput,
  }
  let downloadedBytes = 0
  let downloaded = 0
  const files = new Map<string, TarFile[]>()
  const tarLengths = new Map<string, number>()
  try {
    await pool(missing, options.jobs ?? 16, outer, async (tarball, signal) => {
      const bytes = await download(tarball, how, signal)
      downloadedBytes += bytes
      downloaded += 1
    }).catch((error: unknown) => {
      throw error instanceof TarballRefused || outer.aborted ? error : new NpmFallback(`the download of the packages failed: ${message(error)}`)
    })
    took(`tarballs downloaded: ${downloaded} (${(downloadedBytes / 1e6).toFixed(1)} MB), ${tarballs.length - missing.length} already in the cache`)

    // Check each against its sha512 again as it is read, and what it holds against what this installer takes: four
    // at a time, each uncompressed alone.
    await pool(tarballs, 4, outer, async (tarball, signal) => {
      const tar = await untgz(await cachedBytes(tarball, how, signal, true), tarball.label)
      files.set(tarball.hex, tarFiles(tar, tarball.label, platform))
      tarLengths.set(tarball.hex, tar.length)
    })
    checkLayout(placed.map((item) => ({ location: item.node.location, files: (files.get(item.tarball.hex) ?? []).map((file) => file.path) })), platform)
    took(`tarballs checked against the lockfile's sha512, and what each holds: ${tarballs.length}`)
  } finally {
    agent?.destroy()
  }
  return { npm, flat, placed, leftOut, tarballs, files, tarLengths, how, cache, downloaded, downloadedBytes, fromCache: tarballs.length - missing.length }
}

/**
 * Check the pin for another system, as the pin gate does for each one npm could install on: npm's tree for that
 * system, every tarball in it downloaded and checked, and what each holds read and checked by that system's rules
 * (Windows' names, case folding on Windows and macOS). Nothing is unpacked. `folder` holds the pin's package.json and
 * package-lock.json; `target.os` is also whose rules apply.
 * @returns how many packages, tarballs and files that system's install has.
 * @throws TarballRefused where its install would be refused; NpmFallback where it could not be checked.
 */
export async function checkTarget(options: TarballInstallOptions & { readonly target: Target & { readonly os: NodeJS.Platform } }): Promise<{ readonly packages: number; readonly leftOut: number; readonly tarballs: number; readonly files: number }> {
  const prepared = await prepare(options, options.target.os)
  let files = 0
  for (const item of prepared.placed) files += prepared.files.get(item.tarball.hex)?.length ?? 0
  return { packages: prepared.placed.length, leftOut: prepared.leftOut.length, tarballs: prepared.tarballs.length, files }
}

/**
 * Install the lockfile in `folder` (which holds the pin's package.json and package-lock.json) as npm ci would.
 * @throws NpmFallback where it cannot, having written none of the packages' files; TarballRefused where the install is
 * refused; the signal's reason where it is aborted; what the file system said where a file cannot be written (once
 * every write under way has ended).
 */
export async function installFromTarballs(options: TarballInstallOptions): Promise<TarballInstallResult> {
  const { folder, onOutput, took } = options
  const outer = options.signal ?? new AbortController().signal
  const { npm, flat, placed, leftOut, tarballs, files, tarLengths, how, cache, downloaded, downloadedBytes, fromCache } = await prepare(options, process.platform)

  // From here on the packages' files are written: no fallback to npm after this.
  const top = await lstat(folder)
  if (!top.isDirectory() || top.isSymbolicLink()) throw new TarballRefused(`${folder} is not a folder`)
  let written = 0
  const made = new Set<string>()
  const madeFolder = async (path: string): Promise<void> => {
    if (made.has(path)) return
    await mkdir(path, { recursive: true })
    made.add(path)
  }
  // Each tarball uncompressed once, and written to every place the lockfile puts it; four at a time, and no more
  // uncompressed tar held than TARS_HELD_MOST; 32 files of each at a time (128 open at most). A write that fails
  // ends the writing once every write under way has ended, so that what is thrown is what failed.
  const byTarball = new Map<string, Placed[]>()
  for (const item of placed) byTarball.set(item.tarball.hex, [...(byTarball.get(item.tarball.hex) ?? []), item])
  let held = 0
  const waiting: (() => void)[] = []
  const take = async (bytes: number): Promise<void> => {
    while (held > 0 && held + bytes > TARS_HELD_MOST) await new Promise<void>((resolve) => waiting.push(resolve))
    held += bytes
  }
  const give = (bytes: number): void => {
    held -= bytes
    for (const wake of waiting.splice(0)) wake()
  }
  await pool([...byTarball.values()], 4, outer, async (places, signal) => {
    const tarball = (places[0] as Placed).tarball
    const length = tarLengths.get(tarball.hex) ?? 0
    await take(length)
    try {
      const tar = await untgz(await cachedBytes(tarball, how, signal, false), tarball.label)
      if (tar.length !== length) throw new TarballRefused(`the tarball of ${tarball.label} changed after it was checked`, true)
      const list = files.get(tarball.hex) ?? []
      for (const { node: tree } of places) {
        const base = join(folder, ...tree.location.split('/'))
        // pacote makes the package's folder, whatever it holds; then each folder its files need.
        await madeFolder(base)
        for (const parent of new Set(list.map((file) => file.path.slice(0, Math.max(0, file.path.lastIndexOf('/')))))) if (parent !== '') await madeFolder(join(base, ...parent.split('/')))
        for (let start = 0; start < list.length; start += 32) {
          if (signal.aborted) throw signal.reason as Error
          // (Counted after the await: `written += await ...` would read `written` before it, losing the other writers'.)
          const count = await allSettled(list.slice(start, start + 32).map((file) => writeNew(join(base, ...file.path.split('/')), tar.subarray(file.offset, file.offset + file.size), file.mode)))
          written += count
        }
      }
    } finally {
      give(length)
    }
  })
  took(`files unpacked: ${written}`)

  // The .bin links, with npm's bin-links, as npm's Arborist makes them: in its order (depth, then path), each started
  // in turn and all awaited; on Windows a link held a moment by an antivirus is tried again, as Arborist does.
  npm.binLinks.resetSeen()
  const withBins = placed.map((item) => item.node).filter((tree) => tree.package['bin'] !== undefined && tree.package['bin'] !== null)
  withBins.sort((one, other) => one.depth - other.depth || npm.localeCompare(one.path, other.path))
  await allSettled(withBins.map((tree) => retryHeld(() => npm.binLinks({ pkg: tree.package, path: tree.path, top: false, force: flat['force'] === true, global: false }), { signal: outer })))
  took(`bin links made by npm's bin-links: ${withBins.length} packages`)

  // npm's hidden lockfile, node_modules/.package-lock.json: the lockfile's entries for what is installed, in its order.
  if (placed.length > 0) {
    const lock = JSON.parse(await readFile(join(folder, 'package-lock.json'), 'utf8')) as Record<string, unknown> & { packages: Record<string, unknown> }
    const installed = new Set(placed.map((item) => item.node.location))
    const hidden: Record<string, unknown> = { name: lock['name'], version: lock['version'], lockfileVersion: lock['lockfileVersion'], requires: lock['requires'], packages: {} }
    for (const key of ['name', 'version', 'lockfileVersion', 'requires']) if (hidden[key] === undefined) delete hidden[key]
    const packages = hidden['packages'] as Record<string, unknown>
    for (const [location, entry] of Object.entries(lock.packages)) if (installed.has(location)) packages[location] = entry
    await writeFile(join(folder, 'node_modules', '.package-lock.json'), `${JSON.stringify(hidden, null, 2)}\n`, { flag: 'wx' })
  }
  const pruned = await pruneCache(cache, new Set(tarballs.map((tarball) => `${tarball.hex}.tgz`)), onOutput)
  if (pruned > 0) onOutput(`the tarball cache keeps this pin's ${tarballs.length} tarballs: ${pruned} others removed`)
  return { packages: placed.length, leftOut: leftOut.length, downloaded, downloadedBytes, fromCache, files: written }
}
