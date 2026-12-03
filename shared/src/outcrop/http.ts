// Asking an Outcrop server for JSON, with a time limit, and errors that never carry a token.
import { redactSecrets } from '../redact.ts'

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
  /** The answer is not JSON, or not an object. */
  | 'invalid-answer'

/** Something went wrong asking an Outcrop server. The message is plain and never contains a token. */
export class OutcropError extends Error {
  override name = 'OutcropError'
  readonly code: OutcropErrorCode
  /** The HTTP status, when there was one. */
  readonly status: number | undefined

  constructor(code: OutcropErrorCode, message: string, status?: number) {
    super(redactSecrets(message))
    this.code = code
    this.status = status
  }
}

/** What sends a request: `fetch`, or a stand-in with the same shape for the little Fieldbook asks of it. */
export type Fetcher = (
  url: URL,
  init: { readonly headers: Readonly<Record<string, string>>; readonly signal: AbortSignal; readonly redirect: 'error' },
) => Promise<{ readonly status: number; text(): Promise<string> }>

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

/** A GET whose answer is a JSON object. */
export async function getJson(
  url: URL,
  headers: Readonly<Record<string, string>>,
  options: RequestOptions,
  secret?: string,
): Promise<{ status: number; body: unknown }> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const where = `${url.host}`
  let status: number
  let text: string
  try {
    const response = await (options.fetch ?? fetch)(url, { headers: { accept: 'application/json', ...headers }, signal, redirect: 'error' })
    status = response.status
    text = await response.text()
  } catch (error) {
    if (options.signal?.aborted === true) throw new OutcropError('aborted', `Asking ${where}: stopped.`)
    if (timeout.aborted) throw new OutcropError('timeout', `${where} did not answer within ${Math.round(timeoutMs / 1000)} s.`)
    throw new OutcropError('unreachable', `Can't reach ${where}: ${hidden(describe(error), secret)}`)
  }
  let body: unknown
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    body = undefined
  }
  return { status, body }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message
}

/** The text with the secret, wherever it appears, replaced. */
function hidden(text: string, secret: string | undefined): string {
  return secret === undefined || secret === '' ? text : text.split(secret).join('<hidden>')
}
