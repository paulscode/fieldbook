#!/bin/sh
# Fieldbook's setup for Linux and macOS. It installs the Node that Fieldbook runs on, then hands over to
# `fieldbook setup` with the options it was given:
#
#   ./setup.sh [--server NAME] [--pair | --token-file FILE] [--ca-sha256 FINGERPRINT] [--https | --http]
#              [--network SETTING] [--web-search on|off] [--fix-sandbox] [--yes] [--dry-run] [--events [--token-stdin]]
#   ./setup.sh --install-only [--fix-sandbox] [--yes] [--dry-run] [--events]
#
# With --events (Fieldbook's VS Code extension runs it so), what it says goes to stderr, and stdout has one JSON
# object a line saying where it is, as fieldbook setup --events does after it.
#
# It checks the system, the architecture, glibc (on Linux) or the macOS version, and the tools it needs; downloads
# the pinned Node for this system and architecture from nodejs.org; checks the archive's SHA-256 against the one
# written below when this bundle was built (never fetched); unpacks it into the Fieldbook home, with the SHA-256 of
# each file it unpacked beside them; and runs Fieldbook's core with it. A Node already there and whole is not
# downloaded again. With --dry-run it writes nothing of Fieldbook's: a Node it needs for the dry run goes in a
# temporary folder, removed afterwards.
#
# Exit codes before the hand-over (fieldbook setup's own after it, listed by ./setup.sh --help):
#   20  not Linux or macOS                 25  the archive's SHA-256 is not the pinned one
#   21  not x86-64 or arm64                26  the archive could not be unpacked
#   22  no glibc, or one older than 2.28;  27  this folder is not a whole release bundle
#       macOS older than 13.5
#   23  a tool it needs is missing         28  HOME or FIELDBOOK_HOME does not say where Fieldbook goes, or
#                                              FIELDBOOK_HOME is not a folder Fieldbook may use
#   17  another setup is running in this Fieldbook home (fieldbook setup's own code for it too)
#   24  the download failed                29  Fieldbook's folders cannot be written (no permission, a read-only
#                                              file system, a full disk)
set -eu
unset CDPATH

# The tools it runs (sha256sum or shasum, tar, curl, mktemp, ...) are the system's: a folder the person's PATH names
# first could hold others of the same names. The person's PATH comes back for fieldbook setup, which says whether the
# fieldbook command's folder is on it.
person_path=${PATH:-}
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin
export PATH

# Written in by the build from pin/pin.json.
NODE_VERSION='@NODE_VERSION@'
NODE_BASE_URL='@NODE_BASE_URL@'
NODE_SHA256_LINUX_X64='@NODE_SHA256_LINUX_X64@'
NODE_SHA256_LINUX_ARM64='@NODE_SHA256_LINUX_ARM64@'
NODE_SHA256_DARWIN_X64='@NODE_SHA256_DARWIN_X64@'
NODE_SHA256_DARWIN_ARM64='@NODE_SHA256_DARWIN_ARM64@'
# The SHA-256 of the list of the files each archive unpacks into, as written below (scripts/pin-node-files.mjs).
NODE_FILES_SHA256_LINUX_X64='@NODE_FILES_SHA256_LINUX_X64@'
NODE_FILES_SHA256_LINUX_ARM64='@NODE_FILES_SHA256_LINUX_ARM64@'
NODE_FILES_SHA256_DARWIN_X64='@NODE_FILES_SHA256_DARWIN_X64@'
NODE_FILES_SHA256_DARWIN_ARM64='@NODE_FILES_SHA256_DARWIN_ARM64@'
# The oldest macOS that Node runs on (its MACOSX_DEPLOYMENT_TARGET).
MACOS_NEEDED=13.5

# The list of Node's files and their SHA-256, beside them, sorted by path (fieldbook doctor and update check it, and
# its SHA-256 is the pinned one above).
SUMS=.fieldbook-sha256sums

