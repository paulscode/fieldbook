// The script dsh runs every sandboxed command through, in place of bwrap. The patch's `sandbox` row (rows.ts) carries
// it whole, as `/bin/sh -c <script> fieldbook-sandbox`, so there is no file of it that anyone could change: what dsh
// runs is what dsh's dump shows, and the lockdown check compares that with what this file writes.
//
// dsh's own sandbox mounts the whole disk readable (`--ro-bind / /`) and keeps the network, so a command the agent
// runs could read dsh's credentials file, which holds the Outcrop token, and the run folder, which holds the agent's
// sign-in URL. It could also ask a service outside the sandbox to run something for it: the user's systemd and
// session bus in /run/user, docker or the system bus in /run, the desktop's X11 sockets in /tmp. Checked by hand:
// `systemd-run --user --wait --pipe curl ...` ran outside dsh's no-network sandbox and reached the network.
//
// dsh calls its runner as `<runner> <dsh's bwrap arguments> -- <command>`. This script puts Fieldbook's own
// arguments just before the first "--", after every one of dsh's, because a later mount wins over an earlier one:
//
// - always: the desktop's and agents' variables unset, a new session (no terminal to type into), no shared IPC, an
//   empty /tmp (dsh adds one only when commands may write), and an empty /run, where most of the user's and the
//   system's services listen (systemd, the session and system buses, docker, libvirt, a VPN's daemon). Only the
//   folders NixOS and Guix System keep their programs in are mounted again;
// - with `ask`: no network either;
// - with `per-site` and `every-site`: no network either, but Fieldbook's proxy (proxy/network.ts): the supervisor
//   keeps a unix socket for each dsh session in the proxy folder of the data folder, and the script mounts the one of
//   the session dsh names in DSH_SESSION_ID (which dsh sets for each command, and the model cannot) into the sandbox,
//   at PROXY_SOCKET. Before the command starts, a forwarder (FORWARDER, run with Fieldbook's own Node, which commands
//   see read-only) listens on 127.0.0.1:PROXY_PORT in the command's own network and hands each connection to that
//   socket; and the command's environment names it as its proxy (PROXY_VARIABLES). The forwarder decides nothing: the
//   supervisor, behind the socket, decides what each connection may reach, so a command that stopped it or put
//   something else on its port could reach nothing more. Which session's answers count is which socket the script
//   chose, outside the sandbox: a command cannot reach another session's socket. A session whose socket is not there
//   (the supervisor has not heard of it yet) runs its command with no network, and says so;
// - with `allow`: in /run, what looking up a name takes as well: systemd-resolved's folder, the file /etc/resolv.conf
//   leads to (NetworkManager's, resolvconf's), and avahi's socket for .local names. The desktop's X11 server stays in
//   reach through its abstract socket, which only a network namespace hides;
// - then each of dsh's own mounts that one of those empty folders would hide, again, so that dsh's view of the
//   project stays as dsh made it;
// - then, in each folder dsh lets commands write in, the files and folders that make a program outside the sandbox
//   run code, read-only and whole where they exist: a command that writes `.git/config` (core.fsmonitor) or a git hook
//   gets VS Code's git extension to run a program of its choosing within seconds. So commands can read the repository
//   but not change it (no commit, no new branch: those need an approval). Missing ones are not created, and one that
//   is a symbolic link is left as it is. Each is opened here and mounted from its file descriptor, after a check that
//   the descriptor is open on that very file: given a path, bwrap would look it up again, and a link a command put
//   there (`.vscode -> ../../../run`) would have it mount whatever the link leads to, hidden folders included, where
//   commands can read it. The descriptors are closed in the sandbox before the command starts;
// - then /dev/null in place of each socket, outside /run and /tmp, of a service that runs what it is asked to: those
//   of LXD, Incus, the Guix and Nix daemons and Docker Desktop (in the home folder), the sockets in the home's ssh
//   and gpg folders (ssh's shared connections, gpg's agent), and those install.json lists, which setup and
//   `fieldbook doctor` fill with what `findReachableSockets` finds on this computer, and write into a file of the data
//   folder the script reads at each start (so that one they add needs no new patch). Each where it is a socket when the
//   command starts; any other socket outside /run and /tmp stays in reach, one made after the last search until
//   doctor searches again. A list too long for bwrap (ONE_BY_ONE_ARGUMENTS) also names folders that hold many of its
//   sockets, and the script hides each such folder whole where that hides none of dsh's mounts, the home folder nor
//   Fieldbook's folders: bwrap takes 9000 arguments at most, and some thousands of sockets one by one would have every
//   command fail;
// - before those, each folder on the way to one of Fieldbook's own that is in a folder commands may write in (a
//   session in the home folder: ~/.config, ~/.local/share), mounted on itself, so that no command can rename or remove
//   it: one that moved ~/.config aside would have the next command find no ~/.config/fieldbook to hide, and read it
//   where it went. And where one of Fieldbook's folders, or the way to it, is now reached through a link that was not
//   there when the agent started, the command is not run: the script would hide what the link leads to;
// - in each folder commands may write in, the hard-linked files the supervisor found there (linked-protection.ts), each
//   read-only on itself (or a folder that holds them, read-only whole), and the folders on the way to them mounted on
//   themselves, so that none can be moved aside: a write through one would change the file wherever else it is, such
//   as in pnpm's store, which every other project runs code from. A folder the supervisor has not looked through yet,
//   or could not keep so, is mounted read-only whole instead, and each command says why; a path of its plan that is no
//   longer there stops the command. Commands are also told to have pnpm clone or copy packages rather than link them;
// - last, each of Fieldbook's own folders as an empty folder: data (the token, the secret of dsh's web UI, every
//   session's transcript and checkpoints), configuration, state, cache and run (the agent's sign-in URL), with only
//   Fieldbook's copies of Node and dsh readable in them, which dsh runs its workflow worker in the sandbox with.
//   Hidden whole, a file in them cannot show up again under a running command when the host replaces it, as one
//   file mounted alone does.
//
// Then it runs bwrap. dsh's arguments at the pin are options and absolute paths, so its first "--" ends them.
//
// bwrap 0.4 (Debian 11, Ubuntu 20.04, RHEL 8 and 9) cannot mount a file over a socket, so on such a system with one
// of those sockets every command fails: setup is to try the script in both settings before it uses it.
import { posix } from 'node:path'
import type { CommandsNetwork } from './config.ts'
import { lstatSync, readdirSync, statSync } from 'node:fs'
import { realFolder, realPath } from './own-folders.ts'
import type { FieldbookPaths } from './paths.ts'
import { shellQuote } from './shell.ts'

