// install.json: what setup installed, and where. Setup writes it; the agent reads it to know what to start and what
// to check it against. Options can name dsh and Node instead (tests, and development, use FIELDBOOK_DSH_ROOT and the
// running Node).
import { isAbsolute, join, relative, resolve } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import type { CommandsNetwork } from '../config.ts'
import type { DumpRow } from '../dump.ts'
import { parsePinnedDefaults, parsePinnedRows } from '../lockdown.ts'
import type { PinnedRow } from '../lockdown.ts'
import type { FieldbookPaths } from '../paths.ts'
import { PIN_FILES, pinDigestOf, readPinBytes } from '../pin.ts'
import { NotPlainFileError, readPlainFile } from '../plain-file.ts'
import { sandboxFolders } from '../sandbox-runner.ts'
import type { SandboxRunnerOptions } from '../sandbox-runner.ts'
import { PIN_DIGEST } from './pin-digest.ts'

/**
 * The most install.json, or dsh's package.json, may hold for Fieldbook to read it. Each is a few kilobytes; either
 * is read only as a plain file (plain-file.ts), a link to one included, so that nothing else at its path holds the
 * start up.
 */
const MANIFEST_LIMIT = 1024 * 1024

export interface InstallRecord {
  readonly version: 1
  readonly node: {
    /** The `node` program, as an absolute path. */
    readonly path: string
    readonly version: string
  }
  readonly dsh: {
    /** The folder the pinned dsh was installed into (`npm ci` from pin/); its `node_modules` holds dsh. */
    readonly root: string
    readonly version: string
  }
  /** Fieldbook's own installed files. */
  readonly core: {
    /**
     * Its `pin/` folder: the rows and the default composition of the pinned dsh, which the lockdown check compares
     * dsh's dump with. They belong to the Fieldbook that installed dsh, so they are read from where it put them.
     */
    readonly pin: string
    /**
     * Fieldbook's guard plugin, installed with the core at `<core>/dsh-plugins/fieldbook-guard.mjs` (guard.ts): the
     * patch names it by this path, and the supervisor checks its digest against the one built in before each start.
     */
    readonly guard: string
    /** The fieldbook command's own file, which the launcher runs, where setup installed one. */
    readonly file?: string
    /** Its version. */
    readonly version?: string
  }
  /**
   * The sandbox script's bwrap, where setup found that bwrap works here (the patch then carries the script); `null`
   * where it does not, and dsh falls back to its own, weaker, sandbox. `extraSockets` are sockets of services for
   * the script to hide from commands, which setup and `fieldbook doctor` fill with what `findReachableSockets`
   * finds; empty when install.json leaves them out.
   */
  readonly sandbox: SandboxRecord | null
  /** Why there is no sandbox script, where `sandbox` is null: what setup found when it tried bwrap. */
  readonly sandboxProblem?: SandboxProblem
  /**
   * Folders that setup made on the way to Fieldbook's own and that are not Fieldbook's (such as ~/.local/bin, where
   * the command goes, when it was not there): uninstall removes each that is empty then, so that the home folder is
   * left as it was.
   */
  readonly madeFolders?: readonly string[]
  /**
   * Whether `fieldbook setup --fix-sandbox` wrote the AppArmor profile for bwrap (/etc/apparmor.d/bwrap): uninstall
   * says how to remove it only then, since another program may have put one there.
   */
  readonly apparmorProfile?: boolean
}

/** The sandbox script where bwrap works: see InstallRecord. */
export interface SandboxRecord {
  readonly bwrap: string
  readonly extraSockets: readonly string[]
  /**
   * The settings of "Commands and the network" the script failed with when setup tried it, each with what went
   * wrong (bubblewrap 0.4 cannot run "allow", for example). With such a setting dsh's own sandbox is used instead
   * (sandboxRunnerFor). None when left out.
   */
  readonly unusable?: Readonly<Partial<Record<CommandsNetwork, string>>>
}

/**
 * Why bwrap cannot be used: `bwrap-missing` (not installed), `apparmor` (Ubuntu 24.04 and later refuse it a user
 * namespace until a profile allows it), `refused` (it cannot make its sandbox for another reason), `script` (it works,
 * but Fieldbook's script failed with both settings).
 */
