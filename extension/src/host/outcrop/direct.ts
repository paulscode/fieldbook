// Asking the server directly, never through a proxy. VS Code patches the extension host's `fetch`, and the `http`
// and `https` modules extensions load, so that their requests go through the proxy VS Code is set to use
// (`http.proxy`, or the system's): the status request carries this computer's token in its header, and it must reach
// the server alone. So the monitor's requests go through this small HTTP/1.1 client, made on `node:net` and
// `node:tls`, which VS Code does not patch: one connection per request, closed after the answer.
import { connect as connectTcp } from 'node:net'
import type { Socket } from 'node:net'
import * as tls from 'node:tls'

/** What `fetch` takes and gives, as far as Fieldbook's requests to the server need it. */
export interface DirectInit {
  /** GET when left out. */
  readonly method?: 'GET' | 'DELETE' | 'POST'
  readonly headers: Readonly<Record<string, string>>
  /** A POST's body, with its `content-type` among the headers. */
  readonly body?: string | undefined
  readonly signal: AbortSignal
  /** Only `error`: a redirect fails, as `fetch` does with it. */
  readonly redirect: 'error'
  /**
   * The most of the body the caller takes, in bytes: once more than this and the answer's head have come, the
   * connection is closed and the answer is `tooLarge`. The shared client's limit for each request (64 KiB for
   * `/health`, 1 MiB for the status); MAX_ANSWER_BYTES when left out.
   */
  readonly maxBytes?: number
  /**
   * The server's own certificate authority, PEM, trusted for this request besides those the computer trusts: the
   * shared client gives it only for an `https:` request to the server it was kept for (config.json's caSha256).
   */
  readonly ca?: string | undefined
}

export interface DirectResponse {
  readonly status: number
  text(): Promise<string>
  /** More came than `maxBytes` allows, and the rest was not read. */
  readonly tooLarge?: boolean
}

/** The most an answer may be when the caller sets no limit: `/health` and the status are a few kilobytes. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024
/** What an answer's head, and a chunked body's framing, may add to the body's limit. */
const HEAD_ALLOWANCE_BYTES = 64 * 1024

/** A request to an `http:` or `https:` address, straight to the host it names. */
export function directFetch(url: URL, init: DirectInit): Promise<DirectResponse> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new TypeError(`Fieldbook asks only http and https addresses, not ${url.protocol}`))
      return
    }
    for (const [name, value] of Object.entries(init.headers)) {
      if (!/^[A-Za-z0-9-]+$/.test(name) || /[\r\n]/.test(value)) {
        reject(new TypeError('A header cannot be sent: it has a line break, or its name is not one.'))
        return
      }
    }
    if (init.signal.aborted) {
      reject(abortError(init.signal))
      return
    }
    const secure = url.protocol === 'https:'
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = url.port === '' ? (secure ? 443 : 80) : Number(url.port)
    const socket: Socket = secure ? tls.connect({ host, port, servername: isIp(host) ? undefined : host, ALPNProtocols: ['http/1.1'], ...certificates(init.ca) }) : connectTcp({ host, port })
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (error: Error | undefined, response?: DirectResponse): void => {
      if (settled) return
      settled = true
      init.signal.removeEventListener('abort', onAbort)
      socket.destroy()
      if (error !== undefined) reject(error)
      else if (response !== undefined) resolve(response)
    }
    const onAbort = (): void => finish(abortError(init.signal))
    init.signal.addEventListener('abort', onAbort, { once: true })
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const lines = [`${init.method ?? 'GET'} ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, 'Connection: close', 'Accept-Encoding: identity', 'User-Agent: Fieldbook']
      for (const [name, value] of Object.entries(init.headers)) lines.push(`${name}: ${value}`)
      if (init.body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(init.body, 'utf8')}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n${init.body ?? ''}`)
    })
    /** The answer, once it is whole: at the end of the connection, or as soon as its length says it has all come. */
    const answered = (ended: boolean): void => {
      try {
        const answer = parseAnswer(Buffer.concat(chunks), ended)
        if (answer === undefined) {
          if (ended) throw new Error('The connection closed before the whole answer came.')
          return
        }
        if (answer.status >= 300 && answer.status < 400) throw new TypeError(`The server answered with a redirect (HTTP ${answer.status}), which Fieldbook does not follow.`)
        if (Buffer.byteLength(answer.body, 'utf8') > maxBytes) finish(undefined, { status: answer.status, tooLarge: true, text: () => Promise.resolve('') })
        else finish(undefined, { status: answer.status, text: () => Promise.resolve(answer.body) })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    }
    const maxBytes = Math.min(init.maxBytes ?? MAX_ANSWER_BYTES, MAX_ANSWER_BYTES)
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes + HEAD_ALLOWANCE_BYTES) {
        finish(undefined, { status: 0, tooLarge: true, text: () => Promise.resolve('') })
        return
      }
      chunks.push(chunk)
      answered(false)
    })
    socket.once('error', (error) => finish(error))
    socket.once('end', () => answered(true))
    socket.once('close', () => answered(true))
  })
}

/**
 * An HTTP/1.1 answer: its status and its body, as text; `undefined` while it is not whole (a body with neither a
 * length nor chunks is whole only when the connection ends, which the caller knows).
 */
export function parseAnswer(raw: Buffer, ended = false): { status: number; body: string } | undefined {
  const end = raw.indexOf('\r\n\r\n')
  if (end === -1) return undefined
  const head = raw.subarray(0, end).toString('latin1').split('\r\n')
  const status = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(head[0] ?? '')
  if (status === null) throw new Error('The server did not answer in HTTP.')
  const headers = new Map<string, string>()
  for (const line of head.slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  let body: Buffer | undefined = raw.subarray(end + 4)
  const code = Number(status[1])
  const length = headers.get('content-length')
  if (/(^|,)\s*chunked\s*$/i.test(headers.get('transfer-encoding') ?? '')) body = unchunk(body)
  else if (length !== undefined && /^\d+$/.test(length)) body = body.length < Number(length) ? undefined : body.subarray(0, Number(length))
  else if (!ended && code !== 204 && code !== 304) body = undefined
  return body === undefined ? undefined : { status: code, body: new TextDecoder('utf-8').decode(body) }
}

/** A chunked body, put back together; `undefined` while not all of it has come. */
function unchunk(body: Buffer): Buffer | undefined {
  const parts: Buffer[] = []
  let at = 0
  for (;;) {
    const lineEnd = body.indexOf('\r\n', at)
    if (lineEnd === -1) return undefined
    const size = Number.parseInt(body.subarray(at, lineEnd).toString('latin1').split(';')[0] ?? '', 16)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('The server sent an answer Fieldbook cannot read.')
    if (size === 0) return Buffer.concat(parts)
    const start = lineEnd + 2
    if (body.length < start + size + 2) return undefined
    parts.push(body.subarray(start, start + size))
    at = start + size + 2
  }
}

/**
 * The authorities a certificate may come from: Node's own, any extra ones, and the system's, where Node can say; and
 * the server's own, where the request carries it.
 */
export function certificates(serverCa?: string): { ca?: string[] } {
  const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates
  let known: string[] | undefined
  if (get !== undefined) {
    try {
      known = [...new Set([...get('default'), ...get('system')])]
    } catch {
      known = undefined
    }
  }
  if (serverCa === undefined) return known === undefined ? {} : { ca: known }
  return { ca: [...(known ?? tls.rootCertificates), serverCa] }
}

function isIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('The request was stopped.', 'AbortError')
}
