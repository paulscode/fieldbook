// The contract between the extension and the pinned dsh: the gateway adapter, driven as the extension drives it,
// against the pinned dsh and Outcrop's dev stack (whose fake engine makes the calls a prompt scripts). What dsh sends
// back is read through the projector, so a change in dsh's events fails here first. Needs FIELDBOOK_DSH_ROOT,
// FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE (test/README.md); skipped without them.
//
// With FIELDBOOK_RECORD_FIXTURES=1, the follow that joins an answer being written is saved as
// test/fixtures/joined-mid-answer.frames.jsonl, its folder written as /home/you/project.
import { writeFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AssistantStreamFrame, FollowSnapshot, SessionEvent, SessionNotice } from '@fieldbook/shared'
import { eventually, integrationSettings, makeHome, scripted, supervisorFor } from '../../../shared/test/integration/helpers.ts'
import type { TestHome } from '../../../shared/test/integration/helpers.ts'
import { FolderRefusedError } from '../../src/host/backend/AgentBackend.ts'
import type { ApprovalRequest, NewSession, QuestionRequest, SessionHandle } from '../../src/host/backend/AgentBackend.ts'
import { openAgent } from '../../src/host/backend/connection.ts'
import { GATEWAY_CAPABILITIES, GatewayBackend } from '../../src/host/backend/gateway-backend.ts'
import { emptyProjection, projectAll } from '../../src/host/sessions/projector.ts'
import type { Projection, ProjectorInput } from '../../src/host/sessions/projector.ts'
import type { Conversation, Item } from '../../src/shared/model.ts'
import { followInputs, withoutTimeZone } from '../recordings.ts'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()

/** A followed session: every frame it got, as the projector's input, and the raw items for a recording. */
interface Followed {
  readonly handle: SessionHandle
  readonly inputs: ProjectorInput[]
  readonly raw: unknown[]
  projection(): Projection
}

const of = <K extends Item['kind']>(conversation: Conversation, kind: K): Extract<Item, { kind: K }>[] =>
  conversation.items.filter((item): item is Extract<Item, { kind: K }> => item.kind === kind)

