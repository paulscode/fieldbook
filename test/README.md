# Tests

`npm test` runs the unit tests: no network, no dsh, nothing outside the temporary folder.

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

The extension's own tests in VS Code (`extension/test/vscode`) need neither dsh nor a server: `xvfb-run -a npm run
test:vscode --workspace extension` downloads VS Code into `extension/.vscode-test/` and runs it with a throwaway
profile, extensions folder and workspace, under `xvfb-run` so that no window opens on the display.

`FIELDBOOK_RECORDINGS` is read by `npm test` itself: folders (separated by `:`) of recorded dsh sessions, every one of
which the extension's projector must read without an error (`extension/test/fixtures/README.md`). Without it that
test is skipped; the recordings in the repository are always tested.

`FIELDBOOK_RECORD_FIXTURES=1` with the integration tests makes the extension's contract test write the recording it
makes of a second window joining an answer being written (`extension/test/fixtures/joined-mid-answer.frames.jsonl`).

`TMPDIR` must be a folder outside `/tmp`. The test homes and their projects go there, Fieldbook opens no
session in `/tmp`, and dsh's sandbox shows commands an empty `/tmp`. The sandbox tests, and the session-folder
test with bind mounts, also need a `bwrap` that can make its namespaces here. Some agent tests link dsh's install
into their home (`cp -al`), so `TMPDIR` must be on the same file system as `FIELDBOOK_DSH_ROOT`.

The tests start `dsh web` processes and agent supervisors, each with a throwaway home in the temporary
folder, and stop them when they end.

To write expected output again after a change that is meant: `FIELDBOOK_UPDATE_GOLDEN=1 npm test` (the
generated patch and sandbox script) and `FIELDBOOK_UPDATE_FIXTURE=1` with the integration tests (the dump
fixtures).
