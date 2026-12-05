import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentStatus, findAgent, findOrStartAgent, GatewayClient, listSessions, readStoppedOnPurpose, resolveDshLauncher, stopAgent, turnCheckpoints, undoPlan, undoTurn, writeInstall } from '@fieldbook/shared'
import type { TurnCheckpoint } from '@fieldbook/shared'
import { eventually, integrationSettings, linkedDsh, makeHome, scripted, supervisorFor, testInstall } from '../../../../shared/test/integration/helpers.ts'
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

  it("is built with Fieldbook's guard plugin in it, as the repository has it, and that module's digest", () => {
    const plugin = readFileSync(fileURLToPath(new URL('../../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url)), 'utf8')
    const built = readFileSync(CLI, 'utf8')
    expect(built).toContain(JSON.stringify(plugin))
    expect(built).toContain(`"${createHash('sha256').update(plugin).digest('hex')}"`)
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

  it("gets snapshots of its turns, as every turn does: the supervisor takes them, and undo puts the files back", async () => {
    const write = scripted('write', { file_path: 'from-run.txt', content: 'written by fieldbook run\n' })
    const result = await fieldbook(['run', `Write it. ${write}`])
    expect(result.code).toBe(0)
    const agent = await findAgent(home.paths, { client: 'cli', lease: 'none' })
    if (agent === undefined) throw new Error('the agent is not running')
    const gw = await GatewayClient.signIn(agent.launchUrl)
    try {
      const session = (await listSessions(gw)).filter((listed) => listed.cwd === realpathSync(home.project)).sort((one, other) => (other.updatedAt ?? 0) - (one.updatedAt ?? 0))[0]
      if (session === undefined) throw new Error('no session of the run')
      let record: TurnCheckpoint | undefined
      await eventually(async () => {
        record = (await turnCheckpoints(home.paths, home.project, session.sessionId)).turns.find((turn) => turn.state === 'done')
        return record !== undefined
      }, 30_000, "the run's checkpoint")
      expect(record?.files.map((file) => [file.path, file.status])).toEqual([['from-run.txt', 'added']])
      const plan = await undoPlan(home.paths, home.project, session.sessionId, record?.turn ?? 0)
      expect((await undoTurn(home.paths, home.project, session.sessionId, plan.turn, plan.token, [])).deleted).toEqual(['from-run.txt'])
      expect(existsSync(join(home.project, 'from-run.txt'))).toBe(false)
    } finally {
      gw.close()
    }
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

  it('shows the control characters of tool calls and of the answer, rather than pass them to the terminal', async () => {
    // A raw escape in the call's arguments (JSON's \u001b), and a command whose output, which the fake engine's
    // answer repeats, holds an escape sequence and a right-to-left override.
    const call = scripted('bash', { description: 'Print', command: "echo \u001b[2J; printf 'a\\033[31mred\\342\\200\\256b\\n'" })
    const result = await fieldbook(['run', `Print it. ${call}`])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("→ bash: echo \\x1b[2J; printf 'a\\033[31mred\\342\\200\\256b\\n'\n")
    expect(result.stdout).toContain('a\\x1b[31mred\\u202eb')
    for (const unshown of ['\u001b', '\u009b', '\u202e']) expect(`${result.stdout}${result.stderr}`).not.toContain(unshown)
  })

  it('follows the session while a background command runs, and the turn it starts when it finishes, whose approval is handled too', async () => {
    // The command prints a scripted call, so the turn its notice starts asks for an approval. The command is written
    // so that its own text, which dsh shows in the notice too, holds no call.
    const later = JSON.stringify({ description: 'Later', command: 'echo later-turn', sandbox_permissions: 'danger-full-access', justification: 'A later turn.' })
    const call = scripted('bash', { description: 'Build', command: `sleep 3; printf '[[%s bash %s%s\\n' call '${later}' ']]'`, run_in_background: true })
    const result = await fieldbook(['run', `Start it. ${call}`])
    expect(result.code).toBe(0)
    const lines = result.stderr.split('\n')
    expect(lines[0]).toMatch(/^→ bash: sleep 3; printf/)
    expect(lines.slice(1)).toEqual([
      'A background command the agent started has finished.',
      '→ bash: echo later-turn',
      'Denied: bash asked to run outside the sandbox (the agent says: A later turn.). There is no terminal to ask on; run fieldbook run in a terminal to answer such requests.',
      '',
    ])
    // Two answers: the first turn's, about the command started, and the later turn's, about the refusal.
    expect(result.stdout).toMatch(/^Answer from the tools \[1\]\. saw: .*started.*\n(.*\n)*Answer from the tools \[1\]\. saw: .*\n$/)
    expect(result.stdout).not.toContain('later-turn\n')
    await eventually(async () => (await agentStatus(home.paths))?.sessionsRunning === 0, 30_000, 'the session to be idle')
  })

  it.each(['SIGTERM', 'SIGHUP'] as const)('stops the turn on %s, as on Ctrl-C, and exits 130', async (signal) => {
    let sent = false
    const result = await fieldbook(['run', 'Wait. [[call bash {"description":"Wait","command":"sleep 60"}]]'], (stderr, child) => {
      if (!sent && stderr.includes('→ bash: sleep 60')) {
        sent = true
        child.kill(signal)
      }
    })
    expect(result.code).toBe(130)
    // After SIGHUP the terminal is gone, and nothing more is written to it.
    expect(result.stderr).toBe(signal === 'SIGHUP' ? '→ bash: sleep 60\n' : '→ bash: sleep 60\nStopping the turn (SIGTERM)…\n')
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

  it('opens the web UI through a page in the runtime folder, which xdg-open is given and which is gone afterwards', async () => {
    // A stand-in for xdg-open and the browser it starts: it reads the page, follows it to the one-time address and on
    // to dsh, and reports what it saw; never the sign-in address itself.
    const bin = join(home.root, 'fake-bin')
    const report = join(home.root, 'browser.json')
    mkdirSync(bin, { recursive: true })
    const browser = join(home.root, 'fake-browser.mjs')
    writeFileSync(
      browser,
      [
        "import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'",
        'const [report, page, ...rest] = process.argv.slice(2)',
        "const text = readFileSync(page, 'utf8')",
        'const pageMode = statSync(page).mode & 0o777',
        'const address = /location\\.replace\\("([^"]+)"\\)/.exec(text)?.[1]',
        "const first = await fetch(address, { redirect: 'manual' })",
        "const location = first.headers.get('location') ?? ''",
        "const signin = await fetch(location, { redirect: 'manual' })",
        "const cookie = signin.headers.getSetCookie().find((header) => header.startsWith('dsh-auth-')) ?? ''",
        'for (let i = 0; i < 100 && existsSync(page); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))',
        'writeFileSync(report, JSON.stringify({',
        '  args: [page, ...rest], pageMode, holdsToken: text.includes("token="),',
        '  first: first.status, toSignIn: /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/\\?token=[A-Za-z0-9_-]+$/.test(location),',
        "  signin: signin.status, maxAge: /Max-Age=(\\d+)/.exec(cookie)?.[1] ?? null, pageGone: !existsSync(page),",
        '}))',
        '',
      ].join('\n'),
    )
    writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(browser)} ${JSON.stringify(report)} "$@"\n`, { mode: 0o755 })
    const result = await runIn(home, { ...home.env, PATH: `${bin}:${home.env['PATH'] ?? ''}` }, ['web'])
    expect(result).toMatchObject({ code: 0, stdout: "DeepSeek Harness's own web UI is open in your browser. The agent keeps running for it for up to eight hours, or until fieldbook agent stop.\n" })
    // Whole, not only there: the stand-in writes it in one call, which another process can see half done.
    const parsed = (): Record<string, unknown> | undefined => {
      try {
        return JSON.parse(readFileSync(report, 'utf8')) as Record<string, unknown>
      } catch {
        return undefined
      }
    }
    await eventually(() => parsed() !== undefined, 10_000, 'the stand-in browser to report')
    const facts = parsed() as Record<string, unknown>
    expect(facts['args']).toEqual([expect.stringMatching(new RegExp(`^${home.paths.runDir}/web-[A-Za-z0-9_-]+\\.html$`))])
    // The page could be read only by the person; it led to the one-time address only, which led to dsh's sign-in.
    expect(facts).toMatchObject({ pageMode: 0o600, holdsToken: false, first: 303, toSignIn: true, signin: 303, pageGone: true })
    // dsh's cookie lasts one day (the patch's connection row), as fieldbook --help and the README say.
    expect(facts['maxAge']).toBe(String(24 * 60 * 60))
    expect((await fieldbook(['--help'])).stdout).toContain('a sign-in cookie for one day')
    expect(readdirSync(home.paths.runDir).filter((name) => name.endsWith('.html'))).toEqual([])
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
  /** dsh's install linked into a folder of the home's own, with a node_modules folder above it that holds nothing dsh asks for. */
  let dsh: { readonly root: string; readonly version: string }
  let above: string

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    dsh = await linkedDsh(home)
    above = join(dirname(dsh.root), 'node_modules')
    mkdirSync(above)
  })

  afterAll(async () => {
    await home?.remove()
  })

  it('takes dsh and Node from install.json alone, whatever FIELDBOOK_DSH_ROOT and FIELDBOOK_NODE say', async () => {
    if (settings === undefined) throw new Error('unreachable: the suite is skipped without settings')
    // Had the built command taken them, the agent would run that dsh, and warn of the folder above it; or not start.
    const env = { ...home.env, FIELDBOOK_DSH_ROOT: dsh.root, FIELDBOOK_NODE: join(home.root, 'no-such-node') }
    expect((await runIn(home, env, ['agent', 'start'])).code).toBe(0)
    const status = JSON.parse((await runIn(home, env, ['agent', 'status', '--json'])).stdout) as { state: string; dshPid: number; warnings: unknown[] }
    expect(status).toMatchObject({ state: 'ready', warnings: [] })
    const argv = readFileSync(`/proc/${status.dshPid}/cmdline`, 'utf8').split('\0')
    expect(argv.slice(0, 2)).toEqual([process.execPath, (await resolveDshLauncher(settings.dshRoot)).launcher])
    expect((await runIn(home, env, ['agent', 'stop', '--force'])).code).toBe(0)
  })

  it('shows what the check found, and the agent runs', async () => {
    if (settings === undefined) throw new Error('unreachable: the suite is skipped without settings')
    // As setup would write it: install.json names that dsh. A warning, not a refusal.
    await writeInstall(home.paths.installJson, { ...(await testInstall(settings)), dsh: { root: dsh.root, version: dsh.version } })
    expect((await runIn(home, home.env, ['agent', 'start'])).code).toBe(0)
    const status = await runIn(home, home.env, ['status'])
    expect(status.code).toBe(0)
    const agentLines = status.stdout.slice(status.stdout.indexOf('Agent: running since'))
    expect(agentLines).toContain(`\n  Warning: ${above} is a node_modules folder above dsh's install`)
    expect(JSON.parse((await runIn(home, home.env, ['agent', 'status', '--json'])).stdout)).toMatchObject({ state: 'ready', warnings: [{ code: 'ancestor-node-modules', warning: true }] })
    expect((await runIn(home, home.env, ['agent', 'stop', '--force'])).code).toBe(0)
  })
})

// fieldbook run, asked on a terminal (a pseudo-terminal of util-linux's script) whether a command may reach a site
// through Fieldbook's proxy, under the real bwrap. The agent is started first by the test's supervisor (the shared
// test's serve.ts), whose stand-in DNS gives the test's server, on 127.0.0.2, an address on the internet; the built
// command then finds that agent, as it would find one a VS Code window started.
const SCRIPT = ['/usr/bin/script', '/bin/script'].find((path) => existsSync(path))
const CURL = ['/usr/bin/curl', '/bin/curl'].find((path) => existsSync(path))
const BWRAP = ['/usr/bin/bwrap', '/bin/bwrap'].find((path) => existsSync(path) && spawnSync(path, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--unshare-net', '--', 'true']).status === 0)

describe.skipIf(settings === undefined || SCRIPT === undefined || CURL === undefined || BWRAP === undefined)('fieldbook run, asking on the terminal for a site through the proxy', () => {
  let home: TestHome
  let site: Server
  let port = 0

  beforeAll(async () => {
    if (settings === undefined || BWRAP === undefined) return
    site = createServer((req, res) => res.end(`the site answers ${req.url ?? ''}\n`))
    await new Promise<void>((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.2', resolve))
    port = (site.address() as AddressInfo).port
    home = await makeHome(settings)
    await writeInstall(home.paths.installJson, await testInstall(settings, BWRAP))
    const dnsFile = join(home.root, 'dns.json')
    writeFileSync(dnsFile, JSON.stringify({ 'site.test': ['93.184.216.34'], 'other.test': ['93.184.216.35'] }))
    const agent = await findOrStartAgent(home.paths, { supervisor: supervisorFor(home, { network: { dnsFile, connectTo: { '93.184.216.34': '127.0.0.2', '93.184.216.35': '127.0.0.2' } } }), client: 'cli' })
    await agent.dispose()
  })

  afterAll(async () => {
    await home?.remove()
    await new Promise((resolve) => site?.close(resolve))
  })

  /** Run the built command on a pseudo-terminal, answering `answer` once it asks about a site. */
  function onTerminal(task: string, answer: string): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve) => {
      const command = [process.execPath, CLI, 'run', task].map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(' ')
      const child = spawn(SCRIPT ?? 'script', ['-q', '-f', '-e', '-c', command, '/dev/null'], { cwd: home.project, env: { ...home.env, TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
      let output = ''
      let answered = false
      const read = (chunk: Buffer): void => {
        output += chunk.toString()
        if (!answered && output.includes('for this session? [y/N]')) {
          answered = true
          child.stdin.write(`${answer}\r`)
        }
      }
      child.stdout.on('data', read)
      child.stderr.on('data', read)
      child.on('exit', (code) => resolve({ code, output }))
    })
  }

  it('asks y/N for the site, and an answer of yes lets the command reach it', async () => {
    const result = await onTerminal(`Fetch it. [[call bash {"description":"Fetch","command":"${CURL} -sS http://site.test:${port}/yes"}]]`, 'y')
    expect(result.output).toContain("A command wants to reach site.test:" + String(port) + " through Fieldbook's proxy.")
    expect(result.output).toContain(`Allow site.test:${port} for this session? [y/N]`)
    expect(result.output).toContain('the site answers /yes')
    expect(result.code).toBe(0)
  })

  it('and an answer of no keeps the command from it, which hears why', async () => {
    const result = await onTerminal(`Fetch it. [[call bash {"description":"Fetch","command":"${CURL} -sS http://other.test:${port}/no"}]]`, 'n')
    expect(result.output).toContain(`Allow other.test:${port} for this session? [y/N]`)
    expect(result.output).not.toContain('the site answers /no')
    expect(result.output).toContain('The person did not allow other.test')
    expect(result.code).toBe(0)
  })
})
