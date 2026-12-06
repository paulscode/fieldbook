// One session's proxy: an HTTP proxy on a unix socket of its own, which the sandbox script mounts into each of that
// session's commands (sandbox-runner.ts), and a forwarder in the command's own empty network hands it what the
// command sends to 127.0.0.1:3128. So which session a connection belongs to is decided by which socket it arrives on,
// which the script chose from the session ID dsh gave it, outside the sandbox: a command cannot reach another
// session's socket, since the folder they are in is hidden from commands.
//
// It understands two requests: HTTP CONNECT (`CONNECT host:443`), for HTTPS and anything else in a tunnel, and a
// plain HTTP request in absolute form (`GET http://host/path`), which it sends on with its hop-by-hop headers taken out
// and `Host` set to the address's host. Each asks the policy first (policy.ts), which may ask the person; refused, the
// command gets a status (403, 502, 503 or 504) with the reason in words, and a header `X-Fieldbook-Proxy` naming it.
//
// Limits, per session: MAX_CONNECTIONS connections at once (one more is refused with 503); MAX_BYTES through it in
// all, both ways (then every connection is closed, and new ones refused, until the session is over); and each
// connection closed after IDLE_MS with nothing sent either way. When the session ends, or dsh or the supervisor
// stops, every connection is closed at once; when the person forgets their answer for a site, every connection let
// through to it (closeSite).
import { timingSafeEqual } from 'node:crypto'
import { closeSync, constants, openSync } from 'node:fs'
import { chmod, lstat, rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { PROXY_USER } from '../seatbelt-runner.ts'
import type { NetworkPolicy, Verdict } from './policy.ts'
import { connectSite, httpTarget, siteKey } from './sites.ts'
import type { Site } from './sites.ts'

/** The most connections a session's commands may have open through the proxy at once. */
export const MAX_CONNECTIONS = 64

/** The most bytes a session's commands may send and receive through the proxy, together: 16 GiB. */
export const MAX_BYTES = 16 * 1024 ** 3

/** A connection with nothing sent either way for this long is closed: five minutes. */
export const IDLE_MS = 5 * 60_000

/** The longest path a unix socket can be made at on Linux, in bytes, its final NUL left out. */
const MAX_SOCKET_PATH = 107

/** How long connecting to a site may take. */
const CONNECT_MS = 15_000

/** How long a client may take to send a request's headers. */
const HEADERS_MS = 30_000

/** Headers that belong to one hop, never sent on (RFC 9110 §7.6.1), with those a proxy alone reads. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

export interface SessionProxyOptions {
  readonly socketPath: string
  /** The session whose commands the socket is for. */
  readonly sessionId: string
  readonly policy: NetworkPolicy
  /** Connect to an address: tests stand in for it. */
  readonly connect?: (address: string, port: number) => Socket
  readonly limits?: { readonly maxConnections?: number; readonly maxBytes?: number; readonly idleMs?: number }
  readonly log?: (line: string) => void
  /**
   * For a proxy on the loopback (macOS), which any program on this computer can connect to: the session's secret, which
   * every request must carry as its Proxy-Authorization (Basic, user `fieldbook`). The sandbox script puts it in the
   * command's proxy variables (`http://fieldbook:<secret>@127.0.0.1:<port>`); nothing else knows it. Without it, a
   * request is refused with 407, and asks the person nothing.
   */
  readonly secret?: string | undefined
}

export class SessionProxy {
  readonly sessionId: string
  /** The unix socket it listens on; empty for one on the loopback (listenLoopback). */
  readonly socketPath: string
  /** The loopback port it listens on (listenLoopback, macOS); `undefined` for one on a unix socket. */
  #port: number | undefined
  readonly #options: SessionProxyOptions
  readonly #server: Server
  readonly #clients = new Set<Socket>()
  readonly #upstreams = new Set<Socket>()
  /**
   * The sites each client's connection was let through to (a plain HTTP client may ask for several), each as the
   * session whose answers let it through (the policy's root) and its siteKey: `root\0siteKey`.
   */
  readonly #reached = new Map<Socket, Set<string>>()
  readonly #closing = new AbortController()
  #bytes = 0
  #overLimit = false
  /** The descriptor of the socket's folder, while the server listens through it (a long path). */
  #folder: number | undefined
  /** The socket file's inode, once listening. */
  #inode: number | undefined

