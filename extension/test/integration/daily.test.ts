// The adapter's goals, compaction, subagent limits and pictures, against the pinned dsh and Outcrop's dev stack (whose
// fake engine answers each message, and makes the calls a message scripts), read through the projector as the
// extension reads them. Skipped without the integration variables (test/README.md).
import { describe, expect, it, vi } from 'vitest'
import { GOAL_ROUND_LIMIT } from '@fieldbook/shared'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import { GOAL_FULL_ACCESS_REFUSAL, GOAL_LIMIT_REFUSAL } from '../../../shared/dsh-plugins/fieldbook-guard.mjs'
import { of, useAgent } from './agent-suite.ts'

vi.setConfig({ testTimeout: 600_000, hookTimeout: 180_000 })

const settings = integrationSettings()

/** A one-pixel PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe.skipIf(settings === undefined)('goals, compaction, subagents and pictures, against the pinned dsh and the dev stack', () => {
  const agent = useAgent(settings)

  it('claims goals, compaction and subagent limits, which these tests show', () => {
    expect(agent.backend.capabilities).toMatchObject({ goals: true, compact: true, subagents: true })
  })

  it(`runs a goal's rounds to its limit of ${GOAL_ROUND_LIMIT} and stops there, saying why`, async () => {
    const session = await agent.newSession({ preset: 'fieldbook-g' })
    // The fake engine never marks the goal complete: dsh runs it round after round.
    await session.handle.goal({ kind: 'create', objective: 'Say hello each round.', maxRounds: GOAL_ROUND_LIMIT })
    await eventually(async () => (await session.handle.goalState())?.phase === 'blocked', 480_000, 'the goal to stop at its limit')
    const state = await session.handle.goalState()
    expect(state).toMatchObject({ phase: 'blocked', roundsStarted: GOAL_ROUND_LIMIT, maxGoalRounds: GOAL_ROUND_LIMIT, blockedReason: { code: 'round-limit' }, armed: false })
    const projection = session.projection()
    expect(projection.conversation.goal).toEqual({ objective: 'Say hello each round.', phase: 'blocked', rounds: GOAL_ROUND_LIMIT, maxRounds: GOAL_ROUND_LIMIT, blocked: `it ran its ${GOAL_ROUND_LIMIT} rounds, its limit.`, exhausted: true, waiting: false })
    // Each round a turn of its own, opened by the goal: said, with its number.
    expect(of(projection.conversation, 'summary')).toHaveLength(GOAL_ROUND_LIMIT)
    expect(of(projection.conversation, 'notice').map((notice) => notice.text)).toEqual(expect.arrayContaining(['Goal set (at most 12 rounds): Say hello each round.', `The agent works on toward its goal (round ${GOAL_ROUND_LIMIT} of ${GOAL_ROUND_LIMIT}).`, `Goal stopped: it ran its ${GOAL_ROUND_LIMIT} rounds, its limit.`]))
    // dsh refuses to resume a goal that ran its rounds.
    await expect(session.handle.goal({ kind: 'resume', ref: state ?? { id: '', revision: 0 } })).rejects.toThrow(/exhausted/)
    await session.handle.goal({ kind: 'clear', ref: (await session.handle.goalState()) ?? { id: '', revision: 0 } })
    await eventually(() => session.projection().conversation.goal === undefined, 10_000, 'the goal cleared')
    session.handle.close()
  })

  it("refuses, through Fieldbook's guard, a goal the model makes with more than 12 rounds, a larger limit for one, and a goal in Full access", async () => {
    const session = await agent.newSession({ preset: 'fieldbook-g' })
    await session.handle.prompt([{ type: 'text', text: `Work. ${scripted('create_goal', { objective: 'Many rounds.', max_goal_rounds: 40 })}` }])
    await agent.turnEnds(session)
    const refused = of(session.projection().conversation, 'tool').find((tool) => tool.name === 'create_goal')
    expect(refused).toMatchObject({ state: 'failed' })
    expect(refused?.output).toContain(GOAL_LIMIT_REFUSAL)
    expect(await session.handle.goalState()).toBeUndefined()
    await session.handle.prompt([{ type: 'text', text: `Raise it. ${scripted('update_goal', { goal_id: 'goal-x', revision: 1, action: 'edit', max_goal_rounds: 500 })}` }])
    await agent.turnEnds(session, 2)
    expect(of(session.projection().conversation, 'tool').at(-1)?.output).toContain(GOAL_LIMIT_REFUSAL)
    // Within the limit, or none named: dsh makes it, with 12.
    await session.handle.prompt([{ type: 'text', text: `Work on. ${scripted('create_goal', { objective: 'A few rounds.' })}` }])
    await eventually(async () => (await session.handle.goalState()) !== undefined, 120_000, 'the goal')
    const made = await session.handle.goalState()
    expect(made?.maxGoalRounds).toBe(GOAL_ROUND_LIMIT)
    if (made !== undefined) await session.handle.goal({ kind: 'clear', ref: (await session.handle.goalState()) ?? made })
    session.handle.close()
    // Full access: nobody is asked before anything runs, so the model makes no goal at all.
    const full = await agent.newSession({ preset: 'fieldbook-g', mode: 'fullAccess' })
    await full.handle.prompt([{ type: 'text', text: `Work. ${scripted('create_goal', { objective: 'Run on unattended.' })}` }])
    await agent.turnEnds(full)
    expect(of(full.projection().conversation, 'tool').find((tool) => tool.name === 'create_goal')?.output).toContain(GOAL_FULL_ACCESS_REFUSAL)
    expect(await full.handle.goalState()).toBeUndefined()
    full.handle.close()
  })

  it('pauses a goal while its round runs, which stops the round; resumes it, sets its limit again, and clears it', async () => {
    const session = await agent.newSession({ preset: 'fieldbook-g' })
    // Each round asks the person a question, and waits for the answer: the pause comes while one runs.
    await session.handle.goal({ kind: 'create', objective: `Ask each round. ${scripted('ask_user_question', { questions: [{ id: 'q', question: 'Go on?' }] })}`, maxRounds: 3 })
    await eventually(() => session.projection().conversation.running && (session.projection().conversation.goal?.rounds ?? 0) >= 1, 120_000, 'a round to run')
    const running = await session.handle.goalState()
    await session.handle.goal({ kind: 'pause', ref: running ?? { id: '', revision: 0 } })
    await eventually(() => !session.projection().conversation.running, 60_000, 'the round to stop')
    expect(of(session.projection().conversation, 'summary').at(-1)).toMatchObject({ outcome: 'stopped' })
    expect(session.projection().conversation.goal).toMatchObject({ phase: 'paused', rounds: 1 })
    // No new round starts while it is paused.
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(session.projection().conversation.goal?.rounds).toBe(1)
    const paused = await session.handle.goalState()
    await session.handle.goal({ kind: 'cap', ref: paused ?? { id: '', revision: 0 }, maxRounds: 1 })
    expect(await session.handle.goalState()).toMatchObject({ maxGoalRounds: 1, phase: 'paused' })
    await session.handle.goal({ kind: 'clear', ref: (await session.handle.goalState()) ?? { id: '', revision: 0 } })
    expect(await session.handle.goalState()).toBeUndefined()
    session.handle.close()
  })

  it('compacts a session between turns, and says what it did; dsh refuses while a turn runs', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: 'Hello there.' }])
    await agent.turnEnds(session)
    await session.handle.prompt([{ type: 'text', text: 'And again.' }])
    await agent.turnEnds(session, 2)
    const said = await session.handle.compact()
    expect(said).toMatch(/^Compacted \d+ history items/)
    await eventually(() => of(session.projection().conversation, 'notice').some((notice) => notice.notice === 'compaction' && notice.text.startsWith('The conversation so far was summarised')), 30_000, 'the compaction to be said')
    await session.handle.prompt([{ type: 'text', text: `Wait. ${scripted('bash', { command: 'sleep 10', description: 'Wait' })}` }])
    await eventually(() => session.projection().conversation.running, 60_000, 'the turn')
    await expect(session.handle.compact()).rejects.toThrow(/not idle|active compaction/)
    await agent.turnEnds(session, 3)
    session.handle.close()
  })

  it('starts a subagent within the limit, refuses one above it, and lists the child under its parent; the model cannot change the limit', async () => {
    await agent.backend.setSubagentLimit({ depth: 1, atOnce: 1 })
    const session = await agent.newSession({ preset: 'fieldbook-s' })
    await session.handle.prompt([{ type: 'text', text: `Delegate. ${scripted('subagent', { description: 'look around', prompt: 'Say hi.' })}` }])
    await eventually(() => session.projection().activity.subagents.length === 1, 120_000, 'the subagent')
    const [child] = session.projection().activity.subagents
    await eventually(async () => (await agent.backend.listSessions()).some((listed) => listed.sessionId === child?.id && listed.parentSessionId === session.handle.sessionId), 30_000, 'the child in the list')
    expect(child?.label).toBe('look around')
    // A wake-up when it finished: said.
    await eventually(() => of(session.projection().conversation, 'notice').some((notice) => notice.text.startsWith('A subagent finished')), 120_000, 'the child to finish')
    await agent.turnEnds(session, 2)
    // Depth 0: dsh refuses the delegation with a plain message, and the tool stays.
    await agent.backend.setSubagentLimit({ depth: 0, atOnce: 0 })
    await session.handle.prompt([{ type: 'text', text: `Delegate again. ${scripted('subagent', { description: 'again', prompt: 'Say hi.' })}` }])
    await agent.turnEnds(session, 3)
    const refused = of(session.projection().conversation, 'tool').at(-1)
    expect(refused).toMatchObject({ name: 'subagent', state: 'failed' })
    expect(refused?.output).toContain('exceeds maxDepth 0')
    expect(session.projection().activity.subagents).toHaveLength(1)
    // One at a time: two asked for at once, the second is refused while the first works.
    await agent.backend.setSubagentLimit({ depth: 1, atOnce: 1 })
    await session.handle.prompt([{ type: 'text', text: `Delegate two. ${scripted('subagent', { description: 'first of two', prompt: 'Say hi.' })} ${scripted('subagent', { description: 'second of two', prompt: 'Say hi.' })}` }])
    await agent.turnEnds(session, 4)
    const both = of(session.projection().conversation, 'tool').filter((tool) => tool.name === 'subagent').slice(-2)
    expect(both.map((tool) => tool.state)).toEqual(['done', 'failed'])
    expect(both[1]?.output).toContain('subagent limit reached (active child limit: 1)')
    expect(session.projection().activity.subagents.map((child) => child.label)).toEqual(['look around', 'first of two'])
    // No tool the model has writes dsh's settings: a call to one is unknown to dsh.
    await session.handle.prompt([{ type: 'text', text: `Raise it. ${scripted('settings_update', { ns: 'subagent', patch: { maxDepth: 5 } })}` }])
    await eventually(() => of(session.projection().conversation, 'tool').some((tool) => tool.name === 'settings_update' && tool.state === 'failed'), 120_000, 'the call refused')
    session.handle.close()
  })

  it('sends a picture with a message, which dsh stores and the history shows', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: 'What is this?' }, { type: 'image', mediaType: 'image/png', data: PNG, name: 'dot.png' }])
    const conversation = await agent.turnEnds(session)
    expect(of(conversation, 'user')[0]).toMatchObject({ text: 'What is this?', chips: [{ kind: 'image', name: 'dot.png' }] })
    const message = session.projection().memory.events.find((event) => event.type === 'user/message' && JSON.stringify(event.data).includes('dot.png'))
    expect(JSON.stringify(message?.data)).toContain('"mediaType":"image/png"')
    // Not a picture: dsh refuses it.
    await expect(session.handle.prompt([{ type: 'text', text: 'And this?' }, { type: 'image', mediaType: 'image/png', data: Buffer.from('<svg/>').toString('base64'), name: 'x.png' }])).rejects.toThrow()
    session.handle.close()
  })
})
