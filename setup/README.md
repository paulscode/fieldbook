# Setup

Fieldbook's setup installs DeepSeek Harness (`dsh`, an open-source coding agent) on your computer, connects it to
your Outcrop server, and checks that it is configured to talk to that server and nothing else. Linux first; macOS
and Windows later.

## What it needs

- Linux on x86-64 or arm64, with glibc 2.28 or newer: Ubuntu 20.04, Debian 10, Fedora 29 or later. It is tested on
  Ubuntu 22.04 and 24.04, Debian 12 and 13, and Fedora 45 (`test/vm/RESULTS.md`).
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

`setup.sh` downloads Node 24.22.3 from nodejs.org and checks it against the SHA-256 written into the script when the
bundle was built; then `fieldbook setup` does the rest, in seven steps, saying what it finds in each:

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
own, 20 to 28, for what stops it before Node is there (`./setup.sh --help`). Setup's log is
`~/.local/state/fieldbook/setup.log`, with the token taken out.

## Where it puts things

| Folder | What |
| --- | --- |
| `~/.local/share/fieldbook` | Node, DeepSeek Harness and Fieldbook's core, each in a folder of its version; dsh's own home (your sessions, and the token in `.credentials.yaml`); `install.json` |
| `~/.config/fieldbook` | `config.json` (the server, and how commands may use the network) and `dsh.patch.yml`, generated from it |
| `~/.local/state/fieldbook` | `setup.log`, `agent.log`, doctor's reports |
| `~/.cache/fieldbook` | downloads, and npm's cache |
| `~/.local/bin/fieldbook` | the command |

With `FIELDBOOK_HOME=/some/folder`, all of it goes in that one folder instead.

## The sandbox

The agent runs commands (tests, builds, `git status`) in dsh's sandbox, which Fieldbook tightens: commands can write
only in the project's folder, cannot see Fieldbook's own files (the token among them) or your desktop session, find
the project's `.git` and editor settings read-only, and ask before they use the network. It needs `bwrap`.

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
  missing or damaged.
- `fieldbook uninstall` stops the agent and removes the command, Node, DeepSeek Harness, Fieldbook's core, the
  configuration, the logs and the downloads. Your sessions are kept unless `--purge`. Where the server can do it, it
  offers to revoke this computer's token first (`--revoke-token`, `--keep-token`). The AppArmor profile, a change to
  the system, stays; uninstall says how to remove it.

## Development

`setup/cli/` is the core, the `fieldbook` command; `setup/linux/setup.sh` is the bootstrap (POSIX `sh`, checked by
`npm run lint:sh`, which needs `shellcheck`). `npm run build:setup` builds the bundle, `npm test` runs the unit tests,
and `test/vm/` holds the clean-machine tests.
