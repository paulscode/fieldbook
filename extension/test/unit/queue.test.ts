// What the projector adds for messages that wait and steering, on input made up the way the pinned dsh sends it
// (checked against it by the contract tests).
import { describe, expect, it } from 'vitest'
import { editedQueued, emptyProjection, projectAll } from '../../src/host/sessions/projector.ts'
import type { Projection, ProjectorInput } from '../../src/host/sessions/projector.ts'
import type { Conversation, Item } from '../../src/shared/model.ts'

const of = <K extends Item['kind']>(conversation: Conversation, kind: K): Extract<Item, { kind: K }>[] =>
  conversation.items.filter((item): item is Extract<Item, { kind: K }> => item.kind === kind)

let seq = 0
const event = (type: string, data: unknown): ProjectorInput => ({ kind: 'event', event: { type, seq: seq++, time: 1_000_000 + seq * 1000, data } })
const fresh = (): Projection => emptyProjection({ sessionId: 'session-1', cwd: '/home/you/project' })

describe('messages that wait, and steering', () => {
  const inbox = (target: 'next-turn' | 'next-step', start: number, inserted: unknown[], removedCount = 0): ProjectorInput => event('agent/inbox/spliced', { target, start, removedCount, inserted })
  const message = (id: string, content: unknown[]) => ({ content, source: { kind: 'user' }, role: 'user', id })

  it("follows dsh's edits and removals of a waiting message (an edit is a splice in place)", () => {
    let state = projectAll(fresh(), [
      event('turn/start', { turn: 1 }),
      inbox('next-turn', 0, [message('m1', [{ type: 'text', text: 'queued one' }])]),
      inbox('next-turn', 1, [message('m2', [{ type: 'text', text: 'queued two' }])]),
    ])
    expect(state.conversation.queued.map((queued) => [queued.id, queued.text, queued.editable])).toEqual([
      ['m1', 'queued one', true],
      ['m2', 'queued two', true],
    ])
    state = projectAll(state, [inbox('next-turn', 0, [message('m1', [{ type: 'text', text: 'queued one, edited' }, { type: 'text', text: '@math.js' }])], 1), inbox('next-turn', 1, [], 1)])
    expect(state.conversation.queued).toEqual([{ id: 'm1', text: 'queued one, edited', chips: [{ kind: 'file', path: 'math.js' }], steering: false, editable: true }])
  })

  it('makes an edit that keeps the chips and replaces every part of the words, and none for a message with a picture', () => {
    const state = projectAll(fresh(), [
      event('turn/start', { turn: 1 }),
      inbox('next-turn', 0, [
        message('m1', [{ type: 'text', text: 'Fix it.' }, { type: 'text', text: 'And quickly.' }, { type: 'text', text: '@src/a.ts' }, { type: 'text', text: '@src/b.ts#L1-L2\n```\nx\n```' }]),
        message('m2', [{ type: 'text', text: 'Look.' }, { type: 'image', attachment: { name: 'shot.png' } }]),
      ]),
    ])
    expect(editedQueued(state, 'm1', 'Fix it properly.')).toEqual([
      { type: 'text', text: 'Fix it properly.' },
      { type: 'text', text: '@src/a.ts' },
      { type: 'text', text: '@src/b.ts#L1-L2\n```\nx\n```' },
    ])
    expect(state.conversation.queued.find((queued) => queued.id === 'm2')?.editable).toBe(false)
    expect(editedQueued(state, 'm2', 'Look again.')).toBeUndefined()
    expect(editedQueued(state, 'gone', 'x')).toBeUndefined()
  })

  it('does not call a message steered when it opened a turn of its own (steered while nothing ran)', () => {
    const state = projectAll(fresh(), [
      inbox('next-step', 0, [message('m9', [{ type: 'text', text: 'steered while idle' }])]),
      event('turn/start', { turn: 4 }),
      inbox('next-step', 0, [], 1),
      event('step/start', { turn: 4, step: 1 }),
      event('user/message', { content: [{ type: 'text', text: 'steered while idle' }], source: { kind: 'user' }, role: 'user', id: 'm9' }),
    ])
    expect(of(state.conversation, 'user').map((user) => [user.text, user.steered])).toEqual([['steered while idle', false]])
  })
})
