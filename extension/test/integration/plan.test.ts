// Plan mode and its review, and questions, against the pinned dsh and Outcrop's dev stack (whose fake engine makes
// the calls a prompt scripts: `exit_plan_mode`, `ask_user_question`), read through the projector as the extension
// reads them; then a plan carried out in a new session, end to end through the host. Skipped without the
// integration variables (test/README.md).
import { describe, expect, it, vi } from 'vitest'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import type { QuestionRequest } from '../../src/host/backend/AgentBackend.ts'
import { interactionFor } from '../../src/host/sessions/projector.ts'
import { items, of, useAgent, useHost } from './agent-suite.ts'
import type { Followed } from './agent-suite.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('plan mode and questions, against the pinned dsh and the dev stack', () => {
  const agent = useAgent(settings)

  it('claims plan review and questions, which these tests show', () => {
    expect(agent.backend.capabilities).toMatchObject({ planReview: true, questions: true })
  })

  describe('plan mode and its review', () => {
    const PLAN = '# Swap the arguments\n\n1. Swap them in `add`.'
    const presented = `Plan it. ${scripted('exit_plan_mode', { plan: PLAN })}`

    async function reviewing(): Promise<{ session: Followed; request: QuestionRequest; itemId: string }> {
      const count = agent.questions.length
      const session = await agent.newSession({ mode: 'plan' })
      expect(session.projection().conversation.mode).toBe('plan')
      await session.handle.prompt([{ type: 'text', text: presented }])
      const request = await agent.asked(session.handle.sessionId, count)
      session.inputs.push({ kind: 'interaction', interaction: request.interaction })
      const [plan] = of(session.projection().conversation, 'plan')
      expect(plan).toMatchObject({ state: 'proposed', answerable: true, title: 'Swap the arguments', markdown: PLAN })
      expect(interactionFor(session.projection(), plan?.id ?? '')?.eventId).toBe(request.interaction.eventId)
      expect(session.projection().activity.waitingQuestion).toBe(true)
      // dsh asks it as one question, which names the plan's call in its intent.
      expect(request.interaction.questions).toEqual([expect.objectContaining({ id: 'plan-review', detail: PLAN, planReview: { approve: 'Approve' }, options: [expect.objectContaining({ label: 'Approve' }), expect.objectContaining({ label: 'Keep planning' })] })])
      return { session, request, itemId: plan?.id ?? '' }
    }

    it('"Do it here": approved first, then the mode changes; the session leaves plan mode and goes on in the same turn', async () => {
      const { session, request } = await reviewing()
      await request.answer([{ id: 'plan-review', selected: ['Approve'] }])
      await session.handle.setMode('edit')
      const conversation = await agent.turnEnds(session)
      expect(of(conversation, 'plan')[0]).toMatchObject({ state: 'approved', answerable: false })
      expect(conversation.mode).toBe('edit')
      // One turn: the agent carried on from its next step.
      expect(of(conversation, 'summary')).toHaveLength(1)
      expect(of(conversation, 'text').at(-1)?.text).toContain('Plan approved')
      session.handle.close()
    })

    it('"Do it in a new session": the review set aside ends the turn, and the session stays in plan mode', async () => {
      const { session, request } = await reviewing()
      await request.dismiss()
      const conversation = await agent.turnEnds(session)
      expect(of(conversation, 'plan')[0]).toMatchObject({ state: 'set-aside', answerable: false })
      expect(of(conversation, 'summary')[0]).toMatchObject({ outcome: 'completed', steps: 1 })
      expect(conversation.mode).toBe('plan')
      session.handle.close()
    })

    it('"Keep planning": the agent is sent back with the words given, and stays in plan mode', async () => {
      const { session, request } = await reviewing()
      await request.answer([{ id: 'plan-review', selected: ['Keep planning'], custom: 'Add a rollback.' }])
      const conversation = await agent.turnEnds(session)
      expect(of(conversation, 'plan')[0]).toMatchObject({ state: 'rejected' })
      expect(of(conversation, 'text').at(-1)?.text).toContain('Add a rollback.')
      expect(conversation.mode).toBe('plan')
      session.handle.close()
    })

    it('a Plan session opened again (its plan mode switched before the history shown) leaves plan mode when asked', async () => {
      const session = await agent.newSession({ mode: 'plan' })
      for (let turn = 1; turn <= 20; turn += 1) {
        await session.handle.prompt([{ type: 'text', text: `Think about part ${turn}.` }])
        await agent.turnEnds(session, turn)
      }
      session.handle.close()
      const again = await agent.open(session.handle.sessionId)
      // The snapshot does not reach back to the switch: dsh's summary says plan mode is on.
      const snapshot = again.inputs.find((input) => input.kind === 'snapshot')
      expect(snapshot?.kind === 'snapshot' && snapshot.snapshot.events.some((event) => event.type === 'plan/mode')).toBe(false)
      expect(again.projection().conversation.mode).toBe('plan')
      await again.handle.setMode('edit')
      await eventually(() => again.projection().conversation.mode === 'edit', 10_000, 'leaving plan mode')
      expect(again.projection().memory.events.some((event) => event.type === 'plan/mode' && (event.data as { active?: boolean }).active === false)).toBe(true)
      again.handle.close()
    })

    it('a session switched into plan mode, and out of it, through dsh\'s own commands', async () => {
      const session = await agent.newSession()
      await session.handle.setMode('plan')
      await eventually(() => session.projection().conversation.mode === 'plan', 10_000, 'plan mode')
      await session.handle.setMode('askBeforeEdits')
      await eventually(() => session.projection().conversation.mode === 'askBeforeEdits', 10_000, 'leaving plan mode')
      session.handle.close()
    })
  })

  it('asks several questions at once, takes an answer of the person\'s own words, and is set aside as dsh\'s own page does', async () => {
    const ask = scripted('ask_user_question', {
      questions: [
        { id: 'files', question: 'Which files should the test cover?', options: [{ label: 'retry.ts' }, { label: 'backoff.ts' }], multi_select: true },
        { id: 'else', question: 'Anything else to know?' },
      ],
    })
    let count = agent.questions.length
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: `Ask me. ${ask}` }])
    const request = await agent.asked(session.handle.sessionId, count)
    session.inputs.push({ kind: 'interaction', interaction: request.interaction })
    const [card] = of(session.projection().conversation, 'question')
    expect(card).toMatchObject({ state: 'waiting', answerable: true, questions: [{ id: 'files', multiSelect: true, options: [{ label: 'retry.ts' }, { label: 'backoff.ts' }] }, { id: 'else', options: [] }] })
    await request.answer([
      { id: 'files', selected: ['retry.ts', 'backoff.ts'] },
      { id: 'else', selected: [], custom: 'Use the fake timers.' },
    ])
    const answered = await agent.turnEnds(session)
    expect(of(answered, 'question')[0]).toMatchObject({ state: 'answered', answerable: false })
    // What the model is given: every answer, the person's own words among them.
    const results = session.projection().memory.events.filter((event) => event.type === 'tool/result').map((event) => JSON.stringify(event.data))
    expect(results.at(-1)).toContain('Use the fake timers.')
    expect(results.at(-1)).toContain('backoff.ts')
    // Set aside, as dsh's own page does: the call fails with dsh's words, and the turn goes on to its end.
    count = agent.questions.length
    await session.handle.prompt([{ type: 'text', text: `Ask again. ${ask}` }])
    const second = await agent.asked(session.handle.sessionId, count)
    await second.dismiss()
    const dismissed = await agent.turnEnds(session, 2)
    expect(of(dismissed, 'question').at(-1)).toMatchObject({ state: 'answered' })
    expect(of(dismissed, 'summary')).toHaveLength(2)
    session.handle.close()
  })
})

