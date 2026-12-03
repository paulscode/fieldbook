// Builds the fieldbook command into one file, dist/fieldbook.js, that the pinned Node runs as it is.
//
//   node setup/cli/build.mjs
import { chmodSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'
import { writePinDigest } from '../../scripts/pin-digest.mjs'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))

// The digest of the pin this build is made from, built into it: the installed pin/ is checked against it.
await writePinDigest()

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
