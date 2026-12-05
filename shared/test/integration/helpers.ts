// What the integration tests share: a throwaway Fieldbook home set up for the test server, and a supervisor to start.
//
// They need three variables, and a temporary folder outside /tmp, and are skipped with a message without them
// (test/README.md lists every variable the integration tests read):
//   FIELDBOOK_DSH_ROOT         the folder the pinned dsh is installed in (npm ci from pin/)
//   FIELDBOOK_TEST_SERVER      an Outcrop server to talk to, for example Outcrop's dev stack: http://127.0.0.1:18188
//   FIELDBOOK_TEST_TOKEN_FILE  a file holding a token for it (read here, never printed)
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stopAgent } from '../../src/agent/client.ts'
import type { SupervisorCommand } from '../../src/agent/client.ts'
import { resolveDshLauncher, writeInstall } from '../../src/agent/install.ts'
import type { InstallRecord } from '../../src/agent/install.ts'
import { defaultConfig, saveConfig } from '../../src/config.ts'
import { writeToken } from '../../src/credentials.ts'
import { generatePatch } from '../../src/patch.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'

export interface IntegrationSettings {
  readonly dshRoot: string
  readonly server: string
  readonly tokenFile: string
}

/**
 * The settings, or `undefined` (with the reason printed once) when they are not all there, or when the temporary
 * folder, where the test homes and their projects go, is in /tmp: Fieldbook opens no session there, and dsh's sandbox
 * shows commands an empty /tmp.
 */
export function integrationSettings(): IntegrationSettings | undefined {
  const dshRoot = process.env['FIELDBOOK_DSH_ROOT']
  const server = process.env['FIELDBOOK_TEST_SERVER']
  const tokenFile = process.env['FIELDBOOK_TEST_TOKEN_FILE']
  const temporary = realpathSync(tmpdir())
  const why =
    !dshRoot || !server || !tokenFile
      ? 'set FIELDBOOK_DSH_ROOT (the pinned dsh), FIELDBOOK_TEST_SERVER (an Outcrop test server) and FIELDBOOK_TEST_TOKEN_FILE (a file with its token)'
      : temporary === '/tmp' || temporary.startsWith('/tmp/')
        ? "set TMPDIR to a folder outside /tmp: the test projects go there, and Fieldbook opens no session in /tmp, where dsh's sandbox shows commands an empty folder"
        : undefined
  if (why === undefined && dshRoot && server && tokenFile) return { dshRoot, server, tokenFile }
  if (!warned) {
    warned = true
    process.stderr.write(`Skipping the integration tests: ${why ?? ''}.\n`)
  }
  return undefined
}

let warned = false

/** The repository's pin/ folder: the rows and default composition of the pinned dsh, as setup installs them. */
export const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))

/** The repository's own guard plugin, which testInstall names as the one installed with the core. */
export const REPO_GUARD = fileURLToPath(new URL('../../dsh-plugins/fieldbook-guard.mjs', import.meta.url))

/** A Fieldbook home in the temporary folder, set up for the test server as setup would set it up. */
export interface TestHome {
  readonly root: string
  readonly paths: FieldbookPaths
  /** A project folder with one file in it. */
  readonly project: string
  readonly settings: IntegrationSettings
  /** The environment a supervisor for this home runs with. */
  readonly env: NodeJS.ProcessEnv
  /** Stop the agent (if any) and remove the home. */
  remove(): Promise<void>
}

export interface HomeOptions {
  /**
   * `fieldbook-home` (the default): everything under one folder, FIELDBOOK_HOME. `xdg`: as on a person's computer,
   * with a home folder of its own (HOME, and no FIELDBOOK_HOME or XDG_*_HOME) and a runtime folder of its own
   * (XDG_RUNTIME_DIR, mode 0700), which decides where the agent's files go.
   */
  readonly layout?: 'fieldbook-home' | 'xdg'
  /**
   * With `xdg`: this XDG_RUNTIME_DIR instead of a new one, and data, configuration and state folders of this home's
   * own (XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_STATE_HOME in it): another Fieldbook home of the same person, in the same
   * session.
   */
  readonly runtimeDir?: string
}

/** The variables that move Fieldbook's folders, which an `xdg` home sets itself. */
const FOLDER_VARIABLES = ['FIELDBOOK_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']

