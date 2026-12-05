import { describe, expect, it } from 'vitest'
import { capacityFromStatus, keptReadyAt, subagentLimit } from '../../src/outcrop/limit.ts'
import type { CacheFigures, ServerCapacity, SessionSize, SubagentLimitDecision, SubagentSetting } from '../../src/outcrop/limit.ts'
import { parseStatus } from '../../src/outcrop/status.ts'
import type { TokenLimit } from '../../src/outcrop/status.ts'

function server(atOnce: number, keptReady = 1, othersRunning: number | 'unclear' = 0, tokenConcurrency: TokenLimit = null): ServerCapacity {
  return { atOnce, keptReady, othersRunning, tokenConcurrency }
}

type Row = [name: string, setting: SubagentSetting, capacity: ServerCapacity | null, sessions: number, depth: 0 | 1, atOnce: number, reason: string]

// The rule of PLAN §3.4, case by case. `reason` is the whole sentence the person reads.
const TABLE: Row[] = [
  ['auto on every preset Outcrop ships today', 'auto', server(1), 0, 0, 0, 'This server answers one conversation at a time, so new sessions do not start subagents.'],
  ['auto, one at a time, others busy', 'auto', server(1, 1, 2), 1, 0, 0, 'This server answers one conversation at a time, so new sessions do not start subagents.'],
  [
    'auto on a server without the status endpoint',
    'auto',
    null,
    1,
    0,
    0,
    'This server does not say how many conversations it answers at once, so Fieldbook counts it as one at a time: new sessions do not start subagents.',
  ],
  ['off', 'off', server(4, 5), 1, 0, 0, 'Subagents are off in your settings.'],
  ['a number of 0', 0, server(4, 5), 1, 0, 0, 'Your settings allow no subagents.'],
  ['auto, four at once, nothing else running', 'auto', server(4), 1, 1, 3, 'This server answers 4 conversations at once and 1 is running, so this session may run 3 subagents at a time.'],
  ['auto counts a session about to start as running', 'auto', server(4), 0, 1, 3, 'This server answers 4 conversations at once and 1 is running, so this session may run 3 subagents at a time.'],
  ["auto leaves room for other people's requests", 'auto', server(4, 1, 1), 1, 1, 2, 'This server answers 4 conversations at once and 2 are running, so this session may run 2 subagents at a time.'],
  [
    'auto when the server is full',
    'auto',
    server(4, 1, 3),
    1,
    0,
    0,
    'This server answers 4 conversations at once, and all of them are busy now (one session here, 3 requests from others), so sessions do not start subagents for now.',
  ],
  [
    'auto shares among sessions running here',
    'auto',
    server(4),
    2,
    1,
    1,
    'This server answers 4 conversations at once and 2 are running, so each of the 2 sessions running here may run one subagent at a time.',
  ],
  [
    'auto rounds a share down to none',
    'auto',
    server(4),
    3,
    0,
    0,
    'This server has room for one more conversation, shared by the 3 sessions running here, so none of them starts subagents for now.',
  ],
  [
    "auto within the token's own limit",
    'auto',
    server(4, 1, 0, 2),
    1,
    1,
    1,
    "This server answers 4 conversations at once and 1 is running, and this computer's token allows 2 requests at once, so this session may run one subagent at a time.",
  ],
  [
    "auto when the token's limit is used up",
    'auto',
    server(4, 1, 0, 1),
    1,
    0,
    0,
    "This computer's token allows one request at once, and 1 session is running here, so sessions do not start subagents for now.",
  ],
  [
    'a number, on a server that keeps one conversation ready',
    2,
    server(1, 1),
    1,
    1,
    2,
    'You allow 2 subagents at a time. This server keeps one conversation ready: each time the work passes between the agent and a subagent, the prompt is read again.',
  ],
  ['a number, on a server that keeps five ready', 2, server(1, 5), 1, 1, 2, 'You allow 2 subagents at a time. This server keeps 5 conversations ready: 4 subagents fit.'],
  ['a number, on a server that keeps two ready', 2, server(1, 2), 1, 1, 2, 'You allow 2 subagents at a time. This server keeps 2 conversations ready: one subagent fits.'],
  [
    'a number, shared, on a server that keeps three ready',
    2,
    server(1, 3),
    2,
    1,
    1,
    'You allow 2 subagents at a time, shared by the 2 sessions running here, so each may run one subagent at a time. This server keeps 3 conversations ready: one subagent fits.',
  ],
  [
    'a number, on a server without the status endpoint',
    2,
    null,
    1,
    1,
    2,
    'You allow 2 subagents at a time. This server does not say how many conversations it keeps ready, so Fieldbook counts one: each time the work passes between the agent and a subagent, the prompt is read again.',
  ],
  [
    'a number, shared among sessions',
    4,
    server(1, 1),
    2,
    1,
    2,
    'You allow 4 subagents at a time, shared by the 2 sessions running here, so each may run 2 subagents at a time. This server keeps one conversation ready, and 2 sessions are running here: each time the work passes between the agent and a subagent, the prompt is read again.',
  ],
  [
    'a number, shared down to none',
    2,
    server(1, 1),
    3,
    0,
    0,
    'You allow 2 subagents at a time, shared by the 3 sessions running here, so none of them starts subagents for now.',
  ],
  [
    "a number, within the token's own limit",
    3,
    server(1, 1, 0, 2),
    1,
    1,
    1,
    "You allow 3 subagents at a time, and this computer's token allows 2 requests at once, so this session may run one subagent at a time. This server keeps one conversation ready: each time the work passes between the agent and a subagent, the prompt is read again.",
  ],
  [
    "a number when the token's limit is used up",
    2,
    server(1, 1, 0, 1),
    1,
    0,
    0,
    "This computer's token allows one request at once, and 1 session is running here, so sessions do not start subagents for now.",
  ],
  ["a number is the person's choice, whatever others run", 1, server(1, 1, 5), 1, 1, 1, 'You allow one subagent at a time. This server keeps one conversation ready: each time the work passes between the agent and a subagent, the prompt is read again.'],
  [
    'auto when the server does not say how busy it is',
    'auto',
    server(4, 1, 'unclear'),
    1,
    0,
    0,
    'This server answers 4 conversations at once but did not say how many of them are busy now, so sessions do not start subagents for now.',
  ],
  [
    'a number, when the server does not say how busy it is',
    2,
    server(1, 1, 'unclear'),
    1,
    1,
    2,
    'You allow 2 subagents at a time. This server keeps one conversation ready: each time the work passes between the agent and a subagent, the prompt is read again.',
  ],
  [
    "auto when the token's limit is unclear",
    'auto',
    server(4, 1, 0, 'unclear'),
    1,
    0,
    0,
    "This server did not say clearly how many requests this computer's token may make at once, so Fieldbook counts one: sessions do not start subagents for now.",
  ],
  [
    "a number when the token's limit is unclear",
    3,
    server(1, 1, 0, 'unclear'),
    1,
    0,
    0,
    "This server did not say clearly how many requests this computer's token may make at once, so Fieldbook counts one: sessions do not start subagents for now.",
  ],
]

