import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer as createNetServer } from 'node:net'
import { inspect } from 'node:util'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GatewayClient, MAX_ANSWER_BYTES, MAX_SOCKET_MESSAGE_BYTES } from '../../src/gateway/client.ts'
import type { StreamHandlers } from '../../src/gateway/client.ts'
import { GatewayError } from '../../src/gateway/errors.ts'
import type { Interaction, SessionNotice } from '../../src/gateway/wire.ts'
import { eventually, FAKE_COOKIE, FAKE_TOKEN, FakeGateway } from './fake-gateway.ts'

let gateway: FakeGateway
beforeEach(async () => {
  gateway = await FakeGateway.start()
})
afterEach(async () => {
  await gateway.close()
})

async function failure(action: () => Promise<unknown>): Promise<GatewayError> {
  try {
    await action()
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError)
    return error as GatewayError
  }
  throw new Error('expected a GatewayError, and nothing was thrown')
}

/** Nothing secret in what a caller could print. */
function expectNoSecret(value: unknown): void {
  const shown = `${inspect(value, { depth: 8, showHidden: true })} ${JSON.stringify(value)} ${value instanceof Error ? value.stack : ''}`
  expect(shown).not.toContain(FAKE_TOKEN)
  expect(shown).not.toContain('TESTTEST-cookie-payload')
  expect(shown).not.toContain('TESTTEST-signature')
}

/** A stream's deliveries, in order. */
function recorder(): StreamHandlers & { log: unknown[] } {
  const log: unknown[] = []
  return {
    log,
    onItem: (value) => log.push(['item', value]),
    onEnd: () => log.push(['end']),
    onError: (error) => log.push(['error', error.code]),
  }
}

describe('signing in', () => {
  it('exchanges the launch URL for a cookie, without following the redirect', async () => {
    const client = await GatewayClient.signIn(gateway.launchUrl)
    expect(client.origin).toBe(gateway.origin)
    gateway.rpc = () => ({ value: 'ok' })
    await client.rpc('session/list', { _request: {} })
    expect(gateway.calls[0]?.headers.cookie).toBe(FAKE_COOKIE)
  })

  it('keeps the cookie where neither JSON nor the inspector shows it', async () => {
    const client = await GatewayClient.signIn(gateway.launchUrl)
    expectNoSecret(client)
    expect(Object.keys(client)).not.toContain('cookie')
  })

  it('reports a refused sign-in without the token', async () => {
    const error = await failure(() => GatewayClient.signIn(`${gateway.origin}/?token=TESTTEST-wrong-token-value`))
    expect(error.code).toBe('client/sign-in-refused')
    expect(error.message).toContain('HTTP 401')
    expect(error.message).not.toContain('TESTTEST-wrong-token-value')
  })

  it.each([
    ['another computer', `http://192.0.2.10:8080/?token=${FAKE_TOKEN}`],
    ['https', `https://127.0.0.1:8080/?token=${FAKE_TOKEN}`],
    ['a user name', `http://me@127.0.0.1:8080/?token=${FAKE_TOKEN}`],
    ['no token', 'http://127.0.0.1:8080/'],
    ['two tokens', `http://127.0.0.1:8080/?token=${FAKE_TOKEN}&token=x`],
    ['not a URL', `127.0.0.1:8080/?token=${FAKE_TOKEN} with spaces`],
  ])('refuses a launch URL with %s, and does not repeat it', async (_case, url) => {
    const error = await failure(() => GatewayClient.signIn(url))
    expect(error.code).toBe('client/bad-launch-url')
    expectNoSecret(error)
  })

  it('reports an agent that is not there without the token', async () => {
    const origin = gateway.origin
    await gateway.close()
    const error = await failure(() => GatewayClient.signIn(`${origin}/?token=${FAKE_TOKEN}`, { timeoutMs: 2000 }))
    expect(error.code).toBe('client/unreachable')
    expectNoSecret(error)
    gateway = await FakeGateway.start()
  })
})