events=no
for arg in "$@"; do
  [ "$arg" = --events ] && events=yes
done
say() {
  if [ "$events" = yes ]; then printf '%s\n' "$*" >&2; else printf '%s\n' "$*"; fi
}
# An event for the program that runs setup.sh with --events: its type and one word of state, nothing else.
event() {
  if [ "$events" = yes ]; then printf '{"type":"node","state":"%s"}\n' "$1"; fi
}
fail() {
  code=$1
  shift
  printf 'setup.sh: %s\n' "$*" >&2
  exit "$code"
}

here=$(cd -- "$(dirname -- "$0")" && pwd -P)
core=$here/fieldbook.js
if [ ! -f "$core" ] || [ ! -f "$here/pin/pin.json" ]; then
  fail 27 "$here is not a whole Fieldbook release bundle (fieldbook.js and pin/ belong beside setup.sh). Unpack the bundle again."
fi

# Node reads these when it starts: none of them is to change what Fieldbook trusts over HTTPS, or what it runs.
unset NODE_OPTIONS NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED

dry_run=no
for arg in "$@"; do
  case $arg in
    -h | --help)
      say "Usage: ./setup.sh [--server NAME] [--pair | --token-file FILE] [--ca-sha256 FINGERPRINT] [--https | --http]"
      say "                  [--network SETTING] [--web-search on|off] [--fix-sandbox] [--yes] [--dry-run] [--events [--token-stdin]]"
      say "       ./setup.sh --install-only [--fix-sandbox] [--yes] [--dry-run] [--events]"
      say "It installs Node $NODE_VERSION for Fieldbook, then runs fieldbook setup with these options."
      say "Its own exit codes: 20 not Linux or macOS, 21 not x86-64 or arm64, 22 no glibc 2.28 or newer (Linux) or a"
      say "macOS older than $MACOS_NEEDED, 23 a tool missing (curl or wget, tar, xz, sha256sum; on macOS curl, tar, shasum),"
      say "24 the download failed, 25 the archive is not the pinned one, 26 it could not be unpacked, 27 the bundle is"
      say "not whole, 28 HOME or FIELDBOOK_HOME is not usable, 29 Fieldbook's folders cannot be written (no permission, a"
      say "read-only file system, a full disk); and 17, another setup is running in this Fieldbook home."
      say "fieldbook setup --help says the rest, once Node is installed."
      exit 0
      ;;
    --dry-run) dry_run=yes ;;
  esac
done

