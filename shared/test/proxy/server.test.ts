import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import { connect, createServer as createNetServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { NetworkPolicy } from '../../src/proxy/policy.ts'
import { SessionProxy } from '../../src/proxy/server.ts'
import { testFolder } from '../test-folder.ts'

// The sites: names a stand-in DNS gives addresses on the internet, which the proxy judges as such; the connection to
// each is then made to a server of the test's own, on this computer.
const DNS: Record<string, string[]> = { 'site.example': ['93.184.216.34'], 'other.example': ['93.184.216.35'], 'loop.example': ['127.0.0.1'] }

let root = ''
let upstream: Server
let upstreamPort = 0
/** What the upstream server last received. */
let received: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string } | undefined
const proxies: SessionProxy[] = []
const policies: NetworkPolicy[] = []

beforeAll(async () => {
  root = mkdtempSync(join(testFolder(), 'fieldbook-proxy-'))
  upstream = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => (body += chunk))
    req.on('end', () => {
      received = { method: req.method, url: req.url, headers: req.headers, body }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Keep-Alive': 'timeout=99', 'X-Upstream': 'yes' })
      res.end(`hello ${req.url ?? ''}`)
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  upstreamPort = (upstream.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  rmSync(root, { recursive: true, force: true })
})

afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.close()
  for (const policy of policies.splice(0)) policy.close()
})

let count = 0
async function start(options: { mode?: 'per-site' | 'every-site'; limits?: { maxConnections?: number; maxBytes?: number; idleMs?: number } } = {}): Promise<{ proxy: SessionProxy; policy: NetworkPolicy; path: string }> {
  const policy = new NetworkPolicy({
    mode: options.mode ?? 'every-site',
    resolve: async (host) => DNS[host] ?? [],
    localAddresses: () => ['127.0.0.1', '::1'],
    sessionInfo: async (sessionId) => ({ root: sessionId, folder: undefined }),
    noClientMs: 60_000,
  })
  policies.push(policy)
  count += 1
  const path = join(root, `s${count}`)
  const proxy = await SessionProxy.listen({
    socketPath: path,
    sessionId: 's1',
    policy,
    // Every address on the internet is the test's server.
    connect: (_address, _port) => connect({ host: '127.0.0.1', port: upstreamPort, allowHalfOpen: true }),
    limits: options.limits,
  })
  proxies.push(proxy)
  return { proxy, policy, path }
}

/** Send raw bytes on a new connection to the proxy's socket, and read until `until` matches or it closes. */
function raw(path: string, text: string, until = /\r\n\r\n/): Promise<{ text: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let got = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(text))
    socket.on('data', (chunk: string) => {
      got += chunk
      if (until.test(got)) resolve({ text: got, socket })
    })
    socket.on('close', () => resolve({ text: got, socket }))
    socket.on('error', reject)
  })
}

