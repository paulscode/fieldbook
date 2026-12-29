# Tests

## The layers, and where each runs

Every layer of the plan's testing (PLAN §7), what it is here, and where it runs: on every push (the light CI jobs), on
request (the heavy ones, below), or by hand.

| Layer | What and where | On GitHub | Locally |
| --- | --- | --- | --- |
| Unit | `npm test`: the projector against recorded sessions, the patch and sandbox script against golden files, the lockdown check against dumps, rules, sizes, the privacy test's rules (`shared/test/connection-trace.test.ts`), the evaluation's checks against their reference solutions (`test/eval/tasks.test.ts`) | `checks`, every push | `scripts/ci-local.sh` |
| Contract | The adapter against the pinned dsh and Outcrop's dev stack: `extension/test/integration/backend.test.ts`, `sessions.test.ts`, the daily features' `agent-suite.ts` suites, and `shared/test/integration/gateway.test.ts`, `lockdown.running.test.ts` | `integration`, on request | `--heavy` |
| Privacy | A scripted session under `strace -f`: every address the agent and all it starts give the kernel must be the test server's, or their own (`shared/test/integration/privacy.test.ts`) | `privacy`, on request | `--heavy` |
| Setup | From the release bundle on this computer (`setup/cli/test/integration/setup.test.ts`), and on a clean virtual machine of each distribution, install, again (nothing changed), doctor, a task, uninstall (nothing left): `test/vm/run.sh`; on a Mac, the same on the runner itself in a home of its own, with a command in macOS's sandbox through the installed agent: `test/macos/run.sh`; on Windows, the same with the sandbox's accounts, group and network filters made and taken away, against a stand-in for Outcrop (`test/windows/run.ps1`, `test/windows/fake-outcrop.mjs`) | `integration`; `setup-matrix` (KVM), on request; `macos`, `windows` and `windows-install-only`, on main's pushes, a release, Run workflow, and a branch's push that changed more than docs and the like (`changes`) | by hand (`test/vm/README.md`) |
| Sandbox | The sandbox script under the real bwrap, every escape tried in review among its tests (below): `shared/test/integration/sandbox-runner.test.ts`, `network.test.ts`, `netns.test.ts`, `session-folder.test.ts` | `integration`, on request | `--heavy` |
| Installer | The pin installed by npm ci and by Fieldbook's own installer, the trees compared (`setup/cli/test/integration/tarball-install.test.ts`); the installer's own unit tests are in `npm test` (`setup/cli/test/tarball-install.test.ts`) | `dsh-install-compare` (Ubuntu and Windows), with the end-to-end tests of setup and in the pin's gate | `--heavy` |
| Panel | Every state from a scripted host, screenshots, axe: `npm run test:panel --workspace extension` | `panel`, every push | `scripts/ci-local.sh` |
| Extension | VS Code with stand-ins, and the gateway suite with the dev stack: `extension/test/vscode` | `vscode`, or in `integration`, on request | `--heavy` |
| Scripts | shellcheck 0.11.0 on `setup.sh`, `ci-local.sh`, `test/vm/run.sh`, `test/vm/image.sh`, `test/macos/run.sh` (`npm run lint:sh`); `setup/cli/test/bootstrap.test.ts` runs setup.sh by its own `#!/bin/sh`, or by the shell `FIELDBOOK_TEST_SH` names (`dash`, `bash`, `busybox sh`) | `checks`, every push | `scripts/ci-local.sh` |
| Agent | The shared agent: two clients at once, found by a second, restarted after dsh is killed, stopping when idle, surviving a client leaving (`shared/test/integration/agent.test.ts`, `extension/test/integration/agent.test.ts`) | `integration`, on request | `--heavy` |
| Tasks | Real coding tasks through the pinned dsh against a real server (`test/eval/README.md`); results in `internal_docs/` | never: it needs a real server | by hand, before a release and when the pin or a preset changes |

The arm64 job runs the checks that need no server (type check, unit tests, the setup bundle) on GitHub's arm64
runner, on request. The clean-machine test on arm64 stays by hand (`test/vm/run.sh --arch aarch64`, emulated): GitHub's
arm64 runners have no KVM.