# This computer.
system=$(uname -s)
case $system in
  Linux)
    os=linux
    case $(uname -m) in
      x86_64 | amd64) arch=x64 sha=$NODE_SHA256_LINUX_X64 files_sha=$NODE_FILES_SHA256_LINUX_X64 ;;
      aarch64 | arm64) arch=arm64 sha=$NODE_SHA256_LINUX_ARM64 files_sha=$NODE_FILES_SHA256_LINUX_ARM64 ;;
      *) fail 21 "Fieldbook runs on x86-64 and arm64, and this computer is $(uname -m)." ;;
    esac
    glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
    case $glibc in
      'glibc '*) glibc=${glibc#glibc } ;;
      *) fail 22 "this system's C library is not glibc (Alpine and other musl systems are not supported): Node $NODE_VERSION needs glibc 2.28 or newer." ;;
    esac
    major=${glibc%%.*}
    minor=${glibc#*.}
    minor=${minor%%.*}
    if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 28 ]; }; then
      fail 22 "this system has glibc $glibc, and Node $NODE_VERSION needs 2.28 or newer (Ubuntu 20.04, Debian 10, Fedora 29 or later)."
    fi
    for tool in tar xz sha256sum; do
      command -v "$tool" > /dev/null 2>&1 || fail 23 "it needs $tool: install it (the package is xz-utils for xz on Debian and Ubuntu, xz on Fedora), then run it again."
    done
    sums='sha256sum'
    ;;
  Darwin)
    os=darwin
    macos=$(sw_vers -productVersion 2> /dev/null || true)
    major=${macos%%.*}
    minor=${macos#"$major"}
    minor=${minor#.}
    minor=${minor%%.*}
    case $major in
      '' | *[!0-9]*) fail 22 "this Mac's version of macOS cannot be told (sw_vers says \"$macos\"): Node $NODE_VERSION needs macOS $MACOS_NEEDED or newer." ;;
    esac
    case $minor in
      '' | *[!0-9]*) minor=0 ;;
    esac
    if [ "$major" -lt "${MACOS_NEEDED%%.*}" ] || { [ "$major" -eq "${MACOS_NEEDED%%.*}" ] && [ "$minor" -lt "${MACOS_NEEDED#*.}" ]; }; then
      fail 22 "this Mac has macOS $macos, and Node $NODE_VERSION needs macOS $MACOS_NEEDED or newer."
    fi
    # The processor, not the terminal: a terminal under Rosetta says x86_64 on an Apple silicon Mac, where the arm64
    # Node is the one to run.
    if [ "$(sysctl -n hw.optional.arm64 2> /dev/null || true)" = 1 ]; then
      arch=arm64 sha=$NODE_SHA256_DARWIN_ARM64 files_sha=$NODE_FILES_SHA256_DARWIN_ARM64
    else
      case $(uname -m) in
        x86_64) arch=x64 sha=$NODE_SHA256_DARWIN_X64 files_sha=$NODE_FILES_SHA256_DARWIN_X64 ;;
        *) fail 21 "Fieldbook runs on x86-64 and arm64, and this Mac is $(uname -m)." ;;
      esac
    fi
    # macOS's own tar (bsdtar) unpacks .xz itself; shasum is macOS's SHA-256 (sha256sum is not on every macOS).
    for tool in tar shasum; do
      command -v "$tool" > /dev/null 2>&1 || fail 23 "it needs $tool, which macOS comes with: it is not in /usr/bin."
    done
    sums='shasum -a 256'
    ;;
  *) fail 20 "this is Fieldbook's setup for Linux and macOS, and this system is $system." ;;
esac
# The SHA-256 of what it is given, or of the files named, in sha256sum's format; with -c, a check of such a list.
sha256() {
  # shellcheck disable=SC2086 # the tool and its options
  $sums "$@"
}

