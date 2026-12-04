# The VS Code extension

A chat panel in the secondary side bar that drives the DeepSeek Harness installed by `setup/`, in the folder open in
VS Code (one chosen among several in a multi-root workspace). It reopens the session the folder last had, in any
window.

**Status:** the MVP, and the daily-driver features of PLAN Phase 4 so far: the sessions list, plan mode with its
review, questions, messages that wait, what each turn changed with Review and Undo; context with its cost, goals,
subagents that follow the server, the context meter, notifications and workspaces of several folders. Not released
yet.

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
- **Another folder's session** opens in a new window on that folder, once VS Code's own dialog has named it; one of
  another folder of this workspace opens in this window (see "Several folders").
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

## Giving context

- **Each chip says what it costs** (PLAN §4.7): "retry.ts · about 1,900 tokens · 10 s to read", from the server's own
  reading speed; a token is counted as 3.5 characters, so it is an estimate, said as one. When what the chips put in
  the message comes to 4,000 tokens or more, the message box says what the whole message adds.
- **Small things go inline, large things by path.** A text file of up to about 6,000 tokens (21,000 characters) is put
  in the message after its mention (`@src/retry.ts` and a fence); a larger one, one that is not text, or a folder is
  named only, and the model reads the parts it needs with its own tools. A selection always goes in.
