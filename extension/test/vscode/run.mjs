// Runs the extension's tests in VS Code itself: npm run test:vscode, under xvfb-run on a computer with a display, so
// that no window opens on it:
//
//   xvfb-run -a npm run test:vscode --workspace extension
//
// It builds the extension and the tests, downloads the oldest VS Code the extension supports into .vscode-test/ (or
// FIELDBOOK_VSCODE_VERSION), and starts it with a profile, an extensions folder and a workspace of its own, all
// thrown away afterwards: never the person's own profile or extensions. No agent and no server are used.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { runTests } from '@vscode/test-electron'
import { build } from 'esbuild'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const extension = here('../..')

await import('../../build.mjs')
await build({
  entryPoints: [here('./suite.ts')],
  outfile: join(extension, 'out', 'vscode-suite.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['vscode'],
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
  logLevel: 'warning',
})

const root = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'fieldbook-vscode-'))
const workspace = join(root, 'project')
mkdirSync(workspace)
writeFileSync(join(workspace, 'math.js'), 'export function add(a, b) {\n  return a + b\n}\n')
try {
  await runTests({
    version: process.env['FIELDBOOK_VSCODE_VERSION'] ?? '1.106.3',
    cachePath: join(extension, '.vscode-test'),
    extensionDevelopmentPath: extension,
    extensionTestsPath: join(extension, 'out', 'vscode-suite.js'),
    launchArgs: [
      workspace,
      `--user-data-dir=${join(root, 'user-data')}`,
      `--extensions-dir=${join(root, 'extensions')}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-telemetry',
      '--disable-updates',
      '--disable-gpu',
    ],
  })
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true })
}
