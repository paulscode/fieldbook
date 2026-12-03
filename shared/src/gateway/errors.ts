// What a call to dsh's gateway can fail with.
import { redactSecrets } from '../redact.ts'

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
 * were.
 */
export class GatewayError extends Error {
  override name = 'GatewayError'
  readonly code: string
  /** What dsh sent with its refusal, if anything. */
  readonly details: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(redactSecrets(message, MAX_MESSAGE_LENGTH))
    this.code = code
    this.details = details
  }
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
