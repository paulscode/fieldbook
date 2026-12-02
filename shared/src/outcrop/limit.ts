// How many subagents each session may run at a time: the rule for extra conversations (PLAN §3.4).
//
// - `auto` (the default) allows subagents only as far as the server can answer more conversations at once than are
//   already running: at_once − 1 (the parent) − this computer's other running sessions − other people's requests
//   running now, never below 0. On every preset Outcrop ships today at_once is 1, so `auto` means none.
// - A number is the person letting subagents take turns with the parent anyway, up to that many at one time.
//   kept_ready decides what that costs, so it shapes the reason, not the number.
// - `off`: none.
// - The token's own limit counts too: nothing plans for more requests at once than the token may make, because the
//   server refuses the extra one at once.
// - A server without the status endpoint counts as answering one at a time and keeping one ready.
// - dsh's limit applies to each session's own tree, so with several sessions running each gets the total divided by
//   the number running, rounded down.
import type { OutcropStatus } from './status.ts'

/** The person's setting. */
export type SubagentSetting = 'auto' | 'off' | number

/** What the server can do, from its status. */
export interface ServerCapacity {
  /** How many requests the engine works on at the same moment. */
  readonly atOnce: number
  /** How many conversations can take turns without their prompts being read again. */
  readonly keptReady: number
  /** Other people's requests (other tokens, other apps) running now. */
  readonly othersRunning: number
  /** How many requests this computer's token may have at once; `null` for no limit. */
  readonly tokenConcurrency: number | null
}

export interface SubagentLimitInput {
  readonly setting: SubagentSetting
  /** The server's capacity, or `null` for a server without the status endpoint. */
  readonly server: ServerCapacity | null
  /**
   * This computer's sessions with a turn running, the one being decided for included. 0 (deciding for a session
   * about to start) counts as 1.
   */
  readonly sessionsRunning: number
}

/** The limit for each session, as `setSubagentLimit` takes it, and the reason in the person's words. */
export interface SubagentLimitDecision {
  readonly depth: 0 | 1
  readonly atOnce: number
  readonly reason: string
}

/** How a server that does not report its capacity is counted. */
export const UNREPORTED_CAPACITY: ServerCapacity = { atOnce: 1, keptReady: 1, othersRunning: 0, tokenConcurrency: null }

/**
 * The subagent limit for each session.
 * @throws TypeError for a setting or count that is not a whole number, 0 or more.
 */
export function subagentLimit(input: SubagentLimitInput): SubagentLimitDecision {
  const { setting } = input
  if (setting !== 'auto' && setting !== 'off') checkCount('setting', setting)
  checkCount('sessionsRunning', input.sessionsRunning)
  if (input.server !== null) {
    checkCount('atOnce', input.server.atOnce)
    checkCount('keptReady', input.server.keptReady)
    checkCount('othersRunning', input.server.othersRunning)
    if (input.server.tokenConcurrency !== null) checkCount('tokenConcurrency', input.server.tokenConcurrency)
  }
  if (setting === 'off') return none('Subagents are off in your settings.')
  if (setting === 0) return none('Your settings allow no subagents.')

  const reported = input.server !== null
  const server = input.server ?? UNREPORTED_CAPACITY
  const sessions = Math.max(1, input.sessionsRunning)

  const wanted = setting === 'auto' ? server.atOnce - sessions - server.othersRunning : setting
  const tokenRoom = server.tokenConcurrency === null ? Number.POSITIVE_INFINITY : server.tokenConcurrency - sessions
  const total = Math.max(0, Math.min(wanted, tokenRoom))
  const each = Math.floor(total / sessions)
  const tokenLimits = tokenRoom < wanted
  const tokenNote = `this computer's token allows ${count(server.tokenConcurrency ?? 0, 'request')} at once`

  if (each === 0) {
    if (setting === 'auto' && !reported) {
      return none('This server does not say how many conversations it answers at once, so Fieldbook counts it as one at a time: new sessions do not start subagents.')
    }
    if (setting === 'auto' && server.atOnce <= 1) return none('This server answers one conversation at a time, so new sessions do not start subagents.')
    if (tokenLimits) return none(`${upperFirst(tokenNote)}, and ${running(sessions)} here, so sessions do not start subagents for now.`)
    if (setting === 'auto' && wanted <= 0) {
      return none(
        `This server answers ${count(server.atOnce, 'conversation')} at once, and all of them are busy now (${count(sessions, 'session')} here, ${count(server.othersRunning, 'request')} from others), so sessions do not start subagents for now.`,
      )
    }
    const room = setting === 'auto' ? `This server has room for ${count(total, 'more conversation')}` : `You allow ${count(setting, 'subagent')} at a time`
    return none(`${room}, shared by the ${sessions} sessions running here, so none of them starts subagents for now.`)
  }

  const subagents = `${count(each, 'subagent')} at a time`
  if (setting === 'auto') {
    const busy = sessions + server.othersRunning
    const who = sessions === 1 ? 'this session' : `each of the ${sessions} sessions running here`
    const token = tokenLimits ? `, and ${tokenNote}` : ''
    const reason = `This server answers ${count(server.atOnce, 'conversation')} at once and ${busy === 1 ? '1 is' : `${busy} are`} running${token}, so ${who} may run ${subagents}.`
    return { depth: 1, atOnce: each, reason }
  }
  let allowed = `You allow ${count(setting, 'subagent')} at a time`
  if (tokenLimits) allowed += `, and ${tokenNote}`
  if (sessions > 1) allowed += `, shared by the ${sessions} sessions running here`
  if (tokenLimits || sessions > 1) allowed += `, so ${sessions === 1 ? 'this session' : 'each'} may run ${subagents}`
  return { depth: 1, atOnce: each, reason: `${allowed}. ${readiness(reported, server.keptReady, sessions)}` }
}

/** The server's capacity from its status; `null` when it has no status endpoint. */
export function capacityFromStatus(status: OutcropStatus | null): ServerCapacity | null {
  if (status === null) return null
  const yoursRunning = (status.you.requests ?? []).filter((request) => request.phase === 'reading' || request.phase === 'thinking' || request.phase === 'answering').length
  return {
    atOnce: status.conversations.atOnce ?? UNREPORTED_CAPACITY.atOnce,
    keptReady: status.conversations.keptReady ?? UNREPORTED_CAPACITY.keptReady,
    othersRunning: Math.max(0, (status.queue.running ?? 0) - yoursRunning),
    tokenConcurrency: status.you.token.concurrency,
  }
}

/** What taking turns costs on this server. */
function readiness(reported: boolean, keptReady: number, sessions: number): string {
  const reread = 'each time the work passes between the agent and a subagent, the prompt is read again.'
  if (!reported) return `This server does not say how many conversations it keeps ready, so Fieldbook counts one: ${reread}`
  if (keptReady <= sessions) {
    const kept = `This server keeps ${count(keptReady, 'conversation')} ready`
    return sessions === 1 ? `${kept}: ${reread}` : `${kept}, and ${running(sessions)} here: ${reread}`
  }
  return `This server keeps ${count(keptReady, 'conversation')} ready: ${count(keptReady - sessions, 'subagent')} fit.`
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
