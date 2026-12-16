// dsh's `runnerCommand` on Windows: Fieldbook's own Node running Fieldbook's sandbox runner
// (shared/windows/fieldbook-sandbox.mjs, which says what it does), given what this configuration says as one argument.
// dsh adds its bwrap-style arguments and the command after it, as on every system.
//
// The runner is a file, not a script in the patch as on Linux and macOS: CreateProcessWithLogonW takes at most 1024
// characters of command line, and a Node program in an argument would be most of a 32767-character one. Its text and
// SHA-256 are built into the core (runner-digest.ts, written by scripts/windows-runner-digest.mjs), which installs it
// and checks the installed one, as it does the guard plugin.
//
// Seams for the chunks after this one:
// - W2 (setup's elevated step, setup/windows/sandbox-elevated.ps1, and the person's, sandbox-person.ps1; run by
//   setup/cli/src/windows-sandbox.ts): the two accounts and WINDOWS_SANDBOX_GROUP with both in it, each account's
//   password kept with DPAPI in the configuration folder (windowsSandboxAccounts names the files), the accounts'
//   profiles read-only to commands (what Windows labels Low there, AppData\LocalLow and the like, raised to Medium), the
//   filtering platform's filters for WINDOWS_SANDBOX_ACCOUNT and the proxy's one port. Still to do (W5, each run of
//   setup): read access for the group to Fieldbook's Node, dsh and this runner, and FILE_READ_ATTRIBUTES with
//   SYNCHRONIZE alone on each folder on the way to them in the profile, which Node's realpath looks at (acl.ts
//   RIGHTS.folderOnTheWay). Grants name the group by its SID, which an uninstall and a new install change: setup grants
//   again each time.
// - W3 (the session's ACLs, acl.ts and project-access.ts): each project granted to WINDOWS_SANDBOX_GROUP (never to an
//   account: the account's SID is one of the restricted token's, so a grant to it would let every project's commands
//   write there) and to projectWriteSid (of the folder and its generation, which project-access.ts renews from time
//   to time), and labelled Low integrity, inheritably, through the API; the protected names denied to the group. The supervisor keeps a marker per folder that the runner waits on (`access`).
// - W3 (the proxy on its fixed port, proxy/shared-port.ts): setup's filters let fieldbook-sandbox reach 127.0.0.1 on
//   the port recorded in HKLM\SOFTWARE\Fieldbook\Sandbox (ProxyPort) and nothing else; every session's proxy is
//   reached there, told apart by its secret, which the runner reads from the session's file in `proxy.portsDir`.
// - W5: the patch's `sandbox` row and the supervisor take this command when setup chose it, with `access`
//   (accessMarkersDir) and `proxy`; setup grants the reads (acl.ts readPlan, through reapplyAccess) and re-applies the
//   projects' grants each run; `fieldbook uninstall` runs removeAllAccess as the person with the accounts' SIDs as
//   `owners`, before the elevated step removes them; doctor shows AgentNetwork.sharedPortProblem
//   (proxyPortTakenMessage) and WindowsProjectAccess's findings; the port is read once per AgentNetwork (a new port
//   from setup takes a restart of the agent); "Forget this folder" calls WindowsProjectAccess.forget. Only a
//   session's own folder is granted: dsh's further writable folders are refused by the runner (no marker).
import { createHash, randomBytes } from 'node:crypto'
import { win32 } from 'node:path'
import type { CommandsNetwork } from '../config.ts'

/** The account commands run as when they have no network of their own (`ask`, `per-site`, `every-site`). */
export const WINDOWS_SANDBOX_ACCOUNT = 'fieldbook-sandbox'

/**
 * The account commands run as when they have the network (`allow`): Windows' filters leave it alone. Not
 * `fieldbook-sandbox-net` (WINDOWS-W1 D9): a local account's name has at most 20 characters, and that one has 21.
 */
export const WINDOWS_SANDBOX_NET_ACCOUNT = 'fieldbook-sandboxnet'

/** The local group both accounts are in, which projects are granted to (W3), for the account's own access check. */
export const WINDOWS_SANDBOX_GROUP = 'fieldbook-sandboxes'