describe('subagentLimit', () => {
  it.each(TABLE)('%s', (_name, setting, capacity, sessions, depth, atOnce, reason) => {
    expect(subagentLimit({ setting, server: capacity, sessionsRunning: sessions })).toEqual({ depth, atOnce, reason })
  })

  it('gives depth 0 exactly when nothing is allowed', () => {
    for (const [, setting, capacity, sessions] of TABLE) {
      const decision = subagentLimit({ setting, server: capacity, sessionsRunning: sessions })
      expect(decision.depth === 0).toBe(decision.atOnce === 0)
    }
  })

  it.each([
    [{ setting: -1, server: null, sessionsRunning: 1 }],
    [{ setting: 1.5, server: null, sessionsRunning: 1 }],
    [{ setting: 'auto', server: null, sessionsRunning: -1 }],
    [{ setting: 'auto', server: server(Number.NaN), sessionsRunning: 1 }],
    [{ setting: 'auto', server: server(1, 1, 0, -2), sessionsRunning: 1 }],
  ] as const)('refuses counts that are not counts: %j', (input) => {
    expect(() => subagentLimit(input as never)).toThrow(TypeError)
  })
})

describe('capacityFromStatus', () => {
  it('is null for a server without the status endpoint', () => {
    expect(capacityFromStatus(null)).toBeNull()
  })

  it("counts other people's running requests as the queue's, less this token's own", () => {
    const status = parseStatus({
      conversations: { at_once: 4, kept_ready: 5 },
      queue: { running: 3, waiting: 2 },
      you: {
        token: { concurrency: 2 },
        requests: [
          { rid: 'r1', phase: 'reading' },
          { rid: 'r2', phase: 'answering' },
          { rid: 'r3', phase: 'queued' },
          { rid: 'r4', phase: 'held' },
        ],
      },
    })
    expect(capacityFromStatus(status)).toMatchObject({ atOnce: 4, keptReady: 5, othersRunning: 1, tokenConcurrency: 2 })
  })

  it("counts each of this token's requests once, and one listed without its ID as someone else's", () => {
    const requests = [{ rid: 'r1', phase: 'thinking' }, { rid: 'r1', phase: 'thinking' }, { rid: 'r1', phase: 'answering' }, { phase: 'reading' }, { rid: 7, phase: 'reading' }]
    const status = parseStatus({ conversations: { at_once: 4 }, queue: { running: 3 }, you: { token: { concurrency: null }, requests } })
    expect(capacityFromStatus(status)).toMatchObject({ othersRunning: 2 })
  })

  it("takes only an explicit null as no limit on the token's requests", () => {
    const capacity = (token: unknown): ServerCapacity | null => capacityFromStatus(parseStatus({ you: { token } }))
    expect(capacity({ concurrency: null })?.tokenConcurrency).toBeNull()
    expect(capacity({ concurrency: 0 })?.tokenConcurrency).toBe(0)
    expect(capacity({ concurrency: 3 })?.tokenConcurrency).toBe(3)
    for (const token of [{}, { concurrency: '3' }, { concurrency: 2.5 }, { concurrency: -1 }, { concurrency: true }, { concurrency: [3] }, 'none']) {
      expect(capacity(token)?.tokenConcurrency).toBe('unclear')
    }
  })

  it('counts what the status leaves out as the cautious case: one at a time, one kept ready, all busy, the token unclear', () => {
    expect(capacityFromStatus(parseStatus({}))).toEqual({
      atOnce: 1,
      keptReady: 1,
      othersRunning: 'unclear',
      tokenConcurrency: 'unclear',
      cache: { budgetMib: null, slots: null, baseMib: null, kibPerToken: null, outsideBudget: null },
      context: null,
    })
  })
})

