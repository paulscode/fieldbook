// The proxy's one port on Windows (src/proxy/shared-port.ts): sessions told apart by their secrets, on one listener;
// and AgentNetwork's `shared-loopback` transport, which gives each session a secret on that port. Run on any system,
// on a free port of 127.0.0.1; what Windows itself does with the port (another account's bind refused) is checked on
// the Windows VM (test/windows/acl/).
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Server, Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayClient } from '../../src/gateway/client.ts'
import type { SessionNotice } from '../../src/gateway/wire.ts'
import { AgentNetwork } from '../../src/proxy/network.ts'
import type { NetworkPolicy } from '../../src/proxy/policy.ts'
import { SessionProxy } from '../../src/proxy/server.ts'
import { authorizationFor, MAX_HEAD, ProxyPortTakenError, proxyAuthorization, SharedProxyPort } from '../../src/proxy/shared-port.ts'
import { parseProxyPort, readWindowsProxyPort } from '../../src/windows/proxy-port.ts'
import { testFolder } from '../test-folder.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/** A site the proxy connects to: it says hello, then echoes what it gets. */
async function site(): Promise<Server> {
  const server = createServer((socket) => {
    socket.on('error', () => undefined)
    socket.write('hello\n')
    socket.pipe(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return server
}

/** Send bytes to 127.0.0.1:port; resolve with all that comes back until the other side ends, or `until` matches. */
function exchange(port: number, text: string, until?: RegExp): Promise<{ got: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let got = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(text))
    socket.on('data', (chunk: string) => {
      got += chunk
      if (until?.test(got) === true) resolve({ got, socket })
    })
    socket.on('end', () => resolve({ got, socket }))
    socket.on('error', reject)
    cleanup.push(() => void socket.destroy())
  })
}

const SECRET_A = 'a'.repeat(64)
const SECRET_B = 'b'.repeat(64)
const connectHead = (secret: string | undefined, target = 'registry.example:443'): string =>
  `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${secret === undefined ? '' : `Proxy-Authorization: ${authorizationFor(secret)}\r\n`}\r\n`

