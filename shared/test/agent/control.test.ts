import { spawn } from 'node:child_process'
import { linkSync } from 'node:fs'
import { lstat, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentUnreachableError, askControl, ControlRefusal, ControlServer, MAX_LINE_BYTES, probeSocket } from '../../src/agent/control.ts'
import type { ControlHandler } from '../../src/agent/control.ts'
import { providerBaseUrl, runningProviderFindings, verifyRunningDsh } from '../../src/agent/dsh.ts'
import { deletePending, LockTimeoutError, withLock } from '../../src/agent/lock.ts'
import { bootId, commandLineOf, identityOf, isAlive, isOurDshCommandLine, isSameProcess, processStartTime } from '../../src/agent/processes.ts'
import type { CallOptions, GatewayRpc } from '../../src/gateway/client.ts'
import { checkRunning } from '../../src/lockdown.ts'
import { defaultConfig } from '../../src/config.ts'
import { ALL_PRESET_IDS } from '../../src/presets.ts'

let folder = ''
let socket = ''
let lock = ''
const servers: ControlServer[] = []
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'fieldbook-control-'))
  socket = join(folder, 'agent.sock')
  lock = join(folder, 'agent.sock.lock')
})
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  await rm(folder, { recursive: true, force: true })
})

function handlers(name: string): Record<string, ControlHandler> {
  return {
    ping: () => ({ name }),
    status: async () => ({ name, state: 'ready' }),
    refuse: () => {
      throw new ControlRefusal('busy', 'Two sessions are still running.', { sessionsRunning: 2 })
    },
    explode: () => {
      throw new Error('a bug')
    },
  }
}

async function listen(name: string): Promise<ControlServer | 'already-running'> {
  const outcome = await ControlServer.listen(socket, lock, handlers(name))
  if (outcome !== 'already-running') servers.push(outcome)
  return outcome
}

