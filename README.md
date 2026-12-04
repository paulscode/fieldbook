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

## DeepSeek Harness's own web UI

`fieldbook web` opens DeepSeek Harness's own web UI, served by the shared agent, in your browser, signed in as you.
Your browser keeps two things from it: the sign-in address, in its history, and a sign-in cookie, for one day. While
the agent runs, either lets whoever uses that browser use the agent as you. The cookie is for the agent's address,
whose port is a new one each time the agent starts, and it signs in only until DeepSeek Harness starts again: Fieldbook
has it sign its cookies with a new secret at each start.
`fieldbook web --print` prints the address instead, for a browser of your choosing.

The address never goes on a command line, where other users of this computer could read it. The browser is given a
page in Fieldbook's runtime folder, which only you can enter; the page sends it on, and is deleted once the browser
has read it. A browser confined as a snap may not be allowed to read that page: then use `fieldbook web --print`.

## License

MIT
