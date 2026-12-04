// Runs the extension's tests in VS Code itself: npm run test:vscode, under xvfb-run on a computer with a display, so
// that no window opens on it:
//
//   xvfb-run -a npm run test:vscode --workspace extension
//
// It builds the extension and the tests, downloads the oldest VS Code the extension supports into .vscode-test/ (or
// FIELDBOOK_VSCODE_VERSION), and starts it with a profile, an extensions folder and a workspace of its own, all
// thrown away afterwards: never the person's own profile or extensions. The profile turns off telemetry, updates,
// experiments and the extension gallery's checks.
//
// Three suites:
// - suite.ts, with stand-ins for the agent and the server. Where the system allows it (unshare), it runs in a network
//   namespace of its own, with only a loopback: VS Code contacts nothing, whatever it would try.
// - roots-suite.ts, the same, in a workspace of two folders (a .code-workspace of its own).
// - gateway-suite.ts, with the real gateway adapter, the pinned dsh and Outcrop's dev stack, as the integration tests
//   use them, when FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE are set. It needs the dev
//   stack, so it runs outside that namespace.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron'
import { build } from 'esbuild'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const extension = here('../..')
const repository = here('../../..')
const inside = process.env['FIELDBOOK_VSCODE_NETNS'] === '1'

/** What the test profile's settings turn off: everything VS Code would reach the network for by itself. */
const QUIET = {
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'update.showReleaseNotes': false,
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'extensions.ignoreRecommendations': true,
  'workbench.enableExperiments': false,
  'workbench.settings.enableNaturalLanguageSearch': false,
  'workbench.startupEditor': 'none',
  'chat.disableAIFeatures': true,
  'chat.mcp.gallery.enabled': false,
  'npm.fetchOnlinePackageInfo': false,
  'git.autofetch': false,
  'git.enabled': false,
}

async function buildSuites() {
  await import('../../build.mjs')
  const common = {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['vscode'],
    logLevel: 'warning',
  }
  for (const [entry, out] of [['./suite.ts', 'vscode-suite.js'], ['./roots-suite.ts', 'vscode-roots-suite.js']]) {
    await build({
      ...common,
      entryPoints: [here(entry)],
      outfile: join(extension, 'out', out),
      define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
    })
  }
  // The integration helpers find their test supervisor beside them (import.meta.url), which a CommonJS bundle has not.
  await build({
    ...common,
    entryPoints: [here('./gateway-suite.ts')],
    outfile: join(extension, 'out', 'vscode-gateway-suite.js'),
    define: {
      'process.env.WS_NO_BUFFER_UTIL': '"1"',
      'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
      'import.meta.url': JSON.stringify(pathToFileURL(join(repository, 'shared', 'test', 'integration', 'helpers.ts')).href),
    },
  })
}

/** One VS Code, with a profile, extensions and a workspace of its own, thrown away afterwards. */
async function runSuite(vscodeExecutablePath, suite, extraEnv = {}, options = {}) {
  const root = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'fieldbook-vscode-'))
  let workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'math.js'), 'export function add(a, b) {\n  return a + b\n}\n')
  if (options.severalFolders === true) {
    // A workspace of two folders: the project, and a second one beside it.
    const docs = join(root, 'docs')
    mkdirSync(docs)
    writeFileSync(join(docs, 'notes.md'), '# Notes\n')
    writeFileSync(join(workspace, 'main.js'), 'export const app = 1\n')
    const file = join(root, 'two.code-workspace')
    writeFileSync(file, `${JSON.stringify({ folders: [{ path: 'project' }, { path: 'docs' }] }, null, 2)}\n`)
    workspace = file
  }
  mkdirSync(join(root, 'user-data', 'User'), { recursive: true })
  writeFileSync(join(root, 'user-data', 'User', 'settings.json'), `${JSON.stringify(QUIET, null, 2)}\n`)
  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: extension,
      extensionTestsPath: join(extension, 'out', suite),
      // The suites with stand-ins get a Fieldbook home of their own: what the host reads of Fieldbook's files (whether
      // it is set up, the privacy panel's configuration) is never the tester's.
      extensionTestsEnv: { FIELDBOOK_TEST_NODE: process.execPath, FIELDBOOK_TEST_SCRATCH: root, ...(options.homeOfItsOwn === true ? { FIELDBOOK_HOME: join(root, 'fieldbook-home') } : {}), ...extraEnv },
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
    return true
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return false
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** Whether this system lets an unprivileged user make a network namespace with a loopback. */
function canIsolate() {
  return spawnSync('unshare', ['-rn', 'sh', '-c', 'ip link set lo up'], { stdio: 'ignore' }).status === 0
}

if (inside) {
  // In the network namespace: VS Code is already there, and the suites are built.
  const path = process.env['FIELDBOOK_VSCODE_PATH'] ?? ''
  const first = await runSuite(path, 'vscode-suite.js', {}, { homeOfItsOwn: true })
  const second = await runSuite(path, 'vscode-roots-suite.js', {}, { severalFolders: true, homeOfItsOwn: true })
  process.exitCode = first && second ? 0 : 1
} else {
  await buildSuites()
  // The only time this reaches the network: VS Code itself, once, into .vscode-test/ (a copy already there is used
  // as it is, without asking which versions there are).
  const version = process.env['FIELDBOOK_VSCODE_VERSION'] ?? '1.106.3'
  const cached = join(extension, '.vscode-test', `vscode-linux-x64-${version}`, 'code')
  const vscodeExecutablePath = process.platform === 'linux' && process.arch === 'x64' && existsSync(cached) ? cached : await downloadAndUnzipVSCode({ version, cachePath: join(extension, '.vscode-test') })
  let ok
  if (canIsolate()) {
    process.stdout.write('The suite runs in a network namespace of its own: VS Code can reach nothing but itself.\n')
    const result = spawnSync('unshare', ['-rn', 'sh', '-c', 'ip link set lo up && exec "$0" "$1"', process.execPath, fileURLToPath(import.meta.url)], {
      env: { ...process.env, FIELDBOOK_VSCODE_NETNS: '1', FIELDBOOK_VSCODE_PATH: vscodeExecutablePath },
      stdio: 'inherit',
    })
    ok = result.status === 0
  } else {
    process.stdout.write('No network namespace here (unshare): the suites run with the quiet profile alone.\n')
    ok = await runSuite(vscodeExecutablePath, 'vscode-suite.js', {}, { homeOfItsOwn: true })
    ok = (await runSuite(vscodeExecutablePath, 'vscode-roots-suite.js', {}, { severalFolders: true, homeOfItsOwn: true })) && ok
  }
  const integration = ['FIELDBOOK_DSH_ROOT', 'FIELDBOOK_TEST_SERVER', 'FIELDBOOK_TEST_TOKEN_FILE'].every((name) => (process.env[name] ?? '') !== '')
  if (integration) {
    process.stdout.write('The gateway suite: the real adapter, the pinned dsh and the dev stack.\n')
    ok = (await runSuite(vscodeExecutablePath, 'vscode-gateway-suite.js', { FIELDBOOK_REPOSITORY: repository }, { homeOfItsOwn: true })) && ok
  } else {
    process.stdout.write('Skipping the gateway suite: set FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE.\n')
  }
  process.exitCode = ok ? 0 : 1
}
