// A client of dsh's web gateway, as it is at the pinned dsh (0.2.2-rc.5).
//
// - Sign-in: GET the URL dsh prints (`dsh web: http://127.0.0.1:<port>/?token=...`) without following its redirect;
//   the answer sets a cookie, and every later request carries it. Each client signs in for its own cookie.
// - Calls: `POST /api/<namespace>/<method>` with `{type: 'client-request', rpcId, method, payload: {args}}`; the answer
//   is `{result: {ok: true, value}}` or `{result: {ok: false, error: {code, message, details}}}`.
// - Streams: one WebSocket, `/api/remote.mux`, carries any number of logical streams. The client sends `open` and
//   `cancel`; dsh sends `item`, `end` and `error`.
// - `$events`: one of those streams, opened with no arguments. Its first item is `ready {clientId}`; then notices
//   (`emit`), requests that wait for an answer (`waterfall`: approvals, questions) and `cancel` when a request no
//   longer needs this client. Answers go back through the call `$events/result`.
//
// What dsh sends is bounded: an answer to a call is read up to MAX_ANSWER_BYTES and a message on the socket up to
// MAX_SOCKET_MESSAGE_BYTES, both counted after any compression is undone (the socket asks for none); a call follows
// no redirect; and each call, connection included, ends within its time limit however slowly dsh answers.
//
// The launch URL and the cookie are secrets: anyone with either is signed in as the person. This client keeps the
// launch token and the cookie in private fields, which neither JSON nor Node's inspector shows, and puts neither in a
// message of its own. What dsh says that becomes part of a GatewayError (the message, code and details of a refused
// call or a failed stream, the text of an answer that is not one) is redacted first: every copy of the launch token
// or the cookie's value as it is, then everything redactSecrets recognizes (see dshFailure). A copy that dsh changed
// first, in other letter case or encoded, is not recognized.
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { RawData } from 'ws'
import { BodyTooLarge, readBody, sizeText } from '../http-body.ts'
import { describeCause, dshFailure, GatewayError, withoutSecrets } from './errors.ts'
import { interactionOf, isRecord, parseEventsItem, parseMuxFrame, sessionNotice, wireFailure } from './wire.ts'
import type { ApprovalDecision, EventsEmit, EventsItem, EventsReady, Interaction, MuxServerFrame, SessionNotice } from './wire.ts'

/** Limits for one call. */
export interface CallOptions {
  /** Stops the call; it then fails with `client/aborted`. */
  readonly signal?: AbortSignal | undefined
  /** How long to wait for dsh's answer. One minute when left out. */
  readonly timeoutMs?: number | undefined
}

const DEFAULT_TIMEOUT_MS = 60_000

/**
 * The most this client reads of one answer to a call: 32 MiB, counted after any compression is undone. dsh's largest
 * answers carry history (the session list, a page of a session's events, the replies a wait returns), which dsh cuts
 * to 50 messages unless asked for fewer. In the sessions recorded with the pinned dsh the largest message was 137 KB
 * and the whole log of the longest session 0.5 MB, so this is far above anything dsh sends, and far below what would
 * trouble the editor's memory.
 */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024

/**
 * The most of one message on the stream socket, for the same reasons: the largest is the snapshot that starts a
 * follow, which holds the same history. The socket is not compressed, so a message takes no more memory than it did
 * on the wire.
 */
export const MAX_SOCKET_MESSAGE_BYTES = 32 * 1024 * 1024

/** How a stream ended. */
export type StreamEnd =
  /** dsh ended it. */
  | { readonly kind: 'end' }
  /** This side closed it, or the whole client. */
  | { readonly kind: 'closed' }
  /** dsh failed it, the socket was lost (`client/disconnected`), or a handler threw (`client/handler-failed`). */
  | { readonly kind: 'error'; readonly error: GatewayError }

/** What a stream delivers. Nothing is called after the stream has ended or been closed. */
export interface StreamHandlers {
  onItem(value: unknown): void
  /** dsh ended the stream. */
  onEnd?(): void
  /** dsh failed the stream, or the socket was lost. Not called when this side closes it. */
  onError?(error: GatewayError): void
}

/** One open logical stream. */
export interface GatewayStream {
  readonly endpoint: string
  /** Stop the stream; dsh is told to cancel it. Nothing more is delivered. */
  close(): void
  /** Settles once, with how the stream ended. Never rejects. */
  readonly done: Promise<StreamEnd>
}

