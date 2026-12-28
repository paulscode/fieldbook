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
//    the command does not run); each folder the command may write in must be ready, as the supervisor's marker for it
//    says (shared/src/windows/project-access.ts: granted to the sandbox, labelled Low, each `.git` and protected name
//    denied, looked through again since the last turn), and the command waits while it is not; a ready marker names
//    the folder's generation, from which its project SID is worked out, and one that names none is refused (an
//    earlier Fieldbook's); for as long as this program runs (as long as the command, a background one too), it holds
//    a run file for each such folder in the markers' folder (holdFolders: deleted when closed, and not deletable by
//    another program meanwhile), named by the generation, saying what the command is (runFileText: this program's
//    process ID and creation time, the session, the command), by which the supervisor knows a command of that
//    generation still runs and keeps its SID's entries on the folder (held) when it gives the folder a new one, says so
//    to the person, and can stop it (ending this program ends its job, and the command with it); the account's
//    password is read from the file the
//    person's own process kept it in with
//    DPAPI (CryptUnprotectData: only the person's account can read it back); a window station and desktop for the
//    second stage are made, new, in a logon session of their own (not the one on the screen, and not the person's own
//    logon session's station, which another program may have made first: Chromium's sandbox, in VS Code and Edge, does,
//    with no room for the sandbox in it, and a second stage put there could not start), for the person and the sandbox
//    accounts' group, at Medium integrity with no read or write up (a command, Low, cannot open them); a job that kills
//    everything in it when this program ends, with the user-interface limits Chromium's sandbox uses; and the second
//    stage is started as the account
//    (CreateProcessWithLogonW: Secondary Logon, one interactive logon of the account per command) in the system folder,
//    suspended. Its instructions are in its pipe already, all of them (the pipe holds them: nothing waits on the second
//    stage to read); while it is suspended, Windows is told to show no error dialog for it (one would wait for a click
//    on the person's screen), it is given the command's standard input and an event to set once the command has
//    started, and put in the job; then it runs, with this program's own standard handles. If it ends before it starts
//    the command, or has not started it within SECOND_STAGE_START_MS, the command fails at once, saying why; with the
//    supervisor's markers' folder, that is noted there for the supervisor's log as well.
// 2. In the second stage, as the account (this same file, `--stage2`), which holds the account's unrestricted token
//    and so must stay out of the command's reach: a window station and desktop of the command's own (named after this
//    logon, made new or not at all, for this logon alone), a temp folder of its own in the account's profile (for this
//    logon alone), then its own process and threads are left to SYSTEM (OWNER RIGHTS: read only, so that the account's
//    implicit rights as owner give nothing), and the command's token is made from its own:
//    - WRITE_RESTRICTED, with restricting SIDs the account's own, this logon's, Everyone and the SID of each folder dsh
//      lets commands write in (projectWriteSid, of the folder and the generation its marker names). A write needs an
//      entry for one of those as well as the account's own access. Projects are granted (W3) to the sandbox accounts'
//      group, for the account's own check, and to the project's SID, for the restricted one, never to the account
//      itself: so a command can write only in the folders of its own session, not in every project Fieldbook was ever
//      given. The supervisor gives each folder a new SID (a new generation) from time to time, and every command
//      started from then on carries the new one alone, so a file or folder the person moved out of the project keeps
//      only an SID that no command started since carries (one that was running then keeps its own, held, until it
//      ends). The account's SID is in the list because what a program makes with no security of its own (the named
//      pipes Node and Rust programs talk to their child processes through) is writable by its owner alone (measured:
//      without it, Node cannot start a child with pipes), and Everyone because Windows refuses the command a named pipe
//      and NUL without it (measured on Server 2019): so a project's folder must give neither of them a write, which the
//      supervisor sees to (acl.ts's root rewrite);
//    - at Low integrity: Windows lets it write nothing that is not labelled Low (the project and its temp folder are;
//      W3 labels the project), whoever the DACL lets write, so the account's profile and registry, other projects,
//      folders under C:\ that "Users" may change, and every process of the account but its own (the second stage
//      included) are out of its reach; and Secondary Logon refuses it (measured: CreateProcessWithLogonW, even
//      LOGON_NETCREDENTIALS_ONLY with made-up credentials, error 5);
//    - with no privilege but bypassing traverse checks (DISABLE_MAX_PRIVILEGE), and a default DACL for this logon
//      alone with OWNER RIGHTS read only, so that nothing it makes without a folder to inherit from (its processes,
//      pipes, events) can be opened by another command of the account.
//    Its environment: the person's, as dsh gives it, with the account's profile and temp folder in place of the
//    person's, without what leads to a service of the person's (key agents, VS Code's sockets, askpass helpers), with
//    the session's proxy where commands have Fieldbook's, safe.directory for each folder commands write in (the
//    project belongs to the person: git refuses another account's repository without it), and npm's cache in the
//    command's temp folder (the account's profile is read-only to commands: setup's elevated step sees to it). A pwsh.exe the account
//    cannot read (one in the person's profile, a Store alias) becomes Windows PowerShell 5.1; and PowerShell's execution
//    policy is the person's for that shell, read by the first stage as the person (RemoteSigned and Unrestricted
//    become Bypass, as every file is a downloaded one to Windows PowerShell 5.1 in the sandbox; AllSigned and Restricted
//    stay; Group Policy still has the last word, as Windows gives it to the account too). Then the command runs
//    with that token (CreateProcessAsUser, inheriting its standard handles and no other), in a job of the second
//    stage's own nested in the runner's, on its own desktop, with Windows' error dialogs off (as Node has them for
//    itself, and a program inherits). When it ends, whatever it left running is ended, and its temp folder removed as
//    the command's own token (impersonated), so that no link it left there leads the second stage anywhere the command
//    could not go. A command Windows could not start (0xC0000142) is said to be one.
//
// The command's exit code comes back through both stages. When either fails before the command runs, it says so on
// standard error after "fieldbook-sandbox: ", which is the failure signature dsh is given, and ends with 127.
//
// What the network may reach is not decided here: the account is chosen by the setting (fieldbook-sandbox has none
// but the proxy's port, fieldbook-sandboxnet has it), and Windows' filtering platform holds each account to it, set
// up once by setup's elevated step (W2).
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, userInfo } from 'node:os'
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

/** Variables of the second stage's that the person's environment must not bring to the command. */
export const PAYLOAD_VARIABLE = 'FIELDBOOK_SANDBOX_STAGE2_'

/** The most the second stage reads of its instructions. */
const PAYLOAD_LIMIT = 16 * 1024 * 1024

/** Room in the second stage's pipe, beyond its instructions, for the line with the handles (two numbers): generous. */
const STDIN_LINE_ROOM = 4096

/** The most notes of failures the runner leaves for the supervisor (beyond them, it writes none until some are taken). */
export const RUNNER_NOTES_LIMIT = 100

/**
 * How long the second stage has to start the command: it reads its instructions, makes a window station, a temp folder
 * and a token, and starts it (well under a second, measured). Past this, it is taken to be stuck, and ended.
 */
export const SECOND_STAGE_START_MS = 60_000

/** Windows' status for a program it could not start: a DLL's initialisation failed (user32's, without a desktop). */
export const STATUS_DLL_INIT_FAILED = 0xc0000142

/**
 * The user name of the NEW_CREDENTIALS logon the second stage's window station is made in (its identity is the
 * person's own; the name is only its network credentials', never checked or used). Not the person's own name: with it
 * and no password, LSA took those credentials as the person's, and DPAPI then refused the person's own secrets in that
 * sign-in (measured on the VM: NTE_BAD_KEY_STATE for every later command). Not a sandbox account's, so that the
 * Security log does not seem to name one.
 */
export const STATION_LOGON_USER = 'fieldbook-station'

/** The folder, in the supervisor's markers' folder, where the runner leaves a note of each failure for its log. */
export const RUNNER_NOTES_NAME = 'runner-notes'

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
  const { account, group, passwordFile, node, koffi, network, proxy, access } = options
  if (typeof account !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(account)) fail('the sandbox account in its options is not a plain account name, so the command was not run')
  if (typeof group !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(group)) fail('the group of the sandbox accounts in its options is not a plain group name, so the command was not run')
  for (const [name, value] of [['passwordFile', passwordFile], ['node', node], ['koffi', koffi]]) {
    if (!isPlainWindowsPath(value)) fail(`${name} in its options is not a plain absolute path, so the command was not run`)
  }
  if (!['ask', 'allow', 'per-site', 'every-site'].includes(network)) fail('the network setting in its options is not one it knows, so the command was not run')
  const proxied = network === 'per-site' || network === 'every-site'
  if (proxied && (proxy === null || typeof proxy !== 'object' || !isPlainWindowsPath(proxy.portsDir))) fail('per-site and every-site need the folder of the proxy ports, so the command was not run')
  if (access !== undefined && (access === null || typeof access !== 'object' || !isPlainWindowsPath(access.dir))) fail("the folder of the projects' permissions in its options is not a plain absolute path, so the command was not run")
  return { account, group, passwordFile, node, koffi, network, ...(proxied ? { proxy: { portsDir: proxy.portsDir } } : {}), ...(access !== undefined ? { access: { dir: access.dir } } : {}) }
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

/** A project's generation, as the supervisor's marker names it: 32 lowercase hexadecimal digits (16 random bytes). */
export function isGeneration(text) {
  return typeof text === 'string' && /^[0-9a-f]{32}$/.test(text)
}

/**
 * The SID a folder commands may write in is granted to (the session's ACLs, W3), and that the account's restricted
 * token carries when dsh lets commands write there: from the folder and its generation (the random value the
 * supervisor keeps in its record and names in the folder's marker), so that both sides find the same one, and a new
 * generation gives a new SID. With no generation, the folder's own SID: the marker's name, and what a command gets where
 * the runner is given no markers' folder (nothing Fieldbook grants any more). Three subauthorities, the last 2, apart
 * from dsh's own workspace SIDs (two) and temp SIDs (last 1).
 */
