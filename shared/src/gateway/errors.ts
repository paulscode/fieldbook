// What a call to dsh's gateway can fail with.
import { REDACTED, redactSecrets } from '../redact.ts'
import { isRecord } from './wire.ts'
import type { WireFailure } from './wire.ts'

/**
 * Failures this client detects itself, as opposed to the ones dsh reports. dsh's own codes have a namespace of
 * dsh's (`gateway/...`, `session/...`, `settings/...`); these all start with `client/`.
 */
export type ClientErrorCode =
  /** The launch URL is not one dsh prints, or not on this computer. */
  | 'client/bad-launch-url'
  /** dsh did not give a cookie for the launch URL: it was stopped, or the URL is from an earlier start. */
  | 'client/sign-in-refused'
  /** dsh refused the cookie (HTTP 401): it was restarted, so this client has to sign in again. */
  | 'client/unauthorized'
  /** Nothing answered at the agent's address. */
  | 'client/unreachable'
  /** dsh answered with an HTTP status other than 200 and no answer of its own. */
  | 'client/http'
  /** dsh's answer was not one this client can read. */
  | 'client/protocol'
  /** dsh's answer to a call was larger than this client reads (32 MiB); the rest of it was not read. */
  | 'client/too-large'
  /** dsh's answer was well formed but not what the call returns. */
  | 'client/unexpected-answer'
  /** The call took longer than its time limit. */
  | 'client/timeout'
  /** The caller's signal stopped the call. */
  | 'client/aborted'
  /** The socket that carries streams closed without this client closing it. */
  | 'client/disconnected'
  /** The stream or client was closed by this side. */
  | 'client/closed'
  /** A stream's handler threw; the stream was closed. */
  | 'client/handler-failed'

/** The most of a message a GatewayError keeps: dsh's own messages are a sentence or two. */
const MAX_MESSAGE_LENGTH = 2000

/**
 * A call to dsh's gateway that did not succeed.
 *
 * `code` is dsh's own code when dsh refused the call (for example `gateway/arguments-invalid` or
 * `session/conflict`), and one of {@link ClientErrorCode} otherwise. The message passes through redactSecrets, and
 * of a longer one only the first {@link MAX_MESSAGE_LENGTH} characters are kept, with a note of how many more there
 * were. One made from dsh's account of a failure has been through {@link dshFailure} as well.
 */
export class GatewayError extends Error {
  override name = 'GatewayError'
  readonly code: string
  /** What dsh sent with its refusal, if anything, redacted as {@link dshFailure} says. */
  readonly details: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(redactSecrets(message, MAX_MESSAGE_LENGTH))
    this.code = code
    this.details = details
  }
}

/** The most of dsh's code a GatewayError keeps: dsh's are a namespace and a name, such as `session/conflict`. */
const MAX_CODE_LENGTH = 100
/** The most text of dsh's details a GatewayError keeps (names and values, in all), and the most levels deep. */
const MAX_DETAILS_LENGTH = 16 * 1024
const MAX_DETAILS_DEPTH = 16
/** What stands in for details past those limits. */
const LEFT_OUT = '[left out]'

/**
 * The GatewayError for dsh's account of a failure (a refused call, a failed stream), made as safe to keep and to show
 * as this client's own messages. In its message, its code and every text of its details, names included, every copy
 * of one of `secrets` (the launch token, the cookie's value) is replaced as it is, and then whatever redactSecrets
 * recognizes. A copy of a secret that dsh changed first (in other letter case, or encoded) is not recognized. The
 * message keeps 2,000 characters, the code 100, and the details 16 KiB of text, 16 levels deep.
 */
export function dshFailure(failure: WireFailure, where: string, secrets: readonly string[]): GatewayError {
  return new GatewayError(
    redactSecrets(withoutSecrets(failure.code, secrets), MAX_CODE_LENGTH),
    `${where}: ${withoutSecrets(failure.message, secrets)}`,
    safeDetails(failure.details, secrets),
  )
}

/** The text with every copy of each secret, as it is, replaced by {@link REDACTED}. */
export function withoutSecrets(text: string, secrets: readonly string[]): string {
  let result = text
  for (const secret of secrets) if (secret !== '') result = result.split(secret).join(REDACTED)
  return result
}

function safeDetails(value: unknown, secrets: readonly string[]): unknown {
  let left = MAX_DETAILS_LENGTH
  const safe = (text: string, max: number): string => {
    const kept = redactSecrets(withoutSecrets(text, secrets), max)
    left -= kept.length
    return kept
  }
  const walk = (item: unknown, depth: number): unknown => {
    if (left <= 0) return LEFT_OUT
    if (typeof item === 'string') return safe(item, left)
    if (!Array.isArray(item) && !isRecord(item)) {
      left -= 8
      return item
    }
    if (depth >= MAX_DETAILS_DEPTH) return LEFT_OUT
    if (Array.isArray(item)) {
      const items: unknown[] = []
      for (const element of item) {
        if (left <= 0) {
          items.push(LEFT_OUT)
          break
        }
        items.push(walk(element, depth + 1))
      }
      return items
    }
    const entries: [string, unknown][] = []
    for (const [name, element] of Object.entries(item)) {
      if (left <= 0) {
        entries.push([LEFT_OUT, LEFT_OUT])
        break
      }
      entries.push([safe(name, Math.min(left, MAX_CODE_LENGTH)), walk(element, depth + 1)])
    }
    // fromEntries makes each name an own property, "__proto__" too.
    return Object.fromEntries(entries)
  }
  return walk(value, 0)
}

/** Whether a value is a {@link GatewayError} with this code. */
export function isGatewayError(value: unknown, code?: string): value is GatewayError {
  return value instanceof GatewayError && (code === undefined || value.code === code)
}

/**
 * The message of something thrown by `fetch`, `ws` or `URL`, redacted. Their errors can carry the address they were
 * given, and the launch URL is a secret; nothing of the original error object is kept.
 */
export function describeCause(error: unknown): string {
  if (!(error instanceof Error)) return redactSecrets(String(error))
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : ''
  return redactSecrets(`${error.message}${cause}`)
}
