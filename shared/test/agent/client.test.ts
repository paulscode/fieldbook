import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentStatus, AgentError, findOrStartAgent, MAX_SUPERVISOR_STARTS, parseLauncherLine, stopAgent, supervisorAlive } from '../../src/agent/client.ts'
import { ControlRefusal, ControlServer } from '../../src/agent/control.ts'
import type { ControlHandler } from '../../src/agent/control.ts'
import { agentFiles } from '../../src/agent/files.ts'
import { identityOf } from '../../src/agent/processes.ts'
import { thisMachine, writeWhere } from '../../src/agent/where.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'

let root = ''
let paths: FieldbookPaths
const servers: ControlServer[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-client-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: root })
  await mkdir(paths.runDir, { recursive: true, mode: 0o700 })
})
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  await rm(root, { recursive: true, force: true })
})

/** A stand-in supervisor on this home's socket, whose status says it serves the home with data folder `dataDir`. */
async function supervisorOf(dataDir: string | undefined): Promise<{ stops: number }> {
  const seen = { stops: 0 }
  const status = { state: 'ready', supervisorPid: 4242, startedAt: '2026-12-02T14:00:00.000Z', ...(dataDir === undefined ? {} : { dataDir }) }
  const handlers: Record<string, ControlHandler> = {
    ping: () => ({ supervisorPid: 4242 }),
    status: () => status,
    signin: () => ({ launchUrl: 'http://127.0.0.1:9/?token=TESTTEST' }),
    stop: () => {
      seen.stops += 1
      return { stopping: true }
    },
  }
  const files = agentFiles(paths)
  const server = await ControlServer.listen(files.socket, files.socketLock, handlers)
  if (server === 'already-running') throw new Error('a supervisor already listens')
  servers.push(server)
  return seen
}

describe("a client and a supervisor of another Fieldbook home", () => {
  it('uses a supervisor of its own home', async () => {
    await supervisorOf(paths.dataDir)
    await expect(agentStatus(paths)).resolves.toMatchObject({ state: 'ready', dataDir: paths.dataDir })
  })

  it('refuses one whose data folder is another, or not said, with a plain message, and neither starts nor stops anything', async () => {
    const other = join(root, 'other', 'data')
    const seen = await supervisorOf(other)
    const message = `The agent that answers in ${paths.runDir} (supervisor 4242) serves another Fieldbook home, whose data folder is ${other}; this one's is ${paths.dataDir}. Fieldbook does not use another home's agent. Stop that agent with that home's fieldbook agent stop, then try again.`
    await expect(agentStatus(paths)).rejects.toThrow(new AgentError('other-home', message))
    await expect(stopAgent(paths, { force: true })).rejects.toMatchObject({ code: 'other-home' })
    expect(seen.stops).toBe(0)
    // A program that would fail the test if it ran: the client must not start a supervisor.
    const refused = findOrStartAgent(paths, { supervisor: { command: '/nonexistent/supervisor', args: [] }, client: 'cli', lease: 'none', timeoutMs: 5000 })
    await expect(refused).rejects.toMatchObject({ code: 'other-home', message })
  })

  it('refuses one that does not say which home it serves', async () => {
    await supervisorOf(undefined)
    await expect(agentStatus(paths)).rejects.toMatchObject({ code: 'other-home', message: expect.stringContaining('whose data folder is not said') })
  })
})

describe('a client that would start the supervisor', () => {
  const never = { supervisor: { command: '/nonexistent/supervisor', args: [] }, client: 'cli', lease: 'none', timeoutMs: 5000 } as const

  it('refuses a runtime folder that is a link, with a plain message, and makes nothing where it leads', async () => {
    const elsewhere = join(root, 'elsewhere')
    await mkdir(elsewhere, { mode: 0o700 })
    await rm(paths.runDir, { recursive: true })
    await symlink(elsewhere, paths.runDir)
    await expect(findOrStartAgent(paths, never)).rejects.toMatchObject({ code: 'start-failed', message: expect.stringContaining(`${paths.runDir} is a link (to ${elsewhere}), not a folder.`) })
    expect(await readdir(elsewhere)).toEqual([])
  })

  it('refuses a socket path that is too long up front, saying what to do', async () => {
    const long = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'x'.repeat(120)) })
    await expect(findOrStartAgent(long, never)).rejects.toMatchObject({
      code: 'start-failed',
      message: expect.stringMatching(/^The agent's control socket would be .*agent\.sock, a path of \d+ bytes, and this system allows at most 10[48] for a socket\. Give Fieldbook a shorter data folder/),
    })
  })
})

