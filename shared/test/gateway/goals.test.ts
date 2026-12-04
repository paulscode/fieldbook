import { describe, expect, it } from 'vitest'
import type { CallOptions, GatewayRpc } from '../../src/gateway/client.ts'
import { GatewayError } from '../../src/gateway/errors.ts'
import { capGoal, changeGoal, createGoal, getGoal, parseGoalState } from '../../src/gateway/goals.ts'

class Recorder implements GatewayRpc {
  readonly calls: { method: string; args: unknown }[] = []
  constructor(private readonly answer: (method: string) => unknown) {}
  async rpc<T>(method: string, args: Readonly<Record<string, unknown>>, _options?: CallOptions): Promise<T> {
    this.calls.push({ method, args })
    return this.answer(method) as T
  }
}

/** A goal as the pinned dsh's goals/get gave it (run in the integration tests). */
const BLOCKED = {
  id: 'goal-1',
  revision: 2,
  objective: 'Say hello each round.',
  phase: 'blocked',
  maxGoalRounds: 3,
  blockedReason: { code: 'round-limit', message: 'Goal reached its configured limit of 3 rounds.' },
  roundsStarted: 3,
  createdAt: 1,
  updatedAt: 2,
  activation: 'disarmed',
}

describe("dsh's goals", () => {
  it('reads a goal as dsh gives it, its reason and whether it is armed', async () => {
    const gw = new Recorder(() => BLOCKED)
    await expect(getGoal(gw, 'session-1')).resolves.toEqual({
      id: 'goal-1',
      revision: 2,
      objective: 'Say hello each round.',
      phase: 'blocked',
      roundsStarted: 3,
      maxGoalRounds: 3,
      blockedReason: { code: 'round-limit', message: 'Goal reached its configured limit of 3 rounds.' },
      armed: false,
    })
    expect(gw.calls).toEqual([{ method: 'goals/get', args: { agentId: 'session-1' } }])
  })

  it('reads no goal as none, and refuses an answer of another shape', async () => {
    await expect(getGoal(new Recorder(() => null), 's')).resolves.toBeUndefined()
    await expect(getGoal(new Recorder(() => ({ ...BLOCKED, phase: 'finished' })), 's')).rejects.toBeInstanceOf(GatewayError)
    await expect(getGoal(new Recorder(() => ({ ...BLOCKED, maxGoalRounds: -1 })), 's')).rejects.toBeInstanceOf(GatewayError)
    expect(parseGoalState('x', { ...BLOCKED, phase: 'active', activation: 'armed', blockedReason: undefined })).toMatchObject({ armed: true, blockedReason: undefined })
  })

  it('creates a goal with its own round limit, as dsh takes it', async () => {
    const gw = new Recorder(() => ({ ref: { id: 'goal-1', revision: 1 } }))
    await expect(createGoal(gw, 'session-1', { objective: 'Fix it.', maxGoalRounds: 12 })).resolves.toEqual({ id: 'goal-1', revision: 1 })
    expect(gw.calls[0]).toEqual({ method: 'goals/create', args: { agentId: 'session-1', request: { objective: 'Fix it.', maxGoalRounds: 12 } } })
    await expect(createGoal(gw, 'session-1', { objective: 'Fix it.', maxGoalRounds: 0 })).rejects.toBeInstanceOf(TypeError)
    await expect(createGoal(new Recorder(() => ({})), 's', { objective: 'x', maxGoalRounds: 1 })).rejects.toBeInstanceOf(GatewayError)
  })

  it('sets the round limit again, and pauses, resumes and clears, naming the revision read', async () => {
    const gw = new Recorder((method) => (method === 'goals/edit' ? { ...BLOCKED, revision: 3, maxGoalRounds: 12 } : null))
    await expect(capGoal(gw, 'session-1', { id: 'goal-1', revision: 2 }, 12)).resolves.toMatchObject({ revision: 3, maxGoalRounds: 12 })
    await changeGoal(gw, 'session-1', 'pause', { id: 'goal-1', revision: 3 })
    await changeGoal(gw, 'session-1', 'clear', { id: 'goal-1', revision: 4 })
    expect(gw.calls).toEqual([
      { method: 'goals/edit', args: { agentId: 'session-1', ref: { id: 'goal-1', revision: 2 }, request: { maxGoalRounds: 12 } } },
      { method: 'goals/pause', args: { agentId: 'session-1', ref: { id: 'goal-1', revision: 3 } } },
      { method: 'goals/clear', args: { agentId: 'session-1', ref: { id: 'goal-1', revision: 4 } } },
    ])
  })
})
