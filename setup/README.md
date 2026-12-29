# Setup

Fieldbook's setup installs DeepSeek Harness (`dsh`, an open-source coding agent) on your computer, connects it to
your Outcrop server, and checks that it is configured to talk to that server and nothing else. Linux, macOS and
Windows.

## What it needs

- Linux on x86-64 or arm64, with glibc 2.28 or newer: Ubuntu 20.04, Debian 10, Fedora 29 or later. It is tested on
  Ubuntu 24.04, Debian 12 and Fedora 45 with the current bundle, and Ubuntu 22.04 and Debian 13 with an earlier one
  (`test/vm/RESULTS.md`).
- Or macOS 13.5 or newer (the oldest the pinned Node runs on), on Apple silicon or Intel. It is tested end to end on
  GitHub's macOS runners (Apple silicon, CI's `macos` job), and its bootstrap on macOS 15.5 on Intel.
- Or Windows 11 on x86-64 (arm64, and Windows 10 version 1809 or later, expected to work and not tested), with Windows
  PowerShell 5.1 (every Windows 10 and 11 has it). It is tested end to end on GitHub's Windows runners (CI's
  `windows` job) and on a Windows 11 machine. The sandbox needs an administrator's permission once (one UAC prompt),
  Windows' Secondary Logon service not turned off, and a sign-in to Windows itself (with a password, PIN or face; not
  over SSH with a key alone, where Windows cannot keep the sandbox accounts' passwords for you). **Windows is a
  preview:** its sandbox has not yet passed an independent test of whether the agent's commands can get out of it. Until it has, do not rely on it to contain commands you would not run yourself.
- 1.5 GB free where Fieldbook's files go, and `curl` or `wget`, `tar`, `xz` and `sha256sum`; on macOS, `curl`, `tar`
  and `shasum`, which every Mac has.
