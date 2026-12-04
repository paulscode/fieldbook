# The VS Code extension

A chat panel in the secondary side bar that drives the DeepSeek Harness installed by `setup/`, in the folder open in
VS Code (one chosen among several in a multi-root workspace). It reopens the session the folder last had.

**Status:** the MVP: its host side and its panel. Not released yet.

What it holds to, where the code does it:

- An approval that leaves the sandbox, or changes a file other programs run (`.git`, `.vscode`, `.envrc`, …), is
  allowed only in VS Code's own dialog, which shows the host's copy of the call (`approvals/confirm.ts`); the panel's
  button only asks for it. The host takes only the modes it offers, Full access only behind its setting and that
  dialog, and only the chips it offered, for files really inside the folder.
- The page has no connection of its own and draws no picture; a link has no address it could follow by itself: the
  host opens a web link only after VS Code's dialog has shown its whole address, and a file only inside the folder.
- The server is asked straight, never through VS Code's proxy (`outcrop/direct.ts`).

## How it is built

```
src/shared/           what the host and the panel both import
  model.ts            what the panel draws: PanelState, the Conversation and its items
  bridge.ts           what crosses: the state, patches, intents; diffState and applyPatches
  text.ts             naming the characters that can make a command look other than it is
src/host/             the extension host (Node)
  extension.ts        activation, commands, the status bar, the view
  host.ts             FieldbookHost: everything below put together, without VS Code
  vscode-environment.ts, settings.ts   what only VS Code does for it, and its settings
  install/            install.json and the dsh versions this build supports (from pin/)
  backend/            AgentBackend (the one interface), the connection to the shared agent, the gateway adapter
  sessions/           the projector (events and stream to the conversation), the open session, prompts and chips
  outcrop/            /health and the status endpoint, asked straight (no proxy); the status line's phases
  approvals/          VS Code's dialog before an approval, protected files, which changed files a command runs
  paths.ts            what is inside the folder, by name and by real path
  panel/              the page and its security policy, the bridge's host end, blockers in plain words
src/webview/          the panel (React): its bridge end, the cards, the status line and its live regions, the message
                      box and the row under it, sanitized Markdown; view.ts works out rows, diffs and words
test/unit             pure code, recorded sessions, the host with stand-ins (npm test, from the repository root)
test/webview          the panel's own logic, and its cards drawn by React (to static markup)
test/panel            the panel in headless Chromium with a scripted host: each fixture (a state of every phase,
                      card and blocker, with the status lines phases.ts writes) checked for its words and drawn in
                      three themes at two widths, axe, the keyboard, the live regions, the page's security, and
                      what the model could try through it (npm run test:panel)
test/integration      against the pinned dsh and Outcrop's dev stack (npm run test:integration)
test/vscode           the extension in VS Code itself: with stand-ins, offline; and with the real adapter and agent
test/fixtures         recorded sessions (README.md there says where each comes from)
```

The host holds the state and sends the panel the whole of it when the page says it is ready, then patches, at most
every 40 ms. The panel sends intents and keeps nothing it cannot be sent again: VS Code may destroy the page whenever
it is hidden. Every item of the conversation has an id that the same events always give.

## Commands

From the repository root:

- `npm run build --workspace extension`: `dist/`.
- `npm run package --workspace extension`: `fieldbook-<version>.vsix`, from `dist/` alone, with
  `dist/THIRD_PARTY_LICENSES.txt`: every bundled package with its licence, from the build's metafiles.
- `npm test`: the unit tests, the extension's among them.
- `npm run test:integration`: the integration tests (test/README.md lists what they need).
- `npm run test:panel --workspace extension`: the panel in Playwright's headless Chromium (1.65.0; set
  `PLAYWRIGHT_BROWSERS_PATH` to where its browsers are cached). Screenshots go to `out/panel-test/screenshots/`, or
  to `FIELDBOOK_SCREENSHOTS`.
- `xvfb-run -a npm run test:vscode --workspace extension`: the extension in VS Code 1.106.3 (the oldest it
  supports; `FIELDBOOK_VSCODE_VERSION` names another), downloaded into `.vscode-test/`, with a profile, extensions
  folder and workspace of its own that are removed afterwards. The profile turns off telemetry, updates and
  experiments, and where `unshare` allows it the suite runs in a network namespace with only a loopback. With the
  integration variables set (test/README.md), a second suite drives the real adapter, the pinned dsh and the dev
  stack, outside that namespace.
