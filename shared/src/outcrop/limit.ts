// How many subagents each session may run at a time: the rule for extra conversations (PLAN §3.4).
//
// - `auto` (the default) allows subagents only as far as the server can answer more conversations at once than are
//   already running: at_once − 1 (the parent) − this computer's other running sessions − other people's requests
//   running now, never below 0. On every preset Outcrop ships today at_once is 1, so `auto` means none.
// - A number is the person allowing subagents anyway, up to that many at one time: they run together with the parent
//   as far as at_once goes and take turns with it beyond that. kept_ready decides what taking turns costs, so it
//   shapes the reason, not the number.
// - `off`: none.
// - The token's own limit counts too: nothing plans for more requests at once than the token may make, because the
//   server refuses the extra one at once.
// - A server without the status endpoint counts as answering one at a time and keeping one ready.
// - What a status leaves out, or sends in a form it should not have, counts as the cautious case: one conversation at
//   a time, one kept ready, all of them busy, the token one request at a time. Only an explicit `null` for the token's
//   limit means that it has none.
// - dsh's limit applies to each session's own tree, so with several sessions running each gets the total divided by
//   the number running, rounded down.
// - `auto` also needs a context large enough for an agent's work (AUTO_MIN_CONTEXT): a dense preset run four at once
//   holds 32,768 tokens a conversation, and sessions that small mostly summarise.
// - How many conversations are kept ready depends on their size, where the server gives a conversation's cost in its
//   cache (keptReadyAt): every conversation that takes turns is counted at the open session's size. That too shapes
//   the reason, never the number.
import type { OutcropStatus, TokenLimit } from './status.ts'

/** The person's setting. */
export type SubagentSetting = 'auto' | 'off' | number

/** What the server can do, from its status. */
export interface ServerCapacity {
  /** How many requests the engine works on at the same moment. */
  readonly atOnce: number
  /** How many conversations can take turns without their prompts being read again. */
  readonly keptReady: number
  /**
   * Other people's requests (other tokens, other apps) running now; `'unclear'` when the server did not say how many
   * requests it runs, which counts as all of its conversations busy.
   */
  readonly othersRunning: number | 'unclear'
  /**
   * How many requests this computer's token may have at once: `null` for no limit; `'unclear'` when the server did not
   * say clearly, which counts as one.
   */
  readonly tokenConcurrency: TokenLimit
  /** The cache's figures, for how many conversations of a size it keeps ready; left out on older servers. */
  readonly cache?: CacheFigures | undefined
  /** The tokens one conversation can hold; null or left out when not said. */
  readonly context?: number | null | undefined
}

/** What one conversation kept ready takes of the cache, and how much there is; each null when the server did not say. */
export interface CacheFigures {
  readonly budgetMib: number | null
  /** The most conversations kept in the budget; null for no count limit (a dense preset's prompt cache). */
  readonly slots: number | null
  readonly baseMib: number | null
  readonly kibPerToken: number | null
  /** Conversations kept ready that take none of the budget. */
  readonly outsideBudget: number | null
}

/** The open session's size, for what the reason says of conversations that long. */
export interface SessionSize {
  /** Its tokens (`context.used`). */
  readonly tokens: number
  /** The same, as the person reads it: `10,000`. */
  readonly words: string
  /** About how long the server takes to read a prompt this long: `6 min`; undefined without its speed. */
  readonly reread?: string | undefined
}

/** The smallest context `auto` starts subagents with (D9): below it, sessions mostly summarise. */
export const AUTO_MIN_CONTEXT = 65_536

/** From this size on, a server that does not give a conversation's cost is said to keep fewer such ones, maybe. */
export const LONG_SESSION_TOKENS = 40_000