- **What is read, and what never is:** only a regular file whose real path is inside the session's folder, through a
  descriptor opened on that real path without following a link at its end and checked again once open; never a file
  outside the folder, by a link or a path. A file whose name says it may hold secrets (`.env` and its kind, keys,
  `.npmrc`, `credentials…`, `secrets…`: `context/secrets.ts`; by the name alone) is never offered by itself (the open
  file, the selection in it): it goes only when the person attaches it (@ File, "Add File to Fieldbook", "Add
  Selection to Fieldbook").
- **The message box's "More" menu**, and "Fieldbook: Insert @-Mention": the problems VS Code reports in the open file
  or in the folder (`@problems`: only files of the folder, errors first, at most 100, each message cut at 600
  characters); the uncommitted changes (`@changes`, `git diff HEAD` from VS Code's own Git: Fieldbook runs no git of
  its own in the project, where its configuration can make git run commands; files of the folder only; a secret
  file's changes never read, and named; at most 60,000 characters, the files past it named; new files named, not
  sent); a picture chosen in VS Code's own file dialog. Each is read when it is attached, the chip says so, and what
  goes is the host's copy, named by an id the page cannot make up. ✕ takes an attachment back.
- **Pictures:** pasted or dropped into the message box (what the person put there: the page reads no file), or chosen
  in VS Code's dialog. Only PNG, JPEG, WebP and GIF, known by their first bytes, up to 8 MB, at most 8 per message;
  not offered when Fieldbook's config says the model reads none (`model.images`). dsh checks them again, makes them
  at most 2048 pixels a side, stores them, and sends them inline. Their cost is the server's to count: the chip says
  so.
- **From the editor and the Explorer:** "Add File to Fieldbook" (the Explorer's and the editor's menus, a tab's),
  "Add Selection to Fieldbook" and "Explain with Fieldbook" (the editor's menu; Explain also puts its words in the
  message box, and sends nothing); "Fix with Fieldbook", a quick fix on a problem VS Code reports, attaches that
  problem and the three lines either side of it, numbered, and nothing else of the file. A file of another folder of
  the workspace is refused, and said. (PLAN's "Explain this" opens a chat; chats are in another branch, so here it
  attaches the selection to the open session.)

## Goals: "Keep going until done"

- **Ticked for a new session** (and by default with `fieldbook.goals: on`, which also gives every new session the
  goal tools), the first message is also the session's goal: dsh then starts a round each time the session is idle, a
  turn of its own opened by its goal message, in the session's own mode, with the same sandbox and approvals as any
  turn (and Full access's dialogs, below), until the agent marks it complete, it is paused or cleared, or it has run
  its rounds. For a session with the goal tools and no goal, it can be ticked for the next message. A session started
  without them cannot take a goal (dsh fixes a session's tools when it is made); one that has sent nothing is set
  aside for one that has them.
- **The round limit is 12** (`GOAL_ROUND_LIMIT`): each goal Fieldbook makes has it, and the patch makes it dsh's
  default for one the model makes. dsh counts the rounds and refuses one past the limit, and refuses to resume a goal
  that ran them. The model's own goal tools may name another limit, in a turn the person started (dsh allows that):
  Fieldbook sets it back as soon as it sees it, for the open session at once, and for a session of another folder or
  window when one of its turns ends, before dsh starts the next round; if it cannot, it pauses the goal. Not covered:
  a session no window of Fieldbook watches at all (VS Code closed) until a window next connects and that session
  ends a turn.
- **The goal is shown above the message box** with its round and its limit, and Pause (no new round starts, and the
  round running is stopped: dsh's own), Resume, and Clear. Each acts on the goal as dsh has it at that moment (its
  revision read just before, and read again once when another client changed it), whatever the page drew. A goal
  that ran its rounds is only cleared; one dsh will not start again by itself (after the agent restarted) says so,
  with Resume.
- **Full access:** a goal is made, or resumed, in a session in Full access only once VS Code's own dialog has said
  that its rounds run without the sandbox and without asking; a goal whose session is in a mode the panel no longer
  offers (Full access with its setting turned off) is paused.

## Subagents and conversations

- **The limit follows the server** (PLAN §3.4): `fieldbook.subagents` is `auto` (only as far as the server answers
  more conversations at once than are running: none on a server that answers one at a time, or that does not say),
  `off`, or a number (that many at one time, taking turns); the token's own limit counts too, and with several of
  this computer's sessions running each gets its share. Fieldbook sets it in the running agent through its
  supervisor (which checks dsh's files around the write) once it has stayed the same a moment, and again after the
  agent starts again. The model's tools name no setting: nothing it does changes the limit. Each window sets the limit
  its own folder's setting gives; with different settings in two windows, the last to work it out wins.
- **New sessions get the subagent tools only when the limit allows one**, and the workflow tool with them when
  `fieldbook.workflows` is on. dsh's limit then applies at each delegation: one past it is refused with dsh's own
  message ("subagent limit reached"), depth 0 with "exceeds maxDepth 0". Before the server's status has been read
  (nothing ran since the panel opened), `auto` counts as a server that does not say: no subagent tools.
- **The server's details** (its chip) say what the setting means on this server and why ("Subagents: none. This
  server answers one conversation at a time, …"), and what workflows do. A subagent's session is listed under the
  session that started it; while one works the status line says "Waiting for a subagent".
- **When this computer's sessions and subagents take turns** (more run than the server answers at once), the panel
  says so, and what each step costs when the server keeps fewer conversations ready than are taking turns.

## The context meter

- Its tooltip says how much of the window the session takes and how long a re-read would take. Past
  `fieldbook.sessionBudgetTokens` (60,000), between turns, the panel says the session is long, with **Continue in a
  new session** (the agent is asked for a summary in a turn of its own; once it ends, a new session in the same
  folder, mode and thinking starts from it, quoted line by line as the agent's under one line of Fieldbook's, never
  as the person's words), **Compact now**, and Not now (for that session). Both are also beside the meter and in the
  palette.
- **Compact now** is dsh's own compaction, between turns only (dsh refuses while a turn runs), once VS Code's dialog
  has said what it costs here. A summary dsh could not make is said as such, with "Continue in a new session".

## Notifications and the badge

- When the panel is hidden (`fieldbook.notify`: `never`, `whenHidden`, `always`), a notification of VS Code's own says
  that a session of this workspace finished a turn (once none of its subagents works), or needs an OK or an answer,
  with Show (the panel, and the session). A turn the agent began itself is told the same; the conversation says what
  began it. Its words are Fieldbook's, with at most the session's title, kept to letters, digits, spaces and plain
  punctuation and cut at 48 characters, so that no link, icon or Markdown of the model's is drawn.
- **The badge** on the view's icon counts the sessions that need the person and those finished unread. An approval
  answered in another window, and a session seen in another, count as such here: dsh tells every window of the
  first, and the marks of what was seen are merged between windows (VS Code's global storage).

## Several folders

- In a workspace of several folders, Fieldbook asks which one it works on; a new session's folder is chosen beside
  its message box before its first message, and the panel moves there, to a new session. A session's folder never
  changes. A session of another folder of the workspace opens in this window (the list's "every folder"), the panel
  moving to its folder; "Change" (beside the folder's name) moves it too.
- **No chip crosses folders:** what is attached is kept for its own folder, never offered nor sent with a session of
  another, and the host takes a chip only for the folder it offered it for. Files of another folder are refused.
- No folder open: the panel says so, with Open Folder.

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
  approvals/          VS Code's dialog before an approval, protected files, which changed files a command runs
  checkpoints/        what each turn changed, in the panel's words: the summary's line, its warnings and limits, the
                      undo dialog, the note the next message carries
  context/            what chips cost, files read for the message, secrets by name, the problems, the changes,
                      pictures, and what is attached for each folder
  goals.ts            the goal's limit kept, Pause, Resume and Clear on dsh's own copy, Full access's checks
  conversations.ts    the subagent limit that follows the server, set in the agent; conversations taking turns
  meter.ts            the budget hint, Continue in a new session, Compact now's cost
  notify.ts           notifications and the badge, in Fieldbook's own words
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
