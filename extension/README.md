# The VS Code extension

A chat panel in the secondary side bar that drives the DeepSeek Harness installed by `setup/`, in the folder open in
VS Code (one chosen among several in a multi-root workspace). It reopens the session the folder last had, in any
window.

**Status:** the MVP, and of the daily-driver features (PLAN Phase 4): the sessions list, plan mode with its review,
questions, messages that wait, what each turn changed with Review and Undo, chats, web search per folder, the Full
access mode behind its setting, and always-allow rules for edits. Not released yet.

What it holds to, where the code does it:

- An approval that leaves the sandbox, or changes a file other programs run (`.git`, `.vscode`, `.envrc`, …), is
  allowed only in VS Code's own dialog, which shows the host's copy of the call (`approvals/confirm.ts`); the panel's
  button only asks for it. The host takes only the modes it offers, Full access only behind its setting and that
  dialog, and only the chips it offered, for files really inside the folder. An always-allow rule, and web search for a
  folder, are made only in VS Code's own dialog too; the page's buttons only ask for it.
- **Sites, with "Ask per site":** the agent's commands reach the network only through Fieldbook's proxy, which asks
  the first time a session reaches a site, by its name: the name is looked up only once it is allowed, and the card
  says so. The card ("Allow registry.npmjs.org for this session?") is drawn above the status line for a session in
  this window's folder, naming the session when it is not the one shown, with a notice in the other windows; it says
  when the host is on your local network, with its addresses, and that once a site is allowed the session's commands
  can send it anything they can read. "Allow for this session" is allowed only in VS Code's own dialog, made from the
  host's copy of the question (`approvals/sites.ts`); Deny needs none. Answers last until the session is deleted, the
  setting changes, or the agent stops. With no window and no `fieldbook run` following the questions, the agent
  refuses the site after a while, and asks again next time.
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

## Chats, web search, Full access, always-allow rules