export type SandboxProblemKind = 'bwrap-missing' | 'apparmor' | 'refused' | 'script'

export interface SandboxProblem {
  readonly kind: SandboxProblemKind
  /** What was found, in words. */
  readonly message: string
}

const NETWORK_SETTINGS: readonly CommandsNetwork[] = ['ask', 'allow']

const PROBLEM_KINDS: readonly SandboxProblemKind[] = ['bwrap-missing', 'apparmor', 'refused', 'script']

/**
 * What the sandbox script is made for on this computer, with one setting of "Commands and the network" (the patch
 * adds that): nothing where install.json records no bwrap that works, or where the script failed with this setting
 * when it was tried, and dsh's own sandbox is used. Fieldbook's own folders are hidden, with its copies of Node and dsh
 * readable (sandboxFolders).
 * @param home - the person's home folder, where Docker Desktop keeps its sockets; `undefined` when not known.
 */
export function sandboxRunnerFor(
  paths: FieldbookPaths,
  sandbox: InstallRecord['sandbox'],
  network: CommandsNetwork,
  home: string | undefined,
): Omit<SandboxRunnerOptions, 'network'> | undefined {
  if (sandbox === null || sandbox.unusable?.[network] !== undefined) return undefined
  return { bwrapPath: sandbox.bwrap, ...sandboxFolders(paths), home, extraSockets: sandbox.extraSockets }
}

/** install.json is not one this code can read. */
export class InstallError extends Error {
  override name = 'InstallError'
}

/** The installed pin files are not the ones this Fieldbook was built with. */
export class PinFilesError extends InstallError {
  override name = 'PinFilesError'
}

/** @returns the record, or `undefined` when setup has not written one. */
export async function readInstall(file: string): Promise<InstallRecord | undefined> {
  let bytes: Buffer | undefined
  try {
    bytes = await readPlainFile(file, { maxBytes: MANIFEST_LIMIT, followLink: true })
  } catch (error) {
    if (error instanceof NotPlainFileError) throw new InstallError(`${error.message} Run fieldbook setup again.`)
    throw error
  }
  if (bytes === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new InstallError(`${file} is not JSON. Run fieldbook setup again.`)
  }
  return parseInstall(value, file)
}