- Your Outcrop server's name (the one in its console's address), and a way to approve this computer there: pairing
  (in the console: Connect → Pair a device, or the Fieldbook tile; or `outcrop pair` on the server), or a token made in the
  console under Access (or on Connect, with the Fieldbook tile's Make a token by hand instead).
- Worth having: `git` (Fieldbook's undo uses it) and, on Linux, `bwrap`, from the
  package `bubblewrap` (the sandbox for the agent's commands). On macOS the sandbox is macOS's own, and git comes with
  Apple's command line tools (`xcode-select --install`) or Homebrew.

## Install

Until there is a download address, the release bundle is built from this repository:

```sh
npm ci
npm run build:setup
tar -xzf dist/fieldbook-setup-0.1.0-unix.tar.gz
cd fieldbook-setup-0.1.0-unix
./setup.sh --server YOUR-SERVER.local
```

The `.sha256` file beside the archive tells a damaged download from a whole one, not a changed one: whoever could
change the archive on its way could change that file too. To know a bundle is the one built, compare its SHA-256 with
one you have by another way you trust (from the person who built it, or a release page over HTTPS), or build it
yourself from this repository at the same commit (`npm run build:setup` makes the same bytes from the same sources).

`setup.sh` downloads Node 24.22.3 from nodejs.org and checks it against the SHA-256 written into the script when the
bundle was built, and the files it unpacks against the list of them written in too; then `fieldbook setup` does the
rest, in seven steps, saying what it finds in each:

1. **This computer:** the system, glibc (or the macOS version), free space, git, a proxy, and the sandbox, by trying
   it.
2. **DeepSeek Harness**, installed from Fieldbook's lockfile (about 160 MB to download, 230 MB on Windows, under 1 GB on disk; no
   package's install script runs), and Fieldbook's own core beside it. Fieldbook's own installer does it: each
   package's tarball from registry.npmjs.org, checked against the lockfile's sha512 before any of it is used, unpacked
   into the tree `npm ci` would make, with the rules of the npm beside Fieldbook's Node. A package that is not the
   lockfile's stops the install. Where npm's settings ask for what the installer does not do (another registry, a
   certificate authority, `strict-ssl=false`, a token in `.npmrc`, a socks proxy) or the downloads fail, setup says so
   and runs `npm ci --ignore-scripts` instead; `FIELDBOOK_DSH_INSTALLER=npm` always does. The tarballs are kept in
   the cache folder (only the current pin's), checked again on each use.
3. **The server:** it must answer as Outcrop. Over HTTPS where the server offers it (see "HTTPS" below), otherwise
   plain HTTP, with a note on what that means.
4. **The token:** by pairing, where the server can pair: setup shows a code, you approve it in the console, and the
   token comes to this computer; or one you paste. The server must accept it. It is kept in dsh's credentials file,
   readable by you alone, and never shown or logged.
5. **The configuration:** `config.json`, and dsh's patch, generated from it.
6. **The check:** the privacy check of dsh's configuration; then the agent starts and the server answers a first
   question, asked as a new session would ask it, so that your first session finds its beginning ready: "Your server
   answered in 24 s (the first question is the slow one). Preset: speed. Nothing is configured to leave your network."
7. **The command:** `fieldbook`, in `~/.local/bin`.

Run it again at any time (`./setup.sh`, or `fieldbook setup`): it changes only what is not as it should be, and says
"Nothing changed" when everything is.

Without a person at the keyboard: `--server NAME`, `--token-file FILE` (the token alone, on one line) or `--pair`
(setup prints `Pairing code: WXYZ-4821` on a line of its own, and waits for it to be approved), `--ca-sha256
FINGERPRINT` (see "HTTPS"), `--https` or `--http`, and `--yes`. `--dry-run` says what setup would do, and writes and starts nothing.

The person's choices, kept from then on: `--network per-site | every-site | off` ("Commands and the network", below;
"Ask per site" unless you say), and `--web-search on | off` (whether Fieldbook's agent offers your server's web tools,
which you then turn on folder by folder in VS Code; off unless you say, and kept as it is when not given), and
`--allow-switch on | off` (whether pairing asks that this computer may switch the server's model; off unless you say).
`--install-only` runs steps 1, 2 and 7 alone (this computer, DeepSeek Harness and Fieldbook's core, the command): no
server, no token, no configuration, for a run of setup after it.

`--events` is for a program that runs setup, as the VS Code extension's first run does (`extension/README.md`): what
setup says goes to stderr, and stdout has one JSON object a line saying where it is (each step, each line it says, the
pairing code and name with when the request ends, a fingerprint for the person to compare, what it found, and how it
ended), never the token. With it, `--token-stdin` takes the token from the first line of stdin, so that it touches no
file but dsh's credentials file; and the end of stdin (the program that started setup is gone) stops setup as Ctrl-C
would, where that matters: while it waits for a pairing's approval, and while DeepSeek Harness installs. A stop
while it installs (Ctrl-C, SIGTERM, SIGHUP, or that end) stops the install (and npm, where npm does it), and nothing
of that install is kept. setup.sh
takes `--events` too: its own words go to stderr, and stdout says when it checks, downloads and unpacks Node.

One setup at a time in a Fieldbook home: `setup.sh`, `fieldbook setup` and `fieldbook update` hold `setup.lock` in its
data folder for their whole run (setup.sh takes it before it touches Node, and the core keeps it), and a second run
stops at once with exit code 17, saying another runs. The lock names its holder's process ID and start time; a lock
whose process is gone, or whose ID another process has now, is taken over; a lock path that is a link or not a plain
file is refused; and the holder lets go of it on Ctrl-C, SIGTERM and SIGHUP too. Exit code 17 names the lock's
file, to remove where no setup is running.

Setup changes nothing under a running session: before the first thing it writes (a token pairing is about to bring,
the token, the configuration) it asks the agent's supervisor to stop if no session runs, which the supervisor decides
itself (no client is let in meanwhile, so a turn that starts between the look and the stop keeps it running). Where a
session runs, setup stops with exit code 18 and changes nothing; once the session ends, run it again. The agent starts
again in step 6, and where the run ends before that, the word that it was stopped on purpose is taken back, so that VS
Code windows start it again. A run that writes nothing leaves the agent running, and while a session runs it does not
run dsh's dump of the configuration under it (the agent checked it when it started, and watches its home).

Each step that fails has
its own exit code, 10 to 16, and a failed privacy check 4 (`fieldbook setup --help` lists them); `setup.sh` has its
own, 20 to 29, for what stops it before Node is there (`./setup.sh --help`). `--yes` is needed where there is no
terminal to ask on. Setup's log is
`~/.local/state/fieldbook/setup.log`, with the token taken out.

## Pairing

Where the server can pair (Outcrop with pairing, its `/health` says so) and this computer has no token for it, setup
offers pairing first; answer no to paste a token instead. With web search on (`--web-search on`, or as config.json has
it), pairing asks the server for the web tools too (`["inference", "web"]`), which the console's approver can take away;
and `--pair --web-search on` pairs again a computer whose token the server says may not use them (doctor says so, and
that this fixes it). With `--allow-switch on` (kept in config.json from then on, `options.allowSwitch`, until
`--allow-switch off`), pairing asks for the switch too (`"switch"` in `wants`): this computer may then switch the
server's model, for everyone using it, from the server menu in VS Code. It is never asked for unless chosen (here, or
with the first run's box), only on a server whose `/health` lists `switch`, and `--pair` pairs again a computer whose
token lacks it. The approver sees it on its own line and may leave it out; setup says so when the token came without
it. Pairing must be open on the server first: in the console, Connect → Pair a device (or the Fieldbook tile) → Open
pairing. Or run `outcrop pair open` on the server. It stays open ten minutes. Setup asks under this computer's name
(its host name, which you can change), for the model (and for the web tools too, with web search on), and shows a
code:

```text
   Approve this computer in YOUR-SERVER.local's Outcrop console. Its code:

        W X Y Z  -  4 8 2 1

   It asks to be called "my-laptop", and to use the model. In the Outcrop console, on Connect → Pair a device (or the Fieldbook tile), click Approve…, then type the last four characters. Or run `outcrop pair approve WXYZ-4821` on the server.
   Waiting for the approval (10 min left; Ctrl-C stops)...
```

Approve it where the code matches, by typing its last four characters. The token comes straight to this computer and
is stored as a pasted one is, with the fingerprint of the certificate authority pairing gave beside it. Rejected in the
console, setup stops and says so (run it again to ask again); not approved in time, or forgotten by the server (it
restarted), setup says so and, at a terminal, asks whether to start again. Setup shows a code only in the form Outcrop
makes one, and a name only when a token could have it. If the server approves and then sends an answer Fieldbook
cannot use, setup names the token to revoke in the console. Over plain HTTP, someone on the network can read the token
as it comes, as they could read a pasted token on every request after; setup then moves to HTTPS (below), so that what
follows is encrypted.

## HTTPS

Outcrop's API answers over HTTPS too, signed by a certificate authority of its own: the console's, whose name
constraints let it sign only for the server's own names and addresses; or, on StartOS, StartOS's root, which can sign
for any site. Setup uses it by default, without putting anything in the system's store:

- It fetches the authority from the server and trusts it only once its SHA-256 fingerprint matches one that came
  another way: the one given with `--ca-sha256`, or, at a terminal, the one you compare with the console's Connect
  page (HTTPS for apps) or with what `outcrop console ca` prints on the server (with an older Outcrop on StartOS,
  which refuses that command there: StartOS's root certificate authority, from StartOS's own settings); or the one
  pairing gives, but only for an authority whose name constraints (marked critical) permit single addresses alone
  (/32, /128) and no names but the server's own, exactly as Outcrop's console writes them: the name you gave, its
  first label, that label with `.local`, and `localhost`, a first label never a top-level domain of the internet (a
  server called `dev.local` would name every `.dev` site; Fieldbook keeps IANA's list, `shared/src/tlds.ts`, refreshed
  by `scripts/tld-list.mjs`), and addresses only of private networks or the server's own.
  A server reached by its address has no name to judge them by, so there you compare the fingerprint. Then setup checks that the server answers over HTTPS with the authority, before it writes
  anything. An authority that is not limited so, setup says plainly.
- It keeps the authority beside `config.json`, in `server-ca-<the start of its fingerprint>.pem` (readable by you
  alone), with its fingerprint, and the server's plain HTTP address, in `config.json`. The check before every start of
  the agent refuses an authority file that is not the one `config.json` names, or that others may change.
- **Who trusts it.** Fieldbook's own requests (setup, doctor, status, uninstall, the extension's) add it to the
  certificates the computer trusts, for the server's address alone. The agent, dsh, gets it from Fieldbook's guard:
  the patch names the file and its fingerprint in the guard's row, and the guard, inside dsh's process, reads the
  file, holds it to that fingerprint, and adds it to what that process trusts (Node's `tls.setDefaultCACertificates`)
  before dsh is used; dsh's web tools, which connect as dsh starts, wait for it. Node applies it to every connection of that
  process: dsh trusts it for whatever it may sign. For Outcrop's own authority that is the server alone; for a StartOS
  root it is any site. Nothing of it is in dsh's environment (no `NODE_EXTRA_CA_CERTS`), so the commands the agent
  runs do not trust it, in the sandbox or outside it, even with Full access; the sandbox still leaves the variable out,
  should it ever be set, and the file is out of their sight there. A file that is not the one `config.json` names
  stops the guard: dsh reports it as not activated, and Fieldbook stops dsh before it is used.
- A server whose certificate this computer already trusts (a public one, or an authority you added to the system)
  is used over HTTPS as it is, with no file of Fieldbook's.

Without a terminal and without a fingerprint, a first setup stops and says how to give one (`--ca-sha256`, or
`--pair`); an install on plain HTTP from before stays there, and setup and `fieldbook doctor` say the server offers
HTTPS. `--server NAME --http` keeps plain HTTP on purpose (with a token for it: one stored for HTTPS is not sent over
plain HTTP). When the kept authority no longer works (its file was changed, or the server's authority changed), setup
fetches it again from the server's plain HTTP address and compares it with the fingerprint it kept, asking you when
they differ; doctor says what happened.

## macOS

The same bundle and the same `setup.sh` (POSIX `sh`, which macOS's `/bin/sh` runs) take a branch of their own on a Mac:

- **macOS 13.5 or newer**, from `sw_vers -productVersion`; older stops with exit code 22.
- **The processor's own Node:** `sysctl -n hw.optional.arm64` is 1 on Apple silicon, also in a terminal running under
  Rosetta (where `uname -m` says `x86_64`), so the arm64 Node is installed there; otherwise `x86_64` means the Intel one.
  The archive is `node-v24.22.3-darwin-arm64.tar.xz` or `-darwin-x64.tar.xz`, checked against its pinned SHA-256 with
  `shasum -a 256`, unpacked by macOS's own `tar` (which reads `.xz` itself), and its files listed and checked against
  the pin's list for that platform (`filesSha256`, made on macOS: below).
- **The lock** names the process ID and its start time as `ps -o lstart=` gives it (there is no `/proc`), written as
  YYYYMMDDHHMMSS the same way by setup.sh and the core, so that a process that has the ID since a setup was stopped by
  force does not hold it; a holder counts as there while `ps -p` sees it, whoever's process it is. The folder an unpack
  works in is named by the same two.
- **Quarantine:** `curl` marks nothing it downloads, and Node's own programs are signed by the Node project, so nothing
  is expected; were Node marked anyway (`com.apple.quarantine`, from an archive put in the cache from a browser),
  setup.sh says how to take the mark off. The bundle itself is text only.
- **git:** `/usr/bin/git` is a stand-in that opens a dialog to install Apple's command line tools when they are not
  there. Setup and doctor run it only where `xcode-select -p` says they are, and otherwise say how to get git; a git
  elsewhere on `PATH` (Homebrew's) is used as it is.
- **The sandbox:** macOS's own (Seatbelt, `/usr/bin/sandbox-exec`), with Fieldbook's deny-by-default profile, tried
  in each setting of "Commands and the network" and counted as working only where a write outside the project, a read
  of Fieldbook's files and a connection the setting does not allow are each refused. `install.json` records it as
  `"sandbox": {"seatbelt": "/usr/bin/sandbox-exec"}` (with the settings it failed with, if any), and the patch carries
  the profile. Nothing to fix with `sudo`, so `--fix-sandbox` does nothing there. Commands share the Mac's own
  addresses: in "Off", "Ask per site" and "Every site" they cannot reach servers on this Mac; "Allowed" can.
- **node-pty's `spawn-helper`**, through which DeepSeek Harness's terminal starts commands, gets its executable bit
  after the package has been checked against the lockfile (what dsh's own install script, which `--ignore-scripts`
  skips, would do); doctor and `fieldbook update` find one without it.
- **The command** is the same `#!/bin/sh` launcher in `~/.local/bin`. macOS puts nothing there on `PATH`: setup says
  how to add it in `~/.zprofile`.
- **Undo** writes files back through macOS's own folder-relative calls (`openat` and the others, reached with koffi
  from the installed DeepSeek Harness), with git from Apple's command line tools, or Homebrew's when its folders belong
  to you and the admin group and nobody else can write to them; uninstall finds Fieldbook's leftover processes with
  `ps`.

## Windows

The same setup folder, in a zip (`fieldbook-setup-<version>-windows.zip`), with `setup.ps1` for Windows PowerShell
5.1 and `setup.cmd`, which runs it with the execution policy set aside for that one run:
`setup.cmd --server YOUR-SERVER.local` (or `powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 ...`), with
the same options as `setup.sh`, and the same exit codes before the hand-over (`setup.ps1 --help`).

- **Windows 10 version 1809 (build 17763) or newer**, from `[Environment]::OSVersion`; older stops with exit code 22.
  The processor from `PROCESSOR_ARCHITEW6432` or `PROCESSOR_ARCHITECTURE`: `AMD64` or `ARM64`.
- **Node:** `node-v24.22.3-win-x64.zip` (or `-win-arm64`), downloaded with `Invoke-WebRequest` (TLS 1.2), checked
  against its pinned SHA-256, unpacked with .NET's `ZipFile`, and its files listed and checked against the pin's list
  for that platform (made on Windows by CI's `windows` job). `node.exe` is at the top of its folder.
- **The lock** names setup.ps1's process ID and its start time (Get-Process's StartTime, in UTC, as YYYYMMDDHHMMSS).
  Windows has no `exec`: setup.ps1 starts the core and waits for it, and the core holds the lock in setup.ps1's name
  (it is told whose it is, and takes it only from its own parent), which setup.ps1 lets go of when the core ends.
- **The sandbox** is Fieldbook's own (`shared/windows/fieldbook-sandbox.mjs`): each command runs as an account of its
  own with a write-restricted token at Low integrity, and Windows' filtering platform keeps that account off the network
  but for Fieldbook's proxy. In step 2, once DeepSeek Harness (whose koffi it uses) is installed, setup installs the
  runner, then, where the sandbox is not set up for this person (setup's record in `HKLM\SOFTWARE\Fieldbook\Sandbox`
  names another, the accounts' group is not the one `install.json` has, or the passwords kept for the person are
  missing), runs its one step as an administrator (`setup/windows/sandbox-elevated.ps1`, through a UAC prompt; with
  `--events`, an `administrator` event first) and keeps the accounts' passwords with DPAPI
  (`sandbox-person.ps1 -Store`). Every run it gives the accounts' group read access to Fieldbook's Node, DeepSeek
  Harness and the runner, and grants every folder sessions ran in again under the group's current SID. Where it cannot
  be had (Secondary Logon off, DPAPI unavailable in a sign-in with an SSH key alone, PowerShell in Constrained Language
  Mode, set up for another person on this computer, or the prompt answered no), setup says why and goes on without it:
  `install.json` records no sandbox, and DeepSeek Harness's own runner keeps commands' writes to the project.
  `install.json` records the sandbox as `"sandbox": {"windowsRunner": ..., "koffi": ..., "groupSid": ...}`.
- **The command** is `fieldbook.cmd` in `%LOCALAPPDATA%\Fieldbook\bin`, which setup adds to the user's own `Path`
  (`HKCU\Environment`, no administrator; new terminals see it).
- **The agent** listens on a named pipe of a random name, which `run\agent.pipe` names (Node has no Unix sockets on
  Windows); processes are ended as trees (`taskkill /T`); who may reach Fieldbook's files is read from their owner and
  ACL. Commands run in PowerShell (dsh's `tool-pwsh`).
- **Undo** uses Git for Windows from where its installer puts it (`Program Files\Git\cmd`, or the person's
  `AppData\Local\Programs\Git\cmd`), where every file and folder on the way belongs to the person, SYSTEM, the
  Administrators or TrustedInstaller and nobody else can change it.
- **Uninstall** takes back the sandbox's permissions on every folder (as the person, with what the accounts made there
  given to the person), runs the administrator step's undo (a UAC prompt again: the accounts, the group, the filters,
  the record), removes the kept passwords, and takes the command's folder off the user's `Path`.

## Where it puts things

| Folder | What |
| --- | --- |
| `~/.local/share/fieldbook` | Node, DeepSeek Harness and Fieldbook's core, each in a folder of its version; dsh's own home (your sessions, and the token in `.credentials.yaml`); `install.json` |
| `~/.config/fieldbook` | `config.json` (the server, and how commands may use the network), `dsh.patch.yml`, generated from it, and `server-ca-*.pem`, the server's certificate authority, where it has one |
| `~/.local/state/fieldbook` | `setup.log`, `agent.log`, doctor's reports |
| `~/.cache/fieldbook` | downloads: the pin's tarballs (`dsh-tarballs`), and npm's cache where npm ci installed |
| `~/.local/bin/fieldbook` | the command |

On Windows, all of it is in `%LOCALAPPDATA%\Fieldbook`: `data`, `config`, `state`, `cache`, and `bin\fieldbook.cmd`. A `FIELDBOOK_HOME` must
be a folder in your profile folder there (a folder elsewhere, such as `C:\fieldbook`, takes the permissions of the
folder it is made in, which commonly let every account of the computer read it).

With `FIELDBOOK_HOME=/some/folder`, all of it goes in that one folder instead, in folders named `data`, `config`,
`state`, `cache` and `bin`. It must be a folder of Fieldbook's own: setup refuses your home folder, a folder that holds
it, and a folder that already holds a `data`, `config`, `state` or `cache` of something else's, and suggests a new
folder in it instead (`FIELDBOOK_HOME=/some/folder/fieldbook`).

## The sandbox

The agent runs commands (tests, builds, `git status`) in dsh's sandbox, which Fieldbook tightens: commands can write
only in the project's folder, cannot see Fieldbook's own files (the token among them) or your desktop session, find
the project's `.git` and editor settings read-only, and have no network of their own.

### Commands and the network

`config.json`'s `options.commandsNetwork` says how commands reach the network now. `fieldbook setup --network
per-site`, `every-site` or `off` records your choice apart, as `options.commandsNetworkChosen` (`"off"` is written
`"ask"`; you can set it by hand too), and at every run setup works out `commandsNetwork` from it and from what the
sandbox can do then: your choice where it can, "Off" where the proxy cannot run, "Allowed" where the sandbox cannot
keep commands off the network at all. Your choice itself is never changed: once the sandbox can give it, it is what
you get. Without a choice setup uses its default, "Ask per site": an install from before it had "Off" as setup's
default, and setup moves it to "Ask per site" and says so; "Allowed" becomes "Every site".

- **Ask per site** (`per-site`, the default where the sandbox works): the agent's supervisor offers each command an
  HTTP and HTTPS proxy, and its environment names it (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their lower-case
  forms, npm's, `NODE_USE_ENV_PROXY=1`; `NO_PROXY` is this computer's own names only). The first time a session's
  command reaches a site (a host and a port), you are asked: "Allow registry.npmjs.org for this session?", in VS
  Code (Allow goes through VS Code's own dialog) or by `fieldbook run` on its terminal. The name is not looked up
  before you allow it (a lookup alone would carry what a command put in the name to whoever runs its DNS), so the
  question shows the name only, and where it leads is checked once you allow it: a name that turns out to lead to
  your local network is asked about again, with its addresses; one that leads to this computer, or nowhere, is
  refused. Nothing goes through until you answer. A session's subagents share its answers. Once a site is allowed,
  the session's commands can send it anything they can read, your files included.
- **Every site** (`every-site`): the same proxy lets every site on the internet through without asking. Names are
  looked up first; a host on your local network is asked about, with its addresses.
- **Off** (`ask`): no network at all. A command that needs it asks to run outside the sandbox, which is one approval
  each time, and runs with full access.
- **Allowed** (`allow`): commands keep the network as dsh ships it, and with it your desktop's X11 server, through its
  abstract socket, which only the sandbox's own network hides. Only where the sandbox cannot take the network away.

How long answers last: until you forget one, the session is deleted in Fieldbook, the setting changes, or the agent's
supervisor stops (they are kept in its memory only). "Sites this session", in the panel above the status line, lists
what the open session's commands were allowed and denied; "Forget" takes an answer back, as if never given, and
closes the connections open to a site that was allowed. With "Ask per site" the site is asked about again the next
time a command reaches it (to allow a site you denied, forget it, have the command run again, and allow it then,
through VS Code's dialog as the first time); with "Every site" a site on the internet forgotten then goes through
without asking, and one on your local network is asked about again. `fieldbook run` has no such list. dsh unloading
a session it has not used for a while, or being started again, keeps them; a session deleted outside Fieldbook (in
dsh's own web page, say) keeps them until the supervisor stops. A site denied is refused from then on without being
looked up. With nothing to ask (no window open and no `fieldbook run` on a terminal) a site is refused after 30
seconds, and one nobody answers after ten minutes; either is asked again next time. `fieldbook run` without a terminal
cannot answer: while a window is open it leaves the question to the window, and otherwise refuses the site this once,
keeping nothing. A command often gives up waiting before you answer (dsh stops a command after two minutes by default,
and some tools sooner, pip after 15 seconds), and the agent is told to stop then, and to say which site the task
needs, rather than run it again or try another site: once you have answered, ask it to run the command again.

Whatever is allowed, the proxy never reaches this computer: loopback (where the agent's own sign-in page listens) and
every address of this computer's network interfaces, read at each connection, in every form; nor link-local
addresses and the clouds' metadata addresses, multicast and reserved ranges, or your Outcrop server on any other port
than the one the agent uses (its name is looked up when the agent starts and every minute after; while no address of
it is known, nothing is reached on another port). A host on your local network is reached only by a name you allowed,
at the addresses the question showed; an address there written as an address is refused, and so is a name that is an
address in another form (`10.1`, `0x7f.1`). An answer for a host on your local network allows those addresses only: if
its name later leads to the internet, you are asked again ("Every site" lets the internet through). The proxy looks a
name up once per connection and connects only to an address it judged, so a name's DNS cannot lead an allowed site to
this computer, or to your network unasked. Connections that want the same name at once share one lookup; at most two
lookups run at once for a session's commands, and three for all of them, each counted until the system's resolver has
answered, so that names that never answer cannot take the threads the agent's own work needs. A connection with no
lookup free waits for one, up to ten seconds, and is refused (503) after that. Each session's commands get a socket of
the proxy of their own, chosen by the sandbox script from the session dsh names for the command, outside the sandbox:
one session cannot use another's answers. Limits per session: 64 connections at once, 16 GiB through it, and a
connection closed after five minutes with nothing sent (not while it waits for your answer).

What it does not cover: the proxy sees only a site's name and port, not what goes inside an HTTPS connection: an
allowed site's other users (other tenants of a shared host, any account on an allowed service, a code host's every
repository) can be sent anything too. A tool that ignores proxy settings (ssh, git over ssh, a database client) has no
network, and asks to run outside the sandbox, as with "Off"; `localhost` in one command does not reach a server
another command started; and the proxy does not go through a proxy of your own (a company's): the agent's supervisor
connects to the sites itself.

The sockets of services that run what they are asked to are hidden from commands: those in `/run` and `/tmp`, a few known ones elsewhere (Docker Desktop's, LXD's, Incus's, the Guix and Nix
daemons'), the sockets in `~/.ssh` (ssh's shared connections) and `~/.gnupg` as they are when each command starts, and those
setup and `fieldbook doctor` find in each file system mounted, to eight folders below its mount point, and in the
home folder, to eight below it, within 20 seconds (doctor's within 60, which setup keeps when its own runs out of
time); a socket deeper than that, or made after the last search, stays in reach until a search finds it. Their list
is a file the sandbox reads at each command's start, so a socket setup or doctor adds is hidden from the next command
on, without restarting the agent. bwrap takes at most 9,000 arguments, three for each socket: with more than 2,000
sockets, the folders that hold the most of them (16 or more each) are hidden whole instead, with whatever else is in
them, until the rest fits. Not a folder where, links followed, the project or another folder the sandbox mounts, your
home folder or Fieldbook's own folders are, nor one in the project: its sockets are then hidden one by one.

What that means for ssh and gpg: a folder of `~/.ssh` that holds a socket when a command starts is hidden whole, and
so is `~/.gnupg` then: a socket made there while the command runs is hidden too, and so is anything kept beside the
socket, keys included, which sandboxed commands then cannot read. A socket made while a command runs directly in
`~/.ssh`, or in a folder of it that held no socket when the command started, can be reached by that command: keep
ssh's `ControlPath` in a folder of its own in `~/.ssh` (`~/.ssh/sockets/%C`), with nothing else in it.

The patch, and so the agent's configuration, names the runtime folder only where it is outside `/run` and `/tmp`
(where `XDG_RUNTIME_DIR` is somewhere else, such as `/mnt/wslg/runtime-dir`): then a terminal with another
`XDG_RUNTIME_DIR` makes another patch, and setup run from it restarts the agent with it. It needs `bwrap`, the system's own (setup uses none that `PATH` alone names).

**On Ubuntu 24.04 and later**, AppArmor stops `bwrap` from making the user namespace it needs, until a profile allows
it. Setup says so, shows the profile, and completes without it: dsh then uses its own, weaker sandbox, in which
commands still write only in the project folder, but can use the network, reach your desktop session and read
Fieldbook's token, so "Commands and the network" is set to "Allowed". The fix is this profile, in
`/etc/apparmor.d/bwrap`, loaded with `sudo apparmor_parser -r /etc/apparmor.d/bwrap`:

```text
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
```

It has a cost: any program on the computer can then make a user namespace through bwrap, which Ubuntu restricts on
purpose, to shrink what an attacker who already runs code there can reach in the kernel. `./setup.sh --fix-sandbox`
shows the two commands and runs them with `sudo`; nothing applies it unasked. `fieldbook doctor` keeps saying how
things stand.

## Folders a session may not use

A command the agent runs may write anywhere in its session's folder, so Fieldbook refuses a session in:

- your home folder, or a folder that holds it: commands could change your settings, keys and shell start-up files;
- `/`, and the system's own folders `/proc`, `/sys`, `/dev` and `/run` (but a removable drive in `/run/media`): they
  hold no projects;
- `/tmp` and `/var/tmp`: shared with every user and program, emptied now and then, and shown to commands as empty;
- a folder that holds one of Fieldbook's own folders, or is inside one: commands could change what keeps the agent
  in check (its configuration, dsh's home, the `fieldbook` command).

Links are followed, so a link to one of these folders is refused like the folder. Open the project's own folder
instead, such as `~/projects/app`.

## Checking, repairing, removing

- `fieldbook doctor` checks everything, one line each: the install (Fieldbook's guard plugin included), `config.json`,
  the token, the server (its preset and speeds, where it reports them), HTTPS (the server's certificate authority
  Fieldbook keeps, and that the server is signed by it), the privacy check, the sandbox, the agent, a
  proxy, free space, whether the data folder is on a network file system, and git. Each line marked ✗ says what to
  do; `--report` writes the same, with secrets taken out, to a file you can share.
- `fieldbook update` checks that what is installed is what this Fieldbook's pin says, and installs again what is
  missing or changed: every file of Node against the list of its files Fieldbook was built with, every file of
  DeepSeek Harness against the list made when it was installed, and Fieldbook's core, its pin files and its guard
  against the digests built into the core. Node it cannot install from here (it runs on it): it says to run setup.sh.
  The DeepSeek Harness list is in its own folder: it finds damage, not a change made by a program running as you,
  which could change the list too (Node's list is vouched for by what Fieldbook was built with; the core and its pin
  are as safe as the folder they are in).
- `fieldbook uninstall` stops the agent and removes the command, Node, DeepSeek Harness, Fieldbook's core, the
  configuration, the logs, the undo history (the checkpoints of every folder, so no turn can be undone after it, even
  in sessions kept) and the downloads: only the files and folders Fieldbook names in its own folders, never
  anything through a link; whatever else is there stays, and it says what. Your sessions are kept unless `--purge`.
  Where the server can do it, it offers to revoke this computer's token first (`--revoke-token`, `--keep-token`). It
  asks before it removes anything, or takes `--yes` (needed where there is no terminal). Without `install.json` it
  removes nothing unless `--clean`. The AppArmor profile, a change to the system, stays; where setup wrote it,
  uninstall says how to remove it.

## Development

`setup/cli/` is the core, the `fieldbook` command; `setup/linux/setup.sh` is the bootstrap (POSIX `sh`, checked by
`npm run lint:sh`, which needs `shellcheck` on `PATH`, or named by `SHELLCHECK`). `scripts/pin-node-files.mjs` writes
into the pin the SHA-256 of the list of files of each Node archive of the system it runs on, when the pin moves to
another Node: the Linux archives' on Linux, the macOS archives' on macOS, each unpacked by that system's own `tar` as
setup.sh unpacks it. With `--check` it writes nothing and fails where the pin's list differs or is missing, printing
the one it found: CI's `macos` job runs it so for both macOS archives (downloading the one the runner does not use),
so that a move of the pin shows there the two values to commit. `npm run build:setup` builds the bundle (its folder made by `scripts/setup-folder.mjs`, which the extension's build uses
too, for the copy of setup its first run runs), `npm test` runs the unit tests,
and `test/vm/` holds the clean-machine tests.
