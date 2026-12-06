import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer as createNetServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import type { GatewayClient } from '../../src/gateway/client.ts'
import type { SessionNotice } from '../../src/gateway/wire.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { askControl, ControlServer } from '../../src/agent/control.ts'
import { AgentNetwork, networkHandlers } from '../../src/proxy/network.ts'
import { testFolder } from '../test-folder.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve(network: AgentNetwork | undefined): Promise<string> {
  const root = mkdtempSync(join(testFolder(), 'fbn-'))
  const socket = join(root, 'agent.sock')
  const server = await ControlServer.listen(socket, join(root, 'lock'), { ping: () => ({}), ...networkHandlers(network) })
  if (server === 'already-running') throw new Error('already running')
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => server.close())
  return socket
}

describe("the control socket's network requests", () => {
  it('say there is no proxy, at once, when the supervisor has none', async () => {
    const socket = await serve(undefined)
    const started = Date.now()
    expect(await askControl(socket, { type: 'network-questions', after: 0, waitMs: 20_000 })).toMatchObject({ ok: true, mode: 'off', questions: [] })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(await askControl(socket, { type: 'network-answer', questionId: 'x', allow: true })).toMatchObject({ ok: true, outcome: 'gone' })
  })

  it("hand out the questions and take an answer by its questionId, which is not the request's own id", async () => {
    const network = new AgentNetwork({ paths: { dataDir: '/nonexistent' }, mode: 'per-site', log: () => undefined, resolve: async () => ['93.184.216.34'] })
    cleanup.push(() => network.dispose())
    const socket = await serve(network)
    const verdict = network.policy.check('s1', { host: 'registry.example', port: 443 }, new AbortController().signal)
    const asked = await askControl(socket, { type: 'network-questions', after: 0, waitMs: 5000 })
    const questions = asked['questions'] as { id: string; label: string }[]
    expect(questions).toMatchObject([{ label: 'registry.example', sessionId: 's1' }])
    expect(await askControl(socket, { type: 'network-answer', questionId: questions[0]?.id, allow: true })).toMatchObject({ ok: true, outcome: 'allowed' })
    expect(await verdict).toMatchObject({ ok: true })
    expect(await askControl(socket, { type: 'network-sites', sessionId: 's1' })).toMatchObject({ ok: true, mode: 'per-site', sites: [{ label: 'registry.example', allowed: true }] })
    expect(await askControl(socket, { type: 'network-answer', id: 'not the field', allow: true })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('forget an answer for one session and site, which is then asked about again; gone for one not kept, and refused when malformed', async () => {
    const offSocket = await serve(undefined)
    expect(await askControl(offSocket, { type: 'network-forget', sessionId: 's1', host: 'registry.example', port: 443 })).toMatchObject({ ok: true, outcome: 'gone' })
    const network = new AgentNetwork({ paths: { dataDir: '/nonexistent' }, mode: 'per-site', log: () => undefined, resolve: async () => ['93.184.216.34'] })
    cleanup.push(() => network.dispose())
    const socket = await serve(network)
    const denied = network.policy.check('s1', { host: 'registry.example', port: 443 }, new AbortController().signal)
    const asked = await askControl(socket, { type: 'network-questions', after: 0, waitMs: 5000 })
    await askControl(socket, { type: 'network-answer', questionId: (asked['questions'] as { id: string }[])[0]?.id, allow: false })
    expect(await denied).toMatchObject({ ok: false, code: 'denied' })
    for (const bad of [{ host: 'registry.example', port: 443 }, { sessionId: 's1', host: 'a/b', port: 443 }, { sessionId: 's1', host: 'registry.example', port: 0 }, { sessionId: 's1', host: 'registry.example', port: '443' }, { sessionId: '', host: 'registry.example', port: 443 }]) {
      expect(await askControl(socket, { type: 'network-forget', ...bad })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    }
    expect(await askControl(socket, { type: 'network-forget', sessionId: 's2', host: 'registry.example', port: 443 })).toMatchObject({ ok: true, outcome: 'gone' })
    // The host is written as the proxy writes it: in another case, with a final dot, it is the same site.
    expect(await askControl(socket, { type: 'network-forget', sessionId: 's1', host: 'Registry.Example.', port: 443 })).toMatchObject({ ok: true, outcome: 'forgotten', closed: 0 })
    expect(await askControl(socket, { type: 'network-sites', sessionId: 's1' })).toMatchObject({ ok: true, sites: [] })
    void network.policy.check('s1', { host: 'registry.example', port: 443 }, new AbortController().signal)
    expect(await askControl(socket, { type: 'network-questions', after: 0, waitMs: 5000 })).toMatchObject({ questions: [{ label: 'registry.example' }] })
  })
})


/** A stand-in for dsh's gateway: its session list, and the notices the test sends. */
function fakeGateway(sessions: { sessionId: string; parentSessionId?: string; cwd?: string; running?: boolean }[]): { gateway: GatewayClient; notice(notice: SessionNotice): void; readonly opened: number } {
  let onNotice: ((notice: SessionNotice) => void) | undefined
  const state = { opened: 0 }
  const gateway = {
    rpc: async (method: string) => {
      if (method !== 'session/list') throw new Error(`unexpected ${method}`)
      return { items: sessions.map((session) => ({ sessionId: session.sessionId, cwd: session.cwd ?? '/home/you/app', running: session.running ?? false, agentLoaded: true, ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }) })) }
    },
    openEvents: async (handlers: { onNotice?: (notice: SessionNotice) => void }) => {
      onNotice = handlers.onNotice
      state.opened += 1
      return { close: () => undefined, done: new Promise<void>(() => undefined) }
    },
  } as unknown as GatewayClient
  return {
    gateway,
    notice: (notice) => onNotice?.(notice),
    get opened() {
      return state.opened
    },
  }
}

/** A CONNECT tunnel to registry.example through a session's socket, once it is let through. */
function tunnel(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let got = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write('CONNECT registry.example:443 HTTP/1.1\r\n\r\n'))
    socket.on('data', (chunk: string) => {
      got += chunk
      if (!got.includes('\r\n\r\n')) return
      if (got.startsWith('HTTP/1.1 200 ')) resolve(socket)
      else reject(new Error(got))
    })
    socket.on('error', reject)
  })
}