/** @throws InstallError when the value is not a version 1 install record with absolute paths. */
export function parseInstall(value: unknown, file = 'install.json'): InstallRecord {
  const problem = (what: string): InstallError => new InstallError(`${file} ${what}. Run fieldbook setup again.`)
  if (typeof value !== 'object' || value === null) throw problem('is not an object')
  const record = value as Record<string, unknown>
  if (record['version'] !== 1) throw problem('is not version 1')
  const node = record['node'] as Record<string, unknown> | undefined
  const dsh = record['dsh'] as Record<string, unknown> | undefined
  const nodePath = node?.['path']
  const nodeVersion = node?.['version']
  const dshRoot = dsh?.['root']
  const dshVersion = dsh?.['version']
  if (typeof nodePath !== 'string' || !isAbsolute(nodePath) || typeof nodeVersion !== 'string') throw problem("does not say where Node is")
  if (typeof dshRoot !== 'string' || !isAbsolute(dshRoot) || typeof dshVersion !== 'string') throw problem('does not say where DeepSeek Harness is')
  const core = record['core'] as Record<string, unknown> | undefined
  const pin = core?.['pin']
  if (typeof pin !== 'string' || !isAbsolute(pin)) throw problem("does not say where Fieldbook's pin files are")
  const guard = core?.['guard']
  if (typeof guard !== 'string' || !isAbsolute(guard) || /\p{Cc}/u.test(guard)) throw problem("does not say where Fieldbook's guard is")
  const coreFile = core?.['file']
  const coreVersion = core?.['version']
  if (coreFile !== undefined && (typeof coreFile !== 'string' || !isAbsolute(coreFile))) throw problem("names the fieldbook command's file by something that is not an absolute path")
  if (coreVersion !== undefined && typeof coreVersion !== 'string') throw problem("gives the fieldbook command's version as something that is not text")
  const sandbox = record['sandbox']
  let sandboxRecord: InstallRecord['sandbox']
  if (sandbox === null) {
    sandboxRecord = null
  } else {
    const fields = typeof sandbox === 'object' ? (sandbox as Record<string, unknown>) : {}
    const bwrap = fields['bwrap']
    if (typeof bwrap !== 'string' || !isAbsolute(bwrap)) throw problem('does not say whether the sandbox script is in use, or with which bwrap')
    const extraSockets = fields['extraSockets'] ?? []
    const usable = Array.isArray(extraSockets) && extraSockets.every((socket) => typeof socket === 'string' && isAbsolute(socket) && !/[\n\r\0]/.test(socket))
    if (!usable) throw problem('lists sockets for the sandbox to hide that are not absolute paths on one line')
    const unusable = parseUnusable(fields['unusable'])
    if (unusable === false) throw problem('lists settings the sandbox script failed with in a form Fieldbook does not know')
    sandboxRecord = { bwrap, extraSockets: extraSockets as string[], ...(unusable === undefined ? {} : { unusable }) }
  }
  const sandboxProblem = record['sandboxProblem']
  if (sandboxProblem !== undefined && !isSandboxProblem(sandboxProblem)) throw problem('says why there is no sandbox in a form Fieldbook does not know')
  const madeFolders = record['madeFolders']
  if (madeFolders !== undefined && !(Array.isArray(madeFolders) && madeFolders.every((folder) => typeof folder === 'string' && isAbsolute(folder)))) {
    throw problem('lists the folders setup made by something that is not absolute paths')
  }
  const apparmorProfile = record['apparmorProfile']
  if (apparmorProfile !== undefined && typeof apparmorProfile !== 'boolean') throw problem('says whether setup wrote the AppArmor profile by something that is not true or false')
  return {
    version: 1,
    node: { path: nodePath, version: nodeVersion },
    dsh: { root: dshRoot, version: dshVersion },
    core: { pin, guard, ...(coreFile === undefined ? {} : { file: coreFile }), ...(coreVersion === undefined ? {} : { version: coreVersion }) },
    sandbox: sandboxRecord,
    ...(sandboxProblem === undefined ? {} : { sandboxProblem: { kind: sandboxProblem.kind, message: sandboxProblem.message } }),
    ...(madeFolders === undefined ? {} : { madeFolders: [...(madeFolders as string[])] }),
    ...(apparmorProfile === true ? { apparmorProfile } : {}),
  }
}

/** @returns the settings and why, `undefined` when there are none, or `false` when it is not such a list. */
function parseUnusable(value: unknown): SandboxRecord['unusable'] | false {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const unusable: Partial<Record<CommandsNetwork, string>> = {}
  for (const [setting, why] of Object.entries(value as Record<string, unknown>)) {
    if (!NETWORK_SETTINGS.includes(setting as CommandsNetwork) || typeof why !== 'string') return false
    unusable[setting as CommandsNetwork] = why
  }
  return Object.keys(unusable).length === 0 ? undefined : unusable
}

function isSandboxProblem(value: unknown): value is SandboxProblem {
  if (typeof value !== 'object' || value === null) return false
  const fields = value as Record<string, unknown>
  return PROBLEM_KINDS.includes(fields['kind'] as SandboxProblemKind) && typeof fields['message'] === 'string'
}

/** The pinned dsh's rows and default composition, as the lockdown check takes them. */
export interface PinFiles {
  readonly pinnedRows: readonly PinnedRow[]
  readonly pinnedDefaults: readonly DumpRow[]
  /** The modules dsh's install asks for and leaves out (`optional-modules.json`): see modules.ts. */
  readonly optionalModules: readonly string[]
}

/**
 * Read the pin files from an installed pin folder, after checking them against the pin's digest built into this
 * Fieldbook (PIN_DIGEST: pinDigest, over every one of PIN_FILES). The rows, the default composition and the optional
 * modules are parsed from the very bytes that were checked.
 * @throws PinFilesError when a file is missing or the digest differs; InstallError when one cannot be read.
 */
