# The pin

Fieldbook runs one exact version of DeepSeek Harness (`dsh`), on one exact version of Node, with every dependency
frozen. This folder is that pin.

| File | What it is |
| --- | --- |
| `pin.json` | The dsh version, and the Node version with the SHA-256 of its official archive for each platform |
| `package.json`, `package-lock.json` | What `npm ci` installs: `@deepseek-ai/dsh` at the pinned version and every dependency at the version and integrity hash recorded when the pin was made |
| `rows-web.json` | The configuration rows the pinned dsh ships in its `web` profile. Setup refuses to start dsh if it finds a row that is neither in this list nor Fieldbook's own. Written by `scripts/pin-rows.mjs`, never by hand |

Setup installs with `npm ci --ignore-scripts`: no package's install script runs. On Linux dsh needs none.

Moving the pin is a deliberate task with its own checklist, not a version bump: a new dsh can change its
configuration rows, its gateway and what it connects to.
