# Changelog

What changed in each release of Fieldbook. The setup bundle and the VS Code extension are released together, with
one version.

## 0.1.0 (not released yet)

The first release, for Linux on x86-64 and arm64 and for macOS 13.5 or newer, and for Windows 11 on x86-64 as a
preview (Windows 10 1809 or later too, tested through Windows Server 2019), with DeepSeek Harness 0.2.2-rc.5 on Node 24.22.3. The setup bundle for Linux and macOS is
`fieldbook-setup-0.1.0-unix.tar.gz`; Windows' is `fieldbook-setup-0.1.0-windows.zip`.

- **DeepSeek Harness installs about ten times quicker on Windows:** setup and update install it with Fieldbook's own
  installer rather than `npm ci`. I fetch each package's tarball from the address in Fieldbook's lockfile
  (registry.npmjs.org only), check it against the lockfile's sha512 before using any of it, and unpack it into the
  same tree `npm ci --ignore-scripts` makes, with the rules of the npm that ships with the pinned Node: npm's own tree
  decides which optional packages this system leaves out (and what only they need), and npm's own bin-links makes the
  `.bin` links. On CI's Windows runners the install takes 33 to 39 s (2 to 3 s of it the download, 27 to 32 s the
  unpacking), where `npm ci` took 5 to 7.5 minutes, and 435 to 538 s beside it in the same job; setup's install-only
  run takes 95 s rather than about 7 minutes. On GitHub's macOS runner it takes 19 to 23 s, on Linux 5 to 9 s. The
  pin downloads 157 MB on Linux and 229 MB on Windows. CI's
  new `dsh-install-compare` job installs the pin both ways, from nothing, on Ubuntu and on Windows, and compares the
  trees, every path, SHA-256 and link and on Linux every mode: no difference. It is part of the pin gate, so every
  move of the pin proves the installer still makes npm's tree; on Ubuntu it also checks the pin for every other system
  npm could install it on (Linux arm64, musl, macOS, Windows arm64), each system's tarballs read by its rules. A tarball whose sha512 is not the lockfile's stops the
  install, with no fallback, since it may mean tampering; so does a path outside its package, a name Windows cannot
  hold, two names that differ only by case on Windows and macOS, or a lockfile entry that is not a registry tarball
  with a sha512. Where your npm settings ask for something the installer does not do (a registry of your own, a
  certificate authority, `strict-ssl=false`, a token in `.npmrc`, a socks proxy), or the downloads fail, setup says
  so and installs with `npm ci` as before; `FIELDBOOK_DSH_INSTALLER=npm` always does. A proxy is followed as npm
  follows it (`https-proxy`, `proxy`, `HTTPS_PROXY`, `NO_PROXY`). The tarballs are kept in Fieldbook's cache folder,
  only the current pin's, checked again each time they are used, and uninstall removes them. Windows' estimate is now
  two to five minutes (it was four to eight): on a Windows Server 2019 VM with Defender on, my installer took 3.2
  minutes, 2.5 of them unpacking while Defender looked at each file, where npm ci took 3.5. Elsewhere it is now under a minute (it was about two). Found on the way: the tar library npm uses writes each file under
  512 KB on Windows through a file mapping, which libuv flushes to disk at each write; written that way, my installer's
  unpacking took 210 to 363 s on CI, and written plainly, 24 to 46 s.
- **Faster checks and installs on Windows:** setup run again and doctor tell that DeepSeek Harness is whole by each
  file's size, times and file ID (inode and change time on Linux and macOS), kept beside the list of its files at
  install, and read again only a file where those differ, so no file's contents are read where nothing changed:
  2.3 to 4 s on CI's Windows runners (reading every file took 8 to 11 s there, and 240 to 319 s on Windows with
  Defender looking at each). `fieldbook doctor --deep` reads every file, as `fieldbook update` always does; an install
  made by an earlier build is read in full once, then checked the quick way. Setup gives DeepSeek Harness's new folder
  the sandbox's read entry before npm writes into it, so its files inherit it as they are made: the grants after the
  install take 0.2 to 0.4 s on CI, where writing the entry into each of its 95,000 files afterwards took 32 to 64 s.
  And uninstall no longer takes that read access back file by file before deleting the files (27 to 40 s of its
  take-back on CI): it leaves it until the sandbox's group is removed (its SID checked to name nothing any more),
  after which the entries let no one in; where the group stays, it still takes it back, now after the step that
  removes the accounts and before it goes on. The folders you opened are always taken back first. Where
  setup or update replaces DeepSeek Harness with an install of the same version (one that was not whole, or a pin
  that changes its packages but not its version) while a VS Code window or the agent holds it, they say so, and what
  to do (close VS Code, `fieldbook agent stop`), before npm runs, and leave the install there as it was, where before
  setup stopped with an unexpected error.
