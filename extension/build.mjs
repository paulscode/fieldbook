// Builds the extension into dist/: the extension host's code (one CommonJS file VS Code loads) and the panel's (one
// script and one style sheet the webview loads from the extension's own folder, never from anywhere else); and
// dist/setup/, Fieldbook's setup for Linux as the release bundle has it (scripts/setup-folder.mjs), which the panel's
// first run runs.
//
//   node build.mjs                 a development build, with source maps
//   node build.mjs --production    what the .vsix carries: minified, no source maps
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'
import { makeSetupFolder } from '../scripts/setup-folder.mjs'
import { noticesText } from './scripts/notices.mjs'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const production = process.argv.includes('--production')

rmSync(here('./dist'), { recursive: true, force: true })
mkdirSync(here('./dist'), { recursive: true })

const common = {
  bundle: true,
  minify: production,
  sourcemap: production ? false : 'linked',
  // The bundled packages' licences go whole into dist/THIRD_PARTY_LICENSES.txt (below), not as comments.
  legalComments: 'none',
  // What went into each bundle, for that file.
  metafile: true,
  logLevel: 'warning',
}

const results = await Promise.all([
  build({
    ...common,
    entryPoints: [here('./src/host/extension.ts')],
    outfile: here('./dist/extension.js'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['vscode', 'bufferutil', 'utf-8-validate'],
    // ws asks for these native helpers when it is loaded, and Node would look for them in every node_modules folder
    // above this file: code from outside Fieldbook. ws is told not to ask, as in the fieldbook command's build.
    define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
  }),
  build({
    ...common,
    entryPoints: [here('./src/webview/index.tsx')],
    outfile: here('./dist/webview.js'),
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
  }),
]).catch(() => process.exit(1))

// Every package the bundles carry, with its licence text, from what esbuild says went into them. The .vsix carries it.
writeFileSync(
  here('./dist/THIRD_PARTY_LICENSES.txt'),
  noticesText(
    results.map((result) => result.metafile),
    process.cwd(),
  ),
)
// The notice for text Fieldbook copies from DeepSeek Harness (shared/src/presets.ts), which the host bundle may carry.
copyFileSync(here('../THIRD_PARTY_NOTICES.md'), here('./dist/THIRD_PARTY_NOTICES.md'))
// The changelog, one for the setup bundle and the extension, which the .vsix carries for the Marketplace's Changelog
// tab (npm run package names it).
copyFileSync(here('../CHANGELOG.md'), here('./dist/CHANGELOG.md'))
// Setup, which the first run in the panel runs (setup.sh, then the core it hands over to).
try {
  makeSetupFolder(here('./dist/setup'))
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
// Every file 644, or 755 where it runs, whatever the umask and the modes of the files copied: the .vsix keeps the
// modes, and two builds on two computers must give the same bytes (scripts/release-artifacts.mjs).
for (const entry of readdirSync(here('./dist'), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue
  const file = join(entry.parentPath, entry.name)
  chmodSync(file, statSync(file).mode & 0o100 ? 0o755 : 0o644)
}
