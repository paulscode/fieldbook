import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentStatus, readStoppedOnPurpose, stopAgent } from '@fieldbook/shared'
import { eventually, integrationSettings, linkedDsh, makeHome } from '../../../../shared/test/integration/helpers.ts'
import type { TestHome } from '../../../../shared/test/integration/helpers.ts'

// Each test starts or drives dsh, which takes seconds; on a busy machine, more.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()
const CLI = fileURLToPath(new URL('../../dist/fieldbook.js', import.meta.url))
const BUILD = fileURLToPath(new URL('../../build.mjs', import.meta.url))

interface Outcome {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

beforeAll(() => {
  if (settings === undefined) return
  const built = spawnSync(process.execPath, [BUILD], { encoding: 'utf8' })
  if (built.status !== 0) throw new Error(`the build failed: ${built.stderr}`)
})

/** Run the command without a terminal, as a script would, in a home's project with this environment. */
function runIn(home: TestHome, env: NodeJS.ProcessEnv, args: readonly string[], onStderr?: (text: string, child: ReturnType<typeof spawn>) => void): Promise<Outcome> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: home.project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      onStderr?.(stderr, child)
    })
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

describe.skipIf(settings === undefined)('the fieldbook command, built, with the pinned dsh', () => {
  let home: TestHome

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
  })

  afterAll(async () => {
    await home?.remove()
  })

  function fieldbook(args: readonly string[], onStderr?: (text: string, child: ReturnType<typeof spawn>) => void): Promise<Outcome> {
    return runIn(home, home.env, args, onStderr)
  }

  it("is built with ws's native helpers left out: nothing in it asks for them", () => {
    const bundle = readFileSync(CLI, 'utf8')
    expect(bundle).not.toMatch(/bufferutil|utf-8-validate|process\.env\.WS_NO_/)
  })

  it("prints the fake engine's answer, a line for each tool call, and exits 0", async () => {
    const result = await fieldbook(['run', 'Check the folder. [[call bash {"description":"Echo","command":"echo fieldbook-run-ok"}]]'])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^Answer from the tools \[1\]\. saw: fieldbook-run-ok\n/)
    expect(result.stderr).toBe('→ bash: echo fieldbook-run-ok\n')
    // The run's lease went with it; the agent it started is still there for the next one.
    const status = await agentStatus(home.paths)
    expect(status).toMatchObject({ state: 'ready', startedBy: 'cli', leases: 0 })
  })

  it('answers a plain question with text', async () => {
    const result = await fieldbook(['run', '--chat', 'Say hello.'])
    expect(result.code).toBe(0)
    expect(result.stdout.trim().length).toBeGreaterThan(0)
  })

  it('refuses an approval when there is no terminal to ask on, and says so', async () => {
    const call = '[[call bash {"description":"Echo","command":"echo should-not-run","sandbox_permissions":"danger-full-access","justification":"A test."}]]'
    const result = await fieldbook(['run', `Run it. ${call}`])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('Denied: bash asked to run outside the sandbox')
    expect(result.stdout).not.toContain('should-not-run\n')
  })

  it('stops the turn on Ctrl-C and exits 130', async () => {
    let sent = false
    const result = await fieldbook(['run', 'Wait. [[call bash {"description":"Wait","command":"sleep 60"}]]'], (stderr, child) => {
      if (!sent && stderr.includes('→ bash: sleep 60')) {
        sent = true
        child.kill('SIGINT')
      }
    })
    expect(result.code).toBe(130)
    expect(result.stderr).toContain('Stopping the turn')
    await eventually(async () => (await agentStatus(home.paths))?.sessionsRunning === 0, 30_000, 'the session to stop running')
  })

  it('reports the agent and the server in plain words, and as JSON', async () => {
    const plain = await fieldbook(['status'])
    expect(plain.code).toBe(0)
    expect(plain.stdout).toContain(`Server: ${settings?.server ?? ''} is answering`)
    expect(plain.stdout).toContain('Agent: running since')
    const json = await fieldbook(['agent', 'status', '--json'])
    expect(JSON.parse(json.stdout)).toMatchObject({ state: 'ready', startedBy: 'cli' })
    expect(json.stdout).not.toContain('token')
  })

  it('stops the agent, and leaves word that VS Code windows are not to start it again by themselves', async () => {
    const result = await fieldbook(['agent', 'stop', '--force'])
    expect(result).toMatchObject({ code: 0, stdout: 'The agent has stopped. VS Code windows will not start it again until you start it.\n' })
    expect(await stopAgent(home.paths)).toBe('not-running')
    expect(await readStoppedOnPurpose(home.paths)).toMatchObject({ by: 'fieldbook agent stop' })
  })

  it('does not start the agent when a check fails, and says why in plain words', async () => {
    mkdirSync(home.paths.dshHome, { recursive: true })
    const envFile = join(home.paths.dshHome, '.env')
    writeFileSync(envFile, 'DSH_PERMISSION_MODE=danger-full-access\n')
    try {
      const run = await fieldbook(['run', 'Say hello.'])
      expect(run.code).toBe(4)
      expect(run.stderr).toContain("Fieldbook won't start the agent: a privacy check failed.\n  - Fieldbook found")
      expect(run.stderr).toContain(envFile)
      const status = await fieldbook(['agent', 'status'])
      expect(status.code).toBe(1)
      expect(status.stdout).toContain(`Agent: not running. Fieldbook won't start the agent: a privacy check failed.\n  - Fieldbook found ${envFile}.`)
    } finally {
      rmSync(envFile, { force: true })
      await stopAgent(home.paths, { force: true })
    }
  })
})

