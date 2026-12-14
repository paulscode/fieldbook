// The script dsh runs every sandboxed command through on macOS, in place of its own Seatbelt profile (DESIGN-platforms
// §3). As on Linux (sandbox-runner.ts), the patch's `sandbox` row carries it whole, as `/bin/sh -c <script>
// fieldbook-sandbox`, so what dsh runs is what dsh's dump shows, and the lockdown check compares that with what this
// file writes.
//
// dsh's own Seatbelt profile allows everything but writes outside the project: a command could read Fieldbook's token,
// reach any address, and hand work to programs outside the sandbox (Launch Services' `open`, Apple Events through
// `osascript`, `launchctl`, the ssh agent's socket, Docker Desktop's, VS Code's CLI socket). This script gives
// /usr/bin/sandbox-exec a profile of Fieldbook's own instead, which denies everything it does not allow (as Chromium's
// and Claude Code's do):
//
// - reads: everything, but Fieldbook's own folders (data, configuration, state, cache, run: the token, the secret of
//   dsh's web UI, every session's transcript), with only its copies of Node and dsh readable in them, which dsh runs
//   its workflow worker in the sandbox with;
// - writes: the folders dsh lets commands write in (its `--bind` arguments, none in its read-only modes), a temp folder
//   of the command's own, made for it in Fieldbook's data folder and removed when it ends (TMPDIR names it), and a
//   few devices (/dev/null, terminals);
// - in each folder commands may write in, never the files that make a program outside the sandbox run code, whether
//   they exist yet or not: any `.git` at any depth (a repository in a subfolder included), and at the top of the folder
//   `.vscode`, `.envrc`, `.devcontainer`, `.devcontainer.json`, `.husky` and `*.code-workspace`, whatever their case
//   (APFS is case-insensitive). Seatbelt checks each access against the path the kernel resolved, so a link that leads
//   into one of them gains nothing, and a hard link to one cannot be made (it is checked as a write to the file);
// - in each folder commands may write in, the hard-linked files the supervisor found there (linked-protection.ts):
//   never written, renamed or removed (a folder that holds them, whole), nor the folders on the way to them renamed or
//   removed, since a write through one would change the file wherever else it is, such as in pnpm's store. A folder
//   the supervisor has not looked through yet, or could not keep so, is not allowed to commands for writes at all, and
//   each command says why; a path of its plan that is no longer there stops the command. Commands are also told to
//   have pnpm clone or copy packages rather than link them;
// - no Unix socket at all (but socketpair, which needs no path), no Apple Events, no Launch Services, no launchd jobs,
//   no pasteboard, no keychain: only the few system services that ordinary command-line programs need to start (the
//   user and group directory, the system log, notifications, the per-user temp folder's helper);
// - the network by the setting: with `ask`, none (no name lookups either); with `per-site` and `every-site`, only the
//   port of the session's own proxy on this computer's loopback (proxy/network.ts), which the supervisor writes into a
//   file named by the session in the proxy folder (hidden with the rest of the data folder) and which the script reads
//   by the session ID dsh gives each command (DSH_SESSION_ID, which the model cannot set), with the command's proxy
//   variables naming it; with `allow`, any address, the system's name lookups and its certificate checks, but still no
//   Unix socket.
//
// Also: no folder on the way to Fieldbook's may be renamed, removed or replaced (a project that holds ~/.config could
// otherwise move Fieldbook's folder out of the hidden path, or put one of its own in place); nothing of other
// processes (their arguments and environment, their paths, their signals); no terminal but the command's own (none of
// the person's other terminals, and so no new pseudo-terminal: script and expect do not work); and, when the command
// ends, whatever it left running is stopped: what is in its process group, and what carries its mark
// (FIELDBOOK_COMMAND) in its environment. macOS has no process namespace to end, so a process that both left the group
// (setsid) and dropped the mark outlives its command, inside the sandbox still.
//
// Known and accepted (DESIGN-platforms §3.4): Seatbelt's "localhost" is any address of this computer, so with the proxy
// a command can reach the proxy's port number on the computer's other addresses too, where only Fieldbook's proxy
// listens, on 127.0.0.1. And no setting but `allow` reaches a server on this computer (one another command started
// included): commands share the computer's loopback, and the profile cannot tell theirs apart. The proxy's port is open
// to every program here, so each request must carry the session's secret (proxy/server.ts), which the script puts in
// the command's proxy variables.
//
// dsh's arguments are bubblewrap's (dsh hands `runnerCommand` the same ones on every system). The script accepts exactly
// the ones dsh 0.2.2-rc.5 gives and nothing else: anything it does not know makes the command not run, rather than run
// with less than the profile was meant to hold it to.
//
// The paths go to sandbox-exec as parameters (-D NAME=path), which the profile names with (param "NAME"): no path
// ever becomes part of the profile's own text. The one place a path must be part of a regular expression (the top of
// a folder) gets every character a regular expression treats specially escaped by sed first.
import { posix } from 'node:path'
import type { CommandsNetwork } from './config.ts'
import type { FieldbookPaths } from './paths.ts'
import { realFolder } from './own-folders.ts'
import { isInside, NOT_LOOKED_WHY, PACKAGE_COPY_UNSET, PACKAGE_COPY_VARIABLES } from './sandbox-runner.ts'
import { shellQuote } from './shell.ts'

