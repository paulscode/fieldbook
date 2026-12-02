import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  assistantTextOf,
  expandCompactStream,
  interactionOf,
  parseEventsItem,
  parseFollowFrame,
  parseMuxFrame,
  parseSessionSummary,
  parseStreamChunk,
  sessionNotice,
  toolCallOf,
  turnEndOf,
} from '../../src/gateway/wire.ts'
import type { EventsEmit, EventsWaterfall, FollowFrame, SessionEvent, StreamChunk } from '../../src/gateway/wire.ts'

/**
 * A real session, recorded from the pinned dsh on Outcrop's dev stack (fake engine) and stripped of timings and of
 * this computer's paths: four turns with a bash call, a read, an edit, two approvals asked and answered, thinking
 * on, and every kind of stream chunk.
 */
const RECORDED = readFileSync(new URL('../fixtures/follow-tools-approval.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as { type: string; streamId: string; value: unknown })

const frames: FollowFrame[] = RECORDED.map((line) => parseFollowFrame(line.value))
const events: SessionEvent[] = frames.flatMap((frame) => (frame.type === 'event' ? [frame.event] : []))

describe('a recorded session, replayed', () => {
  it('reads every frame, with nothing left unknown', () => {
    expect(RECORDED.every((line) => line.type === 'item')).toBe(true)
    expect(frames.filter((frame) => frame.type === 'unknown')).toEqual([])
    const chunks = frames.flatMap((frame) => (frame.type === 'assistant-stream' && frame.frame.type === 'chunk' ? [frame.frame.chunk] : []))
    expect(chunks.filter((chunk) => chunk.type === 'unknown')).toEqual([])
    expect(new Set(chunks.map((chunk) => chunk.type))).toEqual(
      new Set(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end', 'usage', 'finish']),
    )
  })

  it('opens with a snapshot of the session', () => {
    const [first] = frames
    expect(first?.type).toBe('snapshot')
    if (first?.type !== 'snapshot') return
    expect(first.header).toMatchObject({ id: 'session-a89bee68-5869-4106-9f45-146fd50c3c56', cwd: '/home/you/project', agentPreset: 'fieldbook' })
    expect(first.events.map((event) => event.type)).toEqual(['permission/preset', 'sandbox/mode', 'approval/policy'])
    expect(first.cursor).toBe(2)
    expect(first.activeAttempt).toBeUndefined()
    expect(first.projections['agentPreset']).toBe('fieldbook')
  })

  it('has events in order, each turn closed', () => {
    const seqs = events.map((event) => event.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)
    expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(4)
    expect(events.flatMap((event) => turnEndOf(event)?.kind ?? [])).toEqual(['completed', 'completed', 'completed', 'completed'])
  })

  it("rebuilds each committed reply's text and tool calls from its chunks", () => {
    const attempts = new Map<string, { text: string; reasoning: string; calls: Map<string, { name?: string; args: string }> }>()
    let compared = 0
    for (const frame of frames) {
      if (frame.type !== 'assistant-stream') continue
      const stream = frame.frame
      if (stream.type === 'start') attempts.set(stream.attemptId, { text: '', reasoning: '', calls: new Map() })
      if (stream.type === 'chunk') {
        const attempt = attempts.get(stream.attemptId)
        const chunk = stream.chunk
        if (attempt === undefined) throw new Error('a chunk before its start')
        if (chunk.type === 'text-delta') attempt.text += chunk.text
        if (chunk.type === 'reasoning-delta') attempt.reasoning += chunk.text
        if (chunk.type === 'tool-call-delta') {
          const call = attempt.calls.get(chunk.id) ?? { args: '' }
          if (chunk.name !== undefined) call.name = chunk.name
          call.args += chunk.argumentsDelta
          attempt.calls.set(chunk.id, call)
        }
      }
      if (stream.type === 'end' && stream.outcome === 'committed') {
        const committed = events.find((event) => event.seq === stream.seq)
        const attempt = attempts.get(stream.attemptId)
        expect(committed?.type).toBe('assistant/message')
        if (committed === undefined || attempt === undefined) continue
        expect(attempt.text).toBe(assistantTextOf(committed))
        const calls = blocksOf(committed).filter((block) => block['type'] === 'tool-call')
        expect([...attempt.calls.entries()].map(([id, call]) => ({ id, name: call.name, arguments: call.args }))).toEqual(
          calls.map((block) => ({ id: block['id'], name: block['name'], arguments: block['arguments'] })),
        )
        compared += 1
      }
    }
    expect(compared).toBe(10)
  })

  it('reads the tool calls and their order', () => {
    expect(events.flatMap((event) => toolCallOf(event)?.name ?? [])).toEqual(['bash', 'read', 'edit', 'write', 'write', 'bash'])
    const first = events.map(toolCallOf).find((call) => call !== undefined)
    expect(JSON.parse(first?.arguments ?? 'null')).toEqual({ description: 'List files', command: 'ls -la' })
    expect(first?.callId).toMatch(/^call_/)
  })
})

function blocksOf(event: SessionEvent): Record<string, unknown>[] {
  const data = event.data as { message?: { content?: Record<string, unknown>[] } }
  return data.message?.content ?? []
}

describe('things this client does not know', () => {
  it('come through as unknown, and never throw', () => {
    const odd: unknown[] = [null, 7, 'text', [], { type: 'snapshot' }, { type: 'event', event: { type: 'x' } }, { type: 'from-the-future', x: 1 }]
    for (const value of odd) expect(parseFollowFrame(value).type).toBe('unknown')
    expect(parseFollowFrame({ type: 'assistant-stream', frame: { type: 'sparkle', attemptId: 'a' } })).toEqual({
      type: 'assistant-stream',
      frame: { type: 'unknown', value: { type: 'sparkle', attemptId: 'a' } },
    })
    expect(parseStreamChunk({ type: 'image-delta', index: 0, bytes: 'x' })).toEqual({ type: 'unknown', value: { type: 'image-delta', index: 0, bytes: 'x' } })
    expect(parseStreamChunk({ type: 'text-delta', index: 'zero', text: 'x' }).type).toBe('unknown')
  })

  it('keep an event of a type nobody here reads, with its data', () => {
    const frame = parseFollowFrame({ type: 'event', event: { type: 'goal/change', seq: 9, time: 1, data: { goal: 'x' } } })
    expect(frame).toEqual({ type: 'event', event: { type: 'goal/change', seq: 9, time: 1, data: { goal: 'x' } } })
  })

  it('read a turn that ended for a reason added later by its name', () => {
    const event = { type: 'turn/end', seq: 1, time: 1, data: { turn: 3, reason: { kind: 'paused-for-tea' } } }
    expect(turnEndOf(event)).toEqual({ turn: 3, kind: 'paused-for-tea', message: undefined, code: undefined })
    expect(turnEndOf({ ...event, data: { turn: 3, reason: { kind: 'error', error: { message: 'connection refused', code: 'TRANSPORT' } } } })).toEqual({
      turn: 3,
      kind: 'error',
      message: 'connection refused',
      code: 'TRANSPORT',
    })
    expect(turnEndOf({ ...event, type: 'turn/start' })).toBeUndefined()
  })
})

describe('joining a reply that is being written', () => {
  // The compact form a follow's snapshot carries, as dsh's AssistantStreamAccumulator writes it.
  const compact = [
    { type: 'chunk', time: 100, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
    { type: 'reasoning-chunks', time0: 101, index: 0, dt: [1], texts: ['Let me ', 'think.'] },
    { type: 'chunk', time: 103, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Let me think.' } } },
    { type: 'chunk', time: 104, chunk: { type: 'block-start', index: 1, blockType: 'text' } },
    { type: 'text-chunks', time0: 105, index: 1, dt: [2, 2], texts: ['tok0 ', 'tok1 ', 'tok2 '] },
    { type: 'tool-call-chunks', time0: 110, index: 2, dt: [1], id: 'call_1', name: 'bash', args: ['{"command":', '"ls"}'] },
  ]

  it('expands the compact form chunk by chunk, as dsh does', () => {
    const chunks: StreamChunk[] = expandCompactStream(compact)
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'Let me ' },
      { type: 'reasoning-delta', index: 0, text: 'think.' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Let me think.' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'tok0 ' },
      { type: 'text-delta', index: 1, text: 'tok1 ' },
      { type: 'text-delta', index: 1, text: 'tok2 ' },
      { type: 'tool-call-delta', index: 2, id: 'call_1', name: 'bash', argumentsDelta: '{"command":' },
      { type: 'tool-call-delta', index: 2, id: 'call_1', name: 'bash', argumentsDelta: '"ls"}' },
    ])
  })

  it("puts the chunks so far in the snapshot, so that live chunks continue at nextIndex", () => {
    const frame = parseFollowFrame({
      type: 'snapshot',
      header: { version: 4, id: 'session-1', createdAt: 1, cwd: '/home/you/project', isSeeded: false },
      cursor: 12,
      records: [],
      hasMore: true,
      projections: { asOfSeq: 12, values: {} },
      assistantStream: { revision: 40, activeAttempt: { attemptId: 'session-1:3', startedAfterSeq: 12, turn: 2, step: 1, nextIndex: 10, stream: compact } },
    })
    expect(frame.type).toBe('snapshot')
    if (frame.type !== 'snapshot') return
    expect(frame.activeAttempt?.attemptId).toBe('session-1:3')
    expect(frame.activeAttempt?.nextIndex).toBe(10)
    expect(frame.activeAttempt?.chunks).toHaveLength(10)
  })

  it('keeps the count right past a record it does not know', () => {
    expect(expandCompactStream([{ type: 'image-chunks', index: 0, parts: [1, 2] }, 'garbage']).map((chunk) => chunk.type)).toEqual(['unknown', 'unknown'])
  })
})

describe('the mux socket frames', () => {
  it('reads item, end and error, and ignores anything else', () => {
    expect(parseMuxFrame('{"type":"item","streamId":"s","value":{"a":1}}')).toEqual({ type: 'item', streamId: 's', value: { a: 1 } })
    expect(parseMuxFrame('{"type":"item","streamId":"s"}')).toEqual({ type: 'item', streamId: 's', value: undefined })
    expect(parseMuxFrame('{"type":"end","streamId":"s"}')).toEqual({ type: 'end', streamId: 's' })
    expect(parseMuxFrame('{"type":"error","streamId":"s","error":{"code":"gateway/cancelled","message":"m","details":{}}}')).toEqual({
      type: 'error',
      streamId: 's',
      error: { code: 'gateway/cancelled', message: 'm', details: {} },
    })
    for (const raw of ['not json', '[]', '{"type":"item"}', '{"type":"error","streamId":"s","error":{}}', '{"type":"ping","streamId":"s"}']) {
      expect(parseMuxFrame(raw)).toBeUndefined()
    }
  })
})

describe('the $events items', () => {
  it('reads ready, emit, waterfall and cancel', () => {
    expect(parseEventsItem({ type: 'ready', clientId: 'c', host: { home: '/home/you' } })).toEqual({ type: 'ready', clientId: 'c', home: '/home/you' })
    expect(parseEventsItem({ type: 'emit', event: 'e', args: [1] })).toEqual({ type: 'emit', event: 'e', args: [1] })
    expect(parseEventsItem({ type: 'cancel', eventId: 'x' })).toEqual({ type: 'cancel', eventId: 'x' })
    expect(parseEventsItem({ type: 'ready' }).type).toBe('unknown')
    expect(parseEventsItem({ type: 'waterfall', event: 'approval/request', eventId: 'x' }).type).toBe('unknown')
  })

  it('reads the session-list notices, and nothing malformed', () => {
    const emit = (event: string, args: unknown[]): EventsEmit => ({ type: 'emit', event, args })
    expect(sessionNotice(emit('api-session/status', ['s', false]))).toEqual({ kind: 'status', sessionId: 's', running: false })
    expect(sessionNotice(emit('api-session/removed', ['s']))).toEqual({ kind: 'removed', sessionId: 's' })
    expect(sessionNotice(emit('api-session/activity', ['s', 5]))).toEqual({ kind: 'activity', sessionId: 's', updatedAt: 5 })
    expect(sessionNotice(emit('api-session/error', ['s', 'it broke']))).toEqual({ kind: 'error', sessionId: 's', message: 'it broke' })
    const added = sessionNotice(emit('api-session/added', [{ sessionId: 's', running: true, cwd: '/p', projections: { values: { title: 'T' } } }]))
    expect(added?.kind === 'added' && added.session).toMatchObject({ sessionId: 's', running: true, cwd: '/p', title: 'T' })
    expect(sessionNotice(emit('api-session/status', ['s', 'yes']))).toBeUndefined()
    expect(sessionNotice(emit('api-session/added', [{}]))).toBeUndefined()
    expect(sessionNotice(emit('commands/change', []))).toBeUndefined()
  })

  const waterfall = (event: string, request: Record<string, unknown>): EventsWaterfall => ({ type: 'waterfall', event, eventId: 'e', agentId: 'session-1', request })

  it('reads questions, and a plan to review among them', () => {
    const interaction = interactionOf(
      waterfall('user-questions/request', {
        questions: [
          { id: 'plan', question: 'Approve this plan?', detail: '# Plan', options: [{ label: 'Approve' }, { label: 'Revise', description: 'Say what to change' }], intent: { kind: 'plan-review', approve: 'Approve' } },
          { id: 'q2', question: 'Which file?', multiSelect: true },
        ],
        wait: { callId: 'call_9', timed: true },
      }),
    )
    expect(interaction).toMatchObject({
      kind: 'questions',
      sessionId: 'session-1',
      callId: 'call_9',
      questions: [
        { id: 'plan', detail: '# Plan', planReview: { approve: 'Approve' }, options: [{ label: 'Approve', description: undefined }, { label: 'Revise', description: 'Say what to change' }] },
        { id: 'q2', multiSelect: true, planReview: undefined, options: [] },
      ],
    })
  })

  it('passes a request it cannot read on as "other", so that it can still be declined', () => {
    expect(interactionOf(waterfall('approval/request', { reason: 'no tool name' })).kind).toBe('other')
    expect(interactionOf(waterfall('user-questions/request', { questions: [{ question: 'no id' }] })).kind).toBe('other')
    expect(interactionOf(waterfall('pairing/request', { code: '1234' }))).toEqual({
      kind: 'other',
      event: 'pairing/request',
      eventId: 'e',
      sessionId: 'session-1',
      request: { code: '1234' },
    })
  })
})

describe('a session-list row', () => {
  it('reads what the list says, and nothing without a session ID', () => {
    expect(
      parseSessionSummary({
        sessionId: 'session-2',
        cwd: '/home/you/project',
        updatedAt: 10,
        running: false,
        blank: false,
        agentAvailable: true,
        parentSessionId: 'session-1',
        origin: 'subagent',
        projections: { kind: 'sequenced', asOfSeq: 4, values: { title: 'Child', tokenUsage: { outputTokens: 3 } } },
      }),
    ).toEqual({
      sessionId: 'session-2',
      cwd: '/home/you/project',
      updatedAt: 10,
      running: false,
      blank: false,
      agentAvailable: true,
      parentSessionId: 'session-1',
      origin: 'subagent',
      title: 'Child',
      projections: { title: 'Child', tokenUsage: { outputTokens: 3 } },
    })
    expect(parseSessionSummary({ running: true })).toBeUndefined()
  })
})
