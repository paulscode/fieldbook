import { describe, expect, it } from 'vitest'
import { capacityFromStatus, subagentLimit } from '../../src/outcrop/limit.ts'
import type { ServerCapacity, SubagentLimitDecision, SubagentSetting } from '../../src/outcrop/limit.ts'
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
    expect(capacityFromStatus(status)).toEqual({ atOnce: 4, keptReady: 5, othersRunning: 1, tokenConcurrency: 2 })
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
    expect(capacityFromStatus(parseStatus({}))).toEqual({ atOnce: 1, keptReady: 1, othersRunning: 'unclear', tokenConcurrency: 'unclear' })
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
