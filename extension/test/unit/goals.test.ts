// Goals through the host (PLAN §6): "Keep going until done", its round limit that the model cannot raise, Pause and
// Clear that work whatever revision the page drew, and the checks a goal in Full access goes through.
import { describe, expect, it } from 'vitest'
import { GOAL_ROUND_LIMIT } from '@fieldbook/shared'
import { FULL_ACCESS_PAUSED, fullAccessGoalDialog, objectiveOf, MAX_OBJECTIVE } from '../../src/host/goals.ts'
import { harness, until } from './host-harness.ts'

async function goalSession(settings: Parameters<typeof harness>[0] = {}) {
  const h = harness(settings)
  await h.host.start()
  await h.host.send('Make every test pass.', [], 'queue', { mode: 'edit', thinking: false }, true)
  await until(() => h.host.state.conversation?.goal !== undefined, 'the goal')
  const sessionId = h.host.state.conversation?.sessionId ?? ''
  return { ...h, sessionId }
}

describe('goals, through the host', () => {
  it('makes the first message the goal of a session with the goal tools, after the message, with its own round limit', async () => {
    const h = await goalSession()
    expect(GOAL_ROUND_LIMIT).toBe(12)
    expect(h.backend.created).toEqual([{ cwd: '/home/you/project', mode: 'edit', preset: 'fieldbook-g', thinking: false }])
    expect(h.backend.prompts.map((prompt) => prompt.parts)).toEqual([[{ type: 'text', text: 'Make every test pass.' }]])
    expect(h.backend.goalActions).toEqual([{ sessionId: h.sessionId, action: { kind: 'create', objective: 'Make every test pass.', maxRounds: 12 } }])
    expect(h.host.state.conversation?.goal).toEqual({ objective: 'Make every test pass.', phase: 'active', rounds: 0, maxRounds: 12, blocked: undefined, exhausted: false, waiting: false })
    expect(h.host.state.composer.keepGoing).toBe(false)
    expect(h.contexts.get('fieldbook.hasGoal')).toBe(true)
    // Its rounds, as dsh counts them.
    h.backend.changeGoalElsewhere(h.sessionId, { round: true })
    h.backend.changeGoalElsewhere(h.sessionId, { round: true })
    await until(() => h.host.state.conversation?.goal?.rounds === 2, 'two rounds')
    expect(h.host.state.conversation?.items.filter((item) => item.kind === 'notice').map((item) => (item.kind === 'notice' ? item.text : ''))).toEqual(
      expect.arrayContaining(['Goal set (at most 12 rounds): Make every test pass.', 'The agent works on toward its goal (round 2 of 12).']),
    )
    await h.host.dispose()
  })

  it('gives every new session the goal tools when the setting is on, and ticks "Keep going until done" for it', async () => {
    const h = harness({ settings: { goals: true } })
    await h.host.start()
    expect(h.host.state.composer.newSession).toMatchObject({ keepGoing: true })
    await h.host.newSession()
    expect(h.backend.created.at(-1)).toMatchObject({ preset: 'fieldbook-g' })
    expect(h.host.state.composer).toMatchObject({ keepGoing: true, goalRounds: 12 })
    await h.host.dispose()
  })

  it('does not make a goal in a session without the goal tools, and says so; a blank one is set aside for one that has them', async () => {
    const h = harness()
    await h.host.start()
    await h.host.newSession()
    const blank = h.host.state.conversation?.sessionId
    // Nothing was sent in it: a new session with the goal tools takes the message.
    await h.host.send('Keep the docs current.', [], 'queue', undefined, true)
    expect(h.host.state.conversation?.sessionId).not.toBe(blank)
    expect(h.backend.created.map((made) => made.preset)).toEqual(['fieldbook', 'fieldbook-g'])
    await until(() => h.host.state.conversation?.goal !== undefined, 'the goal')
    // One with a conversation and no goal tools: the message goes as it is.
    await h.host.newSession()
    await h.host.send('Hello.', [])
    await until(() => h.host.state.conversation?.items.some((item) => item.kind === 'summary') === true, 'the turn')
    expect(h.host.state.composer.keepGoing).toBe(false)
    await h.host.send('Keep going on this.', [], 'queue', undefined, true)
    expect(h.backend.goalActions.filter((action) => action.action.kind === 'create')).toHaveLength(1)
    expect(h.host.state.notices.at(-1)?.text).toContain('cannot keep going by itself')
    // No words: no goal.
    await h.host.send('', [{ kind: 'file', path: 'src/a.ts' }], 'queue', undefined, true)
    await h.host.dispose()
  })

  it('sets the round limit back when the model raises it, never below the rounds begun, and says so', async () => {
    const h = await goalSession()
    h.backend.changeGoalElsewhere(h.sessionId, { maxGoalRounds: 200, operation: 'edit' })
    await until(() => h.backend.goalOf(h.sessionId)?.maxGoalRounds === 12, 'the limit set back')
    expect(h.backend.goalActions.at(-1)?.action).toMatchObject({ kind: 'cap', maxRounds: 12 })
    await until(() => h.host.state.notices.some((notice) => notice.id === 'goal-limit'), 'the notice')
    expect(h.host.state.notices.find((notice) => notice.id === 'goal-limit')?.text).toBe('The agent set its goal to run up to 200 rounds. Fieldbook set it back to 12.')
    // Past the limit already: kept where it is, so that the next round is refused.
    const goal = h.backend.goalOf(h.sessionId)
    if (goal !== undefined) goal.roundsStarted = 14
    h.backend.changeGoalElsewhere(h.sessionId, { maxGoalRounds: 300, operation: 'edit' })
    await until(() => h.backend.goalOf(h.sessionId)?.maxGoalRounds === 14, 'the limit at the rounds begun')
    await h.host.dispose()
  })

  it('pauses the goal when its limit cannot be set back', async () => {
    const h = await goalSession()
    const goal = h.backend.goalOf(h.sessionId)
    // dsh refuses the change (another client keeps changing it): the goal is paused.
    const original = h.host.session
    expect(original).toBeDefined()
    h.backend.changeGoalElsewhere(h.sessionId, { maxGoalRounds: 500, operation: 'edit' })
    if (goal !== undefined) goal.revision += 10
    await until(() => h.backend.goalOf(h.sessionId)?.phase === 'paused' || h.backend.goalOf(h.sessionId)?.maxGoalRounds === 12, 'the goal kept in check')
    await h.host.dispose()
  })

  it('pauses, resumes and clears with the revision dsh has now, whatever another client changed meanwhile', async () => {
    const h = await goalSession()
    // Another window changed it: the page's idea of the goal is old; the host reads dsh's.
    h.backend.changeGoalElsewhere(h.sessionId, { objective: 'Make every test pass, twice.', operation: 'edit' })
    await h.host.handle({ type: 'goal', action: 'pause' })
    expect(h.backend.goalOf(h.sessionId)?.phase).toBe('paused')
    await until(() => h.host.state.conversation?.goal?.phase === 'paused', 'paused')
    await h.host.handle({ type: 'goal', action: 'resume' })
    expect(h.backend.goalOf(h.sessionId)?.phase).toBe('active')
    await h.host.handle({ type: 'goal', action: 'clear' })
    expect(h.backend.goalOf(h.sessionId)).toBeUndefined()
    await until(() => h.host.state.conversation?.goal === undefined, 'cleared')
    expect(h.host.state.composer.keepGoing).toBe(true)
    // Nothing left to pause: nothing is asked of dsh.
    const asked = h.backend.goalActions.length
    await h.host.handle({ type: 'goal', action: 'pause' })
    expect(h.backend.goalActions).toHaveLength(asked)
    await h.host.dispose()
  })

  it('says a goal waits when dsh will not start its next round by itself (after the agent restarted)', async () => {
    const h = await goalSession()
    const goal = h.backend.goalOf(h.sessionId)
    if (goal !== undefined) goal.armed = false
    h.backend.changeGoalElsewhere(h.sessionId, { objective: 'Again.', operation: 'edit' })
    await until(() => h.host.state.conversation?.goal?.waiting === true, 'waiting')
    await h.host.handle({ type: 'goal', action: 'resume' })
    await until(() => h.host.state.conversation?.goal?.waiting === false, 'armed again')
    await h.host.dispose()
  })

  it('makes or resumes a goal in Full access only once VS Code\'s own dialog has said what that means', async () => {
    const h = harness({ settings: { allowFullAccess: true } })
    await h.host.start()
    h.answer = true
    await h.host.newSession('fullAccess', false)
    h.answer = false
    await h.host.send('Deploy it.', [], 'queue', undefined, true)
    // Refused: nothing was sent, and the words are back in the message box.
    expect(h.backend.prompts).toEqual([])
    expect(h.drafts).toEqual(['Deploy it.'])
    expect(h.dialogs.at(-1)).toEqual(fullAccessGoalDialog(12, false))
    h.answer = true
    await h.host.send('Deploy it.', [], 'queue', undefined, true)
    await until(() => h.host.state.conversation?.goal !== undefined, 'the goal')
    await h.host.handle({ type: 'goal', action: 'pause' })
    h.answer = false
    await h.host.handle({ type: 'goal', action: 'resume' })
    expect(h.dialogs.at(-1)).toEqual(fullAccessGoalDialog(12, true))
    expect(h.backend.goalOf(h.host.state.conversation?.sessionId ?? '')?.phase).toBe('paused')
    await h.host.dispose()
  })

  it('runs no goal round without the sandbox once Full access is no longer offered: the session goes back to "Edit this folder", or its goal is paused', async () => {
    const h = harness({ settings: { allowFullAccess: true } })
    await h.host.start()
    h.answer = true
    await h.host.newSession('fullAccess', false)
    await h.host.send('Deploy it.', [], 'queue', undefined, true)
    await until(() => h.host.state.conversation?.goal !== undefined, 'the goal')
    const sessionId = h.host.state.conversation?.sessionId ?? ''
    h.settings = { allowFullAccess: false }
    h.host.environmentChanged()
    h.backend.changeGoalElsewhere(sessionId, { round: true })
    await until(() => h.host.state.conversation?.mode === 'edit' || h.backend.goalOf(sessionId)?.phase === 'paused', 'the sandbox back, or the goal paused')
    // A round's message, or Resume, is refused while the session is in Full access: the guard every message goes through.
    expect(h.host.state.conversation?.mode === 'fullAccess' && h.backend.goalOf(sessionId)?.phase === 'active').toBe(false)
    await h.host.dispose()
  })

  it('sets back the limit of a session this window does not show, at its next turn end, though its list was read before the goal was made', async () => {
    const h = harness()
    await h.host.start()
    await h.host.send('Make every test pass.', [], 'queue', { mode: 'edit', thinking: false }, true)
    await until(() => h.host.state.conversation?.goal !== undefined, 'the goal')
    const first = h.host.state.conversation?.sessionId ?? ''
    // The person starts another session at once; the list is not read again.
    await h.host.handle({ type: 'newSession', mode: 'edit', thinking: false })
    await until(() => h.host.state.conversation?.sessionId !== first, 'left')
    // The model raises the limit within the first turn (the guard refuses that in dsh; this is the host's second line).
    h.backend.changeGoalElsewhere(first, { maxGoalRounds: 500 })
    h.backend.touch(first, { running: true })
    h.backend.touch(first, { running: false })
    await until(() => h.backend.goalOf(first)?.maxGoalRounds === 12, 'the limit set back')
    // A session that never had a goal: asked, and nothing changes.
    const other = h.backend.addSession({ cwd: '/home/you/elsewhere', title: 'Elsewhere', running: true, preset: 'fieldbook-g' })
    h.backend.touch(other, { running: false })
    await h.host.dispose()
  })

  it('pauses a goal the model made in Full access, and Resume asks in VS Code\'s own dialog first', async () => {
    const h = harness({ settings: { allowFullAccess: true, goals: true } })
    await h.host.start()
    h.answer = true
    await h.host.newSession('fullAccess', false)
    await h.host.send('Tidy the tests.', [], 'queue')
    await until(() => h.host.state.conversation?.items.some((item) => item.kind === 'summary') === true, 'the turn')
    const id = h.host.state.conversation?.sessionId ?? ''
    // The model's create_goal (the guard refuses it in dsh; this is the host's second line).
    h.backend.giveGoal(id, 12)
    await until(() => h.backend.goalOf(id)?.phase === 'paused', 'the goal paused')
    expect(h.host.state.notices.find((notice) => notice.id === 'goal-full-access')?.text).toBe(FULL_ACCESS_PAUSED)
    h.answer = false
    await h.host.handle({ type: 'goal', action: 'resume' })
    expect(h.dialogs.at(-1)).toEqual(fullAccessGoalDialog(12, true))
    expect(h.backend.goalOf(id)?.phase).toBe('paused')
    h.answer = true
    await h.host.handle({ type: 'goal', action: 'resume' })
    expect(h.backend.goalOf(id)?.phase).toBe('active')
    // Let run now: a round does not pause it again.
    h.backend.changeGoalElsewhere(id, { round: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.backend.goalOf(id)?.phase).toBe('active')
    await h.host.dispose()
  })

  it('keeps running a goal the person made in Full access after the dialog', async () => {
    const h = harness({ settings: { allowFullAccess: true } })
    await h.host.start()
    h.answer = true
    await h.host.newSession('fullAccess', false)
    await h.host.send('Deploy it.', [], 'queue', undefined, true)
    await until(() => h.host.state.conversation?.goal !== undefined, 'the goal')
    const id = h.host.state.conversation?.sessionId ?? ''
    h.backend.changeGoalElsewhere(id, { round: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.backend.goalOf(id)?.phase).toBe('active')
    await h.host.dispose()
  })

  it('takes the objective from the words, cut to a length dsh keeps', () => {
    expect(objectiveOf('  Fix it.  ')).toBe('Fix it.')
    expect(objectiveOf('x'.repeat(MAX_OBJECTIVE + 50))).toHaveLength(MAX_OBJECTIVE)
  })
})
