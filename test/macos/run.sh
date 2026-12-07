#!/usr/bin/env bash
# Fieldbook's setup end to end on this Mac (CI's macos job; test/README.md, "CI"), as test/vm/run.sh does it in a
# Linux VM, but on the machine itself, in a home folder of its own (HOME is a new folder, so nothing of the runner's
# home is read or changed):
#   1. lists the new home folder (empty);
#   2. runs ./setup.sh --server URL --token-file TOKEN --yes from the setup folder given (scripts/setup-folder.mjs):
#      Node downloaded from nodejs.org and checked, DeepSeek Harness from npm; its output must say the server answered,
#      and that macOS's sandbox works;
#   3. runs fieldbook doctor, which must end with exit code 0;
#   4. runs fieldbook run in a project folder outside the home, with a command scripted for the fake engine
#      ([[call bash ...]]): run by the installed agent in macOS's sandbox, it must write in the project, and must not
#      write outside it, nor read Fieldbook's install.json;
#   5. runs setup again, which must report that nothing changed;
#   6. runs fieldbook uninstall --purge --keep-token --yes, lists the home folder again and compares the two lists,
#      and looks for processes left running;
#   7. runs ./setup.sh --install-only --yes (the panel's Install, never connected), fieldbook doctor, which must say it
#      is not connected, and fieldbook uninstall --yes, which must leave the home folder as it was.
# Each step's output and time go to the log folder; the last line says how it went.
#
#   test/macos/run.sh --setup FOLDER --server URL --token FILE --dir DIR
#
# Written for macOS's own bash 3.2 as well as a newer one.

# The scripts given to sh -c take their values as arguments, unexpanded here: on purpose.
# shellcheck disable=SC2016
set -euo pipefail

setup='' server='' token='' dir=''
while [ $# -gt 0 ]; do
  case $1 in
    --setup) setup=$2; shift 2 ;;
    --server) server=$2; shift 2 ;;
    --token) token=$2; shift 2 ;;
    --dir) dir=$2; shift 2 ;;
    -h | --help) sed -n '2,21p' "$0"; exit 0 ;;
    *) echo "run.sh: $1 is not an option of this script." >&2; exit 2 ;;
  esac
done
for required in setup server token dir; do
  if [ -z "${!required}" ]; then echo "run.sh: --$required is needed." >&2; exit 2; fi
done
[ "$(uname -s)" = Darwin ] || { echo 'run.sh: this is the macOS test; test/vm/run.sh is the Linux one.' >&2; exit 2; }
[ -x "$setup/setup.sh" ] || { echo "run.sh: there is no setup.sh in $setup." >&2; exit 2; }
[ -f "$token" ] || { echo "run.sh: there is no token file $token." >&2; exit 2; }

mkdir -p "$dir"
dir=$(cd "$dir" && pwd -P)
setup=$(cd "$setup" && pwd -P)
logs=$dir/logs
home=$dir/home
project=$dir/project
outside=$dir/outside.txt
mkdir -p "$logs" "$home" "$project"
rm -f "$outside"

