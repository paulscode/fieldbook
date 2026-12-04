# The VS Code extension

A chat panel in the secondary side bar that drives the DeepSeek Harness installed by `setup/`, in the folder open in
VS Code (one chosen among several in a multi-root workspace). It reopens the session the folder last had, in any
window.

**Status:** the MVP, and the first of the daily-driver features (PLAN Phase 4): the sessions list, plan mode with
its review, questions, and messages that wait. Not released yet.

What it holds to, where the code does it:

- An approval that leaves the sandbox, or changes a file other programs run (`.git`, `.vscode`, `.envrc`, …), is
  allowed only in VS Code's own dialog, which shows the host's copy of the call (`approvals/confirm.ts`); the panel's
  button only asks for it. The host takes only the modes it offers, Full access only behind its setting and that
  dialog, and only the chips it offered, for files really inside the folder.
- The page has no connection of its own and draws no picture; a link has no address it could follow by itself: the
  host opens a web link only after VS Code's dialog has shown its whole address, and a file only inside the folder.
- The server is asked straight, never through VS Code's proxy (`outcrop/direct.ts`).
- A plan's review is answered with the host's own copy of dsh's request: the labels dsh takes, and the plan a new
  session starts from, never what the page drew. Deleting a session is asked in VS Code's own dialog, and deletes
  only what is named as dsh names a session's, in Fieldbook's own dsh home: its folder and its projection cache.

## Sessions, plans, waiting messages

- **The list** (the view's ≡ button, a click on the title, or "Fieldbook: Show Sessions", VS Code's own picker):
  this folder's sessions or every folder's, newest first, each with where it stands (running, needs you, finished,
  failed) and an unread mark when it changed since it was last open here; a subagent's session inside the one that
  started it. Sessions are found by title in the page, and by their own words through dsh's search (at most 20, and
  the list says when dsh found more). Each can be renamed, branched (from its last turn, or from the end of any turn
  of the open session), exported as Markdown into a new editor (built from its whole history, the model's thinking
  left out, and every text not Fieldbook's own in a fenced block or escaped, so that VS Code's preview loads no
  picture and draws no HTML from it), archived and restored (dsh's own archive: an archived session does not run, so
  it is restored before it opens), and deleted. "Fieldbook: Reopen Last Session" opens the one this window had before.
- **Delete:** dsh never deletes a session. Fieldbook, once its dialog has said so, stops the session and archives it,
  then deletes its folder and its projection cache (and its subagents') in its dsh home. dsh keeps the session's ID in
  its archived set, and what it read of it in memory until it next starts (it would still list it and find its
  words): every window hides it, and refuses anything asked of it, until then; a window reads what others deleted
  each time it acts on a session, and reads its list again when the panel is shown. Long command outputs the agent
  set aside in the temporary folder stay until it clears them. A session open in a window when another archives it is
  left, with Restore offered, at the next message or when the panel is shown again.
- **Another folder's session** opens in a new window on that folder, once VS Code's own dialog has named it.
- **Not in the list's lines:** a session's count of turns and files changed (PLAN §4.8's "9 turns · 3 files
  changed"). dsh's session list carries neither, and working them out means reading each session's whole history.
- **History** is paged as the conversation is scrolled up, a page at a time, each beginning where a turn does; the
  place read stays where it was. A turn that ran while no window watched is drawn whole when the session opens.
- **Plan** is a mode: a session started in it plans from its first step. Its plan card shows every link's target and
  every reference definition, which Markdown would hide, and opens as a document of its own. It is answered with "Do
  it in a new session" (this session stays in plan mode, and a new one in the mode new sessions get starts from the
  plan, quoted as the agent's under one line of Fieldbook's own, never as the person's words), "Do it here" (said
  with what the server's re-read of the conversation costs; the plan is approved first, and the mode changes only
  once it was), or "Keep planning", with words for the agent. Switching a session into Plan, or out of it, says that
  cost first.
- **Messages that wait** for the turn to end can be changed, taken back, or steered into the running turn; words
  typed into one the agent takes meanwhile go to the message box. "Fieldbook: Steer" sends what the box holds into
  the running turn.
  Questions take several answers at once, words of one's own, or none (declined); dsh's questions do not time out
  as Fieldbook configures it.

## How it is built

```
src/shared/           what the host and the panel both import
  model.ts            what the panel draws: PanelState, the Conversation and its items
  bridge.ts           what crosses: the state, patches, intents; diffState and applyPatches
  text.ts             naming the characters that can make a command look other than it is
  sessions.ts         what the sessions list's search box matches
src/host/             the extension host (Node)
  extension.ts        activation, commands, the status bar, the view
  host.ts             FieldbookHost: everything below put together, without VS Code
  vscode-environment.ts, settings.ts   what only VS Code does for it, and its settings
  install/            install.json and the dsh versions this build supports (from pin/)
  backend/            AgentBackend (the one interface), the connection to the shared agent, the gateway adapter
  sessions/           the projector (events and stream to the conversation), the open session, prompts and chips;
                      the sessions list (list.ts), the sessions seen (seen.ts), the Markdown export (export.ts)
  outcrop/            /health and the status endpoint, asked straight (no proxy); the status line's phases
  approvals/          VS Code's dialog before an approval, protected files, which changed files a command runs
  paths.ts            what is inside the folder, by name and by real path
  panel/              the page and its security policy, the bridge's host end, blockers in plain words
src/webview/          the panel (React): its bridge end, the cards, the status line and its live regions, the message
                      box and the row under it, the sessions list (Sessions.tsx), sanitized Markdown; view.ts works
                      out rows, diffs and words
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
