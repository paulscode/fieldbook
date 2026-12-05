// Fieldbook's sandbox runner for Windows: the program dsh runs every sandboxed command through, in place of its own
// restricted-token runner (DESIGN-platforms §4, WINDOWS-W1 §3). Plain JavaScript with nothing but Node's own modules
// and koffi, which it loads from Fieldbook's copy of dsh: it runs with Fieldbook's own Node, as
//
//   node.exe fieldbook-sandbox.mjs <options> <dsh's bwrap arguments> -- <command>
//
// where <options> is what Fieldbook's configuration says (runner.ts writes it, base64url JSON), and dsh adds the rest
// as it does on every system (sandbox-local's confine()). It runs the command as a sandbox account of its own, never
// as the person:
//
// 1. Here, as the person: dsh's arguments are checked against exactly what dsh 0.2.2-rc.5 gives (anything else, and
//    the command does not run); the account's password is read from the file the person's own process kept it in with
//    DPAPI (CryptUnprotectData: only the person's account can read it back); a desktop of the command's own is made,
//    in a window station apart from the person's, so that nothing of the person's desktop (windows, keystrokes, the
//    clipboard, the screen) is in its reach, with a SID made for this command alone that the account's restricted token
//    carries; a job that kills everything in it when this program ends, with the user-interface limits Chromium's
//    sandbox uses; and the second stage is started as the account (CreateProcessWithLogonW: Secondary Logon, one
//    interactive logon of the account per command), suspended, put in the job, then let run, with this program's own
//    standard handles.
// 2. In the second stage, as the account (this same file, `--stage2`): a WRITE_RESTRICTED copy of its own token, whose
//    restricting SIDs are the account's own, its logon SID (this command's alone), Everyone, the SID of each folder dsh
//    lets commands write in (projectWriteSid) and the desktop's SID. A write then needs an entry for one of those as
//    well as the account's own access: folders that "Users" or "Authenticated Users" may write (any folder made under
//    C:\, C:\Users\Public, C:\ProgramData) are not writable. Projects are granted (W3) to a group the sandbox accounts
//    are in, for the account's own check, and to the project's SID, for the restricted one, never to the account
//    itself: so a command can write only in the folders of its own session, not in every project Fieldbook was ever
//    given. The account's SID must be in the list all the same: what a program makes with no security of its own (the
//    named pipes Node and Rust programs talk to their child processes through) is writable by its owner, the account,
//    alone (measured: without it, Node cannot start a child process with pipes). The command's temp folder is made
//    for it in the account's profile, for its logon SID alone, and removed when it ends; the token's default DACL names
//    the logon SID, so that what the command makes and nothing names (its processes, events) is its own.
//    Its environment: the person's, as dsh gives it, with the account's profile and temp folder in place of the
//    person's, without what leads to a service of the person's (key agents, VS Code's sockets, askpass helpers), with
//    the session's proxy where commands have Fieldbook's, and safe.directory for each folder commands write in (the
//    project belongs to the person: git refuses another account's repository without it). A pwsh.exe the account
//    cannot read (one in the person's profile, a Store alias) becomes Windows PowerShell 5.1. Then the command runs
//    with that token (CreateProcessAsUser), in the job, on the private desktop.
//
// The command's exit code comes back through both stages. When either fails before the command runs, it says so on
// standard error after "fieldbook-sandbox: ", which is the failure signature dsh is given, and ends with 127.
//
// What the network may reach is not decided here: the account is chosen by the setting (fieldbook-sandbox has none
// but the proxy's port, fieldbook-sandboxnet has it), and Windows' filtering platform holds each account to it, set
// up once by setup's elevated step (W2).
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, hostname, userInfo } from 'node:os'
import { win32 } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

/** The runner's name: in its messages (dsh's failure signature is `${NAME}: `). */
export const NAME = 'fieldbook-sandbox'

/** The exit status when the runner, not the command, failed. */
export const FAILURE_STATUS = 127

/** The DPAPI entropy the account's password is kept with (the person's process protects it with the same). */
export const DPAPI_ENTROPY = 'fieldbook-sandbox'

/** The option a second stage is started with. */
export const STAGE2 = '--stage2'

/** The variables the second stage's instructions come in, numbered from 0: one variable holds at most 32767 characters. */
export const PAYLOAD_VARIABLE = 'FIELDBOOK_SANDBOX_STAGE2_'
const PAYLOAD_CHUNK = 30000

/** Windows' limit on a command line, in UTF-16 units, its NUL included. */
const COMMAND_LINE_LIMIT = 32767

/** CreateProcessWithLogonW's own limit on its command line. */
const LOGON_COMMAND_LINE_LIMIT = 1024

/** A failure of the runner, said on standard error with the failure signature. */
export class RunnerError extends Error {}

const fail = (message) => {
  throw new RunnerError(message)
}

// ---------------------------------------------------------------------------------------------------------------------
// What is decided without Windows: the options, dsh's arguments, quoting, the SIDs, the environment. Exported for tests.
// ---------------------------------------------------------------------------------------------------------------------