/** What the script needs to know. Every path is absolute and is written into the script as it is. */
export interface SeatbeltRunnerOptions {
  /** Which sandbox the options are for: macOS's Seatbelt (the Linux script's options have no `kind`). */
  readonly kind: 'seatbelt'
  /** The sandbox-exec program: /usr/bin/sandbox-exec. */
  readonly sandboxExecPath: string
  /** Fieldbook's own folders, which commands can neither read nor write (`seatbeltFolders`). */
  readonly hiddenFolders: readonly string[]
  /** Folders in those that commands may still read (Fieldbook's copies of Node and dsh). Each in one of `hiddenFolders`. */
  readonly readableFolders: readonly string[]
  /**
   * The folder each command's own temp folder is made in, and removed from when it ends: in one of `hiddenFolders`, so
   * that no other command sees it.
   */
  readonly tempFolder: string
  /**
   * `ask`: commands have no network, and leaving the sandbox for it takes an approval. `allow`: they have it.
   * `per-site` and `every-site`: they have none of their own, only the session's port of the supervisor's proxy.
   */
  readonly network: CommandsNetwork
  /** For `per-site` and `every-site`: the folder where the supervisor writes each session's proxy port. */
  readonly proxy?: { readonly portsDir: string } | undefined
  /** The person's home folder: no folder commands may write in may be it or hold it. Without it, only Fieldbook's folders are looked at. */
  readonly home?: string | undefined
  /** getconf, which names the per-user temp folder (DARWIN_USER_TEMP_DIR): /usr/bin/getconf; another for the tests. */
  readonly getconfPath?: string | undefined
  /**
   * The file the supervisor writes the plan of each folder's hard-linked files into (linkedFilesFileOf, in the data
   * folder, which commands do not see), read when each command starts. Without it, hard-linked files are not looked
   * after (setup's and the tests' tries of the script).
   */
  readonly linkedFile?: string | undefined
}

/** Whether a sandbox script's options are the Seatbelt script's (the Linux script's have no `kind`). */
export function isSeatbeltRunner<T extends object>(options: T | Omit<SeatbeltRunnerOptions, 'network'>): options is Omit<SeatbeltRunnerOptions, 'network'> {
  return 'kind' in options && options.kind === 'seatbelt'
}

/** The user name in a command's proxy variables, whose password is its session's secret (proxy/server.ts checks it). */
export const PROXY_USER = 'fieldbook'

/** Where sandbox-exec is on every macOS: never looked for on PATH. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** What dsh looks for in a command's error output to tell that the sandbox, not the command, failed. */
export const SEATBELT_FAILURE_SIGNATURES: readonly string[] = ['sandbox-exec: ']

/** The temp folders' folder, in the data folder. */
export function sandboxTempFolder(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return posix.join(paths.dataDir, 'tmp')
}

/**
 * Fieldbook's folders as the Seatbelt profile treats them: all hidden, as on Linux (data, configuration, state, cache
 * and run; one inside another goes with it), named as the system names them (links followed: Seatbelt compares the
 * paths the kernel resolved), with Fieldbook's copies of Node and dsh readable, and the commands' temp folders in the
 * data folder. The run folder is hidden wherever it is: macOS has no /run to empty.
 */
export function seatbeltFolders(paths: FieldbookPaths): Pick<SeatbeltRunnerOptions, 'hiddenFolders' | 'readableFolders' | 'tempFolder'> {
  const all = [paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir, paths.runDir].map(realFolder)
  return {
    hiddenFolders: all.filter((folder, index) => all.indexOf(folder) === index && !all.some((other) => isInside(folder, other))),
    readableFolders: [paths.nodeFolder, paths.dshFolder].map(realFolder),
    tempFolder: sandboxTempFolder({ dataDir: realFolder(paths.dataDir) }),
  }
}

/**
 * Variables that lead a command to a service outside the sandbox, unset for it (the sockets themselves are out of its
 * reach whatever they say): the session bus, the desktop, the key agents, VS Code's CLI and git sockets; and
 * NODE_EXTRA_CA_CERTS, as on Linux.
 */
const UNSET_VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO', 'NODE_EXTRA_CA_CERTS', 'VSCODE_IPC_HOOK_CLI', 'VSCODE_GIT_IPC_HANDLE']

/** The proxy variables a command gets with its session's port (the same names as on Linux: PROXY_VARIABLES). */
const PROXY_URL_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'npm_config_proxy', 'npm_config_https_proxy']
const PROXY_OTHER_VARIABLES: readonly (readonly [string, string])[] = [
  ['NO_PROXY', 'localhost,127.0.0.1,::1'],
  ['no_proxy', 'localhost,127.0.0.1,::1'],
  ['NODE_USE_ENV_PROXY', '1'],
]

/**
 * The system services a command may look up: the user and group directory (getpwuid, id), the system log and logd
 * (os_log), notifications (notify_*), and the helper that makes the per-user temp folder. Nothing that runs anything
 * it is asked to, opens an application, or holds a secret.
 */
const MACH_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.system.logger',
  'com.apple.logd',
  'com.apple.system.notification_center',
  'com.apple.bsd.dirhelper',
]

