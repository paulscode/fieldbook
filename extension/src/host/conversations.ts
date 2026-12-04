// Who is using the server (PLAN §3.4, "Extra conversations: the rule"; §4.9): this computer's sessions and their
// subagents, others' requests as counts. From that, the subagent limit that follows the server and the person's
// setting (shared/src/outcrop/limit.ts), set in the running agent through its supervisor whenever it changes; whether
// a new session gets the subagent tools at all; and what the panel says when conversations take turns.
//
// Nothing here lets the model change the limit: it is worked out by the host from the server's status and the
// settings, and set through the supervisor's control socket, which the agent's commands cannot reach. The model's
// tools name no setting.
import { capacityFromStatus, subagentLimit } from '@fieldbook/shared'
import type { OutcropStatus, SubagentLimitDecision, SubagentSetting } from '@fieldbook/shared'
import type { PanelNotice } from '../shared/model.ts'
import { readTime } from './context/estimate.ts'

/** How long the limit must stay the same before it is set in the agent: the count of running sessions moves. */
export const SETTLE_MS = 1500

/**
 * The server's status as the host knows it: `undefined` when it has not been asked yet (nothing ran since the panel
 * opened), `null` for a server without the status endpoint.
 */
export type KnownStatus = OutcropStatus | null | undefined

/** The limit for each session, from the setting, the server and the sessions running here (0 counts as 1). */
export function decide(setting: SubagentSetting, status: KnownStatus, sessionsRunning: number): SubagentLimitDecision {
  // Not asked yet: counted as a server that does not say, which is the cautious case.
  return subagentLimit({ setting, server: capacityFromStatus(status ?? null), sessionsRunning })
}

/** The server menu's line about subagents (PLAN §4.9): what the setting means here, and why. */
export function subagentsLine(setting: SubagentSetting, decision: SubagentLimitDecision): string {
  const allowed = decision.atOnce === 0 ? 'none' : `up to ${decision.atOnce} at a time${setting === 'auto' ? '' : ', taking turns'}`
  const anyway = setting === 'auto' && decision.atOnce === 0 ? ' Set fieldbook.subagents to a number to allow them anyway: they then take turns with the agent.' : ''
  return `Subagents: ${allowed}. ${decision.reason}${anyway}`
}

/** The server menu's line about workflows: they run outside the subagent rule (PLAN §3.4). */
export function workflowsLine(workflows: boolean, decision: SubagentLimitDecision): string | undefined {
  if (!workflows) return undefined
  if (decision.atOnce === 0) return 'Workflows are on in your settings, but new sessions get them only with subagents, which are not allowed here now.'
  return 'Workflows: on. A workflow runs up to 16 subagents, one at a time, whatever the server.'
}

/** Sets the limit in the running agent when it changes, once it has stayed the same a moment. */
export class SubagentGovernor {
  readonly #set: (limit: { readonly depth: 0 | 1; readonly atOnce: number }) => Promise<void>
  readonly #log: { info(line: string): void; warn(line: string): void }
  /** What the agent has, as far as this window set it. */
  #applied: string | undefined
  #wanted: { readonly depth: 0 | 1; readonly atOnce: number } | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #setting = false

  constructor(set: (limit: { readonly depth: 0 | 1; readonly atOnce: number }) => Promise<void>, log: { info(line: string): void; warn(line: string): void }) {
    this.#set = set
    this.#log = log
  }

  /** The limit as worked out now: set in the agent once it has stayed so for SETTLE_MS. */
  want(decision: SubagentLimitDecision): void {
    const key = `${decision.depth}:${decision.atOnce}`
    if (key === this.#applied && this.#timer === undefined) return
    if (this.#wanted !== undefined && `${this.#wanted.depth}:${this.#wanted.atOnce}` === key && this.#timer !== undefined) return
    this.#wanted = { depth: decision.depth, atOnce: decision.atOnce }
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => void this.#apply(), SETTLE_MS)
    this.#timer.unref?.()
  }

  async #apply(): Promise<void> {
    this.#timer = undefined
    const wanted = this.#wanted
    if (wanted === undefined || this.#setting) return
    const key = `${wanted.depth}:${wanted.atOnce}`
    if (key === this.#applied) return
    this.#setting = true
    try {
      await this.#set(wanted)
      this.#applied = key
      this.#log.info(`The agent's subagent limit is now depth ${wanted.depth}, ${wanted.atOnce} at a time.`)
    } catch (error) {
      this.#log.warn(`The agent's subagent limit was not set: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.#setting = false
    }
  }

  /** The connection to the agent was made again (it may have restarted): the limit is set again. */
  forget(): void {
    this.#applied = undefined
  }

  dispose(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }
}

/**
 * What the panel says when this computer's conversations take turns on the server (PLAN §4.9): when more run than
 * the server answers at once. `undefined` when they do not.
 * @param sessions - this computer's sessions with a turn running (any window, any folder).
 * @param subagents - their subagents at work.
 * @param tokens - the open session's size, for what a re-read costs here.
 */
export function takingTurns(status: KnownStatus, sessions: number, subagents: number, tokens: number | undefined, readsPerSecond: number | undefined): PanelNotice | undefined {
  const capacity = capacityFromStatus(status ?? null)
  const atOnce = capacity?.atOnce ?? 1
  const keptReady = capacity?.keptReady ?? 1
  const count = sessions + subagents
  if (count <= atOnce || count < 2) return undefined
  const who =
    subagents === 0
      ? `${count === 2 ? 'Two' : count} of your sessions are taking turns.`
      : sessions <= 1
        ? `This session and its ${subagents === 1 ? 'subagent are' : `${subagents} subagents are`} taking turns.`
        : `${count} of your conversations (${sessions} sessions and ${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}) are taking turns.`
  const answers = atOnce === 1 ? 'one conversation at a time' : `${atOnce} conversations at a time`
  let cost: string
  if (keptReady < count) {
    const time = tokens === undefined ? undefined : readTime(tokens, readsPerSecond)
    const kept = keptReady === 1 ? 'keeps one conversation ready' : `keeps ${keptReady} conversations ready`
    cost = `This server answers ${answers} and ${kept}, so each step reads its prompt again${time === undefined ? '' : ` (about ${time} here)`}. Finishing one first is faster.`
  } else {
    cost = `This server answers ${answers}; it keeps ${keptReady} conversations ready, so nothing is read again, but each waits for the others' steps.`
  }
  return { id: 'taking-turns', tone: 'info', text: `${who} ${cost}`, actions: [] }
}
