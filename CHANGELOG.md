# Changelog

What changed in each release of Fieldbook. The setup bundle and the VS Code extension are released together, with
one version.

## 0.1.0 (not released yet)

The first release, for Linux on x86-64 and arm64 and for macOS 13.5 or newer, with DeepSeek Harness 0.2.2-rc.5 on
Node 24.22.3.

- **macOS:** setup installs on Apple silicon (also from a terminal under Rosetta) and Intel, from the same bundle, and
  records macOS's own sandbox (Seatbelt, with Fieldbook's profile) once it has checked that it holds; doctor and
  uninstall run there too (tested end to end on GitHub's macOS runners). Undo and attaching a file work there too, through
  macOS's folder-relative calls (`openat` and the others), with Apple's git or Homebrew's.

- **Setup:** installs a pinned copy of DeepSeek Harness, checked against its lockfile, connects it to your Outcrop
  server by pairing or with a token, moves to the server's HTTPS once you have confirmed its certificate authority,
  checks that the agent can reach that server and nothing else, and adds the `fieldbook` command (`run`, `doctor`,
  `web`, `update`, `uninstall`).
- **The extension:** a panel in the secondary side bar, with sessions you can reopen; Edit this folder, Ask before
  edits, Plan and, behind its setting, Full access; a status line that says what the server is doing; Review and Undo
  for each turn, with git; context from files, selections and problems; goals, subagents and chats; web search per folder;
  the server's model in the server menu, switched for everyone where the server lets this computer
  (`fieldbook setup --allow-switch on`); how many conversations the size of the open session the server keeps ready.
- **The first run in the panel:** install, connect and check, with the same setup as the command line.
- **Privacy:** where the sandbox can start (it needs bubblewrap), commands can change files only in the folder, and
  reach the network only through Fieldbook's proxy, which asks per site unless you chose "Every site"; a session in
  Full access has no sandbox. Doctor and the Privacy panel say what was checked.
  A git repository a command leaves in a subfolder of the project (a `.git`, or a folder made to look like a
  repository), or a changed config or hook of one already there, which your git or VS Code's git extension would
  open and run programs from, is moved aside at once and the panel says so (macOS's sandbox refuses a new `.git`
  outright).