/** Making calls. {@link GatewayClient} does; a test can stand in for it. */
export interface GatewayRpc {
  rpc<T = unknown>(method: string, args: Readonly<Record<string, unknown>>, options?: CallOptions): Promise<T>
}

/** Opening streams. {@link GatewayClient} does; a test can stand in for it. */
export interface GatewayStreams {
  openStream(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    handlers: StreamHandlers,
    options?: CallOptions,
  ): Promise<GatewayStream>
}

/** Socket behaviour; tests shorten it. */
export interface SocketOptions {
  /** How often this client pings dsh while the socket is open. Five seconds when left out. */
  readonly pingIntervalMs?: number
  /** A socket that has shown no sign of life (a frame, a ping or a pong) for this long counts as lost. 15 s. */
  readonly staleAfterMs?: number
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A method or stream name: `namespace/method` segments; no segment empty or starting with a dot. */
const ENDPOINT = /^[A-Za-z0-9_$-][A-Za-z0-9_$.-]*(?:\/[A-Za-z0-9_$-][A-Za-z0-9_$.-]*)*$/

/** A secret shorter than this is not looked for as it is: it could be part of any text. */
const SHORTEST_SECRET = 8

/** A signed-in client of one running dsh. */
export class GatewayClient implements GatewayRpc, GatewayStreams {
  /** `http://127.0.0.1:<port>`: where dsh listens. Not a secret. */
  readonly origin: string
  readonly #cookie: string
  /** The launch token and the cookie's value, taken out of what dsh says before it reaches an error. */
  readonly #secrets: readonly string[]
  readonly #socketOptions: SocketOptions
  #socket: MuxSocket | undefined
  #connecting: Promise<MuxSocket> | undefined
  #closed = false
  readonly #disconnectListeners = new Set<(error: GatewayError) => void>()

  private constructor(origin: string, cookie: string, secrets: readonly string[], socketOptions: SocketOptions) {
    this.origin = origin
    this.#cookie = cookie
    this.#secrets = secrets
    this.#socketOptions = socketOptions
  }

  /**
   * Sign in with the URL dsh printed when it started.
   * @throws GatewayError `client/bad-launch-url` for a URL that is not dsh's or not on this computer,
   * `client/sign-in-refused` when dsh gives no cookie, `client/unreachable`, `client/timeout` or `client/aborted`.
   */
  static async signIn(launchUrl: string, options: CallOptions & SocketOptions = {}): Promise<GatewayClient> {
    const url = checkedLaunchUrl(launchUrl)
    const { signal, timeout } = callSignal(options)
    let response: Response
    try {
      response = await fetch(url, { redirect: 'manual', signal })
      await response.body?.cancel()
    } catch (error) {
      throw callFailure(error, options, timeout, 'sign in to the agent')
    }
    const cookie = response.headers
      .getSetCookie()
      .map((header) => (header.split(';', 1)[0] ?? '').trim())
      .find((pair) => /^dsh-auth-[A-Za-z0-9_-]*=./.test(pair))
    if (response.status < 300 || response.status > 399 || cookie === undefined) {
      throw new GatewayError(
        'client/sign-in-refused',
        `The agent refused the sign-in (HTTP ${response.status}). If it was restarted, its address changed: ask for it again.`,
      )
    }
    const secrets = [url.searchParams.get('token') ?? '', cookie.slice(cookie.indexOf('=') + 1)].filter((secret) => secret.length >= SHORTEST_SECRET)
    return new GatewayClient(url.origin, cookie, secrets, { pingIntervalMs: options.pingIntervalMs, staleAfterMs: options.staleAfterMs })
  }

  /** Whether the stream socket is open now. Calls do not need it. */
  get connected(): boolean {
    return this.#socket?.isOpen === true
  }