# Where Fieldbook's files go: as fieldbook works it out (FIELDBOOK_HOME, or the XDG folders).
if [ -n "${FIELDBOOK_HOME:-}" ]; then
  case $FIELDBOOK_HOME in
    /*) ;;
    *) fail 28 "FIELDBOOK_HOME must be an absolute path (it is \"$FIELDBOOK_HOME\")." ;;
  esac
  data=$FIELDBOOK_HOME/data
  cache=$FIELDBOOK_HOME/cache
  # A folder of Fieldbook's own: not the home folder, nor one that holds it, and with no data, config, state or cache
  # of someone else's, since fieldbook uninstall removes what Fieldbook puts in those.
  case $FIELDBOOK_HOME in
    *//* | */./* | */../* | */. | */..) fail 28 "FIELDBOOK_HOME must name its folder plainly, without //, . or .. in it (it is \"$FIELDBOOK_HOME\")." ;;
  esac
  root=${FIELDBOOK_HOME%/}
  # Both as the system names them, links followed, as far as they exist: a link to the home folder is the home folder.
  real=$root rest=''
  while [ -n "$real" ] && [ ! -d "$real" ]; do
    rest=/${real##*/}$rest
    real=$(dirname -- "$real")
  done
  real=$(cd -P -- "${real:-/}" 2> /dev/null && pwd -P)$rest || fail 28 "FIELDBOOK_HOME, $FIELDBOOK_HOME, cannot be looked at."
  real_home=$(cd -P -- "${HOME:-/nonexistent}" 2> /dev/null && pwd -P) || real_home=${HOME:-}
  case $real_home in
    "$real" | "${real%/}"/*) fail 28 "FIELDBOOK_HOME is $FIELDBOOK_HOME, your home folder or a folder that holds it. Fieldbook puts folders named data, config, state, cache and bin there, so it needs a folder of its own: give it a new one, such as FIELDBOOK_HOME=$root/fieldbook." ;;
  esac
  for name in data config state cache; do
    if [ -L "$root/$name" ]; then
      fail 28 "in FIELDBOOK_HOME, $root/$name is a link: Fieldbook uses only folders of its own there. Give it a new folder of its own, such as FIELDBOOK_HOME=$root/fieldbook."
    fi
    if [ -e "$root/$name" ] && [ ! -e "$data/install.json" ] && [ ! -e "$data/made-folders" ]; then
      fail 28 "FIELDBOOK_HOME, $root, already holds $name, and it is not Fieldbook's. Give it a new folder of its own, such as FIELDBOOK_HOME=$root/fieldbook."
    fi
  done
else
  case ${HOME:-} in
    /*) ;;
    *) fail 28 'HOME is not set to a folder, so where Fieldbook goes cannot be told.' ;;
  esac
  case ${XDG_DATA_HOME:-} in
    /*) data=$XDG_DATA_HOME/fieldbook ;;
    *) data=$HOME/.local/share/fieldbook ;;
  esac
  case ${XDG_CACHE_HOME:-} in
    /*) cache=$XDG_CACHE_HOME/fieldbook ;;
    *) cache=$HOME/.cache/fieldbook ;;
  esac
fi
node_dir=$data/node/$NODE_VERSION
file=node-v$NODE_VERSION-$os-$arch.tar.xz
url=$NODE_BASE_URL$file

# When a process started, as setup.sh and the core (setup-lock.ts) both say it, so that a process ID given since to
# another process is not taken for the one a file names. With /proc: clock ticks since the boot, field 22 of
# /proc/PID/stat (the name in field 2 may hold spaces and parentheses, so the fields are counted from after the last
# ")"). Without (macOS): the start ps gives (lstart, in the C locale and UTC, so that the person's TZ does not change
# it: "Sat Dec  5 21:27:18 2026"), as YYYYMMDDHHMMSS.
start_of() {
  if [ -d /proc ]; then
    stat=$(cat "/proc/$1/stat" 2> /dev/null) || return 1
    rest=${stat##*) }
    # shellcheck disable=SC2086 # the fields, split on their spaces
    set -- $rest
    [ "$#" -ge 20 ] || return 1
    shift 19
    printf '%s' "$1"
    return 0
  fi
  lstart=$(LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2> /dev/null) || return 1
  # shellcheck disable=SC2086 # the fields, split on their spaces
  set -- $lstart
  [ "$#" -eq 5 ] || return 1
  case $2 in
    Jan) month=01 ;; Feb) month=02 ;; Mar) month=03 ;; Apr) month=04 ;; May) month=05 ;; Jun) month=06 ;;
    Jul) month=07 ;; Aug) month=08 ;; Sep) month=09 ;; Oct) month=10 ;; Nov) month=11 ;; Dec) month=12 ;;
    *) return 1 ;;
  esac
  day=$3
  [ "${#day}" -ne 1 ] || day=0$day
  clock=$(printf '%s' "$4" | tr -d :)
  case $5$day$clock in
    *[!0-9]*) return 1 ;;
  esac
  [ "${#5}" -eq 4 ] && [ "${#day}" -eq 2 ] && [ "${#clock}" -eq 6 ] || return 1
  printf '%s%s%s%s' "$5" "$month" "$day" "$clock"
}
# This process, as the lock and its unpack folder name it: its ID, and when it started (the core it becomes keeps
# both), where that can be told.
self_start=$(start_of "$$" || true)
# Whether process $1 is there, whoever's it is (as the core judges it), and, where $2 says when it started, started
# then. Without /proc, ps, which sees another user's process too, or else a signal 0, which sees one's own.
alive() {
  # Process 0 is no process: a file that names it names no holder (as the core judges it).
  [ "$1" -gt 0 ] 2> /dev/null || return 1
  if [ -d /proc ]; then
    [ -d "/proc/$1" ] || return 1
  else
    ps -p "$1" > /dev/null 2>&1 || kill -0 "$1" 2> /dev/null || return 1
  fi
  [ -n "${2:-}" ] || return 0
  now=$(start_of "$1" || true)
  [ -z "$now" ] || [ "$now" = "$2" ]
}

# Whether a copy of Node is there and whole: its list of files is the pinned one, every file in it still has its
# SHA-256, and bin/ holds nothing but those files and links to them.
whole() {
  [ -x "$1/bin/node" ] && [ -f "$1/$SUMS" ] || return 1
  [ "$(sha256 < "$1/$SUMS" | cut -d ' ' -f 1)" = "$files_sha" ] || return 1
  (cd "$1" && sha256 -c "$SUMS" > /dev/null 2>&1) || return 1
  real=$(cd "$1" && pwd -P) || return 1
  for f in "$1"/bin/* "$1"/bin/.[!.]*; do
    if [ -L "$f" ]; then
      t=$(readlink -f -- "$f") || return 1
      case $t in
        "$real"/*) listed="./${t#"$real"/}" ;;
        *) return 1 ;;
      esac
    elif [ -f "$f" ]; then
      listed="./bin/${f##*/}"
    elif [ -e "$f" ]; then
      return 1
    else
      continue
    fi
    awk -v p="$listed" 'substr($0, 67) == p { found = 1 } END { exit !found }' "$1/$SUMS" || return 1
  done
}