// The review's malformed answers (and what Fieldbook allowed for each before): none of them allows more than the
// same answer, well formed, would.
describe('the rule, from what a server answers', () => {
  /** A server answering 8 conversations at once, running this token's one request, its token allowing 2 at once. */
  function answer(change: { readonly queue?: unknown; readonly you?: unknown; readonly token?: unknown } = {}): unknown {
    return {
      conversations: { at_once: 8, kept_ready: 2 },
      queue: 'queue' in change ? change.queue : { running: 1, waiting: 0 },
      you: 'you' in change ? change.you : { token: 'token' in change ? change.token : { concurrency: 2 }, requests: [{ rid: 'r1', phase: 'thinking' }] },
    }
  }

  function decide(value: unknown, setting: SubagentSetting = 'auto'): SubagentLimitDecision {
    return subagentLimit({ setting, server: capacityFromStatus(parseStatus(value)), sessionsRunning: 1 })
  }

  const UNCLEAR_TOKEN = "This server did not say clearly how many requests this computer's token may make at once, so Fieldbook counts one: sessions do not start subagents for now."

  it('allows what a well-formed answer allows', () => {
    expect(decide(answer())).toMatchObject({ depth: 1, atOnce: 1 })
    expect(decide(answer({ token: { concurrency: null } }))).toMatchObject({ depth: 1, atOnce: 7 })
    expect(decide(answer({ token: { concurrency: null }, queue: { running: 3 } }))).toMatchObject({ depth: 1, atOnce: 5 })
  })

  it.each([
    ['as text (was 7 at once)', { token: { concurrency: '2' } }],
    ['"0" (was 7)', { token: { concurrency: '0' } }],
    ['2.5 (was 7)', { token: { concurrency: 2.5 } }],
    ['-1 (was 7)', { token: { concurrency: -1 } }],
    ['an object (was 7)', { token: { concurrency: { max: 2 } } }],
    ['left out (was 7)', { token: { rpm: 60 } }],
    ['left out with the whole token (was 6)', { you: { requests: [] } }],
  ])("allows none when the token's limit is %s", (_case, change) => {
    expect(decide(answer(change))).toEqual({ depth: 0, atOnce: 0, reason: UNCLEAR_TOKEN })
    expect(decide(answer(change), 4)).toEqual({ depth: 0, atOnce: 0, reason: UNCLEAR_TOKEN })
  })

  it.each([
    ['as text (was 7 at once)', { queue: { running: '3' } }],
    ['2.5 (was 7)', { queue: { running: 2.5 } }],
    ['-3 (was 7)', { queue: { running: -3 } }],
    ['1e308 (was 7)', { queue: { running: 1e308 } }],
    ['null (was 7)', { queue: { running: null } }],
    ['left out (was 7)', { queue: { waiting: 0 } }],
    ['left out with the whole queue (was 7)', { queue: 'busy' }],
  ])('allows none on auto when the count of running requests is %s', (_case, change) => {
    expect(decide(answer({ ...change, token: { concurrency: null } }))).toEqual({
      depth: 0,
      atOnce: 0,
      reason: 'This server answers 8 conversations at once but did not say how many of them are busy now, so sessions do not start subagents for now.',
    })
  })

  it("counts this token's request once when the answer lists it three times (was 7 at once)", () => {
    const you = { token: { concurrency: null }, requests: [1, 2, 3].map(() => ({ rid: 'r1', phase: 'thinking' })) }
    expect(decide(answer({ you, queue: { running: 3 } }))).toMatchObject({ depth: 1, atOnce: 5 })
  })
})