/** What dsh looks for in a command's error output to tell that the runner, not the command, failed. */
export const WINDOWS_FAILURE_SIGNATURES: readonly string[] = ['fieldbook-sandbox: ']

/**
 * The folder in the supervisor's markers' folder (accessMarkersDir) where the runner leaves a note of each failure, which
 * the supervisor moves to its log (WindowsProjectAccess.collectRunnerNotes). The runner's RUNNER_NOTES_NAME.
 */
export const WINDOWS_RUNNER_NOTES_NAME = 'runner-notes'

/** The runner's file name, where the core installs it (windowsRunnerPath). */
export const WINDOWS_RUNNER_NAME = 'fieldbook-sandbox.mjs'

/** A sandbox account, and the file its password is kept in with DPAPI (the person's own; only they can read it back). */
export interface WindowsSandboxAccount {
  readonly name: string
  readonly passwordFile: string
}

/** What the runner needs to know. Every path is absolute (C:\…). */
export interface WindowsRunnerOptions {
  /** Which sandbox the options are for. */
  readonly kind: 'windows'
  /** Fieldbook's node.exe: the runner runs with it, and so does its second stage, as the account. */
  readonly nodePath: string
  /** The installed runner (windowsRunnerPath). */
  readonly scriptPath: string
  /** koffi's folder in Fieldbook's copy of dsh (windowsKoffiFolder). */
  readonly koffiFolder: string
  /** The local group both accounts are in (WINDOWS_SANDBOX_GROUP unless given). */
  readonly group?: string | undefined
  /** The account without network of its own, and the one with it. */
  readonly accounts: { readonly offline: WindowsSandboxAccount; readonly online: WindowsSandboxAccount }
  /** The setting: `allow` runs commands as the online account, every other one as the offline account. */
  readonly network: CommandsNetwork
  /** For `per-site` and `every-site`: the folder where the supervisor writes each session's proxy port and secret. */
  readonly proxy?: { readonly portsDir: string } | undefined
  /**
   * The folder of the supervisor's markers of the projects' permissions (project-access.ts: accessMarkersDir): each
   * command waits until every folder it may write in is ready there. Without it, commands run whatever the folder's
   * permissions are (W5 gives it wherever the supervisor keeps them).
   */
  readonly access?: { readonly dir: string } | undefined
}

/** Whether a sandbox script's options are the Windows runner's. */
export function isWindowsRunner<T extends object>(options: T | Omit<WindowsRunnerOptions, 'network'>): options is Omit<WindowsRunnerOptions, 'network'> {
  return 'kind' in options && options.kind === 'windows'
}

/** The two accounts, with their password files in Fieldbook's configuration folder. */
export function windowsSandboxAccounts(configDir: string): WindowsRunnerOptions['accounts'] {
  const account = (name: string): WindowsSandboxAccount => ({ name, passwordFile: win32.join(configDir, `${name}.dpapi`) })
  return { offline: account(WINDOWS_SANDBOX_ACCOUNT), online: account(WINDOWS_SANDBOX_NET_ACCOUNT) }
}

/** Where the core installs the runner: in the data folder, beside Node and dsh, readable by the accounts. */
export function windowsRunnerPath(dataDir: string): string {
  return win32.join(dataDir, 'windows', WINDOWS_RUNNER_NAME)
}

/** koffi in Fieldbook's copy of dsh, which dsh itself loads its Windows bindings from. */
export function windowsKoffiFolder(dshFolder: string): string {
  return win32.join(dshFolder, 'node_modules', 'koffi')
}