describe('the control socket', () => {
  it('answers requests by type, with ok and the request id, and is readable by the person alone', async () => {
    expect(await listen('a')).toBeInstanceOf(ControlServer)
    expect((await stat(socket)).mode & 0o777).toBe(0o600)
    await expect(askControl(socket, { type: 'status' })).resolves.toEqual({ id: 1, ok: true, name: 'a', state: 'ready' })
    await expect(askControl(socket, { type: 'refuse' })).resolves.toEqual({
      id: 1,
      ok: false,
      sessionsRunning: 2,
      error: { code: 'busy', message: 'Two sessions are still running.' },
    })
    await expect(askControl(socket, { type: 'explode' })).resolves.toMatchObject({ ok: false, error: { code: 'failed', message: 'a bug' } })
    await expect(askControl(socket, { type: 'constructor' })).resolves.toMatchObject({ ok: false, error: { code: 'unknown-request' } })
  })

  it('answers several requests on one connection, and refuses a line that is not a request', async () => {
    await listen('a')
    const replies = await new Promise<string[]>((resolve) => {
      const connection = createConnection(socket)
      let text = ''
      connection.on('data', (chunk) => {
        text += chunk.toString()
        if (text.split('\n').length > 3) {
          connection.end()
          resolve(text.trim().split('\n').sort())
        }
      })
      connection.write('{"id": 7, "type": "ping"}\nnot json\n{"id": "x", "type": "status"}\n')
    })
    expect(replies.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual(
      expect.arrayContaining([
        { id: 7, ok: true, name: 'a' },
        { ok: false, error: { code: 'bad-request', message: 'A request is one JSON object on one line.' } },
        { id: 'x', ok: true, name: 'a', state: 'ready' },
      ]),
    )
  })

  it('lets only one of two servers starting at the same moment listen', async () => {
    const outcomes = await Promise.all([listen('a'), listen('b'), listen('c')])
    expect(outcomes.filter((outcome) => outcome === 'already-running')).toHaveLength(2)
    const answer = await askControl(socket, { type: 'ping' })
    expect(['a', 'b', 'c']).toContain(answer['name'])
  })

  it.skipIf(process.platform === 'win32')('leaves the socket to a server that is paused: it does not answer, but it is alive', async () => {
    // A server in a process of its own, then stopped with SIGSTOP, as a stall of its event loop would leave it.
    const child = spawn(process.execPath, ['-e', `require('node:net').createServer(() => {}).listen(${JSON.stringify(socket)}, () => process.stdout.write('up\\n'))`], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    try {
      await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
      process.kill(child.pid ?? 0, 'SIGSTOP')
      const started = Date.now()
      expect(await probeSocket(socket, 300)).toBe('silent')
      expect(Date.now() - started).toBeLessThan(2000)
      expect(await ControlServer.listen(socket, lock, handlers('newcomer'))).toBe('already-running')
      expect((await lstat(socket)).isSocket()).toBe(true)
    } finally {
      process.kill(child.pid ?? 0, 'SIGCONT')
      child.kill('SIGKILL')
      await new Promise((resolve) => child.once('exit', resolve))
    }
    // Its process gone, the file is stale: nothing accepts on it.
    expect(await probeSocket(socket)).toBe('none')
    expect(await probeSocket(join(folder, 'nothing.sock'))).toBe('none')
    expect(await listen('new')).toBeInstanceOf(ControlServer)
    expect(await probeSocket(socket)).toBe('answers')
  })

  it('replaces a socket file nobody listens on any more', async () => {
    // A socket file with no listener, as a supervisor that was killed leaves one: a hard link to a socket outlives
    // the server that made it.
    const first = await listen('old')
    if (first === 'already-running') throw new Error('unexpected')
    linkSync(socket, `${socket}.kept`)
    await first.close()
    servers.splice(0)
    await rm(socket, { force: true })
    linkSync(`${socket}.kept`, socket)
    await expect(askControl(socket, { type: 'ping' })).rejects.toThrow(AgentUnreachableError)

    expect(await listen('new')).toBeInstanceOf(ControlServer)
    await expect(askControl(socket, { type: 'ping' })).resolves.toMatchObject({ name: 'new' })
    await expect(stat(lock)).rejects.toThrow()
  })

  it('leaves alone something at the path that is not a socket', async () => {
    await writeFile(socket, 'precious')
    await expect(ControlServer.listen(socket, lock, handlers('a'))).rejects.toThrow(/is not a socket/)
    await expect(readFile(socket, 'utf8')).resolves.toBe('precious')
  })

  it('removes its socket file when it closes', async () => {
    const server = await listen('a')
    if (server === 'already-running') throw new Error('unexpected')
    await server.close()
    servers.splice(0)
    await expect(lstat(socket)).rejects.toThrow()
    await expect(askControl(socket, { type: 'ping' })).rejects.toThrow(AgentUnreachableError)
  })

  it('closes a connection that sends a line too long to be a request', async () => {
    await listen('a')
    const reply = await new Promise<string>((resolve) => {
      const connection = createConnection(socket)
      let text = ''
      connection.on('data', (chunk) => {
        text += chunk.toString()
      })
      connection.on('close', () => resolve(text))
      connection.on('error', () => resolve(text))
      connection.write('x'.repeat(MAX_LINE_BYTES + 1024))
    })
    expect(JSON.parse(reply)).toMatchObject({ ok: false, error: { code: 'too-long' } })
  })
})

describe('the lock around replacing the socket', () => {
  it('lets one holder in at a time', async () => {
    const order: string[] = []
    const hold = (name: string): Promise<void> =>
      withLock(lock, async () => {
        order.push(`${name} in`)
        await new Promise((resolve) => setTimeout(resolve, 30))
        order.push(`${name} out`)
      })
    await Promise.all([hold('a'), hold('b'), hold('c')])
    for (let index = 0; index < order.length; index += 2) expect(order[index]?.replace(' in', '')).toBe(order[index + 1]?.replace(' out', ''))
    await expect(stat(lock)).rejects.toThrow()
  })

  it("takes over a lock whose holder is gone, and one left empty long ago, but not a live holder's", async () => {
    await writeFile(lock, '2147483646\n')
    await expect(withLock(lock, async () => 'taken')).resolves.toBe('taken')
    await writeFile(lock, '')
    const { utimes } = await import('node:fs/promises')
    const longAgo = new Date(Date.now() - 60_000)
    await utimes(lock, longAgo, longAgo)
    await expect(withLock(lock, async () => 'taken')).resolves.toBe('taken')
    await writeFile(lock, `${process.ppid}\n`)
    await expect(withLock(lock, async () => 'taken', { waitMs: 100 })).rejects.toThrow(LockTimeoutError)
  })

  it.skipIf(process.platform !== 'linux')('names its holder by process ID, start time and boot, and judges a lock by all three', async () => {
    const boot = (await bootId()) ?? ''
    const parent = await identityOf(process.ppid)
    const self = await identityOf(process.pid)
    // What a holder writes.
    let written = ''
    await withLock(lock, async () => {
      written = await readFile(lock, 'utf8')
    })
    expect(written).toBe(`${process.pid} ${self.startTime ?? '-'} ${boot}\n`)
    // From before a reboot: its process ID now names a live process (this very one, even), and it is taken over.
    await writeFile(lock, `${process.pid} ${self.startTime ?? '-'} 00000000-0000-0000-0000-000000000000\n`)
    await expect(withLock(lock, async () => 'taken', { waitMs: 100 })).resolves.toBe('taken')
    await writeFile(lock, `${process.ppid} ${parent.startTime ?? '-'} 00000000-0000-0000-0000-000000000000\n`)
    await expect(withLock(lock, async () => 'taken', { waitMs: 100 })).resolves.toBe('taken')
    // A live process ID that another process had when the lock was taken: taken over.
    await writeFile(lock, `${process.ppid} 1 ${boot}\n`)
    await expect(withLock(lock, async () => 'taken', { waitMs: 100 })).resolves.toBe('taken')
    // The live holder itself, in this boot: held.
    await writeFile(lock, `${process.ppid} ${parent.startTime ?? '-'} ${boot}\n`)
    await expect(withLock(lock, async () => 'taken', { waitMs: 100 })).rejects.toThrow(LockTimeoutError)
  })
})

describe("the lock, on Windows, while a holder's release is under way", () => {
  it('waits out EPERM and EACCES (a file being deleted) on Windows only', () => {
    expect(deletePending('EPERM', 'win32')).toBe(true)
    expect(deletePending('EACCES', 'win32')).toBe(true)
    expect(deletePending('EEXIST', 'win32')).toBe(false)
    expect(deletePending('EPERM', 'linux')).toBe(false)
    expect(deletePending('EACCES', 'darwin')).toBe(false)
  })

  it('lets many holders in one at a time as they take and release it at once, without an error', async () => {
    let inside = 0
    let most = 0
    const round = (): Promise<void> =>
      withLock(lock, async () => {
        inside += 1
        most = Math.max(most, inside)
        await new Promise((resolve) => setImmediate(resolve))
        inside -= 1
      }, { waitMs: 30_000 })
    for (let at = 0; at < 50; at += 1) await Promise.all([round(), round(), round(), round()])
    expect(most).toBe(1)
  }, 60_000)
})

describe('processes', () => {
  it('tells live processes from gone ones', () => {
    expect(isAlive(process.pid)).toBe(true)
    expect(isAlive(2147483646)).toBe(false)
    expect(isAlive(0)).toBe(false)
    expect(isAlive(-1)).toBe(false)
  })

  it("reads a process's command line", async () => {
    const argv = await commandLineOf(process.pid)
    expect(argv?.[0]).toContain('node')
    await expect(commandLineOf(2147483646)).resolves.toBeUndefined()
  })

  it("recognises the pinned dsh started with this home's patch, and nothing else", () => {
    const patch = '/home/you/.config/fieldbook/dsh.patch.yml'
    const launcher = '/home/you/.local/share/fieldbook/dsh/0.2.2-rc.5/node_modules/@deepseek-ai/dsh/lib/bin.js'
    const older = '/home/you/.local/share/fieldbook/dsh/0.2.1/node_modules/@deepseek-ai/dsh/lib/bin.js'
    expect(isOurDshCommandLine(['/node', launcher, 'web', '--patch', patch, '--no-open', '--port', '0'], launcher, patch)).toBe(true)
    expect(isOurDshCommandLine(['/node', '--use-system-ca', launcher, 'web', '--patch', patch, '--no-open'], launcher, patch)).toBe(true)
    expect(isOurDshCommandLine(['/node', launcher, 'web', '--patch', '/home/other/dsh.patch.yml'], launcher, patch)).toBe(false)
    expect(isOurDshCommandLine(['/node', launcher, 'headless', '--patch', patch], launcher, patch)).toBe(false)
    expect(isOurDshCommandLine(['/node', older, 'web', '--patch', patch], launcher, patch)).toBe(false)
    expect(isOurDshCommandLine(['/usr/bin/sleep', '60'], launcher, patch)).toBe(false)
  })

  it('names a process by its ID and start time, which a new process with the same ID does not share', async () => {
    const start = await processStartTime(process.pid)
    expect(start).toMatch(/^\d+$/)
    // Field 22 is the start time: the same for the life of the process, and not after a process that began later.
    await expect(processStartTime(process.pid)).resolves.toBe(start)
    const parent = await processStartTime(process.ppid)
    expect(Number(parent)).toBeLessThanOrEqual(Number(start))
    await expect(processStartTime(2147483646)).resolves.toBeUndefined()
    const me = await identityOf(process.pid)
    expect(me).toEqual({ pid: process.pid, startTime: start })
    await expect(isSameProcess(me)).resolves.toBe(true)
    await expect(isSameProcess({ pid: process.pid, startTime: '1' })).resolves.toBe(false)
    await expect(isSameProcess({ pid: process.pid, startTime: null })).resolves.toBe(false)
    await expect(isSameProcess({ pid: 2147483646, startTime: start ?? null })).resolves.toBe(false)
  })

  it('reads the boot ID', async () => {
    await expect(bootId()).resolves.toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('the check of a running dsh', () => {
  function gateway(answers: Record<string, unknown>): GatewayRpc {
    return {
      rpc: async <T>(method: string, _args: Readonly<Record<string, unknown>>, _options?: CallOptions): Promise<T> => answers[method] as T,
    }
  }
  const BASE_URL = 'http://127.0.0.1:18188/v1'
  const expected = { providerBaseUrl: BASE_URL }
  const settingsWith = (providers: unknown): unknown => ({
    writable: true,
    namespaces: [
      { ns: 'agent-default-model', revision: 1, value: { provider: 'outcrop', model: 'm' } },
      { ns: 'llm-pi-ai', revision: 1, value: { providers } },
    ],
  })
  const good = {
    'agentPresets/list': { presets: ALL_PRESET_IDS.map((id) => ({ id, isDefault: id === 'fieldbook' })) },
    'session/modelCatalog': { default: { provider: 'outcrop', model: 'm' }, routableProviders: ['outcrop'], groups: [{ id: 'outcrop', name: 'Outcrop', models: [] }], failures: [] },
    'settings/describe': settingsWith({ outcrop: { displayName: 'Outcrop', baseURL: BASE_URL } }),
  }

  it("passes with exactly Fieldbook's presets, only Fieldbook's provider at the configured server, and no warning", async () => {
    await expect(verifyRunningDsh(gateway(good), () => 'dsh web: http://127.0.0.1:1/?token=<hidden>\n', expected)).resolves.toEqual({ ok: true, findings: [] })
  })

  it('finds a provider at another address, another provider, or none it can read, in the settings in effect', async () => {
    const codes = async (providers: unknown): Promise<string[]> =>
      (await verifyRunningDsh(gateway({ ...good, 'settings/describe': settingsWith(providers) }), () => '', expected)).findings.map((finding) => finding.code)
    expect(await codes({ outcrop: { baseURL: 'http://192.0.2.1:8080/v1' } })).toEqual(['provider-base-url'])
    expect(await codes({ outcrop: { baseURL: BASE_URL }, deepseek: { baseURL: 'https://api.example/' } })).toEqual(['provider-not-only-outcrop'])
    expect(await codes({ deepseek: { baseURL: BASE_URL } })).toEqual(['provider-not-only-outcrop', 'provider-base-url'])
    expect(await codes(undefined)).toEqual(['running-unreadable'])
    const moved = runningProviderFindings(settingsWith({ outcrop: { baseURL: 'http://someone:secret@192.0.2.1/v1' } }), BASE_URL)
    expect(moved[0]?.message).toBe(`The running DeepSeek Harness sends prompts to "http://…@192.0.2.1/v1", not to "${BASE_URL}", the server in config.json.`)
  })

  it('takes the address from the patch Fieldbook generates for config.json', () => {
    expect(providerBaseUrl(defaultConfig('http://YOUR-SERVER.local:8080'), { appVersion: '0.1.0', guardPlugin: '/opt/fieldbook/core/dsh-plugins/fieldbook-guard.mjs' })).toBe('http://YOUR-SERVER.local:8080/v1')
  })

  it("is the lockdown check's checkRunning, on what dsh answers and what it printed", async () => {
    const answers = {
      'agentPresets/list': { presets: [{ id: 'fieldbook', isDefault: true, broken: 'missing plugin' }, { id: 'standard', isDefault: false }] },
      'session/modelCatalog': { ...good['session/modelCatalog'], failures: [{ id: 'deepseek', name: 'DeepSeek', message: 'no key' }] },
    }
    const output = 'dsh web: warning: 1 entry did not activate\n'
    const result = await verifyRunningDsh(gateway({ ...good, ...answers }), () => output, expected)
    expect(result).toEqual(checkRunning({ presets: answers['agentPresets/list'], providers: answers['session/modelCatalog'], output }))
    expect(new Set(result.findings.map((finding) => finding.code))).toEqual(new Set(['preset-missing', 'preset-not-ours', 'preset-broken', 'provider-not-only-outcrop', 'did-not-activate']))
  })
})