describe('calls', () => {
  let client: GatewayClient
  beforeEach(async () => {
    client = await GatewayClient.signIn(gateway.launchUrl)
  })
  afterEach(() => {
    client.close()
  })

  it("sends dsh's envelope and returns the result's value", async () => {
    gateway.rpc = () => ({ value: { sessionId: 'session-1' } })
    await expect(client.rpc('session/create', { request: { cwd: '/home/you/project' } })).resolves.toEqual({ sessionId: 'session-1' })
    const call = gateway.calls[0]
    expect(call?.method).toBe('session/create')
    expect(call?.headers['content-type']).toBe('application/json')
    expect(call?.envelope).toEqual({
      type: 'client-request',
      rpcId: expect.any(String),
      method: 'session/create',
      payload: { args: { request: { cwd: '/home/you/project' } } },
    })
  })

  it('gives each call its own rpcId', async () => {
    await client.rpc('session/list', { _request: {} })
    await client.rpc('session/list', { _request: {} })
    expect(gateway.calls[0]?.envelope['rpcId']).not.toBe(gateway.calls[1]?.envelope['rpcId'])
  })

  it('returns undefined for a method that returns nothing', async () => {
    gateway.rpc = () => ({})
    await expect(client.rpc('$events/result', {})).resolves.toBeUndefined()
  })

  it("throws dsh's own code, message and details when dsh refuses", async () => {
    gateway.rpc = () => ({ error: { code: 'session/conflict', message: 'the folder differs', details: { sessionId: 'session-1' } } })
    const error = await failure(() => client.rpc('session/create', { request: {} }))
    expect(error.code).toBe('session/conflict')
    expect(error.message).toBe('session/create: the folder differs')
    expect(error.details).toEqual({ sessionId: 'session-1' })
  })

  it('redacts a token that appears in what dsh says', async () => {
    gateway.rpc = () => ({ error: { code: 'gateway/internal', message: `could not open http://127.0.0.1:1/?token=${FAKE_TOKEN}` } })
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    expect(error.message).toContain('token=<hidden>')
    expectNoSecret(error)
  })

  it.each([
    [{ status: 401, body: 'unauthorized' }, 'client/unauthorized'],
    [{ status: 404, body: 'not found' }, 'client/http'],
    [{ status: 500, body: 'handler failure: boom' }, 'client/http'],
    [{ status: 200, body: '{"type":"server-response"}' }, 'client/protocol'],
    [{ status: 200, body: '{"result":{"ok":false}}' }, 'client/protocol'],
  ])('reports an answer that is not a result (%j) as %s', async (reply, code) => {
    gateway.rpc = () => reply
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    expect(error.code).toBe(code)
  })

  it('gives up after its time limit', async () => {
    gateway.rpc = () => new Promise(() => undefined)
    const error = await failure(() => client.rpc('session/list', { _request: {} }, { timeoutMs: 100 }))
    expect(error.code).toBe('client/timeout')
  })

  it("stops when the caller's signal does", async () => {
    gateway.rpc = () => new Promise(() => undefined)
    const controller = new AbortController()
    const pending = client.rpc('session/list', { _request: {} }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    const error = await failure(() => pending)
    expect(error.code).toBe('client/aborted')
  })

  it.each(['../secret', 'session//list', 'session/../x', '', 'a b', '.hidden/x'])('refuses the method name %j without sending it', async (method) => {
    const error = await failure(() => client.rpc(method, {}))
    expect(error.code).toBe('client/protocol')
    expect(gateway.calls).toHaveLength(0)
  })

  it('cannot be used after it is closed', async () => {
    client.close()
    expect((await failure(() => client.rpc('session/list', { _request: {} }))).code).toBe('client/closed')
    expect((await failure(() => client.openStream('session/follow', {}, recorder()))).code).toBe('client/closed')
  })
})

describe('streams on the mux socket', () => {
  let client: GatewayClient
  beforeEach(async () => {
    client = await GatewayClient.signIn(gateway.launchUrl)
  })
  afterEach(() => {
    client.close()
  })

  it('opens a stream, delivers its items in order, and ends it', async () => {
    gateway.onOpen = ({ streamId }, socket) => {
      gateway.item(streamId, { n: 1 }, socket)
      gateway.item(streamId, { n: 2 }, socket)
      gateway.send({ type: 'end', streamId }, socket)
    }
    const handlers = recorder()
    const stream = await client.openStream('session/follow', { request: { address: { kind: 'session', sessionId: 's' } } }, handlers)
    await expect(stream.done).resolves.toEqual({ kind: 'end' })
    expect(handlers.log).toEqual([['item', { n: 1 }], ['item', { n: 2 }], ['end']])
    expect(gateway.framesOfType('open')[0]).toEqual({
      type: 'open',
      streamId: expect.stringMatching(/^fb-/),
      endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's' } } } },
    })
  })

  it("ends a stream with dsh's error", async () => {
    gateway.onOpen = ({ streamId }, socket) => {
      gateway.send({ type: 'error', streamId, error: { code: 'session/not-found', message: 'no such session', details: {} } }, socket)
    }
    const handlers = recorder()
    const stream = await client.openStream('session/follow', {}, handlers)
    const end = await stream.done
    expect(end.kind).toBe('error')
    expect(end.kind === 'error' && end.error.code).toBe('session/not-found')
    expect(handlers.log).toEqual([['error', 'session/not-found']])
    // dsh finished the stream itself: nothing to cancel.
    expect(gateway.framesOfType('cancel')).toHaveLength(0)
  })

  it('carries many streams on one socket, each getting only its own items', async () => {
    const opened: string[] = []
    gateway.onOpen = ({ streamId }) => opened.push(streamId)
    const first = recorder()
    const second = recorder()
    await client.openStream('session/follow', { n: 1 }, first)
    await client.openStream('session/follow', { n: 2 }, second)
    await eventually(() => opened.length === 2)
    const [a, b] = opened as [string, string]
    gateway.item(b, 'to b')
    gateway.item(a, 'to a')
    gateway.item('fb-nobody', 'to nobody')
    await eventually(() => first.log.length === 1 && second.log.length === 1)
    expect(first.log).toEqual([['item', 'to a']])
    expect(second.log).toEqual([['item', 'to b']])
    expect(gateway.upgrades).toBe(1)
  })

  it('cancels a stream it closes, and drops what still arrives for it', async () => {
    let id = ''
    gateway.onOpen = ({ streamId }) => {
      id = streamId
    }
    const handlers = recorder()
    const stream = await client.openStream('session/follow', {}, handlers)
    await eventually(() => id !== '')
    stream.close()
    await expect(stream.done).resolves.toEqual({ kind: 'closed' })
    await eventually(() => gateway.framesOfType('cancel').length === 1)
    expect(gateway.framesOfType('cancel')[0]).toEqual({ type: 'cancel', streamId: id })
    gateway.item(id, 'late')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(handlers.log).toEqual([])
  })

  it('ends every open stream with "disconnected" when the socket is lost, says so once, and reconnects on demand', async () => {
    const losses: string[] = []
    client.onDisconnect((error) => losses.push(error.code))
    const first = recorder()
    const second = recorder()
    const streams = [await client.openStream('session/follow', {}, first), await client.openStream('$events', {}, second)]
    expect(client.connected).toBe(true)
    gateway.dropSockets()
    const ends = await Promise.all(streams.map((stream) => stream.done))
    expect(ends.map((end) => end.kind === 'error' && end.error.code)).toEqual(['client/disconnected', 'client/disconnected'])
    expect(first.log).toEqual([['error', 'client/disconnected']])
    expect(second.log).toEqual([['error', 'client/disconnected']])
    expect(losses).toEqual(['client/disconnected'])
    expect(client.connected).toBe(false)

    const again = await client.openStream('session/follow', {}, recorder())
    expect(gateway.upgrades).toBe(2)
    again.close()
  })

  it('closes cleanly: streams end as closed, no error and no loss reported', async () => {
    const losses: string[] = []
    client.onDisconnect((error) => losses.push(error.code))
    const handlers = recorder()
    const stream = await client.openStream('session/follow', {}, handlers)
    client.close()
    await expect(stream.done).resolves.toEqual({ kind: 'closed' })
    await eventually(() => gateway.sockets.size === 0)
    expect(handlers.log).toEqual([])
    expect(losses).toEqual([])
  })

  it('reports a refused socket as an expired sign-in', async () => {
    gateway.refuseUpgrade = 401
    const error = await failure(() => client.openStream('session/follow', {}, recorder()))
    expect(error.code).toBe('client/unauthorized')
    gateway.refuseUpgrade = 403
    expect((await failure(() => client.openStream('session/follow', {}, recorder()))).code).toBe('client/http')
  })

  it('stops a stream whose handler throws, and tells dsh', async () => {
    gateway.onOpen = ({ streamId }, socket) => {
      gateway.item(streamId, 'boom', socket)
      gateway.item(streamId, 'after', socket)
    }
    let calls = 0
    const stream = await client.openStream('session/follow', {}, {
      onItem: () => {
        calls += 1
        throw new Error('handler broke')
      },
    })
    const end = await stream.done
    expect(end.kind === 'error' && end.error.code).toBe('client/handler-failed')
    await eventually(() => gateway.framesOfType('cancel').length === 1)
    expect(calls).toBe(1)
  })

  it('counts a socket that shows no sign of life as lost', async () => {
    await gateway.close()
    gateway = await FakeGateway.start({ autoPong: false })
    const quiet = await GatewayClient.signIn(gateway.launchUrl, { pingIntervalMs: 20, staleAfterMs: 120 })
    const stream = await quiet.openStream('session/follow', {}, recorder())
    const end = await stream.done
    expect(end.kind === 'error' && end.error.code).toBe('client/disconnected')
    quiet.close()
  })
})

