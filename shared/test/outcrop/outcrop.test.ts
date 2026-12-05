import { createServer } from 'node:http'
import type { IncomingHttpHeaders, OutgoingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getHealth, parseHealth } from '../../src/outcrop/health.ts'
import { OutcropError } from '../../src/outcrop/http.ts'
import { getStatus, parseStatus } from '../../src/outcrop/status.ts'

// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

/** What Outcrop's dev stack answers on /health today (gateway 0.1.0): no `features` yet. */
const DEV_STACK_HEALTH = {
  status: 'ok',
  service: 'strata',
  model: 'qwen3.8-flash-next',
  max_context: 262144,
  images: true,
  image_generation: false,
  loaded: true,
  api_key: true,
  auth: 'enforced',
  open_until: null,
  gateway: '0.1.0',
}

/** The status answer as PLAN §5.1 describes it. */
const FULL_STATUS = {
  server: { version: '0.1.0', features: ['status', 'self-revoke'] },
  engine: { state: 'ready', reason: '', since: 1794019006.2, preset: 'speed', model: 'qwen3.8-flash-next', context: 262144, images: true, kind: 'strata' },
  speed: { reads_tok_s: 198, writes_tok_s: 44 },
  conversations: { at_once: 1, kept_ready: 1, cache: { slots: 2, parked: 1, budget_mib: 4096 }, recent: { yours: 1, others: 0, window_s: 300 } },
  queue: { running: 1, waiting: 0 },
  presets: [
    { name: 'speed', model: 'qwen3.8-flash-next:speed', context: 262144, running: true, default: true, at_once: 1 },
    { name: 'balanced', model: 'qwen3.8-flash-next:balanced', context: 131072, running: false, default: false, at_once: 1 },
  ],
  you: {
    token: { id: 'Ab12Cd34', name: 'your-laptop', scopes: ['inference'], expires_at: null, networks: ['192.0.2.0/24'], rpm: null, concurrency: null },
    requests: [
      { rid: 'req_1', conversation: 'session-5af7', phase: 'reading', ahead: 0, started_at: 1794019001.4, held_ms: 0, reading_for_s: 16.5, prompt_tokens: 12200, prompt_read: null, written: 0 },
    ],
  },
  web: { enabled: false },
}

interface Answer {
  status: number
  body: string | Buffer
  headers?: OutgoingHttpHeaders
}

let server: Server
let url = ''
let answer: (path: string) => Answer = () => ({ status: 404, body: 'not found' })
const seen: { path: string; headers: IncomingHttpHeaders }[] = []