/**
 * A name as a regular expression that matches it in any case: `.git` is `\.[Gg][Ii][Tt]`. Seatbelt's regular
 * expressions have no flag for case, and APFS, as macOS formats it, finds `.GIT/config` at `.git/config`.
 */
export function anyCase(name: string): string {
  return [...name].map((character) => (/[a-z]/i.test(character) ? `[${character.toUpperCase()}${character.toLowerCase()}]` : /[.+*?()[\]{}|^$\\-]/.test(character) ? `\\${character}` : character)).join('')
}

/** Names protected at the top of each folder commands may write in, as the guard plugin has them (PROTECTED_AT_TOP). */
const PROTECTED_AT_TOP = ['.vscode', '.envrc', '.devcontainer', '.devcontainer.json', '.husky']

/**
 * The profile's fixed beginning: everything denied, then what commands need, then every read. Ordered as Seatbelt
 * decides, the last rule that matches an access winning (measured on macOS 15.5).
 */
function profileHead(): string[] {
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    // Other processes: nothing of them, their arguments, environment and program paths included (KERN_PROCARGS2,
    // proc_pidpath), and no signal. Both denials are needed: measured on macOS 15.5, a process outside could be read
    // with either alone.
    '(deny process-info*)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    '(allow user-preference-read)',
    '(allow ipc-posix-shm ipc-posix-sem)',
    `(allow mach-lookup (global-name ${MACH_SERVICES.map((name) => `"${name}"`).join(' ')}))`,
    '(allow file-ioctl file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$"))',
    // Sockets may be made (Node's and Python's child processes talk through socketpairs); what they may reach is the
    // network rules' to say, and no rule here lets one reach a path.
    '(allow system-socket (socket-domain AF_UNIX) (socket-domain AF_INET) (socket-domain AF_INET6))',
    '(allow file-read*)',
    // Terminals: the command's own (its controlling terminal, and the ones its 0, 1 and 2 are, which the script adds),
    // never another of the person's, which a command could read keystrokes from and write into. So no new pseudo-
    // terminal either (script, expect): its other end would be one more /dev/ttys.
    '(deny file-read* (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/pty") (literal "/dev/ptmx"))',
    '(allow file-read* file-write* file-ioctl (literal "/dev/tty"))',
  ]
}

/** The network rules for a setting, but the proxy's port, which the script adds. */
function networkRules(network: CommandsNetwork): string[] {
  if (network !== 'allow') return []
  return [
    '(allow network-outbound (remote ip "*:*"))',
    '(allow network-bind network-inbound (local ip "*:*"))',
    // Name lookups go through mDNSResponder's socket, and certificate checks through trustd: with the network open
    // anyway, they let a command do what it could do without them.
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    '(allow mach-lookup (global-name "com.apple.trustd.agent"))',
  ]
}

/** The folders on the way to a path, from its parent up to (not with) `/`. */
function ancestors(path: string): string[] {
  const found: string[] = []
  for (let at = posix.dirname(posix.normalize(path)); at !== '/' && at !== '.'; at = posix.dirname(at)) found.push(at)
  return found
}

/** Whether `path` is `folder` or in it. */
function within(path: string, folder: string): boolean {
  const base = posix.normalize(folder).replace(/(.)\/$/, '$1')
  const normal = posix.normalize(path)
  return normal === base || normal.startsWith(base === '/' ? '/' : `${base}/`)
}

/**
 * The paths the profile names besides the writable folders, each by a parameter: H<n> the hidden folders, N<n> the
 * readable ones in them, A<n> every folder on the way to a hidden one (none of which a command may rename, remove or
 * replace: renaming `~/.config` away would take Fieldbook's folder in it out of the hidden path, with whatever is in it),
 * and M<n> the hidden folders on the way to a readable one or to the temp folders, whose metadata alone commands may
 * read (Node finds its own path, and `cd` its folder, by looking at each folder on the way).
 */
export function seatbeltPaths(options: Pick<SeatbeltRunnerOptions, 'hiddenFolders' | 'readableFolders' | 'tempFolder'>): { hidden: string[]; readable: string[]; above: string[]; onTheWay: string[] } {
  const unique = (paths: readonly string[]): string[] => [...new Set(paths)]
  const hidden = options.hiddenFolders.map((folder) => posix.normalize(folder))
  const above = unique(hidden.flatMap(ancestors)).filter((folder) => !hidden.some((each) => within(folder, each)))
  const onTheWay = unique([...options.readableFolders.flatMap(ancestors), posix.normalize(options.tempFolder), ...ancestors(options.tempFolder)]).filter((folder) => hidden.some((each) => within(folder, each)))
  return { hidden, readable: options.readableFolders.map((folder) => posix.normalize(folder)), above, onTheWay }
}