  /**
   * Call one of dsh's methods.
   * @param method - `namespace/method`, for example `session/create`.
   * @param args - the method's arguments by their TypeScript parameter names in dsh, for example
   * `{request: {cwd}}`; dsh refuses any other name (`gateway/arguments-invalid`).
   * @returns dsh's `result.value`; `undefined` for a method that returns nothing.
   * @throws GatewayError with dsh's code and message when dsh refused the call, and a `client/` code otherwise:
   * `client/too-large` for an answer over {@link MAX_ANSWER_BYTES}, `client/http` for a redirect.
   */
  async rpc<T = unknown>(method: string, args: Readonly<Record<string, unknown>>, options: CallOptions = {}): Promise<T> {
    this.#checkOpen()
    checkEndpoint(method)
    const { signal, timeout } = callSignal(options)
    let status: number
    let body: string
    try {
      const response = await fetch(`${this.origin}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: this.#cookie },
        body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
        // A redirect would send the call, a prompt in it, wherever it pointed.
        redirect: 'error',
        signal,
      })
      status = response.status
      body = await readBody(response, MAX_ANSWER_BYTES)
    } catch (error) {
      throw callFailure(error, options, timeout, method)
    }
    if (status === 401) {
      throw new GatewayError('client/unauthorized', `${method}: the agent no longer accepts this sign-in. It was probably restarted: sign in again.`)
    }
    let answer: unknown
    try {
      answer = JSON.parse(body)
    } catch {
      const said = withoutSecrets(body.trim(), this.#secrets).slice(0, 200)
      throw new GatewayError('client/http', `${method}: the agent answered HTTP ${status}${said === '' ? '' : `: ${said}`}`)
    }
    const result = isRecord(answer) ? answer['result'] : undefined
    if (!isRecord(result) || typeof result['ok'] !== 'boolean') {
      throw new GatewayError('client/protocol', `${method}: the agent's answer (HTTP ${status}) is not one Fieldbook can read.`)
    }
    if (result['ok']) return result['value'] as T
    const failure = wireFailure(result['error'])
    if (failure === undefined) throw new GatewayError('client/protocol', `${method}: the agent refused the call and did not say why.`)
    throw dshFailure(failure, method, this.#secrets)
  }

  /**
   * Open a logical stream, connecting the socket first if it is not open.
   * @param endpoint - for example `session/follow`, or `$events`.
   * @throws GatewayError when the socket cannot be opened: `client/unauthorized`, `client/unreachable`, `client/http`,
   * `client/timeout`, `client/aborted`, `client/closed`.
   */
  async openStream(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    handlers: StreamHandlers,
    options: CallOptions = {},
  ): Promise<GatewayStream> {
    this.#checkOpen()
    checkEndpoint(endpoint)
    const socket = await this.#openSocket(options)
    this.#checkOpen()
    return socket.open(endpoint, args, handlers)
  }

  /**
   * Open the `$events` stream: notices for every session, and the requests that wait for an answer. It resolves
   * once dsh has said it is ready, all within the call's time limit, the connection included. Requests that were
   * already waiting come right after `ready`, and can reach the handlers before this resolves: that is why
   * `onInteraction` is given the channel to answer with.
   * @throws GatewayError as {@link openStream} does, or `client/protocol` when the stream does not become ready.
   */
  async openEvents(handlers: EventHandlers, options: CallOptions = {}): Promise<EventChannel> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    let ready: EventsReady | undefined
    // Items that arrive between `ready` and the moment the channel exists wait in `early`, so none is lost or
    // reordered: dsh sends the requests that were already waiting right after `ready`, often in the same burst.
    const delivery: { channel: EventChannel | undefined; early: EventsItem[] } = { channel: undefined, early: [] }
    let settle: (outcome: EventsReady | GatewayError) => void = () => undefined
    const opened = new Promise<EventsReady | GatewayError>((resolve) => {
      settle = resolve
    })
    const stream = await this.openStream(
      '$events',
      {},
      {
        onItem: (value) => {
          const item = parseEventsItem(value)
          if (ready === undefined) {
            if (item.type === 'ready') {
              ready = item
              settle(item)
            } else {
              settle(new GatewayError('client/protocol', 'The agent did not start its event stream with "ready".'))
            }
            return
          }
          if (delivery.channel === undefined) delivery.early.push(item)
          else deliverEventsItem(handlers, delivery.channel, item)
        },
        onEnd: () => settle(new GatewayError('client/protocol', 'The agent ended its event stream before it was ready.')),
        onError: (error) => settle(error),
      },
      options,
    )
    const outcome = await settledWithin(
      opened,
      deadline - Date.now(),
      options.signal,
      () => new GatewayError('client/timeout', `The agent's event stream did not become ready within ${Math.round(timeoutMs / 1000)} s.`),
      () => new GatewayError('client/aborted', 'Opening the event stream: stopped.'),
    )
    if (outcome instanceof GatewayError) {
      stream.close()
      throw outcome
    }
    const channel = new EventChannel(this, stream, outcome)
    delivery.channel = channel
    for (const item of delivery.early.splice(0)) deliverEventsItem(handlers, channel, item)
    return channel
  }

  /**
   * Be told when the stream socket is lost. Every open stream has then ended with `client/disconnected`; the caller
   * opens them again (the next {@link openStream} connects a new socket). Not called after {@link close}.
   * @returns a function that stops the notifications.
   */
  onDisconnect(listener: (error: GatewayError) => void): () => void {
    this.#disconnectListeners.add(listener)
    return () => {
      this.#disconnectListeners.delete(listener)
    }
  }

  /** Close every stream and the socket. The client cannot be used afterwards; dsh keeps running. */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#socket?.close()
    this.#socket = undefined
  }

