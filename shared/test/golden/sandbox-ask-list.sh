# Fieldbook's sandbox script, generated from its config.json and given to dsh in its patch. dsh runs every
# sandboxed command through it, as: /bin/sh -c <this> fieldbook-sandbox <dsh's bwrap arguments> -- <command>.
# Fieldbook's own arguments go in just before the first "--", after dsh's, because a later mount wins over an
# earlier one. Commands get an empty /run and /tmp (but for the system's program folders), /dev/null for the
# sockets of the services listed below, no network, the project files that other programs run code from
# read-only where they exist (and are not links), and Fieldbook's own folders empty but for its copies of
# Node and dsh.
IFS=' '
# A line break, to split the list of sockets at.
nl='
'; listed=''; folders=''; pins=$nl
# Every descriptor the script was given but 0, 1, 2 and dsh's 7 is closed before anything else: one that whatever
# started dsh left open without close-on-exec would reach the command, as bwrap passes on all it has. Those from 3
# to 9 the shell closes; those above 9, which a POSIX sh cannot name, bash closes as it starts bwrap (as bash -p,
# which reads no file and no function from the environment). Without bash then, the command does not run.
above=''
for f in "/proc/$$/fd/"*; do
  n=${f##*/}
  case $n in
    0 | 1 | 2 | 7 | '' | *[!0-9]*) ;;
    [3-9]) eval "exec $n>&-" ;;
    # Not the folder the pattern was read from, closed since.
    *) if [ -L "$f" ]; then above="$above $n"; fi ;;
  esac
done
closer=''
if [ -n "$above" ]; then
  for b in /usr/bin/bash /bin/bash /run/current-system/sw/bin/bash /run/current-system/profile/bin/bash; do
    if [ -x "$b" ]; then closer=$b; break; fi
  done
  if [ -z "$closer" ]; then
    printf 'fieldbook-sandbox: descriptors%s are open, and there is no bash in the system folders to close those above 9, so the command was not run\n' "$above" >&2
    exit 1
  fi