beforeEach(async () => {
  seen.length = 0
  server = createServer((request, response) => {
    seen.push({ path: request.url ?? '', headers: request.headers })
    const { status, body, headers } = answer(request.url ?? '')
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

async function failure(action: () => Promise<unknown>): Promise<OutcropError> {
  try {
    await action()
  } catch (error) {
    expect(error).toBeInstanceOf(OutcropError)
    return error as OutcropError
  }
  throw new Error('expected an OutcropError, and nothing was thrown')
}

describe('getHealth', () => {
  it("reads the dev stack's answer, with no features on a server that has none", async () => {
    answer = () => ({ status: 200, body: JSON.stringify(DEV_STACK_HEALTH) })
    await expect(getHealth(url)).resolves.toEqual({
      status: 'ok',
      service: 'strata',
      model: 'qwen3.8-flash-next',
      maxContext: 262144,
      images: true,
      loaded: true,
      apiKey: true,
      auth: 'enforced',
      gateway: '0.1.0',
      features: null,
      pairing: null,
      https: null,
      console: null,
      startos: null,
    })
    expect(seen[0]?.path).toBe('/health')
    expect(seen[0]?.headers.authorization).toBeUndefined()
  })

  it('reads the newer fields, and makes anything of the wrong type null', () => {
    expect(parseHealth({ ...DEV_STACK_HEALTH, features: ['status', 7, 'pairing'], pairing: 'open' })).toMatchObject({ features: ['status', 'pairing'], pairing: 'open' })
    // HTTPS: its port, and whether the server gives its authority; no fingerprint, which /health does not carry.
    expect(parseHealth({ https: { port: 8443, ca: '/v1/outcrop/ca.crt' } }).https).toEqual({ port: 8443, ca: true })
    expect(parseHealth({ https: { port: 8443 } }).https).toEqual({ port: 8443, ca: false })
    for (const https of [null, { port: 0 }, { port: 70000 }, { port: '8443' }, 'yes']) expect(parseHealth({ https }).https).toBeNull()
    // The console's and StartOS's addresses, as sent: a client checks them against its server before it opens one.
    expect(parseHealth({ console: 'https://server.example/', startos: 'https://box.example/' })).toMatchObject({ console: 'https://server.example/', startos: 'https://box.example/' })
    expect(parseHealth({ console: 7, startos: { url: 'x' } })).toMatchObject({ console: null, startos: null })
    expect(parseHealth({ status: 3, loaded: 'yes', max_context: -1, features: 'status' })).toEqual({
      status: null,
      service: null,
      model: null,
      maxContext: null,
      images: null,
      loaded: null,
      apiKey: null,
      auth: null,
      gateway: null,
      features: null,
      pairing: null,
      https: null,
      console: null,
      startos: null,
    })
  })

  it('works with the address as config.json has it, with or without a trailing slash', async () => {
    answer = () => ({ status: 200, body: JSON.stringify({ status: 'loading' }) })
    await expect(getHealth(`${url}/`)).resolves.toMatchObject({ status: 'loading' })
  })

  it.each([
    [{ status: 500, body: 'oops' }, 'http'],
    [{ status: 200, body: 'not json' }, 'invalid-answer'],
    [{ status: 200, body: '[1,2]' }, 'invalid-answer'],
  ])('fails plainly on %j', async (reply, code) => {
    answer = () => reply
    expect((await failure(() => getHealth(url))).code).toBe(code)
  })

  it('says when nothing answers, and when the server is too slow', async () => {
    const gone = url
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    expect((await failure(() => getHealth(gone, { timeoutMs: 2000 }))).code).toBe('unreachable')
    server = createServer(() => undefined)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    expect((await failure(() => getHealth(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { timeoutMs: 100 }))).code).toBe('timeout')
  })

  it.each(['ftp://server', 'http://me:pw@server:8080', 'not a url'])('refuses the address %j', async (address) => {
    expect((await failure(() => getHealth(address))).code).toBe('bad-address')
  })
})

describe('getStatus', () => {
  it('sends the token in the Authorization header and nowhere else, and reads the answer', async () => {
    answer = () => ({ status: 200, body: JSON.stringify(FULL_STATUS) })
    const status = await getStatus(url, TOKEN)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.path).toBe('/v1/outcrop/status')
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`)
    const elsewhere = Object.entries(seen[0]?.headers ?? {}).filter(([name, value]) => name !== 'authorization' && String(value).includes(TOKEN))
    expect(elsewhere).toEqual([])
    expect(status).toEqual({
      server: { version: '0.1.0', features: ['status', 'self-revoke'] },
      engine: { state: 'ready', reason: '', since: 1794019006.2, preset: 'speed', model: 'qwen3.8-flash-next', context: 262144, images: true, kind: 'strata' },
      speed: { readsTokS: 198, writesTokS: 44 },
      conversations: { atOnce: 1, keptReady: 1, cache: { slots: 2, parked: 1, budgetMib: 4096 }, recent: { yours: 1, others: 0, windowS: 300 } },
      queue: { running: 1, waiting: 0 },
      presets: [
        { name: 'speed', model: 'qwen3.8-flash-next:speed', context: 262144, running: true, isDefault: true, atOnce: 1 },
        { name: 'balanced', model: 'qwen3.8-flash-next:balanced', context: 131072, running: false, isDefault: false, atOnce: 1 },
      ],
      you: {
        token: { id: 'Ab12Cd34', name: 'your-laptop', scopes: ['inference'], expiresAt: null, networks: ['192.0.2.0/24'], rpm: null, concurrency: null },
        requests: [
          {
            rid: 'req_1',
            conversation: 'session-5af7',
            phase: 'reading',
            ahead: 0,
            startedAt: 1794019001.4,
            heldMs: 0,
            readingForS: 16.5,
            promptTokens: 12200,
            promptRead: null,
            written: 0,
          },
        ],
      },
      web: { enabled: false },
    })
  })

  it('is null on a server without the endpoint: one that answers 404, or one whose features leave it out', async () => {
    answer = () => ({ status: 404, body: '{"error":"not found"}' })
    await expect(getStatus(url, TOKEN)).resolves.toBeNull()
    expect(seen).toHaveLength(1)
    const health = parseHealth({ ...DEV_STACK_HEALTH, features: ['self-revoke'] })
    await expect(getStatus(url, TOKEN, { health })).resolves.toBeNull()
    expect(seen).toHaveLength(1)
  })

  it('asks a server whose features include status, and one too old to list features', async () => {
    answer = () => ({ status: 200, body: JSON.stringify(FULL_STATUS) })
    await getStatus(url, TOKEN, { health: parseHealth({ ...DEV_STACK_HEALTH, features: ['status'] }) })
    await getStatus(url, TOKEN, { health: parseHealth(DEV_STACK_HEALTH) })
    expect(seen).toHaveLength(2)
  })

  it('makes every missing or mistyped field null, and keeps the rest', () => {
    const status = parseStatus({
      conversations: { at_once: '1', kept_ready: 2.5, cache: 'none', recent: { yours: 1 } },
      queue: { running: -1, waiting: 0 },
      presets: [{ name: 'speed', at_once: 1 }, 'not a preset'],
      you: { token: { scopes: ['inference', 3], concurrency: 2 }, requests: 'none' },
      web: [],
    })
    expect(status.conversations).toEqual({ atOnce: null, keptReady: null, cache: { slots: null, parked: null, budgetMib: null }, recent: { yours: 1, others: null, windowS: null } })
    expect(status.queue).toEqual({ running: null, waiting: 0 })
    expect(status.presets).toEqual([{ name: 'speed', model: null, context: null, running: null, isDefault: null, atOnce: 1 }])
    expect(status.you.token).toMatchObject({ scopes: ['inference'], concurrency: 2, id: null })
    expect(status.you.requests).toBeNull()
    expect(status.web.enabled).toBeNull()
    expect(status.engine.state).toBeNull()
    expect(parseStatus('garbage').server).toEqual({ version: null, features: null })
  })

  it.each([
    [401, 'unauthorized', 'no longer accepts'],
    [403, 'forbidden', 'from this address'],
    [500, 'http', 'HTTP 500'],
  ])('says plainly when the server answers %i', async (status, code, words) => {
    answer = () => ({ status, body: JSON.stringify({ error: `bad token ${TOKEN}` }) })
    const error = await failure(() => getStatus(url, TOKEN))
    expect(error.code).toBe(code)
    expect(error.message).toContain(words)
    expect(`${error.message} ${inspect(error)}`).not.toContain(TOKEN)
  })

  it('never puts the token in an error, even one from the network', async () => {
    const gone = url
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    const error = await failure(() => getStatus(gone, TOKEN, { timeoutMs: 2000 }))
    expect(error.code).toBe('unreachable')
    expect(`${error.message} ${error.stack} ${inspect(error)}`).not.toContain(TOKEN)
    server = createServer(() => undefined)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })

  it.each(['', 'has space', 'line\nbreak'])('refuses to send a token that cannot be one (%j)', async (token) => {
    const error = await failure(() => getStatus(url, token))
    expect(error.code).toBe('bad-token')
    expect(seen).toHaveLength(0)
  })
})

describe('what a server sends, bounded', () => {
  const MiB = 1024 * 1024

  it('stops reading a /health answer larger than 64 KiB', async () => {
    answer = () => ({ status: 200, body: JSON.stringify(DEV_STACK_HEALTH) + ' '.repeat(64 * 1024) })
    const error = await failure(() => getHealth(url))
    expect(error.code).toBe('invalid-answer')
    expect(error.message).toBe(`${new URL(url).host} answered /health with more than 64 KiB, which no Outcrop server sends, so Fieldbook stopped reading.`)
  })

  it('counts an answer by its size once decompressed, not on the wire', async () => {
    // 2 KB on the wire.
    const bomb = gzipSync(Buffer.from(`{"status":"ok",${' '.repeat(2 * MiB)}"service":"strata"}`))
    answer = () => ({ status: 200, body: bomb, headers: { 'content-encoding': 'gzip' } })
    expect((await failure(() => getHealth(url))).code).toBe('invalid-answer')
    answer = () => ({ status: 200, body: gzipSync(JSON.stringify(DEV_STACK_HEALTH)), headers: { 'content-encoding': 'gzip' } })
    await expect(getHealth(url)).resolves.toMatchObject({ service: 'strata' })
  })

  it('reads a status answer of up to 1 MiB', async () => {
    const full = JSON.stringify(FULL_STATUS)
    answer = () => ({ status: 200, body: full + ' '.repeat(MiB - full.length) })
    await expect(getStatus(url, TOKEN)).resolves.toMatchObject({ engine: { preset: 'speed' } })
    answer = () => ({ status: 200, body: full + ' '.repeat(MiB - full.length + 1) })
    const error = await failure(() => getStatus(url, TOKEN))
    expect(error.code).toBe('invalid-answer')
    expect(error.message).toContain('more than 1 MiB')
  })

  it('holds a fetch given in its place to the same limits, and tells it the method and the limit', async () => {
    const asked: { method: string; maxBytes: number }[] = []
    const textOnly = (body: string) => async (_url: URL, init: { method: string; maxBytes: number }) => {
      asked.push({ method: init.method, maxBytes: init.maxBytes })
      return { status: 200, text: () => Promise.resolve(body) }
    }
    await expect(getHealth(url, { fetch: textOnly(JSON.stringify(DEV_STACK_HEALTH)) })).resolves.toMatchObject({ service: 'strata' })
    expect(asked).toEqual([{ method: 'GET', maxBytes: 64 * 1024 }])
    const tooLong = await failure(() => getHealth(url, { fetch: textOnly(JSON.stringify(DEV_STACK_HEALTH) + ' '.repeat(64 * 1024)) }))
    expect(tooLong.code).toBe('invalid-answer')
    expect(tooLong.message).toContain('more than 64 KiB')
    const stopped = await failure(() => getHealth(url, { fetch: () => Promise.resolve({ status: 200, tooLarge: true, text: () => Promise.resolve('') }) }))
    expect(stopped.code).toBe('invalid-answer')
    // One that gives the body as it streams is read only as far as the limit.
    answer = () => ({ status: 200, body: JSON.stringify(DEV_STACK_HEALTH) + ' '.repeat(64 * 1024) })
    const streamed = await failure(() => getHealth(url, { fetch: (address, init) => fetch(address, init) }))
    expect(streamed.code).toBe('invalid-answer')
  })

  it('keeps the first 2,000 characters of a message', () => {
    const error = new OutcropError('http', `${'x'.repeat(5000)} ${TOKEN}`)
    expect(error.message).toBe(`${'x'.repeat(2000)}… [${5001 + TOKEN.length - 2000} more characters left out]`)
  })
})