  #checkOpen(): void {
    if (this.#closed) throw new GatewayError('client/closed', 'This connection to the agent was closed.')
  }

  async #openSocket(options: CallOptions): Promise<MuxSocket> {
    if (this.#socket?.isOpen === true) return this.#socket
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#connecting ??= MuxSocket.connect(this.origin, this.#cookie, this.#secrets, this.#socketOptions, timeoutMs, (error) => {
      this.#lost(error)
    })
      .then((socket) => {
        if (this.#closed) socket.close()
        else this.#socket = socket
        return socket
      })
      .finally(() => {
        this.#connecting = undefined
      })
    // A call that finds the socket already being connected (by another call, with other limits) still waits no
    // longer than its own time limit and signal allow.
    const outcome = await settledWithin(
      this.#connecting.catch((error: unknown) => (error instanceof GatewayError ? error : new GatewayError('client/unreachable', describeCause(error)))),
      timeoutMs,
      options.signal,
      () => new GatewayError('client/timeout', `The agent's stream connection did not open within ${Math.round(timeoutMs / 1000)} s.`),
      () => new GatewayError('client/aborted', 'Connecting to the agent: stopped.'),
    )
    if (outcome instanceof GatewayError) throw outcome
    return outcome
  }

  #lost(error: GatewayError): void {
    this.#socket = undefined
    if (this.#closed) return
    for (const listener of [...this.#disconnectListeners]) {
      try {
        listener(error)
      } catch {
        // A listener's failure is its own; the others still hear of the loss.
      }
    }
  }
}

// --- The socket and its streams ---

class MuxSocket {
  readonly #ws: WebSocket
  readonly #streams = new Map<string, OpenStream>()
  readonly #secrets: readonly string[]
  readonly #onLost: (error: GatewayError) => void
  #state: 'open' | 'closed' = 'open'
  #lastSignOfLife = Date.now()
  readonly #timer: NodeJS.Timeout

