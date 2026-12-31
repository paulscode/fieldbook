# Fieldbook

A coding agent in VS Code's secondary side bar, answered by your own [Outcrop](https://github.com/paulscode/outcrop)
server: the model runs on your own hardware, and your code and prompts go to that server and nowhere else. The agent
is [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), an open-source coding agent, which Fieldbook
installs, configures and checks for you.

The [user guide](https://github.com/paulscode/fieldbook/blob/main/docs/guide.md) explains setting up, connecting to
your server, and everything below in more detail.

You ask in the panel; the agent reads your code, changes files and runs commands, much as Claude Code or Copilot's
agent do. Three things work differently:

- **Your server is usually slower than a cloud model, and may answer one request at a time.** The line above the
  message box says what it is doing, with numbers: "Reading the prompt: about 3,300 of 12,200 tokens · about 45 s
  left".
- **The agent works in a sandbox, where the sandbox can start.** There, its commands can change files only in the
  folder you have open, and cannot use the network until you allow it (unless you chose "Every site"). Doctor and the
  Privacy panel say whether the sandbox works on this computer. A session in Full access has no sandbox at all.
- **Turns can be undone.** With git installed, Fieldbook keeps a snapshot of the folder before and after each turn:
  Review shows what the turn changed, and Undo puts it back. Changes outside the folder are not covered.

## What you need

- Linux on x86-64 or arm64, macOS 13.5 or newer (Apple silicon or Intel), or Windows 11 on x86-64 (Windows 10
  version 1809 or newer, and arm64, are expected to work and are not tested). On Windows the sandbox needs an
  administrator's permission once, during setup (see "On Windows" below).
  **Windows is a preview.** Linux and macOS are supported; on Windows, setup, the sandbox and the panel work, but the
  Windows sandbox has not yet passed an independent test of whether the agent's commands can get out of it. Until it has, do not rely on it to contain commands you would not run yourself.
- VS Code 1.106 or newer, with the folder on this computer: remote folders (SSH, WSL, containers) are not supported
  yet.
- An Outcrop server on your network, and a way to approve this computer there: its console, or a token made in it.
- 1.5 GB free, `git` 2.25 or newer for Undo and, on Linux, `bubblewrap` for the sandbox (`sudo apt install
  bubblewrap git`; a Mac uses macOS's own sandbox, and git from Apple's command line tools or Homebrew). Without
  bubblewrap Fieldbook still works, but the agent's commands can use the network without asking, reach your
  desktop session (your screen, keyboard and clipboard) and read Fieldbook's token. Without git, turns cannot be undone.

## Getting started

1. Open a project folder, and trust it when VS Code asks.
2. Open the Fieldbook panel, in the secondary side bar. Where Fieldbook is not set up yet, the panel is its setup:
   - **Install the agent:** DeepSeek Harness and the Node it runs on, downloaded once from registry.npmjs.org and
     nodejs.org and checked against the versions Fieldbook pins (under a minute on a fast connection; two to five minutes on Windows).
   - **Connect your server:** its name, then pair this computer or paste a token. VS Code asks you to confirm before
     anything is sent to it.
   - **Check:** the server answers, nothing is configured to leave your network, and whether the sandbox works here.
3. Ask something about your code.

The command **Fieldbook: How Fieldbook Works** opens a short walkthrough of the sandbox, the status line and undo.

## How the extension works

The rest of this page is for people working on Fieldbook.

A chat panel in the secondary side bar that drives the DeepSeek Harness installed by `setup/`, in the folder open in
VS Code (one chosen among several in a multi-root workspace). It reopens the session the folder last had, in any
window.

**Status:** not released yet. It has the panel and its sessions list, plan mode with its review, questions, messages
that wait, what each turn changed with Review and Undo, chats, web search per folder, the Full access mode behind its
setting, always-allow rules for edits; context with its cost, goals, subagents that follow the server, the context
meter, notifications and workspaces of several folders; the server's model, switched where the server lets this
computer; a notice when a repository planted in the project was moved aside; the first run in the panel, the privacy
panel, and a walkthrough of what works differently from Claude Code.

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
  host's copy of the question (`approvals/sites.ts`); Deny needs none. Answers last until you forget one, the session
  is deleted, the setting changes, or the agent stops. "Sites this session", folded below the cards, lists the open
  session's answers; "Forget" takes one back with no dialog, for a site in the host's own copy of the list, of the
  session open, only (`approvals/session-sites.ts`), since it allows nothing the setting did not: with "Ask per site"
  the site is asked about again, with the card and its dialog; with "Every site" a site on the internet then goes
  through without asking. The agent closes the connections a forgotten allowance let through. With no window and no
  `fieldbook run` following the questions, the agent refuses the site after a while, and asks again next time.
- The page has no connection of its own and draws no picture; a link has no address it could follow by itself: the
  host opens a web link only after VS Code's dialog has shown its whole address, and a file only inside the folder.
- The server is asked straight, never through VS Code's proxy (`outcrop/direct.ts`).
- A plan's review is answered with the host's own copy of dsh's request: the labels dsh takes, and the plan a new
  session starts from, never what the page drew. Deleting a session is asked in VS Code's own dialog, and deletes
  only what is named as dsh names a session's, in Fieldbook's own dsh home: its folder and its projection cache.

## The first run

Where Fieldbook is not set up (no `install.json`, or no server connected: no `config.json`, or no token), the panel is
the setup guide, once a folder is open and trusted. It shows three steps, each ticked when what it makes is
there, and only the ones still needed can be done: a computer where setup ran in a terminal has its install ticked.

- **It runs Fieldbook's own setup, not a copy of it.** The extension carries the release bundle's setup in
  `dist/setup/` (`setup.sh`, the core `fieldbook.js` and its `pin/`, made by `scripts/setup-folder.mjs` at the build),
  and runs `setup.sh` with `--events` (`setup/README.md`): its words go to "Show details" (the output channel "Fieldbook
  Setup"), and the JSON it writes on stdout drives the steps. The checks are setup's own: Node's SHA-256 and the list of
  its files, npm's lockfile and the list of dsh's files, the pin's digest, the certificate authority's rules, the
  lockdown check. Its environment is the person's, VS Code's own variables left out, with `fieldbook.home` as
  `FIELDBOOK_HOME`.
- **What the page can steer.** The command line is made by the host alone: `--install-only --yes` for the install;
  for the connection `--server` with the name as Fieldbook's address check takes it (a space or anything else that is
  not an address is refused before setup runs), `--network per-site | every-site | off`, `--web-search on | off`, and
  `--pair` or `--token-stdin`; after VS Code's own dialog only, `--ca-sha256` with the fingerprint setup itself gave, or
  `--http`. No path, no other option. **Every connection is asked first in VS Code's own dialog**, which names the
  server in the host's copy of the address ("Send your prompts and code to NAME?", and what it replaces where Fieldbook
  is connected already): a page that could reach the first run could otherwise move a working install to a server of
  its own. "Every site" and web search on widen what the agent may do, and are asked in VS Code's own dialog too, where
  config.json does not have them already (web search is then still turned on folder by folder, as below).
