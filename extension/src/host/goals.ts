// Goals: "Keep going until done" (PLAN §6, Phase 4). A goal is dsh's: its round driver starts a round each time the
// session is idle, a turn of its own in the session's own mode, until the agent marks the goal complete, it is paused
// or cleared, or it has run its rounds. What Fieldbook adds:
//
// - Each goal it makes has GOAL_ROUND_LIMIT rounds, and the patch makes that dsh's default for a goal the model makes
//   without naming one. The model's goal tools may name another limit in a turn the person started (dsh lets them):
//   the keeper sets it back to the limit as soon as it sees the change, and pauses the goal if it cannot.
// - Pause and Clear read the goal's revision from dsh just before they act, and try again once when another client
//   changed it meanwhile, so that they work whatever the page last drew. Pause stops the round that runs (dsh's own).
// - A goal is made, or resumed, in Full access only once VS Code's own dialog has said what that means; and a goal
//   whose session is in a mode the panel no longer offers (Full access with its setting turned off) is paused.
// - The panel shows whether dsh will start the next round by itself: after the agent restarted it does not until the
//   goal is resumed (dsh keeps that in memory only, so the keeper asks).
import { GOAL_ROUND_LIMIT } from '@fieldbook/shared'
import type { GoalState } from '@fieldbook/shared'
import type { GoalView, Mode } from '../shared/model.ts'
import type { AgentBackend } from './backend/AgentBackend.ts'
import type { SessionController } from './sessions/controller.ts'

export { GOAL_ROUND_LIMIT }

/** The longest objective sent to dsh, in characters: a message longer than this is the goal's first part only. */
export const MAX_OBJECTIVE = 4000

/** What the keeper needs of the host. */
export interface GoalKeeperHost {
  readonly log: { info(line: string): void; warn(line: string): void }
  /** VS Code's own modal dialog: `true` only when the person chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>
  /** A notice in the panel, by id; `undefined` takes it away. */
  notice(id: string, notice: { readonly tone: 'info' | 'warning'; readonly text: string } | undefined): void
  /** Draw again: what dsh said changed. */
  changed(): void
  /** VS Code's global storage, shared by every window: the goals the person let run in Full access. */
  recall(key: string): string | undefined
  remember(key: string, value: string | undefined): Promise<void>
}

/** Where the goals the person let run in Full access (through VS Code's dialog) are remembered, for every window. */
export const FULL_ACCESS_GOALS_KEY = 'fieldbook.fullAccessGoals'

/** What the panel says of a goal it paused because its session is in Full access and nobody let it run there. */
export const FULL_ACCESS_PAUSED =
  'The goal was paused: its session is in Full access, where its rounds would run without the sandbox and without asking you, and you did not start it there. Resume it to let it go on: Fieldbook asks you first.'

/** The words of VS Code's dialog before a goal runs, or runs on, in Full access. */
export function fullAccessGoalDialog(rounds: number, resuming: boolean): { readonly message: string; readonly detail: string; readonly action: string } {
  return {
    message: resuming ? 'Resume the goal in Full access?' : 'Keep going until done, in Full access?',
    detail: `This session is in Full access: no sandbox, and the agent never asks. With a goal, it carries on by itself for up to ${rounds} rounds, each a turn with the network and every file you can change, without you sending anything.`,
    action: resuming ? 'Resume in Full access' : 'Keep going in Full access',
  }
}

/** The goal's objective, from what the person wrote: on one line's worth of space, without its surrounding blanks. */
export function objectiveOf(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= MAX_OBJECTIVE ? trimmed : `${trimmed.slice(0, MAX_OBJECTIVE - 1)}…`
}

export class GoalKeeper {
  readonly #host: GoalKeeperHost
  readonly #limit: number
  /** Whether dsh's round driver is armed, by session: what dsh last said. */
  readonly #armed = new Map<string, boolean>()
  /** The goal (id and revision) last looked at, by session: it is looked at again when that changes. */
  readonly #lookedAt = new Map<string, string>()
  /** Sessions whose goal is being made here now. */
  readonly #making = new Set<string>()
  /** Sessions whose goal is being acted on: one action at a time. */
  readonly #acting = new Set<string>()

  constructor(host: GoalKeeperHost, limit = GOAL_ROUND_LIMIT) {
    this.#host = host
    this.#limit = limit
  }

  get limit(): number {
    return this.#limit
  }