describe.skipIf(settings === undefined)('end to end: a plan, through the host', () => {
  const suite = useHost(settings)

  it('plans in a Plan session, carries the plan out in a new session, and lists both', async () => {
    await suite.host.handle({ type: 'send', text: `Plan it. ${scripted('exit_plan_mode', { plan: '# Swap\n\n1. Swap them.' })}`, chips: [], how: 'queue', session: { mode: 'plan', thinking: false } })
    await eventually(() => items(suite.host.state).some((item) => item.kind === 'plan' && item.answerable), 120_000, 'the plan to review')
    const planning = suite.host.state.conversation?.sessionId ?? ''
    expect(suite.host.state.conversation?.mode).toBe('plan')
    expect(suite.host.state.status?.phase).toBe('waiting-you')
    const plan = items(suite.host.state).find((item) => item.kind === 'plan')
    await suite.host.handle({ type: 'answerPlan', id: plan?.id ?? '', decision: 'newSession' })
    await eventually(() => suite.host.state.conversation?.sessionId !== planning, 30_000, 'the new session')
    expect(suite.host.state.conversation?.mode).toBe('edit')
    await eventually(() => items(suite.host.state).some((item) => item.kind === 'summary'), 120_000, 'its first turn to end')
    expect(items(suite.host.state).find((item) => item.kind === 'user')).toMatchObject({ text: expect.stringContaining('Carry out the plan below, which the agent wrote in an earlier session') })
    expect(items(suite.host.state).find((item) => item.kind === 'user')).toMatchObject({ text: expect.stringContaining("The agent's plan, as it wrote it:\n\n> # Swap") })
    await suite.host.handle({ type: 'showSessions', show: true })
    const rows = suite.host.state.sessions.rows
    expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([planning, suite.host.state.conversation?.sessionId]))
    expect(rows.find((row) => row.id === planning)).toMatchObject({ status: 'finished', current: false })
  })
})