- **Only where the host offers it.** The first run is shown where Fieldbook is not installed or not connected; a set-up
  computer opens it from VS Code's own "Fieldbook: Connect to a Server" (the palette, the status bar's menu), and from
  the panel's own notices only while they are up: "Connect again" (a token the server refused), "Change server" (the
  server cannot be reached) and "How to grant it" (a token without web search, which opens the server step with web
  search on). A page that asks for it otherwise is refused, and the log says so. Opened while connected, it can be left
  as it began ("Keep using NAME") until a run of setup may have written a token or the configuration, and never while
  one of its dialogs or its ask of the server is open; a first run left runs nothing more. Its form starts from what
  config.json holds (the server, the person's own network choice, web search). A first run that nothing runs in goes
  when setup connected Fieldbook in a terminal meanwhile.
- **One setup at a time.** setup holds a lock in the Fieldbook home for its whole run (`setup/README.md`): a second
  window's install or connection stops at once and says that setup runs elsewhere. A connection that would change what
  the agent runs while a session runs changes nothing, and the panel says "Fieldbook is working in a session; try
  again when it finishes." "Off" widened to "Ask per site" is asked in VS Code's own dialog, as "Every site" is; the
  form and "Open the server's page" start from the address config.json uses (HTTPS, where setup moved there). A Cancel
  says what is stored: once the configuration is written, "The token and configuration are stored; Try again checks
  them".
- **1. Install the agent** runs setup's steps 1, 2 and 7 (this computer and its sandbox, DeepSeek Harness and the core,
  the `fieldbook` command), with a bar of its four stages (Node, this computer, DeepSeek Harness, the command), what it
  is doing and the time so far. Cancel stops setup's process group: npm is stopped by setup, which keeps nothing of
  that install; Node's download is kept for the next try, and what an unpack stopped half way left is removed by the
  next run of setup.sh.