/**
 * A stand-in supervisor, run as `fieldbook agent serve` would be: each start is counted in `count`; the first
 * `exitTimes` starts end at once (as one that steps back, or fails), later ones answer as a ready agent of this home
 * until asked to stop (or for 30 s).
 */
async function standIn(exitTimes: number): Promise<{ command: string; args: string[]; count: string }> {
  const script = join(root, 'stand-in.mts')
  const count = join(root, 'starts')
  const control = new URL('../../src/agent/control.ts', import.meta.url).pathname
  await writeFile(
    script,
    `import { appendFileSync, readFileSync } from 'node:fs'
import { ControlServer } from ${JSON.stringify(control)}
const [count, socket, lock, dataDir, exitTimes] = process.argv.slice(2)
appendFileSync(count, 'x')
if (readFileSync(count, 'utf8').length <= Number(exitTimes)) process.exit(0)
const timer = setTimeout(() => process.exit(0), 30_000)
const server = await ControlServer.listen(socket, lock, {
  ping: () => ({ supervisorPid: process.pid }),
  status: () => ({ state: 'ready', supervisorPid: process.pid, startedAt: new Date().toISOString(), dataDir }),
  signin: () => ({ launchUrl: 'http://127.0.0.1:9/?token=TESTTEST' }),
  stop: () => {
    setImmediate(() => void server.close().then(() => { clearTimeout(timer) }))
    return { stopping: true }
  },
})
`,
  )
  const files = agentFiles(paths)
  return { command: process.execPath, args: [script, count, files.socket, files.socketLock, paths.dataDir, String(exitTimes)], count }
}

async function startsIn(count: string): Promise<number> {
  return (await readFile(count, 'utf8').catch(() => '')).length
}

describe('a client whose supervisor goes', () => {
  afterEach(async () => {
    await stopAgent(paths, { force: true }).catch(() => undefined)
  })

  it('starts one again when the one it started stepped back and nothing answers', async () => {
    const { count, ...supervisor } = await standIn(1)
    const agent = await findOrStartAgent(paths, { supervisor, client: 'cli', lease: 'none', timeoutMs: 20_000 })
    expect(agent.status.state).toBe('ready')
    expect(await startsIn(count)).toBe(2)
  })

  it('starts one when the agent it found ready stopped before it signed in', async () => {
    // A supervisor that answers "ready", then stops as the client asks to sign in.
    const files = agentFiles(paths)
    const held: { server?: ControlServer } = {}
    const going = await ControlServer.listen(files.socket, files.socketLock, {
      ping: () => ({ supervisorPid: 4242 }),
      status: () => ({ state: 'ready', supervisorPid: 4242, startedAt: new Date().toISOString(), dataDir: paths.dataDir }),
      signin: () => {
        setImmediate(() => void held.server?.close())
        throw new ControlRefusal('not-ready', 'The agent is not ready (stopping).')
      },
    })
    if (going === 'already-running') throw new Error('a supervisor already listens')
    held.server = going
    const { count, ...supervisor } = await standIn(0)
    const agent = await findOrStartAgent(paths, { supervisor, client: 'cli', lease: 'none', timeoutMs: 20_000 })
    expect(agent.status.supervisorPid).not.toBe(4242)
    expect(await startsIn(count)).toBe(1)
  })

  it(`starts at most ${MAX_SUPERVISOR_STARTS} supervisors, then says the agent stopped while starting`, async () => {
    const { count, ...supervisor } = await standIn(99)
    await expect(findOrStartAgent(paths, { supervisor, client: 'cli', lease: 'none', timeoutMs: 60_000 })).rejects.toMatchObject({
      code: 'start-failed',
      message: `The agent stopped while it was starting. Its log is ${paths.agentLog}.`,
    })
    expect(await startsIn(count)).toBe(MAX_SUPERVISOR_STARTS)
  })
})

/**
 * A launcher, run as `fieldbook agent launch` would be: launchSupervisor starts the stand-in, and the launcher says its
 * process ID and ends; or, with `fail`, ends without starting anything.
 */
