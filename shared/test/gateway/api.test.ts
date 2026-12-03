import { describe, expect, it } from 'vitest'
import {
  archiveSession,
  cancelTurn,
  createSession,
  describeSettings,
  executeCommand,
  followSession,
  forkSession,
  listAgentPresets,
  listJobs,
  listSessions,
  modelCatalog,
  promptSession,
  renameSession,
  selectModel,
  sessionEvents,
  sessionState,
  setSubagentLimit,
  updateQueue,
  updateSettings,
  waitForSession,
} from '../../src/gateway/api.ts'
import type { CallOptions, GatewayRpc, GatewayStream, GatewayStreams, StreamHandlers } from '../../src/gateway/client.ts'
import { GatewayError } from '../../src/gateway/errors.ts'
import type { FollowFrame } from '../../src/gateway/wire.ts'

/** Records each call and answers from a script, as dsh would. */
class Recorder implements GatewayRpc {
  readonly calls: { method: string; args: unknown; options: CallOptions | undefined }[] = []
  constructor(private readonly answer: (method: string, args: Record<string, unknown>) => unknown) {}

  async rpc<T>(method: string, args: Readonly<Record<string, unknown>>, options?: CallOptions): Promise<T> {
    this.calls.push({ method, args, options })
    const value = this.answer(method, args as Record<string, unknown>)
    if (value instanceof Error) throw value
    return value as T
  }
}

function only(recorder: Recorder): { method: string; args: unknown } {
  expect(recorder.calls).toHaveLength(1)
  const [call] = recorder.calls
  return { method: call?.method ?? '', args: call?.args }
}

const STATE = { cursor: 7, active: true, running: true, queue: [{ id: 'm1', placement: 'queued', rpcId: 'r1', content: [{ type: 'text', text: 'next' }] }], pendingInput: ['approval'] }

