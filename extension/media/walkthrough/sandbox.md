# What the agent's commands can do

The agent runs commands (tests, builds, `git status`) in a sandbox. Unlike Claude Code, it does not ask before each
one: the sandbox is what keeps them in bounds.

| In the sandbox, a command… | |
| --- | --- |
| reads any file you can read, but Fieldbook's own | yes |
| changes files in this folder | yes |
| changes files outside this folder | no: the agent asks you first |
| changes the folder's `.git` and editor settings | no: they are read-only |
| sees Fieldbook's own files, its token among them | no |
| reaches your desktop session | no, except with "Allowed" (next step) |
| reaches the network | as "Commands and the network" says (next step) |

**When the agent asks to run a command outside the sandbox,** the card in the panel shows exactly what will run, and
VS Code's own dialog confirms it. Such a command runs with full access: the network, and every file you can change.

**What stays true in every mode:** the sandbox does not hide your files from reading (Fieldbook's own files, its
token among them, are hidden from commands), and what the agent writes in the
project can be run later by other programs (Fieldbook flags the known places: `.git`, `.vscode`, `.envrc` and the
like). Use Fieldbook for your own projects, and for code you would run yourself.

All this holds where the sandbox works. On a system that will not let it start, commands can use the network,
reach your desktop session and read Fieldbook's token: "Privacy", in the panel's menu, says whether the sandbox works
here, and what this computer is configured to do now.

**On Windows,** commands are PowerShell, and each runs as an account of its own (`fieldbook-sandbox`), at Low
integrity: it cannot read your profile's files at all, Fieldbook's token among them, and Windows' filters keep it off
the network but for Fieldbook's proxy. Tools installed in your profile rather than in Program Files do not run there
unless setup lets that folder in. Setting this up needs an administrator once (Windows asks during setup); without it,
commands get DeepSeek Harness's own, weaker sandbox, and "Privacy" says so. Each folder a session runs in is opened to
that account while Fieldbook is installed: "Forget this folder", in "Privacy", takes that back.