- **A chat** ("New Chat" beside "New Session" in the view's title, "start a chat" in an empty session, or
  "Fieldbook: New Chat") is a session of Fieldbook's chat preset, which has no tools at all: the model's requests
  carry no tool, and a call it makes anyway is answered by dsh with "unknown tool" and runs nothing (shown at the pin,
  `shared/test/integration/chat.test.ts`). dsh's own composition gives every session its `working_directory` tool from
  a row of its own; Fieldbook's patch switches that row off and puts the tool in each agent preset instead. A chat has
  no mode (it is made read-only all the same), takes a selection but no file named by its path (it has nothing to read
  it with), and gets no web search. **Explain** (on a selection, from the editor's context menu, or "Fieldbook:
  Explain") opens a new chat with "Explain this code." and that selection, to the character, from a file of this
  folder: not the open file, not the chips the panel offers. Where the server keeps one conversation ready (or does not
  say), a chat begun while another session runs says what it costs that session: a re-read at its next step. What a
  chat's requests still carry is dsh's own context for every session, which no preset can leave out at the pin (it
  comes from dsh's sandbox, approval and working-folder services, which agent sessions need): the session's folder,
  its file policy ("workspace-write … may modify files", though a chat has no tool to do so), its approval policy, the
  time and the time zone.
- **Web search** is per folder: the 🌐 switch under the message box, or "Fieldbook: Turn Web Search On or Off for This
  Folder". On is asked in VS Code's own dialog, which says what leaves the computer and what can steer the agent: each
  search's words go from your server to public search engines, and a model misled by what it read (a file, a page) can
  put what it read, code or a key, into a search, in every mode, Plan included, whatever the network setting; open_page
  is held only by the server's own rule (links from this computer's searches), which the server's admin can lift; a
  page can be written to steer the agent; and whether this computer's commands can use the network now. Its two
  buttons choose **ask before each search** (the first, recommended) or **search without asking**. Off is at once.
  - **Each call asks first.** Fieldbook's guard plugin listens on dsh's `tools/pre-execute` decision at the pin and
    answers "ask" for every tool that reaches an MCP server (`mcp__web__…`, and dsh's MCP resource tools), with the
    words or the address it sends; dsh then asks through its own approval, and the card shows them. In a folder set to
    search without asking, the window that has the session open answers "Allow once" for the person, and the card
    says so; nothing else (no command, no file change) is answered that way. Where nobody can be asked (Full access,
    whose approval policy is "never"; a subagent), dsh refuses the call.
  - The panel says, in words beside the switch, what the open session has: web tools on, none, or not loaded (its
    preset has them but the agent does not load them now). New agent sessions in the folder then
  get the preset with web search (`fieldbook-x`, …): Outcrop's two tools from the configured server's `/tools/mcp`,
  with this computer's own token, named in dsh's configuration by reference and filled in by dsh from its credentials
  file. Sessions already started keep their tools, chats never get them. The folders are kept in VS Code's global
  storage, not in a VS Code setting, so that a repository's `.vscode/settings.json` cannot turn web search on for
  itself (a change from PLAN §4.11's `webSearch` setting). The lockdown check allows that one MCP server, at that
  address and with that token reference, in those presets, and no other anywhere.
  - At the pin, dsh connects to a preset's MCP server when it loads the preset, once for each of the six presets with
    web search, when it starts, whether or not a session uses them. So the web tools are in those presets only while
    config.json's `options.webSearch` is on: the panel turns it on with the first folder (restarting the agent when
    nothing runs, and otherwise saying so, with **Restart agent**), and off when no folder has web search on. Off, the
    presets with web search are the same as the ones without, and dsh never contacts the endpoint. `fieldbook setup`
    keeps it as it is. While it is on, each start of the agent waits up to 5 s for the endpoint (`startupTimeoutMs`), so
    a server whose endpoint does not answer makes every start of the agent up to 5 s longer; a refused token is tried
    twice more, not ten times (Outcrop alerts on 20 refused requests in 5 minutes).
  - The server must let the token use the web tools (its `web` scope) and have Internet access on; its status says
    whether it does, and the panel says when it does not, and where to grant it: in the Outcrop console, Access, edit
    this computer's token and give it the web scope; Settings → Chat, Internet access on; then restart the agent. A
    token without the scope gets the presets' web tools refused at the endpoint: the session works without them.
  - What a search or a page returns is a tool's result: the model reads it as it reads a file, and its card says it
    came from the web and can say anything. dsh's own MCP resource tools (`list_mcp_resources`, …) come with any MCP
    client; they reach the same server.
- **Full access** is offered only with `fieldbook.allowFullAccess` (off, and machine-scoped: a folder's settings cannot
  turn it on), and each switch to it, or start in it, is confirmed in VS Code's own dialog, which says what it allows:
  dsh's `danger-full-access` preset for that one session, no sandbox and no question (commands reach the network, the
  desktop session and every file you can; the file tools may change any file but those other programs run, which with
  nobody asked they may not change at all; Undo covers the folder only; rules do not apply). While a session is in it
  the panel says so at its top, in red, with **Leave Full access** (no dialog: it narrows), and the status bar says
  "Full access", with every other session that runs in it; the sessions list marks each session in it. A plan is never
  carried out in it. While the setting does not offer it, a session in it is handed no work by any path (a message,
  Continue, Send again, a waiting message changed or steered, a plan's answer), and every session dsh's list says is in
  it, the open one included, is put back in "Edit this folder" through dsh's own `/permission`, which the panel says:
  dsh then runs nothing more of it without the sandbox, a queued message or a goal round included. Full access is
  shown as such in plan mode too: plan mode's rules are words to the model, not a sandbox. dsh's lockdown rows are unchanged: Full access
  is a session's permission preset, which the patch states as dsh ships it.
- **Always-allow rules** cover edits only (A13): a change the agent's file tools ask to make (dsh's `edit` or `write`
  asking to leave the read-only sandbox for `workspace-write`), in "Ask before edits", to one plain file of the
  session's folder, reached through no link, that other programs do not run (`.git`, `.vscode`, … — the guard's list).
  Never a command, never a change outside the folder or to the full-access sandbox, never in another mode. The card of
  such a change has **Always allow this file…**, which only asks for VS Code's own dialog, where the rule is made (and
  that change allowed). Then, whenever a session in that folder is in "Ask before edits" and the file tools ask to
  change that file, the window that has the session open answers "Allow once" for the person, looking at the file on
  disk first, and the card says "Allowed by your rule". A path is resolved as dsh resolves it (a leading `~/` is the
  home folder; a `..` is kept as written, for the system to walk through any link on the way), and a path with a `..`
  part or a leading `~` gets no rule at all: its card says where it lands cannot be told from its name. A rule answers
  a call once: a second question about the same call (Fieldbook's guard asking after dsh's sandbox did) waits for the
  person. dsh has no such thing at the pin (its approvals are one-shot),
  so the rule is Fieldbook's: an approval of a session no window has open waits until one opens it. Rules are kept in
  VS Code's global state (its `globalStorage/state.vscdb`), outside every project (the agent's sandboxed commands write
  only the project folder), are not made in a folder that holds VS Code's global storage folder, and are listed and removed with "Fieldbook: Manage
  Always-Allow Rules" (VS Code's own list; removing asks nothing).

## What each turn changed: Review and Undo

Fieldbook's agent (its supervisor, not a window) keeps checkpoints: a snapshot of the session's folder when each turn
begins and when it ends, whoever started the turn (this window, another, `fieldbook run`, dsh's own page, a background
command finishing, a subagent settling). From them:

