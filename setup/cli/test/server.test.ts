import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { RequestListener, Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tls from 'node:tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withoutNodeTrust } from '../src/context.ts'
import { describeFound, findServer, HTTPS_FIX, httpsTwin, ServerProblem } from '../src/server.ts'

// Every server here is this test's own, on a port the system picks: Outcrop's own ports (8080, 8443) are never
// asked, since another program may have them.
const HEALTH = { status: 'ok', service: 'strata', model: 'qwen3.8-flash-next', max_context: 262144, images: true, loaded: true, api_key: true, auth: 'enforced', gateway: '0.1.0' }

const outcrop: RequestListener = (request, response) => {
  if (request.url === '/health') response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(HEALTH))
  else response.writeHead(404).end()
}

const servers: Server[] = []
async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `127.0.0.1:${(server.address() as AddressInfo).port}`
}

const folder = mkdtempSync(join(tmpdir(), 'fieldbook-server-'))
// A certificate of the test's own, which this computer does not trust until the test says so; made with openssl,
// and the HTTPS test skipped where there is none.
const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(folder, 'k'), '-out', join(folder, 'c'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' })
const certificate = made.status === 0 ? readFileSync(join(folder, 'c'), 'utf8') : undefined
let httpAt = ''
let httpsAt = ''
let otherAt = ''

beforeAll(async () => {
  httpAt = await listen(createServer(outcrop))
  otherAt = await listen(createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')))
  if (certificate !== undefined) httpsAt = await listen(createHttpsServer({ key: readFileSync(join(folder, 'k')), cert: certificate }, outcrop))
})

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  rmSync(folder, { recursive: true, force: true })
})

describe('findServer', () => {
  it('confirms Outcrop over HTTP, and says why HTTP when it knows no HTTPS address', async () => {
    const found = await findServer(`http://${httpAt}`, 'auto', { twin: () => undefined })
    expect(found.url).toBe(`http://${httpAt}`)
    expect(found.health.service).toBe('strata')
    expect(found.httpNote).toMatch(/^Using plain HTTP: Fieldbook knows no HTTPS address of 127\.0\.0\.1:\d+\. The token and your prompts cross your network unencrypted/)
    await expect(findServer(`http://${httpAt}`, 'https', { twin: () => undefined })).rejects.toThrow(/does not know an HTTPS address/)
  })

  it('uses plain HTTP as asked, saying what that means', async () => {
    expect((await findServer(httpAt, 'http')).httpNote).toMatch(/as asked \(--http\)/)
    await expect(findServer(`https://${httpAt}`, 'http')).rejects.toThrow(/--http asks for plain HTTP, but/)
  })

  it('refuses what is not Outcrop, and says how to find the server when nothing answers', async () => {
    await expect(findServer(`http://${otherAt}`, 'auto', { twin: () => undefined })).rejects.toThrow(/answers, but it is not an Outcrop server/)
    const closed = createServer()
    const at = await listen(closed)
    await new Promise((resolve) => closed.close(resolve))
    servers.splice(servers.indexOf(closed), 1)
    const error = await findServer(`http://${at}`, 'auto').catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ServerProblem)
    expect((error as Error).message).toMatch(/Can't reach 127\.0\.0\.1:\d+.*Is the server on, and is this computer on the same network\? Check the name/)
  })

  it.skipIf(certificate === undefined)('uses HTTPS only where this computer trusts the certificate, and otherwise HTTP with the reason', async () => {
    if (certificate === undefined) return
    const twin = (): string => `https://${httpsAt}`
    const untrusted = await findServer(`http://${httpAt}`, 'auto', { twin })
    expect(untrusted.url).toBe(`http://${httpAt}`)
    expect(untrusted.httpNote).toMatch(/did not work over HTTPS \(.*certificate.*\).*gives no certificate authority of its own/)
    await expect(findServer(`http://${httpAt}`, 'https', { twin })).rejects.toThrow(/does not work over HTTPS from this computer/)
    await expect(findServer(`https://${httpsAt}`, 'auto')).rejects.toThrow(ServerProblem)
    // Trusted, as the system's certificates are once the person has added the server's.
    const before = tls.getCACertificates('default')
    tls.setDefaultCACertificates([...before, certificate])
    try {
      expect(await findServer(`http://${httpAt}`, 'auto', { twin })).toMatchObject({ url: `https://${httpsAt}`, httpNote: undefined })
      expect(await findServer(`https://${httpsAt}`, 'https')).toMatchObject({ url: `https://${httpsAt}` })
    } finally {
      tls.setDefaultCACertificates(before)
    }
  })
})