async function launcherOf(supervisor: { command: string; args: string[] }, fail = false): Promise<{ command: string; args: string[]; launcher: true }> {
  const script = join(root, 'launcher.mts')
  const client = new URL('../../src/agent/client.ts', import.meta.url).pathname
  const pathsModule = new URL('../../src/paths.ts', import.meta.url).pathname
  await writeFile(
    script,
    `import { launchSupervisor } from ${JSON.stringify(client)}
import { fieldbookPaths } from ${JSON.stringify(pathsModule)}
if (${String(fail)}) {
  process.stderr.write('no koffi here\\n')
  process.exit(1)
}
const started = await launchSupervisor(fieldbookPaths(process.env), ${JSON.stringify(supervisor)})
process.stdout.write('supervisor ' + started.pid + (started.startTime === null ? '' : ' ' + started.startTime) + '\\n')
`,
  )
  return { command: process.execPath, args: [script], launcher: true }
}

/** A launcher that starts nothing, says `line`, and counts its runs in `launches`. */
async function sayingLauncher(line: string): Promise<{ command: string; args: string[]; launcher: true; env: NodeJS.ProcessEnv }> {
  const script = join(root, 'saying-launcher.mjs')
  await writeFile(script, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(join(root, 'launches'))}, 'x')\nprocess.stdout.write(${JSON.stringify(`${line}\n`)})\n`)
  return { command: process.execPath, args: [script], launcher: true, env: { ...process.env, FIELDBOOK_HOME: root } }
}

describe('whether a supervisor is alive (setup and update give no permission beside one)', () => {
  it('is none where nothing answers or is recorded, and one where agent.where names a live supervisor that does not answer, or one answers', async () => {
    expect(await supervisorAlive(paths)).toBe(false)
    // This test's own process stands for the supervisor: alive, recorded in agent.where, and not answering.
    await writeWhere(agentFiles(paths).where, { version: 1, runDir: paths.runDir, ...(await thisMachine()), supervisor: await identityOf(process.pid) })
    expect(await agentStatus(paths, { timeoutMs: 500 })).toBeUndefined()
    expect(await supervisorAlive(paths)).toBe(true)
    await rm(agentFiles(paths).where, { force: true })
    expect(await supervisorAlive(paths)).toBe(false)
    await supervisorOf(paths.dataDir)
    expect(await supervisorAlive(paths)).toBe(true)
  })
})

describe("a launcher's line", () => {
  it('names the supervisor by its ID, and its start time where the launcher read it', () => {
    expect(parseLauncherLine('supervisor 4242 123456\n')).toEqual({ pid: 4242, startTime: '123456' })
    expect(parseLauncherLine('supervisor 4242\r\n')).toEqual({ pid: 4242 })
    expect(parseLauncherLine('starting\nsupervisor 4242 133780000000000000\r\n')).toEqual({ pid: 4242, startTime: '133780000000000000' })
    for (const line of ['supervisor 0', 'supervisor -1', 'supervisor 4242 soon', 'supervisor  4242', 'the supervisor 4242', '']) expect(parseLauncherLine(line), line).toBeUndefined()
  })
})

describe('a client that starts the supervisor through its launcher (a VS Code window on Windows)', () => {
  afterEach(async () => {
    await stopAgent(paths, { force: true }).catch(() => undefined)
  })

  it('waits for the supervisor the launcher started, the launcher gone, and starts no other', async () => {
    const { count, ...supervisor } = await standIn(0)
    const launcher = await launcherOf(supervisor)
    const agent = await findOrStartAgent(paths, { supervisor: { ...launcher, env: { ...process.env, FIELDBOOK_HOME: root } }, client: 'vscode', lease: 'none', timeoutMs: 20_000 })
    expect(agent.status.state).toBe('ready')
    expect(await startsIn(count)).toBe(1)
    // The supervisor's output went to the agent's log, which the launcher opened.
    await expect(readFile(paths.agentLog, 'utf8')).resolves.toBe('')
  })

  // The process IDs a launcher names are this test's own: alive, and not a supervisor. The client waits for one it
  // takes as the supervisor (no second start, then its timeout), and starts again for one it does not.
  it.skipIf(process.platform !== 'linux')('takes an ID now used by a process that started at another time for a supervisor gone, and starts again', async () => {
    const supervisor = await sayingLauncher(`supervisor ${String(process.pid)} 1`)
    await expect(findOrStartAgent(paths, { supervisor, client: 'vscode', lease: 'none', timeoutMs: 30_000 })).rejects.toMatchObject({ code: 'start-failed' })
    expect(await startsIn(join(root, 'launches'))).toBe(MAX_SUPERVISOR_STARTS)
  })

  it.skipIf(process.platform !== 'linux')('waits for the supervisor a launcher named while its ID and start time are still that process', async () => {
    const { startTime } = await identityOf(process.pid)
    const supervisor = await sayingLauncher(`supervisor ${String(process.pid)} ${String(startTime)}`)
    await expect(findOrStartAgent(paths, { supervisor, client: 'vscode', lease: 'none', timeoutMs: 3000 })).rejects.toMatchObject({ code: 'timeout' })
    expect(await startsIn(join(root, 'launches'))).toBe(1)
  })

  it.skipIf(process.platform !== 'linux')('reads the line whole, not a part of it that came first', async () => {
    const { startTime } = await identityOf(process.pid)
    const line = `supervisor ${String(process.pid)} ${String(startTime)}`
    const script = join(root, 'halting-launcher.mjs')
    await writeFile(
      script,
      `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(join(root, 'launches'))}, 'x')\nprocess.stdout.write(${JSON.stringify(line.slice(0, -3))})\nsetTimeout(() => process.stdout.write(${JSON.stringify(`${line.slice(-3)}\n`)}), 500)\n`,
    )
    const supervisor = { command: process.execPath, args: [script], launcher: true as const, env: { ...process.env, FIELDBOOK_HOME: root } }
    await expect(findOrStartAgent(paths, { supervisor, client: 'vscode', lease: 'none', timeoutMs: 3000 })).rejects.toMatchObject({ code: 'timeout' })
    expect(await startsIn(join(root, 'launches'))).toBe(1)
  })

  it.skipIf(process.platform !== 'linux')('reads a supervisor line that comes after much other output', async () => {
    const { startTime } = await identityOf(process.pid)
    const supervisor = await sayingLauncher(`${'a word of warning\n'.repeat(200)}supervisor ${String(process.pid)} ${String(startTime)}`)
    await expect(findOrStartAgent(paths, { supervisor, client: 'vscode', lease: 'none', timeoutMs: 3000 })).rejects.toMatchObject({ code: 'timeout' })
    expect(await startsIn(join(root, 'launches'))).toBe(1)
  })

  it.skipIf(process.platform !== 'linux')('waits for the supervisor an older launcher named by its ID alone, without its start time', async () => {
    const supervisor = await sayingLauncher(`supervisor ${String(process.pid)}`)
    await expect(findOrStartAgent(paths, { supervisor, client: 'vscode', lease: 'none', timeoutMs: 3000 })).rejects.toMatchObject({ code: 'timeout' })
    expect(await startsIn(join(root, 'launches'))).toBe(1)
  })

  it('counts a launcher that ended without naming a supervisor as one gone, and says what it said in the end', async () => {
    const { count, ...supervisor } = await standIn(0)
    const launcher = await launcherOf(supervisor, true)
    await expect(findOrStartAgent(paths, { supervisor: { ...launcher, env: { ...process.env, FIELDBOOK_HOME: root } }, client: 'vscode', lease: 'none', timeoutMs: 60_000 })).rejects.toMatchObject({
      code: 'start-failed',
      message: expect.stringContaining('Its launcher said: no koffi here'),
    })
    expect(await startsIn(count)).toBe(0)
  })
})

describe.skipIf(process.platform !== 'linux')('a client whose supervisor is alive but does not answer', () => {
  it('starts no second one while agent.where names a live supervisor, and says so when its wait is over', async () => {
    // This test's own process stands for the supervisor: alive, recorded in agent.where, and not answering.
    await writeWhere(agentFiles(paths).where, { version: 1, runDir: paths.runDir, ...(await thisMachine()), supervisor: await identityOf(process.pid) })
    const { count, ...supervisor } = await standIn(0)
    await expect(findOrStartAgent(paths, { supervisor, client: 'cli', lease: 'none', timeoutMs: 2000 })).rejects.toMatchObject({
      code: 'timeout',
      message: `The agent is running (supervisor ${process.pid}) but did not answer within 2 s: it is busy, or stopped by a signal. Fieldbook does not start a second one meanwhile. Try again; if it keeps not answering, stop it (fieldbook agent stop --force, or end process ${process.pid}). Its log is ${paths.agentLog}.`,
    })
    expect(await startsIn(count)).toBe(0)
  })
})