# The archive's SHA-256 is the pinned one.
pinned() {
  printf '%s  %s\n' "$sha" "$1" | sha256 -c - > /dev/null 2>&1
}

# Download the archive to $1, and check it. curl or wget is needed only here: a Node already whole is not downloaded.
download() {
  if command -v curl > /dev/null 2>&1; then
    fetch=curl
  elif command -v wget > /dev/null 2>&1; then
    fetch=wget
  else
    if [ "$os" = darwin ]; then fail 23 'it needs curl to download Node, which macOS comes with: it is not in /usr/bin.'; fi
    fail 23 'it needs curl or wget to download Node: install one (sudo apt install curl, or sudo dnf install curl), then run it again.'
  fi
  say "Downloading Node $NODE_VERSION for $arch from nodejs.org..."
  event downloading
  rm -f "$1"
  status=0
  case $fetch in
    curl) curl -fsSL --proto '=https' --retry 3 -o "$1" "$url" || status=$? ;;
    wget) wget -q --https-only -O "$1" "$url" || status=$? ;;
  esac
  # curl's 23 and wget's 3: what came could not be written here (a full disk), which is no network failure.
  if { [ "$fetch" = curl ] && [ "$status" = 23 ]; } || { [ "$fetch" = wget ] && [ "$status" = 3 ]; }; then
    rm -f "$1"
    fail 29 "the download of $url could not be written in $(dirname -- "$1"). Is the disk full? Make room there, or give Fieldbook a new folder of its own on a disk with room: FIELDBOOK_HOME=/a/disk/with/room/fieldbook ./setup.sh."
  fi
  if [ "$status" != 0 ]; then
    rm -f "$1"
    fail 24 "the download of $url failed. Check the network connection (and the proxy, if one is set), then run setup.sh again."
  fi
  if ! pinned "$1"; then
    rm -f "$1"
    fail 25 "the archive downloaded from $url is not the one Fieldbook pins: its SHA-256 differs. It was deleted. Run setup.sh again; if it happens again, the download is being changed on its way."
  fi
}

