// install.json: what setup installed, and where. Setup writes it; the agent reads it to know what to start and what
// to check it against. Options can name dsh and Node instead (tests, and development, use FIELDBOOK_DSH_ROOT and the
// running Node).
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { COMMANDS_NETWORK_SETTINGS, throughProxy } from '../config.ts'
import type { CommandsNetwork } from '../config.ts'
import type { DumpRow } from '../dump.ts'
import { ACCESS_NOT_CHECKED, checkOwnerOnly } from '../file-access.ts'
import type { AccessFacts } from '../file-access.ts'
import { parsePinnedDefaults, parsePinnedRows } from '../lockdown.ts'
import type { PinnedRow } from '../lockdown.ts'
import type { FieldbookPaths } from '../paths.ts'
import { PIN_FILES, pinDigestOf, readPinBytes } from '../pin.ts'
import { NotPlainFileError, readPlainFile } from '../plain-file.ts'
import type { SandboxRunner } from '../rows.ts'
import { FOLDER_LINE, sandboxFolders, socketFoldersToHide } from '../sandbox-runner.ts'
import { seatbeltFolders } from '../seatbelt-runner.ts'
import { linkedFilesFileOf } from '../linked-protection.ts'
import type { SeatbeltRunnerOptions } from '../seatbelt-runner.ts'
import { PIN_DIGEST } from './pin-digest.ts'
import { ACCESS_MARKERS_NAME } from '../windows/project-access.ts'
import { windowsSandboxAccounts, WINDOWS_SANDBOX_GROUP } from '../windows/runner.ts'
import type { WindowsRunnerOptions } from '../windows/runner.ts'
import { realPath } from '../own-folders.ts'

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
  readonly sandbox: SandboxRecord | SeatbeltRecord | WindowsSandboxRecord | null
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
  /**
   * Windows: whether setup put the fieldbook command's folder on the person's own Path (`added`), making that value
   * (`created`, there was none): uninstall takes it off only then, and removes the value only where setup made it.
   */
  readonly userPath?: 'added' | 'created'
}

/**
 * What installing DeepSeek Harness takes: said by setup before it installs, and by the extension's first run, in the
 * same words. Fieldbook's own installer (tarball-install.ts) downloads the pin's 597 tarballs, 157 MB on Linux, and
 * unpacks them: 5 to 9 s on GitHub's Linux runners and 19 to 23 s on its macOS runner, the download a few seconds of
 * it there (CI 52562901576, 52567418491); over a slower line the download takes most of it (157 MB at 20 Mbit/s is
 * about a minute). npm ci took 26 to 111 s in the clean-machine tests. On Windows, see dshDownload.
 */
export const DSH_DOWNLOAD = 'about 160 MB to download, under 1 GB on disk, under a minute'

/**
 * The same, for this system: on Windows writing the 39,000 files takes far longer. Fieldbook's own installer
 * (tarball-install.ts) takes 30 to 42 s for them on GitHub's runners, the download 2 to 5 s of it (CI 52562901576,
 * 52567418491, Defender off there), where npm ci took 5 to 7.5 minutes; the list of its files, their stats and the
 * sandbox's read access add under 10 s. With Defender looking at each file, and over a slower line (229 MB on Windows),
 * it takes longer: on a Windows Server 2019 VM with Defender on (the owner's run, 2026-12-29), the installer took
 * 194 s, 152 to 155 s of it unpacking, where npm ci took 3.5 minutes. So it says two to five minutes there.
 */
export function dshDownload(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'about 230 MB to download, under 1 GB on disk, two to five minutes' : DSH_DOWNLOAD
}

/**
 * The sandbox script on macOS, where setup found that sandbox-exec works with Fieldbook's profile (seatbelt-runner.ts):
 * the sandbox-exec it tried, and the settings the script failed with, as for bwrap.
 */
export interface SeatbeltRecord {
  readonly seatbelt: string
  readonly unusable?: Readonly<Partial<Record<CommandsNetwork, string>>>
}

/**
 * The sandbox on Windows, where setup set it up (its one elevated step: the two accounts, their group and the network
 * filters; WINDOWS-W1 §3): Fieldbook's runner (shared/windows/fieldbook-sandbox.mjs, installed by setup), koffi in
 * Fieldbook's copy of dsh, which the runner loads, and the SID the sandbox accounts' group had when setup granted the
 * folders to it (a new install of the accounts gives the group a new SID: setup grants everything again then).
 */
export interface WindowsSandboxRecord {
  readonly windowsRunner: string
  readonly koffi: string
  readonly groupSid: string
}