describe("each call, with dsh's argument names", () => {
  it('session/list takes _request', async () => {
    const gw = new Recorder(() => ({ items: [{ sessionId: 'session-1', running: true }, { notASession: true }] }))
    const sessions = await listSessions(gw)
    expect(only(gw)).toEqual({ method: 'session/list', args: { _request: {} } })
    expect(sessions.map((session) => [session.sessionId, session.running])).toEqual([['session-1', true]])
  })

  it('session/create takes request {cwd, agentPreset}', async () => {
    const gw = new Recorder(() => ({ sessionId: 'session-1', agentPreset: 'fieldbook-chat' }))
    await expect(createSession(gw, { cwd: '/home/you/project', agentPreset: 'fieldbook-chat' })).resolves.toEqual({ sessionId: 'session-1', agentPreset: 'fieldbook-chat' })
    expect(only(gw)).toEqual({ method: 'session/create', args: { request: { cwd: '/home/you/project', agentPreset: 'fieldbook-chat' } } })
    await createSession(gw, { cwd: '/home/you/project' })
    expect(gw.calls[1]?.args).toEqual({ request: { cwd: '/home/you/project' } })
    await expect(createSession(gw, { cwd: 'relative/path' })).rejects.toThrow(TypeError)
  })

  it('session/prompt takes request {requestId, sessionId, mode, content, clientTimeZone}', async () => {
    const gw = new Recorder(() => ({ accepted: true }))
    const { requestId } = await promptSession(gw, { sessionId: 'session-1', content: 'Hello.', clientTimeZone: 'Europe/Berlin' })
    expect(only(gw)).toEqual({
      method: 'session/prompt',
      args: { request: { requestId, sessionId: 'session-1', mode: 'queue', content: [{ type: 'text', text: 'Hello.' }], clientTimeZone: 'Europe/Berlin' } },
    })
    await promptSession(gw, { sessionId: 'session-1', content: [{ type: 'text', text: 'Not that file.' }], mode: 'steer', requestId: 'r-2', clientTimeZone: null })
    expect(gw.calls[1]?.args).toEqual({ request: { requestId: 'r-2', sessionId: 'session-1', mode: 'steer', content: [{ type: 'text', text: 'Not that file.' }] } })
    await promptSession(gw, { sessionId: 'session-1', content: 'x' })
    expect((gw.calls[2]?.args as { request: Record<string, unknown> }).request['clientTimeZone']).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  it('session/cancel, session/state, session/rename, session/fork take request {sessionId, ...}', async () => {
    const gw = new Recorder((method) => {
      if (method === 'session/state') return STATE
      if (method === 'session/rename') return { title: 'New title', seq: 9 }
      if (method === 'session/fork') return { sessionId: 'session-2' }
      return { accepted: true }
    })
    await cancelTurn(gw, 'session-1')
    await expect(sessionState(gw, 'session-1')).resolves.toEqual({
      cursor: 7,
      active: true,
      running: true,
      queue: [{ id: 'm1', placement: 'queued', requestId: 'r1', content: [{ type: 'text', text: 'next' }] }],
      pendingInput: ['approval'],
    })
    await expect(renameSession(gw, 'session-1', 'New title')).resolves.toEqual({ title: 'New title', seq: 9 })
    await expect(forkSession(gw, 'session-1', 12)).resolves.toEqual({ sessionId: 'session-2' })
    await forkSession(gw, 'session-1')
    expect(gw.calls.map((call) => [call.method, call.args])).toEqual([
      ['session/cancel', { request: { sessionId: 'session-1' } }],
      ['session/state', { request: { sessionId: 'session-1' } }],
      ['session/rename', { request: { sessionId: 'session-1', title: 'New title' } }],
      ['session/fork', { request: { sessionId: 'session-1', atSeq: 12 } }],
      ['session/fork', { request: { sessionId: 'session-1' } }],
    ])
  })

  it('reads a state without a live agent: no queue to read', async () => {
    const gw = new Recorder(() => ({ cursor: 3, active: false, running: false, queue: null, pendingInput: [] }))
    expect((await sessionState(gw, 'session-1')).queue).toBeNull()
  })

  it('session/wait takes request {sessionId, timeoutMs, afterSeq, maxMessages}, and allows the call longer than the wait', async () => {
    const reply = { type: 'event', event: { type: 'assistant/message', seq: 5, time: 1, data: {} } }
    const gw = new Recorder(() => ({ reason: 'idle', state: STATE, output: { records: [reply], truncated: false } }))
    const result = await waitForSession(gw, { sessionId: 'session-1', timeoutMs: 20_000, afterSeq: 4, maxMessages: 1 })
    expect(only(gw).args).toEqual({ request: { sessionId: 'session-1', timeoutMs: 20_000, afterSeq: 4, maxMessages: 1 } })
    expect(gw.calls[0]?.options?.timeoutMs).toBe(50_000)
    expect(result.reason).toBe('idle')
    expect(result.replies.map((event) => event.seq)).toEqual([5])
  })

  it('session/events takes request {address, beforeSeq, maxMessages}', async () => {
    const gw = new Recorder(() => ({ records: [{ type: 'event', event: { type: 'turn/start', seq: 3, time: 1, data: { turn: 1 } } }], hasMore: true, cursor: 9 }))
    const page = await sessionEvents(gw, 'session-1', { beforeSeq: 4, maxMessages: 2 })
    expect(only(gw).args).toEqual({ request: { address: { kind: 'session', sessionId: 'session-1' }, beforeSeq: 4, maxMessages: 2 } })
    expect(page).toEqual({ events: [{ type: 'turn/start', seq: 3, time: 1, data: { turn: 1 } }], hasMore: true, cursor: 9 })
    const child = { kind: 'subagent', parentSessionId: 'session-1', childSessionId: 'agent-1', mode: 'one-shot' } as const
    await sessionEvents(gw, child)
    expect(gw.calls[1]?.args).toEqual({ request: { address: child } })
  })

  it('session/selectModel: thinking on is the effort "high", off names none', async () => {
    const gw = new Recorder((_method, args) => ({ selected: (args as { request: Record<string, unknown> }).request }))
    await expect(selectModel(gw, { sessionId: 'session-1', model: 'qwen3.8-flash-next', thinking: true })).resolves.toEqual({
      provider: 'outcrop',
      model: 'qwen3.8-flash-next',
      reasoningEffort: 'high',
    })
    await selectModel(gw, { sessionId: 'session-1', model: 'qwen3.8-flash-next', thinking: false })
    expect(gw.calls.map((call) => call.args)).toEqual([
      { request: { sessionId: 'session-1', provider: 'outcrop', model: 'qwen3.8-flash-next', reasoningEffort: 'high' } },
      { request: { sessionId: 'session-1', provider: 'outcrop', model: 'qwen3.8-flash-next' } },
    ])
  })

  it('session/updateQueue takes request {sessionId, itemId, action}', async () => {
    const gw = new Recorder(() => ({ accepted: true }))
    await updateQueue(gw, 'session-1', 'm1', { kind: 'edit', content: [{ type: 'text', text: 'edited' }] })
    await updateQueue(gw, 'session-1', 'm1', { kind: 'remove' })
    expect(gw.calls.map((call) => call.args)).toEqual([
      { request: { sessionId: 'session-1', itemId: 'm1', action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } } },
      { request: { sessionId: 'session-1', itemId: 'm1', action: { kind: 'remove' } } },
    ])
  })

  it('commands/execute takes {agentId, line, submittedAttachments}', async () => {
    const gw = new Recorder((_method, args) =>
      args['line'] === '/nosuch' ? undefined : { commandId: 'cmd-1', result: { kind: 'success', text: 'preset read-only' } },
    )
    await expect(executeCommand(gw, 'session-1', '/permission read-only')).resolves.toEqual({ commandId: 'cmd-1', kind: 'success', text: 'preset read-only' })
    expect(gw.calls[0]?.args).toEqual({ agentId: 'session-1', line: '/permission read-only', submittedAttachments: [] })
    await expect(executeCommand(gw, 'session-1', '/nosuch')).resolves.toEqual({ commandId: undefined, kind: 'unknown-command', text: undefined })
    await executeCommand(gw, 'session-1', '/goal Finish the parser\nand its tests')
    for (const line of ['permission read-only', '/', '/Plan', '']) await expect(executeCommand(gw, 'session-1', line)).rejects.toThrow(TypeError)
  })

  it('workspace/archiveSession takes request {sessionId, stopActivity}', async () => {
    const gw = new Recorder(() => ({ archivedSessionIds: ['session-1'] }))
    await expect(archiveSession(gw, 'session-1')).resolves.toEqual({ archivedSessionIds: ['session-1'] })
    await archiveSession(gw, 'session-1', { stopActivity: true })
    expect(gw.calls.map((call) => call.args)).toEqual([{ request: { sessionId: 'session-1' } }, { request: { sessionId: 'session-1', stopActivity: true } }])
  })

  it('agentPresets/list, session/modelCatalog and settings/describe take no arguments', async () => {
    const gw = new Recorder((method) => {
      if (method === 'agentPresets/list') return { presets: [{ id: 'fieldbook', isDefault: true }, { id: 'fieldbook-chat', isDefault: false, broken: 'missing plugin' }] }
      if (method === 'session/modelCatalog') {
        return {
          default: { provider: 'outcrop', model: 'qwen3.8-flash-next' },
          routableProviders: ['outcrop'],
          groups: [{ id: 'outcrop', name: 'Outcrop', models: [{ id: 'qwen3.8-flash-next', name: 'Outcrop' }] }],
          failures: [],
        }
      }
      return { writable: true, hasDocument: false, namespaces: [{ ns: 'subagent', value: { maxDepth: 1, maxActiveSubagents: 8 }, revision: 0 }] }
    })
    expect(await listAgentPresets(gw)).toEqual([
      { id: 'fieldbook', isDefault: true, name: undefined, description: undefined, broken: undefined },
      { id: 'fieldbook-chat', isDefault: false, name: undefined, description: undefined, broken: 'missing plugin' },
    ])
    expect(await modelCatalog(gw)).toEqual({
      default: { provider: 'outcrop', model: 'qwen3.8-flash-next' },
      routableProviders: ['outcrop'],
      providers: [{ id: 'outcrop', name: 'Outcrop', models: [{ id: 'qwen3.8-flash-next', name: 'Outcrop' }] }],
      failures: [],
    })
    expect(await describeSettings(gw)).toEqual({ writable: true, namespaces: [{ ns: 'subagent', value: { maxDepth: 1, maxActiveSubagents: 8 }, revision: 0 }] })
    expect(gw.calls.map((call) => [call.method, call.args])).toEqual([
      ['agentPresets/list', {}],
      ['session/modelCatalog', {}],
      ['settings/describe', {}],
    ])
  })

  it('settings/update takes {ns, patch, expectedRevision}', async () => {
    const gw = new Recorder(() => ({ ns: 'subagent', value: { maxDepth: 0 }, revision: 3 }))
    await updateSettings(gw, { ns: 'subagent', patch: { maxDepth: 0 }, expectedRevision: 2 })
    expect(only(gw).args).toEqual({ ns: 'subagent', patch: { maxDepth: 0 }, expectedRevision: 2 })
  })
})

describe('setSubagentLimit', () => {
  function subagentRow(revision: number, value: Record<string, number>): unknown {
    return { writable: true, namespaces: [{ ns: 'web', value: {}, revision: 0 }, { ns: 'subagent', value, revision }] }
  }

  it("writes the subagent row's maxDepth and maxActiveSubagents, naming the revision it read", async () => {
    const gw = new Recorder((method, args) =>
      method === 'settings/describe' ? subagentRow(4, { maxDepth: 1, maxActiveSubagents: 8 }) : { ns: 'subagent', value: args['patch'], revision: 5 },
    )
    await expect(setSubagentLimit(gw, { depth: 1, atOnce: 2 })).resolves.toEqual({ maxDepth: 1, maxActiveSubagents: 2 })
    expect(gw.calls[1]?.args).toEqual({ ns: 'subagent', patch: { maxDepth: 1, maxActiveSubagents: 2 }, expectedRevision: 4 })
  })

  it('turns subagents off with depth 0, keeping at least one at a time, which dsh requires', async () => {
    const gw = new Recorder((method, args) => (method === 'settings/describe' ? subagentRow(0, {}) : { ns: 'subagent', value: args['patch'], revision: 1 }))
    await expect(setSubagentLimit(gw, { depth: 0, atOnce: 0 })).resolves.toEqual({ maxDepth: 0, maxActiveSubagents: 1 })
  })

  it('reads again and retries when another writer got there first', async () => {
    let revision = 0
    const gw = new Recorder((method, args) => {
      if (method === 'settings/describe') return subagentRow(revision, {})
      if (args['expectedRevision'] === 0) {
        revision = 1
        return new GatewayError('settings/conflict', 'settings/update: stale', { ns: 'subagent', expected: 0, actual: 1 })
      }
      return { ns: 'subagent', value: args['patch'], revision: 2 }
    })
    await expect(setSubagentLimit(gw, { depth: 1, atOnce: 1 })).resolves.toEqual({ maxDepth: 1, maxActiveSubagents: 1 })
    expect(gw.calls.map((call) => call.method)).toEqual(['settings/describe', 'settings/update', 'settings/describe', 'settings/update'])
  })

  it('passes on any other refusal, such as a row the --patch file sets', async () => {
    const gw = new Recorder((method) =>
      method === 'settings/describe' ? subagentRow(0, {}) : new GatewayError('settings/rejected', 'settings/update: overridden by a home patch'),
    )
    await expect(setSubagentLimit(gw, { depth: 1, atOnce: 1 })).rejects.toMatchObject({ code: 'settings/rejected' })
  })

  it('refuses limits that are not limits', async () => {
    const gw = new Recorder(() => undefined)
    await expect(setSubagentLimit(gw, { depth: 2 as 0, atOnce: 1 })).rejects.toThrow(TypeError)
    await expect(setSubagentLimit(gw, { depth: 1, atOnce: -1 })).rejects.toThrow(TypeError)
    await expect(setSubagentLimit(gw, { depth: 1, atOnce: 1.5 })).rejects.toThrow(TypeError)
    expect(gw.calls).toEqual([])
  })
})

describe('answers that are not what this dsh returns', () => {
  it.each([
    ['session/list', () => listSessions(new Recorder(() => ({ sessions: [] })))],
    ['session/create', () => createSession(new Recorder(() => ({ id: 'x' })), { cwd: '/p' })],
    ['session/state', () => sessionState(new Recorder(() => ({ cursor: 'x' })), 's')],
    ['session/events', () => sessionEvents(new Recorder(() => ({ hasMore: false })), 's')],
    ['session/fork', () => forkSession(new Recorder(() => null), 's')],
    ['agentPresets/list', () => listAgentPresets(new Recorder(() => ({ presets: [{ name: 'no id' }] })))],
    ['session/modelCatalog', () => modelCatalog(new Recorder(() => ({})))],
    ['settings/describe', () => describeSettings(new Recorder(() => ({ namespaces: [{ ns: 'x' }] })))],
  ])('%s fails as client/unexpected-answer', async (_method, call) => {
    await expect(call()).rejects.toMatchObject({ code: 'client/unexpected-answer' })
  })
})

describe('listJobs', () => {
  function streams(script: (handlers: StreamHandlers) => void, connectMs = 0): GatewayStreams & { opened: unknown[]; closed: number } {
    const fake = {
      opened: [] as unknown[],
      closed: 0,
      openStream: async (endpoint: string, args: Readonly<Record<string, unknown>>, handlers: StreamHandlers, options?: CallOptions) => {
        fake.opened.push([endpoint, args, options])
        if (connectMs > 0) await new Promise((resolve) => setTimeout(resolve, connectMs))
        setTimeout(() => script(handlers), 1)
        return { endpoint, close: () => (fake.closed += 1), done: new Promise(() => undefined) } as unknown as GatewayStream
      },
    }
    return fake
  }

  it("reads the first frame of job/list for a session, and closes the stream", async () => {
    const gw = streams((handlers) =>
      handlers.onItem({
        type: 'rows',
        jobs: [
          { id: 'bash-1', kind: 'bash', label: 'sleep 8', owner: 'session-1', status: 'running', startedAt: 1, output: { total: 0, earliest: 0 } },
          { id: 'bash-2', kind: 'bash', label: 'make', status: 'completed', startedAt: 1, output: { total: 0, earliest: 0 } },
          { label: 'no id' },
        ],
      }),
    )
    await expect(listJobs(gw, 'session-1')).resolves.toEqual([
      { id: 'bash-1', kind: 'bash', label: 'sleep 8', owner: 'session-1', status: 'running' },
      { id: 'bash-2', kind: 'bash', label: 'make', owner: undefined, status: 'completed' },
    ])
    expect(gw.opened).toEqual([['job/list', { request: { sessionId: 'session-1' } }, { timeoutMs: 15_000 }]])
    expect(gw.closed).toBe(1)
  })

  it('fails on an error, an early end, a frame it cannot read, or no frame in time', async () => {
    await expect(listJobs(streams((handlers) => handlers.onError?.(new GatewayError('job/not-found', 'x'))), 's')).rejects.toMatchObject({ code: 'job/not-found' })
    await expect(listJobs(streams((handlers) => handlers.onEnd?.()), 's')).rejects.toMatchObject({ code: 'client/unexpected-answer' })
    await expect(listJobs(streams((handlers) => handlers.onItem({ type: 'other' })), 's')).rejects.toMatchObject({ code: 'client/unexpected-answer' })
    await expect(listJobs(streams(() => undefined), 's', { timeoutMs: 20 })).rejects.toMatchObject({ code: 'client/timeout' })
  })

  it('keeps the whole call within its time limit, the connection included', async () => {
    const start = Date.now()
    await expect(listJobs(streams(() => undefined, 1000), 's', { timeoutMs: 1500 })).rejects.toMatchObject({ code: 'client/timeout' })
    // The connection took 1 s of the 1.5; waiting another 1.5 s for the first frame would take 2.5.
    expect(Date.now() - start).toBeLessThan(2200)
  })
})

describe('followSession', () => {
  it('opens session/follow with the address, activation and the stream, and hands on parsed frames', async () => {
    const opened: { endpoint: string; args: unknown; handlers: StreamHandlers }[] = []
    const streams: GatewayStreams = {
      openStream: async (endpoint, args, handlers) => {
        opened.push({ endpoint, args, handlers })
        return { endpoint, close: () => undefined, done: new Promise(() => undefined) } satisfies GatewayStream
      },
    }
    const frames: FollowFrame[] = []
    await followSession(streams, 'session-1', { onFrame: (frame) => frames.push(frame) })
    await followSession(streams, 'session-1', { onFrame: () => undefined }, { activate: false, assistantStream: false, maxMessages: 5 })
    expect(opened.map((open) => [open.endpoint, open.args])).toEqual([
      ['session/follow', { request: { address: { kind: 'session', sessionId: 'session-1' }, activate: true, assistantStream: true } }],
      ['session/follow', { request: { address: { kind: 'session', sessionId: 'session-1' }, maxMessages: 5 } }],
    ])
    opened[0]?.handlers.onItem({ type: 'event', event: { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } } })
    expect(frames).toEqual([{ type: 'event', event: { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } } }])
  })
})