  /**
   * The open session's goal changed, or its turn ended: ask dsh how it is (armed or not), and set its round limit
   * back when the model changed it; pause it when its session's mode is not offered here.
   */
  observe(controller: SessionController, modeOffered: (mode: Mode) => boolean): void {
    const goal = controller.projection.memory.goal
    const conversation = controller.projection.conversation
    const key = goal === undefined ? '' : `${goal.id}:${goal.revision}:${goal.phase}:${goal.maxGoalRounds}:${conversation.running}:${conversation.mode ?? ''}`
    if (this.#lookedAt.get(controller.sessionId) === key) return
    this.#lookedAt.set(controller.sessionId, key)
    if (goal === undefined || goal.phase === 'complete') return
    void this.#check(controller, modeOffered)
  }

  async #check(controller: SessionController, modeOffered: (mode: Mode) => boolean): Promise<void> {
    let state: GoalState | undefined
    try {
      state = await controller.goalState()
    } catch (error) {
      this.#host.log.warn(`Could not read the session's goal: ${message(error)}`)
      return
    }
    if (state === undefined) return
    this.#armed.set(controller.sessionId, state.armed)
    // Above the limit, and above the rounds begun (which dsh refuses to go past): set back.
    if (state.maxGoalRounds > Math.max(this.#limit, state.roundsStarted) && state.phase !== 'complete') await this.#keepLimit(controller, state)
    const mode = controller.projection.conversation.mode
    if (state.phase === 'active' && mode === 'fullAccess' && modeOffered(mode) && !this.#making.has(controller.sessionId) && !this.#letRun(controller.sessionId, state.id)) {
      // A goal nobody let run without the sandbox (the model's own, or one made before the switch): paused, and
      // Resume asks in VS Code's own dialog first.
      this.#host.log.warn('A goal runs in a Full access session, and the person did not start it there: it is paused.')
      await this.#change(controller, 'pause').catch((error: unknown) => this.#host.log.warn(`The goal could not be paused: ${message(error)}`))
      this.#host.notice('goal-full-access', { tone: 'warning', text: FULL_ACCESS_PAUSED })
    } else if (state.phase === 'active' && mode !== undefined && !modeOffered(mode)) {
      this.#host.log.warn('The goal\'s session is in a mode this window does not offer: its goal is paused.')
      await this.#change(controller, 'pause').catch((error: unknown) => this.#host.log.warn(`The goal could not be paused: ${message(error)}`))
      this.#host.notice('goal-mode', { tone: 'warning', text: 'The goal was paused: its session is in a mode Fieldbook does not offer here (Full access, with its setting off).' })
    }
    this.#host.changed()
  }

  /** The model named a larger limit: set back to ours (never below the rounds begun), or the goal paused. */
  async #keepLimit(controller: SessionController, state: GoalState): Promise<void> {
    const limit = Math.max(this.#limit, state.roundsStarted)
    try {
      await controller.goal({ kind: 'cap', ref: state, maxRounds: limit })
      this.#host.notice('goal-limit', { tone: 'info', text: `The agent set its goal to run up to ${state.maxGoalRounds} rounds. Fieldbook set it back to ${limit}.` })
      this.#host.log.info(`The goal's round limit was ${state.maxGoalRounds}: set back to ${limit}.`)
    } catch (error) {
      this.#host.log.warn(`The goal's round limit could not be set back (${message(error)}): it is paused.`)
      await this.#change(controller, 'pause').catch(() => undefined)
      this.#host.notice('goal-limit', { tone: 'warning', text: `The agent set its goal to run up to ${state.maxGoalRounds} rounds, and Fieldbook could not set it back to ${limit}: the goal is paused.` })
    }
  }

  /** The goal as the panel draws it: the projection's, with whether dsh will start its next round by itself. */
  view(controller: SessionController): GoalView | undefined {
    const goal = controller.projection.conversation.goal
    if (goal === undefined) return undefined
    const armed = this.#armed.get(controller.sessionId)
    return { ...goal, waiting: goal.phase === 'active' && armed === false && !controller.projection.conversation.running }
  }

  /**
   * Whether a goal may be made in a session in this mode: in Full access, only once VS Code's own dialog has said what
   * that means. Asked before the message that makes it is sent.
   */
  async mayCreate(mode: Mode | undefined): Promise<boolean> {
    if (mode !== 'fullAccess') return true
    const dialog = fullAccessGoalDialog(this.#limit, false)
    return this.#host.confirm(dialog.message, dialog.detail, dialog.action)
  }

  /**
   * Make the open session's goal: what the person wrote, with GOAL_ROUND_LIMIT rounds. In Full access (VS Code's
   * dialog said so first: `mayCreate`), it is remembered as one the person let run there.
   */
  async create(controller: SessionController, objective: string): Promise<void> {
    // Made here, after the dialog: not taken for one nobody let run while it is remembered.
    this.#making.add(controller.sessionId)
    try {
      await controller.goal({ kind: 'create', objective: objectiveOf(objective), maxRounds: this.#limit })
      this.#armed.set(controller.sessionId, true)
      if (controller.projection.conversation.mode === 'fullAccess') await this.#allowRun(controller)
    } finally {
      this.#making.delete(controller.sessionId)
    }
    if (controller.projection.conversation.mode === 'fullAccess') this.#lookedAt.delete(controller.sessionId)
    this.#host.changed()
  }

  /** Pause, resume or clear the open session's goal: what dsh has now, whatever the page drew. */
  async act(controller: SessionController, action: 'pause' | 'resume' | 'clear'): Promise<void> {
    if (this.#acting.has(controller.sessionId)) return
    this.#acting.add(controller.sessionId)
    try {
      if (action === 'resume' && controller.projection.conversation.mode === 'fullAccess') {
        const dialog = fullAccessGoalDialog(this.#limit, true)
        if (!(await this.#host.confirm(dialog.message, dialog.detail, dialog.action))) return
      }
      // Resumed here, after the dialog: not taken for one nobody let run while that is remembered.
      if (action === 'resume') this.#making.add(controller.sessionId)
      try {
        await this.#change(controller, action)
        if (action === 'resume') this.#armed.set(controller.sessionId, true)
        if (action === 'resume' && controller.projection.conversation.mode === 'fullAccess') await this.#allowRun(controller)
      } finally {
        if (action === 'resume') this.#making.delete(controller.sessionId)
      }
      if (action === 'resume') this.#host.notice('goal-full-access', undefined)
      if (action === 'clear') this.#host.notice('goal-limit', undefined)
    } finally {
      this.#acting.delete(controller.sessionId)
      this.#host.changed()
    }
  }

  /** One change, at the revision dsh has now; again once when another client changed the goal meanwhile. */
  async #change(controller: SessionController, action: 'pause' | 'resume' | 'clear'): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const state = await controller.goalState()
      if (state === undefined) return
      // Nothing to do: paused already, or nothing to pause.
      if (action === 'pause' && state.phase !== 'active') return
      if (action === 'resume' && state.phase === 'active' && state.armed) return
      try {
        await controller.goal({ kind: action, ref: state })
        return
      } catch (error) {
        if (attempt >= 2 || !/stale goal ref/i.test(message(error))) throw error
      }
    }
  }

  /**
   * A session not open here ended a turn: its goal (when it has one) is looked at, and its round limit, through the agent, so that
   * the model raising it in a session nobody watches here is caught at the end of that turn (before its next round).
   */
  async checkListed(sessionId: string, backend: Pick<AgentBackend, 'sessionGoal' | 'changeSessionGoal'>, fullAccess = false): Promise<GoalState | undefined> {
    let state: GoalState | undefined
    try {
      state = await backend.sessionGoal(sessionId)
    } catch (error) {
      this.#host.log.warn(`Could not read the goal of ${sessionId}: ${message(error)}`)
      return undefined
    }
    if (state === undefined || state.phase === 'complete') return state
    if (fullAccess && state.phase === 'active' && !this.#letRun(sessionId, state.id)) {
      this.#host.log.warn(`A goal of ${sessionId} runs in Full access, and the person did not start it there: it is paused.`)
      await backend.changeSessionGoal(sessionId, { kind: 'pause', ref: state }).catch((error: unknown) => this.#host.log.warn(`It could not be paused: ${message(error)}`))
      return { ...state, phase: 'paused' }
    }
    if (state.maxGoalRounds <= Math.max(this.#limit, state.roundsStarted)) return state
    const limit = Math.max(this.#limit, state.roundsStarted)
    try {
      await backend.changeSessionGoal(sessionId, { kind: 'cap', ref: state, maxRounds: limit })
      this.#host.log.info(`The goal of ${sessionId} had a round limit of ${state.maxGoalRounds}: set back to ${limit}.`)
    } catch (error) {
      this.#host.log.warn(`The goal of ${sessionId} could not be set back (${message(error)}): it is paused.`)
      if (state.phase === 'active') await backend.changeSessionGoal(sessionId, { kind: 'pause', ref: state }).catch(() => undefined)
    }
    return state
  }

  /** Goals the person let run in Full access, in every window: `<session>:<goal>`. */
  #allowed(): string[] {
    try {
      const value: unknown = JSON.parse(this.#host.recall(FULL_ACCESS_GOALS_KEY) ?? '[]')
      return Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []
    } catch {
      return []
    }
  }

  #letRun(sessionId: string, goalId: string): boolean {
    return this.#allowed().includes(`${sessionId}:${goalId}`)
  }

  async #allowRun(controller: SessionController): Promise<void> {
    const state = await controller.goalState().catch(() => undefined)
    if (state === undefined) return
    await this.#host.remember(FULL_ACCESS_GOALS_KEY, JSON.stringify([...this.#allowed(), `${controller.sessionId}:${state.id}`].slice(-200)))
  }

  /** The session is no longer open here. */
  forget(sessionId: string): void {
    this.#armed.delete(sessionId)
    this.#lookedAt.delete(sessionId)
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
