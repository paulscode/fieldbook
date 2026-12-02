// The script dsh runs every sandboxed command through, in place of bwrap: `bin/fieldbook-sandbox` in Fieldbook's
// home, named by the patch's `sandbox` row (rows.ts).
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
// - always: the desktop's and agents' variables unset, a new session (no terminal to type into), no shared IPC, and
//   an empty /tmp (dsh adds one only when commands may write);
// - with `ask`: an empty /run as well (the user's and the system's services, and the DNS resolver, which would
//   otherwise be a way out), and no network;
// - with `allow`: an empty /run/user, and an empty file over each of the system's service sockets that exist. The
//   desktop's X11 server stays in reach through its abstract socket, which only a network namespace hides;
// - then each of dsh's own mounts that one of those empty folders would hide, again, so that dsh's view of the
//   project stays as dsh made it;
// - then, in each folder dsh lets commands write in, the files that make a program outside the sandbox run code,
//   read-only where they exist: a command that writes `.git/config` (core.fsmonitor) or a git hook gets VS Code's
//   git extension to run a program of its choosing within seconds. Missing ones are not created;
// - last, an empty file over the credentials file and an empty folder over the run folder.
//
// Then it runs bwrap. dsh's arguments at the pin are options and absolute paths, so its first "--" ends them.
import { posix } from 'node:path'
import type { CommandsNetwork } from './config.ts'
import { shellQuote } from './shell.ts'

/**
 * What the script needs to know. Every path is absolute and is written into the script as it is. The three files
 * and folders must exist whenever dsh runs a command: bwrap cannot mount over a path that is not there (it would
 * have to create it in a read-only tree), so it refuses every command until they do.
 */
export interface SandboxRunnerOptions {
  /** The bwrap program. */
  readonly bwrapPath: string
  /** dsh's credentials file. Commands see `emptyFile` in its place. */
  readonly credentialsFile: string
  /** The folder dsh is started in. Commands see an empty folder in its place. */
  readonly runDir: string
  /**
   * An empty regular file, which the caller creates and keeps empty. (Mounting `/dev/null` instead makes a read
   * fail with "Permission denied", where an empty file reads as empty.)
   */
  readonly emptyFile: string
  /** `ask`: commands have no network, and leaving the sandbox for it takes an approval. `allow`: they have it. */
  readonly network: CommandsNetwork
}

/** Variables that lead a command to a service outside the sandbox: the session bus, the desktop, the key agents. */
const UNSET_VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO']

/**
 * Sockets of system services that run what they are asked to, outside the sandbox. With `ask` all of /run is
 * hidden; with `allow` these are, each where it exists (a mount needs something to mount over).
 */
const SERVICE_SOCKETS = ['/run/docker.sock', '/run/containerd/containerd.sock', '/run/podman/podman.sock', '/run/snapd.socket', '/run/snapd-snap.socket', '/run/dbus/system_bus_socket']

/** bwrap's options that mount a source on a destination writable: the two words after each are the two paths. */
const WRITABLE_MOUNT_OPTIONS = ['--bind', '--bind-try', '--dev-bind', '--dev-bind-try']

/** bwrap's options that mount a source on a destination read-only. */
const READ_ONLY_MOUNT_OPTIONS = ['--ro-bind', '--ro-bind-try']

/**
 * Files and folders of a project that a program outside the sandbox runs code from: git's settings, hooks and
 * submodules' settings (VS Code runs git in every open folder), VS Code's own folder settings and tasks, direnv's
 * `.envrc`, and dev containers. Commands may not change them.
 */
const PROTECTED_IN_PROJECTS = ['.git/config', '.git/hooks', '.git/modules', '.vscode', '.envrc', '.devcontainer']

/**
 * The text of the sandbox script, a POSIX `sh` script.
 * @throws when a path is not absolute or has a line break or a NUL in it, or `network` is neither `ask` nor `allow`.
 */
