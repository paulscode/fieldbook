// The proxy's one port on Windows (WINDOWS-W1 §3, D4). Setup's network filters let fieldbook-sandbox reach 127.0.0.1 on
// one fixed port and nothing else (setup/windows/sandbox-elevated.ps1: the port is kept in
// HKLM\SOFTWARE\Fieldbook\Sandbox, ProxyPort), and changing a filter needs an administrator: so every session's proxy is
// reached on that port, and sessions are told apart by their secrets, as on macOS each session's port is guarded by
// its own (network.ts writes `<port> <secret>` in the session's file, which the runner reads for its command's proxy
// variables, `http://fieldbook:<secret>@127.0.0.1:<port>`).
//
// A connection is read up to the end of its first request's headers (at most MAX_HEAD bytes, within HEADERS_MS), and
// its Proxy-Authorization looked up among the sessions' secrets: one that carries none, or no session's, gets 407
// and is closed, and asks the person nothing; one that carries a session's is handed to that session's proxy with what
// was read put back (SessionProxy.adopt), which counts it against that session's limits and checks the secret again on
// each request.
//
// It listens as long as the supervisor runs with the proxy (not only while sessions do): while the port is free, a
// program of fieldbook-sandboxnet (whose commands have the network, and no filter) could take it, and fieldbook-
// sandbox's commands would reach that program instead. Windows' own rules keep the port while it listens (measured on
// the test machine, W3: another account's bind of 127.0.0.1 on it is refused, with SO_REUSEADDR as well; a bind of
// 0.0.0.0 on it is allowed, as for any socket, but connections to 127.0.0.1 come here, to the more specific one). A port
// taken when the proxy starts is said (ProxyPortTakenError), and nothing listens: commands then have no network.
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { PROXY_USER } from '../seatbelt-runner.ts'
import { NOT_THIS_SESSION, refusalText } from './server.ts'
import type { SessionProxy } from './server.ts'

/** The most a connection may send before the end of its first request's headers. */
export const MAX_HEAD = 16 * 1024

/**
 * How long a connection may take to send them: short, since every session shares MAX_PENDING (a client that has its
 * secret sends it in its first bytes).
 */
const HEADERS_MS = 5_000

/** How long a refused connection is given to read its answer before it is closed whatever the other side does. */
const LINGER_MS = 2_000

/** The most connections waiting to say whose they are, at once: more are closed. */
const MAX_PENDING = 256

/** The fixed port is taken by another program. */
export class ProxyPortTakenError extends Error {
  override name = 'ProxyPortTakenError'
  readonly port: number
  constructor(port: number, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    super(
      code === 'EACCES'
        ? `Windows does not let Fieldbook's proxy listen on 127.0.0.1 port ${String(port)}, the port setup kept for it: Windows may have reserved it since (an excluded port range), or another program holds it (${cause instanceof Error ? cause.message : String(cause)}); running setup again picks another`
        : `another program listens on 127.0.0.1 port ${String(port)}, the port setup kept for Fieldbook's proxy (${cause instanceof Error ? cause.message : String(cause)})`,
    )
    this.port = port
  }
}

/** The Proxy-Authorization header value a session's secret gives (Basic, user `fieldbook`). */
export function authorizationFor(secret: string): string {
  return `Basic ${Buffer.from(`${PROXY_USER}:${secret}`).toString('base64')}`
}

/** A header value as the map knows it: its SHA-256, so that a lookup does not compare secrets byte by byte. */
function keyOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * The value of a request head's Proxy-Authorization header (the first), its whitespace trimmed; undefined when there is
 * none. `head` is the request line and headers, up to the blank line.
 */
export function proxyAuthorization(head: string): string | undefined {
  for (const line of head.split('\r\n').slice(1)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    if (line.slice(0, colon).trim().toLowerCase() === 'proxy-authorization') return line.slice(colon + 1).trim()
  }
  return undefined
}

export class SharedProxyPort {
  /** The port it listens on (the one asked for; the system's pick where 0 was asked, in tests). */
  readonly port: number
  readonly #server: Server
  readonly #sessions = new Map<string, SessionProxy>()
  readonly #pending = new Set<Socket>()
  #closed = false

  private constructor(port: number, server: Server) {
    this.port = port
    this.#server = server
    server.on('connection', (socket: Socket) => this.#accept(socket))
  }

  /**
   * Listen on 127.0.0.1 at the fixed port.
   * @throws ProxyPortTakenError when another program has it; another error when it cannot be listened on at all.
   */
  static async listen({ port, host = '127.0.0.1', log }: { port: number; host?: string; log?: (line: string) => void }): Promise<SharedProxyPort> {
    const server = createServer({ allowHalfOpen: true, pauseOnConnect: false })
    await new Promise<void>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? new ProxyPortTakenError(port, error) : error))
      // exclusive: this process alone listens on it (never shared with a cluster's workers).
      server.listen({ port, host, exclusive: true }, () => resolve())
    })
    server.removeAllListeners('error')
    server.on('error', (error) => log?.(`network: the proxy's port: ${error.message}`))
    const address = server.address()
    return new SharedProxyPort(typeof address === 'object' && address !== null ? address.port : port, server)
  }

  /** A session's proxy, reached with its secret from now on. */
  add(secret: string, proxy: SessionProxy): void {
    this.#sessions.set(keyOf(authorizationFor(secret)), proxy)
  }

  /** A session's proxy no longer reached here. */
  remove(proxy: SessionProxy): void {
    for (const [key, there] of this.#sessions) if (there === proxy) this.#sessions.delete(key)
  }

  /** How many sessions are reached here: for tests. */
  get sessions(): number {
    return this.#sessions.size
  }

  /** Stop listening, and close the connections still waiting to say whose they are. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()))
    for (const socket of this.#pending) socket.destroy()
    this.#sessions.clear()
    await closed
  }

  #accept(socket: Socket): void {
    socket.on('error', () => socket.destroy())
    if (this.#closed || this.#pending.size >= MAX_PENDING) {
      socket.destroy()
      return
    }
    this.#pending.add(socket)
    let head = Buffer.alloc(0)
    const done = (): void => {
      this.#pending.delete(socket)
      socket.off('data', onData)
      socket.setTimeout(0)
    }
    const refuse = (status: number, code: string, reason: string, extra: readonly string[] = []): void => {
      done()
      socket.end(refusalText(status, code, reason, extra))
      // Half-open sockets are kept (allowHalfOpen): one that never closes its side is closed here.
      setTimeout(() => socket.destroy(), LINGER_MS).unref()
    }
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end === -1) {
        if (head.length > MAX_HEAD) refuse(400, 'bad-request', "The request's headers are longer than Fieldbook's proxy takes.")
        return
      }
      const given = proxyAuthorization(head.subarray(0, end).toString('latin1'))
      const proxy = given === undefined ? undefined : this.#sessions.get(keyOf(given))
      if (proxy === undefined || proxy.closed) {
        refuse(407, 'not-this-session', NOT_THIS_SESSION, ['Proxy-Authenticate: Basic realm="fieldbook"'])
        return
      }
      // What was read goes back in front, held until the session's HTTP server listens: then it flows to it first.
      done()
      socket.pause()
      socket.unshift(head)
      proxy.adopt(socket)
      socket.resume()
    }
    socket.setTimeout(HEADERS_MS, () => {
      this.#pending.delete(socket)
      socket.destroy()
    })
    socket.on('data', onData)
    socket.once('close', () => this.#pending.delete(socket))
  }
}