function viaProxy(path: string, target: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: target, method: options.method ?? 'GET', headers: options.headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

describe('SessionProxy', () => {
  it('listens on its socket, readable and writable by the person alone, and removes it when closed', async () => {
    const { proxy, path } = await start()
    expect(statSync(path).isSocket()).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    await proxy.close()
    proxies.splice(0)
    expect(() => statSync(path)).toThrow()
  })

  it('listens through its folder when its path is longer than a socket can have, and removes only its own file when it closes', async () => {
    const deep = join(root, 'd'.repeat(60), 'e'.repeat(40))
    mkdirSync(deep, { recursive: true })
    const policy = new NetworkPolicy({ mode: 'every-site', resolve: async () => [], sessionInfo: async (sessionId) => ({ root: sessionId, folder: undefined }) })
    policies.push(policy)
    const path = join(deep, 'session-00000000-0000-0000-0000-000000000000')
    const first = await SessionProxy.listen({ socketPath: path, sessionId: 's', policy })
    expect(statSync(path).isSocket()).toBe(true)
    // Opened and closed while another of the same session is made at the path: the new one stays.
    const closing = first.close()
    await closing
    const second = await SessionProxy.listen({ socketPath: path, sessionId: 's', policy })
    proxies.push(second)
    expect(statSync(path).isSocket()).toBe(true)
    const third = await SessionProxy.listen({ socketPath: join(deep, 'other'), sessionId: 't', policy })
    await third.close()
    expect(statSync(path).isSocket()).toBe(true)
  })

  it('takes the place of a socket left by an earlier supervisor, and refuses a path that is something else', async () => {
    const stale = join(root, 'stale')
    const server = createNetServer()
    await new Promise<void>((resolve) => server.listen(stale, resolve))
    // Left behind: closed without its file going, as a killed process leaves it.
    server.close()
    writeFileSync(join(root, 'plain'), 'x')
    const policy = new NetworkPolicy({ mode: 'every-site', resolve: async () => [], sessionInfo: async (sessionId) => ({ root: sessionId, folder: undefined }) })
    policies.push(policy)
    proxies.push(await SessionProxy.listen({ socketPath: stale, sessionId: 's', policy }))
    await expect(SessionProxy.listen({ socketPath: join(root, 'plain'), sessionId: 's', policy })).rejects.toThrow(/not a socket/)
  })

  it('opens a CONNECT tunnel to an allowed site and passes what is sent both ways', async () => {
    const { path, proxy } = await start()
    const { text, socket } = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\nHost: site.example:443\r\n\r\n')
    expect(text).toBe('HTTP/1.1 200 Connection established\r\n\r\n')
    const answer = await new Promise<string>((resolve) => {
      let got = ''
      socket.on('data', (chunk: string) => {
        got += chunk
        if (got.includes('hello /tunnelled')) resolve(got)
      })
      socket.write('GET /tunnelled HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n')
    })
    expect(answer).toMatch(/^HTTP\/1\.1 200 OK/)
    expect(proxy.stats.bytes).toBeGreaterThan(0)
    socket.destroy()
  })

  it('sends a plain HTTP request on, without its hop-by-hop headers, with Host for the address, and its body', async () => {
    const { path } = await start()
    const answer = await viaProxy(path, 'http://site.example:8080/a/b?c=d', {
      method: 'POST',
      headers: { Host: 'elsewhere.example', 'Proxy-Authorization': 'Basic secret', 'Proxy-Connection': 'keep-alive', Connection: 'X-Private, keep-alive', 'X-Private': 'hop', 'X-Kept': 'yes', 'Content-Type': 'text/plain' },
      body: 'the body',
    })
    expect(answer.status).toBe(200)
    expect(answer.body).toBe('hello /a/b?c=d')
    expect(answer.headers['x-upstream']).toBe('yes')
    expect(answer.headers['keep-alive']).not.toBe('timeout=99')
    expect(received?.method).toBe('POST')
    expect(received?.url).toBe('/a/b?c=d')
    expect(received?.body).toBe('the body')
    expect(received?.headers['host']).toBe('site.example:8080')
    expect(received?.headers['x-kept']).toBe('yes')
    for (const name of ['proxy-authorization', 'proxy-connection', 'x-private']) expect(received?.headers[name], name).toBeUndefined()
  })

  it('refuses a request that is not for a proxy, saying what it takes', async () => {
    const { path } = await start()
    const answer = await viaProxy(path, '/a/b')
    expect(answer.status).toBe(400)
    expect(answer.headers['x-fieldbook-proxy']).toBe('bad-request')
    expect(answer.body).toMatch(/Fieldbook's proxy/)
    expect((await viaProxy(path, 'https://site.example/')).status).toBe(400)
    expect((await raw(path, 'CONNECT site.example HTTP/1.1\r\n\r\n')).text).toMatch(/^HTTP\/1\.1 400 /)
    expect((await raw(path, 'NOT HTTP AT ALL\r\n\r\n')).text).toMatch(/^HTTP\/1\.1 400 /)
  })

  it('refuses what the policy refuses, with its status and reason, for CONNECT and for plain HTTP', async () => {
    const { path } = await start()
    const tunnel = await raw(path, 'CONNECT localhost:443 HTTP/1.1\r\n\r\n', /\n$/)
    expect(tunnel.text).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/)
    expect(tunnel.text).toMatch(/X-Fieldbook-Proxy: never\r\n/)
    expect(tunnel.text).toMatch(/this computer/)
    // A name that leads to this computer: refused, saying nothing of where it led.
    const named = await raw(path, 'CONNECT loop.example:443 HTTP/1.1\r\n\r\n', /\n$/)
    expect(named.text).toMatch(/X-Fieldbook-Proxy: not-reached\r\n/)
    expect(named.text).not.toMatch(/127\.0\.0\.1|this computer/)
    const plain = await viaProxy(path, 'http://127.0.0.1:1/')
    expect(plain.status).toBe(403)
    expect(plain.body).toMatch(/never reach/)
  })

  it('waits for the person on a site that is asked about, and goes through once allowed', async () => {
    const { path, policy } = await start({ mode: 'per-site' })
    const answer = viaProxy(path, 'http://other.example/after')
    let questions = policy.questions()
    while (questions.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      questions = policy.questions()
    }
    expect(questions[0]).toMatchObject({ label: 'other.example:80' })
    policy.answer(questions[0]?.id ?? '', true)
    expect((await answer).body).toBe('hello /after')
  })

  it('refuses a connection past the limit of connections at once', async () => {
    const { path } = await start({ limits: { maxConnections: 1 } })
    const first = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n')
    expect(first.text).toMatch(/ 200 /)
    const second = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n', /\n$/)
    expect(second.text).toMatch(/^HTTP\/1\.1 503 /)
    expect(second.text).toMatch(/already have 1 connections open/)
    first.socket.destroy()
  })

  it('closes the connections let through to a site when its answer is forgotten, and no other', async () => {
    const { path, proxy } = await start()
    const site = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n')
    const other = await raw(path, 'CONNECT other.example:443 HTTP/1.1\r\n\r\n')
    expect(site.text).toMatch(/^HTTP\/1\.1 200 /)
    const closed = new Promise<void>((resolve) => site.socket.on('close', () => resolve()))
    expect(proxy.closeSite('s1', 'other.example:80')).toBe(0)
    // Only by the session whose answers let it through.
    expect(proxy.closeSite('s2', 'site.example:443')).toBe(0)
    expect(proxy.closeSite('s1', 'site.example:443')).toBe(1)
    await closed
    expect(other.socket.destroyed).toBe(false)
    other.socket.destroy()
  })

  it('closes a connection with nothing sent for the idle time', async () => {
    const { path } = await start({ limits: { idleMs: 200 } })
    const { socket } = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n')
    const closed = await new Promise<boolean>((resolve) => {
      socket.on('close', () => resolve(true))
      setTimeout(() => resolve(false), 3000)
    })
    expect(closed).toBe(true)
  })

  it('closes every connection, and takes no more, once a session has passed its bytes', async () => {
    const { path } = await start({ limits: { maxBytes: 2000 } })
    const { socket } = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n')
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()))
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\n${'x'.repeat(5000)}`)
    await closed
    const after = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n', /\n$/)
    expect(after.text).toMatch(/^HTTP\/1\.1 503 /)
    expect(after.text).toMatch(/as much through Fieldbook's proxy as it allows/)
  })

  it('keeps a connection that waits for the person past the idle time, and gives it the answer', async () => {
    const { path, policy } = await start({ mode: 'per-site', limits: { idleMs: 200 } })
    const answer = viaProxy(path, 'http://other.example/late')
    await new Promise((resolve) => setTimeout(resolve, 600))
    const question = policy.questions()[0]
    expect(question).toBeDefined()
    policy.answer(question?.id ?? '', true)
    expect((await answer).body).toBe('hello /late')
  })

  it('answers a client that ends its side once it has sent its request (HTTP/1.0, half closed)', async () => {
    const { path } = await start()
    const got = await new Promise<string>((resolve) => {
      const socket = connect({ path, allowHalfOpen: true })
      let text = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => (text += chunk))
      socket.on('close', () => resolve(text))
      socket.on('connect', () => socket.end('GET http://site.example/half HTTP/1.0\r\n\r\n'))
      setTimeout(() => socket.destroy(), 3000)
    })
    expect(got).toMatch(/^HTTP\/1\.1 200 OK/)
    expect(got).toContain('hello /half')
  })

  it('sends on a body in chunks, whatever the method, and a request after it on the same connection apart', async () => {
    const { path } = await start()
    const got = await raw(path, 'DELETE http://site.example/x HTTP/1.1\r\nHost: site.example\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n', /hello \/x/)
    expect(got.text).toContain('hello /x')
    expect(received).toMatchObject({ method: 'DELETE', url: '/x', body: 'hello' })
    got.socket.destroy()
  })

  it('lets twelve connections to one site at once all through, as npm opens them, in both modes', async () => {
    for (const mode of ['every-site', 'per-site'] as const) {
      const { path, policy } = await start({ mode })
      if (mode === 'per-site') {
        void (async () => {
          for (let round = 0; round < 200 && policies.includes(policy); round += 1) {
            for (const question of policy.questions()) policy.answer(question.id, true)
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
        })()
      }
      const replies = await Promise.all(Array.from({ length: 12 }, () => raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n')))
      expect(replies.map((reply) => reply.text.split(' ')[1]), mode).toEqual(new Array(12).fill('200'))
      for (const reply of replies) reply.socket.destroy()
    }
  })

  it('closes every open connection when it closes', async () => {
    const { path, proxy } = await start()
    const { socket } = await raw(path, 'CONNECT site.example:443 HTTP/1.1\r\n\r\n')
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()))
    await proxy.close()
    await closed
  })
})