- **macOS:** setup installs on Apple silicon (also from a terminal under Rosetta) and Intel, from the same bundle, and
  records macOS's own sandbox (Seatbelt, with Fieldbook's profile) once it has checked that it holds; doctor and
  uninstall run there too (tested end to end on GitHub's macOS runners). Undo and attaching a file work there too, through
  macOS's folder-relative calls (`openat` and the others), with Apple's git or Homebrew's.
- **Windows, a preview:** setup (`setup.cmd`, Windows PowerShell 5.1) and the panel's first run install into
  `%LOCALAPPDATA%\Fieldbook`; the agent's commands run as a sandbox account of their own at Low integrity, kept off
  the network except through Fieldbook's proxy by Windows' filters, after one administrator (UAC) prompt; the folders you
  open are given to that account and taken back by **Forget this folder** or uninstall; a folder gets new
  permissions (a new project SID) at the first session after the agent starts, and when you move a file or folder
  out of it: I watch the folder for what leaves it and look each object up by its file ID, so a move out renews the
  folder and a delete, a rename inside it or an editor's save does not (a delete to the Recycle Bin is a move, and
  thousands at once count as a move; a file deleted or saved over while another program, such as an antivirus, still
  holds it open counts as deleted at once where Windows has already taken its last name, as Windows 11 and Server 2022
  do, since nothing can bring it back out then, and otherwise is looked for again about two seconds later, and counts as moved if it is there under a name outside
  the folder; one still held is looked for again, less often each time (at most six seconds apart), for up to half
  a minute, as an indexer or Defender can hold a file just saved over on Windows 11, and counts as moved unless it is gone, or back inside the
  folder, by then, or when a turn starts or ends there before that (so no turn's commands run with it undecided),
  and the agent's log says what the look found when something counts as moved; a file that comes in and cannot be
  opened is looked at again too, as on Windows Server 2019 a file whose delete is
  still pending cannot, unless it comes under `.git` or another protected name: it counts as moved in unless it is
  gone, or has the folder's permissions, by then); files and
  folders moved out of a folder stay writable by that folder's commands until its permissions are next renewed: what
  you move out while a turn works there, until that turn ends and I have renewed the folder (seconds; under a minute
  for a big one), and what you move out while no turn runs there is renewed away before the next turn's commands run;
  what is moved in with permissions of its own, or into `.git` or another protected name, renews it too (I look at
  everything that comes in, whatever its creation time says, and count as its own any entry that would let any
  command write it, or, under a protected name, a deny that does not cover every write; more than 2,000 new files in
  a minute, an install, renew the folder after the turn instead of being looked at one by one); a protected file or folder
  that does not exist yet (`.envrc`, `.vscode` and the like) can still be made by a command: it stays writable until
  my watch denies it, usually within a second, and what was put in a new folder by then stays, as does what the
  command that made it still has open (on Linux it stays writable for that command's run; a Mac refuses it), and the
  turn's summary warns about it; a link (a junction or a symbolic link) at a protected name is taken off that name,
  since a deny on a link does not stop a command going through it: one a command made is removed (the link, never what
  it leads to), and any other is moved aside, since its owner does not say who put it there; I also look at a
  protected folder again after its deny, and at the top's protected names as each session starts and ends, for a
  folder made a junction in place; the only link I keep is one that was there when I first prepared the folder, with
  the deny on the link itself, named in doctor; a link that cannot be taken off stops the folder's commands until it
  can; a hard link made at a protected name gets the deny on the file itself, so its
  other names are refused too; a file or folder moved under a protected name is denied once my watch sees it, not
  behind another folder's renewal, and when changes come too fast to look at one by one I look through the protected
  names again at once; what a renewal cannot put right is said in doctor; every four
  hours it is renewed anyway once idle a minute; where I cannot watch a folder (not NTFS on this computer: a share,
  FAT, a ReFS Dev Drive) doctor says so and the setting fieldbook.windows.unwatchedFolders chooses: renew before the
  commands of the first turn after an idle spell run (the default; that turn waits while the whole folder is walked)
  or in the background after each turn (no turn waits; what is moved out between turns stays writable by the next
  turn's commands); a folder is never renewed while a turn runs there (a session that joins a running turn shares
  it), but what comes under a protected name is denied as soon as my watch sees it; the four-hourly renewal runs only while the agent
  runs; the watch
  keeps the folders above a folder from being renamed, so I stop watching a folder after an hour with no turn there
  (the next turn renews it first); a command of the folder still running then (a dev
  server left in the background) does not hold this up: it keeps its own permissions, so it goes on working, but until
  it ends what you moved out can still be written through it, by it and by later commands that change what it runs or
  reloads, and it can make files in a moved-out folder that any command can write later; the panel notes such a
  command quietly, with **Stop**, and doctor too, and with the setting `fieldbook.windows.stopOlderCommandsOnNewSession`
  (off by default, kept in the state folder's `windows-settings.json`) a new session in the folder stops them (never a
  running turn's, nor one whose session the agent did not name) and says what it stopped; your own files and folders in it
  whose permissions let CREATOR OWNER, OWNER RIGHTS or Everyone write them are rewritten at those times too (each
  file's owner and permissions read in one call) and put back
  by Forget and uninstall; Forget leaves a hard-linked file as it protected it (readable, not changeable, by commands)
  where it cannot tell that the file's other name is still that file (a reinstall replaced it), and says so in the log (past 1,000 of them in a folder they are left as they are and doctor says so; the folder's
  commands still run); a folder whose parent passes a write to the sandbox (CREATOR OWNER's or OWNER RIGHTS', as at the top of a
  drive, or Everyone's) is made to stop inheriting it, and is put back as it was by **Forget this folder** or
  uninstall; commands are
  PowerShell's, with your own execution policy for that PowerShell (Group Policy's, yours, the computer's), so the agent
  can run the project's unsigned `.ps1` files where your policy lets them run, and not under AllSigned or Restricted
  (RemoteSigned and Unrestricted let any script run there, unsigned and downloaded ones too, since Windows
  PowerShell 5.1 counts every file in the sandbox as downloaded; a PowerShell a command starts has the command's
  value; what cannot be read counts as Restricted); Undo and attaching go through Windows' handle-relative calls. A preview because the Windows sandbox
  has not yet passed an independent test of whether commands can get out of it: do not rely on it to contain commands
  you would not run yourself.
- **The server's model:** pairing can ask that this computer may switch the server's model (`--allow-switch on|off`, or a
  box in the first run; off unless chosen); the server menu offers the server's other model and switches it where
  the server allows, and a session says when the model changed under it.

- **Setup:** installs a pinned copy of DeepSeek Harness, checked against its lockfile, connects it to your Outcrop
  server by pairing or with a token, moves to the server's HTTPS once you have confirmed its certificate authority,
  checks that the agent can reach that server and nothing else, and adds the `fieldbook` command (`run`, `doctor`,
  `web`, `update`, `uninstall`). The pin gives DeepSeek Harness's packages one shared copy of zod 4.6.6 (an
  `overrides` entry in `pin/package.json`): the install is about 39,000 files, under 1 GB. On Windows it takes five
  to ten minutes, nearly all of it writing those files.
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
  Files in the folder that are hard links to files elsewhere (pnpm's `node_modules`, linked into its store) are kept
  read-only to commands on every system, so that a command cannot change the store every other project runs code
  from: on Linux and macOS from Fieldbook's look through the folder when a session starts and before each tool call,
  and a folder it could not look through whole is read-only to commands. Removing or reinstalling `node_modules` in
  such a project is for a terminal outside the sandbox, or set `packageImportMethod: copy` in `pnpm-workspace.yaml`.
