# Fieldbook setup for Linux, macOS and Windows

Fieldbook runs the open-source coding agent DeepSeek Harness on your computer against your own Outcrop server, for
VS Code and the `fieldbook` command. This folder installs it.

You need: Linux on x86-64 or arm64 with glibc 2.28 or newer (Ubuntu 20.04, Debian 10, Fedora 29 or later), 1.5 GB
free, `curl` or `wget`, `tar`, `xz`, `sha256sum`, and a token for your Outcrop server (made in its console, under
Tokens). `git` is used for undo, and `bwrap` (the package `bubblewrap`) for the sandbox.

Or macOS 13.5 or newer, on Apple silicon or Intel: a Mac has the tools it needs, and the sandbox is macOS's own. The
`git` undo uses comes with Apple's command line tools (`xcode-select --install`) or Homebrew. macOS does not put
`~/.local/bin` on your PATH: setup says how to add it in `~/.zprofile`.

    ./setup.sh --server YOUR-SERVER.local

It asks for the token (or give it with `--token-file FILE`), installs Node and DeepSeek Harness in
`~/.local/share/fieldbook`, connects to the server, checks the configuration, asks the server one question, and
puts the `fieldbook` command in `~/.local/bin`. Run it again at any time: it changes only what is not as it should be.
`./setup.sh --help` lists the options.

Then:

    fieldbook doctor       # checks everything, and says what to do about what is not right
    fieldbook uninstall    # removes Fieldbook; your sessions are kept unless --purge

On Ubuntu 24.04 and later, AppArmor stops the sandbox from starting until a profile allows it. Setup says so, shows
the profile, and still completes; `./setup.sh --fix-sandbox` applies it with `sudo`, after saying what it costs.

The `.sha256` file beside this bundle's archive tells a damaged download from a whole one, not a changed one: to know
the bundle is the one built, compare its SHA-256 with one you have by another way you trust.

`LICENSE` is Fieldbook's licence; `THIRD_PARTY_NOTICES.md` holds those of the code it includes.

## Windows

Windows 11 on x86-64 (arm64, and Windows 10 version 1809 or later, are expected to work). In PowerShell or a command
prompt, in this folder:

    setup.cmd --server YOUR-SERVER.local

`setup.cmd` runs `setup.ps1` with Windows PowerShell, the execution policy set aside for that one run. Everything goes
in `%LOCALAPPDATA%\Fieldbook`, and `fieldbook.cmd` on your own PATH (open a new terminal for it). The sandbox for the
agent's commands needs an administrator's permission once: Windows asks during setup, and again when you uninstall.
Sign in to Windows itself (not over SSH with a key alone) for the sandbox to be set up. Undo uses Git for Windows.
