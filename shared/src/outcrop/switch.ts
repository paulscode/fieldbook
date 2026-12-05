// Asking the server to switch its model, for everyone (`POST /v1/outcrop/switch`, Outcrop's docs/CHAT-API.md "An app
// switches the model"). Only a token with the `switch` scope may, on a server whose owner allows apps to, and only
// while nobody else has used it lately: the server refuses otherwise, and says why. It never queues the switch and
// never cancels anyone's answer. The token goes in the Authorization header only, and never into a message.
import type { OutcropHealth } from './health.ts'
import { OutcropError, postJson, serverOrigin } from './http.ts'
import type { RequestOptions } from './http.ts'
import { amount, isObject, record, text, wholeOrNull } from './values.ts'

/** The most the answer may hold: a few hundred bytes from an Outcrop server. */
const MAX_SWITCH_BYTES = 64 * 1024

/** What became of the request to switch. */
export type SwitchAnswer =
  /** The server wrote it for its console, which takes it within a second: the status says the rest. */
  | {
      readonly kind: 'started'
      readonly to: string | null
      readonly from: string | null
      /** When the server took it, by its own clock (seconds since 1970): compare the status's times with this. */
      readonly startedAt: number | null
      /** About how long the switch takes, in seconds; null before the server has switched to that preset once. */
      readonly estimateS: number | null
      /** The request's ID, as the status's `you.switch_request` has it. */
      readonly requestId: number | null
    }
  /**
   * Refused, with the server's reason (`scope`, `disabled`, `busy`, `others_recent`, `switching`, `not_ready`,
   * `same`, `not_downloaded`, `boot_only`, `unknown`, `rate`, `unavailable`, or newer) and its own words.
   */
  | {
      readonly kind: 'refused'
      readonly status: number
      readonly reason: string | null
      readonly message: string | null
      /** others_recent: when someone else last had an answer, and when the window clears (seconds since 1970). */
      readonly othersLastAt: number | null
      readonly retryAt: number | null
      /** 429 and 503: how long to wait, from `Retry-After`. */
      readonly retryAfterS: number | null
    }
  /** The server has no such call: it is older than the model choice. */
  | { readonly kind: 'not-offered' }

/** Whether a server can be asked to switch its model: its /health lists `switch`. */
export function canSwitch(health: OutcropHealth | undefined): boolean {
  return health?.features?.includes('switch') === true
}

/**
 * Ask the server to switch to one of its presets.
 * @throws OutcropError `unauthorized` (401), `bad-token`, `http` for an answer that is neither a switch nor a refusal,
 * or `unreachable`/`timeout`.
 */
export async function requestSwitch(serverUrl: string, token: string, preset: string, options: RequestOptions = {}): Promise<SwitchAnswer> {
  const origin = serverOrigin(serverUrl)
  if (!/^[\x21-\x7E]{1,4096}$/.test(token)) throw new OutcropError('bad-token', 'The token cannot be sent: it is empty, or has a character no token has.')
  const { status, body, retryAfterS } = await postJson(new URL('/v1/outcrop/switch', origin), { preset }, options, MAX_SWITCH_BYTES, token, { authorization: `Bearer ${token}` })
  if (status === 404) return { kind: 'not-offered' }
  if (status === 401) throw new OutcropError('unauthorized', "The server no longer accepts this computer's token. It may have been revoked.", status)
  const answer = record(body)
  // A 202 is a switch the server took, whatever else it says: what it leaves out, the status says.
  if (status === 202) {
    const started = record(answer['switch'])
    const request = record(answer['request'])
    return { kind: 'started', to: text(started['to']), from: text(started['from']), startedAt: amount(started['started_at']), estimateS: amount(started['estimate_s']), requestId: wholeOrNull(request['id']) }
  }
  const outcrop = record(answer['outcrop'])
  if (status >= 400 && status < 600 && (isObject(answer['outcrop']) || isObject(answer['error']))) {
    return {
      kind: 'refused',
      status,
      reason: text(outcrop['reason']),
      message: text(record(answer['error'])['message'])?.slice(0, 2000) ?? null,
      othersLastAt: amount(outcrop['others_last_at']),
      retryAt: amount(outcrop['retry_at']),
      retryAfterS: retryAfterS ?? null,
    }
  }
  throw new OutcropError('http', `${origin.host} answered the switch with HTTP ${status}.`, status)
}
