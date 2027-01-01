# Fieldbook user guide

Fieldbook is a coding agent in a VS Code panel. The model behind it runs on your own Outcrop server, on your own
network. This guide is for people who run such a server at home (often on StartOS) and use VS Code. You do not need
to know much about Linux or security to follow it.

Fieldbook works much like Claude Code or Copilot's agent: you ask in a panel, the agent reads your code, changes
files and runs commands. Three things are different, and most of this guide follows from them:

- **Your server is usually slower than a cloud model, and may answer one request at a time.** The panel tells you what
  the server is doing and how long it will take. See also [Working with a local model](local-model.md).
- **The agent works in a sandbox, where the sandbox can start.** There, its commands can change files only in the folder
  you have open, and cannot use the network until you allow it (unless you chose "Every site"). Doctor and the Privacy
  panel say whether the sandbox works on this computer; see
  [When the sandbox cannot start](#when-the-sandbox-cannot-start). A session in Full access has no sandbox at all.
- **Turns can be undone.** With git installed, Fieldbook keeps a snapshot of the folder before and after each turn,
  within [some limits](#what-the-checkpoints-cover-and-what-they-do-not).

Two words used throughout: **the agent** is DeepSeek Harness, a program that runs in the background on this computer.
One agent serves every VS Code window and the `fieldbook` command; it starts when something needs it, and stops by
itself after ten minutes with nothing to do. **The model** is what answers it, on your Outcrop server.

Contents:

1. [What you need](#what-you-need)
2. [Install](#install)
3. [Connect to your server](#connect-to-your-server)
4. [The panel](#the-panel)
5. [A turn](#a-turn)
6. [Commands and the network](#commands-and-the-network)
7. [Changes: Review and Undo](#changes-review-and-undo)
8. [Giving context](#giving-context)
9. [Long sessions](#long-sessions)
10. [Goals and subagents](#goals-and-subagents)
11. [The server's model](#the-servers-model)
12. [Web search](#web-search)
13. [Notifications, the badge and the status bar](#notifications-the-badge-and-the-status-bar)
14. [Several folders in one window](#several-folders-in-one-window)
15. [The Privacy panel](#the-privacy-panel)
16. [Settings](#settings)
17. [Commands and keys](#commands-and-keys)
18. [Troubleshooting](#troubleshooting)
19. [Updating](#updating)
20. [Uninstalling](#uninstalling)

## What you need

- **Linux** on x86-64 or arm64, with glibc 2.28 or newer (Ubuntu 20.04, Debian 10, Fedora 29 or later). It is tested on
  Ubuntu 24.04, Debian 12 and Fedora 45, and earlier on Ubuntu 22.04 and Debian 13.
- **Or macOS 13.5 (Ventura) or newer**, on Apple silicon or Intel. It is tested on GitHub's macOS runners (Apple
  silicon).
- **Or Windows 11** on x86-64, or Windows 10 version 1809 or later (1809 is tested through Windows Server 2019, which
  is the same build; arm64 is expected to work, and is not tested). It is tested on GitHub's Windows runners (Windows
  Server 2025), on a Windows 11 machine and on Windows Server 2019. You need an
  administrator's permission once, for the sandbox (see [Install on Windows](#on-windows)), and you must be signed in
  to Windows itself, with your password, PIN or face: not over SSH with a key alone.
  **Windows is a preview.** Linux and macOS are supported; on Windows, setup, the sandbox and the panel work, but the
  Windows sandbox has not yet passed an independent test of whether the agent's commands can get out of it. Until it has, do not rely on it to contain commands you would not run yourself.
- **VS Code 1.106 or newer.** The folder you work on must be on this computer: remote folders (SSH, WSL, containers)
  are not supported yet.
- **An Outcrop server** on your network, and a way to approve this computer there: you are signed in to its console,
  or you can make a token in it.
- **1.5 GB of free disk space**, and the programs `curl` (or `wget`), `tar`, `xz` and `sha256sum`. Most systems have
  them; a Mac has what it needs (`curl`, `tar` and `shasum`), and so does Windows (Windows PowerShell 5.1).
- **On Linux, `bubblewrap`, for the sandbox.** Without it Fieldbook still works, but the agent's commands can use the
  network without asking, reach your desktop session (your screen, keyboard and clipboard) and read Fieldbook's token.
  See [When the sandbox cannot start](#when-the-sandbox-cannot-start). A Mac needs nothing for it: Fieldbook uses
  macOS's own sandbox.
- **`git` 2.25 or newer, for Undo.** Without it, turns cannot be undone. On a Mac, Undo uses Apple's git, or
  Homebrew's when Homebrew's folders belong to you and the admin group (as Homebrew makes them) and nobody else can
  write to them. On Windows, Git for Windows, installed for everyone (in Program Files) or for you alone (its
  installer's "only for me"), where nobody but you, SYSTEM and the administrators can change it.

On Ubuntu or Debian: `sudo apt install bubblewrap git`. On a Mac, git comes with Apple's command line tools
(`xcode-select --install`) or Homebrew (`brew install git`); setup checks for them without opening Apple's install
dialog.

The install downloads Node from nodejs.org (about 30 MB) and DeepSeek Harness from registry.npmjs.org (about 160 MB; 230 MB on Windows),
so this computer needs the internet to install. After that, Fieldbook itself talks only to your server, except when
you install or repair it. What else leaves your network is your choice: web search, and the sites you allow the
agent's commands to reach.

DeepSeek Harness is installed from Fieldbook's lockfile, which names every package it needs with its exact version and
a hash of it. Fieldbook installs it itself: it downloads each package from registry.npmjs.org, checks it against the
lockfile's hash before using any of it, and unpacks it where `npm ci` would, as npm would, with the rules of the npm
that comes with Fieldbook's Node (which packages this system needs, and the links in `node_modules/.bin`). No
package's install script runs. This is much quicker than `npm ci` on Windows. The downloads are kept in Fieldbook's
cache folder (the current pin's only), checked again each time they are used, so installing the same pin again (a
repair) does not download them again; uninstall removes them.

- **A package that is not the lockfile's** stops the install, and setup says so. It means that what arrived is not
  what Fieldbook was built with: something changed it, at the registry or on the way. Do not work around it; report it.
- **Your npm settings.** Setup reads them as npm would (your `.npmrc`, and `npm_config_*` variables). A proxy is
  followed as npm follows it: npm's `https-proxy` or `proxy`, otherwise `HTTPS_PROXY`, with `NO_PROXY` (npm does not
  use `HTTP_PROXY` for the registry, and neither does setup). Where a setting asks for something Fieldbook's installer
  does not do (a registry of your own or a mirror, a certificate authority of your own, `strict-ssl=false`, a token in
  `.npmrc`, a socks proxy), or the downloads fail, setup says so and installs with `npm ci` instead, which takes longer
  (several minutes on Windows). To always use `npm ci`, set `FIELDBOOK_DSH_INSTALLER=npm`.

## Install

There are three ways in. They end in the same place, so pick the one that suits you.

Fieldbook has no release yet. Until there is one, you build its two pieces, the setup bundle and the extension,
yourself. (Once a release exists, you download them instead and skip this.)

1. Install Node 24 (from nodejs.org, or your system's packages if they have version 24).
2. Get this repository: `git clone https://github.com/paulscode/fieldbook`, then `cd fieldbook`.
3. Run `npm ci` to fetch what the build needs.
4. Run `npm run build:setup`. It makes the setup bundle, `dist/fieldbook-setup-0.1.0-unix.tar.gz`.
5. Run `npm run package --workspace extension`. It makes the extension, `extension/fieldbook-0.1.0.vsix`.

To install the extension: in VS Code, open the Extensions view, click its "…" menu, choose **Install from VSIX…** and
pick `fieldbook-0.1.0.vsix`. (Or run `code --install-extension extension/fieldbook-0.1.0.vsix`.) The Fieldbook panel
appears in the secondary side bar, on the right, beside Chat. You can drag it elsewhere like any view.

### From the panel

1. Install the extension (above).
2. Open a project folder in VS Code, and trust it when VS Code asks.
3. Open the Fieldbook panel. Where Fieldbook is not set up, the panel is the setup guide, with three steps:
   - **1. Install the agent.** Click **Install**. It installs DeepSeek Harness (an open-source coding agent) into
     `~/.local/share/fieldbook`, Fieldbook's settings into `~/.config/fieldbook`, and a `fieldbook` command into
     `~/.local/bin`. Nothing else is touched. It takes under a minute on a fast connection (two to five minutes on Windows). **Show details** shows what setup is saying;
     **Cancel** stops it, and keeps nothing but Node's download (on Windows, also the sandbox's accounts, where you had
     already answered Windows' prompt: **Install** again finishes setup, and `fieldbook uninstall` then removes
     everything).
   - **2. Connect your server.** First open pairing in your Outcrop console: **Connect → Pair a device** (or the
     **Fieldbook** tile) **→ Open pairing**; it stays open for ten minutes. Then, in the panel, type the server's name (the one
     in the address of its Outcrop console, for example `YOUR-SERVER.local`), choose how commands may use the network
     (see [Commands and the network](#commands-and-the-network); "Ask per site" is the default), leave web search off
     unless you want it, and click **Connect**. VS Code asks you to confirm: "Send your prompts and code to YOUR-SERVER.local?"
     Then approve the computer in the console, or paste a token (see [Connect to your server](#connect-to-your-server)).
   - **3. Check.** Fieldbook checks everything and says what it found, in plain words: the server answers, HTTPS or
     plain HTTP, this computer's token works, nothing is configured to leave your network, the sandbox works, and how
     long a first test question took. The first question is the slow one.
4. Read the short "How it works here" and click **Start**. VS Code then opens the walkthrough "How Fieldbook works"
   (below).

If setup has already been run on this computer (in a terminal), the panel ticks the steps that are done and shows only
what is left.

**On Windows** the panel runs the Windows setup it carries (`setup.ps1`, with Windows PowerShell), and installs into
`%LOCALAPPDATA%\Fieldbook`, with the command `bin\fieldbook.cmd`. Soon after you click **Install** (once Node, about
30 MB, is downloaded), and before DeepSeek Harness is installed, the panel says that Windows is about to ask for an
administrator's permission (once, for the sandbox's accounts and network filters; see [On Windows](#on-windows)). Answer **Yes**, or have an administrator
type their password. If the prompt is answered **No**, or goes unanswered until Windows closes it (Windows reports both
the same way), setup goes on without Fieldbook's sandbox, and the Install step says so when it is done, with **Set up
the sandbox**: it runs setup again, which finds DeepSeek Harness installed and asks again after its first checks,
without the long install (in a terminal, `fieldbook setup` does the same). **Cancel** ends setup and everything it started.

The panel cannot apply the Ubuntu sandbox fix, because that needs `sudo`. If it is needed, setup says what to run in a
terminal (see [The AppArmor fix](#the-apparmor-fix-ubuntu-2404-and-later)).

### From a terminal

```sh
tar -xzf dist/fieldbook-setup-0.1.0-unix.tar.gz
cd fieldbook-setup-0.1.0-unix
./setup.sh --server YOUR-SERVER.local
```

Setup goes through seven steps and says what it finds in each. It pairs this computer with your server (or asks for a
token), moves to HTTPS once the server's certificate is checked (see
[HTTPS and the fingerprint check](#https-and-the-fingerprint-check)), and ends by asking your server a first question:
"Your server answered in 24 s (the first question is the slow one)."

Then install the extension and open the panel: it finds what setup installed and starts.

You can run setup again at any time (`fieldbook setup`). It changes only what is not as it should be, and says "Nothing
changed" when everything is. Every option is in [`setup/README.md`](../setup/README.md), and `fieldbook setup --help`
lists them.

#### On Windows

The Windows bundle is the same folder in a zip, `dist/fieldbook-setup-0.1.0-windows.zip`. Unpack it (Explorer's
**Extract all**, or `Expand-Archive`), then in PowerShell or a command prompt, in that folder:

```bat
setup.cmd --server YOUR-SERVER.local
```

`setup.cmd` runs `setup.ps1` with Windows PowerShell, setting its execution policy aside for that one run (Windows
refuses `.ps1` files by default). It is the same as
`powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 --server YOUR-SERVER.local`, and takes the same options
as `./setup.sh`.

What is different on Windows:

- **One administrator prompt, for the sandbox.** The agent's commands run as an account of their own,
  `fieldbook-sandbox` (or `fieldbook-sandboxnet` when you allow commands the network), in a group
  `fieldbook-sandboxes`, never as you: they can write only in the session's folder, cannot read your profile
  (Fieldbook's token included), and reach the network only through Fieldbook's proxy. Making those accounts and
  Windows' network filters for them needs an administrator, once: Windows asks for that permission (UAC) at the end
  of step 1, before DeepSeek Harness is installed (which takes two to five minutes on Windows), so stay for it. If you
  are not an administrator, someone who is types their password there. Setup asks again only when
  something of the sandbox is missing or not as it made it: an account or their group removed or made anew, or the
  passwords Windows keeps for you gone. The accounts are hidden from the sign-in screen; you see them in Settings →
  Accounts → Other users.
- **One person per computer, for now.** If the sandbox is already set up for another Windows account on this
  computer, setup says so and leaves it as it is; Fieldbook then runs without its sandbox for you (below).
- **Without the sandbox** (a sign-in with an SSH key alone, where Windows cannot keep its accounts' passwords for you;
  Secondary Logon turned off; PowerShell restricted by an application-control policy; or the prompt was answered no, or
  not answered in time),
  Fieldbook still works, and says why: DeepSeek Harness's own, weaker sandbox keeps the agent's commands to the
  project folder for writes, but they run as you, can read your files and use the network.
- **The folders.** Everything is in `%LOCALAPPDATA%\Fieldbook` (`data`, `config`, `state`, `cache` and `bin`), nothing
  in your roaming profile. The `fieldbook` command is `bin\fieldbook.cmd`, which setup adds to your own PATH: open a
  new terminal to type just `fieldbook`.
- **The folders you open.** The first time a session runs in a folder, Fieldbook gives the sandbox's group write
  access to it and labels it Low integrity (which also lets your own Low-integrity programs, such as a browser's
  sandboxed parts, write there), denies it every `.git` and the editor's settings in it, keeps it from changing the files in it that are hard links
  to files elsewhere (such as pnpm's `node_modules`), and looks it through again
  each time the agent starts working there after an idle spell; while the agent works there, a new repository is moved
  aside at once (see [A new repository in the project](#a-new-repository-in-the-project)). A big folder takes a few
  seconds the first time, and again each time it gets new permissions (below); looking it through again takes less,
  but grows with the folder (it reads every file's link count). A file or folder you move out of a folder keeps the
  folder's permissions (Windows moves them with it), so Fieldbook gives the folder new permissions when you do, after
  which what you moved out can no longer be written by the agent's commands started from then on (by its path, or
  through a link back into the folder). Fieldbook watches the folder, while the agent runs, for files and folders
  that leave it, and looks each one up by its file ID: one that is still on the drive outside the folder was moved
  out; one that is gone was deleted. Deleting files, renaming or moving them inside the folder, and an editor saving a
  file (it writes a new one and renames it over the old) do not cause a renewal; but some deletes are moves (a delete
  to the Recycle Bin, as Explorer and VS Code do by default, moves the file into the drive's Recycle Bin), and when
  thousands of files go at once (an install) Fieldbook cannot look at each and counts that as a move too. A file
  deleted or saved over while another program still has it open (an antivirus scanning new files, an indexer) counts
  as deleted at once where Windows has already taken its last name, as Windows 11 and Server 2022 do: nothing, not even
  the program holding it, can bring it back out then. Where it is still there under its name for a moment (Windows
  Server 2019), and for a folder, Fieldbook looks for it again about two seconds later: gone, it was deleted; every name of it
  back inside the folder, nothing; a name outside the folder, moved. One still held open then is looked for again,
  less often each time (at most six seconds apart), for up to half a minute (an indexer or Defender can hold a file
  just saved over that long), and counts as deleted once it is gone, as nothing once every name of it is back
  inside, or as moved if it is still held after that, or when a turn starts or ends in the folder first. When
  something counts as moved, the agent's log says what Fieldbook found (a name outside the folder, a delete still pending, a Windows error). A file that comes into
  the folder and cannot be opened is looked at again once (on Windows Server 2019, a file whose delete is still pending cannot be: an editor's save over a file another
  program holds can leave one): Fieldbook looks at it again about two seconds later, and it counts as moved in (a
  renewal) unless it is gone or has the folder's permissions by then; under `.git` or another protected name it is not
  waited for, and gets its deny at once. A turn that starts in the folder while any of these waits waits up to a
  second and a half for them. So
  **files and folders you move out of a folder stay writable by that folder's commands until its permissions are
  next renewed**: what you move out while a turn is working there, until that turn ends and
  Fieldbook has renewed the folder (seconds; under a minute for 100,000 files on a small Windows Server); what you
  move out while no turn runs there is renewed away before the next turn's commands run (that turn waits for it if
  it starts within a few seconds of the move). Fieldbook does not renew a folder while a turn runs there: it goes
  through every file in it, which would keep the turn's commands waiting; a session or subagent that starts while
  another turn runs in the folder shares that turn's permissions, and the folder is renewed once the turn ends. A file
  or folder moved under `.git`, `.husky` or another protected name is denied to the agent's commands as soon as
  Fieldbook's watch sees it, during a turn too: usually within a second, longer while a renewal of a big folder runs.
  Until then the agent's commands can write it, and a command that opened it before keeps what it opened. When
  thousands of changes come at once, Fieldbook looks through the folder's protected names again right away and denies
  what lacks the deny. The other way too: a file or folder moved into the folder
  from elsewhere keeps the permissions it had there, and one moved into `.git`, `.husky` or another protected name
  (from inside the folder too) has no deny entry yet; Fieldbook looks at everything that comes in (a file just made
  there included: its creation time is no guide, since a command can change it), and renews the folder where its
  permissions are not what the folder gives: another folder's permission, or an entry of its own that would let any
  of the agent's commands write it (Everyone's, say), or, under a protected name, no deny that covers every write.
  Looking at a new file takes about half a millisecond, so when more than 2,000 come into one folder within a minute
  (an install), Fieldbook stops looking and renews the folder once the turn ends, as it would for thousands of files
  gone at once. If a renewal cannot put something right (an entry for one project that you gave a file yourself, say),
  Fieldbook says so in its log and in `fieldbook doctor` instead of renewing again and again. And every four hours a folder's permissions are renewed anyway, once
  no turn has run there for a minute, for what Fieldbook cannot see (a copy that keeps the permissions, made to
  another drive): only while the agent runs (it stops ten minutes after the last VS Code window or command), only for
  folders used since it started, and not for a folder it no longer watches (whose next turn renews it first anyway);
  in a big folder that renewal takes up to a minute, and a turn that starts meanwhile waits for it. A command of the agent's can make Fieldbook renew a folder after its turn (by moving one of its own
  files out to its own temporary folder, say); that costs the renewal's time, in the background, and the next turn
  waits only if it starts before the renewal is done. Where Fieldbook cannot watch a folder at all (not on NTFS on
  this computer: a network share, a FAT drive, or a ReFS Dev Drive, where Windows gives no notes with file IDs),
  `fieldbook doctor` says so, and the setting `fieldbook.windows.unwatchedFolders` says what Fieldbook does there:
  `renewBeforeCommands` (the default) renews the folder before the agent's commands run at the first turn after an
  idle spell (not when a turn joins one already running there), and that turn waits while it walks all of the folder
  (about 0.4 ms a file, some 40 seconds for 100,000 files); `renewAfterTurns` renews it in the background once each
  turn ends, so no turn waits, but what you move out of the folder after that renewal, between turns, stays writable
  by the next turn's commands until the folder is renewed again. Keep projects on an NTFS drive of this computer for
  full protection without waiting. While Fieldbook
  watches a folder, Windows refuses to rename or move the folders that hold it (it says they are in use, as it does
  while VS Code has the folder open); the folder itself can still be renamed. So Fieldbook stops watching a folder
  once no turn has run there for an hour (the next turn there renews it first, then watches it again), and when the
  agent stops (`fieldbook agent stop`) or you forget the folder. A command of the agent's that is still running then
  (a dev server or a watcher it left in the background, say) does not hold this up: it keeps its own permissions in
  the folder, so its work goes on. But until it ends, what was moved out of the folder can still be written through
  it: by it (as on Linux and macOS, where a command that had a file open before you moved it can go on writing it; on
  Windows it can also open the file again by its new name), and by any later command that changes what it runs or
  reloads (a dev server or a watcher reloading the project's code, a test runner in watch mode). Such a command can
  also make new files in a folder you moved out with permissions of their own that let any command write them, and
  those stay so after it ends. Stopping it ends all of that. While a command from before the folder's last new permissions still runs, the panel notes it quietly in that
  folder's windows (which command, and that what was moved out can still be written through it), with **Stop**, and
  `fieldbook doctor` says so too (with the process to end in Task Manager); the note goes when the command ends. To
  have such commands stopped for you, turn on `fieldbook.windows.stopOlderCommandsOnNewSession`
  ([Settings](#settings)): a new session in the folder then stops them (never a command of a session whose turn is
  running, in Full access too, nor one whose session the agent did not name), and the panel says what it stopped.
  Fieldbook keeps at most 16 earlier generations of a folder's permissions for such commands; past that, the oldest
  one's commands can no longer write in the folder. Where the folder above it lets anyone change what is made inside (`CREATOR OWNER` or `OWNER
  RIGHTS`, as a folder made at the top of a drive, such as `C:\dev`, inherits `CREATOR OWNER`; or Everyone's write),
  Fieldbook changes the folder's permissions so that those no longer pass into it, and puts them back as they were
  when you forget the folder or uninstall (unless you changed them since: then it takes off only its own). When it
  gives the folder new permissions, it does the same to your own files and folders inside it whose permissions let
  `CREATOR OWNER`, `OWNER RIGHTS` or Everyone write them (as some unpacked archives have), and puts them back when
  you forget the folder or uninstall. Fieldbook changes no more than 1,000 of those in a folder: past that it leaves
  them as they are and `fieldbook doctor` says so, from the folder's last new permissions on (the agent's commands still run there, and those files stay
  writable by the agent's commands of other folders until you change their permissions, letting them inherit from
  their folder). Fieldbook takes all of that back when you uninstall it.
- **Forgetting a folder.** **Forget this folder**, in the [Privacy panel](#the-privacy-panel), takes all of that back
  for the folder open in VS Code, now (not while a session runs there). The next session in that folder gives it
  again. A file in the folder that was a hard link when Fieldbook protected it is put back through one of its other
  names; where Fieldbook cannot tell that a name is still that same file (a build or an install replaced one of the
  names since: seen after a reinstall of `node_modules` broke three of its hard-link pairs), it leaves that file as it
  protected it (the agent's commands can read it but not change it, and your own access is as before), and Forget says
  which: to put it back yourself, let it inherit its folder's permissions again (Properties → Security →
  Advanced → Enable inheritance).
- **Commands run in PowerShell**, not bash: PowerShell 7 where it is installed for everyone, Windows PowerShell 5.1
  otherwise. The panel's command cards and approvals show them as PowerShell, and the commands Fieldbook types into a
  terminal for you (setup, doctor, update) are PowerShell's, in a Windows PowerShell terminal. Tools installed in your profile (Python from the Microsoft Store, scoop, nvm, cargo) cannot be read by the
  sandbox's account; tools installed for everyone (in Program Files) work. Git Bash and its Unix tools (`bash.exe`,
  `sh.exe`, hooks run through `sh`) do not run in the sandbox; `git.exe` does.
- **A project's `.ps1` scripts run as they would for you.** The sandbox's account has no execution policy of yours,
  so I give each command yours, for the PowerShell it runs in: the first that is set of Group Policy's, yours
  (`Set-ExecutionPolicy -Scope CurrentUser`) and the computer's, and otherwise PowerShell's default (on Windows 11,
  Restricted for Windows PowerShell 5.1, and RemoteSigned for PowerShell 7, set in the file it installs). A
  `PSExecutionPolicyPreference` in Fieldbook's environment is not taken as yours: setup runs with
  `-ExecutionPolicy Bypass`, which sets it. A policy written as `Default`, one PowerShell does not know, and a setting
  that is there but that I cannot read (a registry value I may not read, a `powershell.config.json` that is a link,
  too big, or not plain JSON) count as Restricted; a setting that is not there counts as not set.
  - RemoteSigned and Unrestricted let scripts run in the sandbox unsigned, downloaded ones too: Windows PowerShell 5.1
    counts every file there as downloaded, so RemoteSigned would refuse them all.
  - AllSigned and Restricted are kept, so under them the agent's commands refuse what yours would. Under AllSigned
    the sandbox's account trusts no publisher of yours (its certificate store is its own), so a script signed by a
    publisher only you trust is refused there.
  - A PowerShell a command starts has the command's value: on Windows 11's defaults, a PowerShell 7 command that runs
    `powershell -File` runs the script, where your own Windows PowerShell would refuse it.
  - Where Group Policy sets RemoteSigned for the whole computer, Windows holds the sandbox to it, and its Windows
    PowerShell refuses unsigned scripts.

  The execution policy is not what keeps your computer safe from the agent's commands (a command can run a script's
  text without its file); the sandbox is.

**On a Mac** the same bundle and the same `./setup.sh` work (its contents are only
text, so Gatekeeper has nothing to check). Setup takes the Node for your Mac's processor, Apple silicon or Intel, also
from a terminal running under Rosetta, and checks macOS's own sandbox (below). Its folders are the same as on Linux:
`~/.local/share/fieldbook`, `~/.config/fieldbook`, `~/.local/state/fieldbook`, `~/.cache/fieldbook`, and the
`fieldbook` command in `~/.local/bin`. macOS does not put `~/.local/bin` on your PATH; setup says so, and how to add it
in `~/.zprofile` (zsh, the Mac's shell, reads it when a terminal opens):

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile
```

### From Outcrop's Connect page

In your Outcrop console, open **Connect** and choose **Fieldbook**. The page leads with pairing, in three steps:
**Open pairing** there; type the server's name it shows (with a port, when its API is not on the usual one) in the
panel and click **Connect**, or run `fieldbook setup --server NAME` in a terminal; then approve the computer on that
page (see [Pairing](#pairing-recommended)). The page says **Connected** once the computer's first request arrives.
(An older Outcrop goes straight to the token below; pair from **Connect → Pair a device** there.)

Where pairing will not do, choose **Make a token by hand instead**. The console makes a token named for Fieldbook,
and shows it with the server's name and the setup command:

1. In the panel, type the server's name and click **Connect**. With pairing closed, it says "Pairing is not open"
   and offers **Paste a token instead**: choose it, and paste the token. Or, at a terminal, run `fieldbook setup
   --server NAME` (or, before Fieldbook is installed, the setup bundle's `./setup.sh --server NAME`), answer no when
   it asks to pair, and paste the token.
2. Install the extension, if setup ran at a terminal. Its panel finds what setup installed.

### The walkthrough: how Fieldbook works

"How Fieldbook works" is a short walkthrough on VS Code's Welcome page, about the three things that work differently
from Claude Code: the sandbox, the status line, and undo. Its four steps:

1. **Commands run in a sandbox**: they stay in this folder, and the agent asks before it changes anything outside it.
2. **Commands and the network**: with "Ask per site", the panel asks the first time a command reaches a site.
3. **The status line says what the server is doing**, with numbers, and how to stop a turn.
4. **Review and undo what a turn changed.**

It opens by itself after the first run's **Start**. Open it again at any time with **Fieldbook: How Fieldbook
Works**.

## Connect to your server

Fieldbook needs a token from your server: a key that lets this computer use the model. There are two ways to get one.
Either way, the token is kept in a file only you can read, and it is never shown, logged or put in VS Code's settings.
Where the sandbox works, the agent's commands cannot see it. The agent's own file tool can still read it, as it can
read any file you can (see [What the sandbox does not do](#what-the-sandbox-does-not-do)).

### Pairing (recommended)

Pairing brings the token to this computer without copying it.

1. **Open pairing on the server.** In your Outcrop console: **Connect → Pair a device** (or the **Fieldbook** tile)
   **→ Open pairing**. (Or run `outcrop pair open` on the server.) Pairing stays open for ten minutes. On a newer
   Outcrop, the Fieldbook tile also shows the server's name to type, as Fieldbook takes it.
2. **Start pairing on this computer.** Click **Connect** in the panel, or run setup. Fieldbook shows a code and a name:

   ```text
   Approve this computer in your Outcrop console
      Code   WXYZ-4821          Name   my-laptop
   ```

   The name is this computer's host name. (At a terminal, setup lets you change it.)
3. **Approve it in the console.** On the same page, check that the code matches, click **Approve…**, then type its
   last four characters. (Or run `outcrop pair approve WXYZ-4821` on the server.)

The token arrives by itself. If the request is rejected, setup stops and says so. If nobody approves it in time, or
the server restarts meanwhile, Fieldbook says so and you can start again. **Paste a token instead** stops the pairing;
nothing is stored.

Pairing asks for the model (and the web tools, with **Web search** on). Tick **Allow this computer to switch the
server's model** (or run `fieldbook setup --pair --allow-switch on`) to ask that this computer may also switch the
server's model for everyone (see [The server's model](#the-servers-model)). It is off unless you tick it, and the
person approving sees it on its own line and may leave it out.

### Pasting a token

Where the server is older than pairing, or you prefer it: make a token in the Outcrop console (under **Access**, or
on the **Connect** page), then paste it where Fieldbook asks. In the panel the field is hidden as you type. At a terminal,
setup asks for it, or reads it from a file with `--token-file FILE`.

### HTTPS and the fingerprint check

Over HTTPS, nobody on your network can read what Fieldbook sends, or pose as your server. Your Outcrop server signs
its HTTPS with a certificate authority of its own: the console's, or, on StartOS, StartOS's own root. This computer
does not know that authority yet, so Fieldbook checks it once, like this:

1. Fieldbook fetches the server's certificate authority.
2. It works out the authority's **fingerprint**, a long SHA-256 number. If something on your network were posing as
   your server, the fingerprint would be different.
3. It compares that fingerprint with one that came another way:
   - **From pairing.** Where you paired, and the authority can sign only for your server's own names and addresses
     (as the Outcrop console's can), pairing's word is enough and you are not asked. If you named the server by its
     address rather than its name, you are asked to compare: an authority that names the server by name, as the
     console's does, cannot vouch for a bare address.
   - **From you.** Otherwise VS Code shows the fingerprint: "Is this the fingerprint your Outcrop console shows for
     YOUR-SERVER.local?" Open the console's **Connect → HTTPS for apps** (or run `outcrop console ca` on the server;
     with an older Outcrop on StartOS, take StartOS's root certificate authority from StartOS's own settings) and
     compare. Only if they match, choose **They are the same**. A StartOS root can sign for any site, so
     Fieldbook takes it only on your word, and says so.
4. Fieldbook checks that the server answers over HTTPS with that authority, and keeps it in its own folder.

**If the fingerprints differ, choose Cancel, and do not switch to plain HTTP.** Something on your network may be
posing as your server. Check the console again, or ask whoever runs the server.

**Who trusts the authority.** It is not added to your system. Fieldbook's own requests trust it for your server alone.
The agent trusts it for whatever it may sign: for the console's authority that is your server alone; for a StartOS
root it is any site. Only the agent's own process trusts it: the commands it runs do not, in the sandbox or outside
it, even with Full access. "HTTPS" in [`setup/README.md`](../setup/README.md) has the details.

**Plain HTTP** works, but your prompts, your code and the token then cross your network unencrypted, and another
device on it could pose as the server: it could answer as the model, and the agent would act on what it says. Choose
it only on a network you trust. The Privacy panel says when you are on plain HTTP. To move to HTTPS later, run
`fieldbook setup` in a terminal.

### Connecting to another server

**Fieldbook: Connect to a Server** (in the palette and the status bar's menu) opens the panel's setup guide at its
**Connect your server** step, starting from the server Fieldbook uses now. Connecting asks first, in VS Code's own
dialog, as above, and says which server it replaces. Until you connect, nothing changes: **Keep using
YOUR-SERVER.local** at the top goes back to the panel as it was. The same step opens from **Change server** when the
server cannot be reached, and from **Connect again** when the server refuses this computer's token. In a terminal,
`fieldbook setup --server NAME` does the same.

### The Outcrop console

**Fieldbook: Open Outcrop Console** (in the palette and the status bar's menu) opens your server's Outcrop console in
your browser, through VS Code, which asks before it opens a site you have not trusted. Fieldbook opens the address your
server's Outcrop gives (a newer Outcrop says where its console is), and only one on the server's own name. Where the
server has not said, VS Code asks first whether to open the server's own page instead, which may be its console: a
guess. On StartOS, Outcrop also says where the StartOS dashboard is: when Outcrop isn't answering, the panel offers
**Open StartOS**, so that you can check the service there.

## The panel

The top of the panel shows the session's title and the folder it works on. Click the title to open the list of
sessions. The buttons at the top of the view start a **New Session** or a **New Chat**, and open the **Sessions** list.
The view's "…" menu has **Privacy**.

At the bottom is the message box. Under it are the mode, the **@ File** and **More ▾** buttons, and a row with the
server's preset, **Think before each step**, and how full the context is.

An empty session offers a few starting points drawn from the editor ("Explain this file", "Find a bug in the
selection"), the server's state, and its reading speed: "Your server reads about 200 tokens a second." These fill the
message box; they send nothing by themselves.

The panel needs a trusted folder. In VS Code's Restricted Mode it says "Fieldbook is off in folders you haven't
trusted", because a project's own instructions go straight to the model.

Some folders are refused: your home folder (or one that holds it), the system's folders, `/tmp` and `/var/tmp`, and
Fieldbook's own folders. Open the project's own folder, such as `~/projects/app`. A folder is also refused when your
home folder is itself a git repository (of dotfiles, say) and the project has no `.git` of its own: the agent would
take the whole home folder as the project. Run `git init` in the project's folder, and open that. A session made in
DeepSeek Harness's own web page (`fieldbook web`) is held to the same rule: in a refused folder no tool runs, the agent
cannot move its working directory into one, and it says why. Where the sandbox runs commands, a command that could
write in your home folder or Fieldbook's own folders (or a folder holding them) does not run, however that folder is
reached.

### Sessions

A session is one conversation with the agent, in one folder. Sessions keep running when you switch to another one,
and when you close the window. Closing or reloading VS Code does not stop a turn: the panel finds it again.

**The sessions list** (the **Sessions** button at the top of the view, a list icon; a click on the title; or
**Fieldbook: Show Sessions**) shows this folder's
sessions, newest first. Each says whether it is running, needs you, finished or failed, and has a mark when it changed
since you last looked. Subagents appear under the session that started them.

- **Find a session** by its title, or by words in it.
- **Every folder** shows the sessions of all your folders. A session of a folder outside this workspace opens in a new
  window, once VS Code has asked.
- **Actions** on a session: **Rename**, **Branch** (a new session with its conversation so far), **Export as
  Markdown** (into a new editor), **Archive** (it stops running and leaves the list; **Archived too** shows it again,
  with **Restore**), and **Delete…** (VS Code asks first; it removes the session's files and its undo history).
- **Fieldbook: Reopen Last Session** opens the session this window had before.

The panel reopens the session each folder last had. If a turn was cut off, because the agent stopped while it ran or
the session was branched while it ran, the panel says so ("Your session is saved; that turn was cut off.") and offers
**Continue**.

### Modes

The mode is the menu at the bottom left. Each session has its own; new sessions start in the mode set by
`fieldbook.defaultMode`.

| Mode | What it does |
| --- | --- |
| **Edit this folder** (the default) | Changes files in this folder and runs commands in the sandbox. Asks before changing anything outside it. |
| **Ask before edits** | Reads and explores freely. Asks before every change. Slower: each change is an extra round trip to the server. |
| **Plan** | Explores and writes a plan. Changes nothing until you approve the plan. |
| **Full access** | No sandbox, and it never asks: commands use the network and can change every file you can. Hidden unless you turn on `fieldbook.allowFullAccess`. |

Switching a session into Plan, or out of it, makes the server read the whole conversation again, so the panel says how
long that takes before it switches. Starting a session in Plan costs nothing extra.

**Full access** is for when you really need it. Each switch to it is confirmed in a VS Code dialog. While a session is
in it, the panel says so in red at the top, with **Leave Full access**, and the status bar says "Full access". Undo
covers only the session's folder. If you turn the setting off again, Fieldbook puts any session in Full access back in
"Edit this folder".

### Chats

A chat is a session with no tools. It answers from what you send it and changes nothing. Use it for a question about
code you paste or select: it starts faster, because its prompt is much smaller.

Start one with **New Chat** (at the top of the view), "start a chat" in an empty session, **Fieldbook: New Chat**, or
**Explain** on a selection in the editor (it opens a chat with "Explain this code." and the selected lines). A chat
cannot read files by itself, so a file named by its path is left out; a selection, the problems, the changes and
pictures go in whole.

If your server keeps only one conversation ready, a chat started while another session runs costs that session a
re-read at its next step. The panel says so.

## A turn

Type your request and press Enter (or click **Send**). Shift+Enter starts a new line.

### What the panel shows while it works

The **status line** above the message box always says what is happening, with a number where there is one:

- "Waiting: the server is answering another request (1 ahead of you)"
- "Reading the prompt: about 3,300 of 12,200 tokens · about 45 s left" (with a bar)
- "Thinking · 0:18", "Writing · 38 tokens a second", "Running `npm test` · 0:12"
- "Waiting for your OK", "Waiting for a subagent"
- "Switching the server to dense (another app): loading the model · about 30 s. Requests wait until it's done" (on an
  older Outcrop: "The server is switching presets. Requests wait until it's done"), "The server is loading its model…"
- "The server is reading this conversation again: …" means the server had forgotten this conversation (another
  session pushed it out), so it reads it again from the start.

After 30 seconds a second line says "You can keep working. You'll be told when it's done."

The conversation shows the agent's work as one-line cards: reads and searches grouped together, each command with its
result and time, each edit with its size and a **Diff** button. Click a card to open it. The model's thinking is
folded to "Thought for 14 s" (`fieldbook.showThinking` changes that). The agent's to-do list appears while it works.

When the turn ends, a summary line says what it changed ("3 files changed (+42 −7)"), how long it took, and how much
the server read and wrote. See [Changes: Review and Undo](#changes-review-and-undo).

### Approvals

The agent asks you when it wants to do something the sandbox does not allow. A card appears in the conversation,
showing exactly what will run or change, where, and the agent's reason in its own words (which Fieldbook has not
checked). Nothing runs until you answer. An approval waits for you, even while no window is open; only a rule
you made yourself (below, and "search without asking" for web search) answers for you.

- **Allow once** or **Deny**. With the focus in the card, Alt+A and Alt+D do the same. Neither button has the focus
  when the card appears, and Enter in the message box never approves, so a stray key cannot answer for you.
- For a command that leaves the sandbox, or a change to a file other programs run (such as `.git`, `.vscode` or
  `.envrc`), the button reads **Allow once…**: VS Code shows its own dialog with what will run, and you confirm there.
- The card warns you when this session changed a file the command will run, such as `package.json` before
  `npm install`. An approved command runs the project's scripts as they are now, whoever wrote them.
- In "Ask before edits", a file change shows what it replaces and what it puts in its place. **Always allow this
  file…** lets the agent change that one file without asking, in "Ask before edits", in this folder, in this session
  and every later one, until you remove the rule. It never covers a command. Rules are listed and removed with
  **Fieldbook: Manage Always-Allow Rules**.
- A subagent cannot ask you anything: what it would need an approval for is refused.

If several VS Code windows are open, the card appears in the window that has that session's folder open; the others
show a notice. The first answer counts.

### Questions and plans

**The agent asks**: sometimes the agent asks you a question, with choices. Pick one or more, write your own answer, or
**Decline**. Then **Send answer**.

**The agent's plan**: in Plan mode, the agent ends with a plan for you to review. **Open the plan as a document** shows
it at full width. Then choose:

- **Do it in a new session** (recommended): a fresh session starts from the plan. It reads only a few hundred tokens.
- **Do it here**: the plan is carried out in this session. The server reads the whole conversation again first, and
  the card says how long that takes.
- **Keep planning**: send it back, with what to change if you like.

### Typing while it works: queue and steer

You do not have to wait. While a turn runs, the **Send** button becomes **Queue**: your message waits above the box
and goes when the turn ends. You can **Change** it or **Take back** it before then.

To change course now, **Steer** sends your message into the running turn, at the agent's next step ("not that file,
the other one"). Press Ctrl+Enter, click **Steer**, or choose **Steer now** on a waiting message.

### Stop

Click **Stop**, run **Fieldbook: Stop**, or press Esc twice. The first Esc only asks ("Press Esc again to stop the
turn"), because a slip can cost minutes of the server's work.

### When the agent carries on by itself

A background command finishing, or a subagent ending its work, can start a new turn by itself. The panel says what
began it: unprompted activity is never silent.

## Commands and the network

The agent runs commands (tests, builds, `git status`) in a sandbox, where the sandbox can start (doctor and the
Privacy panel say whether it does). In the sandbox, commands:

- can write only in the session's folder. Files in the folder that are **hard links** to files outside it (the same
  file is also somewhere else, as pnpm links `node_modules` into its store, which every other project on the computer
  uses) would be changed everywhere they are by a command that changed them, so Fieldbook keeps commands from changing,
  moving or removing them: they can still read them, so removing or reinstalling `node_modules` is a command to run
  outside the sandbox. To have pnpm copy packages instead (which commands may then change), set
  `packageImportMethod: copy` in the project's `pnpm-workspace.yaml` and install again (pnpm 10 and later; pnpm 12 no
  longer reads `package-import-method` from `.npmrc`). Files whose every name is in the folder (cargo's `target`,
  ccache, `cp -al`) are the project's own and stay writable. On Windows, Fieldbook puts them back as they were when you
  forget the folder. On Linux and macOS, Fieldbook looks the folder through when a session starts there and before
  each tool call where it has not yet; until it has, commands can only read the folder, and say so. Where many such
  files are in one folder that holds nothing else of yours (pnpm's `node_modules/.pnpm/<package>`, or
  `node_modules/.pnpm` itself in a big project), that folder is kept read-only whole; and where the folder cannot be
  looked through whole (a folder in it you cannot read, a name that is not valid UTF-8, or more than two million
  files), or has such files in too many places, commands can only read it. Before each tool call Fieldbook also looks
  at what is new at the top of the folder and in the folders on the way to those files; where that could be a hard
  link (an install that ran outside the sandbox), commands can only read the folder until a new look ends. A hard
  link made deeper while a session runs (an install in a terminal, in a workspace's package) is kept read-only from
  Fieldbook's next look (within ten minutes, or the next session), not before. Doctor says which folders have them,
  and what is kept read-only. Commands are also told to have pnpm and uv copy or clone packages rather than link them
  (`npm_config_package_import_method` and `pnpm_config_package_import_method` set to `clone-or-copy`,
  `UV_LINK_MODE=copy`);
- cannot see Fieldbook's own files (the token among them) or your desktop session (the screen, keyboard and clipboard
  of the session you are logged in to);
- see the project's `.git` and editor settings as read-only. That holds for what is already there. A protected file
  or folder that does not exist yet (`.envrc`, `.vscode`, `.devcontainer`, `.devcontainer.json`, `.husky`, a
  `.code-workspace` file) can be created by a command: on Linux it stays writable for the rest of that command's run
  (a name that is not there cannot be mounted read-only), on Windows a command can create it and write it until
  Fieldbook's watch denies it, usually within a second (longer while a renewal of a big folder runs): a folder keeps
  what was put in it by then, and the command that made the file can go on writing through what it already has open;
  on a Mac it is refused. On Windows a command can also make that name a link (a junction or a symbolic link) to a
  folder or file it may write, or rename a link of yours to it, or make a folder it made there a junction in place: a
  deny on a link does not stop anything going through it, so Fieldbook takes the link off the name as soon as its
  watch sees it (within the same second or so). A link a command made is removed (the link only, never what it leads
  to); any other link is moved aside (`<name>.fieldbook-quarantine-…`), since its owner does not say who put it there.
  Until then the command can write through the link, and what it wrote stays where the link led, no longer under the
  protected name; a command that makes the link again and again keeps one there part of the time for as long as it
  runs, as on Linux. Fieldbook also looks at a protected folder again a second and five seconds after it denies it,
  and at the protected names at the top of the folder as each session starts and ends. When thousands of changes come
  at once, it looks through the folder's protected names again within about half a minute; where it cannot watch the
  folder at all (see below), such a link stays until a session starts there. A link that cannot be taken off (a
  program holding it open) stops the folder's commands, and none runs there until Fieldbook can take it off. The only
  link Fieldbook keeps at a protected name is one that was there when it first prepared the folder, before any of
  the agent's commands ran there; commands cannot change, rename or remove it, but what it leads to is not protected,
  and `fieldbook doctor` names it (to have Fieldbook keep a link you add later, Forget the folder and put the link back
  before the agent next works there). A hard link made at a protected name gets the deny on the file itself, so
  writing it through its other names is refused
  too. The summary at the end of the turn warns about changes to these files, so check
  it before you open a terminal in the folder or reopen it in VS Code;
- cannot leave a new git repository in the project for your git to open (see
  [A new repository in the project](#a-new-repository-in-the-project));
- have **no network of their own**. How they reach the network is your choice.

### Your choice: Ask per site, Every site, or Off

You choose this when you connect (in the panel, or with `fieldbook setup --network`). It applies to every folder and
every window.

- **Ask per site** (the default): you are asked the first time a session's commands reach each site.
- **Every site**: every site on the internet, without asking; hosts on your own network are still asked about.
- **Off**: no network; a command that needs it asks to run outside the sandbox (see below).

With "Every site", a model misled by something it read could send what it can read to any site. The panel asks you to
confirm that choice in a VS Code dialog; `fieldbook setup --network every-site` in a terminal does not ask.

A fourth state, **Allowed**, is not a choice: it is what you get where the sandbox cannot start (see
[When the sandbox cannot start](#when-the-sandbox-cannot-start)). Commands then use the network freely.

To change your choice later, run one of these in a terminal, while no session is running:

```sh
fieldbook setup --network per-site      # Ask per site
fieldbook setup --network every-site    # Every site (no confirmation is asked)
fieldbook setup --network off           # Off
```

### The site card

With "Ask per site", a card appears above the status line: "Allow registry.npmjs.org for this session?"

- **Allow for this session** opens VS Code's own dialog; confirm there. **Deny** needs no dialog.
- When several sites wait, the first card is shown whole and the others below it.
- Fieldbook does not look the site's name up before you answer: a command can hide data in a name, and looking it up
  would already send that data out. After you allow it, Fieldbook looks it up and checks where it leads. A name that
  leads into your own network is asked about again, with its addresses; one that leads to this computer is refused.
- Once a site is allowed, that session's commands can send it anything they can read, your files included. On a site
  shared by many people, that means sending to anyone there: allowing `github.com` lets a command push to any
  repository, not just yours. Allow only sites you expect the task to need.

A command often gives up waiting before you answer (pip after 15 seconds, most commands after two minutes). The agent
is told to stop then and say which site it needs. Once you have answered, ask it to run the command again.

Answers last until you forget them, the session is deleted, the setting changes, or the agent stops (it stops by
itself after ten minutes with nothing to do). A session's
subagents share its answers. If nobody can answer (no window open), the site is refused after a while and asked about
again next time.

### Sites this session, and Forget

**Sites this session**, folded under the cards, lists what the open session's commands were allowed and denied.
**Forget** takes an answer back, as if you had never given it, and closes any connections open to that site. With
"Ask per site", the site is asked about again the next time a command reaches it. That is how you allow a site you
denied: forget it, have the command run again, and allow it.

With "Every site", only hosts on your own network are asked about; forgetting one has it asked about again. A site on
the internet goes through without asking either way. (Answers are cleared when the setting changes, so none from "Ask
per site" carries over.)

### Leaving the sandbox, and why it asks

Some things cannot be done inside the sandbox: a tool that ignores proxy settings (ssh, `git push` over ssh, a
database client), a `git commit` (the project's `.git` is read-only to commands), any command with "Off", or a change
outside the folder. The agent then asks to run that command **outside the sandbox**, with a reason. The card says
"The agent wants to run a command outside the sandbox", and VS Code's dialog shows what will run.

Read it before you allow it. Outside the sandbox the command runs as you, with your network and every file you can
change. Allowing it is one approval, for that one command, each time.

### A new repository in the project

A git repository's settings can name programs that git runs: `core.fsmonitor` runs one at every `git status`. A
command could make such a repository in a subfolder (`docs/.git`), or make a folder look like one, or change the
settings of a repository already in a subfolder; your git, or VS Code's git extension, which opens repositories in
subfolders by itself, would then run that program outside the sandbox, as you.

So while the agent works in a folder, and for as long as a background command it started still runs there (and half a
minute after), Fieldbook watches the folder, and at once:

- a `.git` that appears anywhere below the top (a folder, a `.git` file that points at another folder, a link, in any
  case) is moved aside to a name beside it, such as `docs/.git.fieldbook-quarantine-20261205T171850Z-0a1b2c3d`, where
  git does not look. Its `HEAD` inside is renamed too, so that git does not take the moved folder for a repository, and
  a `FIELDBOOK-README.txt` in it says what it is;
- a folder that comes to look like a repository by itself (a `HEAD` file beside `objects` and `refs` folders) has its
  `HEAD` renamed;
- in a repository that was already in a subfolder, a changed `config` (or `config.worktree`, `commondir`) or hook is
  moved aside, as `config.fieldbook-quarantine-…`;
- a folder made unreadable to you (which would hide a `.git` from Fieldbook) is made readable to you again;
- a `.git` at the top of a folder that had none is moved aside while a turn or a background command runs, and only
  reported if it appears in the half minute after (that looks the same as your own `git init`).

The panel says what was done, and where. The repositories that were there before are left as they are.

This also catches a `git init` or `git clone` you asked the agent for, and your own clone or submodule update in that
folder while the agent works or just after. To keep such a repository:

1. Read its settings first: the `config` file in the moved folder (look for `fsmonitor`, `hooksPath`, `sshCommand`,
   `editor`, `pager`, `worktree`, filters and aliases), and its `hooks` folder. For a moved `.git` file, read the folder
   it names. For a moved `config` or hook, read it.
2. Rename back, in a terminal: `HEAD.fieldbook-quarantine-…` to `HEAD` inside the folder, delete
   `FIELDBOOK-README.txt`, then the folder itself: `mv docs/.git.fieldbook-quarantine-… docs/.git`.

Click **Got it** to clear the notice, in every window. Until you do something with it, a moved folder shows in the
project's own git as an untracked folder: do not `git add -A` it.

Limits:

- On Linux, Fieldbook watches at most 30,000 folders at once, for all the projects the agent works in together, and at
  most a quarter of the inotify watches your system allows (`fs.inotify.max_user_watches`). Past that, it watches the
  shallowest folders and reads the others through every few seconds, so a repository planted deep down may be open in
  VS Code for those few seconds first; `fieldbook doctor` says when that happens. On a Mac and on Windows one watch
  covers the whole folder, however many folders it has.
- Fieldbook reads the folder through as the watch begins; a repository that appears in a folder it has not read yet
  counts as one that was there, unless the file system says it was made after the turn began (not on an overlay file
  system, such as a container's).
- Nothing is watched while the agent is not running, or for a session in Full access, whose commands are not
  sandboxed.
- On a Mac, macOS's sandbox refuses the name `.git` at any depth to commands; Fieldbook moves, as on Linux, a `.git`
  that appears all the same (your own clone, or a write by the agent's file tool you approved), a folder made to look
  like a repository under another name and a changed setting or hook of a repository that was already there, without
  following a link on the way. Where it cannot load the part it moves with (setup installs it), it only says what it
  found.
- On Windows, Fieldbook moves as on Linux, without following a junction or a link on the way. The sandbox's accounts
  are also denied every `.git` that is in the folder as each turn begins, but a new one only from the next turn: the
  watch is what moves it at once, and what catches a folder made to look like a repository under another name.
  Windows will not rename a folder while a program has a file in it open: Fieldbook then tries again every few
  seconds, and the panel says it could not move it yet.

### What the sandbox does not do

Stated plainly, so you know where you stand:

- **It does not stop reading.** The agent's own file tool can read any file you can, Fieldbook's token and `~/.ssh`
  included, and what it reads goes to your server as part of the conversation.
- **What the agent writes in the project can be run later** by other programs: your editor, git hooks, a build.
  Fieldbook flags changes to the known places (see [Changes: Review and Undo](#changes-review-and-undo)).
- **It does not cover Full access, or a command you allow to run outside it.**
- **The sandbox is DeepSeek Harness's**, and DeepSeek Harness describes it as not security-audited.

Use Fieldbook for your own projects, and for code you would be willing to run yourself.

### When the sandbox cannot start

Fieldbook's sandbox needs bubblewrap, and a system that lets it start. Where it cannot start, setup says why and works
without it, but the agent then uses DeepSeek Harness's own, weaker sandbox: commands still write only in the project
folder, but can use the network, reach your desktop session and read Fieldbook's token. The network setting is then
"Allowed". The usual causes:

- **bubblewrap is not installed.** Install it (`sudo apt install bubblewrap`), then run `fieldbook setup` again.
- **Ubuntu 24.04 and later**, where AppArmor stops bubblewrap until a profile allows it (below).
- **User namespaces are turned off** for ordinary users (the system settings `kernel.unprivileged_userns_clone` and
  `user.max_user_namespaces`), or Fieldbook runs inside a container that does not allow them.
`fieldbook doctor` says which case this computer is in, and what to do.

Where the sandbox works but cannot run Fieldbook's proxy, "Ask per site" becomes "Off", and setup says so.

**On a Mac** the sandbox is macOS's own (Seatbelt, run by `/usr/bin/sandbox-exec`), with a profile of Fieldbook's
that denies by default. Setup tries it in each network setting, and `fieldbook doctor` in the one in use and "Off";
each counts it as working only when a write outside the project, a read of Fieldbook's files and a connection the
setting does not allow are each refused. There is nothing to install or fix with `sudo`. Two differences from Linux: commands share the Mac's own
addresses, so in "Off", "Ask per site" and "Every site" they cannot reach servers on this Mac (one a command started
earlier included); "Allowed" can. And Apple marks `sandbox-exec` as deprecated, so each run of setup or doctor checks
that it still works.

#### The AppArmor fix (Ubuntu 24.04 and later)

The fix is one AppArmor profile, added once with `sudo`. Run `./setup.sh --fix-sandbox` from the setup bundle: it
shows the two commands and runs them. Nothing applies it unasked.

It has a cost. Ubuntu stops ordinary programs from making user namespaces because they open more of the kernel to an
attacker who already runs code on the computer. With the profile, any program can make them through bubblewrap. That
is the trade: the agent's commands are kept in, and the computer's other programs get a little more room.
[`setup/README.md`](../setup/README.md) shows the profile. `fieldbook doctor` keeps saying how things stand.

## Changes: Review and Undo

Fieldbook takes a snapshot of the session's folder when each turn begins and when it ends, however the turn was
started (this window, another, `fieldbook run`, a background command, a subagent). So it knows what a turn changed,
whether a file tool, `sed` or a formatter changed it.

- **The turn summary** lists the files with their lines added and removed. Click a file to see it before the turn and
  now, in VS Code's diff editor.
- **Review** opens VS Code's multi-file diff editor: the files before the turn on the left, the live files on the
  right (still editable). **Fieldbook: Review Changes** opens the last turn that changed files.
- **Undo** puts the files the turn changed back as they were, and removes files it created. VS Code's dialog says what
  will happen first, including files you changed yourself since: "You changed retry.ts after this turn. Undo will
  discard that too." **Fieldbook: Undo Last Turn** undoes the last turn that changed files.
- **Undo and branch** also starts a new session from the conversation before that turn. **Branch from here** starts a
  new session from the end of any turn, without undoing anything.

Undo puts back files, not the conversation. The next message tells the agent what was undone.

**How Undo writes, on each system.** A command of the agent's may still be running, or have left a link where a folder
was. So Undo opens each folder on the way inside the one before it and holds it open, never through a link, and makes,
replaces or removes each file by its name in the folder it holds: a folder swapped for a link meanwhile is refused,
and nothing is written or removed outside the session's folder. Attaching a file reads it the same way. On Linux this
goes through `/proc`; on a Mac through macOS's own folder-relative calls (`openat` and the others); on Windows
through Windows' own (`NtCreateFile` relative to a folder, never through a junction or a
link), and Undo there does not make links. On a Mac and on Windows these calls are reached through a library that
comes with Fieldbook's copy of DeepSeek Harness: if that copy is missing or damaged, Undo and attaching a file refuse,
and say so (`fieldbook doctor` finds it; `fieldbook setup` puts it right).

### What the checkpoints cover, and what they do not

- Files that `.gitignore` leaves out (such as `node_modules` and build output) are not covered.
- Files over 5 MB are left out, and named.
- A folder with more than 200,000 files is not covered.
- A folder's first snapshot reads every file, so it is taken in the background when the panel opens the folder.
- When another session ran in the same folder at the same time, a change made by a command cannot be told apart. Undo
  then lists those files with none ticked, and you choose.
- Changes to files other programs run on their own (`.vscode/`, `.envrc`, `.devcontainer/`, `.husky/`, git's config
  and hooks) get a warning line in the summary. Undo never writes into `.git`.
- Unsaved editors are saved before a turn this window starts (`fieldbook.saveBeforeTurn`), so the agent reads what you
  see and Undo goes back to it.
- A repository nested in the folder (a folder with a `.git` of its own) is left out.
- Changes outside the folder are not covered: those made in Full access, or by a command you allowed to run outside
  the sandbox.
- Undo needs `git` 2.25 or newer. Without it, the panel says "Undo is off: it needs git."

Checkpoints are kept in `~/.local/state/fieldbook/checkpoints/`, which the agent's commands cannot see. They are
deleted with their session, and pruned after 30 days. Your project's own `.git` is never read or written. To change
the limits, or turn checkpoints off, see `checkpoints` under [Settings](#settings).

## Giving context

The model reads only what is in the conversation, and on your server reading takes time. So the panel shows what each
piece of context costs before you send it.

- **Chips.** The open file and the selected lines appear as chips above the message box. Each says what it costs:
  "retry.ts · about 1,900 tokens · 10 s to read", worked out from your server's own reading speed (an estimate). ✕
  leaves a chip out. When a message adds 4,000 tokens or more, the box says what the whole message adds.
- **Small things go in, large things by name.** A text file of up to about 6,000 tokens is put in the message. A larger
  one, or a folder, is named, and the model reads the parts it needs. A selection always goes in.
- **Files.** Type `@` at the start of a word, or click **@ File**, to pick a file of this folder.
- **More ▾** attaches:
  - **Problems in the open file** or **Problems in this folder**: what VS Code reports, errors first, at most 100;
  - **Uncommitted changes**: the folder's diff from VS Code's Git, up to 60,000 characters (new files are named, not
    sent);
  - **Picture…**: PNG, JPEG, WebP or GIF, up to 8 MB, at most 8 a message. You can also paste or drop a picture into
    the box.
- **From the editor:** **Add File to Fieldbook** (Explorer, editor and tab menus) and **Add Selection to Fieldbook**
  (editor menu) attach to the next message, and send nothing. **Explain** opens a chat about the selection.
- **The quick fix.** On a problem VS Code reports, the light bulb offers **Fix with Fieldbook**: it attaches that
  problem and three lines either side, and puts a request in the message box for you to send.
- **Secrets.** A file whose name says it may hold secrets (`.env`, keys, `.npmrc`, `credentials…`, anything in a folder
  such as `.ssh/` or `secrets/`) is never offered as a chip by itself. It goes only if you attach it yourself. This is
  by name only: a secret in an ordinary-looking file is not found.

The panel attaches only files inside the session's folder, never one outside it through a link. These rules are about
what the panel attaches. They do not stop the agent: its file tool can read any file you can, and send it to your
server as part of the conversation.

**Project instructions.** The agent reads `AGENTS.md` and `CLAUDE.md` from the project, so a project set up for
Claude Code works as it is. A large one slows the start of every session.

## Long sessions

The context meter at the bottom right says how full the conversation is. Its tooltip says how long the server would
take to read it again if it had forgotten it. That is the real cost of a long session here: see
[Working with a local model](local-model.md).

Past 60,000 tokens (`fieldbook.sessionBudgetTokens`), between turns, the panel says "This session is long … Starting
fresh will be faster", with:

- **Continue in a new session**: the agent writes a summary in a turn of its own, and a new session, in the same
  folder and mode, starts from it.
- **Compact now**: the agent summarises the conversation in place. That takes several long requests (the server reads
  the conversation, writes a summary, then reads what follows it again), and can take a few minutes. VS Code says what
  it costs first.
- **Not now**: no more hints for this session.

Both are also in the meter's menu and the Command Palette.

## Goals and subagents

**"Keep going until done"** is a checkbox under the message box for a new session. Ticked, your first message is also
the session's goal: the agent starts a new round each time it goes idle, until it marks the goal complete, at most 12
rounds. Each round is a normal turn, in the session's mode, with the same sandbox and approvals. The goal shows above
the message box with its round, and **Pause**, **Resume** and **Clear**. The checkbox is offered for a new session,
and for an open session that has the goal tools and no goal yet. `fieldbook.goals: on` gives every new session the
goal tools, and has "Keep going until done" ticked by default for each new session (you can untick it).

**Subagents** are extra conversations the agent can start for a side task. They keep the main conversation small, but
they cost requests, and on a server that keeps only one conversation ready, each switch between agent and subagent
makes the server read again. So `fieldbook.subagents` is `auto` by default: subagents only where your server answers
several conversations at once. Click the server's preset at the bottom of the panel to see what the setting means on
your server ("Subagents: none. This server answers one conversation at a time, …"). A subagent's session is listed
under the one that started it; while one works, the status line says "Waiting for a subagent".

`fieldbook.workflows: on` also gives sessions that have subagents the workflow tool. With it, the agent can write a
short script that runs a series of subagents, up to 16, one at a time whatever the server, for work that splits into
many similar pieces. It has an effect only where subagents are allowed.

How many conversations the server keeps ready depends on how long they are. Where your server says what a
conversation costs it (a newer Outcrop), the server's details count every conversation at the size of the open session:
"This server keeps 3 short conversations ready, but only 2 the size of this session (about 100,000 tokens): one
subagent fits. With 2, each time the work passes between them a prompt is read again (about 6 min here)." An older
Outcrop does not say; from 40,000 tokens on, the details then add that long sessions may not all fit. This changes only
the words, never the number you set.

With `auto`, a server that answers several conversations at once but holds fewer than 65,536 tokens in each (the dense
model run four at once holds 32,768) does not start subagents: sessions that small are mostly summaries.

These three settings are read from your own settings only: a project cannot change them.

## The server's model

A server with two graphics cards can run two models: **Flash-Next** (its presets `speed`, `balanced`, `quality`) and
**Dense** (Qwen3.8-27B). It runs one at a time, for everyone using it. Where your server offers both, click the server's
preset at the bottom of the panel: the **Model** section shows which one runs, how fast it reads and writes here, and
what the other trades:

- **Dense** is steadier on open-ended work (in Fieldbook's test it took far fewer steps there, and passed the same
  tasks), and slower at every step: it reads prompts about 40% slower and writes about half as fast, so a small edit
  takes 2–3 times as long. It holds the same context, and keeps about as many conversations ready.
- **Flash-Next** is the other way round.

Sessions don't choose a model: they always ask for "the server's model", so a switch, yours or anyone else's, never
makes a turn fail. The next request waits for the switch and is answered by the new model.

**Switch the server to Dense…** asks first, in VS Code's own dialog: the switch changes the model for everyone using
the server and takes about 30 seconds; the server switches only while no answer is running or waiting and nobody else
has used it in the last 5 minutes, stops no one's answer, and gives up if someone starts one meanwhile; and every
conversation's prompt is then read again on the new model ("this session: about 4 min"). The server stays on it until someone switches it back, or until
it restarts. While it switches, the panel says where it is; then that it is done, or why the server refused or the
switch failed (the server then runs what it ran).

The button is there only when the server lets this computer switch it:

- **This computer may not switch the server's model.** Its token needs the "Switch the model" permission. **How to
  allow it** connects again with "Allow this computer to switch the server's model" ticked (or run `fieldbook setup
  --pair --allow-switch on`): pairing asks for it, and the person approving in the console sees it on its own line and
  may leave it out. Or give the token "Switch the model" in the console (Tokens). Fieldbook never asks for it unless
  you tick the box.
- **The server's owner does not let apps switch its model.** "Apps may switch the model" is off on the server (it is
  off unless the owner turns it on). The console can still switch it.
- **Someone else has used this server in the last 5 minutes.** An app switches the model only when nobody else has
  used the server for 5 minutes, so that it does not change under them. Switch it in the Outcrop console if they agree.
- **Wait for the running turn to finish, or stop it.** The server switches only while nothing runs.
- **Dense is not downloaded on this server.** The server keeps only its boot preset's model.

When someone else switches the server, your open session says so at its next turn: "This session continues on dense
(Qwen3.8-27B): the server switched at 14:02 (another app). Its prompt is read again: about 4 min."

The dense model can also be run four conversations at once (the server's owner sets it). Subagents then run together
with the agent, but each conversation holds only 32,768 tokens and writes at 9–13 tokens a second. Fieldbook never
offers it as a choice; it says so under Dense when it runs, and warns when the server holds fewer tokens a
conversation than the agent counts on: run `fieldbook setup` again so that the agent summarises in time.

## Web search

Web search is off unless you turn it on, and then it is per folder: the 🌐 button under the message box, or **Fieldbook:
Turn Web Search On or Off for This Folder**. VS Code asks first, and says what it means:

- each search's words go from your server to public search engines, and a misled model could put something it read
  (code, a key) into a search, in every mode, Plan included;
- a page it opens can be written to steer the agent.

You choose **ask before each search** (recommended: each search and page waits for your OK on its card, which shows
the words or address it sends) or **search without asking**. Without asking, nothing asks first: a search that
carries code or a key goes out without you seeing it. Only new agent sessions in that folder get the web tools; chats never do.

It needs a token the server lets use the web tools. If yours does not, the panel says "This computer's token doesn't
include web search." with **How to grant it**, which pairs again asking for them. The server's Internet access must be
on too.

## Notifications, the badge and the status bar

- **Notifications.** When the panel is hidden, VS Code tells you that a session finished a turn ("Fieldbook finished:
  …"), or needs your OK or an answer, with **Show**. `fieldbook.notify` chooses `never`, `whenHidden` (the default) or
  `always`. Several windows tell you once, not once each.
- **The badge** on the Fieldbook icon counts the sessions that need you and those finished that you have not looked at.
- **The status bar** item on the right says what is happening at a glance: `Fieldbook: idle`, `reading 62%`, `needs
  your OK`, `server offline`, or `off` when something keeps the panel from working. Click it for a menu: **Show
  Fieldbook**, **Run Doctor**, **Privacy**, **Manage Always-Allow Rules**, **Connect to a Server**, **Open Outcrop
  Console** and **Show Log**.

## Several folders in one window

In a workspace with several folders, Fieldbook works on one at a time: it asks which ("Choose the folder Fieldbook
works on"). The folder's name is at the top of the panel, with **Change**. For a new session you can pick its folder
beside the message box, before its first message. A session's folder never changes afterwards.

What you attach belongs to its folder: a file of another folder is refused, and nothing crosses between folders.

## The Privacy panel

**Privacy** (the view's "…" menu, the status bar's menu, or **Fieldbook: Privacy**) answers "is anything leaving my
network?". It reports what this computer is configured to do, read from Fieldbook's files and checked the way the agent
checks itself before it starts. It is not a promise.

Each time it opens, and on **Check again**, it reads the configuration again and runs the privacy check. If the check
fails, it says so at the top with what it found, and the agent will not start until it passes.

| Line | What it means |
| --- | --- |
| **The model** | Your server's name, where it leads (your network, this computer, or an address on the internet), and whether it is HTTPS or plain HTTP. Amber for an address on the internet, one that could not be placed, or plain HTTP. |
| **Web search** | Off, or which folders have it on, and that queries go through your Outcrop server to the search engines. |
| **Agent commands** | How commands may use the network: "ask before each new site", "reach every site on the internet without asking", "no network", or "can use the network, and reach your desktop session" ("Allowed"). Where the sandbox cannot start: "can use the network, reach your desktop session and read Fieldbook's token". |
| **Agent commands, on Windows** | The same network settings, and that commands run as `fieldbook-sandbox`, an account of their own, at Low integrity, which cannot read your profile (Fieldbook's token among it) and which Windows' filters keep off the network but for Fieldbook's proxy; what each folder you open is given, and that forgetting the folder takes it back. Without Fieldbook's sandbox: "can use the network, and read every file you can, Fieldbook's token among them". |
| **This folder** (Windows) | **Forget this folder**: takes back what Fieldbook's sandbox was given in the folder open in VS Code (see [On Windows](#on-windows)). VS Code asks you to confirm first. |
| **The agent's tools** | "can read any file you can, and change files in this folder". Amber when your settings offer Full access. |
| **Reports to DeepSeek** | "off": DeepSeek Harness's telemetry is turned off, in its settings and in its environment, as the check confirms. |
| **Session upload to DeepSeek** | "off": DeepSeek Harness's session upload is turned off, as the check confirms. |
| **Other model providers** | "none": Outcrop, at the address above, is the only model provider DeepSeek Harness has. |
| **This extension** | Fieldbook itself talks only to your server and to the agent on this computer, except when installing or updating, which download from nodejs.org and registry.npmjs.org. |
| **Last checked** | When it last looked. |

Three lines are vouched for by the privacy check: **Reports to DeepSeek**, **Session upload to DeepSeek** and **Other
model providers**. Each says "not confirmed" when the check failed or could not run, and "not as Fieldbook set it"
when the check found something wrong there. What the panel cannot see: what your server does with what it is sent.
**Close**, or Esc, goes back to the conversation.

## Settings

### VS Code settings

Open VS Code's settings and search for "Fieldbook".

| Setting | Default | What it does |
| --- | --- | --- |
| `fieldbook.defaultMode` | `edit` | The mode new sessions start in: `edit`, `askBeforeEdits` or `plan`. |
| `fieldbook.allowFullAccess` | `false` | Offers the Full access mode. Only in your own settings, never a folder's. |
| `fieldbook.thinking` | `off` | Whether new sessions think before each step. |
| `fieldbook.goals` | `off` | `on` gives every new session the goal tools. |
| `fieldbook.subagents` | `auto` | `auto`, `off`, or a number (up to 8). |
| `fieldbook.workflows` | `off` | The workflow tool, for sessions that have subagents. |
| `fieldbook.attachOpenFile` | `true` | Offer the open file as a chip. |
| `fieldbook.attachSelection` | `true` | Offer the selected lines as a chip. |
| `fieldbook.sessionBudgetTokens` | `60000` | When to suggest continuing in a new session. |
| `fieldbook.saveBeforeTurn` | `true` | Save unsaved editors before a turn. |
| `fieldbook.sendWithEnter` | `true` | Enter sends. When off, Ctrl+Enter sends and Enter is a new line. |
| `fieldbook.showThinking` | `folded` | `folded`, `open` or `hidden`. |
| `fieldbook.notify` | `whenHidden` | `never`, `whenHidden` or `always`. |
| `fieldbook.home` | (empty) | The Fieldbook home, if setup was run with `FIELDBOOK_HOME`. |
| `fieldbook.windows.stopOlderCommandsOnNewSession` | `false` | Windows only (no effect elsewhere): a new session in a folder stops the agent's commands there from before the folder's last new permissions (not those of a session whose turn is running, nor those whose session the agent did not name). Only in your own settings. |

`goals`, `subagents` and `workflows` are read from your own settings only; a workspace or folder cannot change them.

Web search is not a VS Code setting: it is switched per folder in the panel, and the list is kept in VS Code's own
storage, so a repository cannot turn it on for itself.

### The agent's settings

One agent serves every window, so its settings are in Fieldbook's own `~/.config/fieldbook/config.json`, not in VS
Code. The server and the token are changed by running setup again. The network setting is changed with
`fieldbook setup --network` ([above](#your-choice-ask-per-site-every-site-or-off)).

The undo checkpoints have a `checkpoints` entry you can edit by hand:

```json
"checkpoints": { "enabled": true, "maxFileMB": 5, "keepDays": 30 }
```

On Windows, `fieldbook.windows.stopOlderCommandsOnNewSession` is not in `config.json` (an agent from before it would
refuse the file) but in `windows-settings.json` in Fieldbook's state folder (`%LOCALAPPDATA%\Fieldbook\state`), where
the agent reads it as each session starts. VS Code writes it when the setting changes and when the agent starts; the
VS Code setting wins over an edit there.

## Commands and keys

All commands are under "Fieldbook:" in the Command Palette (Ctrl+Shift+P).

| Command | What it does |
| --- | --- |
| Focus Message Box | Opens the panel with the focus in the message box. |
| New Session · New Chat | Starts a session, or a chat. |
| Show Sessions · Reopen Last Session | Picks a session; opens the one this window had before. |
| Explain | Opens a chat about the selection. |
| Add File to Fieldbook · Add Selection to Fieldbook · Insert @-Mention | Attaches to the next message. |
| Stop · Steer | While a turn runs. |
| Switch Mode | Changes the open session's mode. |
| Compact Now · Continue in a New Session | For a long session. |
| Turn Web Search On or Off for This Folder | |
| Review Changes · Undo Last Turn | For the last turn that changed files. |
| Manage Always-Allow Rules | Lists the rules, and removes them. |
| Privacy | Opens the Privacy panel. |
| How Fieldbook Works | Opens the walkthrough. |
| Run Doctor | Runs `fieldbook doctor` in a terminal. |
| Show Log | Opens the Fieldbook output channel. |
| Check and Repair Fieldbook's Agent (fieldbook update) | Runs `fieldbook update` in a terminal. |
| Connect to a Server | Opens the panel's setup guide at its Connect step ([Connecting to another server](#connecting-to-another-server)). |
| Open Outcrop Console | Opens your server's Outcrop console in the browser ([The Outcrop console](#the-outcrop-console)). |

Fieldbook adds two keyboard shortcuts to VS Code, each a chord: press Ctrl+K (Cmd+K on macOS), let go, then the
letter. Neither works while a terminal has the focus.

| Key | What it does |
| --- | --- |
| Ctrl+K B | **Focus Message Box**: opens the panel with the focus in the message box. Anywhere but a quick pick. |
| Ctrl+K N | **New Session**, while the Fieldbook panel is shown. |

Neither is one of VS Code's own on desktop. You can change them, or bind any other command, in VS Code's Keyboard
Shortcuts (search for "Fieldbook"). In the panel:

| Key | What it does |
| --- | --- |
| Enter | Send (Queue while a turn runs). |
| Shift+Enter | A new line. |
| Ctrl+Enter | Steer, while a turn runs. |
| Esc, Esc | Stop the turn. |
| Alt+A · Alt+D | Allow once · Deny, with the focus in an approval card. |

With `fieldbook.sendWithEnter` off, Ctrl+Enter sends and Ctrl+Shift+Enter steers.

The `fieldbook` command in a terminal has more: `fieldbook run "task"` does one task in the current folder,
and `fieldbook status` shows the server and the agent. `fieldbook --help` lists them all.

`fieldbook web` opens DeepSeek Harness's own web page in your browser, signed in as you. That has a cost: the browser
keeps the sign-in address in its history and a sign-in cookie for a day, and while the agent runs, anyone who uses
that browser can use the agent as you. `fieldbook web --print` prints the address instead; anyone who has it can do
the same.

## Troubleshooting

### What the panel says, and what to do

| The panel says | What it means | What to do |
| --- | --- | --- |
| Open a folder to start. | No folder is open. | **Open Folder**. |
| Fieldbook is off in folders you haven't trusted. | VS Code's Restricted Mode. | **Manage Workspace Trust**, if you trust the project. |
| Fieldbook does not work in this folder. | Your home folder, a system folder, `/tmp`, or one of Fieldbook's own. | Open the project's own folder. |
| Choose the folder Fieldbook works on. | The workspace has several folders. | **Choose a folder**. |
| Welcome to Fieldbook | Fieldbook is not set up here. | Follow the steps in the panel ([Install](#install)). |
| The agent isn't installed yet. | Fieldbook is not set up, and the panel could not start its own setup here (this copy of the extension carries none to run). | **Install** opens a terminal with what to run; then **Check again**. |
| Fieldbook's install is not complete. | Part of the install is missing or damaged. | **Install**, or run `fieldbook update`. |
| This version of the extension needs DeepSeek Harness X; Fieldbook's agent has Y. | The extension and the install come from different releases. | Run `./setup.sh` from the release that matches the extension, then **Check again**. |
| This combination has not been tested. | As above, the other way round. | Install the extension that came with your Fieldbook, or the matching setup. |
| Fieldbook won't start the agent: a privacy check failed. | Something in the agent's configuration is not as Fieldbook set it. The lines below say what. | **Run doctor**. Running `fieldbook setup` again usually puts it right. |
| Fieldbook's agent could not start. | The agent failed for another reason. | **Show log**, **Run doctor**, then **Try again**. |
| The agent is stopped. | Someone ran `fieldbook agent stop`, an update or an uninstall. | **Start the agent**. |
| Fieldbook lost its connection to the agent (…). Trying again in N s. | The panel's connection to the agent on this computer dropped. | Wait, or **Try now**; **Show log** says why. |
| Can't reach YOUR-SERVER.local. Trying again in 10 s. | The server does not answer. | Is the server on, and is this computer on the same network? **Try now**. If the server has moved, **Change server** connects to another. |
| The server is on, but Outcrop isn't answering yet. | The server answers, but Outcrop is stopped or starting (on StartOS, check the service). | Wait, or **Try again**. On StartOS, **Open StartOS** (shown once Outcrop has said where StartOS is) opens its dashboard. |
| The server is loading its model… | The model is still loading. | Nothing: the turn waits and goes on. |
| The server is switching presets. / Switching the server to dense … | Someone changed the preset or the model (in the console, or from an app). | Nothing: requests wait until it is done (about a minute). |
| The server did not switch to dense: … | The server refused the switch: the reason follows. | As it says; the console can always switch it. |
| This server now holds 32,768 tokens a conversation, and Fieldbook's agent counts on 262,144 … | The server's owner set the dense model to four conversations at once. | Run `fieldbook setup` again, or ask the owner to set it back to one. |
| The server was switching presets for longer than Fieldbook waits. Your message is kept: send it again. | The switch took too long. | **Send again**. |
| The server no longer accepts this computer's token. It may have been revoked. | The token was revoked, or the server was reset. | **Connect again**: pair again, or paste a new token. |
| The server refused this computer's token from this address. | The token is limited to one network, and this computer has moved. | **Connect again**. |
| This computer's token doesn't include web search. | Web search is on, but the token may not use the web tools. | **How to grant it** (pairs again asking for them), or give the token the web scope in the console. |
| The server allows this computer only so many requests at once, and they are all running. | Other sessions are using this computer's share. | Send it again when one has finished. |
| The server didn't answer, and Fieldbook stopped trying. | The network or the server dropped the request. | **Send again** when the server is back. |
| The server is no longer working on this request | The request was lost (the laptop slept, the network changed). | **Send again**. |
| The server answered with an error (HTTP N). | The server failed. | Send again; if it keeps happening, run doctor. |
| The model answered with nothing. | It happens. | Send the message again. |
| This session no longer fits in the model's window. | The conversation is too long. | **Continue in a new session**. |
| The server could not summarise this long session. | Compacting failed. | **Continue in a new session**. |
| The agent stopped while this session's last turn ran, and was started again. Your session is saved; that turn was cut off. | The agent stopped mid-turn. | **Continue** (or **Show log** to see why). |
| This session was branched while its last turn ran, which cut that turn off. Your session is saved. | A branch was made from this session while a turn ran. | **Continue**. |
| Commands can't run here: this system won't let the sandbox start. | The sandbox is refused. | **Run doctor**: it says what to change (see [When the sandbox cannot start](#when-the-sandbox-cannot-start)). |
| Undo is off: it needs git. | `git` is not installed. | Install it (`sudo apt install git`), then open the panel again. |
| Fieldbook is working in a session; try again when it finishes. | Setup would change what a running session uses. | Wait for the session to finish. (In a terminal, setup stops with exit code 18.) |
| Fieldbook's setup is running already, in another window or a terminal. | Only one setup or update runs at a time. | Wait for it to end, then try again. (In a terminal, exit code 17.) |
| VS Code is set to use a proxy … | Fieldbook reaches your server directly, never through VS Code's proxy. | Nothing, unless the server is only reachable through that proxy. |
| The session open here was archived | Another window archived it. | **Restore**. |

### Doctor

`fieldbook doctor` (or **Run Doctor** in the panel, the status bar's menu or the Command Palette) checks everything in
one go, one line each: the install, the configuration, the token, the server, HTTPS, the privacy check, the sandbox,
the agent, a proxy, free space, and git. A line marked ✗ says what to do; a line marked ! is worth a look but does not
stop anything. `fieldbook doctor --question` also asks the server a short question and says how long it took (never
while a session runs).

Doctor tells that DeepSeek Harness is whole by what the file system says of each of its files (size, times, file ID),
as they were when it was installed, and reads again only a file where those differ: it reads no file's contents
otherwise, which is what took minutes on Windows, where Defender looks at each of its 95,000 files as it is read.
That finds an install that is broken or partial, not a file rewritten on purpose to the same size with its times set
back, nor damage the disk did in place. `fieldbook doctor --deep` reads
every file again against the list made at install; `fieldbook update` always does. `fieldbook setup`, run again,
checks it as doctor does.

`fieldbook doctor --report` writes the same to a file in `~/.local/state/fieldbook/` and prints where. The token and
other secrets are taken out, so you can attach it to an issue; look it over first anyway.

### Where the logs are

| What | Where |
| --- | --- |
| The panel's log | VS Code's Output panel, "Fieldbook" (**Fieldbook: Show Log**) |
| What setup said during the first run | VS Code's Output panel, "Fieldbook Setup" (**Show details**) |
| Setup's log | `~/.local/state/fieldbook/setup.log` (on Windows, `%LOCALAPPDATA%\Fieldbook\state\setup.log`) |
| The agent's log | `~/.local/state/fieldbook/agent.log` (on Windows, `%LOCALAPPDATA%\Fieldbook\state\agent.log`) |
| Doctor's reports | `~/.local/state/fieldbook/doctor-*.txt` (on Windows, in `%LOCALAPPDATA%\Fieldbook\state`) |

The token is taken out of every log.

## Updating

**To check and repair the install you have**, run `fieldbook update` (or **Fieldbook: Check and Repair Fieldbook's
Agent**). It reads every file of Node, DeepSeek Harness and Fieldbook's core again against what was installed, and
installs again what is missing or damaged.

**To move to a new release of Fieldbook**, run `./setup.sh` from the new release's setup bundle, then install the new
release's extension. Setup installs the new DeepSeek Harness beside the old one. `fieldbook update` does not move to
another version.

Fieldbook runs only the version of DeepSeek Harness it was tested with, so an update elsewhere can never break it. If
the extension and the install come from different releases, the panel says so (see
[Troubleshooting](#troubleshooting)).

## Uninstalling

```sh
fieldbook uninstall
```

It asks before it removes anything (`--yes` skips the question), and `--dry-run` says what it would do. It:

- stops the agent;
- offers to revoke this computer's token on the server first, where the server can, so no working token is left
  behind (`--revoke-token` or `--keep-token` answer that in advance);
- removes the `fieldbook` command, Node, DeepSeek Harness, Fieldbook's core, the configuration and the server's
  certificate authority, the logs and doctor's reports, the downloads, and **the undo history** (every folder's
  checkpoints: no turn can be undone after this, even in sessions you keep);
- **keeps your sessions**, unless you add `--purge`. They stay in `~/.local/share/fieldbook/dsh-home/sessions` (with the usual folders; under `FIELDBOOK_HOME`, in its
  `data/dsh-home/sessions`), and
  hold your whole conversations, with the code the agent read. Delete that folder, or use `--purge`, if you do not
  want them kept.

It removes only the files and folders Fieldbook made, and says what it left. The AppArmor profile, if setup added one,
is a change to the system: it stays, and uninstall says how to remove it.

On Windows it also takes back what Fieldbook gave the sandbox on each folder you opened (the files its accounts made
there become yours), then removes the sandbox's accounts, their group and Windows' network filters for them, which
needs an administrator again: Windows asks once. The sandbox's read access to Fieldbook's own Node and DeepSeek
Harness is not taken back file by file: they are removed right after, and once the group is gone (Windows' step says
it removed it, and its SID names nothing any more) its entries let no one in. Where the group stays (Windows' prompt
answered no, the group was kept, or the accounts are another person's), uninstall takes that read access back
after Windows' step, before it goes on. It takes `%LOCALAPPDATA%\Fieldbook\bin` off your PATH. If Windows
still has an account's profile in use, uninstall says so and removes nothing more: restart Windows, then run it again.

Then remove the extension in VS Code's Extensions view. Fieldbook's uninstall does not touch VS Code, so your
always-allow rules and the list of folders with web search on stay in VS Code's own storage.
