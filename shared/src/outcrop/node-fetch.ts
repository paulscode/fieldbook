// Sending a request to the server with Node's own `http` and `https`, where `fetch` cannot do what is needed: trust the
// server's own certificate authority for that one request (fetch takes no authority of its own), and keep a pairing on
// one address and one connection (pairing.ts). The authority is added to those Node trusts already (its own list, and
// the system's where the command made them its default), never in place of them: a server whose certificate a public
// authority signed still answers.
import { request as httpRequest } from 'node:http'
import type { Agent as HttpAgent, IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Agent as HttpsAgent } from 'node:https'
import type { LookupFunction } from 'node:net'
import * as tls from 'node:tls'
import type { FetcherInit, FetcherResponse } from './http.ts'

/** How a request is sent beyond what FetcherInit says: one connection and one address for a pairing. */
export interface NodeFetchOptions {
  /** The connections to use; a new one per request when left out. */
  readonly agent?: HttpAgent | HttpsAgent | undefined
  /** How the server's name is turned into an address; the system's when left out. */
  readonly lookup?: LookupFunction | undefined
}

/**
 * A Fetcher (http.ts) on Node's `http` and `https`. The body is read up to `init.maxBytes`, and the answer is
 * `tooLarge` past it. Redirects are never followed: a 3xx is an error, as `fetch` makes it with `redirect: 'error'`.
 */
export function nodeFetch(url: URL, init: FetcherInit, options: NodeFetchOptions = {}): Promise<FetcherResponse> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new TypeError(`Fieldbook asks only http and https addresses, not ${url.protocol}`))
      return
    }
    if (init.signal.aborted) {
      reject(abortError(init.signal))
      return
    }
    const secure = url.protocol === 'https:'
    const headers: Record<string, string> = { 'user-agent': 'Fieldbook', 'accept-encoding': 'identity', ...init.headers }
    if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body, 'utf8'))
    const common = {
      method: init.method,
      headers,
      signal: init.signal,
      ...(options.agent === undefined ? { agent: false as const } : { agent: options.agent }),
      ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
    }
    const answered = (response: IncomingMessage): void => {
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400) {
        response.destroy()
        reject(new TypeError(`The server answered with a redirect (HTTP ${status}), which Fieldbook does not follow.`))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      let tooLarge = false
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > init.maxBytes) {
          tooLarge = true
          response.destroy()
          finish()
          return
        }
        chunks.push(chunk)
      })
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        const text = tooLarge ? '' : new TextDecoder('utf-8').decode(Buffer.concat(chunks))
        const retryAfter = response.headers['retry-after']
        resolve({
          status,
          tooLarge,
          text: () => Promise.resolve(text),
          headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' && typeof retryAfter === 'string' ? retryAfter : null) },
        })
      }
      response.once('end', finish)
      response.once('error', (error) => {
        if (!done) {
          done = true
          reject(error)
        }
      })
    }
    const sent = secure
      ? httpsRequest(url, { ...common, ...(init.ca === undefined ? {} : { ca: [...trustedNow(), init.ca] }) }, answered)
      : httpRequest(url, common, answered)
    sent.once('error', reject)
    sent.end(init.body)
  })
}

/**
 * What Node trusts now, for a connection made without its own list: its default list (the fieldbook command makes it
 * Node's own certificates and the system's), or Node's own where it cannot say.
 */
function trustedNow(): string[] {
  const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates
  if (get === undefined) return [...tls.rootCertificates]
  try {
    return get('default')
  } catch {
    return [...tls.rootCertificates]
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('The request was stopped.', 'AbortError')
}
