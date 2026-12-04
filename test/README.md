# Tests

`npm test` runs the unit tests: no network, no dsh, nothing outside the temporary folder. The checkpoint tests run this
computer's `git` (2.25 or newer) on folders they make there.

`test/vm/run.sh` is the clean-machine test: it installs Fieldbook from the release bundle on a fresh virtual machine of
one distribution, uses it and removes it (`test/vm/README.md`; what it found is in `test/vm/RESULTS.md`).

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

To write expected output again after a change that is meant: `FIELDBOOK_UPDATE_GOLDEN=1 npm test` (the
generated patch and sandbox script) and `FIELDBOOK_UPDATE_FIXTURE=1` with the integration tests (the dump
fixtures).

## CI

`.github/workflows/ci.yml` runs on GitHub Actions; `scripts/ci-local.sh` runs the same jobs, with the same commands,
on this computer, for when GitHub's minutes run out. No job uses a secret.

| Job | What it runs | On GitHub | Locally |
| --- | --- | --- | --- |
| `checks` | The pinned Node (its archive checked against `pin/pin.json`), `npm ci --ignore-scripts`, `npm run typecheck`, `npm run lint`, `npm run lint:sh` (shellcheck 0.11.0, checked against its SHA-256), `npm test`, `npm run build:setup` twice with the two bundles compared byte for byte, `npm run package --workspace extension` (the `.vsix`, kept 5 days as an artifact) | every push, and pull requests from forks | `scripts/ci-local.sh` |
| `panel` | `npm run test:panel --workspace extension`: Playwright, Chromium only | the same | the same |
| `integration` | The pinned dsh installed as setup installs it (`npm ci --ignore-scripts` of `pin/` into a folder), Outcrop's dev stack (`console/dev.py --no-traffic --fast --profile m6000-32g`, from a pinned commit of `paulscode/outcrop`) with its `laptop` token, bwrap with user namespaces allowed, then `npm run test:integration`; with `vscode`, VS Code's tests too, the gateway suite among them | on request | `scripts/ci-local.sh --heavy` |
| `vscode` | `xvfb-run -a npm run test:vscode --workspace extension`: the suite with stand-ins (the gateway suite needs the dev stack, so it runs in `integration` when both are asked for) | on request | the same |
| clean machine | `test/vm/run.sh` | never: its virtual machines need KVM, which GitHub's runners do not offer | by hand, as above |

### Running the heavy jobs on GitHub

- **Actions → ci → Run workflow**, on a branch: tick the jobs (`light`, `integration`, `vscode`) and, if need be, give
  another Outcrop commit (`outcrop_ref`). Or `gh workflow run ci --ref BRANCH -f integration=true -f vscode=true`.
- **The label `heavy-ci` on a pull request**: `integration` runs, with VS Code's tests in it, when the label is added
  and again on each new commit while it stays. Remove the label to stop.

### Running them locally

```sh
scripts/ci-local.sh            # checks and panel
scripts/ci-local.sh --heavy    # and integration and vscode
```

It runs with the Node first on `PATH`, which must be the pinned one, and the variables above; for `--heavy`, `TMPDIR`
outside `/tmp`, `FIELDBOOK_TEST_SERVER` and `FIELDBOOK_TEST_TOKEN_FILE` (it starts no server: start Outcrop's dev stack
yourself, `cd console && uv run python dev.py --no-traffic --fast`), and `FIELDBOOK_DSH_ROOT` if the pinned
dsh is installed already (without it, the pin is installed into a folder of the run). With `npm_config_offline=true`
nothing is downloaded: npm works from `npm_config_cache`, Playwright's Chromium must be in `PLAYWRIGHT_BROWSERS_PATH`
already, and VS Code in `extension/.vscode-test/`, or that step fails and says why.

`--no-install` skips `npm ci`; `--keep` keeps the folder of logs, which is otherwise deleted when every step passed.
Each step's output goes to its log there, and a failed step's last lines are shown. It ends with a table of the steps
(job, step, `ok` or `FAIL`, seconds, and how many test suites skipped themselves), and exits with 1 if any step
failed.