export interface SubagentLimitInput {
  readonly setting: SubagentSetting
  /** The server's capacity, or `null` for a server without the status endpoint. */
  readonly server: ServerCapacity | null
  /**
   * This computer's sessions with a turn running, the one being decided for included. 0 (deciding for a session
   * about to start) counts as 1.
   */
  readonly sessionsRunning: number
  /** The open session's size, for the reason's words; the limit does not depend on it. */
  readonly size?: SessionSize | undefined
}

/** The limit for each session, as `setSubagentLimit` takes it, and the reason in the person's words. */
export interface SubagentLimitDecision {
  readonly depth: 0 | 1
  readonly atOnce: number
  readonly reason: string
}

/** How a server that does not report its capacity is counted. */
export const UNREPORTED_CAPACITY: ServerCapacity = { atOnce: 1, keptReady: 1, othersRunning: 0, tokenConcurrency: null }

/** The phases of one of this token's requests while the engine works on it. */
const RUNNING_PHASES: ReadonlySet<string | null> = new Set(['reading', 'thinking', 'answering'])

/**
 * The subagent limit for each session.
 * @throws TypeError for a setting or count that is not a whole number, 0 or more (where `'unclear'`, or `null` for
 * the token's limit, is not what it is).
 */
export function subagentLimit(input: SubagentLimitInput): SubagentLimitDecision {
  const { setting } = input
  if (setting !== 'auto' && setting !== 'off') checkCount('setting', setting)
  checkCount('sessionsRunning', input.sessionsRunning)
  if (input.server !== null) {
    checkCount('atOnce', input.server.atOnce)
    checkCount('keptReady', input.server.keptReady)
    if (input.server.othersRunning !== 'unclear') checkCount('othersRunning', input.server.othersRunning)
    if (input.server.tokenConcurrency !== null && input.server.tokenConcurrency !== 'unclear') checkCount('tokenConcurrency', input.server.tokenConcurrency)
  }
  if (setting === 'off') return none('Subagents are off in your settings.')
  if (setting === 0) return none('Your settings allow no subagents.')

  const reported = input.server !== null
  const server = input.server ?? UNREPORTED_CAPACITY
  const context = server.context ?? null
  if (setting === 'auto' && server.atOnce > 1 && context !== null && context < AUTO_MIN_CONTEXT) {
    return none(
      `This server answers ${count(server.atOnce, 'conversation')} at once, but each holds only ${context.toLocaleString('en-US')} tokens, too few for an agent's work with subagents, so new sessions do not start them.`,
    )
  }
  const sessions = Math.max(1, input.sessionsRunning)
  // What the server did not say clearly counts as the cautious case: all of its conversations busy, and the token
  // allowing one request at a time (the parent's).
  const busyUnclear = server.othersRunning === 'unclear'
  const tokenUnclear = server.tokenConcurrency === 'unclear'
  const othersRunning = server.othersRunning === 'unclear' ? server.atOnce : server.othersRunning
  const tokenConcurrency = server.tokenConcurrency === 'unclear' ? 1 : server.tokenConcurrency

  const wanted = setting === 'auto' ? server.atOnce - sessions - othersRunning : setting
  const tokenRoom = tokenConcurrency === null ? Number.POSITIVE_INFINITY : tokenConcurrency - sessions
  const total = Math.max(0, Math.min(wanted, tokenRoom))
  const each = Math.floor(total / sessions)
  const tokenLimits = tokenRoom < wanted
  const tokenNote = `this computer's token allows ${count(tokenConcurrency ?? 0, 'request')} at once`

  if (each === 0) {
    if (setting === 'auto' && !reported) {
      return none('This server does not say how many conversations it answers at once, so Fieldbook counts it as one at a time: new sessions do not start subagents.')
    }
    if (setting === 'auto' && server.atOnce <= 1) return none('This server answers one conversation at a time, so new sessions do not start subagents.')
    if (tokenUnclear) {
      return none("This server did not say clearly how many requests this computer's token may make at once, so Fieldbook counts one: sessions do not start subagents for now.")
    }
    if (setting === 'auto' && busyUnclear) {
      return none(`This server answers ${count(server.atOnce, 'conversation')} at once but did not say how many of them are busy now, so sessions do not start subagents for now.`)
    }
    if (tokenLimits) return none(`${upperFirst(tokenNote)}, and ${running(sessions)} here, so sessions do not start subagents for now.`)
    if (setting === 'auto' && wanted <= 0) {
      return none(
        `This server answers ${count(server.atOnce, 'conversation')} at once, and all of them are busy now (${count(sessions, 'session')} here, ${count(othersRunning, 'request')} from others), so sessions do not start subagents for now.`,
      )
    }
    const room = setting === 'auto' ? `This server has room for ${count(total, 'more conversation')}` : `You allow ${count(setting, 'subagent')} at a time`
    return none(`${room}, shared by the ${sessions} sessions running here, so none of them starts subagents for now.`)
  }

  const subagents = `${count(each, 'subagent')} at a time`
  if (setting === 'auto') {
    const busy = sessions + othersRunning
    const who = sessions === 1 ? 'this session' : `each of the ${sessions} sessions running here`
    const token = tokenLimits ? `, and ${tokenNote}` : ''
    const reason = `This server answers ${count(server.atOnce, 'conversation')} at once and ${busy === 1 ? '1 is' : `${busy} are`} running${token}, so ${who} may run ${subagents}.`
    return { depth: 1, atOnce: each, reason }
  }
  let allowed = `You allow ${count(setting, 'subagent')} at a time`
  if (tokenLimits) allowed += `, and ${tokenNote}`
  if (sessions > 1) allowed += `, shared by the ${sessions} sessions running here`
  if (tokenLimits || sessions > 1) allowed += `, so ${sessions === 1 ? 'this session' : 'each'} may run ${subagents}`
  return { depth: 1, atOnce: each, reason: `${allowed}. ${readiness(reported ? server : undefined, sessions, input.size, each)}` }
}

