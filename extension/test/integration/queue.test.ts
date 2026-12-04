// Messages that wait for the turn to end, changed, taken back and steered, against the pinned dsh and Outcrop's dev
// stack, read through the projector as the extension reads them. Skipped without the integration variables
// (test/README.md).
import { describe, expect, it, vi } from 'vitest'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import { editedQueued } from '../../src/host/sessions/projector.ts'
import { of, useAgent } from './agent-suite.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('waiting messages and steering, against the pinned dsh and the dev stack', () => {
  const agent = useAgent(settings)
  it('changes and takes back waiting messages, keeping their chips, and the changed one becomes the next turn', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 6' })}` }])
    await eventually(() => session.projection().activity.runningTool !== undefined, 60_000, 'the command to run')
    await session.handle.prompt([{ type: 'text', text: 'Then explain it.' }, { type: 'text', text: '@math.js' }])
    await session.handle.prompt([{ type: 'text', text: 'Never mind this one.' }])
    await eventually(() => session.projection().conversation.queued.length === 2, 30_000, 'both to wait')
    const [first, second] = session.projection().conversation.queued
    expect(first).toMatchObject({ text: 'Then explain it.', chips: [{ kind: 'file', path: 'math.js' }], steering: false, editable: true })
    const content = editedQueued(session.projection(), first?.id ?? '', 'Then explain it twice.')
    expect(content).toEqual([{ type: 'text', text: 'Then explain it twice.' }, { type: 'text', text: '@math.js' }])
    await session.handle.updateQueue(first?.id ?? '', { kind: 'edit', content: content ?? [] })
    await session.handle.updateQueue(second?.id ?? '', { kind: 'remove' })
    await eventually(() => session.projection().conversation.queued.length === 1, 30_000, 'the change')
    expect(session.projection().conversation.queued[0]).toMatchObject({ text: 'Then explain it twice.', chips: [{ kind: 'file', path: 'math.js' }] })
    const conversation = await agent.turnEnds(session, 2)
    expect(of(conversation, 'user').map((user) => [user.text, user.chips.length, user.steered])).toEqual([
      [expect.stringContaining('Wait.'), 0, false],
      ['Then explain it twice.', 1, false],
    ])
    expect(conversation.queued).toEqual([])
    session.handle.close()
  })

  it('steers a queued message into the running turn, and a message steered while nothing runs starts a turn of its own', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 6' })}` }])
    await eventually(() => session.projection().activity.runningTool !== undefined, 60_000, 'the command to run')
    await session.handle.prompt([{ type: 'text', text: 'Use the other file.' }])
    await eventually(() => session.projection().conversation.queued.length === 1, 30_000, 'it to wait')
    const queued = session.projection().conversation.queued[0]
    await session.handle.updateQueue(queued?.id ?? '', { kind: 'steer' })
    await eventually(() => session.projection().conversation.queued[0]?.steering === true || of(session.projection().conversation, 'user').length === 2, 30_000, 'it to go into the turn')
    const conversation = await agent.turnEnds(session)
    expect(of(conversation, 'user').map((user) => [user.text, user.steered])).toEqual([
      [expect.stringContaining('Wait.'), false],
      ['Use the other file.', true],
    ])
    expect(of(conversation, 'summary')).toHaveLength(1)
    // Steered while nothing runs: it begins a turn, and is not drawn as steered into one.
    await session.handle.prompt([{ type: 'text', text: 'Steered while idle.' }], { how: 'steer' })
    const after = await agent.turnEnds(session, 2)
    expect(of(after, 'user').at(-1)).toMatchObject({ text: 'Steered while idle.', steered: false })
    session.handle.close()
  })

})