/** The profile's rules, in order, as one line each: what the script and the tests build on. */
export function seatbeltProfileRules(options: Pick<SeatbeltRunnerOptions, 'hiddenFolders' | 'readableFolders' | 'tempFolder' | 'network'>): { head: string[]; folders: string[]; network: string[] } {
  const paths = seatbeltPaths(options)
  const named = (letter: string, list: readonly string[], filter = 'literal'): string => list.map((_path, index) => `(${filter} (param "${letter}${String(index)}"))`).join(' ')
  return {
    head: profileHead(),
    folders: [
      // After the writes dsh allows (the script puts those first): a project that holds one of Fieldbook's folders
      // must not let commands write there either, nor move a folder on the way to one.
      `(deny file-read* file-write* ${named('H', paths.hidden, 'subpath')})`,
      ...(paths.above.length === 0 ? [] : [`(deny file-write* ${named('A', paths.above)})`]),
      ...(paths.onTheWay.length === 0 ? [] : [`(allow file-read-metadata ${named('M', paths.onTheWay)})`]),
      ...(paths.readable.length === 0 ? [] : [`(allow file-read* ${named('N', paths.readable, 'subpath')})`]),
      '(allow file-read* file-write* (subpath (param "TMP")))',
      // The folder of the command's own mktemp (MKTEMP_SHIM), read-only.
      '(allow file-read* (subpath (param "BIN")))',
    ],
    network: networkRules(options.network),
  }
}

/**
 * The command's mktemp, first on its PATH: macOS's own makes a file in the per-user temp folder, which commands may not
 * write in, when it is given no template, before it looks at TMPDIR; this one gives it the command's own temp folder
 * then (`-p "$TMPDIR"`), and leaves everything else as it is.
 */
export const MKTEMP_SHIM = [
  '#!/bin/sh',
  "# Fieldbook's mktemp for commands in macOS's sandbox: in TMPDIR, the command's own temp folder, when no template or",
  '# folder is given.',
  's=0',
  'for a do',
  '  if [ $s = 1 ]; then s=0; continue; fi',
  '  case $a in',
  '    -t) s=1 ;;',
  '    -p | -p?* | --tmpdir*) exec /usr/bin/mktemp "$@" ;;',
  '    -*) ;;',
  '    *) exec /usr/bin/mktemp "$@" ;;',
  '  esac',
  'done',
  'exec /usr/bin/mktemp -p "${TMPDIR:-/tmp}" "$@"',
]

/** The protected names' rule for the writable folder number `k` (its parameters W<k> and E<k>), on one line. */
export function protectedRule(k: number | string): string {
  const top = PROTECTED_AT_TOP.map(anyCase).join('|')
  return (
    `(deny file-write* (require-all (subpath (param "W${k}")) (regex #"/${anyCase('.git')}(/|$)"))` +
    ` (regex (string-append "^" (param "E${k}") #"/(${top})(/|$)"))` +
    ` (regex (string-append "^" (param "E${k}") #"/[^/]*${anyCase('.code-workspace')}$")))`
  )
}

/**
 * A rule with `<k>` in it, as sh words that make it with the loop's $k there: the rule's own text in single quotes, so
 * the shell changes nothing in it.
 */
function withK(rule: string): string {
  if (rule.includes("'")) throw new Error('seatbeltRunnerScript: a rule has a single quote in it.')
  return rule
    .split('<k>')
    .map((piece) => `'${piece}'`)
    .join('"$k"')
}

/** The name the script runs under, its $0: in its messages and in the list of processes. */
const SCRIPT_NAME = 'fieldbook-sandbox'

/**
 * dsh's `runnerCommand` for the script: the system's sh, given the script's text and its name.
 * @throws as `seatbeltRunnerScript` does.
 */
export function seatbeltRunnerCommand(options: SeatbeltRunnerOptions): string[] {
  return ['/bin/sh', '-c', seatbeltRunnerScript(options), SCRIPT_NAME]
}

/**
 * The text of the sandbox script, a POSIX `sh` script, for `/bin/sh -c`.
 * @throws when a path is not absolute or has a line break or a NUL in it, a readable folder or the temp folder is in
 * none of the hidden ones, `network` is not a setting, or a proxy setting has no proxy folder.
 */
