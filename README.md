# Fieldbook

A coding agent in VS Code, answered by your own server.

Fieldbook runs [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`, an open-source coding
agent) on your computer against [Outcrop](https://github.com/paulscode/outcrop) on your own network, so the model
runs on your own hardware. It configures dsh to talk to that server and nothing else, and checks that before the
agent starts. It has two parts:

- **Setup** (`setup/`): installs a pinned copy of DeepSeek Harness, connects it to your Outcrop server, checks it, and
  adds the `fieldbook` command. Linux, macOS and Windows.
- **The VS Code extension** (`extension/`): a chat panel in VS Code's secondary side bar, beside Chat and Claude Code.
  It works on the folder you have open, and keeps a history of sessions you can reopen and continue.

**Status:** early, and not released yet. Linux and macOS are supported. **Windows is a preview:** setup, the sandbox and
the extension work there and are tested on Windows 11 and GitHub's Windows runners, but the Windows sandbox has not yet passed an independent test of whether the agent's commands can get out of it. Until it has, do not rely on it to contain commands you would not run yourself.

It is for people who run an Outcrop server at home (often on StartOS) and use VS Code: when a cloud allowance has run
out, when a task does not need a frontier model, or when the project should not leave your network. It sits beside
Claude Code, not in place of it.

**Three ways in**, all to the same result: install the extension and let its panel set everything up; run setup in a
terminal, then install the extension; or start from your Outcrop console's Connect page, which gives your server's
name as Fieldbook takes it, and where you approve this computer. The [user guide](docs/guide.md) walks through each, and everything after.
[Working with a local model](docs/local-model.md) says what the model is good at, how to ask, and what to expect
from its speed.

## What it needs

- Linux on x86-64 or arm64, with glibc 2.28 or newer. Tested on Ubuntu 24.04, Debian 12 and Fedora 45, and earlier on
  Ubuntu 22.04 and Debian 13.
- Or macOS 13.5 or newer, on Apple silicon or Intel. Tested on GitHub's macOS runners (Apple silicon).
- Or Windows 11 on x86-64, signed in to Windows itself (not over SSH with a key alone), with an administrator's
  permission once for the sandbox. Tested on GitHub's Windows runners and a Windows 11 machine.
- An Outcrop server on your network, where you can approve this computer (pairing, in its console or with `outcrop
  pair`), or a token for it made in the console under Tokens.
- 1.5 GB free, and `curl` or `wget`, `tar`, `xz` and `sha256sum` (on a Mac, `curl`, `tar` and `shasum`, which every
  Mac has). `git` for undo, and on Linux `bubblewrap` for the sandbox that keeps the agent's commands in the project
  folder and off the network until you allow it; a Mac uses macOS's own sandbox.

## Install

Until there is a download address, build the release bundle from this repository, with Node 24:

```sh
npm ci && npm run build:setup
tar -xzf dist/fieldbook-setup-0.1.0-unix.tar.gz && cd fieldbook-setup-0.1.0-unix
./setup.sh --server YOUR-SERVER.local
```

On Windows, unpack `dist/fieldbook-setup-0.1.0-windows.zip` and run `setup.cmd --server YOUR-SERVER.local` in that
folder; the guide's [On Windows](docs/guide.md#on-windows) says what is different there.

Setup pairs this computer with the server (it shows a code; you approve it in the Outcrop console), or asks for a token
(or give it with `--token-file FILE`); moves to the server's HTTPS once the fingerprint of its certificate authority is
confirmed, never putting it in the system's store (`setup/README.md`, "HTTPS", says who then trusts it); installs everything in
`~/.local/share/fieldbook`; and ends by asking your server a first question: "Your server answered in 24 s (the first question is the slow one)."

## Use, check, remove

```sh
fieldbook run "add a test for parse()"   # one task, in this folder
fieldbook doctor                          # checks everything, and says what to do about what is not right
fieldbook uninstall                       # removes Fieldbook; your sessions are kept unless --purge
```

On Ubuntu 24.04 and later the sandbox needs one AppArmor profile, added once with `sudo`; setup explains it, shows
what it costs, and works without it. [`setup/README.md`](setup/README.md) has the details: every step, the options,
where the files go, and the sandbox.

## DeepSeek Harness's own web UI

`fieldbook web` opens DeepSeek Harness's own web UI, served by the shared agent, in your browser, signed in as you.
Your browser keeps two things from it: the sign-in address, in its history, and a sign-in cookie, for one day. While
the agent runs, either lets whoever uses that browser use the agent as you. The cookie is for the agent's address,
whose port is a new one each time the agent starts, and it signs in only until DeepSeek Harness starts again: Fieldbook
has it sign its cookies with a new secret at each start.
`fieldbook web --print` prints the address instead, for a browser of your choosing.
A session made there in a folder the panel refuses (your home folder, one that holds Fieldbook's own folders, and the
like) runs no tool, and no session's working directory moves into such a folder: Fieldbook's guard asks the agent's
supervisor about the session's folder, and the folder it works in now, before every tool call, and about the target
before every change of working directory. Where the sandbox runs commands, it also refuses any command that could write
in your home folder, in one that holds it, or in Fieldbook's own folders or one that holds them, however that folder is
reached.

The address never goes on a command line, where other users of this computer could read it. The browser is given a
page in Fieldbook's runtime folder, which only you can enter; the page sends it on, and is deleted once the browser
has read it. A browser confined as a snap may not be allowed to read that page: then use `fieldbook web --print`.

## License

MIT
