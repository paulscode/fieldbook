# Setup

Fieldbook's setup installs DeepSeek Harness (`dsh`, an open-source coding agent) on your computer, connects it to
your Outcrop server, and checks that it is configured to talk to that server and nothing else. Linux first; macOS
and Windows later.

## What it needs

- Linux on x86-64 or arm64, with glibc 2.28 or newer: Ubuntu 20.04, Debian 10, Fedora 29 or later. It is tested on
  Ubuntu 24.04, Debian 12 and Fedora 45 with the current bundle, and Ubuntu 22.04 and Debian 13 with an earlier one
  (`test/vm/RESULTS.md`).
- 1.5 GB free where Fieldbook's files go, and `curl` or `wget`, `tar`, `xz` and `sha256sum`.
- Your Outcrop server's name (the one in its console's address), and a token for this computer, made in the
  console under Tokens.
- Worth having: `git` (Fieldbook's undo uses it) and `bwrap`, from the package `bubblewrap` (the sandbox for the
  agent's commands).

## Install

Until there is a download address, the release bundle is built from this repository:

```sh
npm ci
npm run build:setup
tar -xzf dist/fieldbook-setup-0.1.0-linux.tar.gz
cd fieldbook-setup-0.1.0-linux
./setup.sh --server YOUR-SERVER.local
```

The `.sha256` file beside the archive tells a damaged download from a whole one, not a changed one: whoever could
change the archive on its way could change that file too. To know a bundle is the one built, compare its SHA-256 with
one you have by another way you trust (from the person who built it, or a release page over HTTPS), or build it
yourself from this repository at the same commit (`npm run build:setup` makes the same bytes from the same sources).

`setup.sh` downloads Node 24.22.3 from nodejs.org and checks it against the SHA-256 written into the script when the
bundle was built, and the files it unpacks against the list of them written in too; then `fieldbook setup` does the
rest, in seven steps, saying what it finds in each:

1. **This computer:** the system, glibc, free space, git, a proxy, and the sandbox, by trying it.
2. **DeepSeek Harness**, installed with npm from Fieldbook's lockfile (about 300 MB to download, 1.3 GB on disk; no
   package's install script runs), and Fieldbook's own core beside it.
3. **The server:** it must answer as Outcrop. HTTPS where this computer already trusts the server's certificate,
   otherwise plain HTTP, with a note on what that means.
4. **The token:** the server must accept it. It is kept in dsh's credentials file, readable by you alone.
5. **The configuration:** `config.json`, and dsh's patch, generated from it.
6. **The check:** the privacy check of dsh's configuration; then the agent starts and the server answers a first
   question, asked as a new session would ask it, so that your first session finds its beginning ready: "Your server
   answered in 24 s (the first question is the slow one). Preset: speed. Nothing is configured to leave your network."
7. **The command:** `fieldbook`, in `~/.local/bin`.

Run it again at any time (`./setup.sh`, or `fieldbook setup`): it changes only what is not as it should be, and says
"Nothing changed" when everything is.

Without a person at the keyboard: `--server NAME`, `--token-file FILE` (the token alone, on one line), `--https` or
`--http`, and `--yes`. `--dry-run` says what setup would do, and writes and starts nothing. Each step that fails has
its own exit code, 10 to 16, and a failed privacy check 4 (`fieldbook setup --help` lists them); `setup.sh` has its
own, 20 to 29, for what stops it before Node is there (`./setup.sh --help`). `--yes` is needed where there is no
terminal to ask on. Setup's log is
`~/.local/state/fieldbook/setup.log`, with the token taken out.

## Where it puts things

| Folder | What |
| --- | --- |
| `~/.local/share/fieldbook` | Node, DeepSeek Harness and Fieldbook's core, each in a folder of its version; dsh's own home (your sessions, and the token in `.credentials.yaml`); `install.json` |
| `~/.config/fieldbook` | `config.json` (the server, and how commands may use the network) and `dsh.patch.yml`, generated from it |
| `~/.local/state/fieldbook` | `setup.log`, `agent.log`, doctor's reports |
| `~/.cache/fieldbook` | downloads, and npm's cache |
| `~/.local/bin/fieldbook` | the command |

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

How long answers last: until the session is deleted in Fieldbook, the setting changes, or the agent's supervisor
stops (they are kept in its memory only). dsh unloading a session it has not used for a while, or being started
again, keeps them; a session deleted outside Fieldbook (in dsh's own web page, say) keeps them until the supervisor
stops. A site denied is refused from then on without being looked up. With nothing to ask (no window open and no
`fieldbook run` on a terminal) a site is refused after 30 seconds, and one nobody answers after ten minutes; either is
asked again next time. `fieldbook run` without a terminal cannot answer: while a window is open it leaves the question
to the window, and otherwise refuses the site this once, keeping nothing. A command often gives up waiting
before you answer (dsh stops a command after two minutes by default, and some tools sooner, pip after 15 seconds):
run it again once you have answered.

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
on, without restarting the agent.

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
  the token, the server (its preset and speeds, where it reports them), the privacy check, the sandbox, the agent, a
  proxy, free space, whether the data folder is on a network file system, and git. Each line marked ✗ says what to
  do; `--report` writes the same, with secrets taken out, to a file you can share.
- `fieldbook update` checks that what is installed is what this Fieldbook's pin says, and installs again what is
  missing or changed: every file of Node against the list of its files Fieldbook was built with, every file of
  DeepSeek Harness against the list made when npm had installed it, and Fieldbook's core, its pin files and its guard
  against the digests built into the core. Node it cannot install from here (it runs on it): it says to run setup.sh.
  The DeepSeek Harness list is in its own folder: it finds damage, not a change made by a program running as you,
  which could change the list too (Node's list is vouched for by what Fieldbook was built with; the core and its pin
  are as safe as the folder they are in).
- `fieldbook uninstall` stops the agent and removes the command, Node, DeepSeek Harness, Fieldbook's core, the
  configuration, the logs and the downloads: only the files and folders Fieldbook names in its own folders, never
  anything through a link; whatever else is there stays, and it says what. Your sessions are kept unless `--purge`.
  Where the server can do it, it offers to revoke this computer's token first (`--revoke-token`, `--keep-token`). It
  asks before it removes anything, or takes `--yes` (needed where there is no terminal). Without `install.json` it
  removes nothing unless `--clean`. The AppArmor profile, a change to the system, stays; where setup wrote it,
  uninstall says how to remove it.

## Development

`setup/cli/` is the core, the `fieldbook` command; `setup/linux/setup.sh` is the bootstrap (POSIX `sh`, checked by
`npm run lint:sh`, which needs `shellcheck` on `PATH`, or named by `SHELLCHECK`). `scripts/pin-node-files.mjs` writes
into the pin the SHA-256 of the list of files of each Linux Node archive, when the pin moves to another Node. `npm run build:setup` builds the bundle, `npm test` runs the unit tests,
and `test/vm/` holds the clean-machine tests.