export async function readPinFiles(pinDir: string, expected: string = PIN_DIGEST): Promise<PinFiles> {
  let files: ReadonlyMap<string, Buffer>
  try {
    files = await readPinBytes(pinDir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const path = (error as NodeJS.ErrnoException).path
    if (code === 'ENOENT') throw new PinFilesError(`Fieldbook's pin files in ${pinDir} are not complete: ${path ?? 'one of them'} is missing. Run fieldbook setup again.`)
    // A named pipe or a device in place of one, or one far larger than the pin's: not the pin setup installed.
    if (error instanceof NotPlainFileError) throw new PinFilesError(`Fieldbook's pin files in ${pinDir} are not as setup installs them: ${error.message} Run fieldbook setup again.`)
    throw new InstallError(`Fieldbook's pin files in ${pinDir} cannot be read (${error instanceof Error ? error.message : String(error)}). Run fieldbook setup again.`)
  }
  if (pinDigestOf(files) !== expected) {
    throw new PinFilesError(
      `Fieldbook's pin files in ${pinDir} are not the ones this Fieldbook was built with: one of ${PIN_FILES.join(', ')} differs. They decide what the privacy check accepts and what setup installs, so Fieldbook does not start the agent with them. Run fieldbook setup again.`,
    )
  }
  const text = (name: string): string => files.get(name)?.toString('utf8') ?? ''
  try {
    const optionalModules: unknown = JSON.parse(text('optional-modules.json'))
    if (!Array.isArray(optionalModules) || !optionalModules.every((name) => typeof name === 'string' && name !== '' && !name.includes('..'))) {
      throw new Error('optional-modules.json is not a list of module names')
    }
    return { pinnedRows: parsePinnedRows(text('rows-web.json')), pinnedDefaults: parsePinnedDefaults(text('dump-default-web.yml')), optionalModules: optionalModules as string[] }
  } catch (error) {
    throw new InstallError(`Fieldbook's pin files in ${pinDir} cannot be read (${error instanceof Error ? error.message : String(error)}). Run fieldbook setup again.`)
  }
}

export async function writeInstall(file: string, record: InstallRecord): Promise<void> {
  const checked = parseInstall(record, file)
  await writeFileAtomic(file, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** dsh's own launcher in an install, and its version. */
export interface DshLauncher {
  /** The JavaScript file `node` runs: dsh's package's `bin`. */
  readonly launcher: string
  readonly version: string
}

/**
 * Find dsh's launcher the way npm would: the `bin` of `node_modules/@deepseek-ai/dsh/package.json`.
 * @throws InstallError when dsh is not installed there.
 */
export async function resolveDshLauncher(dshRoot: string): Promise<DshLauncher> {
  const packageDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh')
  let manifest: Record<string, unknown>
  try {
    const bytes = await readPlainFile(join(packageDir, 'package.json'), { maxBytes: MANIFEST_LIMIT, followLink: true })
    if (bytes === undefined) throw new Error('no package.json')
    manifest = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  } catch (error) {
    if (error instanceof NotPlainFileError) throw new InstallError(`DeepSeek Harness is not installed in ${dshRoot} as setup installs it: ${error.message} Run fieldbook setup.`)
    throw new InstallError(`DeepSeek Harness is not installed in ${dshRoot}. Run fieldbook setup.`)
  }
  const bin = manifest['bin']
  const entry = typeof bin === 'string' ? bin : typeof bin === 'object' && bin !== null ? (bin as Record<string, unknown>)['dsh'] : undefined
  const version = manifest['version']
  if (typeof entry !== 'string' || typeof version !== 'string') throw new InstallError(`${packageDir}/package.json does not name dsh's launcher.`)
  const launcher = resolve(packageDir, entry)
  // The launcher must be inside dsh's own package: a `bin` of "../../x" would run something else.
  const inside = relative(packageDir, launcher)
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new InstallError(`${packageDir}/package.json names a launcher outside dsh's package.`)
  return { launcher, version }
}