/** Whether install.json's sandbox is macOS's (Seatbelt) rather than bwrap's. */
export function isSeatbeltRecord(sandbox: SandboxRecord | SeatbeltRecord | WindowsSandboxRecord): sandbox is SeatbeltRecord {
  return 'seatbelt' in sandbox
}

/** Whether install.json's sandbox is Windows' (Fieldbook's runner, as the sandbox accounts). */
export function isWindowsSandboxRecord(sandbox: SandboxRecord | SeatbeltRecord | WindowsSandboxRecord): sandbox is WindowsSandboxRecord {
  return 'windowsRunner' in sandbox
}

/** The settings of "Commands and the network" a sandbox failed with when setup tried it: none for Windows'. */
export function unusableOf(sandbox: InstallRecord['sandbox']): Readonly<Partial<Record<CommandsNetwork, string>>> {
  return sandbox === null || isWindowsSandboxRecord(sandbox) ? {} : (sandbox.unusable ?? {})
}

/** The sockets install.json lists for the Linux script to hide: none for macOS's or Windows' sandbox, which have none. */
export function extraSocketsOf(sandbox: InstallRecord['sandbox']): readonly string[] {
  return sandbox === null || isSeatbeltRecord(sandbox) || isWindowsSandboxRecord(sandbox) ? [] : sandbox.extraSockets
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

const NETWORK_SETTINGS: readonly CommandsNetwork[] = COMMANDS_NETWORK_SETTINGS

const PROBLEM_KINDS: readonly SandboxProblemKind[] = ['bwrap-missing', 'apparmor', 'refused', 'script']

/**
 * What the sandbox script is made for on this computer, with one setting of "Commands and the network" (the patch
 * adds that): nothing where install.json records no bwrap that works, or where the script failed with this setting
 * when it was tried, and dsh's own sandbox is used. Fieldbook's own folders are hidden, with its copies of Node and dsh
 * readable (sandboxFolders). With `per-site` and `every-site`, the proxy's folder of sockets and the Node its
 * forwarder runs with: the Node that runs dsh (`nodePath`).
 * @param home - the person's home folder, where Docker Desktop keeps its sockets; `undefined` when not known.
 */
export function sandboxRunnerFor(
  paths: FieldbookPaths,
  sandbox: InstallRecord['sandbox'],
  network: CommandsNetwork,
  home: string | undefined,
  nodePath: string,
): SandboxRunner | undefined {
  if (sandbox === null) return undefined
  if (isSeatbeltRecord(sandbox)) return seatbeltRunnerFor(paths, sandbox, network, home)
  if (isWindowsSandboxRecord(sandbox)) return windowsRunnerFor(paths, sandbox, network, nodePath)
  // "Ask per site" or "Every site" where the proxy could not be made to work in the sandbox: the script without it,
  // which takes the network away ("Off"), rather than none, which would leave commands the network.
  if (throughProxy(network) && sandbox.unusable?.[network] !== undefined && sandbox.unusable.ask === undefined) {
    return { bwrapPath: sandbox.bwrap, ...sandboxFolders(paths), home, socketsFile: socketsFileOf(paths), linkedFile: linkedFilesFileOf(paths) }
  }
  if (sandbox.unusable?.[network] !== undefined) return undefined
  return {
    bwrapPath: sandbox.bwrap,
    ...sandboxFolders(paths),
    home,
    socketsFile: socketsFileOf(paths),
    linkedFile: linkedFilesFileOf(paths),
    ...(throughProxy(network) ? { proxy: { socketsDir: proxySocketsDir(paths), nodePath } } : {}),
  }
}

/**
 * The Seatbelt script's options (seatbelt-runner.ts), as sandboxRunnerFor's for bwrap: with a proxy setting the
 * script failed with, the script that takes the network away, where that one works.
 */
function seatbeltRunnerFor(paths: FieldbookPaths, sandbox: SeatbeltRecord, network: CommandsNetwork, home: string | undefined): Omit<SeatbeltRunnerOptions, 'network'> | undefined {
  const base = { kind: 'seatbelt' as const, sandboxExecPath: sandbox.seatbelt, ...seatbeltFolders(paths), home, linkedFile: linkedFilesFileOf(paths) }
  if (throughProxy(network) && sandbox.unusable?.[network] !== undefined && sandbox.unusable.ask === undefined) return base
  if (sandbox.unusable?.[network] !== undefined) return undefined
  return { ...base, ...(throughProxy(network) ? { proxy: { portsDir: proxySocketsDir(paths) } } : {}) }
}

/**
 * The Windows runner's options (windows/runner.ts): the accounts' password files in the configuration folder, the
 * supervisor's markers of the folders' permissions (which each command waits on), and with a proxy setting, the folder
 * of the sessions' proxy files.
 */
function windowsRunnerFor(paths: FieldbookPaths, sandbox: WindowsSandboxRecord, network: CommandsNetwork, nodePath: string): Omit<WindowsRunnerOptions, 'network'> {
  return {
    kind: 'windows',
    nodePath,
    scriptPath: sandbox.windowsRunner,
    koffiFolder: sandbox.koffi,
    group: WINDOWS_SANDBOX_GROUP,
    accounts: windowsSandboxAccounts(paths.configDir),
    // Windows' own joins: the runner takes only plain Windows paths (and so do the tests of this on other systems).
    access: { dir: win32.join(paths.stateDir, ACCESS_MARKERS_NAME) },
    ...(throughProxy(network) ? { proxy: { portsDir: win32.join(paths.dataDir, 'proxy') } } : {}),
  }
}

/**
 * The file the sandbox script reads the sockets to hide from when each command starts (SandboxRunnerOptions'
 * socketsFile): install.json's extraSockets, one a line, in the data folder, which commands do not see. Written from
 * install.json before each start of dsh and whenever setup or doctor add to the list; not in the patch, so that a
 * socket added changes nothing in the agent's configuration but what its next command is kept from.
 */
export const SOCKETS_FILE = 'hidden-sockets'

/**
 * The folder of the sessions' proxy sockets (proxy/network.ts), in the data folder: hidden from commands with the rest
 * of it, and mounted into each command one socket at a time, its session's.
 */
export function proxySocketsDir(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return join(paths.dataDir, 'proxy')
}

export function socketsFileOf(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return join(paths.dataDir, SOCKETS_FILE)
}

/** The file's text for a list of sockets. */
export function socketsFileText(sockets: readonly string[]): string {
  // Each with where it leads now, links followed, when that is elsewhere: the list is written when the agent starts,
  // and a command that removes a link of the person's on the way would otherwise leave the socket in reach there.
  const lines = [...new Set(sockets.filter(listableSocket).flatMap((socket) => [socket, realPath(socket)]).filter(listableSocket))]
  // And, for a long list, the folders that hold many of them, which the script hides whole where it can.
  return [...lines, ...socketFoldersToHide(lines).map((folder) => `${FOLDER_LINE}${folder}`)].map((line) => `${line}\n`).join('')
}

/** Whether a socket can be a line of the file: an absolute path on one line. */
export function listableSocket(socket: string): boolean {
  return isAbsolute(socket) && !/[\n\r\0]/.test(socket)
}

/**
 * Write the file of sockets to hide, mode 0600, in one step: only absolute paths on one line, as the script reads
 * them; a path with a line break or a NUL in it would be read as two, or as another.
 * @returns those left out, for the caller's log.
 */
export async function writeSocketsFile(paths: Pick<FieldbookPaths, 'dataDir'>, sockets: readonly string[]): Promise<string[]> {
  await writeFileAtomic(socketsFileOf(paths), socketsFileText(sockets.filter(listableSocket)), { mode: 0o600, dirMode: 0o700 })
  return sockets.filter((socket) => !listableSocket(socket))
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
    const seatbelt = fields['seatbelt']
    const bwrap = fields['bwrap']
    if (seatbelt !== undefined) sandboxRecord = parseSeatbelt(fields, problem)
    else if (fields['windowsRunner'] !== undefined) sandboxRecord = parseWindowsSandbox(fields, problem)
    else {
    if (typeof bwrap !== 'string' || !isAbsolute(bwrap)) throw problem('does not say whether the sandbox script is in use, or with which bwrap')
    const extraSockets = fields['extraSockets'] ?? []
    const usable = Array.isArray(extraSockets) && extraSockets.every((socket) => typeof socket === 'string' && isAbsolute(socket) && !/[\n\r\0]/.test(socket))
    if (!usable) throw problem('lists sockets for the sandbox to hide that are not absolute paths on one line')
    const unusable = parseUnusable(fields['unusable'])
    if (unusable === false) throw problem('lists settings the sandbox script failed with in a form Fieldbook does not know')
    sandboxRecord = { bwrap, extraSockets: extraSockets as string[], ...(unusable === undefined ? {} : { unusable }) }
    }
  }
  const sandboxProblem = record['sandboxProblem']
  if (sandboxProblem !== undefined && !isSandboxProblem(sandboxProblem)) throw problem('says why there is no sandbox in a form Fieldbook does not know')
  const madeFolders = record['madeFolders']
  if (madeFolders !== undefined && !(Array.isArray(madeFolders) && madeFolders.every((folder) => typeof folder === 'string' && isAbsolute(folder)))) {
    throw problem('lists the folders setup made by something that is not absolute paths')
  }
  const apparmorProfile = record['apparmorProfile']
  if (apparmorProfile !== undefined && typeof apparmorProfile !== 'boolean') throw problem('says whether setup wrote the AppArmor profile by something that is not true or false')
  const userPath = record['userPath']
  if (userPath !== undefined && userPath !== 'added' && userPath !== 'created') throw problem("says whether setup changed your Path by something that is not \"added\" or \"created\"")
  return {
    version: 1,
    node: { path: nodePath, version: nodeVersion },
    dsh: { root: dshRoot, version: dshVersion },
    core: { pin, guard, ...(coreFile === undefined ? {} : { file: coreFile }), ...(coreVersion === undefined ? {} : { version: coreVersion }) },
    sandbox: sandboxRecord,
    ...(sandboxProblem === undefined ? {} : { sandboxProblem: { kind: sandboxProblem.kind, message: sandboxProblem.message } }),
    ...(madeFolders === undefined ? {} : { madeFolders: [...(madeFolders as string[])] }),
    ...(apparmorProfile === true ? { apparmorProfile } : {}),
    ...(userPath === undefined ? {} : { userPath }),
  }
}

