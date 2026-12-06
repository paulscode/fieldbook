import { describe, expect, it } from 'vitest'
import { parseHealth, parseStatus } from '@fieldbook/shared'
import type { OutcropStatus } from '@fieldbook/shared'
import { formatDuration, statusBarText, statusLine } from '../../src/host/outcrop/phases.ts'
import type { PhaseInput, ServerFacts } from '../../src/host/outcrop/phases.ts'
import type { Activity } from '../../src/host/sessions/projector.ts'

const NOW = 1_800_000_000_000
const HEALTH = parseHealth({ status: 'ok', service: 'strata', loaded: true, gateway: '0.1.0', features: ['status'] })

const IDLE: Activity = {
  running: false,
  turnStartedAt: undefined,
  requestInFlight: false,
  requestSince: undefined,
  writing: undefined,
  runningTool: undefined,
  waitingApproval: false,
  waitingQuestion: false,
  retry: undefined,
  compactingSince: undefined,
  lastTurn: undefined,
  usualWaitMs: undefined,
  continuable: false,
  lastUsage: undefined,
  subagents: [],
  lastSeq: 10,
  firstSeq: 0,
}

/** A turn whose step's request is with the server, sent ten seconds ago. */
const ASKING: Activity = { ...IDLE, running: true, turnStartedAt: NOW - 12_000, requestInFlight: true, requestSince: NOW - 10_000 }

function server(extra: Partial<ServerFacts> = {}): ServerFacts {
  return { host: 'YOUR-SERVER.local', health: HEALTH, unreachable: false, notOutcrop: false, nextCheckAt: undefined, status: undefined, ...extra }
}

function status(request: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}): OutcropStatus {
  return parseStatus({
    server: { version: '0.1.0', features: ['status'] },
    speed: { reads_tok_s: 200, writes_tok_s: 40 },
    you: { requests: request === undefined ? [] : [{ conversation: 'session-1', ...request }] },
    ...extra,
  })
}

function input(extra: Partial<PhaseInput>): PhaseInput {
  return { now: NOW, server: server(), activity: ASKING, sessionId: 'session-1', subagentsRunning: [], missingSince: undefined, ...extra }
}

