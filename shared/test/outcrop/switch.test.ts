// Asking the server to switch its model (Outcrop's docs/CHAT-API.md, "An app switches the model"): the 202, each
// refusal with its reason, and a server older than the call.
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, OutgoingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseHealth } from '../../src/outcrop/health.ts'
import { OutcropError } from '../../src/outcrop/http.ts'
import { canSwitch, requestSwitch } from '../../src/outcrop/switch.ts'

// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

interface Answer {
  readonly status: number
  readonly body: string
  readonly headers?: OutgoingHttpHeaders
}

let server: Server
let url = ''
let answer: () => Answer = () => ({ status: 404, body: '{"error":"not found"}' })
const seen: { method: string; path: string; headers: IncomingHttpHeaders; body: string }[] = []

beforeEach(async () => {
  seen.length = 0
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      seen.push({ method: request.method ?? '', path: request.url ?? '', headers: request.headers, body })
      const { status, body: text, headers } = answer()
      response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(text)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

const refusal = (status: number, reason: string, message: string, more: Record<string, unknown> = {}): Answer => ({
  status,
  body: JSON.stringify({ error: { message, type: 'invalid_request_error', code: 'switch_refused' }, outcrop: { reason, ...more } }),
})

describe('requestSwitch', () => {
  it('posts the preset with the token in the Authorization header only, and reads the 202', async () => {
    answer = () => ({ status: 202, body: JSON.stringify({ switch: { to: 'dense', from: 'speed', started_at: 1794019006.2, estimate_s: 27.5 }, request: { id: 12, state: 'waiting' } }) })
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toEqual({ kind: 'started', to: 'dense', from: 'speed', startedAt: 1794019006.2, estimateS: 27.5, requestId: 12 })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/outcrop/switch', body: '{"preset":"dense"}' })
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen[0]?.headers['content-type']).toBe('application/json')
  })

  it('takes a 202 as started whatever its body: the status says the rest', async () => {
    for (const body of ['"started"', '{}', '']) {
      answer = () => ({ status: 202, body })
      await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toEqual({ kind: 'started', to: null, from: null, startedAt: null, estimateS: null, requestId: null })
    }
  })

  it('reads a 202 without an estimate (the first switch to that preset)', async () => {
    answer = () => ({ status: 202, body: JSON.stringify({ switch: { to: 'dense', from: 'speed', started_at: 1, estimate_s: null }, request: { id: 1, state: 'waiting' } }) })
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toMatchObject({ kind: 'started', estimateS: null })
  })

  it.each([
    [403, 'scope'],
    [403, 'disabled'],
    [400, 'unknown'],
    [409, 'same'],
    [409, 'not_downloaded'],
    [409, 'boot_only'],
    [409, 'switching'],
    [409, 'not_ready'],
    [409, 'busy'],
  ])('reads a %i refusal: %s', async (status, reason) => {
    answer = () => refusal(status, reason, `refused: ${reason}`)
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toEqual({ kind: 'refused', status, reason, message: `refused: ${reason}`, othersLastAt: null, retryAt: null, retryAfterS: null })
  })

  it('says when someone else used the server, and when the window clears', async () => {
    answer = () => refusal(409, 'others_recent', 'someone else used this server 2 minutes ago', { others_last_at: 1794018880.3, retry_at: 1794019180.3 })
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toMatchObject({ kind: 'refused', reason: 'others_recent', othersLastAt: 1794018880.3, retryAt: 1794019180.3 })
  })

  it('keeps Retry-After from a 429 and a 503', async () => {
    answer = () => ({ ...refusal(429, 'rate', 'one switch a minute'), headers: { 'retry-after': '42' } })
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toMatchObject({ kind: 'refused', status: 429, reason: 'rate', retryAfterS: 42 })
    answer = () => ({ ...refusal(503, 'unavailable', 'cannot write its database'), headers: { 'retry-after': '5' } })
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toMatchObject({ kind: 'refused', status: 503, reason: 'unavailable', retryAfterS: 5 })
  })

  it('takes a 404 as a server older than the call', async () => {
    answer = () => ({ status: 404, body: '{"error":{"message":"not found"}}' })
    await expect(requestSwitch(url, TOKEN, 'dense')).resolves.toEqual({ kind: 'not-offered' })
  })

  it('throws for a 401 and for answers that are neither a switch nor a refusal, never with the token in them', async () => {
    for (const [status, body, code] of [
      [401, JSON.stringify({ error: `bad ${TOKEN}` }), 'unauthorized'],
      [500, 'oops', 'http'],
      [200, '{}', 'http'],
    ] as const) {
      answer = () => ({ status, body })
      const error = await requestSwitch(url, TOKEN, 'dense').then(
        () => undefined,
        (thrown: unknown) => thrown,
      )
      expect(error).toBeInstanceOf(OutcropError)
      expect((error as OutcropError).code).toBe(code)
      expect(`${(error as Error).message} ${inspect(error)}`).not.toContain(TOKEN)
    }
  })

  it('refuses to send a token no token could be', async () => {
    await expect(requestSwitch(url, 'has space', 'dense')).rejects.toMatchObject({ code: 'bad-token' })
    expect(seen).toHaveLength(0)
  })
})

describe('canSwitch', () => {
  it("is true only where /health lists 'switch'", () => {
    expect(canSwitch(parseHealth({ status: 'ok', features: ['status', 'switch'] }))).toBe(true)
    expect(canSwitch(parseHealth({ status: 'ok', features: ['status'] }))).toBe(false)
    expect(canSwitch(parseHealth({ status: 'ok' }))).toBe(false)
    expect(canSwitch(undefined)).toBe(false)
  })
})
