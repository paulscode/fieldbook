// Subagents and conversations (PLAN §3.4, §4.9): the limit that follows the server and the setting, set in the agent
// when it changes; the subagent and workflow tools only when allowed; what the panel says when conversations take turns.
import { describe, expect, it, vi } from 'vitest'
import { parseStatus } from '@fieldbook/shared'
import { decide, rateLine, rateNotice, sessionSize, SETTLE_MS, SubagentGovernor, subagentsLine, takingTurns, workflowsLine } from '../../src/host/conversations.ts'
import { harness, until } from './host-harness.ts'

/** A server's status: answering `atOnce` conversations at once, keeping `keptReady`, with `running` requests now. */
const status = (atOnce: number, keptReady: number, running = 0, concurrency: number | null = null) =>
  parseStatus({ server: { version: '0.1.0', features: ['status'] }, conversations: { at_once: atOnce, kept_ready: keptReady }, queue: { running }, speed: { reads_tok_s: 200 }, you: { token: { concurrency }, requests: [] } })

describe('the subagent limit', () => {
  it('follows the server with Auto: none on a server that answers one conversation at a time, or does not say', () => {
    expect(decide('auto', status(1, 2), 1)).toMatchObject({ depth: 0, atOnce: 0 })
    expect(subagentsLine('auto', decide('auto', status(1, 2), 1), status(1, 2))).toBe(
      'Subagents: none. This server answers one conversation at a time, so new sessions do not start subagents. Set "Fieldbook: Subagents" in your settings to a number to allow them anyway: they then take turns with the agent.',
    )
    expect(decide('auto', null, 1)).toMatchObject({ depth: 0, atOnce: 0 })
    expect(decide('auto', undefined, 1)).toMatchObject({ depth: 0, atOnce: 0 })
    // Before the status is read, a number set does not plan past a token's limit nobody has read yet.
    expect(decide(2, undefined, 1)).toMatchObject({ depth: 0, atOnce: 0 })
    expect(decide(2, null, 1)).toMatchObject({ depth: 1, atOnce: 2 })
    expect(decide('auto', status(4, 4), 1)).toMatchObject({ depth: 1, atOnce: 3 })
  })

  it('takes a number as the person letting subagents take turns, and says what that costs here', () => {
    expect(subagentsLine(2, decide(2, status(1, 5), 1), status(1, 5))).toBe('Subagents: up to 2 at a time, taking turns. You allow 2 subagents at a time. This server keeps 5 conversations ready: 4 subagents fit.')
    expect(subagentsLine(1, decide(1, status(1, 1), 1), status(1, 1))).toBe(
      'Subagents: up to 1 at a time, taking turns. You allow one subagent at a time. This server keeps one conversation ready: each time the work passes between the agent and a subagent, the prompt is read again.',
    )
    // Before the status is read, or without one, the server counts as answering one conversation at a time.
    expect(subagentsLine(2, decide(2, null, 1), null)).toMatch(/^Subagents: up to 2 at a time, taking turns\. /)
    // The token's own limit counts too.
    expect(decide(2, status(1, 5, 0, 1), 1)).toMatchObject({ depth: 0, atOnce: 0 })
    expect(decide('off', status(4, 4), 1)).toMatchObject({ depth: 0, atOnce: 0, reason: 'Subagents are off in your settings.' })
  })

  it('says the subagents run together with the agent as far as the server answers conversations at once', () => {
    expect(subagentsLine(2, decide(2, status(4, 4), 1), status(4, 4))).toBe(
      'Subagents: up to 2 at a time, running together with the agent: this server answers 4 conversations at once, and beyond that they take turns. You allow 2 subagents at a time. This server keeps 4 conversations ready: 3 subagents fit.',
    )
    expect(subagentsLine(3, decide(3, status(4, 4), 2), status(4, 4))).toBe(
      'Subagents: up to 1 at a time, running together with the agent: this server answers 4 conversations at once, and beyond that they take turns. You allow 3 subagents at a time, shared by the 2 sessions running here, so each may run one subagent at a time. This server keeps 4 conversations ready: 2 subagents fit.',
    )
    // Auto allows only what runs together, and says so in its reason.
    expect(subagentsLine('auto', decide('auto', status(4, 4), 1), status(4, 4))).toBe('Subagents: up to 3 at a time. This server answers 4 conversations at once and 1 is running, so this session may run 3 subagents at a time.')
  })

  it('says what the workflows setting means: nothing without subagents', () => {
    expect(workflowsLine(false, decide(2, status(1, 5), 1))).toBeUndefined()
    expect(workflowsLine(true, decide('auto', status(1, 1), 1))).toContain('not allowed here now')
    expect(workflowsLine(true, decide(2, status(1, 5), 1))).toBe('Workflows: on. A workflow runs up to 16 subagents, one at a time, whatever the server.')
  })

  it('is set in the agent once it has stayed the same a moment, and only when it changed', async () => {
    vi.useFakeTimers()
    try {
      const set: { depth: 0 | 1; atOnce: number }[] = []
      const governor = new SubagentGovernor(async (limit) => void set.push(limit), { info: () => undefined, warn: () => undefined })
      governor.want(decide(2, status(1, 5), 1))
      governor.want(decide(2, status(1, 5), 2))
      await vi.advanceTimersByTimeAsync(SETTLE_MS + 10)
      expect(set).toEqual([{ depth: 1, atOnce: 1 }])
      governor.want(decide(2, status(1, 5), 2))
      await vi.advanceTimersByTimeAsync(SETTLE_MS + 10)
      expect(set).toHaveLength(1)
      // The agent started again: set again.
      governor.forget()
      governor.want(decide(2, status(1, 5), 2))
      await vi.advanceTimersByTimeAsync(SETTLE_MS + 10)
      expect(set).toHaveLength(2)
      governor.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('conversations taking turns', () => {
  it('says plainly when sessions take turns on a server that keeps one ready, and what each step costs', () => {
    expect(takingTurns(status(1, 1), 2, 0, 8000, 200)?.text).toBe(
      'Two of your sessions are taking turns. This server answers one conversation at a time and keeps one conversation ready, so each step reads its prompt again (about 40 s here). Finishing one first is faster.',
    )
    expect(takingTurns(status(1, 5), 1, 2, 8000, 200)?.text).toBe(
      "This session and its 2 subagents are taking turns. This server answers one conversation at a time; it keeps 5 conversations ready, so nothing is read again, but each waits for the others' steps.",
    )
    expect(takingTurns(null, 2, 1, undefined, undefined)?.text).toBe('3 of your conversations (2 sessions and 1 subagent) are taking turns. This server answers one conversation at a time and keeps one conversation ready, so each step reads its prompt again. Finishing one first is faster.')
    // One alone, or no more than the server answers at once: nothing to say.
    expect(takingTurns(status(1, 1), 1, 0, 8000, 200)).toBeUndefined()
    expect(takingTurns(status(4, 4), 2, 1, 8000, 200)).toBeUndefined()
  })
})

// What llama.cpp's presets report once their kept_ready counts the engine's prompt cache (slots + 2): one at a time
// keeping 3 ready, and four at once keeping 6. Nothing is then said to be read again until more take turns than that.
describe('a server that answers fewer conversations at once than it keeps ready', () => {
  it('one at a time, 3 kept ready', () => {
    const dense = status(1, 3)
    expect(subagentsLine(2, decide(2, dense, 1), dense)).toBe('Subagents: up to 2 at a time, taking turns. You allow 2 subagents at a time. This server keeps 3 conversations ready: 2 subagents fit.')
    expect(takingTurns(dense, 1, 1, 20000, 120)?.text).toBe(
      "This session and its subagent are taking turns. This server answers one conversation at a time; it keeps 3 conversations ready, so nothing is read again, but each waits for the others' steps.",
    )
    expect(takingTurns(dense, 1, 2, 20000, 120)?.text).toContain('nothing is read again')
    expect(takingTurns(dense, 1, 3, 20000, 120)?.text).toBe(
      'This session and its 3 subagents are taking turns. This server answers one conversation at a time and keeps 3 conversations ready, so each step reads its prompt again (about 3 min here). Finishing one first is faster.',
    )
  })

  it('four at once, 6 kept ready', () => {
    const dense = status(4, 6)
    expect(takingTurns(dense, 1, 3, 20000, 120)).toBeUndefined()
    expect(takingTurns(dense, 1, 5, 20000, 120)?.text).toBe(
      "This session and its 5 subagents are taking turns. This server answers 4 conversations at a time; it keeps 6 conversations ready, so nothing is read again, but each waits for the others' steps.",
    )
    expect(takingTurns(dense, 1, 6, 20000, 120)?.text).toContain('so each step reads its prompt again (about 3 min here)')
  })
})

// Feature B (DESIGN-model-choice §3.4): the menu line and the taking-turns notice at the open session's size, on the
// three servers of the design's table ("Subagents: 2", one session).
describe("at the open session's size", () => {
  /** A server's status with its cache's figures: speed with 4096 or 8192 MiB, dense with one slot (8192 MiB). */
  const sized = (budget: number, slots: number | null, base: number, kib: number, reads: number) =>
    parseStatus({
      server: { version: '0.1.0', features: ['status'] },
      engine: { context: 262144 },
      conversations: { at_once: 1, kept_ready: 3, cache: { slots, parked: 0, budget_mib: budget, per_conversation: { base_mib: base, kib_per_token: kib }, outside_budget: 1 } },
      queue: { running: 0 },
      speed: { reads_tok_s: reads },
      you: { token: { concurrency: null }, requests: [] },
    })
  const SPEED_4096 = sized(4096, 2, 450, 20, 300)
  const SPEED_8192 = sized(8192, 2, 450, 20, 300)
  const DENSE_1 = sized(8192, null, 600, 110, 110)
  const line = (status: ReturnType<typeof sized>, tokens: number): string => subagentsLine(2, decide(2, status, 1, sessionSize(tokens, status.speed.readsTokS ?? undefined)), status)
  const LEAD = 'Subagents: up to 2 at a time, taking turns. You allow 2 subagents at a time.'

  it.each([
    [SPEED_4096, 10_000, 'This server keeps 3 conversations the size of this session (about 10,000 tokens) ready: 2 subagents fit.'],
    [SPEED_4096, 40_000, 'This server keeps 3 conversations the size of this session (about 40,000 tokens) ready: 2 subagents fit.'],
    [
      SPEED_4096,
      100_000,
      'This server keeps 3 short conversations ready, but only 2 the size of this session (about 100,000 tokens): one subagent fits. With 2, each time the work passes between them a prompt is read again (about 6 min here).',
    ],
    [SPEED_8192, 100_000, 'This server keeps 3 conversations the size of this session (about 100,000 tokens) ready: 2 subagents fit.'],
    [DENSE_1, 10_000, 'This server keeps 3 conversations the size of this session (about 10,000 tokens) ready: 2 subagents fit.'],
    [
      DENSE_1,
      40_000,
      'This server keeps 3 short conversations ready, but only 2 the size of this session (about 40,000 tokens): one subagent fits. With 2, each time the work passes between them a prompt is read again (about 6 min here).',
    ],
    [
      DENSE_1,
      100_000,
      'At the size of this session (about 100,000 tokens) this server keeps only the conversation in use ready: each time the work passes between the agent and a subagent, the prompt is read again (about 15 min here).',
    ],
  ])('the menu line: %#', (status, tokens, words) => {
    expect(line(status, tokens)).toBe(`${LEAD} ${words}`)
  })

  it('rounds the size as an estimate (10,400 tokens is about 10,000), and says today\'s sentence before the session has one', () => {
    expect(line(SPEED_4096, 10_400)).toBe(`${LEAD} This server keeps 3 conversations the size of this session (about 10,000 tokens) ready: 2 subagents fit.`)
    expect(subagentsLine(2, decide(2, SPEED_4096, 1, sessionSize(undefined, 300)), SPEED_4096)).toBe(`${LEAD} This server keeps 3 conversations ready: 2 subagents fit.`)
  })

  it('on an older Outcrop, which gives no cost: today\'s sentence, with a qualifier from 40,000 tokens', () => {
    const older = status(1, 3)
    expect(subagentsLine(2, decide(2, older, 1, sessionSize(10_000, 200)), older)).toBe(`${LEAD} This server keeps 3 conversations ready: 2 subagents fit.`)
    expect(subagentsLine(2, decide(2, older, 1, sessionSize(40_000, 200)), older)).toBe(
      `${LEAD} This server keeps 3 conversations ready when they are short; long ones like this session (about 40,000 tokens) may not all fit.`,
    )
  })

  it.each([
    // [server, tokens, subagents running, the notice's cost]
    [SPEED_4096, 10_000, 2, "This server answers one conversation at a time; it keeps 3 conversations of this size ready, so nothing is read again, but each waits for the others' steps."],
    [SPEED_4096, 40_000, 2, "This server answers one conversation at a time; it keeps 3 conversations of this size ready, so nothing is read again, but each waits for the others' steps."],
    [SPEED_4096, 100_000, 2, 'This server answers one conversation at a time and keeps 2 conversations of this size ready, so each step reads its prompt again (about 6 min here). Finishing one first is faster.'],
    [SPEED_8192, 100_000, 2, "This server answers one conversation at a time; it keeps 3 conversations of this size ready, so nothing is read again, but each waits for the others' steps."],
    [DENSE_1, 10_000, 2, "This server answers one conversation at a time; it keeps 3 conversations of this size ready, so nothing is read again, but each waits for the others' steps."],
    [DENSE_1, 40_000, 2, 'This server answers one conversation at a time and keeps 2 conversations of this size ready, so each step reads its prompt again (about 6 min here). Finishing one first is faster.'],
    [DENSE_1, 40_000, 1, "This server answers one conversation at a time; it keeps 2 conversations of this size ready, so nothing is read again, but each waits for the others' steps."],
    [DENSE_1, 100_000, 1, 'This server answers one conversation at a time and keeps one conversation of this size ready, so each step reads its prompt again (about 15 min here). Finishing one first is faster.'],
  ])('the taking-turns notice: %#', (status, tokens, subagents, cost) => {
    const who = subagents === 1 ? 'This session and its subagent are taking turns.' : `This session and its ${subagents} subagents are taking turns.`
    expect(takingTurns(status, 1, subagents, tokens, status.speed.readsTokS ?? undefined)?.text).toBe(`${who} ${cost}`)
  })
})

describe('subagents, through the host', () => {
  it('gives new sessions the subagent tools only when the limit allows one, with workflows when the setting says', async () => {
    const off = harness({ settings: { subagents: 'auto' }, status: status(1, 2) })
    await off.host.start()
    await off.host.newSession()
    expect(off.backend.created.at(-1)?.preset).toBe('fieldbook')
    await off.host.dispose()
    const two = harness({ settings: { subagents: 2, workflows: true, goals: true }, status: status(1, 5) })
    await two.host.start()
    await two.host.newSession()
    expect(two.backend.created.at(-1)?.preset).toBe('fieldbook-gsw')
    expect(two.host.state.server?.subagents).toBe('Subagents: up to 2 at a time, taking turns. You allow 2 subagents at a time. This server keeps 5 conversations ready: 4 subagents fit.')
    expect(two.host.state.server?.workflows).toBe('Workflows: on. A workflow runs up to 16 subagents, one at a time, whatever the server.')
    await two.host.dispose()
  })

  it('sets the limit in the agent as it follows the server, and to depth 0 when the setting is off', async () => {
    const h = harness({ settings: { subagents: 2 }, status: status(1, 5) })
    await h.host.start()
    await until(() => h.backend.subagentLimits.length === 1, 'the limit', SETTLE_MS + 2000)
    expect(h.backend.subagentLimits).toEqual([{ depth: 1, atOnce: 2 }])
    // Two sessions running here: each gets its share.
    const project = '/home/you/project'
    h.backend.addSession({ cwd: project, title: 'one', running: true })
    h.backend.addSession({ cwd: '/home/you/other', title: 'two', running: true })
    await h.host.reloadSessions()
    await until(() => h.backend.subagentLimits.length === 2, 'the shared limit', SETTLE_MS + 2000)
    expect(h.backend.subagentLimits.at(-1)).toEqual({ depth: 1, atOnce: 1 })
    expect(h.host.state.notices.find((notice) => notice.id === 'taking-turns')?.text).toBe(
      "Two of your sessions are taking turns. This server answers one conversation at a time; it keeps 5 conversations ready, so nothing is read again, but each waits for the others' steps.",
    )
    h.settings = { subagents: 'off' }
    h.host.environmentChanged()
    await until(() => h.backend.subagentLimits.length === 3, 'subagents off', SETTLE_MS + 2000)
    expect(h.backend.subagentLimits.at(-1)).toEqual({ depth: 0, atOnce: 0 })
    await h.host.dispose()
  })

  it('says in the panel when the agent did not take the limit, and no more once it did', async () => {
    const h = harness({ settings: { subagents: 2 }, status: status(1, 5) })
    let fail = true
    h.backend.setSubagentLimit = async (limit) => {
      if (fail) throw new Error('The agent is not ready (starting).')
      h.backend.subagentLimits.push(limit)
    }
    await h.host.start()
    await until(() => h.host.state.notices.some((notice) => notice.id === 'subagent-limit'), 'the notice', SETTLE_MS + 2000)
    expect(h.host.state.notices.find((notice) => notice.id === 'subagent-limit')?.text).toContain('The agent is not ready (starting).')
    fail = false
    h.settings = { subagents: 1 }
    h.host.environmentChanged()
    await until(() => !h.host.state.notices.some((notice) => notice.id === 'subagent-limit'), 'the notice gone', SETTLE_MS + 2000)
    await h.host.dispose()
  })
})

describe("the token's limit of requests a minute", () => {
  const limited = (rpm: number | null) =>
    parseStatus({ server: { version: '0.1.0', features: ['status'] }, conversations: { at_once: 1, kept_ready: 1 }, queue: { running: 0 }, you: { token: { concurrency: null, rpm }, requests: [] } })

  it('is said in the server menu, and the panel warns as the session nears it', () => {
    expect(rateLine(limited(20))).toBe("This computer's token may make 20 requests a minute: past that the server refuses the next until the minute has passed.")
    expect(rateLine(limited(null))).toBeUndefined()
    expect(rateLine(status(1, 1))).toBe("This server did not say clearly how many requests a minute this computer's token may make.")
    expect(rateNotice(limited(20), 15)).toBeUndefined()
    expect(rateNotice(limited(20), 16)?.text).toContain('This session made 16 requests to the server in the last minute')
  })
})