describe('the status line, phase by phase (PLAN §4.4)', () => {
  it('says nothing when nothing happens, and that the server is off when it is', () => {
    expect(statusLine(input({ activity: IDLE }))).toBeUndefined()
    expect(statusLine(input({ activity: IDLE, server: server({ unreachable: true, nextCheckAt: NOW + 10_000 }) }))).toMatchObject({
      phase: 'server-off',
      text: "Can't reach YOUR-SERVER.local. Trying again in 10 s",
      note: 'Is the server on, and is this computer on the same network?',
      actions: [{ id: 'tryNow', label: 'Try now' }, { id: 'changeServer', label: 'Change server' }],
    })
    expect(statusLine(input({ activity: IDLE, server: server({ notOutcrop: true, nextCheckAt: NOW + 10_000 }) }))?.text).toBe("The server is on, but Outcrop isn't answering yet. Trying again in 10 s")
  })

  it('says when the model is loading, or the server switching presets', () => {
    expect(statusLine(input({ server: server({ health: parseHealth({ status: 'loading', loaded: false }) }) }))?.text).toBe('The server is loading its model…')
    expect(statusLine(input({ server: server({ health: parseHealth({ status: 'switching' }) }) }))?.text).toBe("The server is switching presets. Requests wait until it's done")
    expect(statusLine(input({ server: server({ status: status({ phase: 'held' }) }) }))?.phase).toBe('switching')
  })

  it("says where a switch is, from the server's status where it says (the model choice)", () => {
    const engine = { state: 'switching', preset: 'speed', switch: { to: 'dense', from: 'speed', started_at: 1, estimate_s: 30, phase: 'load', by: 'another app' } }
    const held = status({ phase: 'held' }, { engine })
    expect(statusLine(input({ server: server({ status: held }) }))).toMatchObject({ phase: 'switching', text: "Switching the server to dense (another app): loading the model · about 30 s. Requests wait until it's done" })
    expect(statusLine(input({ server: server({ health: parseHealth({ status: 'switching' }), status: held }) }))?.text).toBe("Switching the server to dense (another app): loading the model · about 30 s. Requests wait until it's done")
    expect(statusLine(input({ activity: IDLE, server: server({ health: parseHealth({ status: 'switching' }), status: held }) }))?.text).toBe("Switching the server to dense (another app): loading the model · about 30 s. Requests wait until it's done")
  })

  it('says how far back in the queue the request is', () => {
    expect(statusLine(input({ server: server({ status: status({ phase: 'queued', ahead: 1 }) }) }))).toMatchObject({
      phase: 'queued',
      text: 'Waiting: the server is answering another request (1 ahead of you)',
      since: NOW - 10_000,
    })
  })

  it("estimates how far the prompt has been read from the time and the server's speed, and says so", () => {
    const line = statusLine(input({ server: server({ status: status({ phase: 'reading', prompt_tokens: 12_200, reading_for_s: 16.5, prompt_read: null }) }) }))
    expect(line).toMatchObject({ phase: 'reading', text: 'Reading the prompt: about 3,300 of 12,200 tokens · about 45 s left', progress: { done: 3300, total: 12_200 } })
  })

  it('says the total alone, not "about 0 of" it, before anything can be estimated', () => {
    const line = statusLine(input({ server: server({ status: status({ phase: 'reading', prompt_tokens: 12_200, reading_for_s: 0, prompt_read: null }) }) }))
    expect(line?.text).toMatch(/^Reading the prompt: 12,200 tokens/)
  })

  it("shows the engine's own count without \"about\" when it has one", () => {
    const line = statusLine(input({ server: server({ status: status({ phase: 'reading', prompt_tokens: 40_000, reading_for_s: 50, prompt_read: 8192 }) }) }))
    expect(line?.text).toBe('Reading the prompt: 8,192 of 40,000 tokens · about 2 min 39 s left')
  })

  it('says when the server reads the whole conversation again: what a lost cache looks like', () => {
    const activity: Activity = { ...ASKING, lastUsage: { read: 400, reused: 30_000, written: 200 } }
    const line = statusLine(input({ activity, server: server({ status: status({ phase: 'reading', prompt_tokens: 31_000, reading_for_s: 45, prompt_read: null }) }) }))
    expect(line?.text).toBe('The server is reading this conversation again: about 9,000 of 31,000 tokens · about 1 min 50 s left')
  })

  it('without the status endpoint, says it waits for the server, with the clock', () => {
    expect(statusLine(input({ server: server({ status: null }) }))).toMatchObject({ phase: 'waiting-server', text: 'Waiting for the server', since: NOW - 10_000 })
  })

  it('follows what dsh streams: thinking, writing with its speed, preparing a tool call', () => {
    const thinking: Activity = { ...ASKING, writing: { block: 'thinking', since: NOW - 18_000, lastAt: NOW, deltas: 300, measuredSince: NOW - 18_000, toolName: undefined, toolTarget: undefined } }
    expect(statusLine(input({ activity: thinking }))).toMatchObject({ phase: 'thinking', text: 'Thinking', since: NOW - 18_000 })
    const writing: Activity = { ...ASKING, writing: { block: 'text', since: NOW - 4000, lastAt: NOW, deltas: 153, measuredSince: NOW - 4000, toolName: undefined, toolTarget: undefined } }
    expect(statusLine(input({ activity: writing }))?.text).toBe('Writing · 38 tokens a second')
    // Only pieces that came as they were written count: a follow that joined late measures from its first.
    const joined: Activity = { ...ASKING, writing: { block: 'text', since: NOW - 60_000, lastAt: NOW, deltas: 41, measuredSince: NOW - 2000, toolName: undefined, toolTarget: undefined } }
    expect(statusLine(input({ activity: joined }))?.text).toBe('Writing · 20 tokens a second')
    const replayed: Activity = { ...ASKING, writing: { block: 'text', since: NOW - 60_000, lastAt: NOW, deltas: 0, measuredSince: undefined, toolName: undefined, toolTarget: undefined } }
    expect(statusLine(input({ activity: replayed }))?.text).toBe('Writing')
    const preparing: Activity = { ...ASKING, writing: { block: 'tool-call', since: NOW - 1000, lastAt: NOW, deltas: 9, measuredSince: NOW - 1000, toolName: 'edit', toolTarget: 'src/net/retry.ts' } }
    expect(statusLine(input({ activity: preparing }))?.text).toBe('Preparing an edit to retry.ts…')
  })

  it('says what runs, and waits for the person when an approval or a question does', () => {
    const running: Activity = { ...ASKING, requestInFlight: false, runningTool: { callId: 'c', itemId: 'c:1:1:c', tool: 'command', title: '$ npm test', command: 'npm test', since: NOW - 12_000, jobId: undefined } }
    expect(statusLine(input({ activity: running }))).toMatchObject({ phase: 'running-tool', text: 'Running `npm test`', since: NOW - 12_000, actions: [] })
    // A command dsh runs as a job: its output can be followed.
    const job: Activity = { ...running, runningTool: { ...(running.runningTool as NonNullable<Activity['runningTool']>), jobId: 'bash-1' } }
    expect(statusLine(input({ activity: job }))?.actions).toEqual([{ id: 'showOutput', label: 'Show output', target: 'c:1:1:c' }])
    expect(statusLine(input({ activity: { ...running, waitingApproval: true } }))).toMatchObject({ phase: 'waiting-you', text: 'Waiting for your OK' })
  })

  it('says when the server did not answer and is tried again', () => {
    const retrying: Activity = { ...ASKING, retry: { attempt: 2, of: 5, since: NOW - 3000, message: undefined } }
    expect(statusLine(input({ activity: retrying }))?.text).toBe("The server didn't answer. Trying again (2 of 5)")
  })

  it('waits for a subagent while one runs, and never says "done" while one does', () => {
    const children = [{ id: 'child-1', label: 'Trace the gateway', since: NOW - 130_000 }]
    const between: Activity = { ...ASKING, requestInFlight: false }
    expect(statusLine(input({ activity: between, subagentsRunning: children }))).toMatchObject({ phase: 'waiting-subagent', text: 'Waiting for a subagent: Trace the gateway' })
    const ended: Activity = { ...IDLE, lastTurn: { outcome: 'completed', endedAt: NOW - 1000, summaryId: 's:1', figures: { files: 0, durationMs: undefined, tokens: undefined }, error: undefined } }
    expect(statusLine(input({ activity: ended, subagentsRunning: children }))?.phase).toBe('waiting-subagent')
    expect(statusLine(input({ activity: ended }))).toMatchObject({ phase: 'done', text: 'Done' })
    // The subagent's clock starts when it was made.
    expect(statusLine(input({ activity: between, subagentsRunning: children }))?.since).toBe(NOW - 130_000)
  })

  it('says "Done" with the turn\'s figures, and after a failure of the server\'s what happened, with Send again', () => {
    const done: Activity = { ...IDLE, lastTurn: { outcome: 'completed', endedAt: NOW, summaryId: 's:1', figures: { files: 1, durationMs: 192_000, tokens: { read: 1900, reused: 18_200, written: 640 } }, error: undefined } }
    expect(statusLine(input({ activity: done }))).toMatchObject({ phase: 'done', text: 'Done · 1 file changed · 3 min 12 s · read 1,900 new tokens (18,200 reused) · wrote 640' })
    const limited: Activity = { ...IDLE, lastTurn: { outcome: 'error', endedAt: NOW, summaryId: 's:2', figures: { files: 0, durationMs: 15_000, tokens: undefined }, error: { text: 'The server allows this computer only so many requests at once, and they are all running. This turn stopped; send it again when one has finished.', sendAgain: true } } }
    expect(statusLine(input({ activity: limited }))).toMatchObject({ phase: 'done', tone: 'error', text: expect.stringMatching(/^The server allows this computer only so many requests at once/), actions: [{ id: 'sendAgain', label: 'Send again' }] })
    const refused: Activity = { ...IDLE, lastTurn: { outcome: 'error', endedAt: NOW, summaryId: 's:3', figures: { files: 0, durationMs: 1000, tokens: undefined }, error: { text: "The server no longer accepts this computer's token. It may have been revoked.", sendAgain: false } } }
    expect(statusLine(input({ activity: refused }))?.actions).toEqual([])
  })

  it('without the status endpoint, says how long the server usually takes here, once it has been measured', () => {
    const usual: Activity = { ...ASKING, usualWaitMs: 42_000 }
    expect(statusLine(input({ activity: usual, server: server({ status: null }) }))?.text).toBe('Waiting for the server · usually about 42 s here')
  })

  it("says the server no longer works on a request it stopped listing for 30 s while dsh waits, and offers to send it again", () => {
    const missing = input({ server: server({ status: status(undefined) }), missingSince: NOW - 31_000 })
    expect(statusLine(missing)).toMatchObject({ phase: 'lost-request', text: 'The server is no longer working on this request', actions: [{ id: 'sendAgain', label: 'Send again' }] })
    expect(statusLine({ ...missing, missingSince: NOW - 20_000 })?.phase).toBe('waiting-server')
  })

  it('adds a second line after 30 s of waiting', () => {
    const long: Activity = { ...ASKING, requestSince: NOW - 31_000 }
    expect(statusLine(input({ activity: long, server: server({ status: null }) }))?.note).toBe("You can keep working. You'll be told when it's done.")
    expect(statusLine(input({ server: server({ status: null }) }))?.note).toBeUndefined()
  })

  it('gives the status bar a few words', () => {
    expect(statusBarText(undefined)).toBe('idle')
    expect(statusBarText(statusLine(input({ server: server({ status: status({ phase: 'reading', prompt_tokens: 1000, reading_for_s: 3.1 }) }) })))).toBe('reading 62%')
    expect(statusBarText(statusLine(input({ activity: { ...ASKING, waitingApproval: true } })))).toBe('needs your OK')
    expect(statusBarText(statusLine(input({ activity: IDLE, server: server({ unreachable: true }) })))).toBe('server offline')
  })

  it('writes durations as people say them', () => {
    expect([0, 45, 60, 100, 600, 3725].map(formatDuration)).toEqual(['0 s', '45 s', '1 min', '1 min 40 s', '10 min', '62 min'])
  })
})