/**
 * Whether nothing listens on 127.0.0.1:port within a few seconds: a close under way may still take a connection into
 * its backlog, so a connection that is made is closed and tried again.
 */
async function refusedSoon(port: number): Promise<string> {
  for (let tries = 0; tries < 60; tries += 1) {
    const outcome = await new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1')
      socket.on('connect', () => {
        socket.destroy()
        resolve('connected')
      })
      socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'))
    })
    if (outcome !== 'connected') return outcome
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return 'connected'
}

const until = async (check: () => boolean): Promise<void> => {
  for (let waited = 0; !check(); waited += 10) {
    if (waited > 3000) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('AgentNetwork, while dsh runs, is ready again, and stops', () => {
  function network(options: Partial<ConstructorParameters<typeof AgentNetwork>[0]> = {}): { network: AgentNetwork; dir: string } {
    const dataDir = mkdtempSync(join(testFolder(), 'fbd-'))
    const made = new AgentNetwork({ paths: { dataDir }, mode: 'per-site', log: () => undefined, resolve: async () => ['93.184.216.34'], localAddresses: () => [], ...options })
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }), () => made.dispose())
    return { network: made, dir: join(dataDir, 'proxy') }
  }
  it('opens a socket for each session it hears of, closes it when dsh unloads the session while keeping its answers, and drops them when the session is deleted', async () => {
    const { network: net, dir } = network()
    const gw = fakeGateway([{ sessionId: 'session-a', running: true }])
    await net.attach(gw.gateway)
    await until(() => existsSync(join(dir, 'session-a')))
    gw.notice({ kind: 'added', session: { sessionId: 'session-b', cwd: '/home/you/app', updatedAt: undefined, running: false, blank: true, agentAvailable: true, parentSessionId: undefined, origin: undefined, title: undefined, projections: {} } })
    await until(() => existsSync(join(dir, 'session-b')))
    // An answer for session-b.
    const verdict = net.policy.check('session-b', { host: 'registry.example', port: 443 }, new AbortController().signal)
    await until(() => net.policy.questions().length === 1)
    net.policy.answer(net.policy.questions()[0]?.id ?? '', true)
    expect(await verdict).toMatchObject({ ok: true })
    // dsh unloads it: the socket goes, the answer stays.
    gw.notice({ kind: 'removed', sessionId: 'session-b' })
    await until(() => !existsSync(join(dir, 'session-b')))
    expect(net.policy.answers('session-b')).toHaveLength(1)
    // It runs again: a socket again, the same answer.
    gw.notice({ kind: 'status', sessionId: 'session-b', running: true })
    await until(() => existsSync(join(dir, 'session-b')))
    expect(await net.policy.check('session-b', { host: 'registry.example', port: 443 }, new AbortController().signal)).toMatchObject({ ok: true })
    // Deleted: the answers go, with the socket.
    await net.forgetSessions(['session-b'])
    expect(net.policy.answers('session-b')).toEqual([])
    expect(existsSync(join(dir, 'session-b'))).toBe(false)
  })

  it("closes the connections a forgotten answer let through, from the session's commands and its subagents' (one dsh no longer lists too), and not another session's", async () => {
    const upstream = createNetServer((socket) => socket.on('error', () => undefined))
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstream.address() as AddressInfo).port
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
    const { network: net, dir } = network({ connect: () => connect({ host: '127.0.0.1', port: upstreamPort }) })
    const sessions = [{ sessionId: 'session-p', running: true }, { sessionId: 'session-k', parentSessionId: 'session-p', running: true }, { sessionId: 'session-o', running: true }]
    const gw = fakeGateway(sessions)
    await net.attach(gw.gateway)
    await until(() => ['session-p', 'session-k', 'session-o'].every((id) => existsSync(join(dir, id))))
    const answering = setInterval(() => {
      for (const question of net.policy.questions()) net.policy.answer(question.id, true)
    }, 10)
    cleanup.push(() => clearInterval(answering))
    const tunnels = await Promise.all(['session-p', 'session-k', 'session-o'].map((id) => tunnel(join(dir, id))))
    // dsh's list no longer has the subagent, though its socket is open: a session it does not know makes it list again.
    sessions.splice(1, 1)
    await net.policy.check('session-z', { host: 'x.example', port: 443 }, AbortSignal.timeout(100)).catch(() => undefined)
    const closed = tunnels.map((socket) => new Promise<boolean>((resolve) => {
      socket.once('close', () => resolve(true))
      setTimeout(() => resolve(false), 1500)
    }))
    expect(await net.forgetSite('session-p', { host: 'registry.example', port: 443 })).toEqual({ forgotten: true, closed: 2 })
    expect(await Promise.all(closed)).toEqual([true, true, false])
    for (const socket of tunnels) socket.destroy()
    expect(await net.forgetSite('session-p', { host: 'registry.example', port: 443 })).toEqual({ forgotten: false, closed: 0 })
  })

  it('forgets at once, though dsh is slow to list its sessions, without asking it for its list', async () => {
    const { network: net, dir } = network()
    let lists = 0
    let onNotice: ((notice: SessionNotice) => void) | undefined
    const gateway = {
      rpc: async () => {
        lists += 1
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { items: [{ sessionId: 'session-r', cwd: '/home/you/app', running: true, agentLoaded: true }] }
      },
      openEvents: async (handlers: { onNotice?: (notice: SessionNotice) => void }) => {
        onNotice = handlers.onNotice
        return { close: () => undefined, done: new Promise<void>(() => undefined) }
      },
    } as unknown as GatewayClient
    await net.attach(gateway)
    for (let index = 0; index < 6; index += 1) onNotice?.({ kind: 'status', sessionId: `session-g${index}`, running: true } as SessionNotice)
    await until(() => [0, 1, 2, 3, 4, 5].every((index) => existsSync(join(dir, `session-g${index}`))))
    const asked = net.policy.check('session-r', { host: 'registry.example', port: 443 }, new AbortController().signal)
    await until(() => net.policy.questions().length === 1)
    net.policy.answer(net.policy.questions()[0]?.id ?? '', true)
    await asked
    lists = 0
    const started = Date.now()
    expect(net.forgetSite('session-r', { host: 'registry.example', port: 443 })).toEqual({ forgotten: true, closed: 0 })
    expect(Date.now() - started).toBeLessThan(100)
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(lists).toBe(0)
  })

  it('never removes a socket opened again while the one before it was closing', async () => {
    const { network: net, dir } = network()
    const gw = fakeGateway([])
    await net.attach(gw.gateway)
    for (let round = 0; round < 5; round += 1) {
      gw.notice({ kind: 'status', sessionId: 'session-c', running: true })
      gw.notice({ kind: 'removed', sessionId: 'session-c' })
      gw.notice({ kind: 'status', sessionId: 'session-c', running: true })
    }
    await until(() => net.openSessions.includes('session-c'))
    await net.open('session-c')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(lstatSync(join(dir, 'session-c')).isSocket()).toBe(true)
    // And it answers.
    await new Promise<void>((resolve, reject) => connect(join(dir, 'session-c')).once('connect', function (this: Socket) {
      this.destroy()
      resolve()
    }).once('error', reject))
  })

  it("shares a session's answers with its subagents through dsh's list of sessions, and not with another session", async () => {
    const { network: net } = network()
    const gw = fakeGateway([{ sessionId: 'session-p' }, { sessionId: 'session-k', parentSessionId: 'session-p' }, { sessionId: 'session-o' }])
    await net.attach(gw.gateway)
    const asked = net.policy.check('session-k', { host: 'registry.example', port: 443 }, new AbortController().signal)
    await until(() => net.policy.questions().length === 1)
    expect(net.policy.questions()[0]).toMatchObject({ sessionId: 'session-p', askingSessionId: 'session-k' })
    net.policy.answer(net.policy.questions()[0]?.id ?? '', true)
    expect(await asked).toMatchObject({ ok: true })
    expect(await net.policy.check('session-p', { host: 'registry.example', port: 443 }, new AbortController().signal)).toMatchObject({ ok: true })
    void net.policy.check('session-o', { host: 'registry.example', port: 443 }, new AbortController().signal)
    await until(() => net.policy.questions().length === 1)
    expect(net.policy.questions()[0]).toMatchObject({ sessionId: 'session-o' })
  })

  it("on macOS, gives each session a loopback port, written where the sandbox script reads it, and takes the file away with the proxy", async () => {
    const { network: net, dir } = network({ transport: 'loopback' })
    // What an earlier supervisor left: a port file, a socket, and a file that is neither (left alone).
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'old-session'), '50000\n')
    writeFileSync(join(dir, 'notes.txt'), 'not a port file, longer than one: kept\n')
    const gw = fakeGateway([{ sessionId: 'session-a', running: true }])
    await net.attach(gw.gateway)
    await until(() => existsSync(join(dir, 'session-a')))
    expect(existsSync(join(dir, 'old-session'))).toBe(false)
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true)
    const file = join(dir, 'session-a')
    expect(lstatSync(file).isFile()).toBe(true)
    expect(lstatSync(file).mode & 0o777).toBe(0o600)
    const [portText = '', secret = ''] = readFileSync(file, 'utf8').trimEnd().split(' ')
    const port = Number(portText)
    expect(readFileSync(file, 'utf8')).toMatch(/^[1-9][0-9]* [0-9a-f]{64}\n$/)
    // Without the session's secret: refused, and nobody is asked.
    const refused = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1')
      let got = ''
      socket.setEncoding('utf8').on('data', (chunk: string) => (got += chunk)).on('end', () => resolve(got)).on('error', reject)
      socket.on('connect', () => socket.write('CONNECT registry.example:443 HTTP/1.1\r\nProxy-Authorization: Basic ' + Buffer.from('fieldbook:wrong').toString('base64') + '\r\n\r\n'))
    })
    expect(refused).toMatch(/^HTTP\/1\.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fieldbook"\r\n/)
    expect(net.policy.questions()).toEqual([])
    // The session's proxy answers there, on 127.0.0.1, with the secret: a CONNECT the policy asks about.
    const asked = new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1')
      socket.setEncoding('utf8')
      socket.on('connect', () => socket.write(`CONNECT registry.example:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`fieldbook:${secret}`).toString('base64')}\r\n\r\n`))
      socket.on('error', reject)
      void until(() => net.policy.questions().length === 1).then(() => {
        resolve(net.policy.questions()[0]?.sessionId ?? '')
        socket.destroy()
      }, reject)
    })
    expect(await asked).toBe('session-a')
    // Closed with the session: the file goes first, then the port.
    gw.notice({ kind: 'removed', sessionId: 'session-a' })
    await until(() => !existsSync(file))
    expect(await refusedSoon(port)).toBe('ECONNREFUSED')
    // A file written there since, for another port, is not removed when an older proxy of the session closes.
    gw.notice({ kind: 'status', sessionId: 'session-a', running: true })
    await until(() => existsSync(file))
    const second = readFileSync(file, 'utf8')
    await net.closeSession('session-a', { forget: false })
    expect(existsSync(file)).toBe(false)
    writeFileSync(file, second)
    await net.closeSession('session-a', { forget: false })
    expect(readFileSync(file, 'utf8')).toBe(second)
  })

  it('closes every socket when dsh goes and keeps the answers; opens them again when it is ready; drops all when it stops', async () => {
    const { network: net, dir } = network()
    const gw = fakeGateway([{ sessionId: 'session-d', running: true }])
    await net.attach(gw.gateway)
    await until(() => existsSync(join(dir, 'session-d')))
    const asked = net.policy.check('session-d', { host: 'registry.example', port: 443 }, new AbortController().signal)
    await until(() => net.policy.questions().length === 1)
    net.policy.answer(net.policy.questions()[0]?.id ?? '', true)
    await asked
    await net.detach()
    expect(existsSync(join(dir, 'session-d'))).toBe(false)
    expect(net.openSessions).toEqual([])
    expect(net.policy.answers('session-d')).toHaveLength(1)
    await net.attach(fakeGateway([{ sessionId: 'session-d', running: true }]).gateway)
    await until(() => existsSync(join(dir, 'session-d')))
    await net.dispose()
    expect(existsSync(join(dir, 'session-d'))).toBe(false)
    expect(net.policy.answers('session-d')).toEqual([])
  })

  it("looks the Outcrop server's name up on its own path, keeps the last addresses found, and reaches no other port while none is known", async () => {
    let own: string[] | 'fail' = 'fail'
    const ownLookups: string[] = []
    const commandLookups: string[] = []
    const { network: net } = network({
      mode: 'every-site',
      server: { host: 'outcrop.home', port: 8080 },
      resolve: async (host) => {
        commandLookups.push(host)
        return ['93.184.216.34']
      },
      resolveOwn: async (host) => {
        ownLookups.push(host)
        if (own === 'fail') throw new Error('no answer')
        return own
      },
    })
    await net.attach(fakeGateway([]).gateway)
    expect(ownLookups).toEqual(['outcrop.home'])
    expect(await net.policy.check('s', { host: 'registry.example', port: 443 }, new AbortController().signal)).toMatchObject({ ok: false, code: 'server-unknown' })
    own = ['93.184.216.34']
    await net.refreshServer()
    expect(await net.policy.check('s', { host: 'registry.example', port: 443 }, new AbortController().signal)).toMatchObject({ ok: false, code: 'not-reached' })
    expect(await net.policy.check('s', { host: 'registry.example', port: 8080 }, new AbortController().signal)).toMatchObject({ ok: true })
    // A lookup that fails later keeps what was found.
    own = 'fail'
    await net.refreshServer()
    expect(await net.policy.check('s', { host: '93.184.216.34', port: 22 }, new AbortController().signal)).toMatchObject({ ok: false, code: 'never' })
    expect(commandLookups.every((host) => host === 'registry.example')).toBe(true)
  })
})