fi
# Where dsh's arguments end; which of its mounts are into a folder made empty below, to be made again; and which
# let commands write, to keep some files in them read-only. Each by the place of its option among the arguments.
n=$#; d=0; j=0; at=0; writes=0; again=''; writable=''; mounts=''
for a do
  j=$((j + 1))
  if [ $at -gt 0 ]; then
    if [ $j = $((at + 2)) ]; then
      case $a in /tmp | /tmp/* | /run | /run/*) again="$again $at" ;; esac
      if [ $writes = 1 ]; then writable="$writable $at"; fi
      mounts="$mounts $at"
      at=0
    fi
    continue
  fi
  case $a in
    --) d=$j; break ;;
    --bind | --bind-try | --dev-bind | --dev-bind-try) at=$j; writes=1 ;;
    --ro-bind | --ro-bind-try) at=$j; writes=0 ;;
  esac
done
# Without a "--" nothing can be added, and the command would run with the token and the services in reach.
if [ $d = 0 ]; then
  echo 'fieldbook-sandbox: no "--" in the arguments, so the command was not run' >&2
  exit 1
fi
# dsh's arguments go to the end, so the command's m arguments come first and dsh's argument p is at m + p.
i=1
while [ $i -lt $d ]; do
  a=$1; shift; set -- "$@" "$a"
  i=$((i + 1))
done
shift
m=$((n - d))
# No folder commands may write in may be the home folder or hold it, nor be one of Fieldbook's own folders or hold
# one: the session-folder rule, which Fieldbook checks before a session is made and its guard before each tool call,
# by the session's folder as written. dsh's sandbox looks that path up again for each command, so a link renamed on
# the way to it meanwhile would give commands one of those folders: here each folder is compared, as the command
# starts, by what it is (-ef), with each of those folders and every folder above it.
for p in $writable; do
  eval "from=\${$((m + p + 1))}"
  for f in '/home/YOU/.local/share/fieldbook' '/home/YOU/.config/fieldbook' '/home/YOU/.local/state/fieldbook' '/home/YOU/.cache/fieldbook'; do
    v=$f
    while :; do
      if [ "${v:-/}" -ef "$from" ]; then
        printf 'fieldbook-sandbox: commands would be able to write in %s, which is or holds %s (the home folder, or a folder of Fieldbook itself), so the command was not run: open a session in the folder of the project itself\n' "$from" "$f" >&2
        exit 1
      fi
      if [ -z "$v" ]; then break; fi
      v=${v%/*}
    done
  done
done
# readlink says what a link or a descriptor leads to. It is taken from the system's folders, never from PATH.
readlink=''
for r in /usr/bin/readlink /bin/readlink /run/current-system/sw/bin/readlink /run/current-system/profile/bin/readlink; do
  if [ -x "$r" ]; then readlink=$r; break; fi
done
# Where a path leads, links followed, into r: with readlink -f where there is one, else its folder's by cd -P. The
# sockets are hidden there: bwrap does not follow a link to an absolute path in a place it mounts on.
real() {
  if [ -n "$readlink" ] && r=$("$readlink" -f -- "$1") && [ -n "$r" ]; then return 0; fi
  r=$(cd -P -- "${1%/*}/" 2>/dev/null && pwd -P) || return 1
  r=${r%/}/${1##*/}
}
set -- "$@" --unsetenv DBUS_SESSION_BUS_ADDRESS --unsetenv SSH_AUTH_SOCK --unsetenv DISPLAY --unsetenv WAYLAND_DISPLAY --unsetenv XAUTHORITY --unsetenv GPG_AGENT_INFO --unsetenv NODE_EXTRA_CA_CERTS --new-session --unshare-ipc --tmpfs /tmp --tmpfs /run --unsetenv NPM_CONFIG_PACKAGE_IMPORT_METHOD --unsetenv PNPM_CONFIG_PACKAGE_IMPORT_METHOD --setenv npm_config_package_import_method clone-or-copy --setenv pnpm_config_package_import_method clone-or-copy --setenv UV_LINK_MODE copy --ro-bind-try /run/current-system /run/current-system --ro-bind-try /run/wrappers /run/wrappers --ro-bind-try /run/setuid-programs /run/setuid-programs --ro-bind-try /run/opengl-driver /run/opengl-driver --unshare-net
# eval reads only "$@" and ${<number>}, never a path itself, so no path can become part of a command.
for p in $again; do
  eval "set -- \"\$@\" \"\${$((m + p))}\" \"\${$((m + p + 1))}\" \"\${$((m + p + 2))}\""
done
# The sockets found on this computer, as Fieldbook's list of them is when the command starts, one a line: read
# once, from a descriptor opened after the checks, before the descriptors below are used. Without the list, as
# a plain file this can read, the command does not run: it would have the sockets in it in its reach.
# (A shell leaves at once when exec cannot open a file: the -r before it says so first; either way, nothing runs.)
if [ -L '/home/YOU/.local/share/fieldbook/hidden-sockets' ] || [ ! -f '/home/YOU/.local/share/fieldbook/hidden-sockets' ] || [ ! -r '/home/YOU/.local/share/fieldbook/hidden-sockets' ] || ! { exec 3< '/home/YOU/.local/share/fieldbook/hidden-sockets'; } 2>/dev/null; then
  echo 'fieldbook-sandbox: the list of sockets to hide from commands is missing or cannot be read, so the command was not run: run fieldbook doctor' >&2
  exit 126
