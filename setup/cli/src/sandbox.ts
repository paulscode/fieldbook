// The sandbox check (PLAN §3.6): does bwrap work here, first with the arguments dsh gives it, then with Fieldbook's
// own script, exactly as the patch would carry it, in both settings of "Commands and the network"? And the one fix
// there is for Ubuntu 24.04 and later, whose AppArmor stops bwrap from making its namespace: a profile for bwrap.
//
// Nothing here changes the system but fixApparmor, which runs two commands with sudo, and only when asked to.
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { accessSync, constants, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { findReachableSockets, hiddenByRule, linkedFilesText, PROXY_PORT, sandboxFolders, sandboxRunnerCommand, searchRoots, shellQuote, socketsFileText, throughProxy } from '@fieldbook/shared'
import type { CommandsNetwork, FieldbookPaths, SandboxProblem, SandboxProblemKind, SandboxRecord, SocketSearchResult } from '@fieldbook/shared'

/** bwrap's own arguments as dsh 0.2.2-rc.5 builds them for `workspace-write` (dsh-sandbox-local, bwrapProfileArgs). */
export function dshBwrapArguments(workspace: string): string[] {
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', workspace, workspace]
}

/** Where bwrap is looked for: the system's own folders, never PATH, where a folder of the person's could come first. */
const SYSTEM_FOLDERS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/run/current-system/sw/bin']

/** The system's setting that Ubuntu 24.04 and later turn on: AppArmor then decides who may make a user namespace. */
const APPARMOR_RESTRICTION = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'

/** How long one try of the sandbox may take. */
const PROBE_TIMEOUT_MS = 15_000

/** Where the AppArmor profile for bwrap goes. */
export const APPARMOR_FILE = '/etc/apparmor.d/bwrap'

const SETTINGS: readonly CommandsNetwork[] = ['ask', 'allow', 'per-site', 'every-site']

/** What the check found. */
export interface SandboxFinding {
  /** `works`: the script runs with at least one setting; otherwise why bwrap cannot be used. */
  readonly kind: 'works' | SandboxProblemKind
  /** The bwrap that was tried, as an absolute path. */
  readonly bwrap: string | undefined
  /** Its version, such as "0.9.0". */
  readonly version: string | undefined
  /** Sockets of services that commands could reach, for the script to hide (findReachableSockets). */
  readonly extraSockets: readonly string[]
  /** Whether the search for them read every folder in reach (socketsToKeep keeps the list before when not). */
  readonly socketsComplete: boolean
  /** Why not: its time was up, or there were folders deeper than it looks. */
  readonly socketsStopped?: 'time' | 'depth' | undefined
  /** The settings the script failed with, and bwrap's own words. */
  readonly unusable: Readonly<Partial<Record<CommandsNetwork, string>>>
  /** What bwrap said when it could not make its sandbox at all. */
  readonly detail: string | undefined
}

export interface SandboxCheckOptions {
  readonly paths: FieldbookPaths
  readonly env: NodeJS.ProcessEnv
  /** How long the search for sockets may take. SOCKET_SEARCH_MS when left out. */
  readonly socketTimeMs?: number
  /** The bwrap to try, instead of the one findBwrap finds; `null` for none (tests). */
  readonly bwrap?: string | null
  /** Where to look for sockets besides the home folder, instead of every file system (tests: overrides). */
  readonly socketRoots?: readonly string[] | undefined
  /** The Node the proxy's forwarder runs with in the sandbox: Fieldbook's own; this process's when left out. */
  readonly nodePath?: string | undefined
}

/**
 * Find bwrap in the system's folders (SYSTEM_FOLDERS), never on PATH: the sandbox script runs it, and --fix-sandbox
 * writes an AppArmor profile for it as root, so it must be the system's. It counts only where it is the system's
 * (systemBwrap): owned by root and writable by root alone, as is the folder it is really in.
 * @param _env - the environment, which no longer decides where bwrap is.
 */
export function findBwrap(_env?: NodeJS.ProcessEnv): string | undefined {
  for (const folder of SYSTEM_FOLDERS) {
    const candidate = join(folder, 'bwrap')
    if (systemBwrap(candidate)) return candidate
  }
  return undefined
}

/**
 * Whether a bwrap is the system's: a program, owned by root and writable by no one else, and so is the folder its
 * real file is in (its links followed: NixOS's is in the Nix store).
 */
export function systemBwrap(candidate: string, { rootUid = 0 }: { rootUid?: number } = {}): boolean {
  try {
    accessSync(candidate, constants.X_OK)
    const real = realpathSync(candidate)
    const file = statSync(real)
    const folder = statSync(dirname(real))
    const rootOnly = (stats: Stats): boolean => stats.uid === rootUid && (stats.mode & 0o022) === 0
    return file.isFile() && rootOnly(file) && rootOnly(folder)
  } catch {
    return false
  }
}

/** Whether AppArmor decides who may make a user namespace here (stock Ubuntu 24.04 and later). */
export function apparmorRestrictsNamespaces(): boolean {
  try {
    return readFileSync(APPARMOR_RESTRICTION, 'utf8').trim() === '1'
  } catch {
    return false
  }
}

/**
 * Try the sandbox: bwrap with dsh's own arguments and no network, running `true`; then, where that works, the script
 * the patch would carry, with each setting of the network, the same way. The sockets found are handed to the script
 * as the agent's are, in a file of them it reads when it starts (socketsFile), not written into it: with some hundreds
 * of them the script, one argument of /bin/sh, would pass the kernel's limit on one argument (E2BIG).
 */
export async function checkSandbox(options: SandboxCheckOptions): Promise<SandboxFinding> {
  const { paths, env } = options
  const bwrap = options.bwrap === undefined ? findBwrap(env) : (options.bwrap ?? undefined)
  const none = { extraSockets: [], socketsComplete: true, unusable: {} }
  if (bwrap === undefined) return { kind: 'bwrap-missing', bwrap: undefined, version: undefined, detail: undefined, ...none }
  const version = /bubblewrap (\S+)/.exec(run(bwrap, ['--version']).stdout)?.[1]
  const workspace = mkdtempSync(join(tmpdir(), 'fieldbook-sandbox-check-'))
  let listFolder: string | undefined
  try {
    // The list, outside the folder the try's command may write in.
    listFolder = mkdtempSync(join(tmpdir(), 'fieldbook-sandbox-list-'))
    const plain = run(bwrap, [...dshBwrapArguments(workspace), '--unshare-net', '--', 'true'])
    if (plain.status !== 0) {
      return { kind: apparmorRestrictsNamespaces() ? 'apparmor' : 'refused', bwrap, version, detail: firstLine(plain.stderr), ...none }
    }
    const sockets = await searchSockets(paths, env, options.socketTimeMs, options.socketRoots)
    const socketsFile = join(listFolder, 'hidden-sockets')
    const listText = socketsFileText(sockets.sockets)
    writeFileSync(socketsFile, listText, { mode: 0o600 })
    // The sockets as listed (each also where it leads), not the folders the list names to hide whole.
    const listed = listText.split('\n').filter((line) => line.startsWith('/'))
    // A hard link in the folder to a file outside it, and a plan that keeps it read-only, as the supervisor writes one
    // (linked-protection.ts): so the script's reading of the plan, and bwrap's mount of one file, are tried too.
    const real = realpathSync(workspace)
    writeFileSync(join(listFolder, 'store'), '')
    try {
      linkSync(join(listFolder, 'store'), join(real, 'linked'))
    } catch {
      // A file system without hard links: a plain file, kept read-only all the same.
      writeFileSync(join(real, 'linked'), '')
    }
    const linkedFile = join(listFolder, 'linked-files')
    writeFileSync(linkedFile, linkedFilesText([{ real, ok: true, plan: { pins: [], files: [join(real, 'linked')], folders: [] } }]), { mode: 0o600 })
    const unusable: Partial<Record<CommandsNetwork, string>> = {}
    const nodePath = options.nodePath ?? process.execPath
    for (const network of SETTINGS) {
      if (throughProxy(network)) {
        const why = await tryProxy(bwrap, paths, env, { socketsFile, listed, linkedFile }, workspace, network, nodePath)
        if (why !== undefined) unusable[network] = why
        continue
      }
      const [shell = '/bin/sh', ...script] = sandboxRunnerCommand({ bwrapPath: bwrap, ...sandboxFolders(paths), home: homeOf(env), socketsFile, linkedFile, network })
      // Tried twice before it counts: a socket the script saw can go before bwrap mounts over it (a program that
      // ended meanwhile), and bwrap then fails on its path, which says nothing of the setting.
      // The command tries to append to the hard-linked file, which the plan keeps read-only, and says so where it could.
      const probe = ['/bin/sh', '-c', `if { : >> "$1"; } 2>/dev/null; then echo ${WROTE_LINKED}; fi`, 'fieldbook-check', join(real, 'linked')]
      let tried = run(shell, [...script, ...dshBwrapArguments(workspace), '--', ...probe])
      if (tried.status !== 0) tried = run(shell, [...script, ...dshBwrapArguments(workspace), '--', ...probe])
      if (tried.status !== 0 && !vanishedSocket(tried.stderr, listed, homeOf(env))) unusable[network] = firstLine(tried.stderr) || `it ended with exit code ${tried.status ?? 'none'}`
      else if (tried.stdout.includes(WROTE_LINKED)) unusable[network] = 'a command in the sandbox could change a file that is also somewhere else (a hard link): the read-only mount did not hold'
    }
    const kind = Object.keys(unusable).length === SETTINGS.length ? 'script' : 'works'
    return { kind, bwrap, version, extraSockets: sockets.sockets, socketsComplete: sockets.complete, socketsStopped: sockets.stopped, unusable, detail: undefined }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    if (listFolder !== undefined) rmSync(listFolder, { recursive: true, force: true })
  }
}

/** What the try's command prints where it could append to the hard-linked file the plan keeps read-only. */
const WROTE_LINKED = 'fieldbook-wrote-linked'

/** What the try of the proxy's way through the sandbox hears back, through the forwarder and a socket of its own. */
const PROXY_TRY_WORD = 'fieldbook-proxy-ok'

/**
 * Try the script with the proxy, as a command of a session would run: a socket of the try's own stands for the
 * supervisor's, in a folder of its own, and a command in the sandbox connects to the forwarder's port and must hear
 * that socket's word. So bwrap mounting a socket, the forwarder running with Fieldbook's Node, and the port are all
 * tried. Twice before it counts, as for the other settings.
 * @returns why it does not work, or `undefined` when it does.
 */
async function tryProxy(bwrap: string, paths: FieldbookPaths, env: NodeJS.ProcessEnv, sockets: { socketsFile: string; listed: readonly string[]; linkedFile: string }, workspace: string, network: CommandsNetwork, nodePath: string): Promise<string | undefined> {
  const folder = mkdtempSync(join(tmpdir(), 'fbp-'))
  const sessionId = 'fieldbook-check'
  const server = createServer((connection) => connection.end(PROXY_TRY_WORD))
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(join(folder, sessionId), resolve))
    const [shell = '/bin/sh', ...script] = sandboxRunnerCommand({ bwrapPath: bwrap, ...sandboxFolders(paths), home: homeOf(env), socketsFile: sockets.socketsFile, linkedFile: sockets.linkedFile, network, proxy: { socketsDir: folder, nodePath } })
    const command = [nodePath, '-e', `require('node:net').connect(${PROXY_PORT},'127.0.0.1').on('data',(d)=>{process.stdout.write(d);process.exit(0)}).on('error',()=>process.exit(3))`]
    let why: string | undefined
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tried = await runAsync(shell, [...script, ...dshBwrapArguments(workspace), '--', ...command], { ...process.env, DSH_SESSION_ID: sessionId })
      if (tried.status === 0 && tried.stdout === PROXY_TRY_WORD) return undefined
      if (tried.status !== 0 && vanishedSocket(tried.stderr, sockets.listed, homeOf(env))) return undefined
      why = firstLine(tried.stderr) || `the command in the sandbox could not reach Fieldbook's proxy (exit code ${tried.status ?? 'none'})`
    }
    return why
  } catch (error) {
    return `the try could not be made: ${error instanceof Error ? error.message : String(error)}`
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Run a program, while this process goes on (it serves the try's socket). */
function runAsync(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), PROBE_TIMEOUT_MS)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ status: null, stdout, stderr: error.message })
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

