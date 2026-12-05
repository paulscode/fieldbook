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
    /**
     * The ID of the model that runs (`qwen3.8-flash-next`, `qwen3.8-27b` for the dense preset); `model` stays the
     * server's own name, the one to send. Null on servers older than the model choice.
     */
    readonly runningModel: string | null
    /** The switch in progress, as the console tells it; null when none, or on older servers. */
    readonly switch: OutcropSwitch | null
    /** The last switch that ended; null when none, or on older servers. */
    readonly lastSwitch: OutcropLastSwitch | null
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
    readonly cache: {
      readonly slots: number | null
      readonly parked: number | null
      readonly budgetMib: number | null
      /**
       * What one conversation kept ready takes of `budgetMib`, a few turns in: about baseMib + kibPerToken × tokens ÷
       * 1024 MiB. Null when the server has no figure, or is older than the figure.
       */
      readonly perConversation: { readonly baseMib: number; readonly kibPerToken: number } | null
      /** Conversations kept ready that take none of the budget (the one in use; a dense preset's slots); null when not said. */
      readonly outsideBudget: number | null
    }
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
    /**
     * Whether this token may switch the server's model now: `true`, or why not in the server's word (`scope`,
     * `disabled`, `switching`, `not_ready`, `busy`, `others_recent`, or a newer one). Null on servers older than the
     * switch, which cannot be asked to.
     */
    readonly maySwitch: true | string | null
    /** This token's last request to switch, of the last 10 minutes, and what became of it; null when none. */
    readonly switchRequest: OutcropSwitchRequest | null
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
  /** The server's own name and the preset's (`qwen3.8-flash-next:dense`), whatever model the preset runs. */
  readonly model: string | null
  readonly context: number | null
  readonly running: boolean | null
  readonly isDefault: boolean | null
  readonly atOnce: number | null
  /** The ID of the model it runs (`qwen3.8-27b`); null on older servers. */
  readonly modelId: string | null
  /** The model's short name: `Flash-Next`, `Dense`. */
  readonly label: string | null
  /** The preset's own description, from the server. */
  readonly summary: string | null
  /** Whether a switch to it could start: `true`, or why not in words (`not downloaded`); null when not said. */
  readonly canRun: true | string | null
  /** How many conversations it would keep ready if it ran. */
  readonly keptReady: number | null
  /** Its measured speeds: while it runs, or from when it last ran. */
  readonly speed: { readonly readsTokS: number | null; readonly writesTokS: number | null }
}

/** Who started a switch, never a name: `you` (this token), `another app`, `the server` (the console, a schedule). */
export type SwitchBy = 'you' | 'another app' | 'the server'

/** A switch of the server's preset, while it runs. */
export interface OutcropSwitch {
  /** The preset it switches to. */
  readonly to: string
  readonly from: string | null
  /** Seconds since 1970. */
  readonly startedAt: number | null
  /** About how long it takes, in seconds. */
  readonly estimateS: number | null
  /** `waiting`, `plan`, `hold`, `drain`, `stop`, `start`, `load`, `ready`, `restore`, or newer. */
  readonly phase: string | null
  readonly by: SwitchBy | null
}

/** The last switch that ended. */
export interface OutcropLastSwitch {
  readonly to: string
  /** Seconds since 1970. */
  readonly at: number | null
  readonly by: SwitchBy | null
  /** Whether it finished; null when not said. */
  readonly ok: boolean | null
  /** Why it failed, in one line. */
  readonly error: string | null
}

/** This token's last request to switch. */
export interface OutcropSwitchRequest {
  readonly id: number | null
  readonly to: string | null
  readonly at: number | null
  /** `waiting`, `taken`, `started`, `refused`, `failed`, `expired`, or newer. */
  readonly state: string | null
  /** Why it was refused or failed, in the server's word. */
  readonly reason: string | null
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
      runningModel: text(engine['running_model']),
      switch: switchOf(engine['switch']),
      lastSwitch: lastSwitchOf(engine['last_switch']),
    },
    speed: { readsTokS: amount(speed['reads_tok_s']), writesTokS: amount(speed['writes_tok_s']) },
    conversations: {
      atOnce: wholeOrNull(conversations['at_once']),
      keptReady: wholeOrNull(conversations['kept_ready']),
      cache: {
        slots: wholeOrNull(cache['slots']),
        parked: wholeOrNull(cache['parked']),
        budgetMib: amount(cache['budget_mib']),
        perConversation: perConversationOf(cache['per_conversation']),
        outsideBudget: wholeOrNull(cache['outside_budget']),
      },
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
      modelId: text(preset['model_id']),
      label: text(preset['label']),
      summary: text(preset['summary']),
      canRun: preset['can_run'] === true ? true : nonEmpty(preset['can_run']),
      keptReady: wholeOrNull(preset['kept_ready']),
      speed: { readsTokS: amount(record(preset['speed'])['reads_tok_s']), writesTokS: amount(record(preset['speed'])['writes_tok_s']) },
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
      maySwitch: you['may_switch'] === true ? true : nonEmpty(you['may_switch']),
      switchRequest: switchRequestOf(you['switch_request']),
    },
    web: { enabled: flag(record(status['web'])['enabled']) },
  }
}

function tokenLimit(value: unknown): TokenLimit {
  return value === null ? null : (wholeOrNull(value) ?? 'unclear')
}

const BY: ReadonlySet<string> = new Set(['you', 'another app', 'the server'])

function byOf(value: unknown): SwitchBy | null {
  return typeof value === 'string' && BY.has(value) ? (value as SwitchBy) : null
}

/** Text that says something: an empty string says nothing. */
function nonEmpty(value: unknown): string | null {
  const read = text(value)
  return read === null || read.trim() === '' ? null : read
}

function switchOf(value: unknown): OutcropSwitch | null {
  const to = isObject(value) ? nonEmpty(value['to']) : null
  if (!isObject(value) || to === null) return null
  return { to, from: nonEmpty(value['from']), startedAt: amount(value['started_at']), estimateS: amount(value['estimate_s']), phase: nonEmpty(value['phase']), by: byOf(value['by']) }
}

function lastSwitchOf(value: unknown): OutcropLastSwitch | null {
  const to = isObject(value) ? nonEmpty(value['to']) : null
  if (!isObject(value) || to === null) return null
  return { to, at: amount(value['at']), by: byOf(value['by']), ok: flag(value['ok']), error: nonEmpty(value['error']) }
}

function switchRequestOf(value: unknown): OutcropSwitchRequest | null {
  if (!isObject(value)) return null
  return { id: wholeOrNull(value['id']), to: nonEmpty(value['to']), at: amount(value['at']), state: nonEmpty(value['state']), reason: nonEmpty(value['reason']) }
}

/** Both figures, or none: one alone says nothing of a conversation's size. */
function perConversationOf(value: unknown): { readonly baseMib: number; readonly kibPerToken: number } | null {
  const figures = record(value)
  const baseMib = amount(figures['base_mib'])
  const kibPerToken = amount(figures['kib_per_token'])
  return baseMib === null || kibPerToken === null ? null : { baseMib, kibPerToken }
}
