# Commands and the network

How the agent's commands may use the network is one choice for this computer, made when Fieldbook is set up.

| Setting | What happens |
| --- | --- |
| **Ask per site** (the usual) | The first time a session's command reaches a site, a card asks: "Allow registry.npmjs.org for this session?" Allow goes through VS Code's own dialog. Nothing goes through until you answer. |
| **Every site** | Commands reach every site on the internet without asking. A host on your local network is still asked about. |
| **Off** | Commands have no network. One that needs it asks to run outside the sandbox, one approval each time. |
| **Allowed** | Only where this system will not let the sandbox take the network away: commands use it without asking. `fieldbook doctor` says how to change that. |

**Once a site is allowed,** that session's commands can send it anything they can read, your files included, until
the session ends. "Sites this session", above the status line, lists what was allowed and denied; **Forget** takes an
answer back.

To change the setting, run `fieldbook setup --network per-site`, `every-site` or `off` in a terminal.