### The gate for moving the dsh pin

A change to `pin/` (another dsh) must pass the contract tests and the privacy test before it is merged: the contract
tests show that every event and call the extension relies on is still there, and the privacy test that the new dsh
reaches nothing but the server. It must also show that Fieldbook's own installer still makes the tree npm ci makes
from the new lockfile (`dsh-install-compare`: both installs from nothing, on Ubuntu and Windows, every path, SHA-256,
link and Linux mode compared; `setup/cli/test/integration/tarball-install.test.ts`, which needs
`FIELDBOOK_TARBALL_COMPARE`, a folder to work in). On GitHub, **Run workflow** with `dsh_pin_gate` runs all three (the
`integration`, `privacy` and `dsh-install-compare` jobs), whatever else is ticked; locally, `scripts/ci-local.sh
--heavy` runs them (the comparison on Linux only). The lockdown dump tests
(`lockdown.dump.test.ts`, in `integration`) and the evaluation (`test/eval`) belong with them for a new pin too.

### The sandbox's escapes, each a test

Each escape tried in a review, and the test that keeps it closed (in `shared/test/integration/sandbox-runner.test.ts`
unless named). They run wherever bwrap can make its namespaces: a computer of ours, and the `integration` job, which
lifts Ubuntu 24.04's AppArmor restriction for it. Not in an ordinary container, which cannot make them.