  private constructor(options: SessionProxyOptions) {
    this.#options = options
    this.sessionId = options.sessionId
    this.socketPath = options.socketPath
    this.#server = createServer({ maxHeaderSize: 16 * 1024, headersTimeout: HEADERS_MS, requestTimeout: 0, keepAliveTimeout: 5000 })
    // A client that ends its side once it has sent its request (HTTP/1.0 clients, `nc -N`) still gets the answer.
    ;(this.#server as Server & { httpAllowHalfOpen: boolean }).httpAllowHalfOpen = true
    this.#server.on('connection', (socket: Socket) => this.#accept(socket))
    this.#server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.#tunnel(req, socket as Socket, head))
    this.#server.on('request', (req: IncomingMessage, res: ServerResponse) => void this.#forward(req, res))
    this.#server.on('clientError', (_error, socket: Duplex) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      else socket.destroy()
    })
  }

  /**
   * Listen on the session's socket: whatever socket is at its path first is removed (a socket of an earlier
   * supervisor's); anything else there is refused.
   */
  static async listen(options: SessionProxyOptions): Promise<SessionProxy> {
    try {
      const found = await lstat(options.socketPath)
      if (!found.isSocket()) throw new Error(`${options.socketPath} is there and is not a socket.`)
      await rm(options.socketPath, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const proxy = new SessionProxy(options)
    // A socket's path holds 107 bytes at most, and a session's in a long data folder can be longer: then it is made
    // through the folder's descriptor, /proc/self/fd/N/<name>, which is short, and names the same place. Node removes
    // the socket file when the server closes, by the path it listened on: so the descriptor stays open as long as the
    // server does, and that path names the same folder until then.
    const long = Buffer.byteLength(options.socketPath) > MAX_SOCKET_PATH
    const folder = long ? openSync(dirname(options.socketPath), constants.O_RDONLY | constants.O_DIRECTORY) : undefined
    proxy.#folder = folder
    try {
      const at = folder === undefined ? options.socketPath : `/proc/self/fd/${folder}/${basename(options.socketPath)}`
      await new Promise<void>((resolve, reject) => {
        proxy.#server.once('error', reject)
        proxy.#server.listen(at, () => {
          proxy.#server.off('error', reject)
          resolve()
        })
      })
      await chmod(options.socketPath, 0o600)
      proxy.#inode = (await lstat(options.socketPath)).ino
    } catch (error) {
      await new Promise<void>((resolve) => proxy.#server.close(() => resolve()))
      proxy.#releaseFolder()
      throw error
    }
    return proxy
  }

  /**
   * Listen on a port of 127.0.0.1 that the system picks, for macOS, where commands share the computer's loopback and
   * the sandbox's profile allows each command only its session's port (seatbelt-runner.ts): the supervisor writes the
   * port where the script reads it (proxy/network.ts).
   */
  static async listenLoopback(options: Omit<SessionProxyOptions, 'socketPath'>): Promise<SessionProxy> {
    const proxy = new SessionProxy({ ...options, socketPath: '' })
    await new Promise<void>((resolve, reject) => {
      proxy.#server.once('error', reject)
      proxy.#server.listen(0, '127.0.0.1', () => {
        proxy.#server.off('error', reject)
        resolve()
      })
    })
    const address = proxy.#server.address()
    if (address === null || typeof address === 'string') {
      await new Promise<void>((resolve) => proxy.#server.close(() => resolve()))
      throw new Error('the proxy could not tell which port it listens on.')
    }
    proxy.#port = address.port
    return proxy
  }

  /**
   * A session's proxy that listens on nothing of its own, for Windows, where every session's proxy is reached on the one
   * port setup's network filters let fieldbook-sandbox reach (shared-port.ts): that listener reads which session's
   * secret a connection's first request carries, and hands the connection here (adopt). `port` is the shared port, as
   * the session's file says it to the runner.
   */
  static shared(options: Omit<SessionProxyOptions, 'socketPath'> & { readonly secret: string; readonly port: number }): SessionProxy {
    const proxy = new SessionProxy({ ...options, socketPath: '' })
    proxy.#port = options.port
    return proxy
  }

  /**
   * Take a connection the shared listener accepted, with what it read of it put back: from here it is this session's,
   * under its limits, and each request on it must still carry this session's secret.
   */
  adopt(socket: Socket): void {
    if (this.#closing.signal.aborted) {
      socket.destroy()
      return
    }
    this.#server.emit('connection', socket)
  }

  /** Whether it was closed. */
  get closed(): boolean {
    return this.#closing.signal.aborted
  }

  /** The loopback port it listens on, for one made by listenLoopback. */
  get port(): number | undefined {
    return this.#port
  }

  #releaseFolder(): void {
    if (this.#folder !== undefined) closeSync(this.#folder)
    this.#folder = undefined
  }

  /** Bytes sent and received through it so far, and the connections open now. */
  get stats(): { readonly bytes: number; readonly connections: number } {
    return { bytes: this.#bytes, connections: this.#clients.size }
  }

  /** Stop listening (the socket file goes), and close every connection at once. */
  async close(): Promise<void> {
    this.#closing.abort()
    // One made by shared() never listened: its server closes at once, and says it was not running.
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()))
    for (const socket of [...this.#clients, ...this.#upstreams]) socket.destroy()
    await closed
    this.#releaseFolder()
    if (this.#port !== undefined) return
    // Node removed the file as the server closed; whatever is at the path now is removed only if it is still this
    // proxy's own socket (the same file), never one made there since.
    const there = await lstat(this.socketPath).catch(() => undefined)
    if (there !== undefined && there.isSocket() && there.ino === this.#inode) await rm(this.socketPath, { force: true }).catch(() => undefined)
  }

  get #limits(): { maxConnections: number; maxBytes: number; idleMs: number } {
    const limits = this.#options.limits
    return { maxConnections: limits?.maxConnections ?? MAX_CONNECTIONS, maxBytes: limits?.maxBytes ?? MAX_BYTES, idleMs: limits?.idleMs ?? IDLE_MS }
  }

  #accept(socket: Socket): void {
    const { maxConnections, idleMs } = this.#limits
    if (this.#closing.signal.aborted || this.#overLimit || this.#clients.size >= maxConnections) {
      const reason = this.#overLimit
        ? "This session's commands have sent and received as much through Fieldbook's proxy as it allows, so it takes no more connections."
        : `This session's commands already have ${maxConnections} connections open through Fieldbook's proxy, which is as many as it allows.`
      socket.on('error', () => undefined)
      socket.end(refusalText(503, 'busy', reason))
      return
    }
    this.#clients.add(socket)
    socket.once('close', () => {
      this.#clients.delete(socket)
      this.#reached.delete(socket)
    })
    socket.on('error', () => socket.destroy())
    socket.setTimeout(idleMs, () => socket.destroy())
    this.#meter(socket)
  }

  /** Count the bytes a socket receives; over the limit, everything closes. */
  #meter(socket: Socket): void {
    socket.on('data', (chunk: Buffer) => {
      this.#bytes += chunk.length
      if (this.#bytes > this.#limits.maxBytes && !this.#overLimit) {
        this.#overLimit = true
        this.#options.log?.(`network: session ${this.sessionId} passed ${this.#limits.maxBytes} bytes through the proxy; its connections are closed`)
        for (const open of [...this.#clients, ...this.#upstreams]) open.destroy()
      }
    })
  }

  /**
   * Close every connection a session's answer for a site (by siteKey) let through, and whatever it was connected to:
   * the person forgot that answer. `root` is the session whose answers they are, as the policy decided each connection
   * under, never worked out again here. One being connected now is closed as well. @returns how many were closed.
   */
  closeSite(root: string, key: string): number {
    let closed = 0
    const reached = `${root}\0${key}`
    for (const [client, keys] of [...this.#reached]) {
      if (!keys.has(reached)) continue
      client.destroy()
      closed += 1
    }
    return closed
  }

  /** Ask the policy, with a signal that aborts when the client goes or the proxy closes. */
  async #decide(client: Socket, site: Site): Promise<Verdict> {
    const gone = new AbortController()
    const onClose = (): void => gone.abort()
    client.once('close', onClose)
    // Not idle while it waits for the person's answer, which may take longer than IDLE_MS: it gets that answer.
    client.setTimeout(0)
    try {
      let root = this.sessionId
      const verdict = await this.#options.policy.check(this.sessionId, site, AbortSignal.any([gone.signal, this.#closing.signal]), (decided) => (root = decided))
      if (verdict.ok && !client.destroyed) {
        const keys = this.#reached.get(client) ?? new Set<string>()
        keys.add(`${root}\0${siteKey(site)}`)
        this.#reached.set(client, keys)
      }
      return verdict
    } finally {
      client.off('close', onClose)
      if (!client.destroyed) client.setTimeout(this.#limits.idleMs, () => client.destroy())
    }
  }

  /** Connect to the first of the addresses that answers. */
  async #connectUpstream(addresses: readonly string[], port: number): Promise<Socket | undefined> {
    for (const address of addresses) {
      if (this.#closing.signal.aborted) return undefined
      const socket = await new Promise<Socket | undefined>((resolve) => {
        const upstream = this.#options.connect?.(address, port) ?? netConnect({ host: address, port, allowHalfOpen: true })
        const timer = setTimeout(() => {
          upstream.destroy()
          resolve(undefined)
        }, CONNECT_MS)
        upstream.once('connect', () => {
          clearTimeout(timer)
          resolve(upstream)
        })
        upstream.once('error', () => {
          clearTimeout(timer)
          upstream.destroy()
          resolve(undefined)
        })
      })
      if (socket !== undefined) {
        this.#upstreams.add(socket)
        socket.once('close', () => this.#upstreams.delete(socket))
        socket.on('error', () => socket.destroy())
        socket.setTimeout(this.#limits.idleMs, () => socket.destroy())
        this.#meter(socket)
        return socket
      }
    }
    return undefined
  }

  /** Whether a request carries the session's secret, where the proxy has one. */
  #authorised(req: IncomingMessage): boolean {
    const secret = this.#options.secret
    if (secret === undefined) return true
    const given = Buffer.from(req.headers['proxy-authorization'] ?? '')
    const wanted = Buffer.from(`Basic ${Buffer.from(`${PROXY_USER}:${secret}`).toString('base64')}`)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }

  async #tunnel(req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    if (!this.#authorised(req)) {
      client.end(refusalText(407, 'not-this-session', NOT_THIS_SESSION, ['Proxy-Authenticate: Basic realm="fieldbook"']))
      return
    }
    const site = connectSite(req.url ?? '')
    if (site === undefined) {
      client.end(refusalText(400, 'bad-request', 'Fieldbook\'s proxy takes CONNECT host:port, with a host name or an IP address and a port.'))
      return
    }
    const verdict = await this.#decide(client, site)
    if (client.destroyed) return
    if (!verdict.ok) {
      client.end(refusalText(verdict.status, verdict.code, verdict.reason))
      return
    }
    const upstream = await this.#connectUpstream(verdict.addresses, site.port)
    if (client.destroyed) {
      upstream?.destroy()
      return
    }
    if (upstream === undefined) {
      client.end(refusalText(502, 'unreachable', `Fieldbook's proxy could not connect to ${site.host} on port ${site.port}.`))
      return
    }
    client.write('HTTP/1.1 200 Connection established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    client.pipe(upstream)
    upstream.pipe(client)
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
  }

  async #forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const client = req.socket
    if (!this.#authorised(req)) {
      respond(res, 407, 'not-this-session', NOT_THIS_SESSION, { 'Proxy-Authenticate': 'Basic realm="fieldbook"' })
      return
    }
    const target = httpTarget(req.url ?? '')
    if (target === undefined) {
      respond(res, 400, 'bad-request', "This is Fieldbook's proxy for the agent's commands: it takes CONNECT host:port, or a request for an http:// address in full.")
      return
    }
    const { site, path } = target
    const verdict = await this.#decide(client, site)
    if (client.destroyed) return
    if (!verdict.ok) {
      respond(res, verdict.status, verdict.code, verdict.reason)
      return
    }
    const upstream = await this.#connectUpstream(verdict.addresses, site.port)
    if (client.destroyed) {
      upstream?.destroy()
      return
    }
    if (upstream === undefined) {
      respond(res, 502, 'unreachable', `Fieldbook's proxy could not connect to ${site.host} on port ${site.port}.`)
      return
    }
    const headers: OutgoingHttpHeaders = {}
    const named = connectionHeaders(req.headers['connection'])
    for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index] ?? ''
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) || named.has(lower) || lower === 'host') continue
      const value = req.rawHeaders[index + 1] ?? ''
      const before = headers[name]
      headers[name] = before === undefined ? value : [...(Array.isArray(before) ? before : [String(before)]), value]
    }
    headers['Host'] = site.port === 80 ? hostForHeader(site.host) : `${hostForHeader(site.host)}:${site.port}`
    headers['Connection'] = 'close'
    // A body sent in chunks, without a length: sent on in chunks too, whatever the method (Node frames no body of a
    // GET, DELETE or OPTIONS by itself, and the body would be lost or read as a next request).
    if (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] !== undefined) headers['Transfer-Encoding'] = 'chunked'
    const outgoing = httpRequest({ method: req.method, path, headers, setHost: false, createConnection: () => upstream })
    outgoing.on('response', (incoming) => {
      const back: [string, string][] = []
      const backNamed = connectionHeaders(incoming.headers['connection'])
      for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
        const name = incoming.rawHeaders[index] ?? ''
        const lower = name.toLowerCase()
        if (HOP_BY_HOP.has(lower) || backNamed.has(lower)) continue
        back.push([name, incoming.rawHeaders[index + 1] ?? ''])
      }
      res.writeHead(incoming.statusCode ?? 502, incoming.statusMessage, back.flat())
      incoming.pipe(res)
      incoming.on('error', () => res.destroy())
    })
    outgoing.on('error', () => {
      if (!res.headersSent) respond(res, 502, 'unreachable', `${site.host} closed the connection before it answered.`)
      else res.destroy()
    })
    req.pipe(outgoing)
    res.once('close', () => upstream.destroy())
  }
}

