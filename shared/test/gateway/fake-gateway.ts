// A small stand-in for dsh's web gateway, enough to test the client against: sign-in with a launch token, calls
// on /api/<method>, and the mux socket at /api/remote.mux. Each test scripts its answers.
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type WebSocket from 'ws'

/** Obviously not real. */
export const FAKE_TOKEN = 'TESTTEST-launch-token-0123456789abcdefghijk'
export const FAKE_COOKIE = 'dsh-auth-TESTTESTcookiename=v1.TESTTEST-cookie-payload.TESTTEST-signature'

export type RpcReply =
  | { readonly value?: unknown }
  | { readonly error: { readonly code: string; readonly message: string; readonly details?: unknown } }
  | { readonly status: number; readonly body: string | Buffer; readonly headers?: OutgoingHttpHeaders }

export interface ReceivedCall {
  readonly method: string
  readonly args: unknown
  readonly envelope: Record<string, unknown>
  readonly headers: IncomingMessage['headers']
}

export interface FakeGatewayOptions {
  /** Answer pings on the socket; on unless `false`. */
  readonly autoPong?: boolean
}

export class FakeGateway {
  readonly calls: ReceivedCall[] = []
  /** Every frame a client sent on a socket, parsed. */
  readonly frames: Record<string, unknown>[] = []
  readonly sockets = new Set<WebSocket>()
  /** How many sockets were ever upgraded. */
  upgrades = 0
  /** The headers of every upgrade request. */
  readonly upgradeRequests: IncomingHttpHeaders[] = []
  rpc: (method: string, args: unknown) => RpcReply | Promise<RpcReply> = () => ({ value: null })
  /** Called for every `open` frame; the test answers through `send`. */
  onOpen: (frame: { streamId: string; endpoint: string; args: unknown }, socket: WebSocket) => void = () => undefined
  /** Refuse socket upgrades with this status. */
  refuseUpgrade: number | undefined
  /** Accept socket upgrades only after this long. */
  upgradeDelayMs = 0
  /** Answer socket upgrades by hand, for a broken or slow handshake. Closed with the gateway. */
  answerUpgrade: ((socket: Duplex) => void) | undefined
  #server: Server
  #wss: WebSocketServer
  #port = 0
  readonly #handMade = new Set<Duplex>()

  private constructor(options: FakeGatewayOptions) {
    this.#wss = new WebSocketServer({ noServer: true, autoPong: options.autoPong !== false })
    this.#server = createServer((request, response) => {
      void this.#http(request, response)
    })
    this.#server.on('upgrade', (request, socket, head) => {
      this.upgradeRequests.push(request.headers)
      if (this.answerUpgrade !== undefined) {
        this.#handMade.add(socket)
        socket.on('error', () => undefined)
        this.answerUpgrade(socket)
        return
      }
      if (request.url !== '/api/remote.mux' || request.headers.cookie !== FAKE_COOKIE || this.refuseUpgrade !== undefined) {
        const status = this.refuseUpgrade ?? 401
        socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
        return
      }
      if (this.upgradeDelayMs > 0) {
        this.#handMade.add(socket)
        setTimeout(() => {
          this.#handMade.delete(socket)
          if (!socket.destroyed) this.#accept(request, socket, head)
        }, this.upgradeDelayMs)
        return
      }
      this.#accept(request, socket, head)
    })
  }

  #accept(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#wss.handleUpgrade(request, socket, head, (ws) => {
      this.upgrades += 1
      this.sockets.add(ws)
      ws.on('close', () => this.sockets.delete(ws))
      ws.on('message', (data: Buffer) => {
        const frame = JSON.parse(data.toString('utf8')) as Record<string, unknown>
        this.frames.push(frame)
        if (frame['type'] === 'open') {
          const payload = frame['payload'] as { args: unknown }
          this.onOpen({ streamId: String(frame['streamId']), endpoint: String(frame['endpoint']), args: payload.args }, ws)
        }
      })
    })
  }

  static async start(options: FakeGatewayOptions = {}): Promise<FakeGateway> {
    const gateway = new FakeGateway(options)
    await new Promise<void>((resolve) => gateway.#server.listen(0, '127.0.0.1', resolve))
    gateway.#port = (gateway.#server.address() as AddressInfo).port
    return gateway
  }

  get origin(): string {
    return `http://127.0.0.1:${this.#port}`
  }

  get launchUrl(): string {
    return `${this.origin}/?token=${FAKE_TOKEN}`
  }

  /** Send a frame to one socket, or to every socket. */
  send(frame: Record<string, unknown>, socket?: WebSocket): void {
    const text = JSON.stringify(frame)
    for (const target of socket === undefined ? this.sockets : [socket]) target.send(text)
  }

  item(streamId: string, value: unknown, socket?: WebSocket): void {
    this.send({ type: 'item', streamId, value }, socket)
  }

  /** Cut every socket off, as a dying dsh would. */
  dropSockets(): void {
    for (const socket of this.sockets) socket.terminate()
  }

  framesOfType(type: string): Record<string, unknown>[] {
    return this.frames.filter((frame) => frame['type'] === type)
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate()
    for (const socket of this.#handMade) socket.destroy()
    this.#wss.close()
    this.#server.closeAllConnections()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }

  async #http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.origin)
    if (request.method === 'GET' && url.pathname === '/') {
      if (url.searchParams.get('token') !== FAKE_TOKEN) {
        response.writeHead(401).end('dsh web authentication required')
        return
      }
      response.writeHead(303, { location: './', 'set-cookie': `${FAKE_COOKIE}; Max-Age=60; Path=/; HttpOnly; SameSite=Strict` }).end()
      return
    }
    if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
      if (request.headers.cookie !== FAKE_COOKIE) {
        response.writeHead(401).end('unauthorized')
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      const method = url.pathname.slice('/api/'.length)
      const args = (envelope['payload'] as { args?: unknown } | undefined)?.args
      this.calls.push({ method, args, envelope, headers: request.headers })
      const reply = await this.rpc(method, args)
      if ('status' in reply) {
        response.writeHead(reply.status, reply.headers).end(reply.body)
        return
      }
      const result = 'error' in reply ? { ok: false, error: { details: {}, ...reply.error } } : { ok: true, ...('value' in reply ? { value: reply.value } : {}) }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'server-response', rpcId: envelope['rpcId'], result }))
      return
    }
    response.writeHead(404).end('not found')
  }
}

/** Resolves once `check` is true, polling; fails the test after `timeoutMs`. */
export async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