/**
 * Look for sockets commands could reach that the script does not already hide (/run and /tmp are emptied, and the
 * home's ssh and gpg folders are hidden by a rule of their own): in every file system mounted, and the home folder
 * (searchRoots), not in Fieldbook's own folders, which commands do not see.
 */
export async function searchSockets(paths: FieldbookPaths, env: NodeJS.ProcessEnv, timeLimitMs = SOCKET_SEARCH_MS, roots?: readonly string[]): Promise<{ sockets: string[]; complete: boolean; stopped?: 'time' | 'depth' }> {
  const home = homeOf(env)
  const exclude = sandboxFolders(paths).hiddenFolders
  // Every file system to SOCKET_DEPTH folders below its mount point (looked in from there, even below a folder that
  // cannot be read), and the home folder to SOCKET_DEPTH below it; the two at once.
  const [mounts, inHome] = await Promise.all([
    findReachableSockets({ roots: (roots ?? (await searchRoots(undefined))).filter((root) => home === undefined || !(root === home || root.startsWith(`${home}/`))), maxDepth: SOCKET_DEPTH, exclude: [...exclude, ...(home === undefined ? [] : [home])], timeLimitMs }),
    home === undefined ? ({ sockets: [], complete: true } satisfies SocketSearchResult as SocketSearchResult) : findReachableSockets({ roots: [home], maxDepth: SOCKET_DEPTH, exclude, timeLimitMs }),
  ])
  const sockets = [...new Set([...mounts.sockets, ...inHome.sockets])].sort()
  const stopped = mounts.stopped === 'time' || inHome.stopped === 'time' ? 'time' : mounts.stopped ?? inHome.stopped
  return { sockets: sockets.filter((socket) => !hiddenByRule(socket, home)), complete: stopped === undefined, ...(stopped === undefined ? {} : { stopped }) }
}