/** A plain absolute path of a drive (C:\…): no device or UNC form, no `.` or `..`, no forward slash, no line break. */
export function isPlainWindowsPath(path) {
  if (typeof path !== 'string' || !/^[A-Za-z]:\\/.test(path) || path.length > COMMAND_LINE_LIMIT) return false
  // eslint-disable-next-line no-control-regex
  if (/[\0-\x1f"*?<>|/]/.test(path.slice(2)) || path.slice(2).includes(':')) return false
  const parts = path.slice(3).split('\\')
  if (parts.length === 1 && parts[0] === '') return true
  return parts.every((part, index) => (part !== '' || index === parts.length - 1) && part !== '.' && part !== '..')
}

/** The options Fieldbook's configuration gives the runner (runner.ts encodes them): checked, or a RunnerError. */
export function decodeOptions(text) {
  let options
  try {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('not base64url')
    options = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
  } catch {
    fail("its options cannot be read, so the command was not run")
  }
  if (options === null || typeof options !== 'object' || options.v !== 1) fail('its options are not ones it knows, so the command was not run')
  const { account, passwordFile, node, koffi, network, proxy } = options
  if (typeof account !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(account)) fail('the sandbox account in its options is not a plain account name, so the command was not run')
  for (const [name, value] of [['passwordFile', passwordFile], ['node', node], ['koffi', koffi]]) {
    if (!isPlainWindowsPath(value)) fail(`${name} in its options is not a plain absolute path, so the command was not run`)
  }
  if (!['ask', 'allow', 'per-site', 'every-site'].includes(network)) fail('the network setting in its options is not one it knows, so the command was not run')
  const proxied = network === 'per-site' || network === 'every-site'
  if (proxied && (proxy === null || typeof proxy !== 'object' || !isPlainWindowsPath(proxy.portsDir))) fail('per-site and every-site need the folder of the proxy ports, so the command was not run')
  return { account, passwordFile, node, koffi, network, ...(proxied ? { proxy: { portsDir: proxy.portsDir } } : {}) }
}

/** dsh's own arguments before `--`, for read-only and workspace-write (sandbox-local's bwrapProfileArgs at rc.5). */
const FIXED_ARGUMENTS = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']

/**
 * dsh's arguments, exactly as dsh 0.2.2-rc.5 gives them: the fixed ones, then for workspace-write `--tmpfs /tmp` and
 * `--bind <root> <root>` for each folder commands may write in, then `--` and the command.
 * @returns the folders commands may write in (none in read-only), and the command; a RunnerError for anything else.
 */
export function parseDshArguments(args) {
  const unknown = "dsh's arguments are not the ones it knows, so the command was not run"
  if (!Array.isArray(args) || args.length < FIXED_ARGUMENTS.length + 2) fail(unknown)
  FIXED_ARGUMENTS.forEach((expected, index) => {
    if (args[index] !== expected) fail(unknown)
  })
  let at = FIXED_ARGUMENTS.length
  const writable = []
  if (args[at] === '--tmpfs') {
    if (args[at + 1] !== '/tmp') fail(unknown)
    at += 2
    while (args[at] === '--bind') {
      const [from, to] = [args[at + 1], args[at + 2]]
      if (typeof from !== 'string' || from !== to) fail(unknown)
      if (!isPlainWindowsPath(from)) fail('a folder dsh lets commands write in is not a plain absolute path, so the command was not run')
      const folder = trimFolder(from)
      if (/^[A-Za-z]:\\?$/.test(folder)) fail('a folder dsh lets commands write in is the top of a drive, so the command was not run')
      if (!writable.some((each) => sameFolder(each, folder))) writable.push(folder)
      at += 3
    }
    if (writable.length === 0) fail(unknown)
  }
  if (args[at] !== '--' || args.length < at + 2) fail(unknown)
  const command = args.slice(at + 1)
  if (command.some((word) => typeof word !== 'string' || word.includes('\0'))) fail(unknown)
  return { writable, command }
}

/** A folder without the backslash at its end (but a drive's top). */
function trimFolder(path) {
  return path.length > 3 ? path.replace(/\\+$/, '') : path
}

/** Whether two folders are the same one on Windows: case does not count. */
function sameFolder(a, b) {
  return folderKey(a) === folderKey(b)
}

/** A folder as the SIDs and comparisons take it: normalized, without the backslash at its end, in one case. */
export function folderKey(path) {
  return trimFolder(win32.normalize(path)).toLowerCase()
}

/** A SID of Fieldbook's own, of authority 4 (non-unique), from bytes: two subauthorities then `kind`. */
function sidFrom(digest, kind) {
  const first = (digest.readUInt32LE(0) % (2 ** 30 - 1)) + 1
  const second = (digest.readUInt32LE(4) % (2 ** 30 - 1)) + 1
  return `S-1-4-${first}-${second}-${kind}`
}

/**
 * The SID a folder commands may write in is granted to (setup's and the session's ACLs, W3), and that the account's
 * restricted token carries when dsh lets commands write there: from the folder alone, so that both sides find the
 * same one. Three subauthorities, the last 2, apart from dsh's own workspace SIDs (two) and temp SIDs (last 1).
 */
export function projectWriteSid(folder) {
  return sidFrom(createHash('sha256').update('fieldbook-project\0', 'utf8').update(folderKey(folder), 'utf8').digest(), 2)
}

/** A SID for one command's desktop, at random: the last subauthority 3. */
export function desktopSid(random = randomBytes(8)) {
  return sidFrom(random, 3)
}

/** Whether a string is a SID in its usual form. */
export function isSid(text) {
  return typeof text === 'string' && /^S-1-\d+(-\d+){1,14}$/.test(text)
}

/**
 * One argument as the C runtime (and Node, and PowerShell) splits a command line back: in double quotes where it has
 * a space, a tab or a double quote or is empty, with backslashes doubled before a quote.
 */
export function quoteArgument(word) {
  if (word.length > 0 && !/[ \t\n\v"]/.test(word)) return word
  let quoted = '"'
  let slashes = 0
  for (const character of word) {
    if (character === '\\') {
      slashes += 1
      continue
    }
    quoted += character === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${character}`
    slashes = 0
  }
  return `${quoted}${'\\'.repeat(slashes * 2)}"`
}

/**
 * A command line for argv. The program's own name is read by other rules (up to the next quote, no escapes), so it
 * must have no double quote in it.
 */
export function commandLine(argv, limit = COMMAND_LINE_LIMIT) {
  const [program, ...rest] = argv
  if (typeof program !== 'string' || program === '' || program.includes('"')) fail('the command has no program, or one with a double quote in its name, so it was not run')
  const line = [/[ \t]/.test(program) ? `"${program}"` : program, ...rest.map(quoteArgument)].join(' ')
  if (line.length >= limit) fail('the command is longer than Windows allows a command line to be, so it was not run')
  return line
}

/** An environment as CreateProcess takes it: `name=value` in UTF-16, each ended by a NUL, sorted by name, then a NUL. */
export function environmentBlock(environment) {
  const names = Object.keys(environment)
    .filter((name) => name !== '' && !name.includes('=') && !name.includes('\0') && typeof environment[name] === 'string' && !environment[name].includes('\0'))
    .sort((a, b) => {
      const [x, y] = [a.toUpperCase(), b.toUpperCase()]
      return x < y ? -1 : x > y ? 1 : 0
    })
  return Buffer.from(`${names.map((name) => `${name}=${environment[name]}\0`).join('')}\0`, 'utf16le')
}

/** A copy of an environment without the names given, whatever their case (Windows' names have none). */
function without(environment, names) {
  const drop = new Set(names.map((name) => name.toUpperCase()))
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !drop.has(name.toUpperCase())))
}

/** The value of a variable whatever its case, or undefined. */
function lookup(environment, name) {
  const found = Object.keys(environment).find((each) => each.toUpperCase() === name.toUpperCase())
  return found === undefined ? undefined : environment[found]
}

/** The person's profile and identity, which the account's take the place of (the second stage sets those). */
export const PROFILE_VARIABLES = [
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE', 'LOGONSERVER', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial', 'CLIENTNAME', 'SESSIONNAME',
]

/**
 * Variables that lead a command to a service of the person's outside the sandbox (the services themselves are out of
 * the account's reach, whatever they say), or that would change what the command trusts: the key agents, VS Code's CLI
 * and git sockets and its askpass helpers, git's and ssh's askpass, and NODE_EXTRA_CA_CERTS, as on Linux and macOS.
 */
export const UNSET_VARIABLES = [
  'SSH_AUTH_SOCK', 'GPG_AGENT_INFO', 'NODE_EXTRA_CA_CERTS', 'VSCODE_IPC_HOOK_CLI', 'VSCODE_GIT_IPC_HANDLE', 'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_MAIN', 'VSCODE_GIT_ASKPASS_EXTRA_ARGS', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE',
]

/** The proxy variables a command gets with its session's proxy, as on Linux and macOS. */
export const PROXY_URL_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'npm_config_proxy', 'npm_config_https_proxy']
const PROXY_OTHER_VARIABLES = [
  ['NO_PROXY', 'localhost,127.0.0.1,::1'],
  ['no_proxy', 'localhost,127.0.0.1,::1'],
  ['NODE_USE_ENV_PROXY', '1'],
]

/** The user name in a command's proxy variables, whose password is its session's secret (as on macOS). */
export const PROXY_USER = 'fieldbook'

/**
 * The session's proxy port and secret, from its file in the proxy folder, by the session ID dsh gives each command
 * (DSH_SESSION_ID, which the model cannot set): a name of letters, digits, - and _ of at most 64, a plain file holding
 * `<port> <64 hex digits>`. Undefined when there is none, or it is not that.
 */
export function readProxy(portsDir, sessionId, read = (file) => {
  if (!lstatSync(file).isFile()) return undefined
  return readFileSync(file, 'utf8')
}) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return undefined
  let text
  try {
    text = read(win32.join(portsDir, sessionId))
  } catch {
    return undefined
  }
  const match = typeof text === 'string' ? /^([1-9][0-9]{0,4}) ([0-9a-f]{64})(?:[ \r\n]|$)/.exec(text) : null
  if (match === null || Number(match[1]) > 65535) return undefined
  return { port: Number(match[1]), secret: match[2] }
}

/**
 * The command's environment as the runner gives it to the second stage: the person's (as dsh gives it), without the
 * person's profile, without UNSET_VARIABLES, with safe.directory for each folder commands write in (added to any
 * GIT_CONFIG_COUNT already there), and with the proxy when it is given. Proxy variables of the person's own are kept
 * only where commands have the network (`allow`); with `ask` they are dropped, with the proxy set from it.
 */
export function commandEnvironment(personal, { writable, network, proxy }) {
  const dropped = [...PROFILE_VARIABLES, ...UNSET_VARIABLES, ...(network === 'allow' ? [] : [...PROXY_URL_VARIABLES, ...PROXY_OTHER_VARIABLES.map(([name]) => name)])]
  const environment = without(personal, dropped)
  for (const name of Object.keys(environment)) if (name.toUpperCase().startsWith(PAYLOAD_VARIABLE)) delete environment[name]
  if (writable.length > 0) {
    const count = Number(lookup(environment, 'GIT_CONFIG_COUNT') ?? '0')
    const start = Number.isSafeInteger(count) && count >= 0 && count < 1000 ? count : 0
    const set = without(environment, ['GIT_CONFIG_COUNT'])
    const values = writable.flatMap((folder) => {
      const forward = folder.replaceAll('\\', '/')
      return [forward, `${forward}/*`]
    })
    values.forEach((value, index) => {
      set[`GIT_CONFIG_KEY_${start + index}`] = 'safe.directory'
      set[`GIT_CONFIG_VALUE_${start + index}`] = value
    })
    set.GIT_CONFIG_COUNT = String(start + values.length)
    Object.keys(environment).forEach((name) => delete environment[name])
    Object.assign(environment, set)
  }
  if (proxy !== undefined) {
    const url = `http://${PROXY_USER}:${proxy.secret}@127.0.0.1:${proxy.port}`
    for (const name of PROXY_URL_VARIABLES) environment[name] = url
    for (const [name, value] of PROXY_OTHER_VARIABLES) environment[name] = value
  }
  return environment
}

/** The few variables a Windows program needs to start, which the second stage is given beside its instructions. */
const STAGE2_BASE = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'COMPUTERNAME', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'PUBLIC', 'ALLUSERSPROFILE']