/** What the script needs to know. Every path is absolute and is written into the script as it is. */
export interface SandboxRunnerOptions {
  /** The bwrap program. */
  readonly bwrapPath: string
  /**
   * Fieldbook's own folders, each of which commands see as an empty folder (`sandboxFolders` says which). One that is
   * not there when a command starts holds nothing to hide, and is left out for that command.
   */
  readonly hiddenFolders: readonly string[]
  /**
   * Folders in those that commands may still read, read-only (`sandboxFolders`). Each must be in one of
   * `hiddenFolders`.
   */
  readonly readableFolders: readonly string[]
  /** The person's home folder, where Docker Desktop keeps its sockets; without it, those two are not looked for. */
  readonly home?: string | undefined
  /**
   * More sockets to hide, as absolute paths, written into the script: for setup's and doctor's tries of it.
   */
  readonly extraSockets?: readonly string[] | undefined
  /**
   * A file the script reads when each command starts, one absolute path a line: the sockets `findReachableSockets`
   * found on this computer, which setup and `fieldbook doctor` keep in install.json and write there (SOCKETS_FILE, in
   * the data folder, which commands do not see). So that a socket they add is hidden from the next command on, without
   * the patch, and so the agent's configuration, changing. Read only where it is a plain file, not a link.
   */
  readonly socketsFile?: string | undefined
  /**
   * `ask`: commands have no network, and leaving the sandbox for it takes an approval. `allow`: they have it.
   * `per-site` and `every-site`: they have none of their own, only the supervisor's proxy (`proxy`).
   */
  readonly network: CommandsNetwork
  /**
   * For `per-site` and `every-site`: the folder of the sessions' proxy sockets (proxySocketsDir, in the data folder),
   * and the Node the forwarder runs with (Fieldbook's own, readable in the sandbox).
   */
  readonly proxy?: { readonly socketsDir: string; readonly nodePath: string } | undefined
  /**
   * The file the supervisor writes the plan of each folder's hard-linked files into (linkedFilesFileOf, in the data
   * folder, which commands do not see), read when each command starts. Without it, hard-linked files are not looked
   * after (setup's and the tests' tries of the script).
   */
  readonly linkedFile?: string | undefined
}

/** Where a command finds its session's proxy socket, in the sandbox (in /run, which the script empties). */
export const PROXY_SOCKET = '/run/fieldbook-proxy.sock'

/** The port the forwarder listens on, in each command's own network. */
export const PROXY_PORT = 3128

/** The proxy's address, as a command is given it. */
export const PROXY_URL = `http://127.0.0.1:${PROXY_PORT}`

/**
 * What a command's environment says of proxies when it has Fieldbook's: every variable tools read for an HTTP(S)
 * proxy, in both cases, npm's own two, Node's switch that has its http, https and fetch use them (Node 24), and only
 * this computer's own names and addresses as the ones reached directly (a server the command started itself).
 */
export const PROXY_VARIABLES: readonly (readonly [string, string])[] = [
  ['HTTP_PROXY', PROXY_URL],
  ['HTTPS_PROXY', PROXY_URL],
  ['ALL_PROXY', PROXY_URL],
  ['http_proxy', PROXY_URL],
  ['https_proxy', PROXY_URL],
  ['all_proxy', PROXY_URL],
  ['npm_config_proxy', PROXY_URL],
  ['npm_config_https_proxy', PROXY_URL],
  ['NO_PROXY', 'localhost,127.0.0.1,::1'],
  ['no_proxy', 'localhost,127.0.0.1,::1'],
  ['NODE_USE_ENV_PROXY', '1'],
]

/**
 * The forwarder, run in the sandbox as `node -e FORWARDER <socket>`: it listens on 127.0.0.1:PROXY_PORT, hands each
 * connection to the socket, both ways, and says "ready" on its standard output once it listens, then lets go of it
 * (so that the script, which waits for that word, goes on while it keeps running). Plain JavaScript with Node's own
 * modules, no quote of either kind (it goes into the script in single quotes).
 */
export const FORWARDER = [
  "const fs=require(`node:fs`),net=require(`node:net`),path=process.argv[1];",
  "const server=net.createServer({allowHalfOpen:true},(c)=>{const u=net.connect({path,allowHalfOpen:true});",
  "c.on(`error`,()=>u.destroy());u.on(`error`,()=>c.destroy());c.pipe(u);u.pipe(c)});",
  "server.on(`error`,()=>process.exit(1));",
  "server.listen(" + String(PROXY_PORT) + ",`127.0.0.1`,()=>{fs.writeSync(1,`ready`);fs.closeSync(1);fs.openSync(`/dev/null`,`w`)});",
].join('')

/**
 * Fieldbook's folders as the sandbox treats them: all hidden (data, configuration, state, cache and run; one inside
 * another goes with it, and the run folder with /run or /tmp, where it is in one), and in the data folder Fieldbook's copies of Node and dsh readable. Those are published
 * software and nothing of the person's, and dsh needs them in the sandbox: it runs its workflow worker there with
 * that Node and a file of that dsh, and gives commands that Node as DSH_NODE_EXECUTABLE.
 */
export function sandboxFolders(paths: FieldbookPaths): Pick<SandboxRunnerOptions, 'hiddenFolders' | 'readableFolders'> {
  // The runtime folder in /run or /tmp, which the script empties whole, needs no line of its own: so the script, and
  // the patch that carries it, are the same whatever XDG_RUNTIME_DIR a terminal has (/run/user/<uid>, or none).
  const emptied = ['/run/', '/tmp/'].some((folder) => paths.runDir.startsWith(folder))
  // As the system names them, links followed (a FIELDBOOK_HOME reached through a link): bwrap mounts on a path, and
  // cannot make the folders on the way to one that goes through a link.
  const all = [paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir, ...(emptied ? [] : [paths.runDir])].map(realFolder)
  return {
    hiddenFolders: all.filter((folder, index) => all.indexOf(folder) === index && !all.some((other) => isInside(folder, other))),
    readableFolders: [paths.nodeFolder, paths.dshFolder].map(realFolder),
  }
}

/** A folder's path with `.`, `..`, doubled slashes and a slash at the end taken out, as the script compares paths. */
function folderPath(folder: string): string {
  const normal = posix.normalize(folder)
  return normal.length > 1 && normal.endsWith('/') ? normal.slice(0, -1) : normal
}

/** Whether `path` is in `folder`, comparing whole names. */
export function isInside(path: string, folder: string): boolean {
  return path.startsWith(folder.endsWith('/') ? folder : `${folder}/`)
}

/**
 * Variables that lead a command to a service outside the sandbox: the session bus, the desktop, the key agents; and
 * NODE_EXTRA_CA_CERTS. Fieldbook no longer gives dsh the server's own certificate authority through it (the guard
 * adds it inside dsh's process, rows.ts), and dsh's environment leaves the person's out (launch.ts); it stays here in
 * case either ever changes: the trust is dsh's own, not the commands'.
 */
const UNSET_VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO', 'NODE_EXTRA_CA_CERTS']

/**
 * Folders in /run that hold the system's programs on NixOS and Guix System, which PATH names there
 * (/run/current-system/sw/bin, /run/wrappers/bin; /run/current-system/profile/bin, /run/setuid-programs), and the
 * graphics drivers NixOS puts in /run/opengl-driver. Mounted again, read-only, where they exist, once /run is empty.
 */
const SYSTEM_PROGRAM_FOLDERS = ['/run/current-system', '/run/wrappers', '/run/setuid-programs', '/run/opengl-driver']

/**
 * What looking up a name takes in /run, mounted again read-only with `allow`, where it exists: systemd-resolved's
 * folder, which /etc/resolv.conf most often leads to (its stub listens on 127.0.0.53, and its socket answers
 * lookups only), and avahi's socket, through which .local names are looked up. Neither runs anything it is asked to.
 */
const NAME_LOOKUP = ['/run/systemd/resolve', '/run/avahi-daemon/socket']

/**
 * Sockets outside /run and /tmp of services that run what they are asked to, outside the sandbox: LXD's and Incus's
 * (containers given any of the host's folders), and the Guix and Nix daemons' (builds; anyone may connect).
 */
