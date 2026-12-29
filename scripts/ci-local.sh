#!/bin/sh
# Fieldbook's CI on this computer, for when GitHub's minutes run out: the jobs of .github/workflows/ci.yml, step by
# step, with the same commands.
#
#   scripts/ci-local.sh [--heavy] [--no-install] [--keep]
#
# Without options, the light jobs, those GitHub runs on every push:
#   checks   the pinned Node, npm ci, type check, lint, shellcheck, unit tests, the setup bundle and the extension's
#            .vsix each built twice and compared byte for byte, with their SHA256SUMS (scripts/release-artifacts.mjs)
#   panel    the extension's Playwright panel tests (Chromium)
# With --heavy, also those GitHub runs on request:
#   integration  npm run test:integration against the pinned dsh and an Outcrop server (the contract tests among them)
#   privacy      the privacy test alone, the agent's connections traced with strace; it must not skip itself
#   vscode       the extension's tests in VS Code, under xvfb-run -a (the gateway suite too, with the server)
#   dsh-install-compare  the pin installed by npm ci and by Fieldbook's own installer, the trees compared (Linux only
#                here; GitHub runs it on Windows too)
# The integration, privacy and dsh-install-compare jobs are the gate for moving the dsh pin. The clean-machine test (test/vm/run.sh), which
# GitHub runs as setup-matrix, is not among them: its virtual machines take long, and it runs by hand here
# (test/vm/README.md).
#
# It uses the variables the tests use (test/README.md): FIELDBOOK_DSH_ROOT (without it, the pin is installed with
# npm ci into a folder of the run, from npm's cache when offline), FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE
# (both needed by --heavy: this script starts no server), FIELDBOOK_TEST_NODE_ARCHIVE, npm_config_cache, TMPDIR (for
# --heavy, a folder outside /tmp, on the file system of the dsh install; the light jobs take any, /tmp too, as on CI). With npm_config_offline=true nothing is downloaded:
# npm works from its cache, and a step that would need a download (VS Code not yet in extension/.vscode-test/) fails
# and says so.
#
# --no-install leaves node_modules as it is instead of running npm ci --ignore-scripts first. --keep keeps the
# folder of logs (and the dsh it installed) that is otherwise deleted when every step passed.
#
# Each step's output goes to a log; a failed step's last lines are shown. At the end, a table of the steps; the exit
# code is 0 when none failed, 1 when one did, 2 for a wrong option.
# The steps' functions are called through step(), which shellcheck does not follow.
# shellcheck disable=SC2329
set -u
unset CDPATH

heavy=0
install=1
keep=0
for arg in "$@"; do
  case $arg in
    --heavy) heavy=1 ;;
    --no-install) install=0 ;;
    --keep) keep=1 ;;
    -h | --help)
      sed -n '2,/^# The steps/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      printf 'ci-local: unknown option %s (see --help)\n' "$arg" >&2
      exit 2
      ;;
  esac
done

REPO=$(cd "$(dirname "$0")/.." && pwd -P) || exit 1
cd "$REPO" || exit 1

offline=0
[ "${npm_config_offline:-}" = true ] && offline=1