/** The second stage's environment: STAGE2_BASE from the person's, and the instructions, in pieces. */
export function stage2Environment(personal, payload) {
  const environment = {}
  for (const name of STAGE2_BASE) {
    const value = lookup(personal, name)
    if (value !== undefined) environment[name] = value
  }
  const text = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  for (let index = 0, at = 0; at < text.length || index === 0; index += 1, at += PAYLOAD_CHUNK) environment[`${PAYLOAD_VARIABLE}${index}`] = text.slice(at, at + PAYLOAD_CHUNK)
  return environment
}

/** The second stage's instructions, from its environment (and taken out of it), checked; or a RunnerError. */
export function readPayload(environment) {
  let text = ''
  for (let index = 0; lookup(environment, `${PAYLOAD_VARIABLE}${index}`) !== undefined; index += 1) text += lookup(environment, `${PAYLOAD_VARIABLE}${index}`)
  for (const name of Object.keys(environment)) if (name.toUpperCase().startsWith(PAYLOAD_VARIABLE)) delete environment[name]
  let payload
  try {
    payload = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
  } catch {
    fail('the second stage was given no instructions it can read, so the command was not run')
  }
  const { v, koffi, cwd, command, environment: commandEnv, sids } = payload ?? {}
  const strings = (list) => Array.isArray(list) && list.every((each) => typeof each === 'string')
  if (
    v !== 1 || !isPlainWindowsPath(koffi) || !isPlainWindowsPath(cwd) || !strings(command) || command.length === 0 || !strings(sids) || !sids.every(isSid) ||
    commandEnv === null || typeof commandEnv !== 'object' || !Object.values(commandEnv).every((value) => typeof value === 'string')
  ) {
    fail('the second stage was given instructions it does not know, so the command was not run')
  }
  return { koffi, cwd, command, environment: commandEnv, sids }
}

