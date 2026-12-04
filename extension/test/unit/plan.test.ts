// What the projector adds for plans: on dsh's own plan-review sessions (its snapshots at the pin), and on input made
// up the way the pinned dsh sends it (checked against it by the contract tests).
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Interaction, QuestionsInteraction } from '@fieldbook/shared'
import { planDocument } from '../../src/host/sessions/export.ts'
import { emptyProjection, interactionFor, planTitle, projectAll } from '../../src/host/sessions/projector.ts'
import type { Projection, ProjectorInput } from '../../src/host/sessions/projector.ts'
import type { Conversation, Item } from '../../src/shared/model.ts'
import { readText, sessionLogInputs } from '../recordings.ts'

const FIXTURES = fileURLToPath(new URL('../fixtures/', import.meta.url))

const of = <K extends Item['kind']>(conversation: Conversation, kind: K): Extract<Item, { kind: K }>[] =>
  conversation.items.filter((item): item is Extract<Item, { kind: K }> => item.kind === kind)

function replay(name: string): Projection {
  const log = sessionLogInputs(readText(`${FIXTURES}${name}`))
  return projectAll(emptyProjection({ sessionId: log.sessionId, cwd: log.cwd }), log.inputs)
}

let seq = 0
const event = (type: string, data: unknown): ProjectorInput => ({ kind: 'event', event: { type, seq: seq++, time: 1_000_000 + seq * 1000, data } })
const fresh = (): Projection => emptyProjection({ sessionId: 'session-1', cwd: '/home/you/project' })

/** dsh-plan-mode's review at the pin: one question, `plan-review`, whose intent names the call (the wait does not). */
function review(callId: string | undefined, plan: string, eventId = 'ev-plan'): QuestionsInteraction {
  return {
    kind: 'questions',
    eventId,
    sessionId: 'session-1',
    callId: undefined,
    questions: [
      {
        id: 'plan-review',
        question: 'Approve this plan and leave plan mode?',
        detail: plan,
        header: 'Plan review',
        options: [
          { label: 'Approve', description: 'Leave plan mode; the plan is carried out from the next step.' },
          { label: 'Keep planning', description: 'Stay in plan mode; feedback goes back to the model.' },
        ],
        multiSelect: false,
        planReview: { approve: 'Approve' },
        intent: { kind: 'plan-review', approve: 'Approve', ...(callId === undefined ? {} : { callId }) },
      },
    ],
  }
}

function planTurn(callId: string, plan: string): ProjectorInput[] {
  return [
    event('plan/mode', { active: true }),
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    event('user/message', { content: [{ type: 'text', text: 'Plan it.' }], source: { kind: 'user' }, role: 'user', id: 'm1' }),
    event('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'exit_plan_mode', arguments: JSON.stringify({ plan }) }] } }),
    event('tool/call', { turn: 1, step: 1, callId, name: 'exit_plan_mode', arguments: JSON.stringify({ plan }) }),
  ]
}

const result = (callId: string, text: string, isError = false): ProjectorInput =>
  event('tool/result', { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text }], isError } })

