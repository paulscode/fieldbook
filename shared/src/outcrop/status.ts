// Outcrop's status for one token, `GET /v1/outcrop/status`: the engine, its speed, how many conversations it answers
// at once and keeps ready, the queue, and this token's own requests and limits.
//
// The endpoint is new (Outcrop's side is being built), so what comes back is checked field by field: anything
// missing or of the wrong type becomes null, and the rest is still usable. The token's limits are the exception:
// there null means no limit, so anything else that is not a limit becomes 'unclear'.
import type { OutcropHealth } from './health.ts'
import { getJson, OutcropError, serverOrigin } from './http.ts'
import type { RequestOptions } from './http.ts'
import { amount, flag, isObject, objects, record, strings, text, wholeOrNull } from './values.ts'

/**
 * The most of a status answer this client reads: 1 MiB. Outcrop's is a few KB: it grows with the presets, and with
 * this token's requests in flight, about 300 bytes each.
 */
const MAX_STATUS_BYTES = 1024 * 1024

export interface OutcropStatus {
  readonly server: {
    readonly version: string | null
    readonly features: readonly string[] | null
  }
  readonly engine: {
    /** `ready`, `loading`, `switching`, ... */
    readonly state: string | null
    readonly reason: string | null
    /** Since when, in seconds since 1970. */
    readonly since: number | null
    /** The running preset, for example `speed`. */
    readonly preset: string | null
    readonly model: string | null
    /** The context window in tokens. */
    readonly context: number | null
    readonly images: boolean | null
    readonly kind: string | null
  }
  readonly speed: {
    /** Tokens of prompt read each second, measured on requests that read at least 1,000 new tokens. */
    readonly readsTokS: number | null
    /** Tokens written each second. */
    readonly writesTokS: number | null
  }
  readonly conversations: {
    /** How many requests the engine works on at the same moment. */
    readonly atOnce: number | null
    /** How many conversations can take turns without their prompts being read again. */
    readonly keptReady: number | null
    readonly cache: { readonly slots: number | null; readonly parked: number | null; readonly budgetMib: number | null }
    /** Conversations that asked for something recently: this token's, and everyone else's as a count. */
    readonly recent: { readonly yours: number | null; readonly others: number | null; readonly windowS: number | null }
  }
  readonly queue: { readonly running: number | null; readonly waiting: number | null }
  readonly presets: readonly OutcropPreset[] | null
  readonly you: {
    readonly token: {
      readonly id: string | null
      readonly name: string | null
      readonly scopes: readonly string[] | null
      /** Seconds since 1970, or null for a token that does not expire (or a missing field). */
      readonly expiresAt: number | null
      readonly networks: readonly string[] | null
      /** Requests a minute this token may make. */
      readonly rpm: TokenLimit
      /** Requests this token may have running at once. */
      readonly concurrency: TokenLimit
    }
    readonly requests: readonly OutcropRequest[] | null
  }
  readonly web: { readonly enabled: boolean | null }
}

/**
 * One of the token's own limits: a whole number, 0 or more; `null` for no limit, which only an explicit `null` says;
 * `'unclear'` for anything else (the field missing, or of another type, negative or not whole), which a reader takes
 * as the most cautious limit there is.
 */
export type TokenLimit = number | null | 'unclear'

export interface OutcropPreset {
  readonly name: string | null
  readonly model: string | null
  readonly context: number | null
  readonly running: boolean | null
  readonly isDefault: boolean | null
  readonly atOnce: number | null
}

/** One of this token's requests in flight. */
export interface OutcropRequest {
  readonly rid: string | null
  /** The conversation key the client sent (dsh sends its session ID), or null. */
  readonly conversation: string | null
  /** `held` (the server is switching), `queued` (with `ahead`), `reading`, `thinking`, `answering`. */
  readonly phase: string | null
  readonly ahead: number | null
  readonly startedAt: number | null
  readonly heldMs: number | null
  readonly readingForS: number | null
  readonly promptTokens: number | null
  /** The engine's own count of prompt tokens read; coarse, and null for short prompts. */
  readonly promptRead: number | null
  readonly written: number | null
}

export interface StatusOptions extends RequestOptions {
  /**
   * The server's `/health`, when the caller has it. A server whose `features` leave out `status` is not asked at
   * all; one too old to list features is asked, and answers 404.
   */
  readonly health?: OutcropHealth | undefined
}

