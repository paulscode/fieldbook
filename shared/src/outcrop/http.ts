// Asking an Outcrop server for JSON, with a time limit and a limit on the answer's size, and errors that never carry
// a token.
import { BodyTooLarge, readBody, sizeText } from '../http-body.ts'
import { redactSecrets } from '../redact.ts'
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

export interface RequestOptions {
  readonly signal?: AbortSignal | undefined
  /** Ten seconds when left out. */
  readonly timeoutMs?: number | undefined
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
 * @throws OutcropError `unreachable`, `timeout` or `aborted` when no answer came. The message never holds `secret`.
 */
export async function requestJson(
  method: 'GET' | 'DELETE',
  url: URL,
  headers: Readonly<Record<string, string>>,
  options: RequestOptions,
  maxBytes: number,
  secret?: string,
): Promise<{ status: number; body: unknown }> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const where = `${url.host}`
  let status: number
  let text: string
  try {
    const response = await fetch(url, { method, headers: { accept: 'application/json', ...headers }, signal, redirect: 'error' })
    status = response.status
    text = await readBody(response, maxBytes)
  } catch (error) {
    if (options.signal?.aborted === true) throw new OutcropError('aborted', `Asking ${where}: stopped.`)
    if (timeout.aborted) throw new OutcropError('timeout', `${where} did not answer within ${Math.round(timeoutMs / 1000)} s.`)
    if (error instanceof BodyTooLarge) {
      throw new OutcropError('invalid-answer', `${where} answered ${url.pathname} with more than ${sizeText(error.limit)}, which no Outcrop server sends, so Fieldbook stopped reading.`)
    }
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