# Unpack the archive $1 into the folder $2, with the list of its files, all or nothing. What a run that was stopped
# while it unpacked left beside it goes first.
unpack() {
  event unpacking
  for left in "$2".part-*; do
    case $left in
      *'.part-*' | *'.part-*.sums') continue ;;
    esac
    # Only what a run that is gone left: the name ends in its process ID, and when it started where that was known
    # (PID-START), so that a process that has the ID since does not keep it (and setup.lock keeps runs apart anyway).
    owner=${left##*.part-}
    owner=${owner%.sums}
    pid=${owner%%-*}
    case $owner in
      *-*) since=${owner#*-} ;;
      *) since='' ;;
    esac
    case $pid in
      '' | *[!0-9]*) continue ;;
    esac
    case $since in
      *[!0-9]*) continue ;;
    esac
    if [ "$pid" != "$$" ] && alive "$pid" "$since"; then continue; fi
    rm -rf "$left"
  done
  part=$2.part-$$${self_start:+-$self_start}
  rm -rf "$part"
  mkdir -p "$part"
  if ! tar -xJf "$1" -C "$part" --strip-components=1; then
    rm -rf "$part"
    fail 26 "the Node archive could not be unpacked into $(dirname -- "$2"). Is there room?"
  fi
  # The list is written beside the folder, so that it does not list itself, then moved in; sorted by path, byte by
  # byte, so that it is the same list wherever it is made, and its SHA-256 the pinned one.
  # shellcheck disable=SC2086 # the tool and its options
  if ! (cd "$part" && find . -type f -exec $sums {} + | LC_ALL=C sort -k 2) > "$part.sums"; then
    rm -rf "$part" "$part.sums"
    fail 26 "the list of Node's files could not be written in $(dirname -- "$2")."
  fi
  mv "$part.sums" "$part/$SUMS"
  rm -rf "$2"
  mv "$part" "$2"
}

# A dry run writes nothing of Fieldbook's: with no Node of its own yet, it gets one in a temporary folder.
if [ "$dry_run" = yes ] && ! whole "$node_dir"; then
  say "Would download Node $NODE_VERSION for $arch from $url, check its SHA-256, and unpack it into $node_dir."
  temp=$(mktemp -d)
  trap 'rm -rf "$temp"' EXIT
  download "$temp/$file"
  unpack "$temp/$file" "$temp/node"
  status=0
  PATH=$person_path "$temp/node/bin/node" "$core" setup "$@" || status=$?
  exit "$status"
fi