// Feature B: how many conversations of the open session's size the server keeps ready (DESIGN-model-choice §3.3).
/** The servers of the design's table, as their status gives them. */
const SPEED_4096: ServerCapacity = { ...server(1, 3), cache: figures(4096, 2, 450, 20, 1), context: 262_144 }
const SPEED_8192: ServerCapacity = { ...server(1, 3), cache: figures(8192, 2, 450, 20, 1), context: 262_144 }
const DENSE_1: ServerCapacity = { ...server(1, 3), cache: figures(8192, null, 600, 110, 1), context: 262_144 }
const DENSE_4: ServerCapacity = { ...server(4, 6), cache: figures(8192, null, 600, 110, 4), context: 32_768 }
const EVICTED: ServerCapacity = { ...SPEED_4096, keptReady: 2 }
const ONE_CARD_32GB: ServerCapacity = { ...server(1, 1), cache: figures(4096, 2, 450, 20, 1), context: 262_144 }

function figures(budgetMib: number | null, slots: number | null, baseMib: number | null, kibPerToken: number | null, outsideBudget: number | null): CacheFigures {
  return { budgetMib, slots, baseMib, kibPerToken, outsideBudget }
}

describe('keptReadyAt', () => {
  it.each([
    ['speed, 4096 MiB', SPEED_4096, 3, 3, 2],
    ['speed, 8192 MiB', SPEED_8192, 3, 3, 3],
    ['dense, one slot, 8192 MiB', DENSE_1, 3, 2, 1],
    ['after a 99K eviction (speed, 4096)', EVICTED, 2, 2, 2],
    ['one M6000, 32 GB', ONE_CARD_32GB, 1, 1, 1],
  ])("the design's table: %s", (_name, capacity, at10k, at40k, at100k) => {
    expect(keptReadyAt(capacity, 10_000)).toEqual({ kept: at10k, sized: true })
    expect(keptReadyAt(capacity, 40_000)).toEqual({ kept: at40k, sized: true })
    expect(keptReadyAt(capacity, 100_000)).toEqual({ kept: at100k, sized: true })
  })

  it('caps dense four at once by kept_ready: 4 in the budget and 4 outside are 8, kept_ready says 6', () => {
    expect(keptReadyAt(DENSE_4, 10_000)).toEqual({ kept: 6, sized: true })
  })

  it('never says fewer than the conversation in use, however long', () => {
    expect(keptReadyAt(DENSE_1, 10_000_000)).toEqual({ kept: 1, sized: true })
    expect(keptReadyAt({ ...DENSE_1, cache: figures(8192, null, 600, 110, 0) }, 10_000_000)).toEqual({ kept: 1, sized: true })
  })

  it('counts no slots (llama.cpp) as no cap on the count, and slots as one', () => {
    expect(keptReadyAt({ ...server(1, 9), cache: figures(8192, null, 450, 20, 1) }, 10_000)).toEqual({ kept: 9, sized: true })
    expect(keptReadyAt({ ...server(1, 9), cache: figures(8192, 2, 450, 20, 1) }, 10_000)).toEqual({ kept: 3, sized: true })
  })

  it('is kept_ready, unsized, without a size or any one figure', () => {
    for (const tokens of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) expect(keptReadyAt(SPEED_4096, tokens)).toEqual({ kept: 3, sized: false })
    expect(keptReadyAt(server(1, 3), 100_000)).toEqual({ kept: 3, sized: false })
    expect(keptReadyAt({ ...server(1, 3), cache: figures(null, 2, 450, 20, 1) }, 100_000)).toEqual({ kept: 3, sized: false })
    expect(keptReadyAt({ ...server(1, 3), cache: figures(4096, 2, null, null, 1) }, 100_000)).toEqual({ kept: 3, sized: false })
    expect(keptReadyAt({ ...server(1, 3), cache: figures(4096, 2, 450, 20, null) }, 100_000)).toEqual({ kept: 3, sized: false })
  })

  it('reads the figures from a status, and from an older one none', () => {
    const status = parseStatus({
      engine: { context: 262144 },
      conversations: { at_once: 1, kept_ready: 3, cache: { slots: 2, parked: 1, budget_mib: 4096, per_conversation: { base_mib: 450, kib_per_token: 20 }, outside_budget: 1 } },
    })
    const capacity = capacityFromStatus(status)
    expect(capacity).toMatchObject({ cache: figures(4096, 2, 450, 20, 1), context: 262144 })
    expect(capacity === null ? undefined : keptReadyAt(capacity, 100_000)).toEqual({ kept: 2, sized: true })
    const older = capacityFromStatus(parseStatus({ conversations: { at_once: 1, kept_ready: 3, cache: { slots: 2, parked: 1, budget_mib: 4096 } } }))
    expect(older === null ? undefined : keptReadyAt(older, 100_000)).toEqual({ kept: 3, sized: false })
  })
})