export function projectWriteSid(folder, generation) {
  const hash = createHash('sha256').update('fieldbook-project\0', 'utf8').update(folderKey(folder), 'utf8')
  if (generation !== undefined) {
    if (!isGeneration(generation)) fail("a project's generation is not as the supervisor writes it, so the command was not run")
    hash.update(`\0${generation}`, 'utf8')
  }
  return sidFrom(hash.digest(), 2)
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

/**
 * An environment as CreateProcess takes it: `name=value` in UTF-16, each ended by a NUL, sorted by name, then a NUL; of
 * names that differ only in case, the first.
 */
export function environmentBlock(environment) {
  const seen = new Set()
  const names = Object.keys(environment)
    .filter((name) => name !== '' && !name.includes('=') && !name.includes('\0') && typeof environment[name] === 'string' && !environment[name].includes('\0'))
    // One of each name, whatever its case: Windows' names have none, and a block with two would leave which counts to chance.
    .filter((name) => !seen.has(name.toUpperCase()) && seen.add(name.toUpperCase()))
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

/** How long a command waits for its folder's permissions: the first grant of a big folder takes a while (project-access.ts). */
export const ACCESS_WAIT_MS = 5 * 60_000

/**
 * What the supervisor's marker says of a folder's permissions (project-access.ts), in the folder of markers, by the
 * folder's own SID (projectWriteSid with no generation): `{ ready }` with the folder's generation, `pending`, `stale`,
 * `missing` (no marker), or `{ failed }` with why. A `ready` that names no generation (an earlier Fieldbook's
 * supervisor wrote it, or it is not whole) is taken as failed: the runner would not know which SID to give.
 */
export function readAccess(dir, folder, read = (file) => {
  if (!lstatSync(file).isFile()) return undefined
  return readFileSync(file, 'utf8')
}) {
  let text
  try {
    text = read(win32.join(dir, projectWriteSid(folder)))
  } catch {
    return 'missing'
  }
  if (typeof text !== 'string') return 'missing'
  const line = text.split(/\r?\n/)[0] ?? ''
  if (line === 'pending' || line === 'stale') return line
  if (line === 'ready' || line.startsWith('ready ')) {
    const generation = line.slice('ready '.length)
    if (line !== 'ready' && isGeneration(generation)) return { ready: generation }
    return { failed: `Fieldbook's marker for ${folder} says it is ready but names no generation of its permissions (an earlier Fieldbook's agent wrote it?): restart the agent.` }
  }
  if (line.startsWith('failed ')) return { failed: line.slice('failed '.length) }
  return 'missing'
}

/** How long a command waits for a folder the supervisor has no marker of at all (not yet heard of, or never granted). */
export const ACCESS_MISSING_WAIT_MS = 30_000

/**
 * Wait until every folder commands may write in is ready, as the supervisor says, all at once (each looked at again
 * after any wait): it looks each through for a `.git` made since the last turn, and grants a folder the first time
 * (its first command waits for that). A folder whose permissions could not be set, or that does not become ready in
 * time, and the command is not run. Fieldbook grants a session's own folder only: a further folder dsh lets commands
 * write in has no marker, and its command is refused after ACCESS_MISSING_WAIT_MS (W3: not supported on Windows yet).
 * @returns each folder's generation, as its marker names it, in the order given.
 */
export function waitForAccess(dir, writable, { read, sleep = sleepFor, now = Date.now, notice = (line) => process.stderr.write(line), waitMs = ACCESS_WAIT_MS, missingWaitMs = ACCESS_MISSING_WAIT_MS } = {}) {
  const started = now()
  let told = false
  for (;;) {
    const states = writable.map((folder) => ({ folder, state: readAccess(dir, folder, read) }))
    const failed = states.find((each) => typeof each.state === 'object' && 'failed' in each.state)
    if (failed !== undefined) fail(`${failed.state.failed} So the command was not run`)
    const waiting = states.filter((each) => typeof each.state !== 'object')
    if (waiting.length === 0) return states.map((each) => each.state.ready)
    const missing = waiting.find((each) => each.state === 'missing')
    const waited = now() - started
    if (missing !== undefined && waited >= missingWaitMs) {
      fail(`Fieldbook has not prepared ${missing.folder} for the sandbox: it prepares the session's own folder only (other folders commands may write in are not supported on Windows yet), or the agent's supervisor is not running, so the command was not run`)
    }
    if (waited >= waitMs) {
      const { folder, state } = waiting[0]
      const why = state === 'pending' ? 'it is still setting its permissions (a very big folder?)' : 'no session of the agent began to run there since its last turn (is the agent\'s supervisor running?)'
      fail(`Fieldbook did not finish preparing ${folder} for the sandbox in ${String(Math.round(waitMs / 1000))} seconds: ${why}, so the command was not run`)
    }
    if (!told) {
      notice(`Fieldbook: waiting while Fieldbook prepares ${waiting[0].folder} for the sandbox (the first time in a big folder takes a while)\n`)
      told = true
    }
    sleep(200)
  }
}

/** The beginning of a run file's name, in the markers' folder, for a folder (the supervisor looks for these). */
export function runFilePrefix(folder) {
  return `${projectWriteSid(folder)}.run-`
}

/**
 * Wait until every folder commands may write in is ready (waitForAccess), then hold a run file for each, named for the
 * folder and its generation (`open`: on Windows created new, deleted when closed, its deletion shared with no one), and
 * read the markers again: where one no longer says ready with the same generation (the supervisor began a new one
 * between the two reads), the files go and it waits again. The supervisor marks a folder pending before it looks for
 * run files, so a run file made before this second read is one it sees, and a new generation begun before it is one
 * this sees. @returns each folder's generation, and the run files held (`close` them, or end this program).
 */
export function holdFolders(dir, writable, { wait = (folders) => waitForAccess(dir, folders), read, open, close, random = () => randomBytes(8).toString('hex'), attempts = 20 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const generations = wait(writable)
    const held = []
    try {
      writable.forEach((folder, index) => held.push(open(win32.join(dir, `${runFilePrefix(folder)}${generations[index]}-${random()}`))))
      const again = writable.map((folder) => readAccess(dir, folder, read))
      if (again.every((state, index) => typeof state === 'object' && state.ready === generations[index])) return { generations, held }
    } catch (error) {
      held.forEach(close)
      throw error
    }
    held.forEach(close)
  }
  return fail("Fieldbook kept giving a folder new permissions while the command waited to start, so the command was not run")
}

/** The most characters of the command a run file says. */
const RUN_FILE_COMMAND = 300

/**
 * What a command is, as its run file says it to the supervisor (project-access.ts parseRunFile), for the person: the
 * script a shell runs (`-Command`, `/c`, `-c`), or the command line; cut short.
 */
export function runFileCommand(command) {
  const program = win32.basename(command[0] ?? '').toLowerCase().replace(/\.exe$/, '')
  const flag = { pwsh: ['-command', '-c'], powershell: ['-command', '-c'], cmd: ['/c', '/k'], bash: ['-c', '-lc'], sh: ['-c'] }[program]
  const at = flag === undefined ? -1 : command.findIndex((word, index) => index > 0 && flag.includes(word.toLowerCase()))
  const text = at >= 0 && at + 1 < command.length ? command.slice(at + 1).join(' ') : command.join(' ')
  return text.replace(/[\r\n]+/g, ' ').slice(0, RUN_FILE_COMMAND)
}

/**
 * A run file's content: one line of JSON with this runner's process ID and creation time (a decimal FILETIME: with the
 * ID, one process, which the supervisor may end to stop the command, and no other), the dsh session that ran it, what
 * it runs, and when it started.
 */
export function runFileText({ pid, created, session, command, at }) {
  return `${JSON.stringify({ v: 1, pid, ...(created === undefined ? {} : { created }), ...(session === undefined || session === '' ? {} : { session: session.slice(0, 200) }), command: runFileCommand(command), at })}\n`
}

/** This process's creation time, as a decimal FILETIME; `undefined` where Windows does not say. */
function ownCreationTime(native) {
  const creation = Buffer.alloc(8)
  if (native.GetProcessTimes(native.GetCurrentProcess(), creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)) === 0) return undefined
  const value = creation.readBigUInt64LE(0)
  return value === 0n ? undefined : value.toString()
}

/**
 * A run file, on Windows: created new, written by this program (`text`: what the command is), deleted when it closes,
 * and not deletable meanwhile.
 */
function openRunFile(native, path, text) {
  const handle = native.CreateFileW(path, GENERIC_WRITE | DELETE, FILE_SHARE_READ, null, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE, null)
  const address = handle === null ? 0n : BigInt.asUintN(64, BigInt(native.koffi.address(handle)))
  if (address === 0n || address === 0xffffffffffffffffn) fail(`a run file cannot be made in the folder of the projects' permissions (Windows error ${String(native.GetLastError())}), so the command was not run`)
  // What it is: only said (the supervisor's note, its Stop); a run file that says nothing still holds its generation.
  const bytes = Buffer.from(text, 'utf8')
  native.WriteFile(handle, bytes, bytes.length, Buffer.alloc(4), null)
  return handle
}

/** Sleep, the thread held (the runner does nothing else meanwhile). */
function sleepFor(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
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

/** The few variables a Windows program needs to start, which the second stage is given. */
const STAGE2_BASE = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'COMPUTERNAME', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'PUBLIC', 'ALLUSERSPROFILE']

/**
 * The second stage's environment: STAGE2_BASE from the person's. Its instructions come through its standard input, a
 * pipe from the runner (Secondary Logon refuses an environment much over 32,000 characters: measured, error 87).
 */
export function stage2Environment(personal) {
  const environment = {}
  for (const name of STAGE2_BASE) {
    const value = lookup(personal, name)
    if (value !== undefined) environment[name] = value
  }
  return environment
}

/**
 * The second stage's instructions as the runner writes them into its pipe, before the second stage exists: one line of
 * JSON, in UTF-8 (JSON.stringify writes no line break of its own).
 */
export function encodePayload(payload) {
  return Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
}

/**
 * The line after the instructions, written once the second stage exists, with two handles the runner put in it, by
 * value, in decimal: the command's standard input (`-` for none), and an event the second stage sets once the command
 * has started.
 */
export function handlesLine(stdin, started) {
  return Buffer.from(`${stdin === null ? '-' : stdin} ${started}\n`, 'utf8')
}

/** The size of the second stage's pipe: its instructions and the line after them fit, so writing them never waits. */
export function pipeQuota(instructions) {
  return instructions.length + STDIN_LINE_ROOM
}

/**
 * The second stage's instructions, read from what came through its pipe (the instructions' line, then the handles'),
 * checked; or a RunnerError. `stdin` and `started` are handles' values in decimal; `stdin` may be null.
 */
export function readPayload(bytes) {
  let payload
  let stdin
  let started
  try {
    const text = Buffer.from(bytes).toString('utf8')
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : []
    if (lines.length !== 2) throw new Error('not two lines')
    payload = JSON.parse(lines[0])
    const handles = lines[1].split(' ')
    if (handles.length !== 2) throw new Error('not two handles')
    stdin = handles[0] === '-' ? null : handles[0]
    started = handles[1]
  } catch {
    fail('the second stage was given no instructions it can read, so the command was not run')
  }
  const { v, koffi, cwd, command, environment: commandEnv, sids, policies } = payload ?? {}
  const strings = (list) => Array.isArray(list) && list.every((each) => typeof each === 'string')
  const policy = (value) => SANDBOX_POLICIES.includes(value)
  if (
    v !== 1 || !isPlainWindowsPath(koffi) || !isPlainWindowsPath(cwd) || !strings(command) || command.length === 0 || !strings(sids) || !sids.every(isSid) ||
    policies === null || typeof policies !== 'object' || Array.isArray(policies) || Object.keys(policies).length !== 2 || !policy(policies.windowsPowerShell) || !policy(policies.pwsh) ||
    commandEnv === null || typeof commandEnv !== 'object' || Array.isArray(commandEnv) || !Object.values(commandEnv).every((value) => typeof value === 'string') ||
    !(stdin === null || /^[1-9][0-9]{0,19}$/.test(stdin)) || !/^[1-9][0-9]{0,19}$/.test(started)
  ) {
    fail('the second stage was given instructions it does not know, so the command was not run')
  }
  return { koffi, cwd, command, environment: commandEnv, sids, policies: { windowsPowerShell: policies.windowsPowerShell, pwsh: policies.pwsh }, stdin, started }
}

/**
 * The first folder on the path of the command's folder (from the one under the drive's top to the folder itself) that
 * cannot be looked at, with why, or undefined where each can. Each is looked at itself (`lstat`, as Node's realpath
 * does), and a link (a junction, or a symbolic link: pnpm's node_modules, a `mklink /J` folder) is followed too
 * (`stat`): only an error refuses. The second stage asks it as the command (its token impersonated): a folder a
 * command cannot reach by its path is one it would be started in all the same (CreateProcessAsUser checks the folder
 * as the second stage), where Windows PowerShell then puts its location nowhere and writes a relative path at C:\
 * (measured on Server 2019), and Node fails its realpath.
 */
export function unreachableFolder(cwd, { lstat, stat }) {
  const parts = trimFolder(cwd).slice(3).split('\\').filter((part) => part !== '')
  let at = cwd.slice(0, 3)
  for (const part of parts) {
    at = win32.join(at, part)
    try {
      if (lstat(at).isSymbolicLink()) stat(at)
    } catch (error) {
      return { folder: at, why: error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : String(error) }
    }
  }
  return undefined
}

/**
 * The command's folder checked as the command (unreachableFolder, with `native`'s impersonation of `token`): a
 * RunnerError, saying which folder, where it cannot reach it.
 */
export function checkCommandFolder(native, token, cwd, look = { lstat: (path) => lstatSync(path), stat: (path) => statSync(path) }) {
  const unreachable = asCommand(native, token, () => unreachableFolder(cwd, look))
  if (unreachable !== undefined) fail(`the command cannot reach its folder ${cwd}: the sandbox cannot look at ${unreachable.folder} (${unreachable.why}), so the command was not run (Fieldbook gives the sandbox each folder on the way to a project it cannot reach when a session starts there; where it could not, Fieldbook's log says why)`)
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

// PowerShell's execution policy, carried over from the person (DESIGN: the agent runs the project's scripts as the
// person could, no more). Each command's PowerShell would otherwise judge by the sandbox account's own settings, not
// the person's: their CurrentUser policy (Set-ExecutionPolicy -Scope CurrentUser, where Windows 11's Restricted is
// usually set aside) is in their own registry hive and Documents folder; and Windows PowerShell 5.1 there puts every
// file in the Internet zone (measured on CI and on Windows Server 2019: a local file with no Zone.Identifier), so its
// RemoteSigned refuses each script that is not signed, even with -ExecutionPolicy RemoteSigned. The policy is not a
// security boundary (a command can run any script's text through Invoke-Expression); the sandbox is.
// Not read: PSExecutionPolicyPreference in the runner's own environment. A PowerShell started with -ExecutionPolicy
// sets it for its children, and Fieldbook's setup is started with -ExecutionPolicy Bypass (setup.cmd, the panel) and
// starts the supervisor, so it would be Fieldbook's Bypass, never the person's choice (systematic review H1).
// One variable for both shells: a PowerShell the command starts inherits the command's shell's value.

/** PowerShell's execution policies, by their names as it writes them. */
const EXECUTION_POLICIES = ['Unrestricted', 'RemoteSigned', 'AllSigned', 'Restricted', 'Bypass', 'Default', 'Undefined']
/** The variable PowerShell reads its Process-scope policy from (inherited by each PowerShell a command starts). */
export const POLICY_VARIABLE = 'PSExecutionPolicyPreference'
/**
 * What a setting that is there but cannot be read, or names no policy PowerShell knows, is given as: not a policy's
 * name, so effectivePolicy counts it as Restricted (failing closed). A setting that is not there is undefined.
 */
export const UNREADABLE = 'unreadable'
/** The policies a command is given: what the person's comes to in the sandbox (sandboxPolicy). */
export const SANDBOX_POLICIES = ['Bypass', 'AllSigned', 'Restricted']

/** A policy's name as PowerShell writes it, from a value read anywhere (case aside, spaces around it); or undefined. */
export function policyName(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  return EXECUTION_POLICIES.find((name) => name.toLowerCase() === text)
}

/**
 * A Group Policy scope (MachinePolicy or UserPolicy), as PowerShell reads its key: EnableScripts 0 is Restricted,
 * 1 is the key's ExecutionPolicy; anything else, no policy there. Values as read (a DWORD or a string).
 */
export function groupPolicyScope({ enableScripts, executionPolicy }) {
  const enable = enableScripts === undefined ? undefined : String(enableScripts).trim()
  if (enable === '0') return 'Restricted'
  if (enable === '1') return executionPolicy === undefined ? undefined : policyName(executionPolicy) ?? UNREADABLE
  return undefined
}

/**
 * The person's policy for one shell, as PowerShell decides it: the first scope that names one, in PowerShell's order
 * (MachinePolicy, UserPolicy, CurrentUser, LocalMachine; Process is not read, see above), Undefined ones and those
 * not set skipped; none, the shell's default. Default (PowerShell's other name for Restricted) and a value it does not
 * know count as Restricted, there: failing closed, as the sandbox did before.
 */
export function effectivePolicy({ machinePolicy, userPolicy, currentUser, localMachine }, fallback) {
  for (const value of [machinePolicy, userPolicy, currentUser, localMachine]) {
    if (value === undefined || (typeof value === 'string' && value.trim() === '')) continue
    const name = policyName(value)
    if (name === 'Undefined') continue
    return name === undefined || name === 'Default' ? 'Restricted' : name
  }
  return fallback
}

/**
 * What the person's policy comes to for a command: what would run for them runs in the sandbox. RemoteSigned and
 * Unrestricted (which lets a local script run, and asks of a downloaded one, in a command that cannot be asked)
 * become Bypass, since every file is a downloaded one to Windows PowerShell there; AllSigned and Restricted stay.
 */
export function sandboxPolicy(policy) {
  if (policy === 'AllSigned' || policy === 'Restricted') return policy
  return 'Bypass'
}

/**
 * PowerShell's default where no scope names a policy: Restricted on Windows itself, RemoteSigned on Windows Server
 * (ProductType ServerNT or LanmanNT); not known, Restricted.
 */
export function windowsPowerShellDefault(productType) {
  const type = typeof productType === 'string' ? productType.trim().toLowerCase() : ''
  return type === 'servernt' || type === 'lanmannt' ? 'RemoteSigned' : 'Restricted'
}

/**
 * PowerShell 7's policy in one of its powershell.config.json files, from what `file` read: undefined where there is no
 * file or it names no policy; UNREADABLE where the file could not be read or parsed (UNREADABLE given), or names a
 * policy PowerShell does not know.
 */
export function configPolicy(text) {
  if (text === undefined) return undefined
  if (typeof text !== 'string') return UNREADABLE
  let config
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return UNREADABLE
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return UNREADABLE
  const key = 'microsoft.powershell:executionpolicy'
  const found = Object.hasOwn(config, 'Microsoft.PowerShell:ExecutionPolicy') ? 'Microsoft.PowerShell:ExecutionPolicy' : Object.keys(config).find((name) => name.toLowerCase() === key)
  if (found === undefined) return undefined
  return policyName(config[found]) ?? UNREADABLE
}

/** Which PowerShell a command runs in, by its program: 'pwsh' for PowerShell 7, otherwise 'windowsPowerShell'. */
export function shellOf(program) {
  return /^pwsh(\.exe)?$/i.test(win32.basename(program)) ? 'pwsh' : 'windowsPowerShell'
}

/**
 * The person's policies for a command, each as sandboxPolicy gives it, from what is found as the person:
 * `registry(hive, key, value)` (a string, a number, or undefined), `file(path)` (text or undefined), `documents`
 * (their Documents folder, or undefined), and `pshome` (PowerShell 7's own folder, or undefined: pshomeOf).
 * Windows PowerShell 5.1 reads its settings from the registry; PowerShell 7 its Group Policy from the registry (or
 * Windows PowerShell's, with UseWindowsPowerShellPolicySetting) and the rest from powershell.config.json in
 * Documents\PowerShell (CurrentUser) and in its own folder (LocalMachine). PowerShell 7 with no policy in either
 * file has the edition's default; where its own folder is not known (a Store alias, a shim), its own file is taken to
 * say what PowerShell 7 ships it with: RemoteSigned.
 */
export function personPolicies({ registry, file, documents, pshome }) {
  const WINDOWS = 'SOFTWARE\\Policies\\Microsoft\\Windows\\PowerShell'
  const CORE = 'SOFTWARE\\Policies\\Microsoft\\PowerShellCore'
  const SHELL = 'SOFTWARE\\Microsoft\\PowerShell\\1\\ShellIds\\Microsoft.PowerShell'
  const group = (hive, key) => groupPolicyScope({ enableScripts: registry(hive, key, 'EnableScripts'), executionPolicy: registry(hive, key, 'ExecutionPolicy') })
  const coreGroup = (hive) => (String(registry(hive, CORE, 'UseWindowsPowerShellPolicySetting') ?? '').trim() === '1' ? group(hive, WINDOWS) : group(hive, CORE))
  const edition = windowsPowerShellDefault(registry('HKLM', 'SYSTEM\\CurrentControlSet\\Control\\ProductOptions', 'ProductType'))
  const windowsPowerShell = effectivePolicy({
    machinePolicy: group('HKLM', WINDOWS),
    userPolicy: group('HKCU', WINDOWS),
    currentUser: registry('HKCU', SHELL, 'ExecutionPolicy'),
    localMachine: registry('HKLM', SHELL, 'ExecutionPolicy'),
  }, edition)
  const pwsh = effectivePolicy({
    machinePolicy: coreGroup('HKLM'),
    userPolicy: coreGroup('HKCU'),
    currentUser: documents === undefined ? undefined : configPolicy(file(win32.join(documents, 'PowerShell', 'powershell.config.json'))),
    localMachine: pshome === undefined ? 'RemoteSigned' : configPolicy(file(win32.join(pshome, 'powershell.config.json'))),
  }, edition)
  return { windowsPowerShell: sandboxPolicy(windowsPowerShell), pwsh: sandboxPolicy(pwsh) }
}

/**
 * PowerShell 7's own folder, from the command dsh chose: that of an absolute pwsh.exe with pwsh.dll beside it, both
 * plain files (`isFile(path)`, not following links); otherwise undefined (a Store alias, a shim, a dotnet tool).
 */
export function pshomeOf(command, isFile) {
  const program = command[0] ?? ''
  if (shellOf(program) !== 'pwsh' || !isPlainWindowsPath(program)) return undefined
  const folder = win32.dirname(program)
  return isFile(program) && isFile(win32.join(folder, 'pwsh.dll')) ? folder : undefined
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

/**
 * The tools' caches, in the command's temp folder: the account's profile, where they would go, is read-only to commands
 * (setup's elevated step takes away what Windows lets Low programs write there), and a cache that outlasted the
 * command would carry one project's files into another's commands.
 */
export function cacheVariables(temp) {
  return { npm_config_cache: win32.join(temp, 'npm-cache') }
}

// ---------------------------------------------------------------------------------------------------------------------
// Windows itself, through koffi (x64 and arm64: 8-byte pointers; the structures are laid out by hand). Every buffer a
// structure points into is held in a variable until the call that reads it has returned.
// ---------------------------------------------------------------------------------------------------------------------

const INFINITE = 0xffffffff
const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 0x102
const CREATE_SUSPENDED = 0x4
const CREATE_UNICODE_ENVIRONMENT = 0x400
const EXTENDED_STARTUPINFO_PRESENT = 0x80000
const CREATE_NO_WINDOW = 0x08000000
const LOGON_WITH_PROFILE = 0x1
const STARTF_USESHOWWINDOW = 0x1
const STARTF_USESTDHANDLES = 0x100
const HANDLE_FLAG_INHERIT = 0x1
const DUPLICATE_SAME_ACCESS = 0x2
const STD_HANDLES = [-10, -11, -12]
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002
const JobObjectBasicUIRestrictions = 4
const JobObjectExtendedLimitInformation = 9
const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
// Handles of other jobs' windows, both clipboard directions, global atoms, desktops, display and system settings,
// signing out: JOB_OBJECT_UILIMIT_* all (0xff).
const JOB_OBJECT_UILIMIT_ALL = 0xff
const JOB_OBJECT_UILIMIT_DESKTOP = 0x40
const WINSTA_ALL_ACCESS = 0x37f
// CreateWindowStation: fail rather than open one of that name that is there already.
const CWF_CREATE_ONLY = 0x1
const ERROR_ALREADY_EXISTS = 183
const LOGON32_LOGON_NEW_CREDENTIALS = 9
const LOGON32_PROVIDER_WINNT50 = 3
// NtSetInformationProcess's class for the error mode SetErrorMode sets, and the value it stores for
// SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX (the first bit is stored the other way round:
// set means "show critical errors"). A process Secondary Logon makes has 1: every dialog shown.
const ProcessDefaultHardErrorMode = 12
const QUIET_HARD_ERROR_MODE = 0x8002
const QUIET_ERROR_MODE = 0x8003
const UOI_NAME = 2
const GENERIC_ALL = 0x10000000
// CreateFileW, for the run files (holdFolders).
const GENERIC_WRITE = 0x40000000
const DELETE = 0x10000
const FILE_SHARE_READ = 0x1
const CREATE_NEW = 1
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_FLAG_DELETE_ON_CLOSE = 0x04000000
const TOKEN_ASSIGN_PRIMARY = 0x1
const TOKEN_DUPLICATE = 0x2
const TOKEN_QUERY = 0x8
const TOKEN_ADJUST_DEFAULT = 0x80
const TokenUser = 1
const TokenGroups = 2
const TokenDefaultDacl = 6
const TokenIntegrityLevel = 25
const SE_GROUP_LOGON_ID = 0xc0000000
const SE_GROUP_INTEGRITY = 0x20
const DISABLE_MAX_PRIVILEGE = 0x1
const WRITE_RESTRICTED = 0x8
const SDDL_REVISION_1 = 1
const CRYPTPROTECT_UI_FORBIDDEN = 0x1
const ERROR_INSUFFICIENT_BUFFER = 122
const SE_KERNEL_OBJECT = 6
const DACL_SECURITY_INFORMATION = 0x4
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const TH32CS_SNAPTHREAD = 0x4
const THREAD_WRITE_DAC = 0x40000
const SidTypeUser = 1
const SidTypeAlias = 4
const LOW_INTEGRITY = 'S-1-16-4096'
const EVERYONE = 'S-1-1-0'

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
  return {
    koffi,
    GetLastError: fn(kernel32, 'GetLastError', U, []),
    SetErrorMode: fn(kernel32, 'SetErrorMode', U, [U]),
    NtSetInformationProcess: koffi.load('ntdll.dll').func('__stdcall', 'NtSetInformationProcess', 'int32', [P, U, P, U]),
    LogonUserW: fn(advapi32, 'LogonUserW', I, [S, S, S, U, U, P]),
    CloseHandle: fn(kernel32, 'CloseHandle', I, [P]),
    LocalFree: fn(kernel32, 'LocalFree', P, [P]),
    GetStdHandle: fn(kernel32, 'GetStdHandle', P, [I]),
    SetHandleInformation: fn(kernel32, 'SetHandleInformation', I, [P, U, U]),
    GetCurrentProcess: fn(kernel32, 'GetCurrentProcess', P, []),
    GetCurrentProcessId: fn(kernel32, 'GetCurrentProcessId', U, []),
    GetProcessTimes: fn(kernel32, 'GetProcessTimes', I, [P, P, P, P, P]),
    GetComputerNameW: fn(kernel32, 'GetComputerNameW', I, [P, P]),
    CreateJobObjectW: fn(kernel32, 'CreateJobObjectW', P, [P, P]),
    SetInformationJobObject: fn(kernel32, 'SetInformationJobObject', I, [P, I, P, U]),
    AssignProcessToJobObject: fn(kernel32, 'AssignProcessToJobObject', I, [P, P]),
    TerminateJobObject: fn(kernel32, 'TerminateJobObject', I, [P, U]),
    ResumeThread: fn(kernel32, 'ResumeThread', U, [P]),
    TerminateProcess: fn(kernel32, 'TerminateProcess', I, [P, U]),
    WaitForSingleObject: fn(kernel32, 'WaitForSingleObject', U, [P, U]),
    GetExitCodeProcess: fn(kernel32, 'GetExitCodeProcess', I, [P, P]),
    CreateDirectoryW: fn(kernel32, 'CreateDirectoryW', I, [S, P]),
    CreateFileW: fn(kernel32, 'CreateFileW', P, [S, U, U, P, U, U, P]),
    CreateToolhelp32Snapshot: fn(kernel32, 'CreateToolhelp32Snapshot', P, [U, U]),
    Thread32First: fn(kernel32, 'Thread32First', I, [P, P]),
    Thread32Next: fn(kernel32, 'Thread32Next', I, [P, P]),
    OpenThread: fn(kernel32, 'OpenThread', P, [U, I, U]),
    CreatePipe: fn(kernel32, 'CreatePipe', I, [P, P, P, U]),
    CreateEventW: fn(kernel32, 'CreateEventW', P, [P, I, I, P]),
    SetEvent: fn(kernel32, 'SetEvent', I, [P]),
    DuplicateHandle: fn(kernel32, 'DuplicateHandle', I, [P, P, P, P, U, I, U]),
    WriteFile: fn(kernel32, 'WriteFile', I, [P, P, U, P, P]),
    InitializeProcThreadAttributeList: fn(kernel32, 'InitializeProcThreadAttributeList', I, [P, U, U, P]),
    UpdateProcThreadAttribute: fn(kernel32, 'UpdateProcThreadAttribute', I, [P, U, 'uintptr_t', P, 'uintptr_t', P, P]),
    DeleteProcThreadAttributeList: fn(kernel32, 'DeleteProcThreadAttributeList', 'void', [P]),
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
    ImpersonateLoggedOnUser: fn(advapi32, 'ImpersonateLoggedOnUser', I, [P]),
    RevertToSelf: fn(advapi32, 'RevertToSelf', I, []),
    LookupAccountNameW: fn(advapi32, 'LookupAccountNameW', I, [S, S, P, P, P, P, P]),
    ConvertSidToStringSidW: fn(advapi32, 'ConvertSidToStringSidW', I, [P, P]),
    ConvertStringSidToSidW: fn(advapi32, 'ConvertStringSidToSidW', I, [S, P]),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: fn(advapi32, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', I, [S, U, P, P]),
    GetSecurityDescriptorDacl: fn(advapi32, 'GetSecurityDescriptorDacl', I, [P, P, P, P]),
    SetSecurityInfo: fn(advapi32, 'SetSecurityInfo', U, [P, I, U, P, P, P, P]),
    CryptUnprotectData: fn(crypt32, 'CryptUnprotectData', I, [P, P, P, P, P, U, P]),
    RegGetValueW: fn(advapi32, 'RegGetValueW', 'int32', [P, S, S, U, P, P, P]),
  }
}

/** A pointer read from a buffer (BigInt, or null for NULL). */
function pointerAt(buffer, offset = 0) {
  const value = buffer.readBigUInt64LE(offset)
  return value === 0n ? null : value
}

/** Checks a call that returns a BOOL or a handle, or fails with what it was and Windows' error number. */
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

/** The DACL of a security descriptor Windows gave (a pointer into it). */
function daclOf(native, descriptor) {
  const present = Buffer.alloc(4)
  const acl = Buffer.alloc(8)
  const defaulted = Buffer.alloc(4)
  check(native, 'GetSecurityDescriptorDacl', native.GetSecurityDescriptorDacl(descriptor, present, acl, defaulted))
  return pointerAt(acl)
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

/** A token's user SID, as text. */
function userOf(native, token) {
  const information = tokenInformation(native, token, TokenUser)
  return sidText(native, pointerAt(information))
}

/** This computer's name, as Windows' own accounts are named under (NetBIOS, not DNS). */
function computerName(native) {
  const name = Buffer.alloc(64)
  const size = Buffer.alloc(4)
  size.writeUInt32LE(32, 0)
  check(native, 'GetComputerNameW', native.GetComputerNameW(name, size))
  return name.toString('utf16le', 0, size.readUInt32LE(0) * 2)
}

/**
 * The SID of an account or group of this computer (never a domain's of the same name), as text.
 * @param kind SidTypeUser for an account, SidTypeAlias for a local group.
 */
function localSid(native, name, kind) {
  const sid = Buffer.alloc(68)
  const sidSize = Buffer.alloc(4)
  sidSize.writeUInt32LE(sid.length, 0)
  const domain = Buffer.alloc(512)
  const domainSize = Buffer.alloc(4)
  domainSize.writeUInt32LE(256, 0)
  const use = Buffer.alloc(4)
  const what = kind === SidTypeUser ? 'sandbox account' : 'group of the sandbox accounts'
  if (native.LookupAccountNameW(null, `${computerName(native)}\\${name}`, sid, sidSize, domain, domainSize, use) === 0) {
    fail(`the ${what} ${name} is not on this computer (Windows error ${String(native.GetLastError())}); Fieldbook's setup makes it, so the command was not run`)
  }
  if (use.readUInt32LE(0) !== kind) fail(`${name} on this computer is not the ${what} Fieldbook's setup makes, so the command was not run`)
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
  const done = native.CryptUnprotectData(input, null, entropy, null, null, CRYPTPROTECT_UI_FORBIDDEN, output)
  const error = native.GetLastError()
  // The buffers the input structures point into stay alive until here.
  void blob.length
  void entropyBytes.length
  if (done === 0) fail(`the sandbox account's password cannot be read back (DPAPI, Windows error ${String(error)}): this needs a Windows sign-in with a password, so the command was not run`)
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

/**
 * STARTUPINFOW (104 bytes on 64-bit Windows) with the given desktop and standard handles, or STARTUPINFOEXW (112) with
 * an attribute list. The desktop buffer must stay alive until the call.
 */
function startupInfo(desktop, handles, attributeList) {
  const size = attributeList === undefined ? 104 : 112
  const info = Buffer.alloc(size)
  info.writeUInt32LE(size, 0)
  if (desktop !== undefined) info.writeBigUInt64LE(BigInt(desktop.address), 16)
  info.writeUInt32LE(STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW, 60)
  info.writeUInt16LE(0, 64)
  handles.forEach((handle, index) => info.writeBigUInt64LE(handle === null ? 0n : BigInt(handle), 80 + index * 8))
  if (attributeList !== undefined) info.writeBigUInt64LE(attributeList.address, 104)
  return info
}

/** A buffer and its address, which koffi gives for a buffer it is handed. */
function addressed(native, buffer) {
  return { buffer, address: native.koffi.address(buffer) }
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
 * A window station made new, and a desktop of its own in it, named at random, both made with `sddl`. The station is
 * the one Windows names after a logon session (no name given, as Chromium's sandbox does: a person who is not an
 * administrator may not name a new one, measured: error 5), made new or not at all (CWF_CREATE_ONLY): one there already
 * is another program's, with its own security. With `freshLogon`, the logon session is one made for it alone (a
 * NEW_CREDENTIALS logon of the person's own, as `user`, their own name, so that the Security log names them; no
 * password checked; impersonated while the station is made, kept until close): the person's own logon session's station is often taken already, by Chromium's sandbox in VS Code and Edge
 * (measured on a signed-in desktop: Service-0x0-<the person's logon>$ there while VS Code runs).
 * @returns the name for STARTUPINFO, and a function that closes both handles (and the logon's).
 */
function desktopApart(native, sddl, what, { freshLogon = false, user = '' } = {}) {
  const descriptor = securityDescriptor(native, sddl)
  let logon = null
  let station = null
  try {
    const attributes = securityAttributes(descriptor)
    if (freshLogon) {
      const out = Buffer.alloc(8)
      if (native.LogonUserW(user, '.', '', LOGON32_LOGON_NEW_CREDENTIALS, LOGON32_PROVIDER_WINNT50, out) === 0) fail(`${what} cannot be made (LogonUserW, Windows error ${String(native.GetLastError())}), so the command was not run`)
      logon = pointerAt(out)
      if (native.ImpersonateLoggedOnUser(logon) === 0) fail(`${what} cannot be made (ImpersonateLoggedOnUser, Windows error ${String(native.GetLastError())}), so the command was not run`)
    }
    let error
    try {
      station = native.CreateWindowStationW(null, CWF_CREATE_ONLY, WINSTA_ALL_ACCESS, attributes)
      error = native.GetLastError()
    } finally {
      // Never go on as another logon: this thread is the one everything else runs on.
      if (logon !== null && native.RevertToSelf() === 0) process.exit(FAILURE_STATUS)
    }
    if (station === null) {
      const taken = error === ERROR_ALREADY_EXISTS ? ': that logon has a window station already, which is not Fieldbook\'s' : ''
      fail(`${what} cannot be made (CreateWindowStationW, Windows error ${String(error)}${taken}), so the command was not run`)
    }
    const name = `fieldbook-${randomBytes(6).toString('hex')}`
    const previous = native.GetProcessWindowStation()
    if (native.SetProcessWindowStation(station) === 0) fail(`${what} cannot be made (SetProcessWindowStation, Windows error ${String(native.GetLastError())}), so the command was not run`)
    const desktop = native.CreateDesktopW(name, null, null, 0, GENERIC_ALL, attributes)
    const desktopError = native.GetLastError()
    native.SetProcessWindowStation(previous)
    if (desktop === null) fail(`${what} cannot be made (CreateDesktopW, Windows error ${String(desktopError)}), so the command was not run`)
    const made = { station, desktop, logon }
    station = null
    logon = null
    return {
      name: `${objectName(native, made.station)}\\${name}`,
      close: () => {
        native.CloseDesktop(made.desktop)
        native.CloseWindowStation(made.station)
        if (made.logon !== null) native.CloseHandle(made.logon)
      },
    }
  } finally {
    if (station !== null) native.CloseWindowStation(station)
    if (logon !== null) native.CloseHandle(logon)
    native.LocalFree(descriptor)
  }
}

/** The logon SID in a token's groups, as text. */
function logonSidOf(native, token) {
  const groups = tokenInformation(native, token, TokenGroups)
  for (let index = 0, count = groups.readUInt32LE(0); index < count; index += 1) {
    if ((groups.readUInt32LE(8 + index * 16 + 8) & SE_GROUP_LOGON_ID) >>> 0 === SE_GROUP_LOGON_ID) return sidText(native, pointerAt(groups, 8 + index * 16))
  }
  return fail("the sandbox account's logon has no logon SID, so the command was not run")
}

/**
 * A job that kills what is in it when its last handle closes. The runner's (`ui`) also has the user-interface limits
 * Chromium's sandbox uses (no other job's windows, no clipboard, no global atoms, no system settings, no signing out)
 * but making a desktop, which the second stage does for the command; the second stage's own, nested in it for the
 * command, has none of its own (Windows refuses to nest a job with them, error 50), and the runner's hold for
 * everything in it. So a command can make a desktop, in its own window station, which is not the one on the screen.
 */
function killingJob(native, { ui = false } = {}) {
  const job = check(native, 'CreateJobObjectW', native.CreateJobObjectW(null, null))
  const limits = Buffer.alloc(144)
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, 16)
  check(native, 'SetInformationJobObject', native.SetInformationJobObject(job, JobObjectExtendedLimitInformation, limits, limits.length))
  if (ui) {
    const restrictions = Buffer.alloc(4)
    restrictions.writeUInt32LE(JOB_OBJECT_UILIMIT_ALL & ~JOB_OBJECT_UILIMIT_DESKTOP, 0)
    check(native, 'SetInformationJobObject (UI)', native.SetInformationJobObject(job, JobObjectBasicUIRestrictions, restrictions, restrictions.length))
  }
  return job
}

/** Puts a suspended process in a job and lets it run; ends it on failure. */
function startInJob(native, job, processHandle, thread, what) {
  if (native.AssignProcessToJobObject(job, processHandle) === 0) {
    const error = native.GetLastError()
    native.TerminateProcess(processHandle, FAILURE_STATUS)
    fail(`${what} cannot be put in its job (Windows error ${String(error)}), so the command was not run`)
  }
  if (native.ResumeThread(thread) === INFINITE) {
    const error = native.GetLastError()
    native.TerminateProcess(processHandle, FAILURE_STATUS)
    fail(`${what} cannot be started (ResumeThread, Windows error ${String(error)}), so the command was not run`)
  }
}

/** Waits for a process, and gives its exit code (as a signed 32-bit number, which exit() turns back into the same). */
function waitFor(native, processHandle) {
  if (native.WaitForSingleObject(processHandle, INFINITE) !== WAIT_OBJECT_0) fail(`waiting for the command failed (Windows error ${String(native.GetLastError())})`)
  const code = Buffer.alloc(4)
  check(native, 'GetExitCodeProcess', native.GetExitCodeProcess(processHandle, code))
  return code.readInt32LE(0)
}

/** Writes all of a buffer to a pipe. */
function writeAll(native, handle, bytes) {
  const written = Buffer.alloc(4)
  for (let at = 0; at < bytes.length; ) {
    const chunk = bytes.subarray(at, Math.min(bytes.length, at + 65536))
    if (native.WriteFile(handle, chunk, chunk.length, written, null) === 0) fail(`the second stage's instructions cannot be given to it (Windows error ${String(native.GetLastError())}), so the command was not run`)
    at += written.readUInt32LE(0)
  }
}

/** A process's exit code as Windows writes it (0xC0000142 rather than -1073741502). */
function hexStatus(code) {
  return `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`
}

/**
 * Waits for the second stage: until it has started the command (`commandStarted`), at most `limitMs`, then for as long
 * as it runs. One that ends before it starts the command fails the command at once, saying why (one that failed of its
 * own accord, with 127, said so itself, on the same error output); one that has not started it in time is ended
 * (`stop`), and the command fails. Never waits on anything else of the second stage's.
 * @param waitExit (ms) whether the second stage has ended, waiting at most that long (INFINITE: until it does).
 * @returns the second stage's exit code (the command's, once it started), and whether the command started.
 */
export function watchSecondStage({ waitExit, exitCode, commandStarted, stop, now = Date.now, limitMs = SECOND_STAGE_START_MS, sliceMs = 250 }) {
  const started = now()
  while (!commandStarted()) {
    if (waitExit(sliceMs)) {
      const code = exitCode()
      if (commandStarted()) return { code, started: true }
      if (code === FAILURE_STATUS) return { code, started: false }
      const why = (code >>> 0) === STATUS_DLL_INIT_FAILED ? ': Windows could not start it, as when a program may not use the window station or desktop it is given' : ''
      fail(`the sandbox's second stage ended before it started the command (exit code ${hexStatus(code)}${why}), so the command was not run`)
    }
    // Looked at once more: the command may have started in the moment since.
    if (now() - started >= limitMs && !commandStarted()) {
      stop()
      fail(`the sandbox's second stage did not start the command within ${String(Math.round(limitMs / 1000))} seconds, so it was ended and the command was not run`)
    }
  }
  waitExit(INFINITE)
  return { code: exitCode(), started: true }
}

/**
 * Leaves a note of a failure in the supervisor's markers' folder, which the supervisor moves to its log, unless
 * RUNNER_NOTES_LIMIT are waiting there already. Best effort.
 */
export function noteFailure(dir, message, { write = writeFileSync, made = mkdirSync, list = readdirSync, now = Date.now } = {}) {
  try {
    const folder = win32.join(dir, RUNNER_NOTES_NAME)
    made(folder, { recursive: true })
    // At most RUNNER_NOTES_LIMIT waiting: no supervisor to take them (or one stopped) must not fill the folder.
    if (list(folder).length >= RUNNER_NOTES_LIMIT) return
    write(win32.join(folder, `${String(now())}-${randomBytes(4).toString('hex')}.txt`), `${message.replace(/[\r\n]+/g, ' ').slice(0, 2000)}\n`, { flag: 'wx' })
  } catch {
    // The command's own error output says it anyway.
  }
}

/**
 * The note for the supervisor's log of how the second stage ended, if any: only one that ended before the command
 * started (with 127, having said why on the command's error output). A command's own exit code, 127 ("not found")
 * among them, is the command's.
 */
export function outcomeNote({ started }) {
  return started ? undefined : "the sandbox's second stage failed before the command ran (exit code 127; what it said is in the command's error output)"
}

/** The first stage: as the person. @returns the command's exit code. */
export function runner(argv, { environment = process.env, cwd = process.cwd(), script = fileURLToPath(import.meta.url) } = {}) {
  const [encoded, ...rest] = argv
  const options = decodeOptions(encoded)
  try {
    const outcome = firstStage(options, rest, { environment, cwd, script })
    const note = outcomeNote(outcome)
    if (note !== undefined && options.access !== undefined) noteFailure(options.access.dir, note)
    return outcome.code
  } catch (error) {
    if (options.access !== undefined) noteFailure(options.access.dir, error instanceof Error ? error.message : String(error))
    throw error
  }
}

function firstStage(options, rest, { environment, cwd, script }) {
  const { writable, command } = parseDshArguments(rest)
  if (!isPlainWindowsPath(cwd)) fail("the command's folder is not a plain absolute path, so the command was not run")
  if (!isPlainWindowsPath(script)) fail("the runner's own path is not a plain absolute path, so the command was not run")
  const native = bindings(options.koffi)
  // Each folder's SID, of the generation its marker names, held for as long as this runs (its run files); with no
  // markers' folder, its own (granted nowhere by Fieldbook).
  const runText = options.access !== undefined ? runFileText({ pid: process.pid, created: ownCreationTime(native), session: lookup(environment, 'DSH_SESSION_ID'), command, at: Date.now() }) : ''
  const holding = options.access !== undefined ? holdFolders(options.access.dir, writable, { open: (path) => openRunFile(native, path, runText), close: (handle) => native.CloseHandle(handle) }) : { generations: writable.map(() => undefined), held: [] }
  const generations = holding.generations
  let proxy
  if (options.proxy !== undefined) {
    proxy = readProxy(options.proxy.portsDir, lookup(environment, 'DSH_SESSION_ID'))
    if (proxy === undefined) process.stderr.write("Fieldbook: Fieldbook's network proxy is not open for this session yet, so this command has no network\n")
  }
  const payload = {
    v: 1,
    koffi: options.koffi,
    cwd,
    command,
    environment: commandEnvironment(environment, { writable, network: options.network, proxy }),
    sids: writable.map((folder, index) => projectWriteSid(folder, generations[index])),
    policies: readPersonPolicies(native, { command }),
  }
  commandLine(command)
  const instructions = encodePayload(payload)
  if (pipeQuota(instructions) > PAYLOAD_LIMIT) fail('the command and its environment are more than the sandbox passes on, so the command was not run')
  const systemRoot = lookup(environment, 'SystemRoot') ?? 'C:\\Windows'
  const token = processToken(native, TOKEN_QUERY)
  let person
  try {
    person = userOf(native, token)
  } finally {
    native.CloseHandle(token)
  }
  localSid(native, options.account, SidTypeUser)
  const group = localSid(native, options.group, SidTypeAlias)
  const password = readPassword(native, options.passwordFile)
  let desktop
  let job
  let pipeRead = null
  let pipeWrite = null
  let child = null
  let startedEvent = null
  try {
    // The second stage's own window station and desktop, apart from the person's and from any other program's: for the
    // person (who makes them) and the sandbox accounts' group, which the second stage's token carries (its logon SID is
    // not known before it exists, and its token cannot be read then: measured, error 5). The group is not one of a
    // command's restricting SIDs, so its write-restricted token gets no write access there by it; and the Medium label
    // with no-read-up and no-write-up keeps a command (Low) from opening them at all.
    desktop = desktopApart(native, `D:P(A;;GA;;;${person})(A;;GA;;;${group})(A;;GA;;;SY)S:(ML;;NWNRNX;;;ME)`, 'a window station and desktop apart from yours for the sandbox', { freshLogon: true, user: STATION_LOGON_USER })
    job = killingJob(native, { ui: true })
    // Set by the second stage once the command has started (manual reset, unnamed).
    startedEvent = check(native, 'CreateEventW', native.CreateEventW(null, 1, 0, null))
    const stage2Line = wide(commandLine([options.node, script, STAGE2], LOGON_COMMAND_LINE_LIMIT))
    const block = environmentBlock(stage2Environment(environment))
    const desktopName = addressed(native, wide(desktop.name))
    // The second stage's standard input is a pipe its instructions come through, big enough to hold them and the line
    // after: both are written without anyone reading, so nothing here ever waits on the second stage but its exit.
    const ends = Buffer.alloc(16)
    check(native, 'CreatePipe', native.CreatePipe(ends, ends.subarray(8), null, pipeQuota(instructions)))
    pipeRead = pointerAt(ends, 0)
    pipeWrite = pointerAt(ends, 8)
    writeAll(native, pipeWrite, instructions)
    const [stdin, stdout, stderr] = standardHandles(native)
    const info = startupInfo(desktopName, [pipeRead, stdout, stderr])
    const processInfo = Buffer.alloc(24)
    // Started in the system folder, not the project: nothing of the command's choosing is near it.
    const started = native.CreateProcessWithLogonW(
      options.account, '.', password, LOGON_WITH_PROFILE, options.node, stage2Line,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, block, win32.join(systemRoot, 'System32'), info, processInfo,
    )
    const error = native.GetLastError()
    password.fill(0)
    void desktopName.buffer.length
    native.CloseHandle(pipeRead)
    pipeRead = null
    if (started === 0) fail(`the sandbox account cannot start the command (CreateProcessWithLogonW, Windows error ${String(error)}), so the command was not run`)
    child = pointerAt(processInfo, 0)
    const thread = pointerAt(processInfo, 8)
    try {
      // No error dialog for it, on the person's screen, waiting for a click: a failure is the command's, said at once.
      const mode = Buffer.alloc(4)
      mode.writeUInt32LE(QUIET_HARD_ERROR_MODE, 0)
      const status = native.NtSetInformationProcess(child, ProcessDefaultHardErrorMode, mode, 4)
      if (status !== 0) fail(`the second stage's error mode cannot be set (status ${hexStatus(status)}), so the command was not run`)
      // The command's standard input and the event, given to the second stage as handles of its own, by value, on the
      // line after its instructions.
      const give = (handle, what) => {
        const out = Buffer.alloc(8)
        if (native.DuplicateHandle(native.GetCurrentProcess(), handle, child, out, 0, 0, DUPLICATE_SAME_ACCESS) === 0) fail(`${what} cannot be given to the second stage (Windows error ${String(native.GetLastError())}), so the command was not run`)
        return String(out.readBigUInt64LE(0))
      }
      const remote = stdin === null ? null : give(stdin, "the command's standard input")
      writeAll(native, pipeWrite, handlesLine(remote, give(startedEvent, 'the event it says the command started with')))
      native.CloseHandle(pipeWrite)
      pipeWrite = null
      startInJob(native, job, child, thread, 'the second stage')
    } catch (failure) {
      native.TerminateProcess(child, FAILURE_STATUS)
      throw failure
    } finally {
      native.CloseHandle(thread)
    }
    const runningJob = job
    const event = startedEvent
    return watchSecondStage({
      waitExit: (ms) => {
        const result = native.WaitForSingleObject(child, ms)
        if (result === WAIT_OBJECT_0) return true
        if (result === WAIT_TIMEOUT) return false
        return fail(`waiting for the command failed (Windows error ${String(native.GetLastError())})`)
      },
      exitCode: () => {
        const code = Buffer.alloc(4)
        check(native, 'GetExitCodeProcess', native.GetExitCodeProcess(child, code))
        return code.readInt32LE(0)
      },
      commandStarted: () => native.WaitForSingleObject(event, 0) === WAIT_OBJECT_0,
      stop: () => native.TerminateJobObject(runningJob, FAILURE_STATUS),
    })
  } finally {
    password.fill(0)
    if (pipeRead !== null) native.CloseHandle(pipeRead)
    if (pipeWrite !== null) native.CloseHandle(pipeWrite)
    if (child !== null) native.CloseHandle(child)
    if (startedEvent !== null) native.CloseHandle(startedEvent)
    if (job !== undefined) native.CloseHandle(job)
    desktop?.close()
  }
}

/**
 * Leaves this process's own security to SYSTEM, and its owner's implicit rights to reading it (OWNER RIGHTS): the
 * command runs as the same account, and must not open it to start a process as its child (with its unrestricted
 * token), read its memory or take its token. Its threads likewise.
 */
function hardenSelf(native) {
  const descriptor = securityDescriptor(native, 'D:P(A;;GA;;;SY)(A;;RC;;;OW)')
  try {
    const dacl = daclOf(native, descriptor)
    const set = (handle, what) => {
      const error = native.SetSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, null, null, dacl, null)
      if (error !== 0) fail(`${what}'s own security cannot be set (Windows error ${String(error)}), so the command was not run`)
    }
    set(native.GetCurrentProcess(), 'the second stage')
    const me = native.GetCurrentProcessId()
    const snapshot = native.CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)
    if (snapshot === null || snapshot === -1n || snapshot === 0xffffffffffffffffn) fail("the second stage's threads cannot be listed, so the command was not run")
    try {
      const entry = Buffer.alloc(28)
      entry.writeUInt32LE(28, 0)
      for (let more = native.Thread32First(snapshot, entry); more !== 0; more = native.Thread32Next(snapshot, entry)) {
        if (entry.readUInt32LE(12) !== me) continue
        const thread = check(native, 'OpenThread', native.OpenThread(THREAD_WRITE_DAC, 0, entry.readUInt32LE(8)))
        try {
          set(thread, "a second stage's thread")
        } finally {
          native.CloseHandle(thread)
        }
      }
    } finally {
      native.CloseHandle(snapshot)
    }
  } finally {
    native.LocalFree(descriptor)
  }
}

/** A Low integrity label for a token (TOKEN_MANDATORY_LABEL), with the SID's memory to free after. */
function lowLabel(native) {
  const sid = sidPointer(native, LOW_INTEGRITY)
  const label = Buffer.alloc(16)
  label.writeBigUInt64LE(sid, 0)
  label.writeUInt32LE(SE_GROUP_INTEGRITY, 8)
  return { label, free: () => native.LocalFree(sid) }
}

/**
 * The command's token: a copy of this one with no privilege but bypassing traverse checks (DISABLE_MAX_PRIVILEGE), write
 * restricted to the account, this logon, Everyone and the SIDs of the folders it may write in, at Low integrity, and
 * with a default DACL for this logon alone and no implicit rights for the owner (OWNER RIGHTS: read only), so that
 * nothing it makes without a folder to inherit from can be opened by another command of the account.
 */
function commandToken(native, token, { user, logon, sids }) {
  const restricting = [user, logon, EVERYONE, ...sids].map((text) => sidPointer(native, text))
  const list = Buffer.alloc(restricting.length * 16)
  restricting.forEach((pointer, index) => list.writeBigUInt64LE(pointer, index * 16))
  const out = Buffer.alloc(8)
  try {
    check(native, 'CreateRestrictedToken', native.CreateRestrictedToken(token, DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED, 0, null, 0, null, restricting.length, list, out))
  } finally {
    restricting.forEach((pointer) => native.LocalFree(pointer))
  }
  const restricted = pointerAt(out)
  const low = lowLabel(native)
  try {
    check(native, 'SetTokenInformation (TokenIntegrityLevel)', native.SetTokenInformation(restricted, TokenIntegrityLevel, low.label, 16))
  } finally {
    low.free()
  }
  const descriptor = securityDescriptor(native, `D:(A;;GA;;;${logon})(A;;GA;;;SY)(A;;RC;;;OW)`)
  try {
    const defaultDacl = Buffer.alloc(8)
    defaultDacl.writeBigUInt64LE(daclOf(native, descriptor) ?? 0n, 0)
    check(native, 'SetTokenInformation (TokenDefaultDacl)', native.SetTokenInformation(restricted, TokenDefaultDacl, defaultDacl, 8))
  } finally {
    native.LocalFree(descriptor)
  }
  return restricted
}

/** What `work` gives, done as the command (its token impersonated); a failure to impersonate, or to stop, fails. */
function asCommand(native, token, work) {
  if (native.ImpersonateLoggedOnUser(token) === 0) fail(`the second stage cannot act as the command (Windows error ${String(native.GetLastError())}), so the command was not run`)
  try {
    return work()
  } finally {
    if (native.RevertToSelf() === 0) process.exit(FAILURE_STATUS)
  }
}

/**
 * Removes a folder as the command's own token (impersonated on this thread, where Node's synchronous file calls run):
 * whatever links the command left in it, this removes nothing the command could not have removed itself.
 */
function removeAs(native, token, folder) {
  if (native.ImpersonateLoggedOnUser(token) === 0) return
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Left in the account's own profile, where only this logon may use it.
  } finally {
    if (native.RevertToSelf() === 0) process.exit(FAILURE_STATUS)
  }
}

// The registry's root keys as handles (sign-extended on 64-bit Windows), RegGetValueW's flags and value types, and
// FOLDERID_Documents (as its bytes are laid out in memory).
const REGISTRY_ROOTS = { HKLM: 0xffffffff80000002n, HKCU: 0xffffffff80000001n }
const RRF_RT_REG_SZ = 0x2
const RRF_RT_REG_EXPAND_SZ = 0x4
const RRF_RT_REG_DWORD = 0x10
const RRF_NOEXPAND = 0x10000000
const REG_SZ = 1
const REG_EXPAND_SZ = 2
const REG_DWORD = 4
const ERROR_FILE_NOT_FOUND = 2
const ERROR_PATH_NOT_FOUND = 3
const FOLDERID_DOCUMENTS = Buffer.from('d09ad3fd8f23af46adb46c85480369c7', 'hex')
/** The most of a powershell.config.json read: a bigger one counts as saying nothing. */
const POLICY_FILE_LIMIT = 1024 * 1024

/**
 * The person's execution policies for the command (personPolicies), read here as the person: their registry hive and
 * their Documents folder are theirs, not the sandbox account's. A setting that is not there counts as not set; one that
 * is there and cannot be read is UNREADABLE (Restricted). A Documents folder Windows does not give counts as having no
 * PowerShell 7 file.
 */
function readPersonPolicies(native, { command }) {
  const registry = (hive, key, value) => {
    try {
      const type = Buffer.alloc(4)
      const data = Buffer.alloc(2048)
      const size = Buffer.alloc(4)
      size.writeUInt32LE(data.length)
      const status = native.RegGetValueW(REGISTRY_ROOTS[hive], key, value, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_RT_REG_DWORD | RRF_NOEXPAND, type, data, size)
      if (status === ERROR_FILE_NOT_FOUND || status === ERROR_PATH_NOT_FOUND) return undefined
      if (status !== 0) return UNREADABLE
      const kind = type.readUInt32LE(0)
      const length = Math.min(size.readUInt32LE(0), data.length)
      if (kind === REG_DWORD && length === 4) return data.readUInt32LE(0)
      if (kind === REG_SZ || kind === REG_EXPAND_SZ) return data.subarray(0, length - (length % 2)).toString('utf16le').replace(/\0+$/, '')
      return UNREADABLE
    } catch {
      return UNREADABLE
    }
  }
  const file = (path) => {
    if (!isPlainWindowsPath(path)) return undefined
    let found
    try {
      found = lstatSync(path)
    } catch (error) {
      return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? undefined : UNREADABLE
    }
    if (!found.isFile() || found.size > POLICY_FILE_LIMIT) return UNREADABLE
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return UNREADABLE
    }
  }
  let documents
  try {
    const getFolder = native.koffi.load('shell32.dll').func('__stdcall', 'SHGetKnownFolderPath', 'int32', ['void *', 'uint32', 'void *', 'void *'])
    const free = native.koffi.load('ole32.dll').func('__stdcall', 'CoTaskMemFree', 'void', ['void *'])
    const out = Buffer.alloc(8)
    const result = getFolder(FOLDERID_DOCUMENTS, 0, null, out)
    const pointer = pointerAt(out)
    try {
      const path = result === 0 && pointer !== null ? native.koffi.decode.string16(pointer) : undefined
      documents = typeof path === 'string' && isPlainWindowsPath(path) ? path : undefined
    } finally {
      if (pointer !== null) free(pointer)
    }
  } catch {
    documents = undefined
  }
  const isFile = (path) => {
    try {
      return lstatSync(path).isFile()
    } catch {
      return false
    }
  }
  return personPolicies({ registry, file, documents, pshome: pshomeOf(command, isFile) })
}

/** The PATH Windows gives every account, for a command whose environment has none. */
function systemPath(systemRoot) {
  return [win32.join(systemRoot, 'System32'), systemRoot, win32.join(systemRoot, 'System32', 'Wbem'), win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';')
}

/** All that comes through standard input (the runner's pipe), up to PAYLOAD_LIMIT. */
function readInstructions() {
  const pieces = []
  let total = 0
  const buffer = Buffer.alloc(65536)
  for (;;) {
    let count
    try {
      count = readSync(0, buffer, 0, buffer.length, null)
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && (error.code === 'EOF' || error.code === 'EPIPE')) break
      throw error
    }
    if (count === 0) break
    total += count
    if (total > PAYLOAD_LIMIT) fail('the second stage was given more instructions than it reads, so the command was not run')
    pieces.push(Buffer.from(buffer.subarray(0, count)))
  }
  return Buffer.concat(pieces)
}

/** The second stage: as the account. @returns the command's exit code. */
export function stage2() {
  const payload = readPayload(readInstructions())
  const native = bindings(payload.koffi)
  // Windows' error dialogs off, for this process and the command, which inherits it: as Node has them for itself, and
  // the runner had them for this one before it ran (a dialog would wait for a click on the person's screen).
  native.SetErrorMode(QUIET_ERROR_MODE)
  const token = processToken(native, TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT)
  let restricted
  let desktop
  let job
  let temp
  try {
    const logon = logonSidOf(native, token)
    const user = userOf(native, token)
    // The command's own window station (Windows names it after this logon, which is the command's alone: made new, or
    // the command does not run) and desktop, for this logon only, at Low integrity so that the command can use them.
    desktop = desktopApart(native, `D:P(A;;GA;;;${logon})(A;;GA;;;SY)(A;;RC;;;OW)S:(ML;;NW;;;LW)`, "the command's own desktop")
    // The command's temp folder, in the account's profile (whose folders the command cannot change: they are not Low),
    // for this logon alone, at Low integrity, and with no implicit rights for the owner (the account).
    const home = homedir()
    temp = win32.join(home, 'AppData', 'Local', 'Temp', `fieldbook-${randomBytes(8).toString('hex')}`)
    const folderDescriptor = securityDescriptor(native, `D:P(A;OICI;FA;;;${logon})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)S:(ML;OICI;NW;;;LW)`)
    try {
      mkdirSync(win32.dirname(temp), { recursive: true })
      const attributes = securityAttributes(folderDescriptor)
      check(native, "CreateDirectoryW (the command's temp folder)", native.CreateDirectoryW(temp, attributes))
    } catch (error) {
      temp = undefined
      throw error
    } finally {
      native.LocalFree(folderDescriptor)
    }
    // Before anything of the command's exists.
    hardenSelf(native)
    restricted = commandToken(native, token, { user, logon, sids: payload.sids })
    // Its folder, as the command reaches it: never started where it would not be in it (unreachableFolder).
    checkCommandFolder(native, restricted, payload.cwd)
    job = killingJob(native)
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
    const caches = cacheVariables(temp)
    const environmentOfCommand = {
      ...without(payload.environment, [...PROFILE_VARIABLES, ...Object.keys(caches), POLICY_VARIABLE]),
      ...profileVariables({ home, temp, user: userInfo().username, domain: computerName(native) }),
      ...caches,
      // The person's policy for the PowerShell the command runs in (after choosePowerShell), as sandboxPolicy gives it.
      [POLICY_VARIABLE]: payload.policies[shellOf(command[0])],
    }
    if (lookup(environmentOfCommand, 'PATH') === undefined) environmentOfCommand.Path = systemPath(systemRoot)
    // CreateProcess looks for a program named without a folder on this process's own PATH: the command's.
    process.env.PATH = lookup(environmentOfCommand, 'PATH')
    // Only the standard handles are inherited (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), not every inheritable handle.
    const [, stdout, stderr] = standardHandles(native)
    const handles = [payload.stdin === null ? null : BigInt(payload.stdin), stdout, stderr]
    const inherited = [...new Set(handles.filter((handle) => handle !== null))]
    for (const handle of inherited) native.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
    let attributeList
    if (inherited.length > 0) {
      const size = Buffer.alloc(8)
      native.InitializeProcThreadAttributeList(null, 1, 0, size)
      attributeList = addressed(native, Buffer.alloc(Number(size.readBigUInt64LE(0))))
      check(native, 'InitializeProcThreadAttributeList', native.InitializeProcThreadAttributeList(attributeList.buffer, 1, 0, size))
      const list = Buffer.alloc(inherited.length * 8)
      inherited.forEach((handle, index) => list.writeBigUInt64LE(BigInt(handle), index * 8))
      attributeList.handles = list
      check(native, 'UpdateProcThreadAttribute', native.UpdateProcThreadAttribute(attributeList.buffer, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, list, list.length, null, null))
    }
    const desktopName = addressed(native, wide(desktop.name))
    const info = startupInfo(desktopName, handles, attributeList)
    const processInfo = Buffer.alloc(24)
    const line = wide(commandLine(command))
    const block = environmentBlock(environmentOfCommand)
    const flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | (attributeList === undefined ? 0 : EXTENDED_STARTUPINFO_PRESENT)
    const created = native.CreateProcessAsUserW(restricted, null, line, null, null, inherited.length > 0 ? 1 : 0, flags, block, payload.cwd, info, processInfo)
    const error = native.GetLastError()
    if (attributeList !== undefined) {
      native.DeleteProcThreadAttributeList(attributeList.buffer)
      void attributeList.handles.length
    }
    void desktopName.buffer.length
    if (created === 0) fail(`the command cannot be started (CreateProcessAsUserW, Windows error ${String(error)}), so it was not run`)
    const child = pointerAt(processInfo, 0)
    const thread = pointerAt(processInfo, 8)
    try {
      startInJob(native, job, child, thread, 'the command')
    } finally {
      native.CloseHandle(thread)
    }
    // The runner waits for this, at most SECOND_STAGE_START_MS, before it waits for the command.
    const started = BigInt(payload.started)
    try {
      check(native, 'SetEvent (the command started)', native.SetEvent(started))
    } finally {
      native.CloseHandle(started)
    }
    const code = waitFor(native, child)
    native.CloseHandle(child)
    if (code >>> 0 === STATUS_DLL_INIT_FAILED) fail(`the command could not start: Windows ended it with ${hexStatus(code)} before it ran (a DLL could not initialise, as when a program may not use the desktop the sandbox gives it)`)
    return code
  } finally {
    // What the command left running goes before its temp folder does.
    if (job !== undefined) {
      native.TerminateJobObject(job, FAILURE_STATUS)
      native.CloseHandle(job)
    }
    if (temp !== undefined && restricted !== undefined) removeAs(native, restricted, temp)
    else if (temp !== undefined) rmSync(temp, { recursive: true, force: true })
    if (restricted !== undefined) native.CloseHandle(restricted)
    desktop?.close()
    native.CloseHandle(token)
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
