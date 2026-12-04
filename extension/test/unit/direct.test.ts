// The monitor's requests go straight to the server: a small HTTP/1.1 client on node:net and node:tls, which VS Code's
// proxy support does not patch. Asked here of a server on this computer's loopback.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getHealth, OutcropError } from '@fieldbook/shared'
import { directFetch, parseAnswer } from '../../src/host/outcrop/direct.ts'

let server: Server
let origin = ''
const seen: { url: string | undefined; headers: IncomingMessage['headers'] }[] = []
const sockets = new Set<Socket>()

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    seen.push({ url: request.url, headers: request.headers })
    switch (request.url) {
      case '/health':
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', service: 'strata', features: ['status'] }))
        return
      case '/chunked':
        response.writeHead(200, { 'content-type': 'application/json' })
        response.write('{"a":')
        setTimeout(() => response.end('"b"}'), 20)
        return
      case '/moved':
        response.writeHead(302, { location: 'http://elsewhere.example/' }).end()
        return
      case '/slow':
        return
      case '/big':
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', service: 'strata', pad: ' '.repeat(200 * 1024) }))
        return
      case '/v1/outcrop/token':
        response.writeHead(request.method === 'DELETE' ? 200 : 405, { 'content-type': 'application/json' }).end('{}')
        return
      default:
        response.writeHead(404).end('not here')
    }
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  for (const socket of sockets) socket.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const init = (headers: Record<string, string> = {}, signal = AbortSignal.timeout(5000)) => ({ headers, signal, redirect: 'error' as const })

describe('asking the server directly', () => {
  it('gets an answer and its status, with the headers asked for, and nothing of the global fetch', async () => {
    const original = globalThis.fetch
    globalThis.fetch = () => Promise.reject(new Error('the global fetch (VS Code patches it to use its proxy) was used'))
    try {
      const health = await getHealth(origin, { fetch: directFetch })
      expect(health).toMatchObject({ status: 'ok', service: 'strata', features: ['status'] })
    } finally {
      globalThis.fetch = original
    }
    const response = await directFetch(new URL('/health', origin), init({ authorization: 'Bearer abc' }))
    expect(response.status).toBe(200)
    expect(seen.at(-1)).toMatchObject({ url: '/health', headers: { authorization: 'Bearer abc', host: new URL(origin).host, connection: 'close' } })
    expect((await directFetch(new URL('/nothing', origin), init())).status).toBe(404)
  })

  it('reads a chunked answer whole', async () => {
    const response = await directFetch(new URL('/chunked', origin), init())
    expect(await response.text()).toBe('{"a":"b"}')
  })

  it('follows no redirect, sends no header with a line break, and stops when asked', async () => {
    await expect(directFetch(new URL('/moved', origin), init())).rejects.toThrow(/redirect \(HTTP 302\)/)
    await expect(directFetch(new URL('/health', origin), init({ authorization: 'Bearer a\r\nX-Evil: 1' }))).rejects.toThrow(/line break/)
    const stop = new AbortController()
    const pending = directFetch(new URL('/slow', origin), init({}, stop.signal))
    setTimeout(() => stop.abort(), 50)
    await expect(pending).rejects.toThrow()
    await expect(directFetch(new URL('ftp://127.0.0.1/'), init())).rejects.toThrow(/only http and https/)
  })

  it("sends the shared client's method, and stops reading past its limit, which the shared client then refuses", async () => {
    expect((await directFetch(new URL('/v1/outcrop/token', origin), { ...init(), method: 'DELETE' })).status).toBe(200)
    expect(seen.at(-1)).toMatchObject({ url: '/v1/outcrop/token' })
    expect((await directFetch(new URL('/v1/outcrop/token', origin), init())).status).toBe(405)
    const big = await directFetch(new URL('/big', origin), { ...init(), maxBytes: 64 * 1024 })
    expect(big.tooLarge).toBe(true)
    expect((await directFetch(new URL('/big', origin), { ...init(), maxBytes: 1024 * 1024 })).tooLarge).toBeUndefined()
    // /health's limit is 64 KiB: the shared client gives it to directFetch, and says the answer is too large.
    const original = globalThis.fetch
    globalThis.fetch = () => Promise.reject(new Error('the global fetch was used'))
    try {
      const error = await getHealth(`${origin}/big-health`, { fetch: (url, options) => directFetch(new URL('/big', url), options) }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(OutcropError)
      expect(error).toMatchObject({ code: 'invalid-answer' })
      expect((error as Error).message).toContain('more than 64 KiB')
    } finally {
      globalThis.fetch = original
    }
  })

  it('knows when an answer is whole', () => {
    expect(parseAnswer(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhel'))).toBeUndefined()
    expect(parseAnswer(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello'))).toEqual({ status: 200, body: 'hello' })
    expect(parseAnswer(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n'))).toBeUndefined()
    expect(parseAnswer(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n1;x=y\r\n!\r\n0\r\n\r\n'))).toEqual({ status: 200, body: 'hi!' })
    expect(parseAnswer(Buffer.from('HTTP/1.1 200 OK\r\n\r\nuntil the end'))).toBeUndefined()
    expect(parseAnswer(Buffer.from('HTTP/1.1 200 OK\r\n\r\nuntil the end'), true)).toEqual({ status: 200, body: 'until the end' })
    expect(() => parseAnswer(Buffer.from('SSH-2.0-OpenSSH\r\n\r\n'))).toThrow('The server did not answer in HTTP.')
  })
})

describe("the server's own certificate authority", () => {
  const hasOpenssl = spawnSync('openssl', ['version']).status === 0

  it.skipIf(!hasOpenssl)('is trusted for the request that carries it, with the system\'s own, and a POST carries its body', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'fieldbook-direct-'))
    const at = (name: string): string => join(folder, name)
    const openssl = (...args: string[]): void => {
      const made = spawnSync('openssl', args, { encoding: 'utf8' })
      if (made.status !== 0) throw new Error(made.stderr)
    }
    openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '2', '-subj', '/CN=throwaway authority', '-addext', 'basicConstraints=critical,CA:TRUE')
    openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('server.key'), '-out', at('server.csr'), '-subj', '/CN=127.0.0.1')
    writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n')
    openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('server.pem'), '-days', '1', '-extfile', at('san.cnf'))
    let body = ''
    const secure = createHttpsServer({ key: readFileSync(at('server.key')), cert: readFileSync(at('server.pem')) }, (request, response) => {
      body = ''
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      request.on('end', () => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', service: 'strata' })))
    })
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve))
    const https = `https://127.0.0.1:${(secure.address() as AddressInfo).port}`
    try {
      const ca = readFileSync(at('ca.pem'), 'utf8')
      await expect(directFetch(new URL('/health', https), init())).rejects.toThrow(/certificate/)
      expect((await directFetch(new URL('/health', https), { ...init(), ca })).status).toBe(200)
      // Through the shared client, which gives it only for the origin it is trusted for.
      expect((await getHealth(https, { fetch: directFetch, trust: { origin: https, ca } })).service).toBe('strata')
      await expect(getHealth(https, { fetch: directFetch, trust: { origin: 'https://127.0.0.1:1', ca } })).rejects.toMatchObject({ code: 'certificate' })
      expect((await directFetch(new URL('/v1/outcrop/pair', https), { ...init({ 'content-type': 'application/json' }), method: 'POST', body: '{"name":"x"}', ca })).status).toBe(200)
      expect(body).toBe('{"name":"x"}')
    } finally {
      secure.closeAllConnections()
      await new Promise((resolve) => secure.close(resolve))
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