/** The size as the extension says it: `roundTokens`, and `readTime` at the server's reading speed. */
function size(tokens: number, readsPerSecond: number): SessionSize {
  const minutes = Math.round(tokens / readsPerSecond / 60)
  return { tokens, words: tokens.toLocaleString('en-US'), reread: `${minutes} min` }
}

describe("the reason, at the open session's size (\"Subagents: 2\", one session)", () => {
  const reason = (capacity: ServerCapacity | null, sized: SessionSize | undefined, setting: SubagentSetting = 2, sessions = 1): string => subagentLimit({ setting, server: capacity, sessionsRunning: sessions, size: sized }).reason
  const SPEED = 300
  const DENSE = 110
  it.each([
    ['speed 4096, 10K', SPEED_4096, size(10_000, SPEED), 'This server keeps 3 conversations the size of this session (about 10,000 tokens) ready: 2 subagents fit.'],
    ['speed 4096, 40K', SPEED_4096, size(40_000, SPEED), 'This server keeps 3 conversations the size of this session (about 40,000 tokens) ready: 2 subagents fit.'],
    [
      'speed 4096, 100K',
      SPEED_4096,
      size(100_000, SPEED),
      'This server keeps 3 short conversations ready, but only 2 the size of this session (about 100,000 tokens): one subagent fits. With 2, each time the work passes between them a prompt is read again (about 6 min here).',
    ],
    ['speed 8192, 100K', SPEED_8192, size(100_000, SPEED), 'This server keeps 3 conversations the size of this session (about 100,000 tokens) ready: 2 subagents fit.'],
    ['dense 1, 10K', DENSE_1, size(10_000, DENSE), 'This server keeps 3 conversations the size of this session (about 10,000 tokens) ready: 2 subagents fit.'],
    [
      'dense 1, 40K',
      DENSE_1,
      size(40_000, DENSE),
      'This server keeps 3 short conversations ready, but only 2 the size of this session (about 40,000 tokens): one subagent fits. With 2, each time the work passes between them a prompt is read again (about 6 min here).',
    ],
    [
      'dense 1, 100K',
      DENSE_1,
      size(100_000, DENSE),
      'At the size of this session (about 100,000 tokens) this server keeps only the conversation in use ready: each time the work passes between the agent and a subagent, the prompt is read again (about 15 min here).',
    ],
    ['unknown cost (older Outcrop), 40K', server(1, 3), size(40_000, SPEED), 'This server keeps 3 conversations ready when they are short; long ones like this session (about 40,000 tokens) may not all fit.'],
    ['unknown cost (older Outcrop), 100K', server(1, 3), size(100_000, SPEED), 'This server keeps 3 conversations ready when they are short; long ones like this session (about 100,000 tokens) may not all fit.'],
    ['unknown cost, under 40K', server(1, 3), size(39_000, SPEED), 'This server keeps 3 conversations ready: 2 subagents fit.'],
    ['unknown cost, no session', server(1, 3), undefined, 'This server keeps 3 conversations ready: 2 subagents fit.'],
    ['known cost, no session', SPEED_4096, undefined, 'This server keeps 3 conversations ready: 2 subagents fit.'],
  ])('%s', (_name, capacity, sized, words) => {
    expect(reason(capacity, sized)).toBe(`You allow 2 subagents at a time. ${words}`)
  })

  it('says nothing of a re-read when the subagents allowed fit', () => {
    expect(reason(SPEED_4096, size(100_000, SPEED), 1)).toBe('You allow one subagent at a time. This server keeps 3 short conversations ready, but only 2 the size of this session (about 100,000 tokens): one subagent fits.')
  })

  it('leaves the time out without the server speed', () => {
    expect(reason(DENSE_1, { tokens: 100_000, words: '100,000' })).toBe(
      'You allow 2 subagents at a time. At the size of this session (about 100,000 tokens) this server keeps only the conversation in use ready: each time the work passes between the agent and a subagent, the prompt is read again.',
    )
  })

  it('counts the sessions running here among the conversations of that size', () => {
    expect(reason(DENSE_1, size(40_000, DENSE), 2, 2)).toBe(
      'You allow 2 subagents at a time, shared by the 2 sessions running here, so each may run one subagent at a time. This server keeps 3 short conversations ready, but only 2 the size of this session (about 40,000 tokens), and 2 sessions are running here: each time the work passes between the agent and a subagent, the prompt is read again (about 6 min here).',
    )
  })

  it('does not change the number: the person\'s setting stays theirs', () => {
    for (const sized of [undefined, size(10_000, DENSE), size(100_000, DENSE)]) expect(subagentLimit({ setting: 2, server: DENSE_1, sessionsRunning: 1, size: sized })).toMatchObject({ depth: 1, atOnce: 2 })
  })
})

describe('auto on a context too small for agent work (D9)', () => {
  it('starts no subagents on dense four at once, which holds 32,768 tokens a conversation', () => {
    expect(subagentLimit({ setting: 'auto', server: DENSE_4, sessionsRunning: 1 })).toEqual({
      depth: 0,
      atOnce: 0,
      reason: "This server answers 4 conversations at once, but each holds only 32,768 tokens, too few for an agent's work with subagents, so new sessions do not start them.",
    })
  })

  it('starts them from 65,536 tokens on, and when the context is not said', () => {
    expect(subagentLimit({ setting: 'auto', server: { ...DENSE_4, context: 65_536 }, sessionsRunning: 1 })).toMatchObject({ depth: 1, atOnce: 3 })
    expect(subagentLimit({ setting: 'auto', server: { ...DENSE_4, context: null }, sessionsRunning: 1 })).toMatchObject({ depth: 1, atOnce: 3 })
  })

  it('leaves a number set as it is', () => {
    expect(subagentLimit({ setting: 3, server: DENSE_4, sessionsRunning: 1 })).toMatchObject({ depth: 1, atOnce: 3 })
  })
})