/** How long the longer search for sockets may take: doctor's, and a first setup's when its own runs out of time. */
export const LONG_SOCKET_SEARCH_MS = 60_000

/** How many folders below a mount point, or the home folder, the search looks. */
export const SOCKET_DEPTH = 8

/** How long the search for sockets may take. */
export const SOCKET_SEARCH_MS = 20_000

/**
 * The sockets to keep in install.json after a search, given those kept before. A search that ran out of time adds
 * what it found to the list before, and drops nothing: what it did not see may still be there. A whole search gives
 * its own list; with `keep`, the list before is kept as well (setup, so that a socket gone since it last ran does not
 * change the patch, and with it the agent; doctor drops it).
 */
export function socketsToKeep(before: readonly string[], found: { readonly sockets: readonly string[]; readonly complete: boolean }, { keep = false }: { keep?: boolean } = {}): string[] {
  return [...new Set([...(found.complete && !keep ? [] : before), ...found.sockets])].sort()
}

/**
 * Whether a failure of the script, tried twice, says nothing of the setting: bwrap failed on a socket the script hides
 * (a listed one, or one in the home's ssh and gpg folders) that went while it ran. Only where the path bwrap names is
 * no longer there, or bwrap could not find it ("No such file", "Can't mkdir parents"). One that fails again on a path
 * still there (bubblewrap 0.4 cannot mount a file over a socket) counts, as any other failure does.
 */