const SERVICE_SOCKETS = ['/var/snap/lxd/common/lxd/unix.socket', '/var/lib/incus/unix.socket', '/var/guix/daemon-socket/socket', '/nix/var/nix/daemon-socket/socket']

/** Docker Desktop's sockets, in the home folder. */
const SERVICE_SOCKETS_IN_HOME = ['.docker/desktop/docker.sock', '.docker/run/docker.sock']

/**
 * The folders of the home where ssh keeps the sockets of its shared connections (ControlMaster: any command could run
 * a command on another computer through one, as the person) and gpg its agent's. When a command starts, the script
 * hides each socket directly in ~/.ssh (/dev/null in its place), and, whole (an empty folder in its place), each
 * folder in ~/.ssh that holds a socket then, and ~/.gnupg when it holds one: so a socket made there later, while the
 * command runs, is hidden too. ~/.ssh itself stays, for git over ssh with "Allowed": a socket made directly in it
 * after the command started, or in a folder of it that held none then, is in that command's reach (a ControlPath in a
 * folder of ~/.ssh keeps a new one out, once a first is there). They come and go with the connections, so they are
 * not listed one by one, and the search for sockets leaves them out (hiddenByRule): names that begin with a dot too.
 */
const SOCKET_FOLDERS_IN_HOME = ['.ssh', '.gnupg'] as const

/** A path the script can write as one word: absolute, on one line. */
function oneLine(path: string): boolean {
  return posix.isAbsolute(path) && !/[\n\r\0]/.test(path)
}

/**
 * Where the home's ssh and gpg folders, and the links in ~/.ssh, lead when the script is made: ~/.ssh's real folder
 * where it is a link (its sockets and folders hidden as ~/.ssh's are); the real folders of ~/.gnupg and of each link in
 * ~/.ssh to a folder (each hidden whole where it holds a socket); and the real path of each link in ~/.ssh to a socket.
 * Only those that differ from the path as written, and that are there.
 */
function homeSocketLinks(home: string | undefined): { ssh: string[]; folders: string[]; sockets: string[] } {
  const ssh: string[] = []
  const folders: string[] = []
  const sockets: string[] = []
  if (home !== undefined) {
    const written = posix.join(home, '.ssh')
    const sshReal = realFolder(written)
    if (sshReal !== written) ssh.push(sshReal)
    const gnupg = posix.join(home, '.gnupg')
    if (realFolder(gnupg) !== gnupg) folders.push(realFolder(gnupg))
    let names: string[] = []
    try {
      names = readdirSync(sshReal)
    } catch {
      // No ~/.ssh: nothing in it.
    }
    for (const name of names) {
      const entry = posix.join(sshReal, name)
      try {
        if (!lstatSync(entry).isSymbolicLink()) continue
        const target = realPath(entry)
        const kind = statSync(target)
        if (kind.isDirectory()) folders.push(target)
        else if (kind.isSocket()) sockets.push(target)
      } catch {
        // A link to nothing: nothing to hide.
      }
    }
  }
  return { ssh: ssh.filter(oneLine), folders: folders.filter(oneLine), sockets: sockets.filter(oneLine) }
}

/** Whether the script hides a socket by the rule for the home's ssh and gpg folders, without its being listed. */
export function hiddenByRule(socket: string, home: string | undefined): boolean {
  if (home === undefined) return false
  const inside = posix.relative(posix.normalize(home), posix.normalize(socket)).split('/')
  const [top, ...rest] = inside
  return (top === '.ssh' && (rest.length === 1 || rest.length === 2)) || (top === '.gnupg' && rest.length === 1)
}

/** bwrap's options that mount a source on a destination writable: the two words after each are the two paths. */
const WRITABLE_MOUNT_OPTIONS = ['--bind', '--bind-try', '--dev-bind', '--dev-bind-try']

/** bwrap's options that mount a source on a destination read-only. */
const READ_ONLY_MOUNT_OPTIONS = ['--ro-bind', '--ro-bind-try']

/**
 * Files and folders of a project that a program outside the sandbox runs code from, each mounted read-only whole:
 * the repository (`.git`, a folder, or a file in a worktree or a submodule: VS Code runs git in every open folder,
 * and git runs programs its settings and hooks name), VS Code's own folder settings and tasks, direnv's `.envrc`, dev
 * containers, and husky's hooks. Whole, because a command can otherwise move a protected file aside or point git
 * elsewhere (`.git/commondir`), and a folder mounted whole cannot be renamed, nor detached by the host replacing a
 * file inside it. VS Code's workspace files (`*.code-workspace`) at the top of the folder are added when the script
 * runs.
 */
export const PROTECTED_IN_PROJECTS = ['.git', '.vscode', '.envrc', '.devcontainer', '.devcontainer.json', '.husky']

/**
 * The file descriptors the script opens those files on: every one a POSIX sh can name (3 to 9) but 7, on which dsh
 * gives some programs a control channel (SUBPROCESS_CONTROL_FD at the pin). So at most six can be kept read-only;
 * with more, the command is not run.
 */
const DESCRIPTORS = [3, 4, 5, 6, 8, 9]

/**
 * Where the script looks for readlink, which tells it what a descriptor is open on and where /etc/resolv.conf leads:
 * the system's folders only, never PATH, where a folder of the project could come first with a program of its own.
 */
const READLINK_PATHS = ['/usr/bin/readlink', '/bin/readlink', '/run/current-system/sw/bin/readlink', '/run/current-system/profile/bin/readlink']

/**
 * Where the script looks for bash, which closes the descriptors above 9 it was given (a POSIX sh names only 0 to 9 in
 * a redirection): the system's folders only, never PATH, as for readlink.
 */
const BASH_PATHS = ['/usr/bin/bash', '/bin/bash', '/run/current-system/sw/bin/bash', '/run/current-system/profile/bin/bash']

/**
 * A long list of sockets is not all mounted over one by one: bwrap takes 9000 arguments at most, and each socket takes
 * three, so a computer with some thousands of them (a shared TMPDIR full of programs' leftover sockets) would have every
 * command fail. Where the list's sockets would take more than ONE_BY_ONE_ARGUMENTS arguments, folders that hold
 * SOCKETS_TO_HIDE_FOLDER or more of them are listed too, each on a line of its own starting with FOLDER_LINE, only until
 * what is left fits (socketFoldersToHide). The script hides such a folder whole (an empty folder in its place, where a
 * socket made later is hidden too) instead of each socket in it, unless, by the paths links lead to, that would hide one
 * of dsh's mounts, the home folder or one of Fieldbook's folders, or the folder is in one commands may write in: then
 * each socket in it is hidden one by one, as before. The folder's other files are hidden with it.
 */
export const ONE_BY_ONE_ARGUMENTS = 6000
export const SOCKETS_TO_HIDE_FOLDER = 16
export const FOLDER_LINE = 'folder '

/**
 * The folders to hide whole for a list of sockets (absolute paths, one each: as the list file has them): none while
 * the sockets fit in ONE_BY_ONE_ARGUMENTS. Otherwise, until what is left fits, the folder with the most sockets not
 * yet in a folder chosen, of those holding SOCKETS_TO_HIDE_FOLDER or more such sockets and with no folder in them that
 * does (so never a folder above one that would do, which would hide more); never / nor a folder at the top of it.
 */
