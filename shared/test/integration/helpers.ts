// What the integration tests share: a throwaway Fieldbook home set up for the test server, and a supervisor to start.
//
// They need three variables, and are skipped with a message without them:
//   FIELDBOOK_DSH_ROOT         the folder the pinned dsh is installed in (npm ci from pin/)
//   FIELDBOOK_TEST_SERVER      an Outcrop server to talk to, for example Outcrop's dev stack: http://127.0.0.1:18188
//   FIELDBOOK_TEST_TOKEN_FILE  a file holding a token for it (read here, never printed)
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stopAgent } from '../../src/agent/client.ts'
import type { SupervisorCommand } from '../../src/agent/client.ts'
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

/** The settings, or `undefined` (with the reason printed once) when they are not all there. */
export function integrationSettings(): IntegrationSettings | undefined {
  const dshRoot = process.env['FIELDBOOK_DSH_ROOT']
  const server = process.env['FIELDBOOK_TEST_SERVER']
  const tokenFile = process.env['FIELDBOOK_TEST_TOKEN_FILE']
  if (dshRoot && server && tokenFile) return { dshRoot, server, tokenFile }
  if (!warned) {
    warned = true
    process.stderr.write(
      'Skipping the integration tests: set FIELDBOOK_DSH_ROOT (the pinned dsh), FIELDBOOK_TEST_SERVER (an Outcrop test server) and FIELDBOOK_TEST_TOKEN_FILE (a file with its token).\n',
    )
  }
  return undefined
}

let warned = false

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

export async function makeHome(settings: IntegrationSettings, extraEnv: NodeJS.ProcessEnv = {}): Promise<TestHome> {
  const root = mkdtempSync(join(tmpdir(), 'fieldbook-it-'))
  const paths = fieldbookPaths({ FIELDBOOK_HOME: root })
  const config = defaultConfig(settings.server)
  await saveConfig(paths.configJson, config)
  // No sandbox script: the tests must not depend on bwrap being usable here.
  writeFileSync(paths.patchFile, generatePatch(config, { appVersion: '0.1.0' }), { mode: 0o600 })
  await writeToken(paths.credentialsFile, readFileSync(settings.tokenFile, 'utf8').trim())
  const project = join(root, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'math.js'), 'export function add(a, b) {\n  return a + b\n}\n')
  return {
    root,
    paths,
    project,
    settings,
    env: { ...process.env, ...extraEnv, FIELDBOOK_HOME: root, FIELDBOOK_DSH_ROOT: settings.dshRoot },
    remove: async () => {
      await stopAgent(paths, { force: true }).catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Options for the test supervisor (serve.ts), passed as JSON on its command line. */
export interface TestSupervisorOptions {
  readonly idleMs?: number
  /** Make the dump check fail with this finding. */
  readonly failDumpCheck?: boolean
  readonly restartPolicy?: { firstDelayMs: number; maxDelayMs: number; maxFailures: number; windowMs: number }
}

const SERVE = fileURLToPath(new URL('./serve.ts', import.meta.url))

/** The command that starts a test supervisor for a home. */
export function supervisorFor(home: TestHome, options: TestSupervisorOptions = {}): SupervisorCommand {
  return {
    command: process.execPath,
    args: [SERVE, JSON.stringify({ home: home.root, dshRoot: home.settings.dshRoot, ...options })],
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