| Escape | Test | Needs |
| --- | --- | --- |
| `systemd-run --user`, to run a command outside | "neither setting lets a command ask the user's systemd…", and the per-site and every-site test of the user's systemd, bus and resolver | a user systemd (a desktop session; the `integration` job starts one with `loginctl enable-linger`); skipped without |
| The session bus | `/run` empty, its socket among those checked, `DBUS_SESSION_BUS_ADDRESS` removed; a bus on an abstract socket, as the abstract socket test | — |
| A DNS lookup through systemd-resolved | ask: no `io.systemd.Resolve`, `getent` fails; allow: through the system's resolver; per-site and every-site: neither the system's resolver nor a command's own | the stub resolver for the allow test |
| The Docker socket | `/run/docker.sock` among the service sockets, and Docker Desktop's in the home, `/dev/null` in the sandbox | — |
| X11 | `/tmp` empty, `.X11-unix` with it; its abstract socket out of reach unless "Allowed" (which says so) | — |
| tmux | a server where tmux puts its socket (`/tmp/tmux-UID/`), out of reach with `$TMUX` naming it | — |
| The removed variables | the desktop's and the agents' variables, and `NODE_EXTRA_CA_CERTS`, not there | — |
| A write to `.git/config` and `.vscode/` | the git repository tests (`.git/config`, hooks, `commondir`, moving `.git` aside, a worktree's `.git`), VS Code's, direnv's, the dev containers' and husky's files, links at protected names | git |
| A new `.git` in the project (a folder, a `.git` file, one moved into the name, in any case, under a folder made unwritable or unreadable), a folder made to look like a git directory, a nested repository's config changed: the person's git would run what they name | moved aside while commands may run: `shared/test/integration/nested-git.test.ts` (with the watch off, the person's git runs what each names); on macOS, a new `.git` refused by the profile (`seatbelt.test.ts`), and the rest moved through macOS's handle-relative calls (`*at` relative to held folders: the entry looked at, renamed and checked in the held folder, modes given back through held descriptors) with one watch of the tree (`shared/test/nested-git-held.test.ts`, with `shared/test/held/held.test.ts` for the calls; also run on Linux with its `*at` calls); on Windows, moved through Windows' handle-relative calls with one watch of the tree (`shared/test/nested-git-held.test.ts`) and planted by a command through the installed agent (`test/windows/run.ps1`) | git |
| The token and the run folder | none of Fieldbook's files there, `agent.json` of the run folder among them; a runtime folder's run folder under `/run`, which is empty | — |
| Inherited descriptors | the command gets none of the script's, keeps dsh's on 7; the forwarder neither | — |
| The hidden sockets' list | the list is read as each command starts, and nothing runs without it | — |
| `NODE_EXTRA_CA_CERTS` | removed in the sandbox (above), and the golden scripts (`shared/test/sandbox-runner.test.ts`); never in dsh's environment, nor seen by a command outside the sandbox (`server-ca.test.ts`) | — |

Only on a virtual machine: the stock Ubuntu 24.04 restriction, detected and explained by setup, and the sandbox as a
real install of the bundle makes it (`test/vm/run.sh --expect-sandbox apparmor`, and `--fix-sandbox --expect-sandbox
works`; the `setup-matrix` job's two Ubuntu 24.04 runs). A CI runner's own Ubuntu 24.04 is changed by the jobs
before the tests, so it cannot show the stock case.

## The unit tests

`npm test` runs the unit tests: no network, no dsh, nothing outside the temporary folder. The checkpoint tests run this
computer's `git` (2.25 or newer) on folders they make there.

`test/vm/run.sh` is the clean-machine test: it installs Fieldbook from the release bundle on a fresh virtual machine of
one distribution, uses it and removes it (`test/vm/README.md`; what it found is in `test/vm/RESULTS.md`).

## The integration tests

`npm run test:integration` runs the integration tests (`test/vitest.integration.config.ts`, every
`test/integration/` folder) against real programs on this computer. Each suite needs some of the variables
below; without them it is skipped and says why.

| Variable | What it is | Used by |
| --- | --- | --- |
| `FIELDBOOK_DSH_ROOT` | The folder the pinned dsh is installed in: `npm ci --ignore-scripts` of `pin/package.json` and `pin/package-lock.json` | every suite that runs dsh |
| `FIELDBOOK_TEST_SERVER` | An Outcrop server to talk to, for example Outcrop's dev stack at `http://127.0.0.1:18188`, whose fake engine follows the tool calls a prompt scripts (`[[call <tool> <json>]]`) | the agent, the gateway, the Outcrop client, `fieldbook run`, the running lockdown check; the sandbox tests, for one request from inside the sandbox |
| `FIELDBOOK_TEST_TOKEN_FILE` | A file holding a token for that server, mode 0600. It is read by path, copied into throwaway dsh homes and never printed | the same, but the sandbox tests |
| `FIELDBOOK_TEST_NODE_ARCHIVE` | The pinned Node's archive for this computer (`node-v<version>-linux-x64.tar.xz`), checked against `pin/pin.json`; beside the Node that runs the tests, when that is the pinned one unpacked, if unset. Put where a download would have left it, so that nothing is downloaded | `setup.test.ts` (setup from the bundle) |
| `FIELDBOOK_TEST_OUTCROP` | A program that runs Outcrop's `outcrop` command for the test server (its state), for `outcrop pair open`, `close`, `approve` and `reject`. With a test server that can pair and offers HTTPS with its own certificate authority (Outcrop's dev stack with an HTTPS port), setup's pairing runs: closed, rejected, approved and moved to HTTPS, a task through the agent over it, the check refusing a changed authority, a pasted token with `--ca-sha256`. Without one, the runs that give a token use `--http` where the server offers HTTPS | `setup.test.ts` |
| `npm_config_cache` | npm's cache, holding the pin's packages (one `npm ci` of the pin with it fills it): setup's npm installs DeepSeek Harness from it, offline | `setup.test.ts` |
| `FIELDBOOK_DSH_RUN_DIR` | Optional: an empty folder for the dump test's dsh to start in; a new one in the temporary folder when unset. Never this repository: dsh reads a `.env` in the folder it starts in | `lockdown.dump.test.ts` |

The chat and web search tests (`shared/test/integration/chat.test.ts`, `web-search.test.ts`) put a proxy of their own
between dsh and the test server (`model-proxy.ts`), which config.json names as the server: it records the model's
requests, answers Outcrop's MCP endpoint itself as a stand-in for its web tools (the dev stack's token has no `web`
scope, so its own endpoint refuses it, which one test also shows), and, for the chat, answers the model's request
itself with a call to a tool, which the dev stack's fake engine never makes for a tool it is not offered.
`server-ca.test.ts` has the same proxy serve HTTPS, with a certificate signed by an authority the test makes with
openssl, which config.json names as the server's own: dsh trusts it only through Fieldbook's guard. A turn, the web
tools at dsh's start (with no refused handshake) and a subagent's requests work over it; a Node program the agent runs
outside the sandbox has no `NODE_EXTRA_CA_CERTS` and does not trust it; and a guard that finds another certificate
than the one named stops dsh's start.

The extension's own tests in VS Code (`extension/test/vscode`) need neither dsh nor a server: `xvfb-run -a npm run
test:vscode --workspace extension` downloads VS Code into `extension/.vscode-test/` and runs it with a throwaway
profile, extensions folder and workspace, under `xvfb-run` so that no window opens on the display: once with one
folder, and once more with a `.code-workspace` of two (`roots-suite.ts`).

`FIELDBOOK_RECORDINGS` is read by `npm test` itself: folders (separated by `:`) of recorded dsh sessions, every one of
which the extension's projector must read without an error (`extension/test/fixtures/README.md`). Without it that
test is skipped; the recordings in the repository are always tested.

`FIELDBOOK_RECORD_FIXTURES=1` with the integration tests makes the extension's contract test write the recording it
makes of a second window joining an answer being written (`extension/test/fixtures/joined-mid-answer.frames.jsonl`).

For the integration tests, `TMPDIR` must be a folder outside `/tmp`. The test homes and their projects go there,
Fieldbook opens no session in `/tmp`, and dsh's sandbox shows commands an empty `/tmp`. `npm test` takes any `TMPDIR`:
where it is `/tmp` (the default, and on CI), the unit tests that need their folders elsewhere make them in
`out/test-tmp/` in the repository (`shared/test/test-folder.ts`), and the session-folder tests of the project dsh
takes, which must not be in a git repository, are skipped. The sandbox tests, and the session-folder
test with bind mounts, also need a `bwrap` that can make its namespaces here. Some agent tests link dsh's install
into their home (`cp -al`), so `TMPDIR` must be on the same file system as `FIELDBOOK_DSH_ROOT`.

The tests start `dsh web` processes and agent supervisors, each with a throwaway home in the temporary
folder, and stop them when they end.

The privacy test needs `strace` (it traces its own children, which needs no privilege where Yama's ptrace scope is 0
or 1) and a bwrap that can make its sandbox; it is skipped without them, and the `privacy` CI job and
`scripts/ci-local.sh --heavy` fail rather than let it skip. It allows the test server's address, the traced processes'
own ports and sockets, Unix sockets in the test's folder, the kernel's netlink, and a short list of this computer's
own Unix sockets, each with its reason (`shared/test/integration/connection-trace.ts`): the user's systemd, which dsh
asks for a scope per command; the name service cache and the session bus, only where the connection fails; systemd's
user database; the proxy's socket inside the sandbox. Each process is placed in its network namespace (from the
`clone` that made it), so a loopback port of the sandbox's is not taken for this computer's. It also refuses
anything sent that asks systemd to start a unit other than a scope, `systemd-run` without `--user --scope`,
`systemctl` that changes something, D-Bus client programs, and an io_uring ring set up by anything but Node. When it
fails, the whole trace is kept as `privacy-trace-PID.txt` in the temporary folder (and as the job's artifact).

To write expected output again after a change that is meant: `FIELDBOOK_UPDATE_GOLDEN=1 npm test` (the
generated patch and sandbox script) and `FIELDBOOK_UPDATE_FIXTURE=1` with the integration tests (the dump
fixtures).

## CI

`.github/workflows/ci.yml` runs on GitHub Actions; `scripts/ci-local.sh` runs the same jobs, with the same commands,
on this computer, for when GitHub's minutes run out. No job uses a secret. `.github/workflows/release.yml` calls it as a
release's gate (`RELEASING.md`): a tag `v*` runs it there, not by itself.

| Job | What it runs | On GitHub | Locally |
| --- | --- | --- | --- |
| `checks` | The pinned Node (its archive checked against `pin/pin.json`), `npm ci --ignore-scripts`, `npm run typecheck`, `npm run lint`, `npm run lint:sh` (shellcheck 0.11.0, checked against its SHA-256), `npm test`, `npm run release:artifacts` (the setup bundle and the `.vsix`, each built twice and compared byte for byte, and their `SHA256SUMS`, kept 5 days as an artifact) | every push, and pull requests from forks | `scripts/ci-local.sh` |
| `panel` | `npm run test:panel --workspace extension`: Playwright, Chromium only | the same | the same |
| `integration` | The pinned dsh installed as setup installs it (`npm ci --ignore-scripts` of `pin/` into a folder), Outcrop's dev stack (`console/dev.py --no-traffic --fast --profile m6000-32g`, from a pinned commit of `paulscode/outcrop`; `.github/actions/outcrop-dev-stack`) with its `laptop` token, bwrap with user namespaces allowed, the user's own systemd (`loginctl enable-linger`), then `npm run test:integration`; with `vscode`, VS Code's tests too, the gateway suite among them | on request | `scripts/ci-local.sh --heavy` |
| `privacy` | strace and bwrap, the pinned dsh and the dev stack as above, then `privacy.test.ts` alone, which must not skip itself; the trace kept as an artifact when it fails | on request | the same |
| `vscode` | `xvfb-run -a npm run test:vscode --workspace extension`: the suite with stand-ins (the gateway suite needs the dev stack, so it runs in `integration` when both are asked for) | on request | the same |
| `setup-matrix` | For each of Ubuntu 24.04 (as it comes, and with `--fix-sandbox`), Ubuntu 22.04, Debian 12 and 13, Fedora 45: KVM opened to the runner's user, QEMU, the release bundle built, the image fetched and checked against its pinned checksum (`test/vm/image.sh`; cached by it), the dev stack, then `test/vm/run.sh` against it at `10.0.2.2` with 4 GB and 2 processors; its logs kept as an artifact | on request, and a release | by hand (`test/vm/README.md`) |
| `arm64` | On `ubuntu-24.04-arm`: the pinned Node for linux-arm64, `npm ci`, type check, unit tests, the setup bundle | on request | — |
| `macos` | On `macos-latest`: the pinned Node for macOS, `npm ci`, type check, the macOS sandbox script's tests and the setup check of it, then `shared/test/integration/seatbelt.test.ts`: Fieldbook's profile enforced by the real `sandbox-exec` (writes outside the project, Fieldbook's folders, the protected project files, the network in each setting, Unix sockets, launchd, Apple Events). `FIELDBOOK_REQUIRE_SEATBELT=1` makes those tests fail rather than skip without `sandbox-exec`. Then the lists of Node's files for macOS checked against the pin (`scripts/pin-node-files.mjs --check`), setup.sh's tests with macOS's own tools (`bootstrap.test.ts`), the leftover processes found by ps (`processes.test.ts`), and setup end to end on the runner against Outcrop's dev stack (`test/macos/run.sh`: setup.sh downloads the pinned Node and npm installs DeepSeek Harness; doctor; a command in the sandbox through the installed agent; setup again; uninstall, the home as it was; then setup.sh --install-only, doctor saying it is not connected, and uninstall without --clean, the home as it was), its logs kept as an artifact; that end to end part only where `changes` says. Last, an experiment that fails nothing: `scripts/macos-trustd-experiment.mjs`, HTTPS from Apple's curl and git through a proxy in the profile with trustd out of reach and allowed, its table in the job's summary | every push, pull requests from forks, and on request | — (needs macOS) |
| `windows` | On `windows-latest` (an administrator, UAC off): the pinned Node for Windows, `npm ci`, type check, Windows' own unit tests (`windows-*.test.ts`), the lists of Node's files for Windows (`scripts/pin-node-files.mjs --check`), undo's and attaching's handle-relative calls with koffi and the swap race (`test/windows/held/held.mjs`), the watch for a planted repository through them (`nested-git-held.test.ts`) and processes told apart through Windows' calls (`windows-processes.test.ts`), then setup end to end (`test/windows/run.ps1`): setup.ps1 with Windows PowerShell 5.1 against `test/windows/fake-outcrop.mjs` (Outcrop's dev stack does not run on Windows), the sandbox's accounts, group and network filters made; doctor (which runs one command through the installed runner); with this logon session's own window station taken first, as Chromium's sandbox takes it where VS Code or Edge runs, and its DACL checked to have no entry for the sandbox (`test/windows/runner/hold-station.mjs`; WINDOWS-W1d), a PowerShell command through the installed agent as `fieldbook-sandbox` (writes in the project, refused outside, install.json and the token unreadable, no direct connection, the proxy reached); a command planting `sub\.git` and a folder shaped like a git directory (both moved aside, the supervisor's log says so), and no note of a command the runner failed; the supervisor ended hard, and the dsh it left (or a stand-in recorded in its place, where Windows ended the dsh with it) stopped by the next one; setup again (nothing changed); uninstall, with the accounts, group, record, filters, folder, PATH entry and the project's permissions checked as before. Two runners at once, each with its own setup and uninstall (a matrix, `matrix.part`): `run.ps1 -Part live` (the commands through the sandbox, the W6 escapes, files moved out of a project T1 to T4 (T4: moved out while idle and during a turn, refused to the next session; deletes renew nothing), the planted repository, setup again) and `run.ps1 -Part renewal` (a folder's generations over time: a command outliving its session, a move out while idle, an endless command, the setting `stopOlderCommandsOnNewSession`, a tool call past its time limit, the supervisor ended hard); the waits for the supervisor's timers are shortened in those two (`FIELDBOOK_WINDOWS_SHORTER_TIMERS`, which can only shorten them); a release's run does every step on one runner (`-Part all -RealTimers`: the real two-minute backoff between renewals for moves out and 30 s look at held generations). Where `changes` says the end-to-end tests do not run, only the live leg's runner is used. Only where `changes` says, the rest always; the unit and native tests run in the live leg. Defender is first told to leave the job's folders alone (`.github/actions/windows-runner`, CI only). A push needs it (since it was green twice: DECISIONS-AUTONOMOUS, W5a) | every push, pull requests from forks, and on request | — (needs Windows) |
| `windows-install-only` | On its own `windows-latest`, at the same time as `windows`: `run.ps1 -Part install-only`, setup.ps1 --install-only (the sandbox set up, never connected), doctor saying it is not connected, and uninstall without --clean, leaving nothing. Each Windows install takes 6 to 9 minutes, nearly all npm writing 39,000 files to C: (the Fieldbook folder is in the profile, on C:; the same npm ci took a minute on D: when it wrote 95,000), and its uninstall under a minute and a half, so each part installs on a runner of its own | where `changes` says (main's pushes, Run workflow with `windows`, a branch that changed more than the safe paths); not in a release's run, where `windows` runs every step itself (`-Part all`: the install alone again after a full uninstall, on one runner) | — |
| `changes` | On Ubuntu, seconds: whether the end-to-end tests of setup run. Always on a push to main, a tag, a release and Run workflow; on another branch's push or a fork's pull request, unless every path the branch changed since it left main (`git diff --no-renames`: a rename counts at both ends) is in the safe list: `docs/`, the top-level `README.md`, `CHANGELOG.md` and `RELEASING.md`, `extension/src/webview/`, `extension/test/`, `extension/media/`, `extension/README.md`, `test/eval/`, `test/vm/`, `test/ci/`, `test/README.md`. Anything else, new or unlisted, runs them | every push, pull requests from forks, Run workflow with `windows` or `macos` | — |
| `vscode-windows` | On `windows-latest`: the extension's suites in VS Code on Windows (`npm run test:vscode --workspace extension`), koffi loaded in VS Code's own extension host (`FIELDBOOK_TEST_KOFFI`, `scripts/test-koffi.mjs`) | every push, pull requests from forks, and Run workflow with `windows` and `vscode` ticked | — |
| `gate` | Last, whatever happened: fails if a job failed or was cancelled, or if one the run needs was skipped (a release's: checks, panel, integration, privacy, setup-matrix, macos, windows, vscode-windows; a push's: checks, panel, changes, macos, windows and vscode-windows; Run workflow's: those ticked, vscode-windows when both windows and vscode are). Where the end-to-end tests of setup are needed (a release, Run workflow, where `changes` says), `windows` and `macos` must each say their end-to-end step ran, and `windows-install-only` is needed too, but in a release's run, where `windows` must say it ran every step; elsewhere their skipping it is by design (`test/ci/workflow.test.ts` runs its script on each case) | always | — |

### Running the heavy jobs on GitHub

- **Actions → ci → Run workflow**, on a branch: tick the jobs (`light`, `integration`, `privacy`, `vscode`,
  `setup_matrix`, `arm64`, `macos`, or `dsh_pin_gate` for the pin's gate) and, if need be, give another Outcrop commit
  (`outcrop_ref`). Or `gh workflow run ci --ref BRANCH -f dsh_pin_gate=true`.
- **The label `heavy-ci` on a pull request**: `integration`, with VS Code's tests in it, and `privacy` run when the
  label is added and again on each new commit while it stays. Remove the label to stop.
- **A release** (a tag `v*`, or Actions → release → Run workflow): `release.yml` calls `ci.yml` with every job but
  `arm64`.

GitHub's ubuntu runners offer KVM to a job that opens `/dev/kvm` to its user, which `setup-matrix` does; it fails at
once, saying so, on a runner without it. The arm64 runners (`ubuntu-24.04-arm`) are free for public repositories;
for a private one they may not be offered on its plan, and the job then waits for a runner that never comes: cancel
it. Each distribution's image is fetched on the runner from the dated build `test/vm/image.sh` pins, and checked
against its pinned checksum. The distributions remove old builds after a while (Ubuntu's serials after some months);
the fetch then fails, saying so, until the pin is moved to a newer build (after a run by hand on it).

Every step runs under bash with `-e` and `-o pipefail` (the workflow's `defaults`), so a failure on the left of a
pipe fails the step. `test/ci/workflow.test.ts`, in `npm test`, holds every step that pipes to it, every action to a
commit, every input an expression names to one declared, and every script to no expression in it (a value comes in
through `env`); and the release workflow to its triggers, its permissions job by job, its draft, and its two publishing
jobs behind the environment `release` and outside a dry run.

### Running them locally

```sh
scripts/ci-local.sh            # checks and panel
scripts/ci-local.sh --heavy    # and integration, privacy and vscode
```

It runs with the Node first on `PATH`, which must be the pinned one, and the variables above; for `--heavy`, `TMPDIR`
outside `/tmp`, `FIELDBOOK_TEST_SERVER` and `FIELDBOOK_TEST_TOKEN_FILE` (it starts no server: start Outcrop's dev stack
yourself, `cd console && uv run python dev.py --no-traffic --fast`), and `FIELDBOOK_DSH_ROOT` if the pinned
dsh is installed already (without it, the pin is installed into a folder of the run); for its privacy job, `strace`
(without it that job fails, saying so). The clean-machine matrix is not among its jobs: run `test/vm/run.sh` by hand
for each distribution (`test/vm/README.md`). With `npm_config_offline=true`
nothing is downloaded: npm works from `npm_config_cache`, Playwright's Chromium must be in `PLAYWRIGHT_BROWSERS_PATH`
already, and VS Code in `extension/.vscode-test/`, or that step fails and says why.

`--no-install` skips `npm ci`; `--keep` keeps the folder of logs, which is otherwise deleted when every step passed.
Each step's output goes to its log there, and a failed step's last lines are shown. It ends with a table of the steps
(job, step, `ok` or `FAIL`, seconds, and how many test suites skipped themselves), and exits with 1 if any step
failed.
