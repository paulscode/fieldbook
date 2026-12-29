# The pin

Fieldbook runs one exact version of DeepSeek Harness (`dsh`), on one exact version of Node, with every dependency
frozen. This folder is that pin.

| File | What it is |
| --- | --- |
| `pin.json` | The dsh version; the Node version with the SHA-256 of its official archive for each platform, and for Linux and macOS the SHA-256 of the list of the files it unpacks into (`filesSha256`, written by `scripts/pin-node-files.mjs` from the archives, each on its own system; CI's macos job checks macOS's: setup.sh and the core check an installed Node by it); and `lockfile`, the SHA-256 of every package `package-lock.json` installs (path, name, version, address and hash), written by `scripts/pin-lockfile.mjs`. A test fails while it does not match the lockfile |
| `package.json`, `package-lock.json` | What `npm ci` installs: `@deepseek-ai/dsh` at the pinned version and every dependency at the version and integrity hash recorded when the pin was made |
| `dump-default-web.yml` | The pinned dsh's own default composition of its `web` profile, exactly as `dsh web --dump-default-config` prints it. Fieldbook refuses to start dsh if any row its patch does not state differs from this, but for the subagent limits it changes while dsh runs. Written by `scripts/pin-rows.mjs`, never by hand |
| `rows-web.json` | The rows of that composition, as id and name. Setup refuses to start dsh if it finds a row that is neither in this list nor Fieldbook's own. Written by `scripts/pin-rows.mjs` with the file above, never by hand |
| `optional-modules.json` | The modules some package of the install asks for as optional and the install leaves out, so that Node would look for them in `node_modules` folders above it, in `~/.node_modules`, `~/.node_libraries` and Node's `lib/node`. Fieldbook refuses to start dsh while one of them is in such a folder. Written by `scripts/pin-rows.mjs` from the installed pin, never by hand; a test checks that it is current |

Setup installs the lockfile with Fieldbook's own installer (`setup/cli/src/tarball-install.ts`): each package's
tarball from its `resolved` address on registry.npmjs.org, checked against its `integrity` (sha512) before any of it
is used, and unpacked into the tree `npm ci --ignore-scripts` would make, with npm's own tree, settings and bin links
from the npm beside the pinned Node. Where it cannot (npm settings it does not follow, a proxy it cannot use, the
download failing), and before it has written a package's file, setup runs `npm ci --ignore-scripts` instead and says
why. No package's install script runs either way. On Linux dsh needs none.

The installer refuses a lockfile entry that is not a registry tarball with a sha512: a link, a bundled package, a git
or file dependency, an entry without `integrity`. A pin must have none.

`package.json` and the lockfile are also what the pin gate proves the installer against. The pin gate (ci.yml, Run
workflow with `dsh_pin_gate`) runs the contract tests and the privacy test, and `dsh-install-compare`: the pin
installed by `npm ci` and by Fieldbook's installer, each from nothing, on Ubuntu and on Windows, and the two trees
compared, every path, every file's SHA-256, every link and, on Linux, every mode
(`setup/cli/test/integration/tarball-install.test.ts`). So a pin move shows that the installer still makes npm's tree
for the new pin. Where it does not (a kind of tar entry it refuses, a package npm lays out another way), fix the
installer before the pin moves.

`package.json` has one `overrides` entry, `"zod": "4.6.6"`. 68 of dsh's packages ask for zod at exactly 4.6.6, while
the MCP SDK asks for `^4.2.0`. Left alone, npm puts zod 4.6.7 at the top and gives each of the 68 its own copy of
4.6.6, 840 files each: 57,000 of the install's 95,000 files. With the override they all share one copy of 4.6.6,
and the install is some 39,000 files.

npm applies an override even where it falls outside a package's declared range, and says nothing. So at each pin move
check every range on zod in the new lockfile, and set the override to a version all of them accept, or remove it.
Today's consumers: the 68 dsh packages at exactly `4.6.6`; `@modelcontextprotocol/client` and
`@modelcontextprotocol/core` at `^4.2.0`; and the peer ranges of `openai` (`^3.25 || ^4.0`), `@anthropic-ai/sdk` and
`@agentclientprotocol/sdk` (`^3.25.0 || ^4.0.0`).

Moving the pin is a deliberate task with its own checklist, not a version bump: a new dsh can change its
configuration rows, its gateway and what it connects to.