describe('SharedProxyPort', () => {
  it("hands a connection to the session whose secret its first request carries, which tunnels it; refuses one with none or another's (407)", async () => {
    const upstream = await site()
    const upstreamPort = (upstream.address() as AddressInfo).port
    const decided: string[] = []
    // Every site allowed, each decision noted with its session.
    const policy = { check: async (sessionId: string) => (decided.push(sessionId), { ok: true, addresses: ['93.184.216.34'] }) } as unknown as NetworkPolicy
    const listener = await SharedProxyPort.listen({ port: 0 })
    cleanup.push(() => listener.close())
    const connectTo = (): Socket => connect(upstreamPort, '127.0.0.1')
    const a = SessionProxy.shared({ sessionId: 'session-a', policy, connect: connectTo, secret: SECRET_A, port: listener.port })
    const b = SessionProxy.shared({ sessionId: 'session-b', policy, connect: connectTo, secret: SECRET_B, port: listener.port })
    cleanup.push(() => a.close(), () => b.close())
    listener.add(SECRET_A, a)
    listener.add(SECRET_B, b)
    // Session A, then B, on the same port: each its own; what follows the request (sent at once) reaches the site.
    for (const [secret, session] of [[SECRET_A, 'session-a'], [SECRET_B, 'session-b']] as const) {
      const { got, socket } = await exchange(listener.port, `${connectHead(secret)}ping-${session}\n`, /ping-session-.\n$/)
      expect(got).toBe(`HTTP/1.1 200 Connection established\r\n\r\nhello\nping-${session}\n`)
      expect(decided.at(-1)).toBe(session)
      socket.destroy()
    }
    expect(a.stats.connections + b.stats.connections).toBeLessThanOrEqual(2)
    // No secret, a wrong one, another user's form of it: 407, nobody asked.
    const before = decided.length
    for (const head of [connectHead(undefined), connectHead('c'.repeat(64)), connectHead(SECRET_A).replace('Basic ', 'Basic  x')]) {
      const { got } = await exchange(listener.port, head)
      expect(got).toMatch(/^HTTP\/1\.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fieldbook"\r\n[^]*X-Fieldbook-Proxy: not-this-session\r\n/)
    }
    expect(decided.length).toBe(before)
    // A session taken off is no longer reached; the other still is.
    listener.remove(a)
    expect((await exchange(listener.port, connectHead(SECRET_A))).got).toMatch(/^HTTP\/1\.1 407 /)
    const still = await exchange(listener.port, `${connectHead(SECRET_B)}x\n`, /x\n$/)
    expect(still.got).toMatch(/^HTTP\/1\.1 200 /)
    still.socket.destroy()
    expect(listener.sessions).toBe(1)
  })

  it("keeps a session's own check on each request: a second request on the same connection with another session's secret is refused", async () => {
    const web = createHttpServer((_req, res) => res.end('hi'))
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', () => resolve()))
    cleanup.push(() => new Promise<void>((resolve) => web.close(() => resolve())))
    const connectTo = (): Socket => connect((web.address() as AddressInfo).port, '127.0.0.1')
    const policy = { check: async () => ({ ok: true, addresses: ['93.184.216.34'] }) } as unknown as NetworkPolicy
    const listener = await SharedProxyPort.listen({ port: 0 })
    cleanup.push(() => listener.close())
    const a = SessionProxy.shared({ sessionId: 'session-a', policy, connect: connectTo, secret: SECRET_A, port: listener.port })
    const b = SessionProxy.shared({ sessionId: 'session-b', policy, connect: connectTo, secret: SECRET_B, port: listener.port })
    cleanup.push(() => a.close(), () => b.close())
    listener.add(SECRET_A, a)
    listener.add(SECRET_B, b)
    const request = (secret: string): string => `GET http://site.example/ HTTP/1.1\r\nHost: site.example\r\nProxy-Authorization: ${authorizationFor(secret)}\r\n\r\n`
    const { got } = await exchange(listener.port, `${request(SECRET_A)}${request(SECRET_B)}`, /407 Proxy Authentication Required[^]*\n$/)
    expect(got).toMatch(/^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\nhiHTTP\/1\.1 407 /)
  })

  it('refuses headers longer than it takes, and says when another program has the port', async () => {
    const listener = await SharedProxyPort.listen({ port: 0 })
    cleanup.push(() => listener.close())
    const { got } = await exchange(listener.port, `CONNECT x:1 HTTP/1.1\r\nX-Long: ${'y'.repeat(MAX_HEAD + 10)}\r\n`)
    expect(got).toMatch(/^HTTP\/1\.1 400 /)
    await expect(SharedProxyPort.listen({ port: listener.port })).rejects.toBeInstanceOf(ProxyPortTakenError)
  })

  it('closes a refused connection whose other side keeps its half open', async () => {
    const listener = await SharedProxyPort.listen({ port: 0 })
    cleanup.push(() => listener.close())
    const closed = await new Promise<number>((resolve, reject) => {
      const started = Date.now()
      const socket = connect({ port: listener.port, host: '127.0.0.1', allowHalfOpen: true })
      socket.on('connect', () => socket.write(connectHead(undefined)))
      socket.on('data', () => undefined)
      // Its side stays open: whether the proxy has let go shows when what it sends next is refused.
      let timer: NodeJS.Timeout | undefined
      socket.on('end', () => (timer = setInterval(() => socket.write('x'), 100)))
      const done = (): void => {
        clearInterval(timer)
        resolve(Date.now() - started)
      }
      socket.on('close', done)
      socket.on('error', () => undefined)
      setTimeout(() => reject(new Error('still open')), 4500).unref()
    })
    expect(closed).toBeLessThan(5000)
  })

  it('reads the Proxy-Authorization header of a request head, in any case, and nothing in the request line', () => {
    expect(proxyAuthorization('CONNECT a:1 HTTP/1.1\r\nproxy-AUTHORIZATION:   Basic eA==  \r\nOther: x')).toBe('Basic eA==')
    expect(proxyAuthorization('GET http://x/Proxy-Authorization:y HTTP/1.1\r\nHost: x')).toBeUndefined()
    expect(authorizationFor('s')).toBe(`Basic ${Buffer.from('fieldbook:s').toString('base64')}`)
  })
})

/** A stand-in for dsh's gateway: its session list, and the notices the test sends. */
function fakeGateway(sessions: string[]): { gateway: GatewayClient; notice(notice: SessionNotice): void } {
  let onNotice: ((notice: SessionNotice) => void) | undefined
  const gateway = {
    rpc: async () => ({ items: sessions.map((sessionId) => ({ sessionId, cwd: 'C:\\Users\\you\\proj', running: true, agentLoaded: true })) }),
    openEvents: async (handlers: { onNotice?: (notice: SessionNotice) => void }) => {
      onNotice = handlers.onNotice
      return { close: () => undefined, done: new Promise<void>(() => undefined) }
    },
  } as unknown as GatewayClient
  return { gateway, notice: (notice) => onNotice?.(notice) }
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

describe("AgentNetwork on Windows' one port", () => {
  it("gives every session the same port with a secret of its own, routes each to its own policy questions, and keeps the port while sessions come and go", async () => {
    const dataDir = mkdtempSync(join(testFolder(), 'fbsp-'))
    // Port 0: the system picks one, and every session's file says which.
    let port = 0
    const net = new AgentNetwork({ paths: { dataDir }, mode: 'per-site', transport: 'shared-loopback', sharedPort: 0, log: () => undefined, resolve: async () => ['93.184.216.34'], localAddresses: () => [] })
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }), () => net.dispose())
    const dir = join(dataDir, 'proxy')
    const gw = fakeGateway(['session-a', 'session-b'])
    await net.attach(gw.gateway)
    await until(() => existsSync(join(dir, 'session-a')) && existsSync(join(dir, 'session-b')))
    const secrets = new Map<string, string>()
    for (const id of ['session-a', 'session-b']) {
      const [portText = '', secret = ''] = readFileSync(join(dir, id), 'utf8').trimEnd().split(' ')
      if (port === 0) port = Number(portText)
      expect(Number(portText)).toBe(port)
      expect(port).toBeGreaterThan(0)
      expect(secret).toMatch(/^[0-9a-f]{64}$/)
      secrets.set(id, secret)
    }
    expect(secrets.get('session-a')).not.toBe(secrets.get('session-b'))
    for (const id of ['session-b', 'session-a']) {
      const asking = exchange(port, connectHead(secrets.get(id)))
      await until(() => net.policy.questions().some((question) => question.sessionId === id))
      void asking
    }
    // A wrong secret: refused, and nobody is asked.
    const asked = net.policy.questions().length
    expect((await exchange(port, connectHead('f'.repeat(64)))).got).toMatch(/^HTTP\/1\.1 407 /)
    expect(net.policy.questions().length).toBe(asked)
    // dsh unloads session-a: its file goes, its secret no longer reaches anything; the port stays for session-b.
    gw.notice({ kind: 'removed', sessionId: 'session-a' })
    await until(() => !existsSync(join(dir, 'session-a')))
    expect((await exchange(port, connectHead(secrets.get('session-a')))).got).toMatch(/^HTTP\/1\.1 407 /)
    // dsh goes: every session's proxy closes, but the port is still held until the supervisor stops.
    await net.detach()
    expect((await exchange(port, connectHead(secrets.get('session-b')))).got).toMatch(/^HTTP\/1\.1 407 /)
    await net.dispose()
    expect(await refusedSoon(port)).toBe('ECONNREFUSED')
  })

  it('gives no session a proxy, and says why, when another program has the port', async () => {
    const dataDir = mkdtempSync(join(testFolder(), 'fbsp-'))
    const squatter = createServer()
    await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', () => resolve()))
    cleanup.push(() => new Promise<void>((resolve) => squatter.close(() => resolve())))
    const logs: string[] = []
    const net = new AgentNetwork({ paths: { dataDir }, mode: 'per-site', transport: 'shared-loopback', sharedPort: (squatter.address() as AddressInfo).port, log: (line) => logs.push(line), resolve: async () => ['93.184.216.34'], localAddresses: () => [] })
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }), () => net.dispose())
    await net.attach(fakeGateway(['session-a']).gateway)
    expect(await net.open('session-a')).toBeUndefined()
    expect(existsSync(join(dataDir, 'proxy', 'session-a'))).toBe(false)
    expect(net.sharedPortProblem).toBeInstanceOf(ProxyPortTakenError)
    expect(logs.join('\n')).toMatch(/another program listens on 127\.0\.0\.1 port/)
  })
})

describe("the port setup recorded", () => {
  it("is read from reg.exe's answer, only where it is a port setup picks", async () => {
    expect(parseProxyPort('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Fieldbook\\Sandbox\r\n    ProxyPort    REG_DWORD    0x4fbe\r\n\r\n')).toBe(20414)
    expect(parseProxyPort('    ProxyPort    REG_DWORD    0x50\r\n')).toBeUndefined()
    expect(parseProxyPort('    ProxyPort    REG_SZ    20414\r\n')).toBeUndefined()
    expect(parseProxyPort('ERROR: The system was unable to find the specified registry key or value.')).toBeUndefined()
    let asked: readonly string[] = []
    expect(await readWindowsProxyPort({ systemRoot: 'C:\\Windows', run: async (file, args) => ((asked = [file, ...args]), '    ProxyPort    REG_DWORD    0x7530\r\n') })).toBe(30000)
    expect(asked).toEqual(['C:\\Windows\\System32\\reg.exe', 'query', 'HKLM\\SOFTWARE\\Fieldbook\\Sandbox', '/v', 'ProxyPort'])
    expect(await readWindowsProxyPort({ run: async () => Promise.reject(new Error('exit 1')) })).toBeUndefined()
  })
})
