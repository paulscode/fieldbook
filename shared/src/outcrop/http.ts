// Asking an Outcrop server for JSON, with a time limit and a limit on the answer's size, and errors that never carry
// a token.
import { BodyTooLarge, readBody, sizeText } from '../http-body.ts'
import { redactSecrets } from '../redact.ts'
import { nodeFetch } from './node-fetch.ts'
import { safeText } from './values.ts'

export type OutcropErrorCode =
  /** The server's address is not one Fieldbook can ask. */
  | 'bad-address'
  /** The token cannot be sent: it has a character no token has. */
  | 'bad-token'
  /** Nothing answered: the server is off, unreachable, or the name does not resolve. */
  | 'unreachable'
  | 'timeout'
  | 'aborted'
  /** The server refused this computer's token (401). */
  | 'unauthorized'
  /** The server refused the token from this address (403). */
  | 'forbidden'
  /** Any other HTTP status. */
  | 'http'
  /** The answer is not JSON, not an object, or larger than any Outcrop server sends. */
  | 'invalid-answer'
  /**
   * The server's certificate is not one this computer trusts for it: not signed by the server's certificate authority
   * Fieldbook keeps (server-ca.ts), nor by one the system trusts; or not for its name.
   */
  | 'certificate'

/** The most of a message an OutcropError keeps. */
const MAX_MESSAGE_LENGTH = 2000

/**
 * Something went wrong asking an Outcrop server. The message is plain and never contains a token; of a longer one
 * only the first 2,000 characters are kept, with a note of how many more there were.
 */
export class OutcropError extends Error {
  override name = 'OutcropError'
  readonly code: OutcropErrorCode
  /** The HTTP status, when there was one. */
  readonly status: number | undefined

  constructor(code: OutcropErrorCode, message: string, status?: number) {
    super(safeText(redactSecrets(message, MAX_MESSAGE_LENGTH), { newlines: true }))
    this.code = code
    this.status = status
  }
}

/**
 * What sends a request: `fetch`, or a stand-in with the same shape for the little Fieldbook asks of it. The answer is
 * read with the same limit either way: from `body` as it streams when the stand-in gives one, from `text()` when not;
 * a stand-in that reads the answer itself should stop once it passes `maxBytes`, and say so with `tooLarge`.
 */
export type Fetcher = (url: URL, init: FetcherInit) => Promise<FetcherResponse>

/** What a Fetcher is asked to send. */
export interface FetcherInit {
  readonly method: 'GET' | 'DELETE' | 'POST'
  readonly headers: Readonly<Record<string, string>>
  /** A POST's body: JSON, with its `content-type` among the headers. */
  readonly body?: string | undefined
  readonly signal: AbortSignal
  readonly redirect: 'error'
  /** The most of the answer's body the caller takes, in bytes. */
  readonly maxBytes: number
  /**
   * A certificate authority to trust for this request besides those the computer trusts, as PEM: the server's own
   * (server-ca.ts), given only for an `https:` request to the server it is kept for (RequestOptions.trust).
   */
  readonly ca?: string | undefined
}

/** What a Fetcher answers. */
export interface FetcherResponse {
  readonly status: number
  text(): Promise<string>
  /** The body as it streams, when there is one to read: what `fetch` gives. */
  readonly body?: ReadableStream<Uint8Array> | null
  /** The answer was larger than `maxBytes`, and the stand-in stopped reading it. */
  readonly tooLarge?: boolean
  /** The answer's headers, where the stand-in gives them: only `Retry-After` is read. */
  readonly headers?: { get(name: string): string | null }
}

/**
 * The certificate authority Fieldbook trusts for its server, and the origin (`https://name:port`) it is trusted for:
 * a request to any other origin is sent without it.
 */
export interface ServerTrust {
  readonly origin: string
  /** The certificate, PEM. */
  readonly ca: string
}

export interface RequestOptions {
  readonly signal?: AbortSignal | undefined
  /** Ten seconds when left out. */
  readonly timeoutMs?: number | undefined
  /**
   * What sends the request; the global `fetch` when left out. VS Code's extension host gives its own: VS Code makes
   * the global `fetch` there go through the proxy it is set to use, and the server is reached directly, never
   * through a proxy (a status request carries this computer's token).
   */
  readonly fetch?: Fetcher | undefined
  /**
   * The server's own certificate authority, trusted for its origin alone, besides what the computer trusts. Without
   * a `fetch` of the caller's, a request it applies to is sent by nodeFetch, which can be given it.
   */
  readonly trust?: ServerTrust | undefined
}

/** The origin (`http://name:port`) of a server address such as config.json's `server.url`. */
export function serverOrigin(serverUrl: string): URL {
  let url: URL
  try {
    url = new URL(serverUrl)
  } catch {
    throw new OutcropError('bad-address', "The server's address is not a URL.")
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
    throw new OutcropError('bad-address', "The server's address must start with http:// or https:// and name no user.")
  }
  return new URL(url.origin)
}

/**
 * A GET whose answer is a JSON object, of at most `maxBytes` (counted after any compression is undone). Redirects are
 * not followed, and the time limit covers the whole answer, its body included.
 */
export async function getJson(
  url: URL,
  headers: Readonly<Record<string, string>>,
  options: RequestOptions,
  maxBytes: number,
  secret?: string,
): Promise<{ status: number; body: unknown }> {
  return requestJson('GET', url, headers, options, maxBytes, secret)
}