export function socketFoldersToHide(sockets: readonly string[]): string[] {
  const unique = [...new Set(sockets)]
  const fits = (left: number, folders: number): boolean => left * 3 + folders * 2 <= ONE_BY_ONE_ARGUMENTS
  if (fits(unique.length, 0)) return []
  const under = new Map<string, string[]>()
  for (const socket of unique) {
    for (let folder = posix.dirname(socket); folder.split('/').length > 2; folder = posix.dirname(folder)) {
      const held = under.get(folder)
      if (held === undefined) under.set(folder, [socket])
      else held.push(socket)
    }
  }
  const covered = new Set<string>()
  const chosen: string[] = []
  let left = unique.length
  while (!fits(left, chosen.length)) {
    const uncovered = new Map<string, number>()
    for (const [folder, held] of under) {
      let count = 0
      for (const socket of held) if (!covered.has(socket)) count += 1
      if (count >= SOCKETS_TO_HIDE_FOLDER) uncovered.set(folder, count)
    }
    // A folder that holds another of those is left for it.
    const holding = new Set<string>()
    for (const folder of uncovered.keys()) holding.add(posix.dirname(folder))
    let best: string | undefined
    for (const [folder, count] of uncovered) {
      if (holding.has(folder)) continue
      const most = best === undefined ? -1 : (uncovered.get(best) ?? 0)
      if (count > most || (count === most && best !== undefined && folder < best)) best = folder
    }
    if (best === undefined) break
    chosen.push(best)
    for (const socket of under.get(best) ?? []) {
      if (!covered.has(socket)) left -= 1
      covered.add(socket)
    }
  }
  return chosen.sort()
}

/** The name the script runs under, its $0: in its messages and in the list of processes. */
const SCRIPT_NAME = 'fieldbook-sandbox'

/**
 * What every command's environment says of how package managers put packages into a project: cloned where the file
 * system can, copied otherwise, never hard-linked to their stores. pnpm 10 reads `npm_config_*` (measured with 10.28 and
 * 10.30: the default links on ext4; with it, the files have one name) and ignores `pnpm_config_*`; pnpm 12 reads
 * `pnpm_config_*` and ignores `npm_config_*` (measured with 12.29): both are set, and the upper-case forms, which pnpm
 * also reads, taken away. uv links from its cache by default on Linux: UV_LINK_MODE=copy.
 */
export const PACKAGE_COPY_VARIABLES: readonly (readonly [string, string])[] = [
  ['npm_config_package_import_method', 'clone-or-copy'],
  ['pnpm_config_package_import_method', 'clone-or-copy'],
  ['UV_LINK_MODE', 'copy'],
]

/** The upper-case forms of pnpm's two, which pnpm also reads, taken away from commands. */
export const PACKAGE_COPY_UNSET: readonly string[] = ['NPM_CONFIG_PACKAGE_IMPORT_METHOD', 'PNPM_CONFIG_PACKAGE_IMPORT_METHOD']

/** Why a command can only read a folder the supervisor has no plan for (linked-protection.ts). */
export const NOT_LOOKED_WHY = "Fieldbook has not yet looked through it for files that are also somewhere else (hard links, such as pnpm's node_modules), which it keeps commands from changing: it does before the next tool call"

/**
 * dsh's `runnerCommand` for the script: the system's sh, given the script's text and its name. dsh adds bwrap's
 * arguments, "--" and the command, which reach the script as its own arguments.
 * @throws as `sandboxRunnerScript` does.
 */
export function sandboxRunnerCommand(options: SandboxRunnerOptions): string[] {
  return ['/bin/sh', '-c', sandboxRunnerScript(options), SCRIPT_NAME]
}

/**
 * The text of the sandbox script, a POSIX `sh` script, for `/bin/sh -c`.
 * @throws when a path is not absolute or has a line break or a NUL in it, a readable folder is in none of the hidden
 * ones, or `network` is neither `ask` nor `allow`.
 */