- **2. Connect your server**: its name, "Commands and the network" (Ask per site, setup's default; Every site; Off) and
  web search (off, setup's default). The host asks the server's `/health` straight (never through VS Code's proxy):
  where it can pair, setup pairs (`--pair`), and the panel shows the code and the name setup asked under, from setup's
  own event, the time left by the request's end, "Open the server's page", Cancel and "Paste a token instead" (which stops the
  pairing: nothing is stored). A server older than pairing gets the hidden field for a token made in its console. The
  token goes from the field to the host, which gives it to setup on its stdin (`--token-stdin`) and keeps it only while
  a run with it may have to be made again (after the fingerprint is compared); it is never in the panel's state, a log
  (a refused message's `token` is left out of the log) or a file but dsh's credentials file. With web search on,
  pairing asks for the web tools too. A server whose HTTPS needs its certificate authority's fingerprint compared
  (setup cannot take pairing's word for an authority not limited to the server) has VS Code's own dialog show the
  fingerprint setup gave, and say who trusts the authority: Fieldbook's requests for the server alone, the agent for
  whatever it may sign, the commands it runs not at all; only "They are the same" runs setup again with it; otherwise the panel offers to compare again,
  or plain HTTP, after its own dialog. The server setup saved must have the name the person gave, or the check says so.
- **3. Check**: what setup found, in plain words: the server answers (its preset and context), HTTPS or plain HTTP,
  this computer's token works (its name on the server, and what it may use; a token without the web tools while web
  search is on is said, with how to fix it), nothing is configured to leave your network, the sandbox and the network
  setting, and how long the test question took; Cancel and Show details while it runs. Then the one screen on how it
  works here, which says what commands may do with the network as setup left it (asking per site, every site, no
  network, or, without a sandbox, the network and the desktop session), and **Start**, which opens the walkthrough.
- **The walkthrough, "How Fieldbook works"** (VS Code's own, `contributes.walkthroughs`, media in
  `media/walkthrough/`): the three things that work differently from Claude Code, a step each: commands run in a
  sandbox (what they can and cannot do), "Commands and the network", the status line, and Review and Undo, with the
  commands each step names as buttons (Privacy, Open the Panel, Review Changes, Undo Last Turn). It opens from the
  first run's Start and from "Fieldbook: How Fieldbook Works", never by itself at start-up (VS Code itself may open it
  once when the extension is installed, as it does any extension's walkthrough unless
  `workbench.welcomePage.walkthroughs.openOnInstall` is off). Its pictures are drawn here, in the theme's colours, from
  made-up data.
- **The window closing mid-pairing**: the extension host's end closes setup's stdin, which setup takes as a stop while
  it waits for the approval (nothing is stored; a token approved meanwhile is revoked by the server after two minutes)
  or while npm installs; and the host stops setup's process group when it is disposed. A stopped install or pairing is
  started again from the panel, which shows what exists then.
- **The console's address:** where the server's `/health` says where its console is (`console`, a newer Outcrop),
  "Open the server's page" opens that; otherwise the server's name on the usual port, in the scheme it was named or
  saved with (`https://NAME/` for a server on HTTPS, `http://NAME/` otherwise), through VS Code's own prompt, and the
  panel says it may be the console. The first run does not apply `--fix-sandbox` (it needs `sudo`): setup says what
  to run in a terminal. A pairing's code and name are the server's; the name asked under is this computer's host name,
  as setup makes it without a terminal (setup at a terminal lets you change it).

## On Windows

The same panel and first run, with what Windows needs (the guide's "On Windows" says what it means for a person):

- **Setup** is the carried `dist/setup/setup.ps1`, run by Windows PowerShell 5.1 by its full path
  (`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File setup.ps1 …`), never `setup.cmd` or any
  `.cmd`: Node does not start one, and cmd.exe would read `& | < > ^ %` in an argument as its own. The options and the
  token on stdin (`--token-stdin`) are as on Linux; PowerShell passes its stdin on to the core. Its `administrator`
  event (setup is about to run its one step as an administrator, right after step 1 and before DeepSeek Harness's
  install) has the panel say that Windows' prompt is coming and what answering No means. Where the install ends
  without the sandbox for a reason that can change (its `sandbox` event says `again`: the prompt answered no or not in
  time, a step that failed), the Install step says so and offers **Set up the sandbox**, which runs
  `setup.ps1 --install-only --yes --events` again: DeepSeek Harness is found installed and whole, so the prompt comes
  after step 1's checks, without the install (offered only before this first run connects: the connection's own setup
  asks again where the sandbox is missing). Cancel ends setup's whole process tree (`taskkill /T /F`).
- **The agent** is started by Fieldbook's own `node.exe` running the installed core (`install.json`'s `node.path` and
  `core.file`), Node's trust variables left out as `fieldbook.cmd` leaves them out, through `fieldbook agent launch`: a
  short-lived process with pipes of its own, which starts the supervisor detached and says its process ID and start time (the panel takes the two together, so an ID Windows has given to another process since is not taken for the supervisor). On Windows
  a child gets every inheritable handle of the process that starts it, and the core clears that flag on every handle
  of its own before it starts the supervisor; done in the extension host, that would change other extensions'
  handles too, so it is done in the launcher instead (`SupervisorCommand.launcher` in the shared core).
- **koffi** (the native library in Fieldbook's copy of DeepSeek Harness that reaches Windows' handle-relative calls)
  is loaded in the extension host for attaching a file and for the privacy check's look at who may read Fieldbook's
  files; CI loads it in VS Code's own extension host on Windows x64 and reads a file through it. Everything that
  changes a folder's permissions is the agent's (below), never the extension host's.
- **Terminals** that the extension opens (setup, doctor, update) are Windows PowerShell, whatever the default shell,
  and get PowerShell's text (`& 'C:\…\fieldbook.cmd' doctor`).
- **Commands** are dsh's `pwsh` tool: cards, approvals and the export treat it as they treat `bash`, and the warning
  about files the session changed that a command runs reads PowerShell's forms (`& .\build.ps1`, `. .\env.ps1`,
  `iex`, `pwsh -c`, `cmd /c`, `Start-Process`), without case and with either slash.