export async function makeHome(settings: IntegrationSettings, extraEnv: NodeJS.ProcessEnv = {}, options: HomeOptions = {}): Promise<TestHome> {
  const root = mkdtempSync(join(tmpdir(), 'fieldbook-it-'))
  let env: NodeJS.ProcessEnv
  if (options.layout === 'xdg') {
    let runtime = options.runtimeDir
    if (runtime === undefined) {
      runtime = join(root, 'runtime')
      mkdirSync(runtime, { mode: 0o700 })
      chmodSync(runtime, 0o700)
    }
    env = { ...process.env, ...extraEnv, HOME: join(root, 'home'), XDG_RUNTIME_DIR: runtime, FIELDBOOK_DSH_ROOT: settings.dshRoot }
    for (const name of FOLDER_VARIABLES.filter((variable) => variable !== 'XDG_RUNTIME_DIR')) delete env[name]
    if (options.runtimeDir !== undefined) {
      env['XDG_DATA_HOME'] = join(root, 'data')
      env['XDG_CONFIG_HOME'] = join(root, 'config')
      env['XDG_STATE_HOME'] = join(root, 'state')
    }
  } else {
    env = { ...process.env, ...extraEnv, FIELDBOOK_HOME: root, FIELDBOOK_DSH_ROOT: settings.dshRoot }
  }
  const paths = fieldbookPaths(env)
  const config = defaultConfig(settings.server)
  await saveConfig(paths.configJson, config)
  // No sandbox script: the tests must not depend on bwrap being usable here.
  await writeInstall(paths.installJson, await testInstall(settings))
  writeFileSync(paths.patchFile, generatePatch(config, { appVersion: '0.1.0', guardPlugin: REPO_GUARD }), { mode: 0o600 })
  await writeToken(paths.credentialsFile, readFileSync(settings.tokenFile, 'utf8').trim())
  const project = join(root, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'math.js'), 'export function add(a, b) {\n  return a + b\n}\n')
  return {
    root,
    paths,
    project,
    settings,
    env,
    remove: async () => {
      await stopAgent(paths, { force: true }).catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * install.json as setup writes it, for the pinned dsh in FIELDBOOK_DSH_ROOT, the Node running the tests and the
 * repository's pin files and guard plugin; with the sandbox script when `bwrap` is given, otherwise without.
 */
export async function testInstall(settings: IntegrationSettings, bwrap?: string): Promise<InstallRecord> {
  const { version } = await resolveDshLauncher(settings.dshRoot)
  return {
    version: 1,
    node: { path: process.execPath, version: process.versions.node },
    dsh: { root: settings.dshRoot, version },
    core: { pin: REPO_PIN, guard: REPO_GUARD },
    sandbox: bwrap === undefined ? null : { bwrap, extraSockets: [] },
  }
}

/**
 * The pinned dsh, linked (not copied) into a folder of the home's own, `<root>/dsh/<version>`, for a test that needs
 * dsh's install somewhere it may change what is around it. The same file system as FIELDBOOK_DSH_ROOT.
 */
export async function linkedDsh(home: TestHome): Promise<{ readonly root: string; readonly version: string }> {
  const { version } = await resolveDshLauncher(home.settings.dshRoot)
  const root = join(home.root, 'dsh', version)
  mkdirSync(dirname(root), { recursive: true })
  const linked = spawnSync('cp', ['-al', home.settings.dshRoot, root], { encoding: 'utf8' })
  if (linked.status !== 0) throw new Error(`could not link dsh's install into ${root}: ${linked.stderr}`)
  return { root, version }
}

/** Options for the test supervisor (serve.ts), passed as JSON on its command line. */
export interface TestSupervisorOptions {
  readonly idleMs?: number
  /** How soon after a change dsh's home is checked again while dsh runs. */
  readonly homeCheckDelayMs?: number
  readonly restartPolicy?: { firstDelayMs: number; maxDelayMs: number; maxFailures: number; windowMs: number }
  /** Have the supervisor take the data folder to be on this network file system (`NFS`, say). */
  readonly networkFileSystem?: string
  /** The network proxy's stand-in DNS and where its addresses really connect (serve.ts). */
  readonly network?: { readonly dnsFile: string; readonly connectTo: Readonly<Record<string, string>>; readonly noClientMs?: number }
  /** The watch for a planted `.git`: off, a shorter grace period, fewer folders (nested-git-guard.ts). */
  readonly nestedGit?: { readonly off?: boolean; readonly graceMs?: number; readonly maxFolders?: number }
}

const SERVE = fileURLToPath(new URL('./serve.ts', import.meta.url))

/** The command that starts a test supervisor for a home. */
export function supervisorFor(home: TestHome, options: TestSupervisorOptions = {}): SupervisorCommand {
  return {
    command: process.execPath,
    args: [SERVE, JSON.stringify(options)],
    env: home.env,
  }
}

/** A scripted tool call for the test server's fake engine: the model calls this tool with these arguments. */
export function scripted(tool: string, args: Readonly<Record<string, unknown>>): string {
  return `[[call ${tool} ${JSON.stringify(args)}]]`
}

export async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 60_000, what = 'a condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