if [ "$heavy" = 1 ]; then
  case ${TMPDIR:-/tmp} in
    /tmp | /tmp/*)
      printf 'ci-local: TMPDIR is %s; the integration tests need a folder outside /tmp (test/README.md).\n' "${TMPDIR:-/tmp}" >&2
      exit 2
      ;;
  esac
fi
RUN=$(mktemp -d "${TMPDIR:-/tmp}/fieldbook-ci.XXXXXX") || exit 1

SUMMARY=$RUN/summary
: > "$SUMMARY"
failed=0
current_job=

job() {
  current_job=$1
  printf '\n== %s\n' "$1"
}

# record STEP STATUS SECONDS NOTE
record() {
  printf '%s\t%s\t%s\t%s\t%s\n' "$current_job" "$1" "$2" "$3" "$4" >> "$SUMMARY"
  [ "$2" = FAIL ] && failed=1
  return 0
}

# step NAME COMMAND...: runs the command with its output in the run's log for that step.
step() {
  name=$1
  shift
  log=$RUN/$current_job-$name.log
  printf '%s ... ' "$name"
  start=$(date +%s)
  if "$@" > "$log" 2>&1; then
    status=ok
  else
    status=FAIL
  fi
  seconds=$(($(date +%s) - start))
  printf '%s (%ss)\n' "$status" "$seconds"
  note=
  # vitest names the suites it skipped and why: say how many, so that a pass of nothing does not look like a pass.
  skipped=$(grep -c '(skipped: ' "$log" 2> /dev/null)
  [ "${skipped:-0}" -gt 0 ] && note="$skipped suites skipped, see log"
  if [ "$status" = FAIL ]; then
    tail -n 40 "$log" | sed 's/^/    /'
    note="log: $log"
  fi
  record "$name" "$status" "$seconds" "$note"
  [ "$status" = ok ]
}

# refuse NAME REASON: a step that cannot run here, which counts as failed.
refuse() {
  printf '%s ... FAIL: %s\n' "$1" "$2"
  record "$1" FAIL 0 "$2"
  return 1
}

pin_value() {
  node -e 'const p = JSON.parse(require("fs").readFileSync("pin/pin.json", "utf8")); console.log(eval(process.argv[1]))' "$1"
}

# The Node the steps run with must be the pinned one, as in CI; its archive, when it is beside it or named, the
# pinned archive.
check_node() {
  want=$(pin_value 'p.node.version') || return 1
  have=$(node --version) || return 1
  echo "node $have, pinned v$want"
  [ "$have" = "v$want" ] || {
    echo "Not the pinned Node: put node-v$want-linux-x64/bin first on PATH."
    return 1
  }
  archive=${FIELDBOOK_TEST_NODE_ARCHIVE:-$(dirname "$(dirname "$(dirname "$(command -v node)")")")/node-v$want-linux-x64.tar.xz}
  if [ -f "$archive" ]; then
    sha=$(pin_value 'p.node.files["linux-x64"].sha256') || return 1
    printf '%s  %s\n' "$sha" "$archive" | sha256sum -c -
  else
    echo "no archive at $archive: only the version is checked"
  fi
}

check_shellcheck() {
  command -v shellcheck > /dev/null 2>&1 || command -v "${SHELLCHECK:-shellcheck}" > /dev/null 2>&1 || {
    echo 'shellcheck is not on PATH (CI uses 0.11.0).'
    return 1
  }
  version=$("${SHELLCHECK:-shellcheck}" --version | sed -n 's/^version: //p')
  echo "shellcheck $version"
  [ "$version" = 0.11.0 ] || echo "CI uses shellcheck 0.11.0: findings may differ."
  npm run lint:sh
}

# The pinned dsh, installed as setup installs it, unless FIELDBOOK_DSH_ROOT names one.
install_dsh() {
  mkdir -p "$RUN/dsh" && cp pin/package.json pin/package-lock.json "$RUN/dsh/" || return 1
  (cd "$RUN/dsh" && npm ci --ignore-scripts --no-audit --no-fund) || return 1
  test -x "$RUN/dsh/node_modules/.bin/dsh"
}

# The privacy test, which must run here rather than skip itself (without strace, say).
privacy_test() {
  out=$(npx vitest run --config test/vitest.integration.config.ts shared/test/integration/privacy.test.ts 2>&1)
  status=$?
  printf '%s\n' "$out"
  [ "$status" = 0 ] || return 1
  if printf '%s\n' "$out" | grep -q '(skipped: '; then
    echo 'the privacy test skipped itself'
    return 1
  fi
}

server_answers() {
  # shellcheck disable=SC2016 # JavaScript, not the shell's
  node -e '
    fetch(new URL("/v1/models", process.argv[1]), { headers: { authorization: `Bearer ${require("fs").readFileSync(process.argv[2], "utf8").trim()}` } })
      .then((r) => { console.log(`${process.argv[1]} answered ${r.status}`); process.exit(r.ok ? 0 : 1) })
      .catch((e) => { console.log(`${process.argv[1]}: ${e.cause?.message ?? e.message}`); process.exit(1) })
  ' "$FIELDBOOK_TEST_SERVER" "$FIELDBOOK_TEST_TOKEN_FILE"
}

printf 'ci-local: logs in %s%s\n' "$RUN" "$([ "$offline" = 1 ] && echo ', offline')"

job checks
step node check_node
[ "$install" = 1 ] && step install npm ci --ignore-scripts --no-audit --no-fund
step typecheck npm run typecheck
step lint npm run lint
step lint-sh check_shellcheck
step unit npm test
step artifacts npm run release:artifacts

job panel
step playwright env CI=1 npm run test:panel --workspace extension

if [ "$heavy" = 1 ]; then
  job integration
  server_ok=1
  if [ -z "${FIELDBOOK_TEST_SERVER:-}" ] || [ -z "${FIELDBOOK_TEST_TOKEN_FILE:-}" ]; then
    refuse server 'set FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE (Outcrop dev stack: test/README.md)'
    server_ok=0
  else
    step server server_answers || server_ok=0
  fi
  if [ -z "${FIELDBOOK_DSH_ROOT:-}" ]; then
    if step dsh install_dsh; then
      FIELDBOOK_DSH_ROOT=$RUN/dsh
      export FIELDBOOK_DSH_ROOT
    fi
  fi
  if [ -n "${FIELDBOOK_DSH_ROOT:-}" ] && [ "$server_ok" = 1 ]; then
    step tests npm run test:integration
  else
    refuse tests 'no dsh or no server'
  fi

  job privacy
  if ! command -v strace > /dev/null 2>&1; then
    refuse tests 'strace is not installed (CI installs it: apt-get install strace)'
  elif [ -n "${FIELDBOOK_DSH_ROOT:-}" ] && [ "$server_ok" = 1 ]; then
    step tests privacy_test
  else
    refuse tests 'no dsh or no server'
  fi

  job dsh-install-compare
  if [ "$offline" = 1 ]; then
    refuse tests 'npm_config_offline=true forbids the downloads it compares'
  else
    # FIELDBOOK_TARBALL_TARGETS: the pin checked for every system too, as CI's Ubuntu leg does (the pin gate).
    step tests env FIELDBOOK_TARBALL_COMPARE="$RUN/compare" FIELDBOOK_TARBALL_TARGETS="$RUN/targets" npx vitest run --config test/vitest.integration.config.ts setup/cli/test/integration/tarball-install.test.ts
  fi

  job vscode
  version=${FIELDBOOK_VSCODE_VERSION:-1.106.3}
  if ! command -v xvfb-run > /dev/null 2>&1; then
    refuse tests 'xvfb-run is not installed (it keeps VS Code off the display)'
  elif [ "$offline" = 1 ] && [ ! -x "extension/.vscode-test/vscode-linux-x64-$version/code" ]; then
    refuse tests "VS Code $version is not in extension/.vscode-test/ and npm_config_offline=true forbids the download"
  else
    # the gateway suite runs when the three variables are set, as in the integration job
    [ "${server_ok:-0}" = 1 ] || unset FIELDBOOK_TEST_SERVER
    step tests xvfb-run -a npm run test:vscode --workspace extension
  fi
fi

printf '\n%-12s %-12s %-5s %6s  %s\n' JOB STEP STATUS SECONDS NOTE
while IFS="$(printf '\t')" read -r j s st sec n; do
  printf '%-12s %-12s %-5s %6s  %s\n' "$j" "$s" "$st" "$sec" "$n"
done < "$SUMMARY"
[ "$heavy" = 1 ] || printf '(the heavy jobs, integration, privacy, dsh-install-compare and vscode, run with --heavy)\n'

if [ "$failed" = 0 ] && [ "$keep" = 0 ]; then
  rm -rf "$RUN"
else
  printf 'logs kept in %s\n' "$RUN"
fi
exit "$failed"