/**
 * The server's capacity from its status; `null` when it has no status endpoint.
 *
 * What the status leaves out, or sends malformed, counts as the cautious case: one conversation at a time
 * (`at_once`), one kept ready (`kept_ready`), all of them busy when it does not say how many requests it runs
 * (`queue.running`), and the token's limit unclear (`you.token.concurrency`, where only an explicit `null` means no
 * limit). Of this token's own requests, each running one is counted once, by its ID; one listed without an ID counts
 * as someone else's.
 */
export function capacityFromStatus(status: OutcropStatus | null): ServerCapacity | null {
  if (status === null) return null
  const yours = new Set<string>()
  for (const request of status.you.requests ?? []) {
    if (request.rid !== null && RUNNING_PHASES.has(request.phase)) yours.add(request.rid)
  }
  const running = status.queue.running
  const cache = status.conversations.cache
  return {
    atOnce: status.conversations.atOnce ?? UNREPORTED_CAPACITY.atOnce,
    keptReady: status.conversations.keptReady ?? UNREPORTED_CAPACITY.keptReady,
    othersRunning: running === null ? 'unclear' : Math.max(0, running - yours.size),
    tokenConcurrency: status.you.token.concurrency,
    cache: {
      budgetMib: cache.budgetMib,
      slots: cache.slots,
      baseMib: cache.perConversation?.baseMib ?? null,
      kibPerToken: cache.perConversation?.kibPerToken ?? null,
      outsideBudget: cache.outsideBudget,
    },
    context: status.engine.context,
  }
}

/**
 * How many conversations of `tokens` tokens each this server keeps ready: `keptReady`, lowered for long ones.
 *
 * A conversation costs about baseMib + kibPerToken × tokens ÷ 1024 MiB of the cache's budget; as many as fit in the
 * budget (at most `slots`, when it says), plus those kept outside it, never more than `keptReady` (which also carries
 * the rule for small servers and what the cache did lately), and never fewer than the one in use.
 * @returns `sized: false`, and `keptReady` as it is, when the size or any figure is not known.
 */
