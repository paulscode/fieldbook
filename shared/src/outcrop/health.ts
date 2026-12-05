// Outcrop's public `/health`: is the server there, is its model loaded, and what does it offer.
import { getJson, OutcropError, serverOrigin } from './http.ts'
import type { RequestOptions } from './http.ts'
import { flag, isObject, record, strings, text, wholeOrNull } from './values.ts'

/** The most of a `/health` answer this client reads: Outcrop's is about 300 bytes. */
const MAX_HEALTH_BYTES = 64 * 1024

/**
 * What `/health` says. Every field is `null` when the server did not send it, or sent something of another type:
 * older servers lack the newer fields, and nothing here fails because of one.
 */
export interface OutcropHealth {
  /** `ok`; `loading` (the model is loading); `switching` (to another preset); `unavailable`; or newer. */
  readonly status: string | null
  /** `strata` for Outcrop. */
  readonly service: string | null
  /** The model's plain ID. */
  readonly model: string | null
  /** The model's context window, in tokens. */
  readonly maxContext: number | null
  /** The model reads pictures. */
  readonly images: boolean | null
  /** The model is loaded and ready to answer. */
  readonly loaded: boolean | null
  /** Requests need a token. */
  readonly apiKey: boolean | null
  /** `enforced`, or `open` while an administrator has opened the server to requests without a token. */
  readonly auth: string | null
  /** Outcrop's gateway version. */
  readonly gateway: string | null
  /**
   * What the server offers beyond the model API: `status`, `self-revoke`, `pairing`, `ca`. `null` on a server too old
   * to say, which offers none of them.
   */
  readonly features: readonly string[] | null
  /** `open` or `closed`, on a server that offers pairing. */
  readonly pairing: string | null
  /**
   * Where the API answers over HTTPS: its port, and whether the server gives the certificate authority that signs it
   * (`ca`, its route). `null` without HTTPS, or on a server too old to say. No fingerprint: /health travels over plain
   * HTTP, where it could be changed.
   */
  readonly https: { readonly port: number; readonly ca: boolean } | null
  /**
   * Where the server's Outcrop console is, as the server says: an absolute address, as sent (`null` when it does not
   * say). Not checked here: /health travels over plain HTTP, and a client opens it only on the server's own host.
   */
  readonly console: string | null
  /** On StartOS only: where the StartOS dashboard of the box is, as sent; `null` elsewhere. Not checked here either. */
  readonly startos: string | null
}

/**
 * Ask a server for its `/health`. No token is sent: the endpoint is public.
 * @param serverUrl - the server's address, as config.json has it (`http://name:port` or `https://name[:port]`).
 * @throws OutcropError when the server cannot be reached or does not answer with a JSON object.
 */
export async function getHealth(serverUrl: string, options: RequestOptions = {}): Promise<OutcropHealth> {
  const origin = serverOrigin(serverUrl)
  const { status, body } = await getJson(new URL('/health', origin), {}, options, MAX_HEALTH_BYTES)
  if (status !== 200) throw new OutcropError('http', `${origin.host} answered /health with HTTP ${status}. Is it an Outcrop server?`, status)
  if (!isObject(body)) throw new OutcropError('invalid-answer', `${origin.host} did not answer /health with what an Outcrop server sends.`)
  return parseHealth(body)
}

/** Read a `/health` answer. Anything missing or of the wrong type becomes `null`. */
export function parseHealth(value: unknown): OutcropHealth {
  const health = record(value)
  return {
    status: text(health['status']),
    service: text(health['service']),
    model: text(health['model']),
    maxContext: wholeOrNull(health['max_context']),
    images: flag(health['images']),
    loaded: flag(health['loaded']),
    apiKey: flag(health['api_key']),
    auth: text(health['auth']),
    gateway: text(health['gateway']),
    features: strings(health['features']),
    pairing: text(health['pairing']),
    https: httpsOf(health['https']),
    console: text(health['console']),
    startos: text(health['startos']),
  }
}

function httpsOf(value: unknown): OutcropHealth['https'] {
  if (!isObject(value)) return null
  const port = wholeOrNull(value['port'])
  if (port === null || port < 1 || port > 65535) return null
  return { port, ca: typeof value['ca'] === 'string' && value['ca'] !== '' }
}