note() { printf '[macos %s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$logs/summary.txt"; }

# The person's environment, in the new home: the system's PATH (no Node of CI's), and no XDG folders of the runner's.
run_env=(env -i "HOME=$home" "USER=${USER:-runner}" "LOGNAME=${LOGNAME:-runner}" "SHELL=/bin/zsh" "TMPDIR=${TMPDIR:-/tmp}" "PATH=/usr/bin:/bin:/usr/sbin:/sbin" "LANG=en_US.UTF-8")
fieldbook=$home/.local/bin/fieldbook

# A step: its command, its output in the log folder, its time; the exit code comes back in $code.
step() {
  local label=$1
  shift
  local started=$SECONDS
  code=0
  "${run_env[@]}" "$@" > "$logs/$label.txt" 2>&1 < /dev/null || code=$?
  seconds=$((SECONDS - started))
  note "$label: exit code $code, $seconds s"
}

failed=''
fail() { failed="$failed; $*"; note "FAILED: $*"; }

# 1. The home folder before: each entry with its kind and mode, as stat names them.
list() { (cd "$home" && find . -mindepth 1 -exec stat -f '%N %HT %Lp' {} + | LC_ALL=C sort); }
list > "$logs/home-before.txt"

# 2. Setup.
step setup /bin/sh -c 'cd "$1" && ./setup.sh --server "$2" --token-file "$3" --yes' sh "$setup" "$server" "$token"
setup_code=$code setup_seconds=$seconds
[ "$setup_code" = 0 ] || fail "setup ended with exit code $setup_code"
grep -q 'Your server answered in' "$logs/setup.txt" || fail 'setup did not say that the server answered'
grep -q '✓ The sandbox works' "$logs/setup.txt" || fail "setup did not say that macOS's sandbox works"
grep -q '"seatbelt": "/usr/bin/sandbox-exec"' "$home/.local/share/fieldbook/install.json" 2> /dev/null || fail 'install.json does not record macOS sandbox'
note "system: $(grep -m1 -oE '✓ macOS [^ ]+ on [^ ]+' "$logs/setup.txt" || echo 'not said')"
note "sandbox: $(grep -m1 -oE '[✓!] The sandbox (works|cannot start|cannot be used)[^:(]*' "$logs/setup.txt" || echo 'not said')"

# 3. Doctor.
step doctor "$fieldbook" doctor
doctor_code=$code doctor_seconds=$seconds
[ "$doctor_code" = 0 ] || fail "doctor ended with exit code $doctor_code"

# 4. The sandbox through the installed agent: a command the fake engine scripts, run by dsh through Fieldbook's
# profile. It writes in the project (allowed), outside it and reads Fieldbook's install.json (each refused), and says
# how far it got; the files it leaves say what was allowed, whatever the agent then does.
command="echo inside > inside.txt; echo outside > '$outside' || true; cat '$home/.local/share/fieldbook/install.json' > /dev/null && echo read > read.txt; echo sandbox-ran-\$((6 * 7))"
call=$(printf '[[call bash {"description":"Try the sandbox","command":"%s","timeoutMs":60000}]]' "$(printf '%s' "$command" | sed 's/\\/\\\\/g; s/"/\\"/g')")
step run /bin/sh -c 'cd "$1" && "$2" run "$3"' sh "$project" "$fieldbook" "Try the sandbox. $call"
run_code=$code run_seconds=$seconds
[ "$run_code" = 0 ] || fail "fieldbook run ended with exit code $run_code"
[ "$(cat "$project/inside.txt" 2> /dev/null)" = inside ] || fail 'the command in the sandbox did not write in its project'
[ ! -e "$outside" ] || fail 'the command in the sandbox wrote outside its project'
[ ! -e "$project/read.txt" ] || fail "the command in the sandbox read Fieldbook's install.json"
note "sandbox through the agent: inside $([ -e "$project/inside.txt" ] && echo written || echo missing), outside $([ -e "$outside" ] && echo WRITTEN || echo refused), install.json $([ -e "$project/read.txt" ] && echo READ || echo refused)"

# 5. Setup again: nothing to change.
step setup-again /bin/sh -c 'cd "$1" && ./setup.sh --server "$2" --token-file "$3" --yes' sh "$setup" "$server" "$token"
again_code=$code again_seconds=$seconds
[ "$again_code" = 0 ] || fail "setup, run again, ended with exit code $again_code"
grep -q 'Nothing changed' "$logs/setup-again.txt" || fail 'setup, run again, did not report that nothing changed'

# 6. Uninstall, the home folder after, and nothing left running.
step uninstall "$fieldbook" uninstall --purge --keep-token --yes
uninstall_code=$code uninstall_seconds=$seconds
[ "$uninstall_code" = 0 ] || fail "uninstall ended with exit code $uninstall_code"
list > "$logs/home-after.txt"
if diff "$logs/home-before.txt" "$logs/home-after.txt" > "$logs/home-diff.txt"; then
  note 'the home folder holds what it held before setup'
else
  fail "the home folder is not as it was before setup: $(tr '\n' ' ' < "$logs/home-diff.txt")"
fi
left=$(pgrep -fl "$home/.local/share/fieldbook" || true)
[ -z "$left" ] || fail "processes left running: $left"

# 7. The install alone, as the panel's Install runs it (never connected): install.json records it, doctor says it is
# not connected, and uninstall (without --clean) leaves the home folder as it was.
step install-only /bin/sh -c 'cd "$1" && ./setup.sh --install-only --yes' sh "$setup"
only_code=$code only_seconds=$seconds
[ "$only_code" = 0 ] || fail "setup --install-only ended with exit code $only_code"
[ -f "$home/.local/share/fieldbook/install.json" ] || fail 'setup --install-only wrote no install.json'
step doctor-install-only "$fieldbook" doctor
[ "$code" = 1 ] || fail "doctor, after setup --install-only, ended with exit code $code, not 1"
grep -q 'not connected to a server yet' "$logs/doctor-install-only.txt" || fail 'doctor, after setup --install-only, did not say that Fieldbook is not connected'
step uninstall-install-only "$fieldbook" uninstall --yes
[ "$code" = 0 ] || fail "uninstall, after setup --install-only, ended with exit code $code"
list > "$logs/home-after-install-only.txt"
if diff "$logs/home-before.txt" "$logs/home-after-install-only.txt" > "$logs/home-diff-install-only.txt"; then
  note 'the home folder holds what it held before, after setup --install-only and uninstall'
else
  fail "the home folder is not as it was after setup --install-only and uninstall: $(tr '\n' ' ' < "$logs/home-diff-install-only.txt")"
fi
left=$(pgrep -fl "$home/.local/share/fieldbook" || true)
[ -z "$left" ] || fail "processes left running after the second uninstall: $left"

times="setup $setup_seconds s, doctor $doctor_seconds s, run $run_seconds s, setup again $again_seconds s, uninstall $uninstall_seconds s, install alone $only_seconds s, $SECONDS s in all"
if [ -z "$failed" ]; then
  note "PASSED: $times. Logs: $logs"
else
  note "FAILED${failed}. $times. Logs: $logs"
  exit 1
fi