describe.skipIf(settings === undefined)('the gateway adapter, against the pinned dsh and the dev stack', () => {
  let home: TestHome
  let backend: GatewayBackend
  const decisions = new Map<string, 'allowed-once' | 'rejected'>()
  const approvals: ApprovalRequest[] = []
  const questions: QuestionRequest[] = []
  const notices: SessionNotice[] = []

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    backend = new GatewayBackend({ paths: home.paths, env: home.env, open: (signal) => openAgent(home.paths, supervisorFor(home), signal) })
    backend.onApproval((request) => {
      approvals.push(request)
      const decision = decisions.get(request.interaction.sessionId)
      if (decision !== undefined) void request.answer(decision)
    })
    backend.onQuestion((request) => questions.push(request))
    backend.onSessionsChanged((notice) => notices.push(notice))
    await backend.connect()
  })

  afterAll(async () => {
    await backend?.dispose()
    await home?.remove()
  })

  function handlers(inputs: ProjectorInput[], raw: unknown[]): Parameters<GatewayBackend['openSession']>[1] {
    return {
      onSnapshot: (snapshot: FollowSnapshot) => {
        inputs.push({ kind: 'snapshot', snapshot })
        raw.push(snapshot)
      },
      onEvent: (event: SessionEvent) => {
        inputs.push({ kind: 'event', event })
        raw.push({ type: 'event', event })
      },
      onStream: (frame: AssistantStreamFrame) => {
        inputs.push({ kind: 'stream', frame })
        raw.push({ type: 'assistant-stream', frame })
      },
    }
  }

  function followed(handle: SessionHandle, inputs: ProjectorInput[], raw: unknown[]): Followed {
    return { handle, inputs, raw, projection: () => projectAll(emptyProjection({ sessionId: handle.sessionId, cwd: home.project }), inputs) }
  }

  async function newSession(options: Partial<NewSession> = {}): Promise<Followed> {
    const inputs: ProjectorInput[] = []
    const raw: unknown[] = []
    const handle = await backend.createSession({ cwd: home.project, mode: 'edit', preset: 'fieldbook', thinking: false, ...options }, handlers(inputs, raw))
    await eventually(() => inputs.length > 0, 10_000, 'the snapshot')
    return followed(handle, inputs, raw)
  }

  /** The dev stack's fake engine answers one request at a time, other worktrees' tests' too: a turn may wait long. */
  async function turnEnds(session: Followed, count = 1, timeoutMs = 90_000): Promise<Conversation> {
    await eventually(() => of(session.projection().conversation, 'summary').length >= count, timeoutMs, `turn ${count} to end`)
    return session.projection().conversation
  }

  it('connects to the agent it started, and claims only what these tests show it doing', async () => {
    await expect(backend.connect()).resolves.toEqual({ dshVersion: '0.2.2-rc.5' })
    expect(backend.capabilities).toEqual({ streaming: true, history: true, steer: true, perSessionMode: true, planReview: true, questions: true, fork: true, compact: false, goals: false, subagents: false, search: true, archive: true, deleteSessions: true, checkpoints: true })
    expect(GATEWAY_CAPABILITIES).toBe(backend.capabilities)
  })

  it("asks the agent for a turn's snapshots, and gives what the turn changed and a file as it was", async () => {
    const session = await newSession()
    const sessionId = session.handle.sessionId
    expect(await backend.checkpointBefore(sessionId, 30_000)).toBe('taken')
    await session.handle.prompt([{ type: 'text', text: `Write it. ${scripted('write', { file_path: 'from-adapter.txt', content: 'adapter\n' })}` }])
    const conversation = await turnEnds(session)
    const turn = of(conversation, 'summary')[0]?.turn ?? -1
    let found: Awaited<ReturnType<typeof backend.turnCheckpoints>> | undefined
    await eventually(async () => {
      found = await backend.turnCheckpoints(conversation.cwd ?? home.project, sessionId)
      return found.turns.some((record) => record.turn === turn && record.state === 'done')
    }, 30_000, 'the checkpoint')
    expect(found?.availability.available).toBe(true)
    expect(found?.turns.find((record) => record.turn === turn)?.files.map((file) => file.path)).toEqual(['from-adapter.txt'])
    expect(await backend.checkpointFile(conversation.cwd ?? home.project, sessionId, turn, 'math.js')).toEqual(Buffer.from('export function add(a, b) {\n  return a + b\n}\n'))
    session.handle.close()
  })

  it('reads a session\'s earlier history in pages, oldest last', async () => {
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: 'Say hello.' }])
    await turnEnds(session)
    await session.handle.prompt([{ type: 'text', text: 'Say hello again.' }])
    await turnEnds(session, 2)
    const all = await session.handle.history()
    // The person's own messages (dsh records its context as messages too, from other sources).
    const typed = (event: SessionEvent): boolean => event.type === 'user/message' && (event.data as { source?: { kind?: string } }).source?.kind === 'user'
    expect(all.events.filter(typed)).toHaveLength(2)
    const second = all.events.find((event) => event.type === 'turn/start' && (event.data as { turn?: number }).turn === 2)
    const before = await session.handle.history(second?.seq)
    expect(before.events.every((event) => event.seq < (second?.seq ?? 0))).toBe(true)
    expect(before.events.filter(typed)).toHaveLength(1)
    session.handle.close()
  })

  it('steers a message into a running turn, at its next step', async () => {
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: `Wait a little. ${scripted('bash', { description: 'Wait', command: 'sleep 3' })}` }])
    await eventually(() => session.projection().activity.runningTool !== undefined, 30_000, 'the command to run')
    await session.handle.prompt([{ type: 'text', text: 'Not that, the other one.' }], { how: 'steer' })
    const conversation = await turnEnds(session)
    expect(of(conversation, 'user').map((user) => [user.text, user.steered])).toEqual([
      [expect.stringContaining('Wait a little.'), false],
      ['Not that, the other one.', true],
    ])
    expect(of(conversation, 'summary')).toHaveLength(1)
    session.handle.close()
  })

  it('refuses a session in a folder the session-folder rule refuses, with its message', async () => {
    const refused = backend.createSession({ cwd: '/tmp', mode: 'edit', preset: 'fieldbook', thinking: false }, handlers([], []))
    await expect(refused).rejects.toBeInstanceOf(FolderRefusedError)
    await expect(refused).rejects.toThrow(/\/tmp is shared with every program/)
  })

  it('creates a session, prompts it, and streams the answer as it is written', async () => {
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: 'Say hello.' }])
    const conversation = await turnEnds(session)
    expect(conversation).toMatchObject({ mode: 'edit', thinking: false, running: false, cwd: home.project })
    const deltas = session.inputs.filter((input) => input.kind === 'stream' && input.frame.type === 'chunk' && input.frame.chunk.type === 'text-delta')
    expect(deltas.length).toBeGreaterThan(1)
    const logOnly = projectAll(emptyProjection({ sessionId: session.handle.sessionId, cwd: home.project }), session.inputs.filter((input) => input.kind !== 'stream'))
    expect(conversation).toEqual(logOnly.conversation)
    expect(of(conversation, 'summary')[0]).toMatchObject({ outcome: 'completed' })
    expect(notices.some((notice) => notice.kind === 'status' && notice.sessionId === session.handle.sessionId && notice.running)).toBe(true)
    expect((await backend.listSessions({ cwd: home.project })).map((row) => row.sessionId)).toContain(session.handle.sessionId)
    session.handle.close()
  })

  it('runs a tool call inside the sandbox without asking', async () => {
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: `Run it. ${scripted('bash', { description: 'Echo', command: 'echo hello-from-a-tool' })}` }])
    const conversation = await turnEnds(session)
    expect(of(conversation, 'tool')).toEqual([expect.objectContaining({ title: '$ echo hello-from-a-tool', state: 'done', output: expect.stringContaining('hello-from-a-tool') })])
    expect(of(conversation, 'approval')).toEqual([])
    session.handle.close()
  })

  it('asks before a command leaves the sandbox, and runs it when allowed once', async () => {
    const session = await newSession()
    decisions.set(session.handle.sessionId, 'allowed-once')
    await session.handle.prompt([{ type: 'text', text: `Run it. ${scripted('bash', { description: 'Echo', command: 'echo allowed-to-run', sandbox_permissions: 'danger-full-access', justification: 'A test asks.' })}` }])
    const conversation = await turnEnds(session)
    const request = approvals.find((approval) => approval.interaction.sessionId === session.handle.sessionId)
    const [tool] = of(conversation, 'tool')
    expect(request?.interaction).toMatchObject({ toolName: 'bash', callId: tool?.callId })
    expect(of(conversation, 'approval')).toEqual([expect.objectContaining({ callId: tool?.callId, state: 'allowed', fullAccess: true, subject: 'echo allowed-to-run', reason: 'A test asks.' })])
    expect(tool).toMatchObject({ state: 'done', output: expect.stringContaining('allowed-to-run') })
    session.handle.close()
  })

  it("draws the agent's questions, answers them with the labels chosen, and declines them", async () => {
    const ask = scripted('ask_user_question', { questions: [{ id: 'q1', question: 'Which framework?', options: [{ label: 'vitest' }, { label: 'jest', description: 'Older.' }] }] })
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: `Ask me. ${ask}` }])
    await eventually(() => questions.some((request) => request.interaction.sessionId === session.handle.sessionId), 30_000, 'the question')
    const request = questions.find((one) => one.interaction.sessionId === session.handle.sessionId) as QuestionRequest
    expect(request.interaction.questions).toEqual([expect.objectContaining({ id: 'q1', question: 'Which framework?', options: [{ label: 'vitest', description: undefined }, { label: 'jest', description: 'Older.' }] })])
    for (const input of [{ kind: 'interaction' as const, interaction: request.interaction }]) session.inputs.push(input)
    // dsh names the call only for a timed wait: the request is joined to the call by the questions it asks.
    expect(of(session.projection().conversation, 'question')).toEqual([expect.objectContaining({ state: 'waiting', answerable: true, callId: expect.any(String) })])
    await request.answer([{ id: 'q1', selected: ['jest'], custom: 'With fake timers.' }])
    const answered = await turnEnds(session)
    expect(of(answered, 'question')).toEqual([expect.objectContaining({ state: 'answered' })])
    // Declined: the agent is told no answer is coming, and the turn goes on to its end.
    const declining = await newSession()
    await declining.handle.prompt([{ type: 'text', text: `Ask me. ${ask}` }])
    await eventually(() => questions.some((one) => one.interaction.sessionId === declining.handle.sessionId), 30_000, 'the second question')
    const second = questions.find((one) => one.interaction.sessionId === declining.handle.sessionId) as QuestionRequest
    await second.decline('The user chose not to answer these questions.')
    expect(of(await turnEnds(declining), 'summary')).toHaveLength(1)
    session.handle.close()
    declining.handle.close()
  })

  it('lets two windows answer one approval: the first answer settles it, and the other window is told it is gone', async () => {
    const other = new GatewayBackend({ paths: home.paths, env: home.env, open: (signal) => openAgent(home.paths, supervisorFor(home), signal) })
    const theirs: ApprovalRequest[] = []
    const gone: string[] = []
    const goneHere: string[] = []
    other.onApproval((request) => theirs.push(request))
    other.onRequestGone((eventId) => gone.push(eventId))
    const forget = backend.onRequestGone((eventId) => goneHere.push(eventId))
    try {
      await other.connect()
      const session = await newSession()
      await session.handle.prompt([{ type: 'text', text: `Run it. ${scripted('bash', { description: 'Echo', command: 'echo answered-once', sandbox_permissions: 'danger-full-access', justification: 'A test asks.' })}` }])
      await eventually(() => theirs.some((request) => request.interaction.sessionId === session.handle.sessionId) && approvals.some((request) => request.interaction.sessionId === session.handle.sessionId), 30_000, 'the approval in both windows')
      const mine = approvals.find((request) => request.interaction.sessionId === session.handle.sessionId) as ApprovalRequest
      const second = theirs.find((request) => request.interaction.sessionId === session.handle.sessionId) as ApprovalRequest
      expect(second.interaction.eventId).toBe(mine.interaction.eventId)
      // The other window answers first; this one is told the request is gone, and dsh never hears this window's answer.
      await second.answer('allowed-once')
      await eventually(() => goneHere.includes(mine.interaction.eventId), 30_000, 'word here that it is gone')
      expect(gone).not.toContain(second.interaction.eventId)
      await mine.answer('rejected')
      const conversation = await turnEnds(session)
      expect(of(conversation, 'approval')).toEqual([expect.objectContaining({ state: 'allowed' })])
      expect(of(conversation, 'tool')[0]?.output).toContain('answered-once')
      session.handle.close()
    } finally {
      forget.dispose()
      await other.dispose()
    }
  })

  it('returns an error to the model when the approval is denied, and the command does not run', async () => {
    const session = await newSession()
    decisions.set(session.handle.sessionId, 'rejected')
    await session.handle.prompt([{ type: 'text', text: `Run it. ${scripted('bash', { description: 'Echo', command: 'echo must-not-run', sandbox_permissions: 'danger-full-access', justification: 'A test asks.' })}` }])
    const conversation = await turnEnds(session)
    expect(of(conversation, 'approval')).toEqual([expect.objectContaining({ state: 'denied' })])
    const [tool] = of(conversation, 'tool')
    expect(tool?.state).toBe('failed')
    expect(tool?.output).not.toContain('\nmust-not-run')
    session.handle.close()
  })

  it("follows what a running command writes, through its job", async () => {
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: `Count. ${scripted('bash', { description: 'Count', command: 'for i in 1 2 3; do echo counted-$i; sleep 1; done' })}` }])
    await eventually(() => session.projection().activity.runningTool?.jobId !== undefined, 30_000, 'the command to run as a job')
    const jobId = session.projection().activity.runningTool?.jobId ?? ''
    const written: string[] = []
    let ended = false
    const follow = await backend.followJob(session.handle.sessionId, jobId, { onOutput: (text) => written.push(text), onEnd: () => (ended = true) })
    await eventually(() => written.join('').includes('counted-3'), 30_000, 'the output')
    expect(written.join('')).toContain('counted-1')
    await eventually(() => ended, 30_000, 'the end of the job')
    follow.dispose()
    await turnEnds(session)
    session.handle.close()
  })

  it('stops a running turn', async () => {
    const session = await newSession()
    await session.handle.prompt([{ type: 'text', text: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 60' })}` }])
    await eventually(() => session.projection().activity.runningTool !== undefined, 30_000, 'the command to run')
    await session.handle.cancel()
    const conversation = await turnEnds(session)
    expect(of(conversation, 'summary')[0]).toMatchObject({ outcome: 'stopped' })
    expect(of(conversation, 'tool')[0]?.state).toBe('cancelled')
    session.handle.close()
  })

  it('starts a session in "Ask before edits", where an edit is refused, and changes it to "Edit this folder"', async () => {
    const session = await newSession({ mode: 'askBeforeEdits' })
    await eventually(() => session.projection().conversation.mode === 'askBeforeEdits', 10_000, 'the mode')
    await session.handle.prompt([{ type: 'text', text: `Edit it. ${scripted('edit', { file_path: 'math.js', old_string: 'return a + b', new_string: 'return b + a' })}` }])
    const conversation = await turnEnds(session)
    expect(of(conversation, 'tool')[0]).toMatchObject({ state: 'failed', output: expect.stringContaining('read-only') })
    await session.handle.setMode('edit')
    await eventually(() => session.projection().conversation.mode === 'edit', 10_000, 'the mode to change')
    session.handle.close()
  })

  it('starts a session thinking when asked, sends that to the server, and turns it off again', async () => {
    const session = await newSession({ thinking: true })
    await eventually(() => session.projection().conversation.thinking, 10_000, 'thinking on')
    await session.handle.prompt([{ type: 'text', text: 'Say hello.' }])
    await turnEnds(session)
    const headers = (): unknown[] => session.inputs.flatMap((input) => (input.kind === 'event' && input.event.type === 'request/header' ? [(input.event.data as { header: { config: unknown } }).header.config] : []))
    expect(headers().at(-1)).toMatchObject({ reasoningEffort: 'high' })
    await session.handle.setThinking(false)
    await eventually(() => !session.projection().conversation.thinking, 10_000, 'thinking off')
    await session.handle.prompt([{ type: 'text', text: 'Say hello again.' }])
    await turnEnds(session, 2)
    expect(headers().at(-1)).not.toHaveProperty('reasoningEffort')
    session.handle.close()
  })

  it('a new session thinks only when asked: none of its requests names a reasoning effort', async () => {
    const session = await newSession({ thinking: false })
    await session.handle.prompt([{ type: 'text', text: 'Say hello.' }])
    await turnEnds(session)
    const configs = session.inputs.flatMap((input) => (input.kind === 'event' && input.event.type === 'request/header' ? [(input.event.data as { header: { config: Record<string, unknown> } }).header.config] : []))
    expect(configs.length).toBeGreaterThan(0)
    for (const config of configs) expect(config['reasoningEffort']).toBeUndefined()
    session.handle.close()
  })

  it('lets another window join an answer being written, and both draw the same conversation', async () => {
    // Another window: a client of its own, its socket open before the answer starts (the dev stack's fake engine
    // writes quickly), following the session on the wire as the adapter does once the answer is under way.
    const other = await openAgent(home.paths, supervisorFor(home))
    const otherEvents = await other.client.openEvents({})
    const raw: unknown[] = []
    let joined: Promise<unknown> | undefined
    const inputs: ProjectorInput[] = []
    const join = (sessionId: string): void => {
      joined ??= other.client.openStream(
        'session/follow',
        { request: { address: { kind: 'session', sessionId }, activate: true, assistantStream: true } },
        { onItem: (value) => raw.push(value) },
      )
    }
    const firstHandlers = handlers(inputs, [])
    let deltas = 0
    const handle = await backend.createSession(
      { cwd: home.project, mode: 'edit', preset: 'fieldbook', thinking: false },
      {
        ...firstHandlers,
        onStream: (frame) => {
          firstHandlers.onStream(frame)
          if (frame.type === 'chunk' && frame.chunk.type === 'text-delta' && (deltas += 1) === 3) join(handle.sessionId)
        },
      },
    )
    const first = followed(handle, inputs, [])
    await first.handle.prompt([{ type: 'text', text: 'Write a long answer.' }])
    const a = await turnEnds(first, 1, 170_000)
    await eventually(() => joined !== undefined, 10_000, 'the other window to follow')
    const theirs = (): ProjectorInput[] => followInputs(raw.map((value) => JSON.stringify(value)).join('\n'))
    const project = (): Conversation => projectAll(emptyProjection({ sessionId: handle.sessionId, cwd: home.project }), theirs()).conversation
    await eventually(() => of(project(), 'summary').length > 0, 30_000, 'the turn to end in the other window')
    const [opening] = theirs()
    expect(opening?.kind === 'snapshot' && (opening.snapshot.activeAttempt?.nextIndex ?? 0) > 0).toBe(true)
    expect(project()).toEqual(a)
    if (process.env['FIELDBOOK_RECORD_FIXTURES'] === '1') {
      const lines = raw.map((value) => withoutTimeZone(JSON.stringify({ type: 'item', streamId: 'follow-1', value }).split(home.project).join('/home/you/project')))
      writeFileSync(new URL('../fixtures/joined-mid-answer.frames.jsonl', import.meta.url), `${lines.join('\n')}\n`)
    }
    ;((await joined) as { close(): void }).close()
    otherEvents.close()
    other.client.close()
    await other.release()
    first.handle.close()
  })
})