# One setup at a time in this home: the lock fieldbook setup keeps for its whole run (setup/cli/src/setup-lock.ts), in
# the data folder, holding this process's ID, which the core keeps (exec). A lock whose holder is gone is taken over,
# under a claim of its own, so that two runs that find it so do not both take it.
lock=$data/setup.lock
locked=no
me=$$${self_start:+ $self_start}
# Whether the holder a lock (or claim) file names is there: its process exists, whoever's it is (as the core judges
# it), and started when the file says.
running() {
  line=$(sed -n 1p "$1" 2> /dev/null)
  holder=${line%% *}
  case $holder in
    '' | *[!0-9]*) return 1 ;;
  esac
  case $line in
    *' '*) said=${line#* } ;;
    *) said='' ;;
  esac
  alive "$holder" "$said"
}
# A lock path that is a link, or not a plain file, is not used.
plain_or_none() {
  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
    fail 29 "$1 is not a plain file (a link, or a folder): Fieldbook does not use it as its setup lock. Remove it, then run setup again."
  fi
}
take_lock() {
  tries=0
  while [ "$tries" -lt 5 ]; do
    tries=$((tries + 1))
    plain_or_none "$lock"
    plain_or_none "$lock.claim"
    if (umask 077 && set -C && printf '%s\n' "$me" > "$lock") 2> /dev/null; then
      plain_or_none "$lock"
      locked=yes
      # Let go of it at the end, and on a stop signal, until the core takes it over (exec, below).
      trap 'rm -f "$lock"' EXIT
      trap 'rm -f "$lock"; exit 130' INT TERM HUP
      return 0
    fi
    if running "$lock"; then
      said="Fieldbook's setup is running already (process $holder), in another window or a terminal. Wait for it to end, then run setup again. If no setup is running (one was stopped by force, and another program has its process ID now), remove $lock, then run setup again."
      if [ "$events" = yes ]; then
        # The message as a JSON string: backslashes and quotes escaped, control characters left out.
        json=$(printf '%s' "$said" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')
        printf '{"type":"failed","code":17,"reason":"setup-running","message":"%s","fix":[]}\n' "$json"
        printf '{"type":"done","code":17}\n'
      fi
      fail 17 "$said"
    fi
    if (umask 077 && set -C && printf '%s\n' "$me" > "$lock.claim") 2> /dev/null; then
      plain_or_none "$lock.claim"
      if ! running "$lock"; then rm -f "$lock"; fi
      rm -f "$lock.claim"
    elif ! running "$lock.claim"; then
      rm -f "$lock.claim"
    fi
  done
  fail 17 "Fieldbook's setup lock ($lock) could not be taken. Is another setup running? If not, remove the file and run setup again."
}
if [ -d "$data" ]; then take_lock; fi

# The folders on the way that are not there yet: fieldbook setup notes them, and uninstall removes them when empty.
missing_above() {
  folder=$(dirname -- "$1")
  while [ "$folder" != / ] && [ "$folder" != "${HOME:-/}" ] && [ ! -d "$folder" ]; do
    printf '%s\n' "$folder"
    folder=$(dirname -- "$folder")
  done
}

event checking
if whole "$node_dir"; then
  say "Node $NODE_VERSION is installed in $node_dir, and whole."
  event ready
  made=''
else
  made=$(missing_above "$data"; missing_above "$cache")
  # Fieldbook's own folders are the person's alone. The folders made on the way are noted beside install.json at once
  # (fieldbook setup adds its own to the note), so that uninstall finds them even if this run stops here.
  if ! (umask 077 && mkdir -p "$data/node" "$cache") 2> /dev/null || ! (umask 077 && printf '%s\n' "$made" | sed '/^$/d' >> "$data/made-folders") 2> /dev/null; then
    fail 29 "Fieldbook's folders cannot be made in $(dirname -- "$data"): you may not write there, it is on a read-only file system, or the disk is full. Run it where you may write, or give Fieldbook a new folder of its own elsewhere: FIELDBOOK_HOME=/a/folder/you/own/fieldbook ./setup.sh."
  fi
  if [ "$locked" = no ]; then take_lock; fi
  archive=$cache/$file
  if [ -f "$archive" ] && pinned "$archive"; then
    say "Using the Node archive downloaded before ($archive)."
  else
    download "$archive.part"
    mv "$archive.part" "$archive"
  fi
  unpack "$archive" "$node_dir"
  say "Installed Node $NODE_VERSION in $node_dir."
  event ready
fi

# On macOS: curl marks nothing it downloads as quarantined, and Node's own programs are signed by the Node project, so
# nothing is expected here; were Node marked anyway (by an archive put in the cache from a browser), say what to do.
if [ "$os" = darwin ] && xattr -p com.apple.quarantine "$node_dir/bin/node" > /dev/null 2>&1; then
  # The folder in single quotes, each quote of its own written '\'' : a command to paste, whatever the path holds.
  quoted=$(printf '%s' "$node_dir" | sed "s/'/'\\\\''/g")
  say "macOS marks Fieldbook's Node as downloaded from the internet (com.apple.quarantine). It was checked against Fieldbook's pin; if macOS refuses to run it, take the mark off with: xattr -dr com.apple.quarantine '$quoted'"
fi

FIELDBOOK_BOOTSTRAP_MADE=$made
export FIELDBOOK_BOOTSTRAP_MADE
PATH=$person_path
# The core keeps the lock under this same process ID and start time, and lets it go when it ends or is stopped.
trap - EXIT INT TERM HUP
exec "$node_dir/bin/node" "$core" setup "$@"
