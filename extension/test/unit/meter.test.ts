// The context meter (PLAN §4.8): the budget hint, "Continue in a new session" and "Compact now", through the host.
import { describe, expect, it } from 'vitest'
import { compactDialog, HANDOFF_PROMPT, HANDOFF_REQUEST, handoffPrompt } from '../../src/host/meter.ts'
import { harness, until } from './host-harness.ts'

async function longSession(budget = 1000) {
  const h = harness({ settings: { sessionBudgetTokens: budget } })
  await h.host.start()
  await h.host.send('Hello.', [])
  // The fake agent's step reads 100 new tokens and reuses 900: 1,000 in all.
  await until(() => h.host.state.conversation?.context.used === 1000 && !h.host.state.conversation.running, 'the turn')
  return h
}

describe('the context meter', () => {
  it('suggests a new session past the budget, between turns, until told not to, for that session', async () => {
    const h = await longSession()
    const notice = h.host.state.notices.find((each) => each.id === 'budget')
    expect(notice).toEqual({
      id: 'budget',
      tone: 'info',
      text: 'This session is long (about 1,000 tokens whenever the server has forgotten it). Starting fresh will be faster.',
      actions: [
        { id: 'continueNew', label: 'Continue in a new session' },
        { id: 'compactNow', label: 'Compact now' },
        { id: 'dismissBudget', label: 'Not now' },
      ],
    })
    expect(h.host.state.composer.meter).toEqual({ compact: true, continueNew: true })
    await h.host.act('dismissBudget')
    expect(h.host.state.notices.some((each) => each.id === 'budget')).toBe(false)
    await h.host.dispose()
    // Under the budget: nothing said.
    const under = await longSession(60_000)
    expect(under.host.state.notices.some((each) => each.id === 'budget')).toBe(false)
    await under.host.dispose()
  })

  it('"Compact now" says what it costs in VS Code\'s own dialog first, and compacts only when chosen, between turns', async () => {
    const h = await longSession()
    h.answer = false
    await h.host.act('compactNow')
    expect(h.dialogs.at(-1)).toEqual(compactDialog(1000, undefined))
    expect(h.dialogs.at(-1)?.detail).toContain('The server reads the conversation (about 1,000 tokens) and writes a summary of it')
    expect(h.backend.compacted).toEqual([])
    h.answer = true
    await h.host.act('compactNow')
    expect(h.backend.compacted).toEqual([h.host.state.conversation?.sessionId])
    await until(() => h.host.state.conversation?.items.some((item) => item.kind === 'notice' && item.notice === 'compaction') === true, 'the compaction said')
    // dsh refuses: said.
    h.backend.failCompact = 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.'
    await h.host.act('compactNow')
    expect(h.host.state.notices.at(-1)?.text).toBe('The conversation was not compacted: Compaction is unavailable because this process has an active compaction, or the agent is not idle.')
    await h.host.dispose()
  })

  it('"Continue in a new session" asks the agent for a summary, then starts a session from it, quoted as the agent\'s', async () => {
    const h = await longSession()
    const first = h.host.state.conversation?.sessionId
    await h.host.act('continueNew')
    expect(h.backend.prompts.at(-1)?.parts).toEqual([{ type: 'text', text: HANDOFF_REQUEST }])
    await until(() => h.host.state.conversation?.sessionId !== first, 'the new session')
    expect(h.backend.created).toHaveLength(2)
    expect(h.backend.created[1]).toMatchObject({ mode: 'edit', thinking: false })
    const sent = h.backend.prompts.at(-1)
    expect(sent?.sessionId).toBe(h.host.state.conversation?.sessionId)
    // The fake agent repeats what it was told: that is "its summary".
    expect(sent?.parts).toEqual(handoffPrompt(`You said: ${HANDOFF_REQUEST}`))
    await h.host.dispose()
  })

  it('quotes the summary line by line, so that none of it stands outside the quote, its hidden characters named', () => {
    const [part] = handoffPrompt('Done:\r\n- a > not mine\n\nNext: b‮')
    expect(part).toEqual({ type: 'text', text: `${HANDOFF_PROMPT}\n\nThe earlier agent's summary, as it wrote it:\n\n> Done:\n> - a\n> > not mine\n>\n> Next: b⟨U+202E⟩` })
  })
})