describe.skipIf(settings === undefined)('the fieldbook command, from two sessions whose XDG_RUNTIME_DIR differs', () => {
  let home: TestHome

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings, {}, { layout: 'xdg' })
  })

  afterAll(async () => {
    await home?.remove()
  })

  it('finds the agent the other session started, and a supervisor started here steps back, saying where the agent is', async () => {
    const start = await runIn(home, home.env, ['agent', 'start'])
    expect(start.code).toBe(0)
    // As from an SSH session: no runtime folder, so the agent's files would be in the data folder.
    const ssh = { ...home.env }
    delete ssh['XDG_RUNTIME_DIR']
    const status = await runIn(home, ssh, ['agent', 'status', '--json'])
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'ready', startedBy: 'cli' })
    const serve = await runIn(home, ssh, ['agent', 'serve'])
    expect(serve.code).toBe(5)
    expect(serve.stderr).toBe(
      `The agent is already running for this Fieldbook home, with its files in ${home.paths.runDir}; this command's environment leads to ${join(home.paths.dataDir, 'run')} instead (its XDG_RUNTIME_DIR is not the same). Fieldbook's commands and VS Code find the running agent there. To run it from here instead, stop it first: fieldbook agent stop.\n`,
    )
    const stop = await runIn(home, ssh, ['agent', 'stop', '--force'])
    expect(stop).toMatchObject({ code: 0, stdout: 'The agent has stopped. VS Code windows will not start it again until you start it.\n' })
    expect(await agentStatus(home.paths)).toBeUndefined()
  })
})

describe.skipIf(settings === undefined)('fieldbook status, when a check warns', () => {
  let home: TestHome

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
  })

  afterAll(async () => {
    await home?.remove()
  })

  it('shows what the check found, and the agent runs', async () => {
    // dsh's install with a node_modules folder above it that holds nothing dsh asks for: a warning, not a refusal.
    const dsh = await linkedDsh(home)
    const above = join(dirname(dsh.root), 'node_modules')
    mkdirSync(above)
    const env = { ...home.env, FIELDBOOK_DSH_ROOT: dsh.root }
    expect((await runIn(home, env, ['agent', 'start'])).code).toBe(0)
    const status = await runIn(home, env, ['status'])
    expect(status.code).toBe(0)
    const agentLines = status.stdout.slice(status.stdout.indexOf('Agent: running since'))
    expect(agentLines).toContain(`\n  Warning: ${above} is a node_modules folder above dsh's install`)
    expect(JSON.parse((await runIn(home, env, ['agent', 'status', '--json'])).stdout)).toMatchObject({ state: 'ready', warnings: [{ code: 'ancestor-node-modules', warning: true }] })
    expect((await runIn(home, env, ['agent', 'stop', '--force'])).code).toBe(0)
  })
})