export function seatbeltRunnerScript(options: SeatbeltRunnerOptions): string {
  const { sandboxExecPath, hiddenFolders, readableFolders, tempFolder, network } = options
  const word = (name: keyof SeatbeltRunnerOptions, path: string): string => {
    if (typeof path !== 'string' || !posix.isAbsolute(path) || /[\n\r\0]/.test(path)) throw new Error(`seatbeltRunnerScript: ${name} must be an absolute path on one line.`)
    return shellQuote(posix.normalize(path))
  }
  if (!(['ask', 'allow', 'per-site', 'every-site'] as const).includes(network)) throw new Error('seatbeltRunnerScript: network must be "per-site", "every-site", "ask" or "allow".')
  const proxied = network === 'per-site' || network === 'every-site'
  if (proxied && options.proxy === undefined) throw new Error('seatbeltRunnerScript: per-site and every-site need the folder of the proxy ports.')
  if (hiddenFolders.length === 0) throw new Error("seatbeltRunnerScript: hiddenFolders must name Fieldbook's folders.")
  const inHidden = (path: string): boolean => hiddenFolders.some((folder) => posix.normalize(path).startsWith(`${posix.normalize(folder).replace(/\/$/, '')}/`))
  const sandboxExec = word('sandboxExecPath', sandboxExecPath)
  for (const folder of hiddenFolders) word('hiddenFolders', folder)
  if (hiddenFolders.some((folder) => posix.normalize(folder) === '/')) throw new Error('seatbeltRunnerScript: / cannot be one of hiddenFolders.')
  for (const folder of readableFolders) {
    word('readableFolders', folder)
    if (!inHidden(folder)) throw new Error('seatbeltRunnerScript: each of readableFolders must be in one of hiddenFolders.')
  }
  const temps = word('tempFolder', tempFolder)
  const getconf = word('getconfPath', options.getconfPath ?? '/usr/bin/getconf')
  // The folders no folder commands may write in may be, or hold: the home folder and Fieldbook's own.
  const guarded = [...(options.home === undefined ? [] : [options.home]), ...hiddenFolders].map((folder) => word('home', folder.length > 1 ? folder.replace(/\/+$/, '') : folder))
  if (!inHidden(tempFolder)) throw new Error('seatbeltRunnerScript: tempFolder must be in one of hiddenFolders.')
  const ports = proxied && options.proxy !== undefined ? word('proxy', options.proxy.portsDir) : undefined
  const linkedFile = options.linkedFile === undefined ? undefined : word('linkedFile', options.linkedFile)
  const rules = seatbeltProfileRules(options)
  const quoteRules = (lines: readonly string[]): string => {
    const text = lines.join('\n')
    // The profile goes into the script in single quotes.
    if (text.includes("'")) throw new Error('seatbeltRunnerScript: a rule has a single quote in it.')
    return `'${text}\n'`
  }
  const paths = seatbeltPaths(options)
  const parameters = [
    ...paths.hidden.map((folder, index) => `-D H${index}=${shellQuote(folder)}`),
    ...paths.readable.map((folder, index) => `-D N${index}=${shellQuote(folder)}`),
    ...paths.above.map((folder, index) => `-D A${index}=${shellQuote(folder)}`),
    ...paths.onTheWay.map((folder, index) => `-D M${index}=${shellQuote(folder)}`),
  ].join(' ')

  const fail = (message: string, status = 1): string[] => [`  echo ${shellQuote(`${SCRIPT_NAME}: ${message}`)} >&2`, `  exit ${status}`]
  return [
    "# Fieldbook's sandbox script for macOS, generated from its config.json and given to dsh in its patch. dsh runs every",
    `# sandboxed command through it, as: /bin/sh -c <this> ${SCRIPT_NAME} <dsh's bwrap arguments> -- <command>. It runs the`,
    "# command under /usr/bin/sandbox-exec with Fieldbook's own profile, which denies what it does not allow: commands read",
    "# everything but Fieldbook's own folders (Node and dsh excepted), write only in the folders dsh names and a temp folder",
    "# of their own, never the project files other programs run code from, reach no Unix socket, no application and no",
    ...(network === 'allow'
      ? ['# keychain, and keep the network.']
      : proxied
        ? ["# keychain, and reach the network only through their session's port of Fieldbook's proxy."]
        : ['# keychain, and have no network.']),
    "IFS=' '",
    '# A line break.',
    "nl='",
    "'",
    "# Every descriptor the script was given but 0, 1, 2 and dsh's 7 is closed before the command starts: one that",
    '# whatever started dsh left open would reach the command, and a descriptor open on a file is out of the profile\'s',
    '# reach. Those from 3 to 9 the shell closes; those above 9, which a POSIX sh cannot name, bash closes as it starts',
    '# sandbox-exec (as bash -p, which reads no file and no function from the environment).',
    "above=''",
    'for f in /dev/fd/*; do',
    '  n=${f##*/}',
    '  case $n in',
    "    0 | 1 | 2 | 7 | '' | *[!0-9]*) ;;",
    '    [3-9]) eval "exec $n>&-" ;;',
    '    # Not the folder the pattern was read from, closed since.',
    '    *) if [ -e "$f" ]; then above="$above $n"; fi ;;',
    '  esac',
    'done',
    "# dsh's arguments, exactly as dsh 0.2.2-rc.5 gives them: the whole disk read-only, its own devices, processes and",
    '# /proc, then, where commands may write, an empty /tmp and each folder they may write in (the same path twice).',
    '# Anything else, and the command does not run: it would run with less than the profile was meant to hold it to.',
    'if [ $# -lt 10 ] || [ "$1" != --ro-bind ] || [ "$2" != / ] || [ "$3" != / ] || [ "$4" != --dev ] || [ "$5" != /dev ] || [ "$6" != --unshare-pid ] || [ "$7" != --proc ] || [ "$8" != /proc ] || [ "$9" != --die-with-parent ]; then',
    ...fail("dsh's arguments are not the ones this script knows, so the command was not run"),
    'fi',
    'shift 9',
    'if [ "$1" = --tmpfs ] && [ "${2-}" = /tmp ]; then shift 2; fi',
    "# The per-user temp folder (getconf's DARWIN_USER_TEMP_DIR), where xcrun keeps its cache: without a slash at its end.",
    `ut=$(${getconf} DARWIN_USER_TEMP_DIR 2>/dev/null) || ut=''`,
    'while :; do',
    '  case $ut in',
    '    /?*/) ut=${ut%/} ;;',
    '    /?*) break ;;',
    "    *) ut=''; break ;;",
    '  esac',
    'done',
    'w=0',
    'while [ "$1" = --bind ]; do',
    '  if [ $# -lt 4 ] || [ "$2" != "$3" ]; then',
    ...fail("dsh's arguments are not the ones this script knows, so the command was not run").map((line) => `  ${line}`),
    '  fi',
    '  case $2 in',
    '    /*) ;;',
    '    *)',
    ...fail('a folder dsh lets commands write in is not an absolute path, so the command was not run').map((line) => `    ${line}`),
    '      ;;',
    '  esac',
    '  # A folder with a line break in its name cannot be escaped line by line below.',
    '  case $2 in *"',
    '"*)',
    ...fail('a folder dsh lets commands write in has a line break in its name, so the command was not run').map((line) => `    ${line}`),
    '      ;;',
    '  esac',
    '  # The folder without a slash at its end (the top-of-folder rules would not match otherwise); /, and a path that is',
    "  # not plain (// . ..), are refused.",
    '  r=$2',
    '  while :; do',
    '    case $r in',
    '      / | *[!/]) break ;;',
    '      *) r=${r%/} ;;',
    '    esac',
    '  done',
    '  case $r in',
    '    / | *//* | */./* | */../* | */. | */..)',
    ...fail('a folder dsh lets commands write in is / or not a plain path, so the command was not run').map((line) => `    ${line}`),
    '      ;;',
    '  esac',
    "  # Neither the home folder nor one that holds it, nor one of Fieldbook's folders nor one that holds one: the",
    "  # session-folder rule, which Fieldbook checks by the session's folder as written; here by what each folder is (-ef),",
    '  # as the command starts, so that a link renamed on the way to the session\'s folder since gets nowhere.',
    `  for f in ${guarded.join(' ')}; do`,
    '    v=$f',
    '    while :; do',
    '      if [ "${v:-/}" -ef "$r" ]; then',
    `        printf '${SCRIPT_NAME}: commands would be able to write in %s, which is or holds %s (the home folder, or a folder of Fieldbook itself), so the command was not run: open a session in the folder of the project itself\\n' "$r" "$f" >&2`,
    '        exit 1',
    '      fi',
    '      if [ -z "$v" ]; then break; fi',
    '      v=${v%/*}',
    '    done',
    '  done',
    "  # Nor the per-user temp folder nor one that holds it, by what each folder is: xcrun's cache there names the programs",
    '  # /usr/bin/git and the other stand-ins for Xcode\'s tools run, outside the sandbox too.',
    '  v=$ut',
    '  while [ -n "$ut" ]; do',
    '    if [ "${v:-/}" -ef "$r" ]; then',
    `      printf '${SCRIPT_NAME}: commands would be able to write in %s, which is or holds %s (the per-user temp folder, whose xcrun cache programs outside the sandbox trust), so the command was not run: open a session in the folder of the project itself\\n' "$r" "$ut" >&2`,
    '      exit 1',
    '    fi',
    '    if [ -z "$v" ]; then break; fi',
    '    v=${v%/*}',
    '  done',
    '  eval "w$w=\\$r"',
    '  w=$((w + 1))',
    '  shift 3',
    'done',
    'if [ "$1" != -- ] || [ $# -lt 2 ]; then',
    ...fail("dsh's arguments are not the ones this script knows, so the command was not run"),
    'fi',
    'shift',
    '# The command\'s own temp folder, private to it, in Fieldbook\'s data folder: removed when it ends.',
    'umask 077',
    `t=${temps}`,
    'if [ -L "$t" ] || { [ ! -d "$t" ] && ! /bin/mkdir -m 700 "$t" 2>/dev/null && [ ! -d "$t" ]; }; then',
    ...fail("the folder of the commands' temp folders cannot be made, so the command was not run"),
    'fi',
    'if ! t=$(/usr/bin/mktemp -d "$t/XXXXXXXX") || ! t=$(cd -P -- "$t" && pwd -P); then',
    ...fail("the command's temp folder cannot be made, so it was not run"),
    'fi',
    '# Its mktemp (MKTEMP_SHIM), in a folder of its own beside it, read-only to the command.',
    'b=$t-bin',
    `if ! /bin/mkdir -m 700 "$b" || ! printf '%s\\n' ${MKTEMP_SHIM.map(shellQuote).join(' ')} > "$b/mktemp" || ! /bin/chmod 500 "$b/mktemp"; then`,
    '  /bin/rm -rf "$t" "$b"',
    ...fail("the command's temp folder cannot be made, so it was not run"),
    'fi',
    '# The command, and whatever it starts, carry this mark in their environment: when it ends, what is left of it, in',
    "# this script's process group (dsh starts each command in a group of its own) or carrying the mark, is stopped, as",
    '# on Linux, where the sandbox goes with its command. A process that left the group and dropped the mark outlives it',
    '# (still in the sandbox: macOS has no process namespace to end).',
    'id=${t##*/}',
    'reap() {',
    '  g=$(/bin/ps -o pgid= -p $$ 2>/dev/null) || g=""',
    '  g=${g##* }',
    '  r=0',
    '  while [ $r -lt 5 ]; do',
    '    l=$(/bin/ps -axE -o pid= -o pgid= -o command= 2>/dev/null) || l=""',
    `    pids=$(printf '%s\\n' "$l" | /usr/bin/awk -v me=$$ -v g="$g" -v id="$id" '$1 != me && (($2 == me && g == me) || index($0 " ", " FIELDBOOK_COMMAN" "D=" id " ") > 0) { printf "%s ", $1 }')`,
    "    alive=''",
    '    for p in $pids; do',
    '      if kill -0 "$p" 2>/dev/null; then alive="$alive $p"; fi',
    '    done',
    '    if [ -z "$alive" ]; then break; fi',
    '    kill -KILL $alive 2>/dev/null',
    '    r=$((r + 1))',
    '  done',
    '}',
    "trap 'reap; /bin/rm -rf \"$t\" \"$b\"' EXIT",
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    `unset ${[...UNSET_VARIABLES, ...PACKAGE_COPY_UNSET].join(' ')}`,
    '# pnpm and uv clone or copy packages into the project, never hard-link them to their stores.',
    ...PACKAGE_COPY_VARIABLES.map(([name, value]) => `${name}=${value}`),
    `export ${PACKAGE_COPY_VARIABLES.map(([name]) => name).join(' ')}`,
    'TMPDIR=$t',
    'PATH=$b${PATH:+:$PATH}',
    'export TMPDIR PATH',
    "# xcrun, which /usr/bin/git, make, clang and the other stand-ins for Xcode's tools run, keeps a cache in the per-user",
    "# temp folder, where commands may not write: each command is given a copy of it in its own temp folder (xcrun_db",
    "# names it), copied before the sandbox starts, never through a link (cp -P), and only where no folder commands may",
    '# write in holds it (refused above already: this again, in case); without it each of those tools says it could not',
    '# write it.',
    'cx=1',
    'if [ -z "$ut" ] || [ ! -f "$ut/xcrun_db" ] || [ -L "$ut/xcrun_db" ]; then cx=0; fi',
    'k=0',
    'while [ $cx = 1 ] && [ $k -lt $w ]; do',
    '  eval "r=\\$w$k"',
    '  v=$ut',
    '  while [ -n "$v" ]; do',
    '    if [ "$v" -ef "$r" ]; then cx=0; fi',
    '    v=${v%/*}',
    '  done',
    '  k=$((k + 1))',
    'done',
    'if [ $cx = 1 ]; then /bin/cp -P "$ut/xcrun_db" "$t/xcrun_db" 2>/dev/null || :; fi',
    'xcrun_db=$t/xcrun_db',
    'export xcrun_db',
    "# The profile: each folder dsh lets commands write in, Fieldbook's folders, the temp folder, the protected names in",
    '# each folder commands write in, the network. Paths are parameters (-D), never part of the text.',
    "set -- -- \"$@\"",
    "# The command's own terminals: those its 0, 1 and 2 are (through 3 and 4 for 1 and 2: tty reads its 0).",
    "terminals=''; n=0",
    'exec 3>&1 4>&2',
    'for d in 0 3 4; do',
    '  if s=$(/usr/bin/tty <&"$d" 2>/dev/null); then',
    '    case $s in',
    '      /dev/ttys*[!0-9]*) ;;',
    '      /dev/ttys[0-9]*)',
    '        set -- -D "T$n=$s" "$@"',
    `        terminals="$terminals"${withK('(allow file-read* file-write* file-ioctl (literal (param "T<k>")))\n').replaceAll('"$k"', '"$n"')}`,
    '        n=$((n + 1))',
    '        ;;',
    '    esac',
    '  fi',
    'done',
    'exec 3>&- 4>&-',
    "writes=''; protect=''; linked=''; q=0",
    ...(linkedFile === undefined
      ? []
      : [
          "# The supervisor's plan of each folder's hard-linked files (linked-protection.ts), when it is a plain file.",
          `lf=${linkedFile}`,
          `if [ -L "$lf" ] || [ ! -f "$lf" ] || [ ! -r "$lf" ]; then lf=''; fi`,
        ]),
    'k=0',
    'while [ $k -lt $w ]; do',
    '  eval "r=\\$w$k"',
    "  # The folder as a regular expression: every character one treats specially, escaped.",
    "  if ! e=$(printf '%s\\n' \"$r\" | LC_ALL=C /usr/bin/sed -e 's/[].[()*+?{}|$^\\\\]/\\\\&/g'); then",
    ...fail('sed failed, so the command was not run').map((line) => `  ${line}`),
    '  fi',
    '  set -- -D "W$k=$r" -D "E$k=$e" "$@"',
    ...(linkedFile === undefined
      ? [`  writes="$writes"${withK('(allow file-write* (subpath (param "W<k>")))\n')}`]
      : [
          "  # The hard-linked files of the folder, as the supervisor's plan for it has them now: a write through one would",
          "  # change the file wherever else it is, such as in pnpm's store, which every other project runs code from. Each",
          '  # path of the plan is denied every write (a folder of them whole), the folders on the way to them being renamed',
          '  # or removed. A folder the plan has nothing for, or says cannot be kept so, is not allowed to commands for writes',
          '  # at all, and the command says why. A path of the plan that is gone or is a link now was moved since the',
          '  # supervisor looked (by something outside the sandbox: commands cannot move them), and the command does not run.',
          "  st=''; why=''; got=''",
          '  if [ -n "$lf" ] && lr=$(cd -P -- "$r" 2>/dev/null && pwd -P); then',
          "    sec=''",
          '    while IFS= read -r l || [ -n "$l" ]; do',
          '      case $l in',
          '        "folder $lr") sec=1 ;;',
          "        'folder '*) sec='' ;;",
          '        ok) if [ -n "$sec" ]; then st=ok; fi ;;',
          `        'refuse '*) if [ -n "$sec" ]; then st=refuse; why=\${l#refuse }; fi ;;`,
          `        'pin '* | 'file '* | 'dir '*) if [ -n "$sec" ]; then got=$got$l$nl; fi ;;`,
          '      esac',
          '    done < "$lf"',
          '  fi',
          '  if [ "$st" = ok ]; then',
          `    writes="$writes"${withK('(allow file-write* (subpath (param "W<k>")))\n')}`,
          '    set -f',
          '    IFS=$nl',
          '    for l in $got; do',
          '      x=${l#* }',
          `      case $x in "$lr"/*) ;; *) x='' ;; esac`,
          '      if [ -z "$x" ] || [ -L "$x" ] || [ ! -e "$x" ]; then',
          `        printf '${SCRIPT_NAME}: %s, which Fieldbook keeps read-only (a file that is also somewhere else, a folder of such files, or a folder on the way to one), has moved or gone since Fieldbook looked through %s, so the command was not run: Fieldbook looks again before the next tool call, so try it again\\n' "\${l#* }" "$r" >&2`,
          '        exit 1',
          '      fi',
          '      set -- -D "L$q=$x" "$@"',
          '      case $l in',
          `        'dir '*) linked="$linked"${withK(' (subpath (param "L<k>"))').replaceAll('"$k"', '"$q"')} ;;`,
          `        *) linked="$linked"${withK(' (literal (param "L<k>"))').replaceAll('"$k"', '"$q"')} ;;`,
          '      esac',
          '      q=$((q + 1))',
          '    done',
          "    IFS=' '",
          '    set +f',
          '  else',
          `    if [ -z "$why" ]; then why=${shellQuote(NOT_LOOKED_WHY)}; fi`,
          `    printf '${SCRIPT_NAME}: commands can only read %s for now, not write in it: %s\\n' "$r" "$why" >&2`,
          '  fi',
        ]),
    `  protect="$protect"${withK(`${protectedRule('<k>')}\n`)}`,
    '  k=$((k + 1))',
    'done',
    `if [ -n "$linked" ]; then linked="(deny file-write*$linked)$nl"; fi`,
    `p=${quoteRules(rules.head)}"$terminals$writes"${quoteRules(rules.folders)}"$protect$linked"${rules.network.length === 0 ? '' : quoteRules(rules.network)}`,
    ...(ports === undefined
      ? []
      : [
          "# The session's proxy port, by the session ID dsh gave this command (a name of letters, digits, - and _ only),",
          '# from its file in the proxy folder, where that is a plain file and not a link; and the variables that make it the',
          "# command's proxy. Without it, the command has no network, and says so.",
          "port=''; secret=''",
          'case ${DSH_SESSION_ID-} in',
          "  '' | *[!A-Za-z0-9_-]*) ;;",
          '  *)',
          `    f=${ports}/$DSH_SESSION_ID`,
          '    if [ ${#DSH_SESSION_ID} -le 64 ] && [ -f "$f" ] && [ ! -L "$f" ]; then',
          "      IFS=' ' read -r port secret rest < \"$f\" || :",
          '    fi',
          '    ;;',
          'esac',
          'case $port in',
          '  [1-9] | [1-9][0-9] | [1-9][0-9][0-9] | [1-9][0-9][0-9][0-9] | [1-9][0-9][0-9][0-9][0-9]) if [ "$port" -gt 65535 ]; then port=\'\'; fi ;;',
          "  *) port='' ;;",
          'esac',
          "# The session's secret, which the proxy asks each request for: 64 hex digits.",
          'case $secret in',
          "  '' | *[!0-9a-f]*) port='' ;;",
          "  *) if [ ${#secret} -ne 64 ]; then port=''; fi ;;",
          'esac',
          'if [ -n "$port" ]; then',
          '  set -- -D "PORT=$port" "$@"',
          `  p="$p"${quoteRules(['(allow network-outbound (remote ip (string-append "localhost:" (param "PORT"))))'])}`,
          ...PROXY_URL_VARIABLES.map((name) => `  ${name}=http://${PROXY_USER}:$secret@127.0.0.1:$port; export ${name}`),
          ...PROXY_OTHER_VARIABLES.map(([name, value]) => `  ${name}=${shellQuote(value)}; export ${name}`),
          'else',
          `  echo "${SCRIPT_NAME}: Fieldbook's network proxy is not open for this session yet, so this command has no network" >&2`,
          'fi',
        ]),
    `set -- -p "$p" -D "TMP=$t" -D "BIN=$b" ${parameters} "$@"`,
    '# Run, and wait: when it ends, what is left of it is stopped, and its temp folder goes.',
    'if [ -n "$above" ]; then',
    `  FIELDBOOK_COMMAND=$id /bin/bash -p -c 'for n in $1; do eval "exec $n>&-"; done; shift; exec "$@"' ${SCRIPT_NAME} "$above" ${sandboxExec} "$@"`,
    'else',
    `  FIELDBOOK_COMMAND=$id ${sandboxExec} "$@"`,
    'fi',
    'exit $?',
    '',
  ].join('\n')
}
