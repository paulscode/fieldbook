// dsh's goals ("keep going until done"), through its gateway: the goal service's own calls (`goals/*`), which take the
// session as `agentId` and name a goal by its id and revision. Read at the pin (0.2.2-rc.5, dsh-goal's
// `typert.host.js`) and run against it (extension/test/integration/goals.test.ts).
//
// - A goal is `active`, `paused`, `blocked` (its reason says why: `round-limit` when it ran out of rounds) or
//   `complete`. While it is active and armed, dsh's round driver starts a round each time the session is idle: a turn
//   of its own, in the session's own mode, opened by a message whose source is `goal`.
// - dsh counts the rounds and refuses one past `maxGoalRounds`, which only these calls, or the model through its
//   goal tools in a turn the person started, can change. A caller keeps the limit by setting it again (`edit`).
// - Pausing while a turn runs stops that turn.
// - A mutation names the revision it read; a stale one is refused (`gateway/internal`, "stale goal ref").
import type { CallOptions, GatewayRpc } from './client.ts'
import { GatewayError } from './errors.ts'
import { isRecord } from './wire.ts'

/**
 * The most rounds a goal runs: dsh's own default for a goal made without a limit (the patch's `goal` row), and the
 * limit Fieldbook gives each goal it makes and sets again when the model changes it. dsh's default is 256.
 */
export const GOAL_ROUND_LIMIT = 12

export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/** A goal's identity and the revision a change is based on. */
export interface GoalRef {
  readonly id: string
  readonly revision: number
}

/** A session's goal, as dsh's goal service has it now. */
export interface GoalState extends GoalRef {
  readonly objective: string
  readonly phase: GoalPhase
  /** Rounds dsh admitted so far. */
  readonly roundsStarted: number
  readonly maxGoalRounds: number
  /** Why it is blocked: `round-limit`, `model-reported`, … */
  readonly blockedReason: { readonly code: string; readonly message: string } | undefined
  /** Whether dsh will start the next round by itself (false after the agent restarted, until it is resumed). */
  readonly armed: boolean
}

const PHASES: readonly GoalPhase[] = ['active', 'paused', 'blocked', 'complete']

function unexpected(method: string): GatewayError {
  return new GatewayError('client/unexpected-answer', `${method}: the agent's answer is not what Fieldbook expects from this version of dsh.`)
}

/** A goal from dsh's answer; `undefined` for none. */
export function parseGoalState(method: string, value: unknown): GoalState | undefined {
  if (value === null || value === undefined) return undefined
  if (!isRecord(value)) throw unexpected(method)
  const { id, revision, objective, phase, roundsStarted, maxGoalRounds, blockedReason, activation } = value
  if (typeof id !== 'string' || id === '' || !isCount(revision) || typeof objective !== 'string' || !PHASES.includes(phase as GoalPhase) || !isCount(roundsStarted) || !isCount(maxGoalRounds)) {
    throw unexpected(method)
  }
  const reason = isRecord(blockedReason) && typeof blockedReason['code'] === 'string' && typeof blockedReason['message'] === 'string' ? { code: blockedReason['code'], message: blockedReason['message'] } : undefined
  return { id, revision, objective, phase: phase as GoalPhase, roundsStarted, maxGoalRounds, blockedReason: reason, armed: activation === 'armed' }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** The session's goal now; `undefined` when it has none. */
export async function getGoal(gw: GatewayRpc, sessionId: string, options?: CallOptions): Promise<GoalState | undefined> {
  return parseGoalState('goals/get', await gw.rpc('goals/get', { agentId: sessionId }, options))
}

/**
 * Give a session a goal: dsh starts its rounds once the session is idle. Refused while it has one that is not
 * complete (clear it first).
 */
export async function createGoal(gw: GatewayRpc, sessionId: string, request: { readonly objective: string; readonly maxGoalRounds: number }, options?: CallOptions): Promise<GoalRef> {
  if (!Number.isSafeInteger(request.maxGoalRounds) || request.maxGoalRounds < 1) throw new TypeError('createGoal: maxGoalRounds must be a whole number, 1 or more.')
  const value = await gw.rpc('goals/create', { agentId: sessionId, request: { objective: request.objective, maxGoalRounds: request.maxGoalRounds } }, options)
  const ref = isRecord(value) ? value['ref'] : undefined
  if (!isRecord(ref) || typeof ref['id'] !== 'string' || !isCount(ref['revision'])) throw unexpected('goals/create')
  return { id: ref['id'], revision: ref['revision'] }
}

/** Change a goal's round limit, its phase as it was. */
export async function capGoal(gw: GatewayRpc, sessionId: string, ref: GoalRef, maxGoalRounds: number, options?: CallOptions): Promise<GoalState> {
  if (!Number.isSafeInteger(maxGoalRounds) || maxGoalRounds < 1) throw new TypeError('capGoal: maxGoalRounds must be a whole number, 1 or more.')
  const goal = parseGoalState('goals/edit', await gw.rpc('goals/edit', { agentId: sessionId, ref: { id: ref.id, revision: ref.revision }, request: { maxGoalRounds } }, options))
  if (goal === undefined) throw unexpected('goals/edit')
  return goal
}

/** Pause (stopping the round that runs), resume, or clear a goal. */
export async function changeGoal(gw: GatewayRpc, sessionId: string, action: 'pause' | 'resume' | 'clear', ref: GoalRef, options?: CallOptions): Promise<void> {
  await gw.rpc(`goals/${action}`, { agentId: sessionId, ref: { id: ref.id, revision: ref.revision } }, options)
}