export function keptReadyAt(capacity: ServerCapacity, tokens: number | undefined): { readonly kept: number; readonly sized: boolean } {
  const cache = capacity.cache
  const unsized = { kept: capacity.keptReady, sized: false }
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0 || cache === undefined) return unsized
  const { budgetMib, slots, baseMib, kibPerToken, outsideBudget } = cache
  if (budgetMib === null || baseMib === null || kibPerToken === null || outsideBudget === null) return unsized
  const cost = baseMib + (kibPerToken * tokens) / 1024
  const fit = cost > 0 ? Math.floor(budgetMib / cost) : Number.POSITIVE_INFINITY
  const inBudget = slots === null ? fit : Math.min(fit, slots)
  return { kept: Math.max(1, Math.min(capacity.keptReady, outsideBudget + inBudget)), sized: true }
}

/**
 * What taking turns costs on this server: at the open session's size where the server gives a conversation's cost
 * (`size`), else as it says for short conversations. `each` is how many subagents each session may run.
 */
function readiness(server: ServerCapacity | undefined, sessions: number, size: SessionSize | undefined, each: number): string {
  const time = size?.reread === undefined ? '' : ` (about ${size.reread} here)`
  const reread = (timed: boolean): string => `each time the work passes between the agent and a subagent, the prompt is read again${timed ? time : ''}.`
  if (server === undefined) return `This server does not say how many conversations it keeps ready, so Fieldbook counts one: ${reread(false)}`
  const keptReady = server.keptReady
  const at = keptReadyAt(server, size?.tokens)
  const about = size === undefined ? '' : `about ${size.words} tokens`
  if (at.sized && at.kept < keptReady) {
    if (at.kept <= sessions) {
      if (sessions === 1) return `At the size of this session (${about}) this server keeps only the conversation in use ready: ${reread(true)}`
      return `This server keeps ${count(keptReady, 'short conversation')} ready, but only ${at.kept} the size of this session (${about}), and ${running(sessions)} here: ${reread(true)}`
    }
    const fit = at.kept - sessions
    const fits = `This server keeps ${count(keptReady, 'short conversation')} ready, but only ${at.kept} the size of this session (${about}): ${count(fit, 'subagent')} ${fit === 1 ? 'fits' : 'fit'}.`
    return each > fit ? `${fits} With ${each}, each time the work passes between them a prompt is read again${time}.` : fits
  }
  if (keptReady <= sessions) {
    const kept = `This server keeps ${count(keptReady, 'conversation')} ready`
    return sessions === 1 ? `${kept}: ${reread(false)}` : `${kept}, and ${running(sessions)} here: ${reread(false)}`
  }
  const fit = keptReady - sessions
  const fits = `${count(fit, 'subagent')} ${fit === 1 ? 'fits' : 'fit'}.`
  if (at.sized) return `This server keeps ${count(keptReady, 'conversation')} the size of this session (${about}) ready: ${fits}`
  if (size !== undefined && size.tokens >= LONG_SESSION_TOKENS) {
    return `This server keeps ${count(keptReady, 'conversation')} ready when they are short; long ones like this session (${about}) may not all fit.`
  }
  return `This server keeps ${count(keptReady, 'conversation')} ready: ${fits}`
}

function none(reason: string): SubagentLimitDecision {
  return { depth: 0, atOnce: 0, reason }
}

function running(sessions: number): string {
  return sessions === 1 ? '1 session is running' : `${sessions} sessions are running`
}

/** `1 conversation`, `2 conversations`; one is written as a word where it reads better. */
function count(n: number, noun: string): string {
  if (n === 1) return `one ${noun}`
  const words = noun.split(' ')
  const last = words.pop() ?? noun
  return `${n} ${[...words, `${last}s`].join(' ')}`
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function checkCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`subagentLimit: ${name} must be a whole number, 0 or more.`)
}