/** A plain absolute path of a drive, as the runner accepts them (its isPlainWindowsPath). */
function isPlainWindowsPath(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (!/^[A-Za-z]:\\/.test(path) || /[\0-\x1f"*?<>|/]/.test(path.slice(2)) || path.slice(2).includes(':')) return false
  const parts = path.slice(3).split('\\')
  return (parts.length === 1 && parts[0] === '') || parts.every((part, index) => (part !== '' || index === parts.length - 1) && part !== '.' && part !== '..')
}

/**
 * The runner's options, as its one argument: base64url JSON (no character Windows' command-line rules treat specially).
 * @throws when a path is not a plain absolute path, an account name is not plain, or a proxy setting has no folder.
 */
export function windowsRunnerArgument(options: WindowsRunnerOptions): string {
  const { network } = options
  if (!(['ask', 'allow', 'per-site', 'every-site'] as const).includes(network)) throw new Error('windowsRunnerCommand: network must be "per-site", "every-site", "ask" or "allow".')
  const proxied = network === 'per-site' || network === 'every-site'
  if (proxied && options.proxy === undefined) throw new Error('windowsRunnerCommand: per-site and every-site need the folder of the proxy ports.')
  const account = network === 'allow' ? options.accounts.online : options.accounts.offline
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(account.name)) throw new Error('windowsRunnerCommand: an account name must be a plain name of at most 20 characters.')
  if (options.group !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.group)) throw new Error('windowsRunnerCommand: the group must be a plain name.')
  const paths: [string, string][] = [
    ['nodePath', options.nodePath],
    ['scriptPath', options.scriptPath],
    ['koffiFolder', options.koffiFolder],
    ['passwordFile', account.passwordFile],
    ...(proxied && options.proxy !== undefined ? [['proxy', options.proxy.portsDir] as [string, string]] : []),
    ...(options.access !== undefined ? [['access', options.access.dir] as [string, string]] : []),
  ]
  for (const [name, path] of paths) if (!isPlainWindowsPath(path)) throw new Error(`windowsRunnerCommand: ${name} must be a plain absolute path (C:\\…).`)
  const value = {
    v: 1,
    account: account.name,
    group: options.group ?? WINDOWS_SANDBOX_GROUP,
    passwordFile: account.passwordFile,
    node: options.nodePath,
    koffi: options.koffiFolder,
    network,
    ...(proxied && options.proxy !== undefined ? { proxy: { portsDir: options.proxy.portsDir } } : {}),
    ...(options.access !== undefined ? { access: { dir: options.access.dir } } : {}),
  }
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/**
 * dsh's `runnerCommand` for the runner: Fieldbook's Node, the runner, its options.
 * @throws as windowsRunnerArgument does.
 */
export function windowsRunnerCommand(options: WindowsRunnerOptions): string[] {
  return [options.nodePath, options.scriptPath, windowsRunnerArgument(options)]
}

/** A new generation of a project's permissions: 16 random bytes, as 32 lowercase hexadecimal digits. */
export function newGeneration(): string {
  return randomBytes(16).toString('hex')
}

/** Whether a text is a generation as newGeneration makes them (the runner's isGeneration). */
export function isGeneration(text: unknown): text is string {
  return typeof text === 'string' && /^[0-9a-f]{32}$/.test(text)
}

/**
 * The SID a folder commands may write in is granted to, which the account's restricted token carries when dsh lets
 * commands write there: from the folder and its generation (project-access.ts makes a new one at a folder's first
 * session after the supervisor starts, and when it is idle; the folder's marker names it to the runner); the same as the runner's
 * projectWriteSid (a test holds them together). With no generation, the folder's own SID, which names its marker (and
 * its hard-linked files' record) and is what records from before generations granted. Case does not count.
 * @throws when the generation is not one newGeneration makes.
 */
export function projectWriteSid(folder: string, generation?: string): string {
  const key = win32.normalize(folder).replace(/(?<=.{3})\\+$/, '').toLowerCase()
  const hash = createHash('sha256').update('fieldbook-project\0', 'utf8').update(key, 'utf8')
  if (generation !== undefined) {
    if (!isGeneration(generation)) throw new Error("a project's generation is not 32 hexadecimal digits")
    hash.update(`\0${generation}`, 'utf8')
  }
  const digest = hash.digest()
  const first = (digest.readUInt32LE(0) % (2 ** 30 - 1)) + 1
  const second = (digest.readUInt32LE(4) % (2 ** 30 - 1)) + 1
  return `S-1-4-${first}-${second}-2`
}

/** The name of a folder's marker (and of its hard-linked files' record): its own SID, which no generation changes. */
export function projectMarkerName(folder: string): string {
  return projectWriteSid(folder)
}

/** Whether a SID has the shape of a project's SID (projectWriteSid): authority 4, three subauthorities, the last 2. */
export function isProjectSid(sid: string): boolean {
  return /^S-1-4-[1-9][0-9]{0,9}-[1-9][0-9]{0,9}-2$/.test(sid)
}