export function sandboxRunnerScript(options: SandboxRunnerOptions): string {
  const { bwrapPath, credentialsFile, runDir, emptyFile, network } = options
  const word = (name: keyof SandboxRunnerOptions, path: string): string => {
    if (typeof path !== 'string' || !posix.isAbsolute(path) || /[\n\r\0]/.test(path)) {
      throw new Error(`sandboxRunnerScript: ${name} must be an absolute path on one line.`)
    }
    return shellQuote(path)
  }
  if (network !== 'ask' && network !== 'allow') throw new Error('sandboxRunnerScript: network must be "ask" or "allow".')
  const empty = word('emptyFile', emptyFile)
  const credentials = word('credentialsFile', credentialsFile)
  const run = word('runDir', runDir)
  const bwrap = word('bwrapPath', bwrapPath)
  // The folders Fieldbook mounts empty, and so the destinations of dsh's mounts that have to be made again after.
  const hidden = network === 'ask' ? ['/tmp', '/run'] : ['/tmp', '/run/user']
  const ours = [
    ...UNSET_VARIABLES.flatMap((name) => ['--unsetenv', name]),
    '--new-session',
    '--unshare-ipc',
    ...hidden.flatMap((folder) => ['--tmpfs', folder]),
    ...(network === 'ask' ? ['--unshare-net'] : []),
  ]
  return [
    '#!/bin/sh',
    "# Generated by Fieldbook; it writes this file again when a setting changes. dsh runs every sandboxed command",
    "# through it, as: fieldbook-sandbox <dsh's bwrap arguments> -- <command>. Fieldbook's own arguments go in just",
    "# before the first \"--\", after dsh's, because a later mount wins over an earlier one: commands get no way to",
    ...(network === 'ask'
      ? ['# the services of the desktop and the system, no network, no write to the project files that other programs run']
      : [
          "# the user's and the system's services (the desktop's X11 server, reached by its abstract socket, stays in",
          '# reach: only taking the network hides that), no write to the project files that other programs run',
        ]),
    "# code from, an empty file in place of dsh's credentials file and an empty folder in place of the run folder.",
    "IFS=' '",
    "# Where dsh's arguments end; which of its mounts are into a folder made empty below, to be made again; and which",
    '# let commands write, to keep some files in them read-only. Each by the place of its option among the arguments.',
    "n=$#; d=0; j=0; at=0; writes=0; again=''; writable=''",
    'for a do',
    '  j=$((j + 1))',
    '  if [ $at -gt 0 ]; then',
    '    if [ $j = $((at + 2)) ]; then',
    `      case $a in ${hidden.flatMap((folder) => [folder, `${folder}/*`]).join(' | ')}) again="$again $at" ;; esac`,
    '      if [ $writes = 1 ]; then writable="$writable $at"; fi',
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
    `set -- "$@" ${ours.join(' ')}`,
    ...(network === 'allow'
      ? [
          `for s in ${SERVICE_SOCKETS.join(' ')}; do`,
          `  if [ -S "$s" ]; then set -- "$@" --ro-bind ${empty} "$s"; fi`,
          'done',
        ]
      : []),
    '# eval reads only "$@" and ${<number>}, never a path itself, so no path can become part of a command.',
    'for p in $again; do',
    '  eval "set -- \\"\\$@\\" \\"\\${$((m + p))}\\" \\"\\${$((m + p + 1))}\\" \\"\\${$((m + p + 2))}\\""',
    'done',
    'for p in $writable; do',
    '  eval "from=\\${$((m + p + 1))}; to=\\${$((m + p + 2))}"',
    `  for f in ${PROTECTED_IN_PROJECTS.join(' ')}; do`,
    '    set -- "$@" --ro-bind-try "$from/$f" "$to/$f"',
    '  done',
    'done',
    `set -- "$@" --ro-bind ${empty} ${credentials} --tmpfs ${run} --`,
    "# The command's arguments go to the end too, after the \"--\".",
    'i=0',
    'while [ $i -lt $m ]; do',
    '  a=$1; shift; set -- "$@" "$a"',
    '  i=$((i + 1))',
    'done',
    `exec ${bwrap} "$@"`,
    '',
  ].join('\n')
}
