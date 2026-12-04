// Builds the fieldbook command into one file, dist/fieldbook.js, that the pinned Node runs as it is, with Fieldbook's
// guard plugin beside it, in dist/dsh-plugins/fieldbook-guard.mjs: the core's folder is dist/, and the guard is
// installed with the core at <core>/dsh-plugins/fieldbook-guard.mjs (shared/src/guard.ts).
//
//   node setup/cli/build.mjs
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'
import { writeGuardDigest } from '../../scripts/guard-digest.mjs'
import { writePinDigest } from '../../scripts/pin-digest.mjs'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))

// The digest of the pin this build is made from, built into it: the installed pin/ is checked against it.
await writePinDigest()
// The digest of the guard plugin this build ships, built into it: the installed module is checked against it.
await writeGuardDigest()

await build({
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
// The guard plugin, exactly as its digest was taken: dsh loads it by path from the installed core.
mkdirSync(here('./dist/dsh-plugins'), { recursive: true })
copyFileSync(here('../../shared/dsh-plugins/fieldbook-guard.mjs'), here('./dist/dsh-plugins/fieldbook-guard.mjs'))
