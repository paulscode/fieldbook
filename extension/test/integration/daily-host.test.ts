// Goals, context, the context meter and subagents end to end, through the host, over the gateway adapter, the pinned
// dsh and Outcrop's dev stack (whose fake engine makes the calls a message scripts). Skipped without the integration
// variables (test/README.md).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { GOAL_ROUND_LIMIT } from '@fieldbook/shared'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import { GOAL_LIMIT_REFUSAL } from '../../../shared/dsh-plugins/fieldbook-guard.mjs'
import { items, useHost } from './agent-suite.ts'

vi.setConfig({ testTimeout: 600_000, hookTimeout: 180_000 })

const settings = integrationSettings()

/** A one-pixel PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe.skipIf(settings === undefined)('goals through the host: the model cannot run past the limit', () => {
  // Every new session has the goal tools: the model may make a goal itself, in a turn the person started.
  const suite = useHost(settings, { goals: true })

  it('refuses a goal the model makes with more rounds than 12, and stops one made within it after 12 rounds', async () => {
    const host = suite.host
    await host.send(`Work on it. ${scripted('create_goal', { objective: 'The model wants many rounds.', max_goal_rounds: 200 })}`, [])
    await eventually(() => items(host.state).some((item) => item.kind === 'summary'), 120_000, 'the turn')
    expect(items(host.state).find((item) => item.kind === 'tool' && item.name === 'create_goal')).toMatchObject({ state: 'failed', output: expect.stringContaining(GOAL_LIMIT_REFUSAL) })
    expect(host.state.conversation?.goal).toBeUndefined()
    await host.send(`Then this. ${scripted('create_goal', { objective: 'The model wants a goal.' })}`, [])
    await eventually(() => host.state.conversation?.goal?.phase === 'blocked', 480_000, 'the goal to stop')
    expect(host.state.conversation?.goal).toMatchObject({ rounds: GOAL_ROUND_LIMIT, maxRounds: GOAL_ROUND_LIMIT, exhausted: true })
    // Cleared from the panel, whatever revision it drew.
    await host.handle({ type: 'goal', action: 'clear' })
    await eventually(() => host.state.conversation?.goal === undefined, 30_000, 'the goal cleared')
  })

})

describe.skipIf(settings === undefined)('context, the context meter and subagents through the host', () => {
  const suite = useHost(settings, { subagents: 1, sessionBudgetTokens: 1000 })

  it('sends a small file in the message and a picture, as dsh records them', async () => {
    const host = suite.host
    const folder = host.state.folder?.path ?? ''
    writeFileSync(join(folder, 'notes.md'), '# Notes\n\nThe retry test is flaky.\n')
    await host.attachFile(join(folder, 'notes.md'))
    await host.handle({ type: 'attachPicture', name: 'dot.png', data: PNG })
    const offered = host.state.composer.offered
    expect(offered.map((chip) => chip.kind)).toEqual(['file', 'image'])
    expect(host.state.composer.costs.find((cost) => cost.key === 'file:notes.md')).toMatchObject({ inline: true, text: expect.stringMatching(/^about \d+ tokens/) })
    await host.send('Read these.', offered)
    await eventually(() => items(host.state).some((item) => item.kind === 'summary'), 120_000, 'the turn')
    expect(items(host.state).find((item) => item.kind === 'user')).toMatchObject({ text: 'Read these.', chips: [{ kind: 'file', path: 'notes.md' }, { kind: 'image', name: 'dot.png' }] })
    // The session has the subagent tools: the setting allows one.
    expect(host.state.conversation?.preset).toBe('fieldbook-s')
    expect(host.state.server?.subagents).toMatch(/^Subagents: up to 1 at a time, taking turns\./)
  })

  it('past the budget, compacts when asked and continues in a new session from the agent\'s summary', async () => {
    const host = suite.host
    await eventually(() => host.state.notices.some((notice) => notice.id === 'budget'), 30_000, 'the budget hint')
    await host.act('compactNow')
    await eventually(() => items(host.state).some((item) => item.kind === 'notice' && item.notice === 'compaction' && item.text.startsWith('The conversation so far was summarised')), 120_000, 'the compaction')
    const first = host.state.conversation?.sessionId
    await host.act('continueNew')
    await eventually(() => host.state.conversation !== undefined && host.state.conversation.sessionId !== first, 180_000, 'the new session')
    await eventually(() => items(host.state).some((item) => item.kind === 'user'), 60_000, 'its first message')
    expect(items(host.state).find((item) => item.kind === 'user')).toMatchObject({ text: expect.stringMatching(/^Continue the work of an earlier session\. Its agent summarised it as below.*\n\nThe earlier agent's summary, as it wrote it:\n\n> /s) })
  })
})