fi
while IFS= read -r s <&3 || [ -n "$s" ]; do
  case $s in /*) listed="$listed$s$nl" ;; 'folder '/*) folders="$folders${s#'folder '}$nl" ;; esac
done
exec 3<&-
# A command may rename or remove what is in a folder it may write in. Were one of Fieldbook's folders, or a folder
# on the way to one, in such a folder (a session in the home folder: ~/.config, ~/.local/share), a command could
# move it aside, and the next command would find nothing to hide where it was, and read it, or change Fieldbook's
# Node, where it went. The same with the folder of a socket hidden below (~/.docker, ~/.ssh): the next command would
# reach the socket where it went. So each folder on the way to one of them that is in a folder commands may write in
# is mounted on itself, before anything else is mounted in it: a mount point cannot be renamed or removed. The
# folders commands may write in are compared by what they are (-ef), so that one reached by another path counts
# too. dsh mounts nothing read-only in them, so mounting a folder of one again, writable, gives no more than they did.
# Each of Fieldbook's folders, or the part of the way to it that is there, must be a folder reached without a link:
# sandboxFolders follows links when the agent starts, so a link there now was made since, most likely by a command,
# to have the script hide something else, and the command does not run. One that is not there has nothing in it.
# The sockets' folders are the person's, and may be links: each is kept in place where it leads.
kind=hide
for t in '/home/YOU/.local/share/fieldbook' '/home/YOU/.config/fieldbook' '/home/YOU/.local/state/fieldbook' '/home/YOU/.cache/fieldbook' read '/home/YOU/.local/share/fieldbook/node' '/home/YOU/.local/share/fieldbook/dsh' near '/var/snap/lxd/common/lxd' '/var/lib/incus' '/var/guix/daemon-socket' '/nix/var/nix/daemon-socket'; do
  case $t in read | keep | near) kind=$t; continue ;; esac
  e=$t
  while [ -n "$e" ] && [ ! -e "$e" ] && [ ! -L "$e" ]; do e=${e%/*}; done
  e=${e:-/}
  if [ $kind = near ]; then
    # A socket's folder, wherever links lead to it: it is not Fieldbook's, and may be a link of the person's.
    if [ ! -d "$e" ] || ! e=$(cd -P -- "$e" 2>/dev/null && pwd -P); then continue; fi
    t=$e
  elif [ -L "$e" ] || { [ -d "$e" ] && [ "$(cd -P -- "$e" 2>/dev/null && pwd -P)" != "$e" ]; }; then
    printf 'fieldbook-sandbox: %s is reached through a link that was not there when the agent started, so the command was not run. A command the agent ran may have made it, to show Fieldbook'"'"'s own files to commands, or you may have: if it was you, start the agent again; if not, remove the link\n' "$e" >&2
    exit 1
  fi
  # A readable folder is in a hidden one, which is kept where it is with the folders on the way to it.
  if [ ! -d "$e" ] || [ $kind = read ]; then continue; fi
  # Each folder u, from the deepest that is there up, is in a folder commands may write in when a folder v above it is one.
  u=${e%/}
  while [ -n "$u" ]; do
    v=$u
    while [ -n "$v" ]; do
      v=${v%/*}
      for p in $writable; do
        eval "from=\${$((m + p + 1))}; to=\${$((m + p + 2))}"
        if [ "${v:-/}" -ef "$from" ]; then
          dest=${to%/}${u#"$v"}
          # Once each: the folders of several sockets have some on the way in common.
          case $pins in *"$nl$dest$nl"*) ;; *) if [ "$u" != "$t" ] || [ $kind != hide ]; then pins=$pins$dest$nl; set -- "$@" --bind "$u" "$dest"; fi ;; esac
        fi
      done
    done
    u=${u%/*}
  done
done
# Then each folder the list names to hide whole, where it leads now, as an empty folder; but not where that would
# hide one of dsh's mounts (its destination, where it really is, is that folder or in it, or cannot be told), the
# home folder or one of Fieldbook's (the same), nor where the folder is in one commands may write in (where dsh's
# mount comes from or goes to, really). Each compared by the path links lead to, never by the path as written. Only
# with readlink, which tells where a folder leads. bwrap takes 9000 arguments at most: a long list of sockets, one by
# one, would pass that. The sockets of a folder hidden whole are not mounted over, nor their folders kept in place.
whole=''; hid=''
set -f
IFS=$nl
for g in $folders; do
  IFS=' '
  if [ -z "$readlink" ] || ! real "$g" || [ ! -d "$r" ] || [ "$r" = / ]; then continue; fi
  w=$r; ok=1
  for p in $mounts; do
    eval "v=\${$((m + p + 2))}"
    if ! real "$v"; then ok=0; break; fi
    case $r in "$w" | "$w"/*) ok=0; break ;; esac
  done
  for v in '/home/YOU/.local/share/fieldbook' '/home/YOU/.config/fieldbook' '/home/YOU/.local/state/fieldbook' '/home/YOU/.cache/fieldbook'; do
    if [ $ok = 0 ]; then break; fi
    if [ ! -e "$v" ] && [ ! -L "$v" ]; then continue; fi
    if ! real "$v"; then ok=0; break; fi
    case $r in "$w" | "$w"/*) ok=0; break ;; esac
  done
  for p in $writable; do
    if [ $ok = 0 ]; then break; fi
    eval "from=\${$((m + p + 1))}; to=\${$((m + p + 2))}"
    for v in "$from" "$to"; do
      if ! real "$v" || [ "$r" = / ]; then ok=0; break; fi
      case $w in "$r" | "$r"/*) ok=0; break ;; esac
    done
  done
  if [ $ok = 1 ]; then set -- "$@" --tmpfs "$w"; whole=$whole$w$nl; hid=$hid$g$nl; fi
done
# The folder of each other socket in Fieldbook's list, one a line (so split at line breaks only, and not expanded),
# kept in place as those above are.
kind=near
IFS=$nl
for s in $listed; do
  IFS=$nl
  for h in $hid; do
    case $s in "$h"/*) continue 2 ;; esac
  done
  IFS=' '
  t=${s%/*}
  e=$t
  while [ -n "$e" ] && [ ! -e "$e" ] && [ ! -L "$e" ]; do e=${e%/*}; done
  e=${e:-/}
  if [ $kind = near ]; then
    # A socket's folder, wherever links lead to it: it is not Fieldbook's, and may be a link of the person's.
    if [ ! -d "$e" ] || ! e=$(cd -P -- "$e" 2>/dev/null && pwd -P); then continue; fi
    t=$e
  elif [ -L "$e" ] || { [ -d "$e" ] && [ "$(cd -P -- "$e" 2>/dev/null && pwd -P)" != "$e" ]; }; then
    printf 'fieldbook-sandbox: %s is reached through a link that was not there when the agent started, so the command was not run. A command the agent ran may have made it, to show Fieldbook'"'"'s own files to commands, or you may have: if it was you, start the agent again; if not, remove the link\n' "$e" >&2
    exit 1
  fi
  # A readable folder is in a hidden one, which is kept where it is with the folders on the way to it.
  if [ ! -d "$e" ] || [ $kind = read ]; then continue; fi
  # Each folder u, from the deepest that is there up, is in a folder commands may write in when a folder v above it is one.
  u=${e%/}
  while [ -n "$u" ]; do
    v=$u
    while [ -n "$v" ]; do
      v=${v%/*}
      for p in $writable; do
        eval "from=\${$((m + p + 1))}; to=\${$((m + p + 2))}"
        if [ "${v:-/}" -ef "$from" ]; then
          dest=${to%/}${u#"$v"}
          # Once each: the folders of several sockets have some on the way in common.
          case $pins in *"$nl$dest$nl"*) ;; *) if [ "$u" != "$t" ] || [ $kind != hide ]; then pins=$pins$dest$nl; set -- "$@" --bind "$u" "$dest"; fi ;; esac
        fi
      done
    done
    u=${u%/*}
  done
done
# Then /dev/null in place of each other socket of the list that is a socket now.
IFS=$nl
for s in $listed; do
  for h in $hid; do
    case $s in "$h"/*) continue 2 ;; esac
  done
  if [ -S "$s" ] && real "$s"; then
    for w in $whole; do
      case $r in "$w"/*) continue 2 ;; esac
    done
    set -- "$@" --ro-bind /dev/null "$r"
  fi
done
IFS=' '
set +f
# The protected files and folders of each folder commands may write in. Each is opened on a descriptor, and mounted
# from it only if the descriptor is open on that very path, not on what a link there leads to.
# The descriptors still free, each followed by a space; and the ones used, as the redirections that close them.
free='3 4 5 6 8 9 '; close=''
for p in $writable; do
  eval "from=\${$((m + p + 1))}; to=\${$((m + p + 2))}"
  # The folder as the kernel names it, without links, which is how readlink names what a descriptor is open on.
  real=$(cd -P -- "$from" 2>/dev/null && pwd -P) || continue
  # With VS Code's workspace files at the top of the folder, as they are now (a pattern that matches none stays as it is).
  for w in "$real/.git" "$real/.vscode" "$real/.envrc" "$real/.devcontainer" "$real/.devcontainer.json" "$real/.husky" "$real"/*.code-workspace "$real"/.*.code-workspace; do
    # Missing, or a named pipe, which would keep the opening waiting.
    if [ ! -e "$w" ] || [ -p "$w" ]; then continue; fi
    if [ -z "$free" ]; then
      echo 'fieldbook-sandbox: the project has more than 6 files and folders to keep read-only (.git, .vscode, .code-workspace files and the like), so the command was not run' >&2
      exit 1
    fi
    fd=${free%% *}
    if [ -z "$readlink" ]; then
      echo 'fieldbook-sandbox: no readlink in the system folders it looks in, so the command was not run' >&2
      exit 1
    fi
    { eval "command exec $fd<\"\$w\""; } 2>/dev/null || continue
    if ! opened=$("$readlink" "/proc/$$/fd/$fd"); then
      echo 'fieldbook-sandbox: readlink failed, so the command was not run' >&2
      exit 1
    fi
    if [ "$opened" = "$w" ]; then
      set -- "$@" --ro-bind "/proc/self/fd/$fd" "$to/${w##*/}"
      close="$close $fd<&-"
      free=${free#* }
    else
      eval "exec $fd<&-"
    fi
  done
done
# /dev/null in place of the sockets of services that run what they are asked to, outside /run and /tmp.
for s in '/var/snap/lxd/common/lxd/unix.socket' '/var/lib/incus/unix.socket' '/var/guix/daemon-socket/socket' '/nix/var/nix/daemon-socket/socket'; do
  if [ -S "$s" ] && real "$s"; then set -- "$@" --ro-bind /dev/null "$r"; fi
done
# Fieldbook's own folders, each an empty folder (one that is not there has nothing to hide), and in them the
# copies of Node and dsh that dsh runs its workflow worker with, read-only.
# Each also where a folder commands may write in, reached by another path, shows it.
for f in '/home/YOU/.local/share/fieldbook' '/home/YOU/.config/fieldbook' '/home/YOU/.local/state/fieldbook' '/home/YOU/.cache/fieldbook'; do
  if [ ! -d "$f" ]; then continue; fi
  set -- "$@" --tmpfs "$f"
  v=$f
  while [ -n "$v" ]; do
    v=${v%/*}
    for p in $writable; do
      eval "from=\${$((m + p + 1))}; to=\${$((m + p + 2))}"
      if [ "${v:-/}" -ef "$from" ] && [ "${to%/}${f#"$v"}" != "$f" ]; then set -- "$@" --tmpfs "${to%/}${f#"$v"}"; fi
    done
  done
done
set -- "$@" --ro-bind-try '/home/YOU/.local/share/fieldbook/node' '/home/YOU/.local/share/fieldbook/node' --ro-bind-try '/home/YOU/.local/share/fieldbook/dsh' '/home/YOU/.local/share/fieldbook/dsh' --
# The command must not have those descriptors: through them it could change the files as they are outside.
if [ -n "$close" ]; then set -- "$@" /bin/sh -c "exec$close; exec \"\$@\"" fieldbook-sandbox; fi
# The command's arguments go to the end too, after the "--".
i=0
while [ $i -lt $m ]; do
  a=$1; shift; set -- "$@" "$a"
  i=$((i + 1))
done
if [ -n "$closer" ]; then
  exec "$closer" -p -c 'for n in $1; do eval "exec $n>&-"; done; shift; exec "$@"' fieldbook-sandbox "$above" '/usr/bin/bwrap' "$@"
fi
exec '/usr/bin/bwrap' "$@"
