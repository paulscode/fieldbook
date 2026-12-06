// Builds the fieldbook command into one file, dist/fieldbook.js, that the pinned Node runs as it is, with Fieldbook's
// guard plugin built into it (shared/src/guard-digest.ts): the core installs the guard from there, at
// <core>/dsh-plugins/fieldbook-guard.mjs, and gives dsh a copy of it for each start (shared/src/guard.ts).
//
//   node setup/cli/build.mjs
import { chmodSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'
import { writeGuardDigest } from '../../scripts/guard-digest.mjs'
import { writePinDigest } from '../../scripts/pin-digest.mjs'
import { writeWindowsRunnerDigest } from '../../scripts/windows-runner-digest.mjs'
import { writeWindowsSetupDigest } from '../../scripts/windows-setup-digest.mjs'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))

// The digest of the pin this build is made from, built into it: the installed pin/ is checked against it.
await writePinDigest()
// The guard plugin this build ships, and its digest, built into it: the installed module is checked against it.
await writeGuardDigest()
// The Windows sandbox runner this build ships, and its digest, built into it, likewise.
writeWindowsRunnerDigest()
// Setup's PowerShell scripts for Windows (the elevated step and the person's), and their digests, likewise.
writeWindowsSetupDigest()

await build({
  // From the repository's root whatever folder the build is run from: the comments esbuild writes name files relative
  // to it, so the release bundle's fieldbook.js and the extension's copy of it are the same bytes.
  absWorkingDir: here('../..'),
  entryPoints: [here('./src/index.ts')],
  outfile: here('./dist/fieldbook.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // ws asks for these native helpers when it is loaded, and Node would look for them in every node_modules folder
  // above this file and in ~/.node_modules: code from outside Fieldbook. ws is told not to ask (the two conditions
  // become constants), and the names are left unresolved.
  // __FIELDBOOK_BUILT__ switches off FIELDBOOK_DSH_ROOT and FIELDBOOK_NODE (context.ts): the command a person runs
  // takes dsh and Node from install.json alone.
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"', __FIELDBOOK_BUILT__: 'true' },
  external: ['bufferutil', 'utf-8-validate'],
  // The bundled CommonJS code (ws) calls require(); an ES module has none of its own.
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __fieldbookRequire } from 'node:module';\nconst require = __fieldbookRequire(import.meta.url);" },
  legalComments: 'inline',
  logLevel: 'warning',
}).catch(() => process.exit(1))

chmodSync(here('./dist/fieldbook.js'), 0o755)