/** Windows PowerShell 5.1, always there, which a pwsh.exe the account cannot read is replaced with. */
export function windowsPowerShell(systemRoot) {
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * The command, with a pwsh.exe the account cannot read (in the person's profile, a Store alias) replaced by Windows
 * PowerShell 5.1: dsh chose it by the person's PATH. Its arguments (-NoLogo -NoProfile -NonInteractive -Command and
 * dsh's encoding preamble) mean the same to both.
 */
export function choosePowerShell(command, { systemRoot, readable }) {
  const [program, ...rest] = command
  if (!/^pwsh(\.exe)?$/i.test(win32.basename(program))) return command
  return readable(program) ? command : [windowsPowerShell(systemRoot), ...rest]
}

/**
 * The variables of the account's own profile and of the command's temp folder, for the second stage to set: where
 * Windows puts a profile's folders by default (a local account's are not redirected).
 */
export function profileVariables({ home, temp, user, domain }) {
  const drive = /^[A-Za-z]:/.test(home) ? home.slice(0, 2) : ''
  return {
    USERPROFILE: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length) || '\\',
    APPDATA: win32.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: win32.join(home, 'AppData', 'Local'),
    TEMP: temp,
    TMP: temp,
    USERNAME: user,
    USERDOMAIN: domain,
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Windows itself, through koffi (x64 and arm64: 8-byte pointers; the structures are laid out by hand).
// ---------------------------------------------------------------------------------------------------------------------

const INFINITE = 0xffffffff
const CREATE_SUSPENDED = 0x4
const CREATE_UNICODE_ENVIRONMENT = 0x400
const CREATE_NO_WINDOW = 0x08000000
const LOGON_WITH_PROFILE = 0x1
const STARTF_USESHOWWINDOW = 0x1
const STARTF_USESTDHANDLES = 0x100
const HANDLE_FLAG_INHERIT = 0x1
const STD_HANDLES = [-10, -11, -12]
const JobObjectBasicUIRestrictions = 4
const JobObjectExtendedLimitInformation = 9
const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
// Handles of other jobs' windows, both clipboard directions, global atoms, desktops, display and system settings,
// signing out: JOB_OBJECT_UILIMIT_* all (0xff).
const JOB_OBJECT_UILIMIT_ALL = 0xff
const WINSTA_ALL_ACCESS = 0x37f
const UOI_NAME = 2
const GENERIC_ALL = 0x10000000
const TOKEN_ASSIGN_PRIMARY = 0x1
const TOKEN_DUPLICATE = 0x2
const TOKEN_QUERY = 0x8
const TOKEN_ADJUST_DEFAULT = 0x80
const TokenUser = 1
const TokenGroups = 2
const TokenDefaultDacl = 6
const SE_GROUP_LOGON_ID = 0xc0000000
const WRITE_RESTRICTED = 0x8
const SDDL_REVISION_1 = 1
const CRYPTPROTECT_UI_FORBIDDEN = 0x1
const ERROR_INSUFFICIENT_BUFFER = 122

/** A UTF-16 string ended by a NUL, in a buffer of its own (for a pointer in a structure, or one to be wiped). */
function wide(text) {
  return Buffer.from(`${text}\0`, 'utf16le')
}

/** The bindings, made once koffi is loaded from Fieldbook's copy of dsh. */
export function bindings(koffiFolder) {
  if (process.arch !== 'x64' && process.arch !== 'arm64') fail(`this computer's processor (${process.arch}) is not one it supports, so the command was not run`)
  let koffi
  try {
    koffi = createRequire(import.meta.url)(win32.join(koffiFolder, 'index.cjs'))
  } catch (error) {
    fail(`koffi cannot be loaded from Fieldbook's copy of dsh (${error instanceof Error ? error.message : String(error)}), so the command was not run`)
  }
  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const user32 = koffi.load('user32.dll')
  const crypt32 = koffi.load('crypt32.dll')
  const fn = (library, name, result, args) => library.func('__stdcall', name, result, args)
  const P = 'void *'
  const U = 'uint32'
  const I = 'int'
  const S = 'str16'
  const native = {
    koffi,
    GetLastError: fn(kernel32, 'GetLastError', U, []),
    CloseHandle: fn(kernel32, 'CloseHandle', I, [P]),
    LocalFree: fn(kernel32, 'LocalFree', P, [P]),
    GetStdHandle: fn(kernel32, 'GetStdHandle', P, [I]),
    SetHandleInformation: fn(kernel32, 'SetHandleInformation', I, [P, U, U]),
    GetCurrentProcess: fn(kernel32, 'GetCurrentProcess', P, []),
    CreateJobObjectW: fn(kernel32, 'CreateJobObjectW', P, [P, P]),
    SetInformationJobObject: fn(kernel32, 'SetInformationJobObject', I, [P, I, P, U]),
    AssignProcessToJobObject: fn(kernel32, 'AssignProcessToJobObject', I, [P, P]),
    ResumeThread: fn(kernel32, 'ResumeThread', U, [P]),
    TerminateProcess: fn(kernel32, 'TerminateProcess', I, [P, U]),
    WaitForSingleObject: fn(kernel32, 'WaitForSingleObject', U, [P, U]),
    GetExitCodeProcess: fn(kernel32, 'GetExitCodeProcess', I, [P, P]),
    CreateDirectoryW: fn(kernel32, 'CreateDirectoryW', I, [S, P]),
    CreateWindowStationW: fn(user32, 'CreateWindowStationW', P, [S, U, U, P]),
    GetProcessWindowStation: fn(user32, 'GetProcessWindowStation', P, []),
    SetProcessWindowStation: fn(user32, 'SetProcessWindowStation', I, [P]),
    CreateDesktopW: fn(user32, 'CreateDesktopW', P, [S, P, P, U, U, P]),
    CloseDesktop: fn(user32, 'CloseDesktop', I, [P]),
    CloseWindowStation: fn(user32, 'CloseWindowStation', I, [P]),
    GetUserObjectInformationW: fn(user32, 'GetUserObjectInformationW', I, [P, I, P, U, P]),
    CreateProcessWithLogonW: fn(advapi32, 'CreateProcessWithLogonW', I, [S, S, P, U, S, P, U, P, S, P, P]),
    CreateProcessAsUserW: fn(advapi32, 'CreateProcessAsUserW', I, [P, S, P, P, P, I, U, P, S, P, P]),
    OpenProcessToken: fn(advapi32, 'OpenProcessToken', I, [P, U, P]),
    GetTokenInformation: fn(advapi32, 'GetTokenInformation', I, [P, I, P, U, P]),
    SetTokenInformation: fn(advapi32, 'SetTokenInformation', I, [P, I, P, U]),
    CreateRestrictedToken: fn(advapi32, 'CreateRestrictedToken', I, [P, U, U, P, U, P, U, P, P]),
    LookupAccountNameW: fn(advapi32, 'LookupAccountNameW', I, [S, S, P, P, P, P, P]),
    ConvertSidToStringSidW: fn(advapi32, 'ConvertSidToStringSidW', I, [P, P]),
    ConvertStringSidToSidW: fn(advapi32, 'ConvertStringSidToSidW', I, [S, P]),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: fn(advapi32, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', I, [S, U, P, P]),
    GetSecurityDescriptorDacl: fn(advapi32, 'GetSecurityDescriptorDacl', I, [P, P, P, P]),
    CryptUnprotectData: fn(crypt32, 'CryptUnprotectData', I, [P, P, P, P, P, U, P]),
  }
  return native
}

/** A pointer read from a buffer (BigInt, or null for NULL). */
function pointerAt(buffer, offset = 0) {
  const value = buffer.readBigUInt64LE(offset)
  return value === 0n ? null : value
}

/** Calls a function that returns a BOOL, or fails with what it was and Windows' error number. */
function check(native, what, result) {
  if (result === 0 || result === null || result === 0n) {
    const error = native.GetLastError()
    fail(`${what} failed (Windows error ${String(error)}), so the command was not run`)
  }
  return result
}

/** A SID's text, from a pointer to it. */
function sidText(native, sid) {
  const out = Buffer.alloc(8)
  check(native, 'ConvertSidToStringSidW', native.ConvertSidToStringSidW(sid, out))
  const pointer = pointerAt(out)
  try {
    return native.koffi.decode.string16(pointer)
  } finally {
    native.LocalFree(pointer)
  }
}

/** A SID from its text, in memory Windows gave (LocalFree it). */
function sidPointer(native, text) {
  const out = Buffer.alloc(8)
  check(native, `ConvertStringSidToSidW (${text})`, native.ConvertStringSidToSidW(text, out))
  return pointerAt(out)
}

/** A security descriptor from SDDL, in memory Windows gave (LocalFree it). */
function securityDescriptor(native, sddl) {
  const out = Buffer.alloc(8)
  check(native, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', native.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, out, null))
  return pointerAt(out)
}

/** SECURITY_ATTRIBUTES for a descriptor, not inherited. */
function securityAttributes(descriptor) {
  const attributes = Buffer.alloc(24)
  attributes.writeUInt32LE(24, 0)
  attributes.writeBigUInt64LE(BigInt(descriptor), 8)
  return attributes
}

/** Information about a token, in a buffer of the size Windows asks for. */
function tokenInformation(native, token, kind) {
  const needed = Buffer.alloc(4)
  native.GetTokenInformation(token, kind, null, 0, needed)
  if (native.GetLastError() !== ERROR_INSUFFICIENT_BUFFER) fail(`GetTokenInformation (${String(kind)}) failed, so the command was not run`)
  const buffer = Buffer.alloc(needed.readUInt32LE(0))
  check(native, 'GetTokenInformation', native.GetTokenInformation(token, kind, buffer, buffer.length, needed))
  return buffer
}

/** This process's token, with the rights asked. */
function processToken(native, access) {
  const out = Buffer.alloc(8)
  check(native, 'OpenProcessToken', native.OpenProcessToken(native.GetCurrentProcess(), access, out))
  return pointerAt(out)
}

/** The SID of an account of this computer, as text. */
function accountSid(native, name) {
  const sid = Buffer.alloc(68)
  const sidSize = Buffer.alloc(4)
  sidSize.writeUInt32LE(sid.length, 0)
  const domain = Buffer.alloc(512)
  const domainSize = Buffer.alloc(4)
  domainSize.writeUInt32LE(256, 0)
  const use = Buffer.alloc(4)
  if (native.LookupAccountNameW(null, `${hostname()}\\${name}`, sid, sidSize, domain, domainSize, use) === 0) {
    fail(`the sandbox account ${name} is not on this computer (Windows error ${String(native.GetLastError())}); Fieldbook's setup makes it, so the command was not run`)
  }
  return sidText(native, sid)
}

/** The password of the sandbox account, from the person's DPAPI file, as UTF-16 with a NUL, in a buffer to wipe. */
function readPassword(native, file) {
  let blob
  try {
    blob = readFileSync(file)
  } catch {
    fail("the sandbox account's password is not where Fieldbook's setup keeps it, so the command was not run")
  }
  const input = Buffer.alloc(16)
  input.writeUInt32LE(blob.length, 0)
  input.writeBigUInt64LE(native.koffi.address(blob), 8)
  const entropyBytes = Buffer.from(DPAPI_ENTROPY, 'utf8')
  const entropy = Buffer.alloc(16)
  entropy.writeUInt32LE(entropyBytes.length, 0)
  entropy.writeBigUInt64LE(native.koffi.address(entropyBytes), 8)
  const output = Buffer.alloc(16)
  if (native.CryptUnprotectData(input, null, entropy, null, null, CRYPTPROTECT_UI_FORBIDDEN, output) === 0) {
    fail(`the sandbox account's password cannot be read back (DPAPI, Windows error ${String(native.GetLastError())}): this needs a Windows sign-in with a password, so the command was not run`)
  }
  const length = output.readUInt32LE(0)
  const pointer = pointerAt(output, 8)
  const memory = new Uint8Array(native.koffi.view(pointer, length))
  const plain = Buffer.from(memory)
  memory.fill(0)
  native.LocalFree(pointer)
  // A JavaScript string cannot be wiped; the buffers around it are, as soon as Windows has the password.
  const password = wide(plain.toString('utf8'))
  plain.fill(0)
  return password
}

/** STARTUPINFOW (104 bytes on 64-bit Windows) with the given desktop and standard handles. */
function startupInfo(native, desktop, handles) {
  const info = Buffer.alloc(104)
  info.writeUInt32LE(104, 0)
  if (desktop !== undefined) info.writeBigUInt64LE(native.koffi.address(desktop), 16)
  info.writeUInt32LE(STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW, 60)
  info.writeUInt16LE(0, 64)
  handles.forEach((handle, index) => info.writeBigUInt64LE(handle === null ? 0n : BigInt(handle), 80 + index * 8))
  return info
}

/** The standard handles of this process: what dsh gave the runner, and what the runner gave the second stage. */
function standardHandles(native) {
  return STD_HANDLES.map((which) => {
    const handle = native.GetStdHandle(which)
    return handle === null || handle === -1n || handle === 0xffffffffffffffffn ? null : handle
  })
}

/** The name of a window station or desktop. */
function objectName(native, handle) {
  const buffer = Buffer.alloc(512)
  const needed = Buffer.alloc(4)
  check(native, 'GetUserObjectInformationW', native.GetUserObjectInformationW(handle, UOI_NAME, buffer, buffer.length, needed))
  const text = buffer.toString('utf16le')
  return text.slice(0, text.indexOf('\0') === -1 ? text.length : text.indexOf('\0'))
}

/**
 * A window station and desktop apart from the person's, which the person, the account and SYSTEM may use: no window,
 * keystroke, clipboard or screen of the person's desktop is in them. A person who is not an administrator may not name
 * a new window station (measured: error 5, in a signed-in session as over SSH), but may make the one Windows names
 * after their logon session (no name given, as Chromium's sandbox does); every command of theirs shares that one, each
 * with a desktop of its own in it, named at random, which the command's desktop SID may use too. The job's limits keep
 * commands from each other's clipboard and windows there.
 * @returns the name for STARTUPINFO, and the handles to close when the command has ended.
 */
function privateDesktop(native, { person, account, sid }) {
  const descriptor = securityDescriptor(native, `D:P(A;;GA;;;${person})(A;;GA;;;${account})(A;;GA;;;${sid})(A;;GA;;;SY)`)
  try {
    const attributes = securityAttributes(descriptor)
    const station = native.CreateWindowStationW(null, 0, WINSTA_ALL_ACCESS, attributes)
    if (station === null) {
      fail(`a desktop apart from yours cannot be made for the command (Windows error ${String(native.GetLastError())}), so the command was not run`)
    }
    const name = `fieldbook-${randomBytes(6).toString('hex')}`
    const previous = native.GetProcessWindowStation()
    let desktop = null
    let error = 0
    if (native.SetProcessWindowStation(station) !== 0) {
      desktop = native.CreateDesktopW(name, null, null, 0, GENERIC_ALL, attributes)
      error = native.GetLastError()
      native.SetProcessWindowStation(previous)
    } else {
      error = native.GetLastError()
    }
    if (desktop === null) {
      native.CloseWindowStation(station)
      fail(`a desktop apart from yours cannot be made for the command (CreateDesktopW, Windows error ${String(error)}), so the command was not run`)
    }
    return { name: `${objectName(native, station)}\\${name}`, close: () => (native.CloseDesktop(desktop), native.CloseWindowStation(station)) }
  } finally {
    native.LocalFree(descriptor)
  }
}

/** A job that kills what is in it when its last handle closes, with no user-interface reach outside it. */
function killingJob(native) {
  const job = native.CreateJobObjectW(null, null)
  check(native, 'CreateJobObjectW', job)
  const limits = Buffer.alloc(144)
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, 16)
  check(native, 'SetInformationJobObject', native.SetInformationJobObject(job, JobObjectExtendedLimitInformation, limits, limits.length))
  const ui = Buffer.alloc(4)
  ui.writeUInt32LE(JOB_OBJECT_UILIMIT_ALL, 0)
  check(native, 'SetInformationJobObject (UI)', native.SetInformationJobObject(job, JobObjectBasicUIRestrictions, ui, ui.length))
  return job
}

/** Waits for a process, and gives its exit code (as a signed 32-bit number, which exit() turns back into the same). */
function waitFor(native, processHandle) {
  native.WaitForSingleObject(processHandle, INFINITE)
  const code = Buffer.alloc(4)
  check(native, 'GetExitCodeProcess', native.GetExitCodeProcess(processHandle, code))
  return code.readInt32LE(0)
}

/** The first stage: as the person. @returns the command's exit code. */
export function runner(argv, { environment = process.env, cwd = process.cwd(), script = fileURLToPath(import.meta.url) } = {}) {
  const [encoded, ...rest] = argv
  const options = decodeOptions(encoded)
  const { writable, command } = parseDshArguments(rest)
  if (!isPlainWindowsPath(cwd)) fail("the command's folder is not a plain absolute path, so the command was not run")
  if (!isPlainWindowsPath(script)) fail("the runner's own path is not a plain absolute path, so the command was not run")
  let proxy
  if (options.proxy !== undefined) {
    proxy = readProxy(options.proxy.portsDir, lookup(environment, 'DSH_SESSION_ID'))
    if (proxy === undefined) process.stderr.write("Fieldbook: Fieldbook's network proxy is not open for this session yet, so this command has no network\n")
  }
  const sid = desktopSid()
  const payload = {
    v: 1,
    koffi: options.koffi,
    cwd,
    command,
    environment: commandEnvironment(environment, { writable, network: options.network, proxy }),
    sids: [...writable.map(projectWriteSid), sid],
  }
  commandLine(command)
  const native = bindings(options.koffi)
  const person = (() => {
    const token = processToken(native, TOKEN_QUERY)
    try {
      return sidText(native, pointerAt(tokenInformation(native, token, TokenUser)))
    } finally {
      native.CloseHandle(token)
    }
  })()
  const account = accountSid(native, options.account)
  const password = readPassword(native, options.passwordFile)
  let desktop
  try {
    desktop = privateDesktop(native, { person, account, sid })
    const job = killingJob(native)
    const stage2Line = wide(commandLine([options.node, script, STAGE2], LOGON_COMMAND_LINE_LIMIT))
    const block = environmentBlock(stage2Environment(environment, payload))
    const desktopName = wide(desktop.name)
    const info = startupInfo(native, desktopName, standardHandles(native))
    const processInfo = Buffer.alloc(24)
    const started = native.CreateProcessWithLogonW(
      options.account, '.', password, LOGON_WITH_PROFILE, options.node, stage2Line,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, block, cwd, info, processInfo,
    )
    const error = native.GetLastError()
    password.fill(0)
    if (started === 0) fail(`the sandbox account cannot start the command (CreateProcessWithLogonW, Windows error ${String(error)}), so the command was not run`)
    const child = pointerAt(processInfo, 0)
    const thread = pointerAt(processInfo, 8)
    if (native.AssignProcessToJobObject(job, child) === 0) {
      const assignError = native.GetLastError()
      native.TerminateProcess(child, FAILURE_STATUS)
      fail(`the command cannot be put in its job (Windows error ${String(assignError)}), so it was not run`)
    }
    native.ResumeThread(thread)
    native.CloseHandle(thread)
    const code = waitFor(native, child)
    native.CloseHandle(child)
    native.CloseHandle(job)
    return code
  } finally {
    password.fill(0)
    desktop?.close()
  }
}

/** The second stage: as the account. @returns the command's exit code. */
export function stage2({ environment = process.env } = {}) {
  const payload = readPayload(environment)
  const native = bindings(payload.koffi)
  const token = processToken(native, TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT)
  const groups = tokenInformation(native, token, TokenGroups)
  let logon
  for (let index = 0, count = groups.readUInt32LE(0); index < count; index += 1) {
    if ((groups.readUInt32LE(8 + index * 16 + 8) & SE_GROUP_LOGON_ID) >>> 0 === SE_GROUP_LOGON_ID) logon = pointerAt(groups, 8 + index * 16)
  }
  if (logon === undefined) fail("the sandbox account's logon has no logon SID, so the command was not run")
  const logonSid = sidText(native, logon)
  // The command's temp folder, in the account's profile, for this logon alone.
  const home = homedir()
  const temp = win32.join(home, 'AppData', 'Local', 'Temp', `fieldbook-${randomBytes(8).toString('hex')}`)
  const folderDescriptor = securityDescriptor(native, `D:P(A;OICI;FA;;;${logonSid})(A;OICI;FA;;;SY)`)
  try {
    mkdirSync(win32.dirname(temp), { recursive: true })
    check(native, "CreateDirectoryW (the command's temp folder)", native.CreateDirectoryW(temp, securityAttributes(folderDescriptor)))
  } finally {
    native.LocalFree(folderDescriptor)
  }
  try {
    const user = sidText(native, pointerAt(tokenInformation(native, token, TokenUser)))
    const restricting = [user, logonSid, 'S-1-1-0', ...payload.sids].map((text) => sidPointer(native, text))
    const list = Buffer.alloc(restricting.length * 16)
    restricting.forEach((pointer, index) => list.writeBigUInt64LE(pointer, index * 16))
    const out = Buffer.alloc(8)
    check(native, 'CreateRestrictedToken', native.CreateRestrictedToken(token, WRITE_RESTRICTED, 0, null, 0, null, restricting.length, list, out))
    restricting.forEach((pointer) => native.LocalFree(pointer))
    const restricted = pointerAt(out)
    // What the command makes with no folder to inherit from (pipes, events, its processes) is its logon's alone.
    const dacl = securityDescriptor(native, `D:(A;;GA;;;${logonSid})(A;;GA;;;SY)`)
    const present = Buffer.alloc(4)
    const aclOut = Buffer.alloc(8)
    const defaulted = Buffer.alloc(4)
    check(native, 'GetSecurityDescriptorDacl', native.GetSecurityDescriptorDacl(dacl, present, aclOut, defaulted))
    const defaultDacl = Buffer.alloc(8)
    defaultDacl.writeBigUInt64LE(pointerAt(aclOut) ?? 0n, 0)
    check(native, 'SetTokenInformation (TokenDefaultDacl)', native.SetTokenInformation(restricted, TokenDefaultDacl, defaultDacl, 8))
    native.LocalFree(dacl)
    const systemRoot = lookup(process.env, 'SystemRoot') ?? 'C:\\Windows'
    const command = choosePowerShell(payload.command, {
      systemRoot,
      readable: (file) => {
        try {
          closeSync(openSync(file, fsConstants.O_RDONLY))
          return true
        } catch {
          return false
        }
      },
    })
    const environmentOfCommand = {
      ...without(payload.environment, PROFILE_VARIABLES),
      ...profileVariables({ home, temp, user: userInfo().username, domain: lookup(process.env, 'COMPUTERNAME') ?? hostname() }),
    }
    const handles = standardHandles(native)
    for (const handle of handles) if (handle !== null) native.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
    const processInfo = Buffer.alloc(24)
    const line = wide(commandLine(command))
    check(
      native,
      'CreateProcessAsUserW',
      native.CreateProcessAsUserW(restricted, null, line, null, null, 1, CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, environmentBlock(environmentOfCommand), payload.cwd, startupInfo(native, undefined, handles), processInfo),
    )
    native.CloseHandle(pointerAt(processInfo, 8))
    const child = pointerAt(processInfo, 0)
    const code = waitFor(native, child)
    native.CloseHandle(child)
    native.CloseHandle(restricted)
    return code
  } finally {
    native.CloseHandle(token)
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Left in the account's own profile; nothing of the person's.
    }
  }
}

/** Runs as a program: the second stage with STAGE2, else the first; a failure says so, and ends with 127. */
function main() {
  try {
    const code = process.argv[2] === STAGE2 ? stage2() : runner(process.argv.slice(2))
    process.exit(code)
  } catch (error) {
    process.stderr.write(`${NAME}: ${error instanceof RunnerError ? error.message : `it failed (${error instanceof Error ? error.message : String(error)}), so the command was not run`}\n`)
    process.exit(FAILURE_STATUS)
  }
}

// Only as the program Node was started with (Node 24's import.meta.main): imported, by the tests or to name a SID, never.
if (import.meta.main === true) main()