/**
 * A request without a body, whose answer is JSON or nothing, of at most `maxBytes` (counted after any compression is
 * undone). Redirects are not followed, and the time limit covers the whole answer, its body included.
 * @returns the HTTP status, and the answer parsed (`undefined` when it is empty or not JSON).
 * @throws OutcropError `unreachable`, `timeout`, `aborted` or `certificate` when no answer came. The message never
 * holds `secret`.
 */
export async function requestJson(
  method: 'GET' | 'DELETE',
  url: URL,
  headers: Readonly<Record<string, string>>,
  options: RequestOptions,
  maxBytes: number,
  secret?: string,
): Promise<{ status: number; body: unknown }> {
  const { status, text } = await request(method, url, { accept: 'application/json', ...headers }, options, maxBytes, { secret })
  return { status, body: parsed(text) }
}

/**
 * A POST of a JSON body, whose answer is JSON or nothing: as requestJson, and with the answer's `Retry-After`, in
 * seconds, where it gives one.
 */
export async function postJson(
  url: URL,
  value: unknown,
  options: RequestOptions,
  maxBytes: number,
  secret?: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ status: number; body: unknown; retryAfterS: number | undefined }> {
  const body = JSON.stringify(value)
  const answer = await request('POST', url, { ...headers, accept: 'application/json', 'content-type': 'application/json' }, options, maxBytes, { secret, body })
  return { status: answer.status, body: parsed(answer.text), retryAfterS: answer.retryAfterS }
}

/** A GET whose answer is text (a certificate), of at most `maxBytes`: as requestJson, but not parsed. */
export async function getText(url: URL, options: RequestOptions, maxBytes: number): Promise<{ status: number; text: string }> {
  const { status, text } = await request('GET', url, {}, options, maxBytes, {})
  return { status, text }
}

async function request(
  method: FetcherInit['method'],
  url: URL,
  headers: Readonly<Record<string, string>>,
  options: RequestOptions,
  maxBytes: number,
  { secret, body }: { secret?: string | undefined; body?: string | undefined },
): Promise<{ status: number; text: string; retryAfterS: number | undefined }> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const where = `${url.host}`
  const ca = trustFor(url, options.trust)
  let status: number
  let text: string
  let retryAfterS: number | undefined
  try {
    const send: Fetcher = options.fetch ?? (ca === undefined ? fetch : nodeFetch)
    const response = await send(url, { method, headers, signal, redirect: 'error', maxBytes, ...(body === undefined ? {} : { body }), ...(ca === undefined ? {} : { ca }) })
    status = response.status
    retryAfterS = retryAfter(response.headers?.get('retry-after') ?? null)
    if (response.tooLarge === true) throw new BodyTooLarge(maxBytes)
    if (response.body === undefined) {
      // A stand-in without a body to stream is held to the limit too, once its text has come.
      text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new BodyTooLarge(maxBytes)
    } else {
      text = await readBody({ body: response.body }, maxBytes)
    }
  } catch (error) {
    if (options.signal?.aborted === true) throw new OutcropError('aborted', `Asking ${where}: stopped.`)
    if (timeout.aborted) throw new OutcropError('timeout', `${where} did not answer within ${Math.round(timeoutMs / 1000)} s.`)
    if (error instanceof BodyTooLarge) {
      throw new OutcropError('invalid-answer', `${where} answered ${url.pathname} with more than ${sizeText(error.limit)}, which no Outcrop server sends, so Fieldbook stopped reading.`)
    }
    if (isCertificateError(error)) {
      throw new OutcropError('certificate', `${where}'s certificate is not one this computer trusts for it: ${hidden(describe(error), secret)}`)
    }
    throw new OutcropError('unreachable', `Can't reach ${where}: ${hidden(describe(error), secret)}`)
  }
  return { status, text, retryAfterS }
}

/** The certificate authority to trust for a request: the server's, for an `https:` request to its own origin alone. */
function trustFor(url: URL, trust: ServerTrust | undefined): string | undefined {
  if (trust === undefined || url.protocol !== 'https:') return undefined
  let origin: string
  try {
    origin = new URL(trust.origin).origin
  } catch {
    return undefined
  }
  return url.origin === origin ? trust.ca : undefined
}

function parsed(text: string): unknown {
  try {
    return text === '' ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `Retry-After` in seconds (a number of seconds; a date is not something Outcrop sends), at most an hour. */
function retryAfter(value: string | null): number | undefined {
  if (value === null || !/^\s*\d{1,6}\s*$/.test(value)) return undefined
  return Math.min(Number(value), 3600)
}

/** The errors of a certificate that cannot be trusted, as Node's TLS names them, on the error or the one it wraps. */
function isCertificateError(error: unknown): boolean {
  const codes = [error, error instanceof Error ? error.cause : undefined].map((entry) => (entry !== null && typeof entry === 'object' && 'code' in entry ? String(entry.code) : ''))
  return codes.some((code) => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ALTNAME|SUBTREE|NAME_CONSTRAINT/.test(code))
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message
}

/** The text with the secret, wherever it appears, replaced. */
function hidden(text: string, secret: string | undefined): string {
  return secret === undefined || secret === '' ? text : text.split(secret).join('<hidden>')
}
