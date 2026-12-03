import { createServer } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseHealth } from '../../src/outcrop/health.ts'
import { OutcropError } from '../../src/outcrop/http.ts'
import { canRevokeItself, checkToken, revokeToken } from '../../src/outcrop/token.ts'

// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

interface Answer {
  readonly status: number
  readonly body: string
}

let server: Server
let url = ''
let answer: (method: string, path: string) => Answer = () => ({ status: 404, body: 'not found' })
const seen: { method: string; path: string; headers: IncomingHttpHeaders }[] = []

beforeEach(async () => {
  seen.length = 0
  server = createServer((request, response) => {
    seen.push({ method: request.method ?? '', path: request.url ?? '', headers: request.headers })
    const { status, body } = answer(request.method ?? '', request.url ?? '')
    response.writeHead(status, { 'content-type': 'application/json' }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
})

/** Every message an error could carry, as text: the token must be in none. */
async function failure(pending: Promise<unknown>): Promise<OutcropError> {
  const error = await pending.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(OutcropError)
  expect(String((error as Error).message)).not.toContain(TOKEN)
  return error as OutcropError
}

describe('checkToken', () => {
  it('asks /v1/models with the token in the Authorization header only, and lists the models', async () => {
    answer = () => ({ status: 200, body: JSON.stringify({ object: 'list', data: [{ id: 'qwen3.8-flash-next' }, { id: 'qwen3.8-flash-next:speed' }, { nope: 1 }] }) })
    expect(await checkToken(`${url}`, TOKEN)).toEqual({ models: ['qwen3.8-flash-next', 'qwen3.8-flash-next:speed'] })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/v1/models' })
    expect(seen[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`)
  })

  it.each([
    [401, 'unauthorized', /does not accept this token/],
    [403, 'forbidden', /from this address/],
    [500, 'http', /HTTP 500/],
  ])('turns HTTP %i into %s, and never quotes the token', async (status, code, message) => {
    answer = () => ({ status, body: JSON.stringify({ error: { message: `bad key ${TOKEN}` } }) })
    const error = await failure(checkToken(url, TOKEN))
    expect(error.code).toBe(code)
    expect(error.message).toMatch(message)
  })

  it('refuses to send what cannot be a token, and says so without quoting it', async () => {
    const error = await failure(checkToken(url, 'two words'))
    expect(error.code).toBe('bad-token')
    expect(seen).toHaveLength(0)
  })

  it('says the server cannot be reached, without the token', async () => {
    await new Promise((resolve) => server.close(resolve))
    const error = await failure(checkToken(url, TOKEN, { timeoutMs: 2000 }))
    expect(error.code).toBe('unreachable')
    server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })
})

describe('revokeToken', () => {
  it('sends DELETE /v1/outcrop/token with the token, and returns its name', async () => {
    answer = () => ({ status: 200, body: JSON.stringify({ revoked: true, name: 'your-laptop' }) })
    expect(await revokeToken(url, TOKEN)).toEqual({ name: 'your-laptop' })
    expect(seen[0]).toMatchObject({ method: 'DELETE', path: '/v1/outcrop/token' })
    expect(seen[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`)
  })

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'http'],
    [503, 'http'],
  ])('fails on HTTP %i (%s), without the token in the message', async (status, code) => {
    answer = () => ({ status, body: '{}' })
    expect((await failure(revokeToken(url, TOKEN))).code).toBe(code)
  })

  it('fails when the server does not say that it revoked the token', async () => {
    answer = () => ({ status: 200, body: JSON.stringify({ revoked: false }) })
    expect((await failure(revokeToken(url, TOKEN))).code).toBe('invalid-answer')
  })
})

describe('canRevokeItself', () => {
  it('is true only where /health lists self-revoke', () => {
    expect(canRevokeItself(parseHealth({ service: 'strata', features: ['status', 'self-revoke'] }))).toBe(true)
    expect(canRevokeItself(parseHealth({ service: 'strata', features: ['status'] }))).toBe(false)
    // Outcrop 0.1.0 lists no features at all.
    expect(canRevokeItself(parseHealth({ service: 'strata', gateway: '0.1.0' }))).toBe(false)
  })
})