function hostForHeader(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

/** The headers a Connection header names, which belong to that hop too. */
function connectionHeaders(value: string | string[] | undefined): Set<string> {
  const text = Array.isArray(value) ? value.join(',') : (value ?? '')
  return new Set(text.split(',').map((name) => name.trim().toLowerCase()).filter((name) => name !== ''))
}

export const NOT_THIS_SESSION = "This is Fieldbook's proxy for one session's commands, and the request does not carry that session's secret."

const STATUS_TEXT: Readonly<Record<number, string>> = { 400: 'Bad Request', 403: 'Forbidden', 407: 'Proxy Authentication Required', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' }

/** A refusal as a whole HTTP response, for a socket the HTTP server no longer manages (CONNECT, and connections refused). */
export function refusalText(status: number, code: string, reason: string, extra: readonly string[] = []): string {
  const body = `${reason}\n`
  return [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}`,
    ...extra,
    'Content-Type: text/plain; charset=utf-8',
    `X-Fieldbook-Proxy: ${code}`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n')
}

function respond(res: ServerResponse, status: number, code: string, reason: string, extra: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = `${reason}\n`
  res.writeHead(status, { ...extra, 'Content-Type': 'text/plain; charset=utf-8', 'X-Fieldbook-Proxy': code, 'Content-Length': Buffer.byteLength(body), Connection: 'close' })
  res.end(body)
}
