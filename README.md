# Fieldbook

A coding agent in VS Code, answered by your own server.

Fieldbook connects [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`, an open-source coding
agent) on your computer to [Outcrop](https://github.com/paulscode/outcrop) on a StartOS server on your local
network, so the model runs on your own hardware. It has two parts:

- **Setup** (`setup/`): one script that installs DeepSeek Harness, finds the Outcrop server, gets a token for this
  computer and configures the harness to use it. Linux first; macOS and Windows later.
- **The VS Code extension** (`extension/`): a chat panel in VS Code's secondary side bar, beside Chat and Claude Code.
  It works on the folder you have open, and keeps a history of sessions you can reopen and continue.

**Status:** early. Nothing here is ready to use yet.

## License

MIT