  private constructor(ws: WebSocket, secrets: readonly string[], options: SocketOptions, onLost: (error: GatewayError) => void) {
    this.#ws = ws
    this.#secrets = secrets
    this.#onLost = onLost
    const pingIntervalMs = options.pingIntervalMs ?? 5000
    const staleAfterMs = options.staleAfterMs ?? 15_000
    const alive = (): void => {
      this.#lastSignOfLife = Date.now()
    }
    ws.on('message', (data: RawData, isBinary: boolean) => {
      alive()
      if (!isBinary) this.#receive(rawText(data))
    })
    ws.on('ping', alive)
    ws.on('pong', alive)
    let lost = 'The connection to the agent was lost.'
    ws.on('error', (error: Error & { code?: unknown }) => {
      // 'close' follows; it decides. A message over the limit is the one cause worth saying.
      if (error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
        lost = `The agent sent a message larger than ${sizeText(MAX_SOCKET_MESSAGE_BYTES)} on its stream connection, so Fieldbook closed the connection.`
      }
    })
    ws.on('close', () => {
      this.#ended(new GatewayError('client/disconnected', lost))
    })
    this.#timer = setInterval(() => {
      if (Date.now() - this.#lastSignOfLife > staleAfterMs) {
        this.#ended(new GatewayError('client/disconnected', `The agent stopped answering on its stream connection (nothing for ${Math.round(staleAfterMs / 1000)} s).`))
        ws.terminate()
        return
      }
      try {
        ws.ping()
      } catch {
        // Closing already; 'close' decides.
      }
    }, pingIntervalMs)
    this.#timer.unref()
  }

  static connect(
    origin: string,
    cookie: string,
    secrets: readonly string[],
    options: SocketOptions,
    timeoutMs: number,
    onLost: (error: GatewayError) => void,
  ): Promise<MuxSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/api/remote.mux`, {
        headers: { cookie },
        maxPayload: MAX_SOCKET_MESSAGE_BYTES,
        // Uncompressed, so that no message takes more memory than it took on the wire (a compressed one of 100 KB can
        // become 32 MiB, again and again). On this computer's own loopback, compression saves nothing.
        perMessageDeflate: false,
      })
      let settled = false
      const fail = (error: GatewayError): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        ws.terminate()
        reject(error)
      }
      // The whole opening, however slowly dsh answers: ws's own handshake timeout counts only time with nothing
      // received, which an answer sent a byte at a time never reaches.
      const deadline = setTimeout(() => {
        fail(new GatewayError('client/timeout', `The agent's stream connection did not open within ${Math.round(timeoutMs / 1000)} s.`))
      }, timeoutMs)
      ws.on('error', (error) => {
        fail(new GatewayError('client/unreachable', `The agent's stream connection failed: ${describeCause(error)}`))
      })
      ws.once('unexpected-response', (request, response) => {
        const status = response.statusCode ?? 0
        response.resume()
        request.destroy()
        fail(
          status === 401
            ? new GatewayError('client/unauthorized', 'The agent no longer accepts this sign-in. It was probably restarted: sign in again.')
            : new GatewayError('client/http', `The agent refused the stream connection (HTTP ${status}).`),
        )
      })
      ws.once('close', () => {
        fail(new GatewayError('client/unreachable', "The agent closed the stream connection while it was opening."))
      })
      ws.once('open', () => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        ws.removeAllListeners('error')
        ws.removeAllListeners('close')
        ws.removeAllListeners('unexpected-response')
        resolve(new MuxSocket(ws, secrets, options, onLost))
      })
    })
  }

  get isOpen(): boolean {
    return this.#state === 'open' && this.#ws.readyState === WebSocket.OPEN
  }

  open(endpoint: string, args: Readonly<Record<string, unknown>>, handlers: StreamHandlers): GatewayStream {
    const streamId = `fb-${randomUUID()}`
    const stream = new OpenStream(endpoint, handlers, this.#secrets, (cancel) => {
      this.#forget(streamId, cancel)
    })
    if (!this.isOpen) {
      stream.fail(new GatewayError('client/disconnected', 'The connection to the agent was lost.'))
      return stream
    }
    this.#streams.set(streamId, stream)
    this.#send({ type: 'open', streamId, endpoint, payload: { args } })
    return stream
  }

  /** Close the socket on purpose: every stream ends as closed, and nobody is told of a loss. */
  close(): void {
    if (this.#state === 'closed') return
    this.#state = 'closed'
    clearInterval(this.#timer)
    const streams = [...this.#streams.values()]
    this.#streams.clear()
    for (const stream of streams) stream.closedWithSocket()
    this.#ws.close(1000, 'client closed')
  }

  #receive(raw: string): void {
    const frame: MuxServerFrame | undefined = parseMuxFrame(raw)
    if (frame === undefined) return
    // Frames for a stream this side has closed may still be on their way; they are dropped.
    this.#streams.get(frame.streamId)?.receive(frame)
  }

  #forget(streamId: string, cancel: boolean): void {
    if (!this.#streams.delete(streamId)) return
    if (cancel && this.isOpen) this.#send({ type: 'cancel', streamId })
  }

  #send(message: Readonly<Record<string, unknown>>): void {
    try {
      this.#ws.send(JSON.stringify(message))
    } catch {
      // The socket is closing; its 'close' ends every stream.
    }
  }

  #ended(error: GatewayError): void {
    if (this.#state === 'closed') return
    this.#state = 'closed'
    clearInterval(this.#timer)
    const streams = [...this.#streams.values()]
    this.#streams.clear()
    for (const stream of streams) stream.fail(error)
    this.#onLost(error)
  }
}

class OpenStream implements GatewayStream {
  readonly endpoint: string
  readonly done: Promise<StreamEnd>
  readonly #handlers: StreamHandlers
  readonly #secrets: readonly string[]
  /** Drops the stream from its socket; with `true`, dsh is told to cancel it. */
  readonly #release: (cancel: boolean) => void
  #settle: (end: StreamEnd) => void = () => undefined
  #active = true

  constructor(endpoint: string, handlers: StreamHandlers, secrets: readonly string[], release: (cancel: boolean) => void) {
    this.endpoint = endpoint
    this.#handlers = handlers
    this.#secrets = secrets
    this.#release = release
    this.done = new Promise((resolve) => {
      this.#settle = resolve
    })
  }

  close(): void {
    if (!this.#active) return
    this.#active = false
    this.#release(true)
    this.#settle({ kind: 'closed' })
  }

  receive(frame: MuxServerFrame): void {
    if (!this.#active) return
    try {
      if (frame.type === 'item') {
        this.#handlers.onItem(frame.value)
        return
      }
      // dsh has finished the stream, so there is nothing to cancel.
      this.#active = false
      this.#release(false)
      if (frame.type === 'end') {
        this.#handlers.onEnd?.()
        this.#settle({ kind: 'end' })
        return
      }
      const error = dshFailure(frame.error, this.endpoint, this.#secrets)
      this.#handlers.onError?.(error)
      this.#settle({ kind: 'error', error })
    } catch (thrown) {
      // A handler failed. The stream stops here rather than deliver to a handler in an unknown state.
      if (this.#active) {
        this.#active = false
        this.#release(true)
      }
      this.#settle({ kind: 'error', error: new GatewayError('client/handler-failed', `${this.endpoint}: a handler failed: ${describeCause(thrown)}`) })
    }
  }

  /** The socket was lost. */
  fail(error: GatewayError): void {
    if (!this.#active) return
    this.#active = false
    try {
      this.#handlers.onError?.(error)
    } catch {
      // The stream has ended either way.
    }
    this.#settle({ kind: 'error', error })
  }

  /** The whole client was closed. */
  closedWithSocket(): void {
    if (!this.#active) return
    this.#active = false
    this.#settle({ kind: 'closed' })
  }
}

// --- The `$events` stream ---

/** What the `$events` stream delivers. Each is optional. */
export interface EventHandlers {
  /** A notice about the session list: added, removed, running or not, activity, an error. */
  onNotice?(notice: SessionNotice): void
  /** Every notice, including the ones above, as dsh sent it. */
  onEmit?(emit: EventsEmit): void
  /**
   * A request that waits for an answer: an approval, questions, or something else (which can be declined). It
   * concerns one session, `interaction.sessionId`, which may be another window's: a client answers only what is
   * its own to answer, and leaves the rest for the others.
   */
  onInteraction?(interaction: Interaction, channel: EventChannel): void
  /** A request delivered earlier needs no answer from this client any more. */
  onCancel?(eventId: string): void
}

/** An answer to a request from the `$events` stream, as dsh's `$events/result` takes it. */
export type EventOutcome =
  | { readonly kind: 'result'; readonly value?: unknown }
  | { readonly kind: 'rejected'; readonly error: { readonly name: string; readonly message: string; readonly code?: string } }
  /** Leave the request to other clients. */
  | { readonly kind: 'next' }

/** One answer to one question: the labels of the options chosen, and any text typed. */
export interface QuestionAnswer {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** The open `$events` stream of one client. */
export class EventChannel {
  /** Names this stream when it answers a request. */
  readonly clientId: string
  /** The person's home folder on the agent's computer, as dsh reports it. */
  readonly home: string | undefined
  readonly #client: GatewayRpc
  readonly #stream: GatewayStream

  constructor(client: GatewayRpc, stream: GatewayStream, ready: EventsReady) {
    this.#client = client
    this.#stream = stream
    this.clientId = ready.clientId
    this.home = ready.home
  }

  /** Settles when the stream ends: closed here, or lost with the socket. */
  get done(): Promise<StreamEnd> {
    return this.#stream.done
  }

  /** Answer a request. An answer to a request that has already been settled is ignored by dsh. */
  async answer(eventId: string, outcome: EventOutcome, options?: CallOptions): Promise<void> {
    await this.#client.rpc('$events/result', { clientId: this.clientId, eventId, outcome }, options)
  }

  /** Allow a tool call once, or refuse it. */
  answerApproval(eventId: string, decision: ApprovalDecision, options?: CallOptions): Promise<void> {
    return this.answer(eventId, { kind: 'result', value: decision }, options)
  }

  /** Answer questions, a plan review among them (select the plan review's `approve` label to approve the plan). */
  answerQuestions(eventId: string, answers: readonly QuestionAnswer[], options?: CallOptions): Promise<void> {
    return this.answer(eventId, { kind: 'result', value: { answers } }, options)
  }

  /** Refuse to answer, with a reason dsh passes on to the model. */
  decline(eventId: string, message: string, options?: CallOptions): Promise<void> {
    return this.answer(eventId, { kind: 'rejected', error: { name: 'Error', message } }, options)
  }

  /**
   * Set questions aside as dsh's own page does when the person dismisses them (`ASK_CANCELLED`). For a plan review that
   * ends the turn, and the session stays in plan mode; for other questions the call fails with dsh's words.
   */
  dismiss(eventId: string, options?: CallOptions): Promise<void> {
    return this.answer(eventId, { kind: 'rejected', error: { name: 'UserQuestionError', message: 'the user cancelled ask_user_question', code: 'ASK_CANCELLED' } }, options)
  }

  /** Close the stream. Requests that were delivered to it go to the other clients, or wait for the next one. */
  close(): void {
    this.#stream.close()
  }
}

function deliverEventsItem(handlers: EventHandlers, channel: EventChannel, item: EventsItem): void {
  switch (item.type) {
    case 'emit': {
      handlers.onEmit?.(item)
      const notice = sessionNotice(item)
      if (notice !== undefined) handlers.onNotice?.(notice)
      return
    }
    case 'waterfall':
      handlers.onInteraction?.(interactionOf(item), channel)
      return
    case 'cancel':
      handlers.onCancel?.(item.eventId)
      return
    default:
      // A second `ready`, or something newer than this client: nothing to do.
      return
  }
}

// --- Helpers ---

function checkedLaunchUrl(launchUrl: string): URL {
  let url: URL
  try {
    url = new URL(launchUrl)
  } catch {
    throw new GatewayError('client/bad-launch-url', "The agent's sign-in address is not a URL.")
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username !== '' || url.password !== '') {
    throw new GatewayError('client/bad-launch-url', "The agent's sign-in address must be http:// on this computer (127.0.0.1).")
  }
  if (url.searchParams.getAll('token').length !== 1) {
    throw new GatewayError('client/bad-launch-url', "The agent's sign-in address has no sign-in token.")
  }
  return url
}

function checkEndpoint(endpoint: string): void {
  if (!ENDPOINT.test(endpoint)) throw new GatewayError('client/protocol', `"${endpoint.slice(0, 80)}" is not a name of one of dsh's methods.`)
}

function callSignal(options: CallOptions): { signal: AbortSignal; timeout: AbortSignal } {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  return { signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]), timeout }
}

function callFailure(error: unknown, options: CallOptions, timeout: AbortSignal, what: string): GatewayError {
  if (options.signal?.aborted === true) return new GatewayError('client/aborted', `${what}: stopped.`)
  if (timeout.aborted) {
    return new GatewayError('client/timeout', `${what}: the agent did not answer within ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s.`)
  }
  if (error instanceof BodyTooLarge) {
    return new GatewayError('client/too-large', `${what}: the agent's answer is larger than ${sizeText(error.limit)}, so Fieldbook stopped reading it.`)
  }
  // What fetch throws for a redirect it was told not to follow.
  if (error instanceof TypeError && error.cause instanceof Error && error.cause.message === 'unexpected redirect') {
    return new GatewayError('client/http', `${what}: the agent answered with a redirect, which Fieldbook does not follow.`)
  }
  return new GatewayError('client/unreachable', `${what}: the agent did not answer (${describeCause(error)}).`)
}

/**
 * What the promise settles with, unless `ms` pass or the signal stops the wait first: then what `late` or `stopped`
 * makes. The promise must not reject.
 */
function settledWithin<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  late: () => GatewayError,
  stopped: () => GatewayError,
): Promise<T | GatewayError> {
  return new Promise((resolve) => {
    const finish = (outcome: T | GatewayError): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = (): void => {
      finish(stopped())
    }
    const timer = setTimeout(() => {
      finish(late())
    }, Math.max(0, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    void promise.then(finish)
  })
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return data.toString('utf8')
}
