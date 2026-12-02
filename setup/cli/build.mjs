// Builds the fieldbook command into one file, dist/fieldbook.js, that the pinned Node runs as it is.
//
//   node setup/cli/build.mjs
import { chmodSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))

await build({
  entryPoints: [here('./src/index.ts')],
  outfile: here('./dist/fieldbook.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // ws loads these native helpers when they are installed, and works without them.
  external: ['bufferutil', 'utf-8-validate'],
  // The bundled CommonJS code (ws) calls require(); an ES module has none of its own.
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __fieldbookRequire } from 'node:module';\nconst require = __fieldbookRequire(import.meta.url);" },
  legalComments: 'inline',
  logLevel: 'warning',
}).catch(() => process.exit(1))

chmodSync(here('./dist/fieldbook.js'), 0o755)