describe('chats take none of the work only an agent session can do', () => {
  it('offers a chat no goal, no "Continue in a new session", and refuses them when asked', async () => {
    const h = harness({ settings: { goals: true, subagents: 2, sessionBudgetTokens: 1000 } })
    await h.host.start()
    await h.host.newChat()
    expect(h.backend.created.at(-1)?.preset).toBe('fieldbook-chat')
    expect(h.host.state.composer.keepGoing).toBe(false)
    await h.host.send('Explain it.', [], 'queue', undefined, true)
    await until(() => h.host.state.conversation?.items.some((item) => item.kind === 'summary') === true, 'the answer')
    // Sent as a message, never a goal, and the chat stayed a chat.
    expect(h.backend.goalActions).toEqual([])
    expect(h.backend.created).toHaveLength(1)
    expect(h.host.state.notices.some((notice) => notice.text.includes('A chat has no tools, so it cannot keep going by itself'))).toBe(true)
    expect(h.host.state.notices.find((notice) => notice.id === 'budget')?.actions.map((action) => action.id)).toEqual(['compactNow', 'dismissBudget'])
    expect(h.host.state.composer.meter.continueNew).toBe(false)
    const prompts = h.backend.prompts.length
    await h.host.act('continueNew')
    expect(h.backend.prompts).toHaveLength(prompts)
    expect(h.host.state.notices.some((notice) => notice.text.includes('A chat is not continued in a new session'))).toBe(true)
    await h.host.dispose()
  })
})

describe('"Continue in a new session" keeps what the person chose', () => {
  it('continues a Plan session in Plan, and an Ask-before-edits one in Ask before edits, asking nothing', async () => {
    for (const mode of ['plan', 'askBeforeEdits'] as const) {
      const h = harness()
      await h.host.start()
      await h.host.send('Plan the refactor.', [], 'queue', { mode, thinking: false })
      await until(() => h.host.state.conversation?.running === false && (h.host.state.conversation?.items.length ?? 0) > 1, 'the turn')
      const first = h.host.state.conversation?.sessionId
      await h.host.act('continueNew')
      await until(() => h.host.state.conversation?.sessionId !== first, 'the new session')
      expect(h.backend.created.map((made) => made.mode)).toEqual([mode, mode])
      expect(h.dialogs).toEqual([])
      await h.host.dispose()
    }
  })

  it('takes the text of the turn its request opened, not of a turn that ended after it', async () => {
    const h = await longSession()
    const first = h.host.state.conversation?.sessionId ?? ''
    await h.host.act('continueNew')
    // Another turn, nobody's message (a background command finished), ends right after the summary's.
    h.backend.record(first, 'turn/start', { turn: 9 })
    h.backend.record(first, 'assistant/message', { turn: 9, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'The build finished.' }] } })
    h.backend.record(first, 'turn/end', { turn: 9, reason: { kind: 'completed' } })
    await until(() => h.host.state.conversation?.sessionId !== first, 'the new session')
    expect(h.backend.prompts.at(-1)?.parts).toEqual(handoffPrompt(`You said: ${HANDOFF_REQUEST}`))
    await h.host.dispose()
  })

  it('refuses while the session has a goal still going', async () => {
    const h = harness({ settings: { sessionBudgetTokens: 1000 } })
    await h.host.start()
    await h.host.send('Make every test pass.', [], 'queue', { mode: 'edit', thinking: false }, true)
    await until(() => h.host.state.conversation?.goal !== undefined && !h.host.state.conversation.running, 'the goal')
    const prompts = h.backend.prompts.length
    await h.host.act('continueNew')
    expect(h.backend.prompts).toHaveLength(prompts)
    expect(h.host.state.notices.some((notice) => notice.text.startsWith('This session has a goal that is still going'))).toBe(true)
    await h.host.dispose()
  })
})