/** install.json's sandbox on macOS: `{seatbelt, unusable?}`, and nothing of bwrap's. */
function parseSeatbelt(fields: Record<string, unknown>, problem: (what: string) => Error): SeatbeltRecord {
  const seatbelt = fields['seatbelt']
  if (typeof seatbelt !== 'string' || !isAbsolute(seatbelt) || fields['bwrap'] !== undefined || fields['extraSockets'] !== undefined) {
    throw problem('does not say whether the sandbox script is in use, or with which sandbox-exec')
  }
  const unusable = parseUnusable(fields['unusable'])
  if (unusable === false) throw problem('lists settings the sandbox script failed with in a form Fieldbook does not know')
  return { seatbelt, ...(unusable === undefined ? {} : { unusable }) }
}

/** install.json's sandbox on Windows: `{windowsRunner, koffi, groupSid}`, and nothing else. */
function parseWindowsSandbox(fields: Record<string, unknown>, problem: (what: string) => Error): WindowsSandboxRecord {
  const { windowsRunner, koffi, groupSid } = fields
  if (typeof windowsRunner !== 'string' || !isAbsolute(windowsRunner) || typeof koffi !== 'string' || !isAbsolute(koffi) || Object.keys(fields).length !== 3) {
    throw problem("does not say where Fieldbook's sandbox runner and koffi are")
  }
  if (typeof groupSid !== 'string' || !/^S-1-5-21(-[0-9]{1,10}){4}$/.test(groupSid)) throw problem("gives the sandbox group's SID as something that is not one")
  return { windowsRunner, koffi, groupSid }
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

/**
 * Check the file of sockets to hide just before dsh starts: a plain file of the person's, mode 0600, holding exactly
 * the list install.json has. The sandbox script reads it at each command's start; what it holds only adds to what is
 * hidden, but a list cut short would hide less. The file belongs to the Linux sandbox (bwrap); who may reach it is
 * checked through file-access.ts, so that on another system it is a warning that it was not checked, never a pass.
 * @param facts - the person's user ID and the system; this process's when left out.
 * @returns the findings; none when it is as written.
 */
export async function checkSocketsFile(paths: Pick<FieldbookPaths, 'dataDir'>, sockets: readonly string[], facts: AccessFacts = {}): Promise<{ readonly code: string; readonly message: string; readonly warning?: true }[]> {
  const file = socketsFileOf(paths)
  const found = (what: string): { code: string; message: string }[] => [
    { code: 'sockets-file', message: `The list of sockets the sandbox hides, ${file}, ${what}. The sandbox script reads it at each command's start, so Fieldbook does not start dsh with it.` },
  ]
  let stats
  try {
    stats = await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return found('is missing')
    throw error
  }
  if (!stats.isFile()) return found('is not a plain file')
  const access = checkOwnerOnly(file, stats, 'exact', facts)
  if (access.kind === 'refused') return found(access.what)
  const notChecked = access.kind === 'not-checked' ? [{ code: ACCESS_NOT_CHECKED, message: `The list of sockets the sandbox hides, ${file}, ${access.what}.`, warning: true as const }] : []
  const text = socketsFileText(sockets)
  let written: Buffer | undefined
  try {
    written = await readPlainFile(file, { maxBytes: Math.max(1, Buffer.byteLength(text)) })
  } catch (error) {
    if (!(error instanceof NotPlainFileError)) throw error
    return found(error.tooLarge ? 'is not the list install.json has' : `is not a plain file: it is ${error.found}`)
  }
  return (written?.toString('utf8') ?? '') === text ? notChecked : found('is not the list install.json has')
}
