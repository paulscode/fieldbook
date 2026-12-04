// History paged at turn starts, and a turn that ran while no window watched, against the pinned dsh and Outcrop's dev
// stack, read through the projector as the extension reads them. Skipped without the integration variables
// (test/README.md).
import { describe, expect, it, vi } from 'vitest'
import { sessionState } from '@fieldbook/shared'
import type { SessionEvent } from '@fieldbook/shared'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import { of, useAgent } from './agent-suite.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('history, against the pinned dsh and the dev stack', () => {
  const agent = useAgent(settings)
  it('pages history at turn starts: the snapshot and each older page begin where a turn does', async () => {
    // Longer than a page's 30 messages: 25 turns of a message and an answer each.
    const session = await agent.newSession()
    for (let turn = 1; turn <= 25; turn += 1) {
      await session.handle.prompt([{ type: 'text', text: `Message number ${turn}.` }])
      await agent.turnEnds(session, turn)
    }
    session.handle.close()
    const again = await agent.open(session.handle.sessionId)
    const snapshot = again.inputs.find((input) => input.kind === 'snapshot')
    if (snapshot?.kind !== 'snapshot') throw new Error('no snapshot')
    expect(snapshot.snapshot.hasMore).toBe(true)
    const begins = (events: readonly SessionEvent[]): string | undefined => events.find((event) => event.type.startsWith('turn/') || event.type === 'user/message' || event.type === 'assistant/message')?.type
    expect(begins(snapshot.snapshot.events)).toBe('turn/start')
    const users = (events: readonly SessionEvent[]): number => events.filter((event) => event.type === 'user/message' && (event.data as { source?: { kind?: string } }).source?.kind === 'user').length
    expect(users(snapshot.snapshot.events)).toBeLessThan(25)
    // The page before it: whole turns too, and none of what the snapshot holds.
    const page = await again.handle.history(snapshot.snapshot.events[0]?.seq)
    expect(page.events.length).toBeGreaterThan(0)
    expect(page.events.every((event) => event.seq < (snapshot.snapshot.events[0]?.seq ?? 0))).toBe(true)
    expect(begins(page.events)).toBe('turn/start')
    // Paged in, the conversation is the whole of it.
    again.inputs.push({ kind: 'older', events: page.events, hasMore: page.more })
    let more = page.more
    while (more) {
      const first = again.projection().activity.firstSeq
      const older = await again.handle.history(first)
      again.inputs.push({ kind: 'older', events: older.events, hasMore: older.more })
      more = older.more
    }
    expect(of(again.projection().conversation, 'user').map((user) => user.text)).toEqual(Array.from({ length: 25 }, (_, index) => `Message number ${index + 1}.`))
    again.handle.close()
  })

  it('draws a turn that ran while no window followed the session whole, when it is opened again', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: `Count. ${scripted('bash', { description: 'Count', command: 'for i in 1 2 3; do echo counted-$i; sleep 1; done' })}` }])
    await eventually(() => session.projection().activity.runningTool !== undefined, 60_000, 'the command to run')
    // The window closes: nothing follows the session while the turn goes on.
    session.handle.close()
    const id = session.handle.sessionId
    await eventually(async () => !(await sessionState(agent.raw, id)).running, 120_000, 'the turn to end with no window')
    const again = await agent.open(id)
    const conversation = again.projection().conversation
    expect(conversation.running).toBe(false)
    expect(of(conversation, 'tool')).toEqual([expect.objectContaining({ state: 'done', output: expect.stringContaining('counted-3') })])
    expect(of(conversation, 'summary')).toEqual([expect.objectContaining({ outcome: 'completed' })])
    expect(of(conversation, 'user')[0]?.text).toContain('Count.')
    again.handle.close()
  })

})