export function sandboxRunnerScript(options: SandboxRunnerOptions): string {
  const { bwrapPath, hiddenFolders, readableFolders, home, extraSockets = [], socketsFile, network } = options
  const word = (name: keyof SandboxRunnerOptions, path: string): string => {
    if (typeof path !== 'string' || !posix.isAbsolute(path) || /[\n\r\0]/.test(path)) {
      throw new Error(`sandboxRunnerScript: ${name} must be an absolute path on one line.`)
    }
    return shellQuote(path)
  }
  if (!(['ask', 'allow', 'per-site', 'every-site'] as const).includes(network)) throw new Error('sandboxRunnerScript: network must be "per-site", "every-site", "ask" or "allow".')
  const proxied = network === 'per-site' || network === 'every-site'
  if (proxied && options.proxy === undefined) throw new Error('sandboxRunnerScript: per-site and every-site need the proxy folder and the Node to run the forwarder with.')
  const proxyFolder = proxied && options.proxy !== undefined ? word('proxy', folderPath(options.proxy.socketsDir)) : undefined
  const forwarderNode = proxied && options.proxy !== undefined ? word('proxy', options.proxy.nodePath) : undefined
  const bwrap = word('bwrapPath', bwrapPath)
  const ownFolders = hiddenFolders.map((folder) => word('hiddenFolders', folderPath(folder)))
  const readable = readableFolders.map((folder) => {
    const quoted = word('readableFolders', folderPath(folder))
    if (!hiddenFolders.some((hiddenFolder) => isInside(folderPath(folder), folderPath(hiddenFolder)))) {
      throw new Error('sandboxRunnerScript: each of readableFolders must be in one of hiddenFolders.')
    }
    return quoted
  })
  if (home !== undefined) word('home', home)
  // The folders no folder commands may write in may be, or hold: the home folder and Fieldbook's own.
  const guarded = [...(home === undefined ? [] : [shellQuote(folderPath(home))]), ...ownFolders]
  const listFile = socketsFile === undefined ? undefined : word('socketsFile', socketsFile)
  const linkedFile = options.linkedFile === undefined ? undefined : word('linkedFile', options.linkedFile)
  const found = extraSockets.map((socket) => word('extraSockets', socket))
  const inHome = home === undefined ? [] : SERVICE_SOCKETS_IN_HOME.map((socket) => posix.join(home, socket))
  // Where the links of the home lead now, as the script is made (when the agent starts): a command can remove a link
  // it may write in, and the script would then find no socket at the path through it, while the socket is still
  // where the link led. So each is hidden there too, as it was then.
  const linked = homeSocketLinks(home)
  const recorded = [...[...inHome, ...extraSockets].map(realPath), ...linked.sockets].filter(oneLine)
  const builtIn = [...SERVICE_SOCKETS, ...inHome].map(shellQuote)
  const sockets = [...new Set([...builtIn, ...found, ...recorded.map(shellQuote)])]
  // The home's ssh and gpg folders, as patterns the shell expands when the command starts (a pattern that matches
  // nothing stays as it is, and is no socket).
  const [sshFolder, gpgFolder] = home === undefined ? [] : SOCKET_FOLDERS_IN_HOME.map((folder) => `${shellQuote(home)}/${folder}`)
  // Every name in a folder, dot names too, as patterns the shell expands when the command starts (a pattern that
  // matches nothing stays as it is, and is neither a socket nor a folder).
  const all = (folder: string): string => `${folder}/* ${folder}/.[!.]* ${folder}/..?*`
  // The system's folders the script mounts empty, and so the destinations of dsh's mounts to make again after.
  const emptied = ['/tmp', '/run']
  const again = (folders: readonly string[]): string[] => folders.flatMap((folder) => ['--ro-bind-try', folder, folder])
  // Each of Fieldbook's folders with what it is to the script: hidden (an empty folder in its place), readable (mounted
  // read-only in a hidden one), or only kept where it is (the proxy's folder, where it is in no hidden one).
  const proxySockets = proxied ? options.proxy?.socketsDir : undefined
  const proxyKept = proxySockets !== undefined && !hiddenFolders.some((folder) => isInside(folderPath(proxySockets), folderPath(folder)))
  const kept = [...ownFolders, 'read', ...readable, ...(proxyKept && proxyFolder !== undefined ? ['keep', proxyFolder] : [])]
  // The folders of the sockets the script hides, as they are written in it: kept in place too, where they are.
  const socketFolders = [...new Set([...[...SERVICE_SOCKETS, ...inHome, ...extraSockets, ...recorded].map((socket) => posix.dirname(socket)), ...linked.ssh, ...linked.folders])]
  const near = [...socketFolders.map(shellQuote), ...(sshFolder === undefined || gpgFolder === undefined ? [] : [sshFolder, gpgFolder])]
  // What keeps a folder t in place, by its kind: the folders on the way to it, and with keep and near the folder too.
  const pin = [
    '  e=$t',
    '  while [ -n "$e" ] && [ ! -e "$e" ] && [ ! -L "$e" ]; do e=${e%/*}; done',
    '  e=${e:-/}',
    '  if [ $kind = near ]; then',
    "    # A socket's folder, wherever links lead to it: it is not Fieldbook's, and may be a link of the person's.",
    '    if [ ! -d "$e" ] || ! e=$(cd -P -- "$e" 2>/dev/null && pwd -P); then continue; fi',
    '    t=$e',
    '  elif [ -L "$e" ] || { [ -d "$e" ] && [ "$(cd -P -- "$e" 2>/dev/null && pwd -P)" != "$e" ]; }; then',
    `    printf 'fieldbook-sandbox: %s is reached through a link that was not there when the agent started, so the command was not run. A command the agent ran may have made it, to show Fieldbook'"'"'s own files to commands, or you may have: if it was you, start the agent again; if not, remove the link\\n' "$e" >&2`,
    '    exit 1',
    '  fi',
    "  # A readable folder is in a hidden one, which is kept where it is with the folders on the way to it.",
    '  if [ ! -d "$e" ] || [ $kind = read ]; then continue; fi',
    '  # Each folder u, from the deepest that is there up, is in a folder commands may write in when a folder v above it is one.',
    "  u=${e%/}",
    '  while [ -n "$u" ]; do',
    '    v=$u',
    '    while [ -n "$v" ]; do',
    '      v=${v%/*}',
    '      for p in $writable; do',
    '        eval "from=\\${$((m + p + 1))}; to=\\${$((m + p + 2))}"',
    '        if [ "${v:-/}" -ef "$from" ]; then',
    '          dest=${to%/}${u#"$v"}',
    '          # Once each: the folders of several sockets have some on the way in common.',
    '          case $pins in *"$nl$dest$nl"*) ;; *) if [ "$u" != "$t" ] || [ $kind != hide ]; then pins=$pins$dest$nl; set -- "$@" --bind "$u" "$dest"; fi ;; esac',
    '        fi',
    '      done',
    '    done',
    '    u=${u%/*}',
    '  done',
  ]
  const pinned = [
    "# A command may rename or remove what is in a folder it may write in. Were one of Fieldbook's folders, or a folder",
    '# on the way to one, in such a folder (a session in the home folder: ~/.config, ~/.local/share), a command could',
    '# move it aside, and the next command would find nothing to hide where it was, and read it, or change Fieldbook\'s',
    '# Node, where it went. The same with the folder of a socket hidden below (~/.docker, ~/.ssh): the next command would',
    '# reach the socket where it went. So each folder on the way to one of them that is in a folder commands may write in',
    '# is mounted on itself, before anything else is mounted in it: a mount point cannot be renamed or removed. The',
    '# folders commands may write in are compared by what they are (-ef), so that one reached by another path counts',
    '# too. dsh mounts nothing read-only in them, so mounting a folder of one again, writable, gives no more than they did.',
    "# Each of Fieldbook's folders, or the part of the way to it that is there, must be a folder reached without a link:",
    '# sandboxFolders follows links when the agent starts, so a link there now was made since, most likely by a command,',
    '# to have the script hide something else, and the command does not run. One that is not there has nothing in it.',
    "# The sockets' folders are the person's, and may be links: each is kept in place where it leads.",
    'kind=hide',
    `for t in ${[...kept, 'near', ...near].join(' ')}; do`,
    '  case $t in read | keep | near) kind=$t; continue ;; esac',
    ...pin,
    'done',
  ]
  // The hard-linked files of each folder commands may write in (linked-protection.ts): read from the supervisor's plan
  // after the checks of dsh's folders; the folders on the way mounted before anything else is mounted in them, the files
  // and folders kept read-only after the folders kept in place below (whose mounts they would otherwise come under).
  const linkedRead =
    linkedFile === undefined
      ? []
      : [
          "# The hard-linked files of each folder commands may write in, as the supervisor's plan for it has them when the",
          '# command starts (linked-protection.ts): a write through one would change the file wherever else it is, such as in',
          "# pnpm's store, which every other project runs code from. Each is mounted read-only on itself below (or a folder",
          '# that holds them, whole), and each folder on the way to one, in the project, on itself (no command can move one',
          '# aside). A folder the plan has nothing for, or says cannot be kept so, is mounted read-only instead, and the',
          '# command says why. A path of the plan that is gone or is a link now was moved since the supervisor looked (by',
          '# something outside the sandbox: a mount point cannot be moved), and the command does not run; the supervisor',
          '# looks again before the next tool call.',
          `lf=${linkedFile}`,
          `if [ -L "$lf" ] || [ ! -f "$lf" ] || [ ! -r "$lf" ]; then lf=''; fi`,
          "lpins=''; litems=''; demote=''; kept=''",
          'for p in $writable; do',
          '  eval "from=\\${$((m + p + 1))}; to=\\${$((m + p + 2))}"',
          "  st=''; why=''; got=''",
          '  if [ -n "$lf" ] && lr=$(cd -P -- "$from" 2>/dev/null && pwd -P); then',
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
          '    set -f',
          '    IFS=$nl',
          '    for l in $got; do',
          '      x=${l#* }',
          `      case $x in "$lr"/*) ;; *) x='' ;; esac`,
          '      if [ -z "$x" ] || [ -L "$x" ] || [ ! -e "$x" ]; then',
          `        printf '${SCRIPT_NAME}: %s, which Fieldbook keeps read-only (a file that is also somewhere else, a folder of such files, or a folder on the way to one), has moved or gone since Fieldbook looked through %s, so the command was not run: Fieldbook looks again before the next tool call, so try it again\\n' "\${l#* }" "$from" >&2`,
          '        exit 1',
          '      fi',
          '      d=${to%/}${x#"$lr"}',
          '      case $l in',
          "        'pin '*) lpins=$lpins--bind$nl$x$nl$d$nl ;;",
          '        *) litems=$litems--ro-bind$nl$x$nl$d$nl ;;',
          '      esac',
          '    done',
          "    IFS=' '",
          '    set +f',
          '    kept="$kept $p"',
          '  else',
          `    if [ -z "$why" ]; then why=${shellQuote(NOT_LOOKED_WHY)}; fi`,
          `    printf '${SCRIPT_NAME}: commands can only read %s for now, not write in it: %s\\n' "$from" "$why" >&2`,
          '    demote="$demote $p"',
          '  fi',
          'done',
          'writable=$kept',
          "# Each folder without a plan, mounted read-only: its option, at m + p, made dsh's read-only one.",
          'if [ -n "$demote" ]; then',
          '  i=0; c=$#',
          '  while [ $i -lt $c ]; do',
          '    i=$((i + 1)); a=$1; shift',
          '    for p in $demote; do',
          '      if [ $i = $((m + p)) ]; then',
          '        case $a in *-try) a=--ro-bind-try ;; *) a=--ro-bind ;; esac',
          '      fi',
          '    done',
          '    set -- "$@" "$a"',
          '  done',
          'fi',
        ]
  const linkedArguments = (name: string, what: string): string[] => (linkedFile === undefined ? [] : [what, 'set -f', 'IFS=$nl', `for x in $${name}; do set -- "$@" "$x"; done`, "IFS=' '", 'set +f'])
  const linkedPins = linkedArguments('lpins', '# The folders on the way to the hard-linked files kept read-only, each mounted on itself, before anything is mounted in them.')
  const linkedItems = linkedArguments('litems', '# The hard-linked files (and folders of them) of the folders commands may write in, each read-only on itself.')
  const ours = [
    ...UNSET_VARIABLES.flatMap((name) => ['--unsetenv', name]),
    '--new-session',
    '--unshare-ipc',
    ...emptied.flatMap((folder) => ['--tmpfs', folder]),
    ...PACKAGE_COPY_UNSET.flatMap((name) => ['--unsetenv', name]),
    ...PACKAGE_COPY_VARIABLES.flatMap(([name, value]) => ['--setenv', name, value]),
    ...again(SYSTEM_PROGRAM_FOLDERS),
    ...(network === 'allow' ? again(NAME_LOOKUP) : ['--unshare-net']),
  ]
  return [
    "# Fieldbook's sandbox script, generated from its config.json and given to dsh in its patch. dsh runs every",
    `# sandboxed command through it, as: /bin/sh -c <this> ${SCRIPT_NAME} <dsh's bwrap arguments> -- <command>.`,
    "# Fieldbook's own arguments go in just before the first \"--\", after dsh's, because a later mount wins over an",
    ...(network !== 'allow'
      ? [
          "# earlier one. Commands get an empty /run and /tmp (but for the system's program folders), /dev/null for the",
          '# sockets of the services listed below, no network, the project files that other programs run code from',
          "# read-only where they exist (and are not links), and Fieldbook's own folders empty but for its copies of",
          '# Node and dsh.',
          ...(proxied
            ? [
                "# Their only way to the network is Fieldbook's proxy: their session's socket of it, mounted at",
                `# ${PROXY_SOCKET}, and a forwarder on 127.0.0.1:${PROXY_PORT} in their own network, which their proxy variables name.`,
              ]
            : []),
        ]
      : [
          "# earlier one. Commands get an empty /run and /tmp (but for the system's program folders and what looking up",
          '# a name takes), /dev/null for the sockets of the services listed below, the project files that other',
          "# programs run code from read-only where they exist (and are not links), and Fieldbook's own folders empty",
          '# but for its copies of Node and dsh.',
          "# They keep the network, and with it the desktop's X11 server, through its abstract socket.",
        ]),
    "IFS=' '",
    '# A line break, to split the list of sockets at.',
    "nl='",
    "'; listed=''; folders=''; pins=$nl",
    "# Every descriptor the script was given but 0, 1, 2 and dsh's 7 is closed before anything else: one that whatever",
    '# started dsh left open without close-on-exec would reach the command, as bwrap passes on all it has. Those from 3',
    '# to 9 the shell closes; those above 9, which a POSIX sh cannot name, bash closes as it starts bwrap (as bash -p,',
    '# which reads no file and no function from the environment). Without bash then, the command does not run.',
    "above=''",
    'for f in "/proc/$$/fd/"*; do',
    '  n=${f##*/}',
    '  case $n in',
    "    0 | 1 | 2 | 7 | '' | *[!0-9]*) ;;",
    '    [3-9]) eval "exec $n>&-" ;;',
    '    # Not the folder the pattern was read from, closed since.',
    '    *) if [ -L "$f" ]; then above="$above $n"; fi ;;',
    '  esac',
    'done',
    "closer=''",
    'if [ -n "$above" ]; then',
    `  for b in ${BASH_PATHS.join(' ')}; do`,
    '    if [ -x "$b" ]; then closer=$b; break; fi',
    '  done',
    '  if [ -z "$closer" ]; then',
    `    printf 'fieldbook-sandbox: descriptors%s are open, and there is no bash in the system folders to close those above 9, so the command was not run\\n' "$above" >&2`,
    '    exit 1',
    '  fi',
    'fi',
    "# Where dsh's arguments end; which of its mounts are into a folder made empty below, to be made again; and which",
    '# let commands write, to keep some files in them read-only. Each by the place of its option among the arguments.',
    "n=$#; d=0; j=0; at=0; writes=0; again=''; writable=''; mounts=''",
    'for a do',
    '  j=$((j + 1))',
    '  if [ $at -gt 0 ]; then',
    '    if [ $j = $((at + 2)) ]; then',
    `      case $a in ${emptied.flatMap((folder) => [folder, `${folder}/*`]).join(' | ')}) again="$again $at" ;; esac`,
    '      if [ $writes = 1 ]; then writable="$writable $at"; fi',
    '      mounts="$mounts $at"',
    '      at=0',
    '    fi',
    '    continue',
    '  fi',
    '  case $a in',
    '    --) d=$j; break ;;',
    `    ${WRITABLE_MOUNT_OPTIONS.join(' | ')}) at=$j; writes=1 ;;`,
    `    ${READ_ONLY_MOUNT_OPTIONS.join(' | ')}) at=$j; writes=0 ;;`,
    '  esac',
    'done',
    '# Without a "--" nothing can be added, and the command would run with the token and the services in reach.',
    'if [ $d = 0 ]; then',
    `  echo 'fieldbook-sandbox: no "--" in the arguments, so the command was not run' >&2`,
    '  exit 1',
    'fi',
    "# dsh's arguments go to the end, so the command's m arguments come first and dsh's argument p is at m + p.",
    'i=1',
    'while [ $i -lt $d ]; do',
    '  a=$1; shift; set -- "$@" "$a"',
    '  i=$((i + 1))',
    'done',
    'shift',
    'm=$((n - d))',
    "# No folder commands may write in may be the home folder or hold it, nor be one of Fieldbook's own folders or hold",
    '# one: the session-folder rule, which Fieldbook checks before a session is made and its guard before each tool call,',
    "# by the session's folder as written. dsh's sandbox looks that path up again for each command, so a link renamed on",
    '# the way to it meanwhile would give commands one of those folders: here each folder is compared, as the command',
    '# starts, by what it is (-ef), with each of those folders and every folder above it.',
    'for p in $writable; do',
    '  eval "from=\\${$((m + p + 1))}"',
    `  for f in ${guarded.join(' ')}; do`,
    '    v=$f',
    '    while :; do',
    '      if [ "${v:-/}" -ef "$from" ]; then',
    `        printf 'fieldbook-sandbox: commands would be able to write in %s, which is or holds %s (the home folder, or a folder of Fieldbook itself), so the command was not run: open a session in the folder of the project itself\\n' "$from" "$f" >&2`,
    '        exit 1',
    '      fi',
    '      if [ -z "$v" ]; then break; fi',
    '      v=${v%/*}',
    '    done',
    '  done',
    'done',
    ...linkedRead,
    '# readlink says what a link or a descriptor leads to. It is taken from the system\'s folders, never from PATH.',
    "readlink=''",
    `for r in ${READLINK_PATHS.join(' ')}; do`,
    '  if [ -x "$r" ]; then readlink=$r; break; fi',
    'done',
    "# Where a path leads, links followed, into r: with readlink -f where there is one, else its folder's by cd -P. The",
    '# sockets are hidden there: bwrap does not follow a link to an absolute path in a place it mounts on.',
    'real() {',
    '  if [ -n "$readlink" ] && r=$("$readlink" -f -- "$1") && [ -n "$r" ]; then return 0; fi',
    '  r=$(cd -P -- "${1%/*}/" 2>/dev/null && pwd -P) || return 1',
    '  r=${r%/}/${1##*/}',
    '}',
    `set -- "$@" ${ours.join(' ')}`,
    ...(network === 'allow'
      ? [
          '# And the file /etc/resolv.conf leads to, where that is in /run.',
          'if [ -n "$readlink" ] && conf=$("$readlink" -f /etc/resolv.conf); then',
          '  case $conf in /run/*) set -- "$@" --ro-bind-try "$conf" "$conf" ;; esac',
          'fi',
        ]
      : []),
    '# eval reads only "$@" and ${<number>}, never a path itself, so no path can become part of a command.',
    'for p in $again; do',
    '  eval "set -- \\"\\$@\\" \\"\\${$((m + p))}\\" \\"\\${$((m + p + 1))}\\" \\"\\${$((m + p + 2))}\\""',
    'done',
    ...(listFile === undefined
      ? []
      : [
          "# The sockets found on this computer, as Fieldbook's list of them is when the command starts, one a line: read",
          '# once, from a descriptor opened after the checks, before the descriptors below are used. Without the list, as',
          '# a plain file this can read, the command does not run: it would have the sockets in it in its reach.',
          '# (A shell leaves at once when exec cannot open a file: the -r before it says so first; either way, nothing runs.)',
          `if [ -L ${listFile} ] || [ ! -f ${listFile} ] || [ ! -r ${listFile} ] || ! { exec 3< ${listFile}; } 2>/dev/null; then`,
          `  echo 'fieldbook-sandbox: the list of sockets to hide from commands is missing or cannot be read, so the command was not run: run fieldbook doctor' >&2`,
          '  exit 126',
          'fi',
          "while IFS= read -r s <&3 || [ -n \"$s\" ]; do",
          `  case $s in /*) listed="$listed$s$nl" ;; '${FOLDER_LINE}'/*) folders="$folders\${s#'${FOLDER_LINE}'}$nl" ;; esac`,
          'done',
          'exec 3<&-',
        ]),
    ...linkedPins,
    ...pinned,
    ...(listFile === undefined
      ? []
      : [
          '# Then each folder the list names to hide whole, where it leads now, as an empty folder; but not where that would',
          "# hide one of dsh's mounts (its destination, where it really is, is that folder or in it, or cannot be told), the",
          "# home folder or one of Fieldbook's (the same), nor where the folder is in one commands may write in (where dsh's",
          '# mount comes from or goes to, really). Each compared by the path links lead to, never by the path as written. Only',
          '# with readlink, which tells where a folder leads. bwrap takes 9000 arguments at most: a long list of sockets, one by',
          '# one, would pass that. The sockets of a folder hidden whole are not mounted over, nor their folders kept in place.',
          "whole=''; hid=''",
          'set -f',
          'IFS=$nl',
          'for g in $folders; do',
          "  IFS=' '",
          '  if [ -z "$readlink" ] || ! real "$g" || [ ! -d "$r" ] || [ "$r" = / ]; then continue; fi',
          '  w=$r; ok=1',
          '  for p in $mounts; do',
          '    eval "v=\\${$((m + p + 2))}"',
          '    if ! real "$v"; then ok=0; break; fi',
          '    case $r in "$w" | "$w"/*) ok=0; break ;; esac',
          '  done',
          `  for v in ${guarded.join(' ')}; do`,
          '    if [ $ok = 0 ]; then break; fi',
          '    if [ ! -e "$v" ] && [ ! -L "$v" ]; then continue; fi',
          '    if ! real "$v"; then ok=0; break; fi',
          '    case $r in "$w" | "$w"/*) ok=0; break ;; esac',
          '  done',
          '  for p in $writable; do',
          '    if [ $ok = 0 ]; then break; fi',
          '    eval "from=\\${$((m + p + 1))}; to=\\${$((m + p + 2))}"',
          '    for v in "$from" "$to"; do',
          '      if ! real "$v" || [ "$r" = / ]; then ok=0; break; fi',
          '      case $w in "$r" | "$r"/*) ok=0; break ;; esac',
          '    done',
          '  done',
          '  if [ $ok = 1 ]; then set -- "$@" --tmpfs "$w"; whole=$whole$w$nl; hid=$hid$g$nl; fi',
          'done',
          "# The folder of each other socket in Fieldbook's list, one a line (so split at line breaks only, and not expanded),",
          '# kept in place as those above are.',
          'kind=near',
          'IFS=$nl',
          'for s in $listed; do',
          '  IFS=$nl',
          '  for h in $hid; do',
          '    case $s in "$h"/*) continue 2 ;; esac',
          '  done',
          "  IFS=' '",
          '  t=${s%/*}',
          ...pin,
          'done',
          ...linkedItems,
          "# Then /dev/null in place of each other socket of the list that is a socket now.",
          'IFS=$nl',
          'for s in $listed; do',
          '  for h in $hid; do',
          '    case $s in "$h"/*) continue 2 ;; esac',
          '  done',
          '  if [ -S "$s" ] && real "$s"; then',
          '    for w in $whole; do',
          '      case $r in "$w"/*) continue 2 ;; esac',
          '    done',
          '    set -- "$@" --ro-bind /dev/null "$r"',
          '  fi',
          'done',
          "IFS=' '",
          'set +f',
        ]),
    ...(listFile === undefined ? linkedItems : []),
    "# The protected files and folders of each folder commands may write in. Each is opened on a descriptor, and mounted",
    "# from it only if the descriptor is open on that very path, not on what a link there leads to.",
    "# The descriptors still free, each followed by a space; and the ones used, as the redirections that close them.",
    `free='${DESCRIPTORS.join(' ')} '; close=''`,
    'for p in $writable; do',
    '  eval "from=\\${$((m + p + 1))}; to=\\${$((m + p + 2))}"',
    '  # The folder as the kernel names it, without links, which is how readlink names what a descriptor is open on.',
    '  real=$(cd -P -- "$from" 2>/dev/null && pwd -P) || continue',
    "  # With VS Code's workspace files at the top of the folder, as they are now (a pattern that matches none stays as it is).",
    `  for w in ${PROTECTED_IN_PROJECTS.map((name) => `"$real/${name}"`).join(' ')} "$real"/*.code-workspace "$real"/.*.code-workspace; do`,
    '    # Missing, or a named pipe, which would keep the opening waiting.',
    '    if [ ! -e "$w" ] || [ -p "$w" ]; then continue; fi',
    '    if [ -z "$free" ]; then',
    `      echo 'fieldbook-sandbox: the project has more than ${DESCRIPTORS.length} files and folders to keep read-only (.git, .vscode, .code-workspace files and the like), so the command was not run' >&2`,
    '      exit 1',
    '    fi',
    '    fd=${free%% *}',
    '    if [ -z "$readlink" ]; then',
    `      echo 'fieldbook-sandbox: no readlink in the system folders it looks in, so the command was not run' >&2`,
    '      exit 1',
    '    fi',
    '    { eval "command exec $fd<\\"\\$w\\""; } 2>/dev/null || continue',
    '    if ! opened=$("$readlink" "/proc/$$/fd/$fd"); then',
    `      echo 'fieldbook-sandbox: readlink failed, so the command was not run' >&2`,
    '      exit 1',
    '    fi',
    '    if [ "$opened" = "$w" ]; then',
    '      set -- "$@" --ro-bind "/proc/self/fd/$fd" "$to/${w##*/}"',
    '      close="$close $fd<&-"',
    '      free=${free#* }',
    '    else',
    '      eval "exec $fd<&-"',
    '    fi',
    '  done',
    'done',
    '# /dev/null in place of the sockets of services that run what they are asked to, outside /run and /tmp.',
    `for s in ${sockets.join(' ')}; do`,
    '  if [ -S "$s" ] && real "$s"; then set -- "$@" --ro-bind /dev/null "$r"; fi',
    'done',
    ...(sshFolder === undefined || gpgFolder === undefined
      ? []
      : [
          "# The home's ssh and gpg sockets: each socket in ~/.ssh as it is now, and each folder in ~/.ssh, and ~/.gnupg,",
          '# that holds one, whole, so that one made there while the command runs is hidden too; each where it leads, links',
          "# followed (and those of ~/.ssh's links, and of ~/.ssh and ~/.gnupg, as they were when the agent started).",
          `for d in ${[sshFolder, ...linked.ssh.map(shellQuote)].map(all).join(' ')}; do`,
          '  if [ -d "$d" ]; then',
          `    for s in "$d"/* "$d"/.[!.]* "$d"/..?*; do`,
          '      if [ -S "$s" ] && real "$d"; then set -- "$@" --tmpfs "$r"; break; fi',
          '    done',
          '  elif [ -S "$d" ] && real "$d"; then set -- "$@" --ro-bind /dev/null "$r"; fi',
          'done',
          `for d in ${[gpgFolder, ...linked.folders.map(shellQuote)].join(' ')}; do`,
          `  for s in "$d"/* "$d"/.[!.]* "$d"/..?*; do`,
          '    if [ -S "$s" ] && real "$d"; then set -- "$@" --tmpfs "$r"; break; fi',
          '  done',
          'done',
        ]),
    "# Fieldbook's own folders, each an empty folder (one that is not there has nothing to hide), and in them the",
    '# copies of Node and dsh that dsh runs its workflow worker with, read-only.',
    '# Each also where a folder commands may write in, reached by another path, shows it.',
    `for f in ${ownFolders.join(' ')}; do`,
    '  if [ ! -d "$f" ]; then continue; fi',
    '  set -- "$@" --tmpfs "$f"',
    '  v=$f',
    '  while [ -n "$v" ]; do',
    '    v=${v%/*}',
    '    for p in $writable; do',
    '      eval "from=\\${$((m + p + 1))}; to=\\${$((m + p + 2))}"',
    '      if [ "${v:-/}" -ef "$from" ] && [ "${to%/}${f#"$v"}" != "$f" ]; then set -- "$@" --tmpfs "${to%/}${f#"$v"}"; fi',
    '    done',
    '  done',
    'done',
    `set -- "$@"${readable.map((folder) => ` --ro-bind-try ${folder} ${folder}`).join('')}${proxied ? '' : ' --'}`,
    ...(proxyFolder === undefined || forwarderNode === undefined
      ? []
      : [
          "# The session's socket of Fieldbook's proxy, by the session ID dsh gave this command (a name of letters, digits,",
          "# - and _ only), where it is a socket and not a link; and the variables that make it the command's proxy.",
          "proxy=''",
          'case ${DSH_SESSION_ID-} in',
          "  '' | *[!A-Za-z0-9_-]*) ;;",
          '  *)',
          `    s=${proxyFolder}/$DSH_SESSION_ID`,
          '    if [ ${#DSH_SESSION_ID} -le 64 ] && [ -S "$s" ] && [ ! -L "$s" ]; then',
          '      proxy=$s',
          `      set -- "$@" --ro-bind "$s" ${PROXY_SOCKET}${PROXY_VARIABLES.map(([name, value]) => ` --setenv ${name} ${shellQuote(value)}`).join('')}`,
          '    else',
          `      echo "fieldbook-sandbox: Fieldbook's network proxy is not open for this session yet, so this command has no network" >&2`,
          '    fi',
          '    ;;',
          'esac',
          'set -- "$@" --',
        ]),
    ...(proxyFolder === undefined || forwarderNode === undefined
      ? ['# The command must not have those descriptors: through them it could change the files as they are outside.', 'if [ -n "$close" ]; then set -- "$@" /bin/sh -c "exec$close; exec \\"\\$@\\"" fieldbook-sandbox; fi']
      : [
          '# The command must not have those descriptors: through them it could change the files as they are outside.',
          "# With the proxy, the forwarder starts first, with Fieldbook's Node and none of the command's descriptors but",
          '# 0 to 2 (its own output only until it says "ready"); without it, the command runs with no network, and says so.',
          'if [ -n "$proxy" ]; then',
          `  set -- "$@" /bin/sh -c "exec$close"'; r=$(NODE_OPTIONS= NODE_USE_ENV_PROXY= "$1" -e "$2" ${PROXY_SOCKET} </dev/null 2>/dev/null 7>&- &); shift 2; if [ "$r" != ready ]; then echo "fieldbook-sandbox: Fieldbook'"'"'s network proxy could not start in the sandbox, so this command has no network" >&2; fi; exec "$@"' fieldbook-sandbox ${forwarderNode} ${shellQuote(FORWARDER)}`,
          'elif [ -n "$close" ]; then set -- "$@" /bin/sh -c "exec$close; exec \\"\\$@\\"" fieldbook-sandbox; fi',
        ]),
    "# The command's arguments go to the end too, after the \"--\".",
    'i=0',
    'while [ $i -lt $m ]; do',
    '  a=$1; shift; set -- "$@" "$a"',
    '  i=$((i + 1))',
    'done',
    'if [ -n "$closer" ]; then',
    `  exec "$closer" -p -c 'for n in $1; do eval "exec $n>&-"; done; shift; exec "$@"' ${SCRIPT_NAME} "$above" ${bwrap} "$@"`,
    'fi',
    `exec ${bwrap} "$@"`,
    '',
  ].join('\n')
}