export function vanishedSocket(stderr: string, sockets: readonly string[], home: string | undefined, exists: (path: string) => boolean = existsOrLink): boolean {
  const hidden = (path: string): boolean => sockets.includes(path) || (home !== undefined && (path.startsWith(`${home}/.ssh/`) || path.startsWith(`${home}/.gnupg/`)))
  const named = [...sockets.filter((socket) => stderr.includes(socket)), ...[...stderr.matchAll(/(\/[^\s:'"]+)/g)].map((match) => (match[1] ?? '').replace(/^\/(newroot|oldroot)(?=\/)/, ''))].filter(hidden)
  if (named.length === 0) return false
  if (/No such file|Can't mkdir parents/.test(stderr)) return true
  return named.some((path) => !exists(path))
}

function existsOrLink(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** What install.json records for a finding: the script where it works, and otherwise why there is none. */
export function sandboxRecordOf(finding: SandboxFinding, message: string): { sandbox: SandboxRecord | null; sandboxProblem: SandboxProblem | undefined } {
  if (finding.kind !== 'works' || finding.bwrap === undefined) return { sandbox: null, sandboxProblem: { kind: finding.kind === 'works' ? 'refused' : finding.kind, message } }
  const unusable = Object.keys(finding.unusable).length === 0 ? {} : { unusable: { ...finding.unusable } }
  return { sandbox: { bwrap: finding.bwrap, extraSockets: [...finding.extraSockets], ...unusable }, sandboxProblem: undefined }
}

/**
 * Which setting of "Commands and the network" the sandbox can give: `ask` only where the script works with it. For
 * bwrap's finding and for macOS's (seatbelt.ts) alike.
 */
export function canAsk(finding: { readonly kind: string; readonly unusable: Readonly<Partial<Record<CommandsNetwork, string>>> }): boolean {
  return finding.kind === 'works' && finding.unusable.ask === undefined
}

// --- What a finding means, in words (PLAN §3.6) ---

/** A setting of "Commands and the network", in the words setup and doctor say it in. */
export function commandsNetworkWords(network: CommandsNetwork): string {
  switch (network) {
    case 'per-site':
      return 'commands reach the network only through Fieldbook\'s proxy, which asks you for each site ("Ask per site")'
    case 'every-site':
      return 'commands reach every site on the internet through Fieldbook\'s proxy, and ask for hosts on your network ("Every site")'
    case 'ask':
      return 'commands have no network, and ask to run outside the sandbox when they need it ("Off")'
    case 'allow':
      return 'commands may use the network ("Allowed")'
  }
}


/** What happens without the sandbox script: dsh's own sandbox, and what it does not do. */
export const WEAKER_SANDBOX =
  "Fieldbook works without it: DeepSeek Harness falls back to its own, weaker sandbox, in which commands the agent runs still write only in the project folder, but can use the network, reach your desktop session and read Fieldbook's token."

/** What the AppArmor fix costs (A14): said wherever the fix is offered. */
export const APPARMOR_COST =
  'What it costs: any program on this computer can then make a user namespace through bwrap, which Ubuntu restricts on purpose, to shrink what an attacker who already runs code here can reach in the kernel.'

export interface SandboxWords {
  readonly ok: boolean
  /** One line: what was found. */
  readonly headline: string
  /** What it means and what to do, a line each. */
  readonly lines: readonly string[]
}

/**
 * A finding in words: what works, what does not and why, and what to do.
 * @param install - how to install bubblewrap on this system (installCommand), when known.
 */
export function describeSandbox(finding: SandboxFinding, install: string | undefined): SandboxWords {
  const version = finding.version === undefined ? '' : ` (bubblewrap ${finding.version})`
  const network = 'With that, "Commands and the network" is "Allowed": commands do not ask before using the network.'
  switch (finding.kind) {
    case 'works': {
      if (finding.unusable.ask !== undefined) {
        return {
          ok: false,
          headline: `The sandbox works${version}, but cannot keep commands off the network here: ${finding.unusable.ask}`,
          lines: ["Commands the agent runs still write only in the project folder and cannot see Fieldbook's files; with the network, they can reach your desktop's X11 server, through its abstract socket.", network],
        }
      }
      return {
        ok: true,
        headline: `The sandbox works${version}: commands the agent runs write only in the project folder, cannot see Fieldbook's files or your desktop session, and have no network of their own: only what "Commands and the network" gives them.`,
        lines: [
          ...(finding.unusable['per-site'] === undefined
            ? []
            : [
                `This computer's sandbox cannot give commands Fieldbook's proxy (${finding.unusable['per-site']}), so "Commands and the network" is "Off" here: a command that needs the network asks to run outside the sandbox.`,
              ]),
          ...(finding.unusable.allow === undefined
            ? []
            : [
                `With "Commands and the network" set to "Allowed", this bwrap cannot run Fieldbook's script (${finding.unusable.allow}), so DeepSeek Harness's own sandbox would be used then, which does not hide Fieldbook's files or your desktop session from commands. bubblewrap 0.5 or newer can.`,
              ]),
        ],
      }
    }
    case 'apparmor':
      return {
        ok: false,
        headline: 'The sandbox cannot start: AppArmor stops bwrap from making its namespace, as Ubuntu 24.04 and later do until a profile allows it.',
        lines: [WEAKER_SANDBOX, network, ...apparmorFix(finding.bwrap)],
      }
    case 'bwrap-missing':
      return {
        ok: false,
        headline: 'The sandbox cannot start: bwrap, from the package bubblewrap, is not installed.',
        lines: [
          WEAKER_SANDBOX,
          network,
          `To have the sandbox, install bubblewrap, then run fieldbook setup again: ${install ?? "install the package bubblewrap with your system's package manager"}.`,
          ...(apparmorRestrictsNamespaces() ? ['On this system bwrap will then also need an AppArmor profile; setup will say how.'] : []),
        ],
      }
    case 'refused':
      return {
        ok: false,
        headline: `The sandbox cannot start: bwrap${version} cannot make its sandbox here${finding.detail === undefined || finding.detail === '' ? '' : ` (${finding.detail})`}.`,
        lines: [
          WEAKER_SANDBOX,
          network,
          'This happens where the system does not let ordinary users make user namespaces (the settings kernel.unprivileged_userns_clone and user.max_user_namespaces), and inside some containers.',
        ],
      }
    case 'script':
      return {
        ok: false,
        headline: `The sandbox cannot be used: bwrap${version} works, but Fieldbook's sandbox script failed (${finding.unusable.ask ?? finding.unusable.allow ?? 'no reason given'}).`,
        lines: [WEAKER_SANDBOX, network],
      }
  }
}

/** The fix for the AppArmor case, as shown: the profile, the two commands, the cost, and how to have setup run them. */
function apparmorFix(bwrap: string | undefined): string[] {
  if (bwrap === undefined) return []
  let profile: string
  try {
    profile = apparmorProfile(realBwrap(bwrap))
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)]
  }
  return [
    `The fix needs sudo, once: this AppArmor profile for bwrap, in ${APPARMOR_FILE},`,
    '',
    ...profile.trimEnd().split('\n').map((line) => `    ${line}`),
    '',
    'and these two commands to write and load it:',
    ...apparmorCommands().map((command) => `    ${command}`),
    APPARMOR_COST,
    'fieldbook setup --fix-sandbox runs those two commands for you, after showing them.',
  ]
}

// --- The AppArmor profile, for Ubuntu 24.04 and later ---

/**
 * The AppArmor profile that lets bwrap make its namespace, as Ubuntu documents it, for the bwrap at this path.
 * @throws when the path cannot be written into a profile as it is (a space, a quote).
 */
export function apparmorProfile(bwrap: string): string {
  if (!/^\/[A-Za-z0-9._+/-]+$/.test(bwrap)) throw new Error(`The path of bwrap (${bwrap}) cannot be written into an AppArmor profile as it is.`)
  return ['abi <abi/4.0>,', 'include <tunables/global>', '', `profile bwrap ${bwrap} flags=(unconfined) {`, '  userns,', '', '  include if exists <local/bwrap>', '}', ''].join('\n')
}

/** tee, from the system's own folder, as sudo runs it: never one PATH names. */
export const TEE = '/usr/bin/tee'

/** apparmor_parser, from the system's own folders (/usr/sbin, or /sbin where that is not the same). */
export function apparmorParser(exists: (path: string) => boolean = existsSync): string {
  return ['/usr/sbin/apparmor_parser', '/sbin/apparmor_parser'].find(exists) ?? '/usr/sbin/apparmor_parser'
}

/** The two commands of the fix, as they are shown to the person. */
export function apparmorCommands(): string[] {
  return [`sudo ${TEE} ${APPARMOR_FILE} > /dev/null    (with the profile above as its input)`, `sudo ${apparmorParser()} -r ${APPARMOR_FILE}`]
}

/** The real file bwrap is: AppArmor attaches a profile to the program's path with its links followed. */
export function realBwrap(bwrap: string): string {
  try {
    return realpathSync(bwrap)
  } catch {
    return bwrap
  }
}

/**
 * Apply the fix: write the profile with sudo, then load it with sudo. sudo asks for a password on the terminal if it
 * needs one. A profile file that is there with other content is left alone.
 * @returns what went wrong, or what was done: whether the profile file was written here (`wrote`), or was there
 * already with this content and was only loaded.
 */
export function fixApparmor(bwrap: string): { readonly failed: string } | { readonly failed?: undefined; readonly wrote: boolean } {
  const profile = apparmorProfile(realBwrap(bwrap))
  let existing: string | undefined
  try {
    existing = readFileSync(APPARMOR_FILE, 'utf8')
  } catch {
    existing = undefined
  }
  if (existing !== undefined && existing !== profile) {
    return { failed: `${APPARMOR_FILE} is already there, with other content. Fieldbook does not change it: compare it with the profile above, or remove it, then run fieldbook setup --fix-sandbox again.` }
  }
  if (existing === undefined) {
    const written = spawnSync(SUDO, [TEE, APPARMOR_FILE], { input: profile, stdio: ['pipe', 'ignore', 'inherit'], timeout: 300_000 })
    if (written.status !== 0) return { failed: `sudo ${TEE} ${shellQuote(APPARMOR_FILE)} did not succeed${written.error === undefined ? '' : ` (${written.error.message})`}.` }
  }
  const parser = apparmorParser()
  const loaded = spawnSync(SUDO, [parser, '-r', APPARMOR_FILE], { stdio: 'inherit', timeout: 300_000 })
  if (loaded.status !== 0) return { failed: `sudo ${parser} -r ${APPARMOR_FILE} did not succeed${loaded.error === undefined ? '' : ` (${loaded.error.message})`}.` }
  return { wrote: existing === undefined }
}

/** sudo, from the system's own folder: never one PATH names first. */
export const SUDO = '/usr/bin/sudo'

function homeOf(env: NodeJS.ProcessEnv): string | undefined {
  const home = env['HOME']
  return home !== undefined && isAbsolute(home) ? home : undefined
}

function run(command: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.error === undefined ? (result.stderr ?? '') : `${result.error.message}\n${result.stderr ?? ''}` }
}

function firstLine(text: string): string {
  return (text.trim().split('\n')[0] ?? '').slice(0, 300)
}