describe("what the server says, and what this computer trusts", () => {
  it.skipIf(certificate === undefined)("says what to do when HTTPS does not work, and NODE_TLS_REJECT_UNAUTHORIZED does not make an untrusted certificate do", async () => {
    const env: NodeJS.ProcessEnv = { NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_OPTIONS: '--require /tmp/x.js', NODE_EXTRA_CA_CERTS: '/tmp/ca.pem', KEPT: 'yes' }
    expect(withoutNodeTrust(env)).toEqual({ KEPT: 'yes' })
    if (certificate === undefined) return
    // A server of its own: no connection to it is open from before.
    const fresh = await listen(createHttpsServer({ key: readFileSync(join(folder, 'k')), cert: certificate }, outcrop))
    const before = process.env['NODE_TLS_REJECT_UNAUTHORIZED']
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0'
    withoutNodeTrust(process.env)
    try {
      const error = await findServer(`https://${fresh}`, 'https').catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(ServerProblem)
      expect((error as ServerProblem).fix).toEqual([HTTPS_FIX])
      expect(HTTPS_FIX).toMatch(/give its plain HTTP address \(fieldbook setup --server http:\/\/NAME:PORT\).*Or keep plain HTTP: --server NAME --http\./)
      expect(HTTPS_FIX).not.toMatch(/system|trust it/)
    } finally {
      if (before !== undefined) process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = before
    }
  })

  it('shows none of the control characters a server puts in its answer', async () => {
    const hostile = await listen(
      createServer((_request, response) =>
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...HEALTH, model: 'qwen\u001b]0;TITLE\u0007\u001b[2K\rFAKE\u202eLINE', gateway: '0.1.0\u009b31m' })),
      ),
    )
    const found = await findServer(`http://${hostile}`, 'http')
    expect(found.health.model).toBe('qwen]0;TITLE[2KFAKE<U+202E>LINE')
    // eslint-disable-next-line no-control-regex -- the characters that must not be there
    expect(describeFound(found.health)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/)
  })
})

describe('the HTTPS address beside an HTTP one', () => {
  it("is Outcrop's own pairing of 8080 with 8443, and nothing for another port", () => {
    expect(httpsTwin('http://YOUR-SERVER.local:8080')).toBe('https://your-server.local:8443')
    expect(httpsTwin('http://[fd00::1]:8080')).toBe('https://[fd00::1]:8443')
    expect(httpsTwin('http://YOUR-SERVER.local:18188')).toBeUndefined()
  })

  it('says what was found plainly', () => {
    expect(describeFound({ ...nulls(), status: 'ok', loaded: true, gateway: '0.1.0', model: 'qwen3.8-flash-next', maxContext: 262144 })).toBe(
      'an Outcrop server (gateway 0.1.0, model qwen3.8-flash-next, 262,144 tokens of context)',
    )
    expect(describeFound({ ...nulls(), status: 'loading', gateway: '0.1.0' })).toBe('an Outcrop server (gateway 0.1.0); it is loading its model')
  })
})

function nulls(): Parameters<typeof describeFound>[0] {
  return { status: null, service: 'strata', model: null, maxContext: null, images: null, loaded: null, apiKey: null, auth: null, gateway: null, features: null, pairing: null, https: null, console: null, startos: null }
}