describe('the $events stream', () => {
  let client: GatewayClient
  beforeEach(async () => {
    client = await GatewayClient.signIn(gateway.launchUrl)
  })
  afterEach(() => {
    client.close()
  })

  const approval = {
    type: 'waterfall',
    event: 'approval/request',
    eventId: 'event-1',
    agentId: 'session-1',
    request: { toolName: 'bash', callId: 'call_1', reason: 'escalate sandbox', displayReason: { en: 'Allow this?', zh: '?' } },
  }

  it('opens with empty arguments, waits for "ready", and delivers what was already waiting in the same burst', async () => {
    gateway.onOpen = ({ streamId }, socket) => {
      gateway.item(streamId, { type: 'ready', clientId: 'client-1', host: { home: '/home/you' } }, socket)
      gateway.item(streamId, approval, socket)
    }
    const seen: { interaction: Interaction; clientId: string }[] = []
    const channel = await client.openEvents({
      onInteraction: (interaction, channelOfIt) => seen.push({ interaction, clientId: channelOfIt.clientId }),
    })
    expect(channel.clientId).toBe('client-1')
    expect(channel.home).toBe('/home/you')
    expect(gateway.framesOfType('open')[0]).toMatchObject({ endpoint: '$events', payload: { args: {} } })
    await eventually(() => seen.length === 1)
    expect(seen[0]).toEqual({
      clientId: 'client-1',
      interaction: {
        kind: 'approval',
        eventId: 'event-1',
        sessionId: 'session-1',
        toolName: 'bash',
        callId: 'call_1',
        reason: 'escalate sandbox',
        displayReason: 'Allow this?',
      },
    })
  })

  it('delivers notices, requests and cancellations, and answers through $events/result', async () => {
    let id = ''
    gateway.onOpen = ({ streamId }, socket) => {
      id = streamId
      gateway.item(streamId, { type: 'ready', clientId: 'client-1', host: { home: '/home/you' } }, socket)
    }
    const notices: SessionNotice[] = []
    const emits: string[] = []
    const interactions: Interaction[] = []
    const cancels: string[] = []
    const channel = await client.openEvents({
      onNotice: (notice) => notices.push(notice),
      onEmit: (emit) => emits.push(emit.event),
      onInteraction: (interaction) => interactions.push(interaction),
      onCancel: (eventId) => cancels.push(eventId),
    })
    gateway.item(id, { type: 'emit', event: 'api-session/status', args: ['session-1', true] })
    gateway.item(id, { type: 'emit', event: 'commands/change', args: [] })
    gateway.item(id, approval)
    gateway.item(id, { type: 'cancel', eventId: 'event-1' })
    gateway.item(id, { type: 'something-newer' })
    await eventually(() => cancels.length === 1)
    expect(notices).toEqual([{ kind: 'status', sessionId: 'session-1', running: true }])
    expect(emits).toEqual(['api-session/status', 'commands/change'])
    expect(interactions.map((interaction) => interaction.kind)).toEqual(['approval'])
    expect(cancels).toEqual(['event-1'])

    await channel.answerApproval('event-1', 'allowed-once')
    await channel.answerQuestions('event-2', [{ id: 'q1', selected: ['Yes'] }])
    await channel.decline('event-3', 'nobody is here to answer')
    expect(gateway.calls.map((call) => [call.method, call.args])).toEqual([
      ['$events/result', { clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'result', value: 'allowed-once' } }],
      ['$events/result', { clientId: 'client-1', eventId: 'event-2', outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: ['Yes'] }] } } }],
      ['$events/result', { clientId: 'client-1', eventId: 'event-3', outcome: { kind: 'rejected', error: { name: 'Error', message: 'nobody is here to answer' } } }],
    ])
  })

  it('refuses a stream that does not start with "ready"', async () => {
    gateway.onOpen = ({ streamId }, socket) => gateway.item(streamId, { type: 'emit', event: 'x', args: [] }, socket)
    expect((await failure(() => client.openEvents({}))).code).toBe('client/protocol')
  })

  it('gives up when "ready" does not come', async () => {
    expect((await failure(() => client.openEvents({}, { timeoutMs: 100 }))).code).toBe('client/timeout')
  })
})