- **Privacy** says what the Windows sandbox does (its account, Low integrity, the network only through the proxy, what
  each folder is given), or that it is not set up; and offers **Forget this folder**, which asks the agent
  (`windows-forget` on its control pipe) to take back what its sandbox was given in the open folder, after VS Code's
  own dialog, and not while a session runs there.
- **Paths** are compared by their real paths with long names (Node's native `realpath`), so a folder opened by an 8.3
  short name (`C:\Users\RUNNER~1\…`) attaches and undoes as by its long one.

## The server: another one, its console, StartOS

- **"Fieldbook: Connect to a Server"** (the palette, the status bar's menu) shows the first run at its Connect step,
  as "Connect again" does, starting from the server in use; every connection is asked first in VS Code's own dialog
  (above). **Change server** on "Can't reach NAME" does the same, while the server cannot be reached. Where the first
  run cannot be shown (no folder, or a copy of the extension without setup), `fieldbook setup` is typed in a terminal.
- **"Fieldbook: Open Outcrop Console"** (the palette, the status bar's menu) and **Open StartOS** on "Outcrop isn't
  answering yet". A newer Outcrop's `/health` says where its console is (`console`) and, on StartOS, where the box's
  dashboard is (`startos`). The host reads them from the `/health` it asks anyway (every ten seconds while the panel is
  shown; once, for the command, if it has not been asked: by the monitor, or straight, with the server's own
  certificate authority, where the agent has not been started in this window), takes only an `http:` or `https:`
  address on the configured server's own host (any port) with no user or password, and ignores any other, saying so
  once in the log: `/health` may travel over plain HTTP. What was last seen is kept per server (VS Code's global
  storage, with the server it came from), and checked again before use: when Outcrop isn't answering, `/health` may not
  answer either. They are opened only by the host, through VS Code's own `openExternal`, which asks before a site the
  person has not trusted; the page sends only the button's action. Where the server has said nothing, the console
  command asks in VS Code's dialog whether to open the server's own page instead, said to be a guess; Open StartOS is
  not shown.
- **Keys.** Two chords (Cmd on macOS), neither bound by VS Code 1.106's defaults on desktop (its list of default
  keybindings, checked) nor by the common extensions checked (Ctrl+Alt+letters are taken by several, Claude Code's
  among them), and neither in a terminal: **Ctrl+K B** focuses the message box (`!inQuickOpen && !terminalFocus`), and
  **Ctrl+K N** starts a new session while the panel is shown (`view.fieldbook.panel.visible && !inQuickOpen &&
  !terminalFocus`). In the panel: Enter sends, Shift+Enter is a new line, Ctrl+Enter steers, Esc twice stops, Alt+A and
  Alt+D answer an approval.

## Privacy

"Privacy", in the view's "…" menu, the status bar's menu and the palette ("Fieldbook: Privacy"), opens a short panel
(the guide's "The Privacy panel") that reports what this computer is configured to do, read from disk and checked, not promised: the model's
server (its name, and where it leads: your network, this computer, or, in amber, an address on the internet, or one
of no network of yours (link-local, a cloud's metadata address, documentation, reserved); HTTPS or
plain HTTP, named, with what plain HTTP means and how to switch); web search (off, or the folders it is on for and that
its queries go through your Outcrop server to the search engines; or on for folders while the agent's is off); agent
commands (the network setting as config.json has it, with the sandbox the agent would start with worked out as it works
it out, `sandboxRunnerFor`: its fallbacks, and none where it has none, with the date setup found it); the agent's tools (and Full access, where the settings offer it); reports and
session upload to DeepSeek, and other model providers, each vouched for only by a lockdown check that passed; and this
extension. Each time it opens, and on **Check again** ("Last checked" says when): config.json and install.json are read again, the lockdown check runs as
the agent runs it before a start (a private copy of the patch, the files, dsh's own `--dump-config`; nothing is
started), and the server's name is looked up. A check that failed is said above the lines, with what it found, and in
each line it covers ("not as Fieldbook set it", or "not confirmed"); one that could not run says why. Nothing from an
earlier check is left standing. What it does not cover: the running agent's own check after its start (the panel's
blocker says when that fails), and what the server does with what it is sent.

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
- **Not in the list's lines:** a session's count of turns and files changed ("9 turns · 3 files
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
  itself (rather than a `webSearch` setting). The lockdown check allows that one MCP server, at that
  address and with that token reference, in those presets, and no other anywhere.
  - At the pin, dsh connects to a preset's MCP server when it loads the preset, once for each of the six presets with
    web search, when it starts, whether or not a session uses them. So the web tools are in those presets only while
    config.json's `options.webSearch` is on: the panel turns it on with the first folder (restarting the agent when
    nothing runs, and otherwise saying so, with **Restart the agent**), and off when no folder has web search on. Off, the
    presets with web search are the same as the ones without, and dsh never contacts the endpoint. `fieldbook setup`
    keeps it as it is. While it is on, each start of the agent waits up to 5 s for the endpoint (`startupTimeoutMs`), so
    a server whose endpoint does not answer makes every start of the agent up to 5 s longer; a refused token is tried
    twice more, not ten times (Outcrop alerts on 20 refused requests in 5 minutes).
  - The server must let the token use the web tools (its `web` scope) and have Internet access on; its status says
    whether it does, and the panel says when it does not ("This computer's token doesn't include web search."),
    with **How to grant it**, which opens the first run's server step with web search on: pairing then asks the
    server for the web tools (or, in the Outcrop console, Access: give this computer's token the web scope; Settings →
    Chat, Internet access on; then restart the agent). A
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
## Giving context

- **Each chip says what it costs:** "retry.ts · about 1,900 tokens · 10 s to read", from the server's own
  reading speed; a token is counted as 3.5 characters, so it is an estimate, said as one. When what the chips put in
  the message comes to 4,000 tokens or more, the message box says what the whole message adds.
- **Small things go inline, large things by path.** A text file of up to about 6,000 tokens (21,000 characters) is put
  in the message after its mention (`@src/retry.ts` and a fence); a larger one, one that is not text, or a folder is
  named only, and the model reads the parts it needs with its own tools. A selection always goes in.
- **What is read, and what never is:** only a regular file whose real path is inside the session's folder, through a
  descriptor opened on that real path without following a link at its end, and read only when the kernel's own name
  for what was opened (`/proc/self/fd/<fd>`) is inside the folder's real path: a folder on the way swapped for a link
  meanwhile (which a command of the agent's can do, again and again) gets nothing of the outside file read. A selection
  and the quick fix's lines are taken from a document the editor has open, never read from the disk. Never a file
  outside the folder, by a link or a path. A file whose name says it may hold secrets (`.env` and its other spellings,
  keys, `.npmrc`, `credentials…`, `secrets…`, client secrets, Terraform's variables and state, and any file in a
  folder such as `secrets/`, `.kube/`, `.docker/`, `.ssh/`: `context/secrets.ts`; `.env.example` and its kind are
  ordinary) is never offered by itself (the open file, the selection in it), nor is a file whose real path's name is
  one (a link named innocently) or that has other names (hard links): it goes only when the person attaches it (@
  File, "Add File to Fieldbook", "Add Selection to Fieldbook"). The editor's own chip is looked at again, uncached,
  when the message goes: one swapped for such a link since it was offered is left out, and said. By the name alone: a secret in a file named otherwise
  is not found.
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
- **From the editor and the Explorer:** "Add File to Fieldbook" (the Explorer's and the editor's menus, a tab's) and
  "Add Selection to Fieldbook" (the editor's menu) attach to the next message, and send nothing; Explain (above)
  opens a chat. "Fix with Fieldbook", a quick fix on a problem VS Code reports, attaches that problem and the three
  lines either side of it, numbered, and nothing else of the file, and puts its words in the message box. A file of
  another folder of the workspace is refused, and said.
- **In a chat:** a file named by its path is left out (a chat has no tool to read it); a selection, the problems, the
  changes and a picture go in whole.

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
  that ran them. dsh lets the model's goal tools name another limit in a turn the person started; Fieldbook's guard
  plugin, which dsh loads and runs before every tool call whether or not a window is open, refuses `create_goal` and
  `update_goal` naming more than 12 rounds (or a limit that is not a whole number), and tells the model why. As a
  second line, a window sets back a larger limit it finds: the open session's as soon as it changes, any other
  session's when one of its turns ends (dsh may already have started the next round by then).
- **The goal is shown above the message box** with its round and its limit, and Pause (no new round starts, and the
  round running is stopped: dsh's own), Resume, and Clear. Each acts on the goal as dsh has it at that moment (its
  revision read just before, and read again once when another client changed it), whatever the page drew. A goal
  that ran its rounds is only cleared; one dsh will not start again by itself (after the agent restarted) says so,
  with Resume.
- **Full access:** a goal is made, or resumed, in a session in Full access only once VS Code's own dialog has said
  that its rounds run without the sandbox and without asking. The guard refuses the model's `create_goal` in a
  session in Full access, or with nobody to ask (approval policy "never"). A goal that runs in a Full access session
  without the person having started or resumed it there through that dialog (made before the switch, say) is paused
  by any window that sees it, and its Resume asks first; which goals were let run is kept for every window. dsh's
  presets cannot leave the goal tools out of Full access alone (a session's mode changes; its tools do not); while the settings do not offer Full access, a session
  in it is resumed, compacted or continued by no path (the guard every message goes through), its goal is paused,
  and the session is put back in "Edit this folder" (above). Pause and Clear always work.
- **Chats** never have the goal or subagent tools (the chat preset has no tools), and "Keep going until done" is not
  offered in one; nor is "Continue in a new session".

## Subagents and conversations

- **The limit follows the server** (the guide's "Goals and subagents"): `fieldbook.subagents` is `auto` (only as far as the server answers
  more conversations at once than are running: none on a server that answers one at a time, or that does not say),
  `off`, or a number (that many at one time, running together with the agent as far as the server answers
  conversations at once and taking turns beyond that; above 8, dsh's own most, 8). `auto` starts none where each
  conversation holds fewer than 65,536 tokens (AUTO_MIN_CONTEXT: the dense model run four at once). It,
  `fieldbook.goals` and `fieldbook.workflows` are read from the person's own settings only: a workspace's or folder's value, which a
  repository could carry, is not. The token's own limit counts too, and with several of
  this computer's sessions running each gets its share. Fieldbook sets it in the running agent through its
  supervisor (which checks dsh's files around the write) once it has stayed the same a moment, and again after the
  agent starts again. The model's tools name no setting: nothing it does changes the limit. Each window sets the limit
  its own folder's setting gives; with different settings in two windows, the last to work it out wins.
- **New sessions get the subagent tools only when the limit allows one**, and the workflow tool with them when
  `fieldbook.workflows` is on. dsh's limit then applies at each delegation: one past it is refused with dsh's own
  message ("subagent limit reached"), depth 0 with "exceeds maxDepth 0". Before the server's status has been read
  (nothing ran since the panel opened), `auto` counts as a server that does not say, and a number counts the token as
  allowing one request at a time: no subagent tools. A limit the agent did not take is said in the panel. The token's
  limit of requests a minute is in the server's details, and the panel warns when the open session nears it.
- **The server's details** (its chip) say what the setting means on this server and why ("Subagents: none. This
  server answers one conversation at a time, …"), and what workflows do. A subagent's session is listed under the
  session that started it; while one works the status line says "Waiting for a subagent".
- **When this computer's sessions and subagents take turns** (more run than the server answers at once), the panel
  says so, and what each step costs when the server keeps fewer conversations ready than are taking turns.
- **At the open session's size:** where the status gives what a conversation costs the cache
  (`conversations.cache.per_conversation`, `outside_budget`), `keptReadyAt` counts every conversation that takes turns
  at the open session's size (`context.used`): as many as fit in `budget_mib` (at most `slots`), plus those outside it,
  never more than `kept_ready`. The details and the taking-turns notice say "conversations the size of this session",
  and what a re-read costs when fewer fit than are allowed. The number set is not changed by it. An older Outcrop
  gives no cost: today's words, with "long ones may not all fit" from 40,000 tokens. `auto` also needs 65,536 tokens a
  conversation (dense four at once has 32,768).

## The server's model

- **The Model section** of the server's details (the guide's "The server's model"), where the status's `presets[]` name two
  models (`model_id`; an Outcrop older than the model choice names none, and the section is not shown): each model,
  the one that runs with its measured speeds, the other with what it trades in Fieldbook's own words, keyed by
  `model_id` (the status's `summary` is the preset's description, not a comparison; a model Fieldbook does not know
  gets neutral words), its context and how many conversations it keeps ready. Dense run four at once is described,
  never offered. Opening the details asks the status once, where `/health` lists it (it is otherwise asked only while a
  request runs), with the server's own certificate authority as every request to it.
- **Switching**: the button is there only where the status's `you.may_switch` allows; otherwise the section says why
  (the token lacks the `switch` scope, with **How to allow it**, which pairs again asking for it; the owner's "Apps may
  switch the model" is off; someone else used the server in the last 5 minutes; not downloaded), and it is disabled
  while a turn of this computer runs, or the server is busy or switching. The page only asks: the host asks again in
  VS Code's own dialog (everyone's model, about how long from the server's last estimate, the open session's re-read on
  the new model), then sends `POST /v1/outcrop/switch` with the preset, straight to the server like the status. Once
  the server has taken it (any 202), the status is followed once a second until the switch has ended, as it is in any
  window whose status shows a switch going on (at most 15 minutes; a token the server refuses stops it, and the panel
  says so). One switch at a time from a window: the button is disabled while its own is under way. Outcomes are tied
  to the request by its ID and the server's own times (the 202's `started_at`), never this computer's clock. The notice
  and the section say where it is (`engine.switch`), then the outcome (`you.switch_request`, `engine.last_switch`):
  done, refused with the reason, failed (the server runs what it ran), or not taken. A 404 means the server has no such
  call. Pairing asks for the `switch` scope only when chosen (`fieldbook setup --allow-switch on`, or the first run's
  box), and config.json keeps the choice (`options.allowSwitch`, out of the configuration's hash) for later pairings;
  a token that came without it is said.
- **Sessions never name a model.** dsh's provider row keeps the server's own name (`/health`'s `model`), so a switch by
  anyone never fails a turn. Each session notes the preset its last turn ran on; when the server runs another, the
  panel says the session continues on it, who switched it and when, and what the next prompt's re-read costs. When the
  server holds fewer tokens a conversation than the agent's configured window, the panel warns before a session gets
  there (run setup again, which takes the smallest context of the server's presets).

## The context meter

- Its tooltip says how much of the window the session takes and how long a re-read would take. Past
  `fieldbook.sessionBudgetTokens` (60,000), between turns, the panel says the session is long, with **Continue in a
  new session** (the agent is asked for a summary in a turn of its own; once that turn, found by the request's own
  words, ends, a new session in the same folder, mode (Plan and Ask before edits included; a Full access session's
  in the mode new sessions get) and thinking starts from it; refused while the session's goal is still going, quoted line by line as the agent's under one line of Fieldbook's, never
  as the person's words), **Compact now**, and Not now (for that session). Both are also beside the meter and in the
  palette.
- **Compact now** is dsh's own compaction, between turns only (dsh refuses while a turn runs), once VS Code's dialog
  has said what it costs here. A summary dsh could not make is said as such, with "Continue in a new session".

## Notifications and the badge

- When the panel is hidden (`fieldbook.notify`: `never`, `whenHidden`, `always`), a notification of VS Code's own says
  that a session of this workspace finished a turn (once none of its subagents works, and its goal, if it has one, does
  not go on to another round), or needs an OK or an answer, told once on this computer though several windows see it,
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
  install/            install.json and the dsh versions this build supports (from pin/); the first run (firstrun.ts),
                      which runs the setup the extension carries
  privacy.ts          the privacy panel's lines, from config.json, install.json and the lockdown check
  backend/            AgentBackend (the one interface), the connection to the shared agent, the gateway adapter
  sessions/           the projector (events and stream to the conversation), the open session, prompts and chips;
                      the sessions list (list.ts), the sessions seen (seen.ts), the Markdown export (export.ts)
  outcrop/            /health and the status endpoint, asked straight (no proxy); the status line's phases
  approvals/          VS Code's dialog before an approval or a site, protected files, which changed files a command
                      runs; the always-allow rules (rules.ts)
  web-search.ts       which folders have web search on, and the words of its dialog and notices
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
                      box and the row under it, the sessions list (Sessions.tsx), the first run (FirstRun.tsx), the
                      privacy panel (Privacy.tsx), sanitized Markdown; view.ts works out rows, diffs and words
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

- `npm run build --workspace extension`: `dist/`, with `dist/setup/` (setup.sh, the core and its pin, as the release
  bundle has them).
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