describe("a plan to review, as dsh's plan mode presents it", () => {
  const PLAN = '# Swap the arguments\n\n1. Swap them in `add`.'

  it("draws dsh's own approved plan (its web snapshot), and the session out of plan mode after it", () => {
    const final = replay('dsh/plan-review-approved.session.v4.jsonl')
    const [plan] = of(final.conversation, 'plan')
    expect(plan).toMatchObject({ state: 'approved', answerable: false, title: 'Add `--greeting` flag to CLI' })
    expect(plan?.markdown).toMatch(/^# Add `--greeting` flag to CLI/)
    expect(final.conversation.mode).toBe('edit')
  })

  it("draws dsh's own revised, approved and set-aside plans (its SDK snapshot), each once, in order", () => {
    const final = replay('dsh/plan-review-revised.session.v4.jsonl')
    expect(of(final.conversation, 'plan').map((plan) => [plan.title, plan.state])).toEqual([
      ['Implement the change', 'rejected'],
      ['Revised plan', 'approved'],
      ['Implement the change', 'set-aside'],
    ])
    expect(of(final.conversation, 'question')).toEqual([])
  })

  it('joins the review to its plan by the call its intent names, and the card can be answered here', () => {
    let state = projectAll(fresh(), planTurn('call_p1', PLAN))
    state = projectAll(state, [{ kind: 'interaction', interaction: review('call_p1', PLAN) }])
    const [plan] = of(state.conversation, 'plan')
    expect(plan).toMatchObject({ id: 'p:1:1:call_p1', state: 'proposed', answerable: true, title: 'Swap the arguments', markdown: PLAN })
    expect(of(state.conversation, 'question')).toEqual([])
    expect(interactionFor(state, 'p:1:1:call_p1')?.eventId).toBe('ev-plan')
    // The turn waits for the person.
    expect(state.activity.waitingQuestion).toBe(true)
    expect(state.conversation.mode).toBe('plan')
  })

  it('takes the request first too, drawing its own copy of the plan until the call comes, then one card', () => {
    let state = projectAll(fresh(), [event('plan/mode', { active: true }), event('turn/start', { turn: 1 })])
    state = projectAll(state, [{ kind: 'interaction', interaction: review('call_p2', PLAN) }])
    expect(of(state.conversation, 'plan')).toEqual([expect.objectContaining({ id: 'p:x:ev-plan', markdown: PLAN, answerable: true })])
    state = projectAll(state, planTurn('call_p2', PLAN).slice(2))
    expect(of(state.conversation, 'plan').map((plan) => [plan.id, plan.answerable])).toEqual([['p:1:1:call_p2', true]])
    expect(interactionFor(state, 'p:1:1:call_p2')?.eventId).toBe('ev-plan')
  })

  it('reads how it ended from the result dsh records: approved, sent back, or set aside', () => {
    const cases: [string, boolean, string][] = [
      ['Plan approved — plan mode exited; carry out the plan starting with your next step.', false, 'approved'],
      ['Error: The user chose to keep planning; their feedback: Add rollback.', true, 'rejected'],
      ['The user dismissed the plan review to reply in their own words; plan mode remains active.', false, 'set-aside'],
    ]
    for (const [text, isError, state] of cases) {
      const final = projectAll(fresh(), [...planTurn('call_p3', PLAN), { kind: 'interaction', interaction: review('call_p3', PLAN) }, { kind: 'interaction-gone', eventId: 'ev-plan' }, result('call_p3', text, isError)])
      expect(of(final.conversation, 'plan')[0]).toMatchObject({ state, answerable: false })
    }
  })

  it('is set aside when its turn ends without an answer, and no longer answerable once another window answered', () => {
    let state = projectAll(fresh(), [...planTurn('call_p4', PLAN), { kind: 'interaction', interaction: review('call_p4', PLAN) }])
    state = projectAll(state, [{ kind: 'interaction-gone', eventId: 'ev-plan' }])
    expect(of(state.conversation, 'plan')[0]).toMatchObject({ state: 'proposed', answerable: false })
    expect(state.activity.waitingQuestion).toBe(false)
    state = projectAll(state, [event('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })])
    expect(of(state.conversation, 'plan')[0]).toMatchObject({ state: 'set-aside', answerable: false })
  })

  it("names a plan by its first heading, with what is hidden in it named, and none when it has no heading", () => {
    expect(planTitle('# Add a flag\n\nText')).toBe('Add a flag')
    expect(planTitle('Intro\n## Second level ##\n# Later')).toBe('Second level')
    expect(planTitle('# Look‮away')).toBe('Look⟨U+202E⟩away')
    expect(planTitle('No heading at all')).toBeUndefined()
  })

  it('does not take an answer for an ordinary question as one for the plan, nor the other way round', () => {
    const ask: Interaction = { kind: 'questions', eventId: 'ev-q', sessionId: 'session-1', callId: undefined, questions: [{ id: 'q1', question: 'Which?', detail: undefined, header: undefined, options: [{ label: 'A', description: undefined }], multiSelect: false, planReview: undefined, intent: undefined }] }
    const args = JSON.stringify({ questions: [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }] }] })
    const state = projectAll(fresh(), [
      ...planTurn('call_p5', PLAN),
      event('tool/call', { turn: 1, step: 1, callId: 'call_q', name: 'ask_user_question', arguments: args }),
      { kind: 'interaction', interaction: ask },
      { kind: 'interaction', interaction: review('call_p5', PLAN) },
    ])
    expect(interactionFor(state, 'q:1:1:call_q')?.eventId).toBe('ev-q')
    expect(interactionFor(state, 'p:1:1:call_p5')?.eventId).toBe('ev-plan')
  })
})

describe('a plan opened as a document', () => {
  it('is one in which no picture or HTML works and nothing is hidden', () => {
    expect(planDocument('# Plan\n\n![x](https://leak.invalid/x)\n<img src=x>\n\u202e\n')).toBe('# Plan\n\n!\\[x](https://leak.invalid/x)\n&lt;img src=x>\n⟨U+202E⟩\n')
  })
})

describe('a plan opened as a document, and code', () => {
  it('escapes every picture mark and `<`, inside code too: no way for HTML or a picture to come through', () => {
    const plan = '# Plan\n\nRun `a < b`.\n\n```ts\nif (a < b) show(![1])\n```\n\n<img src=x> ![p](https://leak.invalid/p)'
    expect(planDocument(plan)).toBe('# Plan\n\nRun `a &lt; b`.\n\n```ts\nif (a &lt; b) show(!\\[1])\n```\n\n&lt;img src=x> !\\[p](https://leak.invalid/p)\n')
  })

  it("holds against what made a code-finder of Fieldbook's own fail: an escaped backtick, a backtick in a fence's info", () => {
    const cases = [
      '# P\n\nSee \\`<img src="https://example.invalid/a.png">` here\n',
      '# P\n\n```a`b\n<img src="https://example.invalid/b.png">\n![x](https://example.invalid/c.png)\n',
    ]
    for (const plan of cases) {
      const document = planDocument(plan)
      expect(document).not.toMatch(/<[a-z]/i)
      expect(document).not.toMatch(/(?<!\\)!\[/)
    }
  })
})