describe('what the agent sends, bounded', () => {
  let client: GatewayClient
  beforeEach(async () => {
    client = await GatewayClient.signIn(gateway.launchUrl)
  })
  afterEach(() => {
    client.close()
  })

  it('stops reading an answer larger than 32 MiB', async () => {
    gateway.rpc = () => ({ value: 'x'.repeat(MAX_ANSWER_BYTES) })
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    expect(error.code).toBe('client/too-large')
    expect(error.message).toBe("session/list: the agent's answer is larger than 32 MiB, so Fieldbook stopped reading it.")
  })

  it('counts an answer by its size once decompressed, not on the wire', async () => {
    const gzip = { 'content-type': 'application/json', 'content-encoding': 'gzip' }
    // 33 KB on the wire.
    const bomb = gzipSync(Buffer.alloc(MAX_ANSWER_BYTES + 1, ' '))
    gateway.rpc = () => ({ status: 200, body: bomb, headers: gzip })
    expect((await failure(() => client.rpc('session/list', { _request: {} }))).code).toBe('client/too-large')
    gateway.rpc = () => ({ status: 200, body: gzipSync(JSON.stringify({ result: { ok: true, value: 'read' } })), headers: gzip })
    await expect(client.rpc('session/list', { _request: {} })).resolves.toBe('read')
  })

  it('follows no redirect, so the call goes nowhere else', async () => {
    const elsewhere: string[] = []
    const other = createServer((request, response) => {
      elsewhere.push(`${request.method} ${request.url}`)
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"result":{"ok":true,"value":"elsewhere"}}')
    })
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    try {
      for (const status of [301, 302, 303, 307, 308]) {
        gateway.rpc = () => ({ status, body: '', headers: { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/landing` } })
        const error = await failure(() => client.rpc('session/prompt', { request: { sessionId: 'session-1', content: [{ type: 'text', text: 'private' }] } }))
        expect(error.code).toBe('client/http')
        expect(error.message).toBe('session/prompt: the agent answered with a redirect, which Fieldbook does not follow.')
      }
      expect(elsewhere).toEqual([])
    } finally {
      other.closeAllConnections()
      await new Promise((resolve) => other.close(resolve))
    }
  })

  it("keeps the first 2,000 characters of dsh's message", async () => {
    const said = 'y'.repeat(20 * 1024 * 1024)
    gateway.rpc = () => ({ error: { code: 'session/conflict', message: said } })
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    const note = `… [${'session/list: '.length + said.length - 2000} more characters left out]`
    expect(error.message.length).toBe(2000 + note.length)
    expect(error.message.endsWith(`yyy${note}`)).toBe(true)
  })

  it('asks for no compression on the socket, and closes it on a message larger than 32 MiB, saying why', async () => {
    gateway.onOpen = ({ streamId }, socket) => gateway.item(streamId, 'x'.repeat(MAX_SOCKET_MESSAGE_BYTES), socket)
    const stream = await client.openStream('session/follow', {}, recorder())
    expect(gateway.upgradeRequests[0]?.['sec-websocket-extensions']).toBeUndefined()
    const end = await stream.done
    expect(end.kind === 'error' && [end.error.code, end.error.message]).toEqual([
      'client/disconnected',
      'The agent sent a message larger than 32 MiB on its stream connection, so Fieldbook closed the connection.',
    ])
  })
})

describe('time limits, however slowly the agent answers', () => {
  const timers: NodeJS.Timeout[] = []
  afterEach(() => {
    for (const timer of timers.splice(0)) clearInterval(timer)
  })

  /** Writes the start of an answer, then a header line every 20 ms, for ever. */
  function trickle(socket: { write(text: string): unknown }, firstLine: string): void {
    socket.write(firstLine)
    timers.push(setInterval(() => socket.write('X-Slow: yes\r\n'), 20))
  }

  it('signs in within its time limit', async () => {
    const slow = createNetServer((socket) => {
      socket.on('error', () => undefined)
      trickle(socket, 'HTTP/1.1 303 See Other\r\n')
    })
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
    try {
      const start = Date.now()
      const error = await failure(() => GatewayClient.signIn(`http://127.0.0.1:${(slow.address() as AddressInfo).port}/?token=${FAKE_TOKEN}`, { timeoutMs: 300 }))
      expect(error.code).toBe('client/timeout')
      expect(Date.now() - start).toBeLessThan(2000)
    } finally {
      await new Promise((resolve) => slow.close(resolve))
    }
  })

  it('opens the socket within its time limit, however slowly the handshake comes', async () => {
    gateway.answerUpgrade = (socket) => trickle(socket, 'HTTP/1.1 101 Switching Protocols\r\n')
    const client = await GatewayClient.signIn(gateway.launchUrl)
    const start = Date.now()
    const error = await failure(() => client.openStream('session/follow', {}, recorder(), { timeoutMs: 300 }))
    expect(error.code).toBe('client/timeout')
    expect(Date.now() - start).toBeLessThan(2000)
    client.close()
  })

  it('keeps to its own time limit when it finds the socket being opened by another call', async () => {
    gateway.answerUpgrade = () => undefined
    const client = await GatewayClient.signIn(gateway.launchUrl)
    const first = client.openStream('session/follow', {}, recorder(), { timeoutMs: 30_000 }).catch((error: unknown) => error)
    await eventually(() => gateway.upgradeRequests.length === 1)
    const start = Date.now()
    const error = await failure(() => client.openStream('$events', {}, recorder(), { timeoutMs: 200 }))
    expect(error.code).toBe('client/timeout')
    expect(Date.now() - start).toBeLessThan(2000)
    client.close()
    // The first call's connection ends with the agent.
    await gateway.close()
    expect(await first).toBeInstanceOf(GatewayError)
    gateway = await FakeGateway.start()
  })

  it('opens the event stream within its time limit, the connection included', async () => {
    gateway.upgradeDelayMs = 1500
    const client = await GatewayClient.signIn(gateway.launchUrl)
    const start = Date.now()
    const error = await failure(() => client.openEvents({}, { timeoutMs: 2000 }))
    expect(error.code).toBe('client/timeout')
    // The connection took 1.5 s of the 2; waiting another 2 s for "ready" would take 3.5.
    expect(Date.now() - start).toBeLessThan(3000)
    client.close()
  })
})

describe('what dsh says with a failure, redacted', () => {
  const COOKIE_VALUE = FAKE_COOKIE.slice(FAKE_COOKIE.indexOf('=') + 1)
  let client: GatewayClient
  beforeEach(async () => {
    client = await GatewayClient.signIn(gateway.launchUrl)
  })
  afterEach(() => {
    client.close()
  })

  it("takes the launch token and the cookie's value out of a refusal's message, code and details, wherever they are", async () => {
    gateway.rpc = () => ({
      error: {
        code: `gateway/${COOKIE_VALUE}`,
        message: `no session for ${COOKIE_VALUE}; token: ${FAKE_TOKEN}; ${FAKE_COOKIE}`,
        details: { cookie: FAKE_COOKIE, [FAKE_TOKEN]: [`Bearer ${FAKE_TOKEN}`, { deeper: `"${COOKIE_VALUE}"` }], count: 3 },
      },
    })
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    expectNoSecret(error)
    expect(error.code).toBe('gateway/<hidden>')
    expect(error.message).toBe('session/list: no session for <hidden>; token: <hidden>; dsh-auth-TESTTESTcookiename=<hidden>')
    expect(error.details).toEqual({ cookie: 'dsh-auth-TESTTESTcookiename=<hidden>', '<hidden>': ['Bearer <hidden>', { deeper: '"<hidden>"' }], count: 3 })
  })

  it("does the same for a stream's failure", async () => {
    gateway.onOpen = ({ streamId }, socket) => {
      gateway.send({ type: 'error', streamId, error: { code: FAKE_COOKIE, message: `bad ${FAKE_TOKEN}`, details: { echo: COOKIE_VALUE } } }, socket)
    }
    const stream = await client.openStream('session/follow', {}, recorder())
    const end = await stream.done
    expectNoSecret(end)
    expect(end.kind === 'error' && [end.error.code, end.error.message, end.error.details]).toEqual([
      'dsh-auth-TESTTESTcookiename=<hidden>',
      'session/follow: bad <hidden>',
      { echo: '<hidden>' },
    ])
  })

  it('and for the text of an answer that is not one', async () => {
    gateway.rpc = () => ({ status: 500, body: `session ${COOKIE_VALUE} expired` })
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    expect(error.message).toBe('session/list: the agent answered HTTP 500: session <hidden> expired')
  })

  it('keeps 100 characters of a code, and of the details 16 KiB of text, 16 levels deep', async () => {
    const levels = 100_000
    const details = `{"deep":${'['.repeat(levels)}"bottom"${']'.repeat(levels)},"wide":${JSON.stringify(Array.from({ length: 100_000 }, (_, i) => `item ${i}`))},"long":"${'z'.repeat(1_000_000)}"}`
    gateway.rpc = () => ({ status: 200, body: `{"result":{"ok":false,"error":{"code":"${'x'.repeat(1000)}","message":"refused","details":${details}}}}` })
    const error = await failure(() => client.rpc('session/list', { _request: {} }))
    expect(error.code).toBe(`${'x'.repeat(100)}… [900 more characters left out]`)
    const kept = error.details as { deep: unknown; wide: unknown[] }
    let arrays = 0
    let level = kept.deep
    while (Array.isArray(level)) {
      arrays += 1
      level = level[0]
    }
    expect([arrays, level]).toEqual([15, '[left out]'])
    expect(kept.wide.at(-1)).toBe('[left out]')
    expect(kept).not.toHaveProperty('long')
    expect(JSON.stringify(kept).length).toBeLessThan(32 * 1024)
  })
})