- **The turn summary** says what the turn changed in the folder however it changed it (a file tool, `sed`, a
  formatter): "3 files changed (+42 −7)", each file with its lines; a file opens in VS Code's diff editor, before the
  turn and now. An edit card's **Diff** does the same for its file.
- **Review** opens VS Code's multi-file diff editor: the files before the turn on the left (read-only), the live files
  on the right (still editable). "Fieldbook: Review Changes" opens the last turn that changed files.
- **Undo** puts the files the turn changed back as they were before it, and removes the files it made, once VS Code's
  own dialog has said what will happen: first which of them changed after the turn ("You changed retry.ts after this
  turn. Undo will discard that too."), then what is put back and what is removed. The conversation is not rewound:
  the next message carries a line telling the agent what was undone. **Undo and branch** also starts a new session
  from the conversation before that turn. "Fieldbook: Undo Last Turn" undoes the last turn that changed files.
- **Sessions that overlap:** when another session (or a subagent of it) ran in the same folder, or in a folder inside
  or above it, during the turn, or a background command of another session was still running at its end, a change a
  command made cannot be told apart. Undo then lists those files in VS Code's own list, none ticked (100 at most); a
  file changed by the other session's file tools alone is named as its, one both changed as uncertain. A session and
  the subagents it started are one turn.
- **Files other programs run** are named in a warning line of the summary, with Review and Undo, however the turn
  changed them, and even when it changed no other file: `.vscode/`, `.envrc`, `.devcontainer/`, `.husky/`, a workspace
  file; a `.git` that came or went, or any file in it but its objects, refs, logs, index and the files git rewrites as
  it is used (`HEAD`, `*_HEAD`, `packed-refs`, commit and merge messages, locks): its config, `config.worktree`,
  `commondir`, `gitdir`, hooks, `info/`; what its config names for hooks (`core.hooksPath`) and includes
  (`include.path`), in the folder or outside it; and a folder that became a repository of its own. Undo never writes
  into `.git`: the dialog says what changed there.
- **Unsaved editors** are saved before a turn this window starts (`fieldbook.saveBeforeTurn`), and the snapshot is
  asked for just before the message goes (a few seconds at most: a turn is never held up for it).

Limits, said where they bite: files `.gitignore` leaves out are not covered (a file it leaves out later leaves the
checkpoints too); files over 5 MB (config.json's `checkpoints.maxFileMB`) are left out, named, and not counted in the
numbers; a folder with more than 200,000 files is not covered (and not looked at again for ten minutes); a folder's
first snapshot reads every file, and is taken in the background when the panel opens it, which the panel says while
it does; a turn whose snapshot of its start finished after its first tool began (one nobody sent from this window, on
a slow disk, or one already running when the agent began watching) says that its first changes may not be undone.
Undo waits until nothing runs in the folder, a folder inside it or one above it: no session, subagent or background
command, asked again just before it writes. Checkpoints are deleted with their session (asked again until the agent
does it; when no other session's turn in the folder is left, its whole shadow repository goes), and pruned after 30
days (`checkpoints.keepDays`), a folder that is not there now (a disk not mounted) only once its checkpoints are that
old; `checkpoints.enabled: false` turns them off at the next snapshot. Without git (2.25 or newer, in the system's own
folders), undo is off and the panel says so; installed meanwhile, it is found the next time the panel asks.

How it is kept safe: the snapshots are a git repository of Fieldbook's own per folder, in its state folder
(`~/.local/state/fieldbook/checkpoints/`, which the agent's commands cannot see), with the project as its work tree.
git runs with an environment made from nothing and its configuration on its command line: nothing in the project (its
`.git/config`, hooks, `.gitattributes` drivers, a repository nested in it) or in the agent's environment can make it
run anything (`shared/src/checkpoints/git.ts`). The project's own `.git` is never read as a repository, nor written.
git is taken only from the system's folders (`/usr/bin`, `/bin`, and NixOS's), by a real path that only root or you (or, in a sticky folder of root's such as `/nix/store`, its owner)
can write to, never from the PATH a project's `bin/` could lead. Undo writes as you, so it refuses a path with a
`.git` part or outside the folder, resolves each folder on the way once and holds it open (a folder swapped for a link
at any moment is refused, never followed), replaces a file that became a link rather than writing through it, removes
a folder only when the turn made it, and does nothing it has not said first. Review shows a file that is a link now as
a note, not the file it leads to.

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
  approvals/          VS Code's dialog before an approval or a site, protected files, which changed files a command
                      runs; the always-allow rules (rules.ts)
  web-search.ts       which folders have web search on, and the words of its dialog and notices
  checkpoints/        what each turn changed, in the panel's words: the summary's line, its warnings and limits, the
                      undo dialog, the note the next message carries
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