/**
 * Ask a server for its status for this computer's token.
 * @param token - sent only in the `Authorization` header; never in a message.
 * @returns the status, or `null` when the server does not offer it.
 * @throws OutcropError when the server cannot be reached, refuses the token (`unauthorized`, `forbidden`), or
 * answers something else that is not a status.
 */
export async function getStatus(serverUrl: string, token: string, options: StatusOptions = {}): Promise<OutcropStatus | null> {
  const origin = serverOrigin(serverUrl)
  const features = options.health?.features
  if (Array.isArray(features) && !features.includes('status')) return null
  if (!/^[\x21-\x7E]{1,4096}$/.test(token)) throw new OutcropError('bad-token', 'The token cannot be sent: it is empty, or has a character no token has.')
  const { status, body } = await getJson(new URL('/v1/outcrop/status', origin), { authorization: `Bearer ${token}` }, options, MAX_STATUS_BYTES, token)
  if (status === 404) return null
  if (status === 401) {
    throw new OutcropError('unauthorized', "The server no longer accepts this computer's token. It may have been revoked.", status)
  }
  if (status === 403) {
    throw new OutcropError(
      'forbidden',
      "The server refused this computer's token from this address. A token can be limited to one network; if this computer has moved, connect it again.",
      status,
    )
  }
  if (status !== 200) throw new OutcropError('http', `${origin.host} answered its status with HTTP ${status}.`, status)
  if (!isObject(body)) throw new OutcropError('invalid-answer', `${origin.host} did not answer its status with what an Outcrop server sends.`)
  return parseStatus(body)
}

/**
 * Read a status answer. Anything missing or of the wrong type becomes `null`, except the token's limits, where `null`
 * means none: there it becomes `'unclear'` ({@link TokenLimit}).
 */
export function parseStatus(value: unknown): OutcropStatus {
  const status = record(value)
  const server = record(status['server'])
  const engine = record(status['engine'])
  const speed = record(status['speed'])
  const conversations = record(status['conversations'])
  const cache = record(conversations['cache'])
  const recent = record(conversations['recent'])
  const queue = record(status['queue'])
  const you = record(status['you'])
  const token = record(you['token'])
  return {
    server: { version: text(server['version']), features: strings(server['features']) },
    engine: {
      state: text(engine['state']),
      reason: text(engine['reason']),
      since: amount(engine['since']),
      preset: text(engine['preset']),
      model: text(engine['model']),
      context: wholeOrNull(engine['context']),
      images: flag(engine['images']),
      kind: text(engine['kind']),
    },
    speed: { readsTokS: amount(speed['reads_tok_s']), writesTokS: amount(speed['writes_tok_s']) },
    conversations: {
      atOnce: wholeOrNull(conversations['at_once']),
      keptReady: wholeOrNull(conversations['kept_ready']),
      cache: { slots: wholeOrNull(cache['slots']), parked: wholeOrNull(cache['parked']), budgetMib: amount(cache['budget_mib']) },
      recent: { yours: wholeOrNull(recent['yours']), others: wholeOrNull(recent['others']), windowS: amount(recent['window_s']) },
    },
    queue: { running: wholeOrNull(queue['running']), waiting: wholeOrNull(queue['waiting']) },
    presets: objects(status['presets'], (preset) => ({
      name: text(preset['name']),
      model: text(preset['model']),
      context: wholeOrNull(preset['context']),
      running: flag(preset['running']),
      isDefault: flag(preset['default']),
      atOnce: wholeOrNull(preset['at_once']),
    })),
    you: {
      token: {
        id: text(token['id']),
        name: text(token['name']),
        scopes: strings(token['scopes']),
        expiresAt: amount(token['expires_at']),
        networks: strings(token['networks']),
        rpm: tokenLimit(token['rpm']),
        concurrency: tokenLimit(token['concurrency']),
      },
      requests: objects(you['requests'], (request) => ({
        rid: text(request['rid']),
        conversation: text(request['conversation']),
        phase: text(request['phase']),
        ahead: wholeOrNull(request['ahead']),
        startedAt: amount(request['started_at']),
        heldMs: amount(request['held_ms']),
        readingForS: amount(request['reading_for_s']),
        promptTokens: wholeOrNull(request['prompt_tokens']),
        promptRead: wholeOrNull(request['prompt_read']),
        written: wholeOrNull(request['written']),
      })),
    },
    web: { enabled: flag(record(status['web'])['enabled']) },
  }
}

function tokenLimit(value: unknown): TokenLimit {
  return value === null ? null : (wholeOrNull(value) ?? 'unclear')
}
