import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { agentStatus, findOrStartAgent } from '../../src/agent/client.ts'
import { agentFiles } from '../../src/agent/files.ts'
import type { AgentConnection } from '../../src/agent/client.ts'
import {
  archiveSession,
  cancelTurn,
  createSession,
  describeSettings,
  executeCommand,
  followSession,
  forkSession,
  listAgentPresets,
  listSessions,
  modelCatalog,
  promptSession,
  renameSession,
  selectModel,
  sessionEvents,
  sessionState,
  setSubagentLimit,
  updateQueue,
  waitForSession,
} from '../../src/gateway/api.ts'
import { GatewayClient } from '../../src/gateway/client.ts'
import type { EventChannel } from '../../src/gateway/client.ts'
import type { FollowFrame, Interaction, SessionEvent, SessionNotice } from '../../src/gateway/wire.ts'
import { assistantTextOf, toolCallOf, turnEndOf } from '../../src/gateway/wire.ts'
import { ALL_PRESET_IDS } from '../../src/presets.ts'
import { eventually, integrationSettings, makeHome, scripted, supervisorFor } from './helpers.ts'
import type { TestHome } from './helpers.ts'

// Each test starts or drives dsh, which takes seconds; on a busy machine, more.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()
const MODEL = 'qwen3.8-flash-next'

describe.skipIf(settings === undefined)("the gateway's calls, against the pinned dsh", () => {
  let home: TestHome
  let agent: AgentConnection
  let gw: GatewayClient
  let events: EventChannel
  /** What to answer to approvals, by session. */
  const decisions = new Map<string, 'allowed-once' | 'rejected'>()
  const interactions: Interaction[] = []
  const notices: SessionNotice[] = []

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    // With the watch of dsh's home as it is: choosing a session's model makes dsh write its record of the default model
    // into its profile's patch layer, which the check passes when it names the configured model.
    agent = await findOrStartAgent(home.paths, { supervisor: supervisorFor(home), client: 'cli' })
    gw = await GatewayClient.signIn(agent.launchUrl)
    events = await gw.openEvents({
      onNotice: (notice) => notices.push(notice),
      onInteraction: (interaction, channel) => {
        interactions.push(interaction)
        const decision = decisions.get(interaction.sessionId)
        if (interaction.kind === 'approval' && decision !== undefined) void channel.answerApproval(interaction.eventId, decision)
      },
    })
  })

  afterAll(async () => {
    events?.close()
    gw?.close()
    await agent?.dispose()
    await home?.remove()
  })

  /** A session and its follow, recording every frame. */
  async function followed(): Promise<{ sessionId: string; frames: FollowFrame[]; close: () => void }> {
    const { sessionId } = await createSession(gw, { cwd: home.project })
    const frames: FollowFrame[] = []
    const stream = await followSession(gw, sessionId, { onFrame: (frame) => frames.push(frame) })
    await eventually(() => frames.length > 0, 10_000, 'the snapshot')
    return { sessionId, frames, close: () => stream.close() }
  }

  const eventsIn = (frames: readonly FollowFrame[]): SessionEvent[] => frames.flatMap((frame) => (frame.type === 'event' ? [frame.event] : []))
  const turnEnds = (frames: readonly FollowFrame[]): string[] => eventsIn(frames).flatMap((event) => turnEndOf(event)?.kind ?? [])

  it('creates a session, prompts it, and follows the answer to the end of the turn', async () => {
    const session = await followed()
    expect(session.frames[0]?.type).toBe('snapshot')
    await promptSession(gw, { sessionId: session.sessionId, content: 'Say hello.' })
    await eventually(() => turnEnds(session.frames).length === 1, 60_000, 'the turn to end')
    expect(turnEnds(session.frames)).toEqual(['completed'])
    const streamed = session.frames
      .flatMap((frame) => (frame.type === 'assistant-stream' && frame.frame.type === 'chunk' && frame.frame.chunk.type === 'text-delta' ? [frame.frame.chunk.text] : []))
      .join('')
    const committed = eventsIn(session.frames).flatMap((event) => assistantTextOf(event) ?? [])
    expect(streamed.length).toBeGreaterThan(0)
    expect(committed.join('')).toBe(streamed)
    expect(notices.some((notice) => notice.kind === 'status' && notice.sessionId === session.sessionId && notice.running)).toBe(true)
    session.close()
  })

  it('raises an approval for a tool call that asks to leave the sandbox, and runs it when allowed', async () => {
    const session = await followed()
    decisions.set(session.sessionId, 'allowed-once')
    const call = scripted('bash', { description: 'Echo', command: 'echo allowed-to-run', sandbox_permissions: 'danger-full-access', justification: 'A test asks.' })
    await promptSession(gw, { sessionId: session.sessionId, content: `Run it. ${call}` })
    await eventually(() => turnEnds(session.frames).length === 1, 60_000, 'the turn to end')
    const asked = interactions.find((interaction) => interaction.sessionId === session.sessionId)
    expect(asked).toMatchObject({ kind: 'approval', toolName: 'bash', reason: expect.stringContaining('A test asks.') })
    const toolCall = eventsIn(session.frames).map(toolCallOf).find((found) => found !== undefined)
    expect(asked?.kind === 'approval' && asked.callId).toBe(toolCall?.callId)
    const results = eventsIn(session.frames).filter((event) => event.type === 'tool/result')
    expect(JSON.stringify(results)).toContain('allowed-to-run')
    session.close()
  })

  it('returns an error to the model when the approval is refused', async () => {
    const session = await followed()
    decisions.set(session.sessionId, 'rejected')
    const call = scripted('bash', { description: 'Echo', command: 'echo must-not-run', sandbox_permissions: 'danger-full-access', justification: 'A test asks.' })
    await promptSession(gw, { sessionId: session.sessionId, content: `Run it. ${call}` })
    await eventually(() => turnEnds(session.frames).length === 1, 60_000, 'the turn to end')
    const result = eventsIn(session.frames).find((event) => event.type === 'tool/result')
    expect((result?.data as { message?: { isError?: boolean } }).message?.isError).toBe(true)
    expect(eventsIn(session.frames).filter((event) => event.type === 'approval/decided').map((event) => (event.data as { outcome: string }).outcome)).toEqual(['rejected'])
    session.close()
  })

  it("runs no tool in a session made through dsh's own API in a folder Fieldbook refuses: one that holds Fieldbook's folders", async () => {
    // As dsh's own web page makes one, without asking Fieldbook: the guard asks the supervisor before each tool call.
    const { sessionId } = await createSession(gw, { cwd: home.root })
    const frames: FollowFrame[] = []
    const stream = await followSession(gw, sessionId, { onFrame: (frame) => frames.push(frame) })
    await eventually(() => frames.length > 0, 10_000, 'the snapshot')
    const marker = join(home.root, 'must-not-exist')
    await promptSession(gw, { sessionId, content: `Run it. ${scripted('bash', { description: 'Touch', command: `touch ${marker}` })}` })
    await eventually(() => turnEnds(frames).length === 1, 60_000, 'the turn to end')
    const result = eventsIn(frames).find((event) => event.type === 'tool/result')
    expect((result?.data as { message?: { isError?: boolean } }).message?.isError).toBe(true)
    expect(JSON.stringify(result)).toContain('No tool runs in this session')
    expect(JSON.stringify(result)).toContain("holds Fieldbook's own")
    expect(existsSync(marker)).toBe(false)
    stream.close()
  })

  it('cancels a running turn', async () => {
    const session = await followed()
    await promptSession(gw, { sessionId: session.sessionId, content: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 60' })}` })
    await eventually(() => eventsIn(session.frames).some((event) => event.type === 'tool/call'), 30_000, 'the tool call')
    await cancelTurn(gw, session.sessionId)
    await eventually(() => turnEnds(session.frames).length === 1, 30_000, 'the turn to end')
    expect(turnEnds(session.frames)).toEqual(['aborted'])
    expect((await sessionState(gw, session.sessionId)).running).toBe(false)
    session.close()
  })

  it('queues a prompt for its own turn, steers another into the running turn, and edits and removes queued ones', async () => {
    const session = await followed()
    await promptSession(gw, { sessionId: session.sessionId, content: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 4' })}` })
    await eventually(() => eventsIn(session.frames).some((event) => event.type === 'tool/call'), 30_000, 'the tool call')
    await promptSession(gw, { sessionId: session.sessionId, content: 'Queued, to be edited.', mode: 'queue' })
    await promptSession(gw, { sessionId: session.sessionId, content: 'Queued, to be removed.', mode: 'queue' })
    await promptSession(gw, { sessionId: session.sessionId, content: 'Steered into the turn.', mode: 'steer' })
    const state = await sessionState(gw, session.sessionId)
    expect(state.running).toBe(true)
    expect(state.queue?.map((item) => item.placement)).toEqual(['queued', 'queued', 'steering'])
    const [toEdit, toRemove] = state.queue ?? []
    await updateQueue(gw, session.sessionId, toEdit?.id ?? '', { kind: 'edit', content: [{ type: 'text', text: 'Queued, edited.' }] })
    await updateQueue(gw, session.sessionId, toRemove?.id ?? '', { kind: 'remove' })
    const after = await sessionState(gw, session.sessionId)
    expect(after.queue?.map((item) => [item.placement, JSON.stringify(item.content)])).toEqual([
      ['queued', JSON.stringify([{ type: 'text', text: 'Queued, edited.' }])],
      ['steering', JSON.stringify([{ type: 'text', text: 'Steered into the turn.' }])],
    ])
    await eventually(() => turnEnds(session.frames).length === 2, 60_000, 'both turns to end')
    const typed = eventsIn(session.frames)
      .filter((event) => event.type === 'user/message' && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
      .map((event) => JSON.stringify((event.data as { content: unknown }).content))
    expect(typed).toEqual(
      ['Wait. ', 'Steered into the turn.', 'Queued, edited.'].map((start) => expect.stringContaining(start) as unknown as string),
    )
    session.close()
  })

  it('reads state, waits, pages history, renames, forks and chooses thinking', async () => {
    const session = await followed()
    await promptSession(gw, { sessionId: session.sessionId, content: 'Say hello.' })
    const waited = await waitForSession(gw, { sessionId: session.sessionId, timeoutMs: 30_000 })
    expect(['idle', 'timeout']).toContain(waited.reason)
    await eventually(async () => !(await sessionState(gw, session.sessionId)).running, 30_000, 'the turn to end')
    const state = await sessionState(gw, session.sessionId)
    expect(state).toMatchObject({ running: false, active: true, queue: [], pendingInput: [] })

    const newest = await sessionEvents(gw, session.sessionId, { maxMessages: 1 })
    expect(newest.events.length).toBeGreaterThan(0)
    expect(newest.cursor).toBe(state.cursor)
    const oldest = newest.events[0]?.seq ?? 0
    const older = await sessionEvents(gw, session.sessionId, { beforeSeq: oldest, maxMessages: 50 })
    expect(older.events.every((event) => event.seq < oldest)).toBe(true)

    await expect(renameSession(gw, session.sessionId, 'A test session')).resolves.toMatchObject({ title: 'A test session' })
    const listed = (await listSessions(gw)).find((row) => row.sessionId === session.sessionId)
    expect(listed).toMatchObject({ cwd: home.project, title: 'A test session', running: false })

    const fork = await forkSession(gw, session.sessionId)
    expect(fork.sessionId).not.toBe(session.sessionId)
    expect((await listSessions(gw)).some((row) => row.sessionId === fork.sessionId)).toBe(true)

    await expect(selectModel(gw, { sessionId: session.sessionId, model: MODEL, thinking: true })).resolves.toEqual({ provider: 'outcrop', model: MODEL, reasoningEffort: 'high' })
    await expect(selectModel(gw, { sessionId: session.sessionId, model: MODEL, thinking: false })).resolves.toEqual({ provider: 'outcrop', model: MODEL, reasoningEffort: undefined })

    await expect(archiveSession(gw, fork.sessionId)).resolves.toMatchObject({ archivedSessionIds: expect.arrayContaining([fork.sessionId]) })
    session.close()
  })

  it("keeps the agent running when a session's thinking is turned on, and off: dsh's record of the default model passes the check", async () => {
    const before = await agentStatus(home.paths)
    expect(before?.state).toBe('ready')
    const session = await followed()
    await expect(selectModel(gw, { sessionId: session.sessionId, model: MODEL, thinking: true })).resolves.toEqual({ provider: 'outcrop', model: MODEL, reasoningEffort: 'high' })
    await promptSession(gw, { sessionId: session.sessionId, content: 'Say hello.' })
    await eventually(() => turnEnds(session.frames).length === 1, 60_000, 'the turn to end')
    expect(turnEnds(session.frames)).toEqual(['completed'])
    // Off again: dsh writes the default-model row into its profile's patch layer (with thinking on, its write is
    // refused, as Fieldbook's patch sets that row).
    await selectModel(gw, { sessionId: session.sessionId, model: MODEL, thinking: false })
    const profilePatch = join(dirname(home.paths.profilePackageJson), 'cordis.patch.yml')
    await eventually(() => readFileSync(profilePatch, 'utf8').includes('- id: agent-default-model\n'), 10_000, "dsh's record of the default model")
    expect(readFileSync(profilePatch, 'utf8')).toContain(`- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: outcrop\n    model: ${MODEL}\n`)
    // The watch checks a quarter of a second after a change, and again once dsh's write is over when it met dsh's lock file.
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(await agentStatus(home.paths)).toMatchObject({ state: 'ready', dshPid: before?.dshPid })
    // Not because the check did not run: it ran, and passed.
    expect(readFileSync(agentFiles(home.paths).log, 'utf8')).toContain("dsh's home changed while it ran; checked again, and the check passed")
    session.close()
  })

  it('runs commands: a permission mode, plan mode, and one the session does not have', async () => {
    const session = await followed()
    await expect(executeCommand(gw, session.sessionId, '/permission read-only')).resolves.toMatchObject({ kind: 'success', text: 'preset read-only' })
    await eventually(() => eventsIn(session.frames).some((event) => event.type === 'permission/preset'), 10_000, 'the permission event')
    await expect(executeCommand(gw, session.sessionId, '/plan')).resolves.toMatchObject({ kind: 'success' })
    await expect(executeCommand(gw, session.sessionId, '/nosuchcommand')).resolves.toMatchObject({ kind: 'unknown-command' })
    session.close()
  })

  it("offers exactly Fieldbook's presets and provider, and a chat session gets its preset", async () => {
    expect((await listAgentPresets(gw)).map((preset) => preset.id).sort()).toEqual([...ALL_PRESET_IDS].sort())
    const catalog = await modelCatalog(gw)
    expect(catalog.providers.map((provider) => provider.id)).toEqual(['outcrop'])
    expect(catalog.default).toEqual({ provider: 'outcrop', model: MODEL })
    await expect(createSession(gw, { cwd: home.project, agentPreset: 'fieldbook-chat' })).resolves.toMatchObject({ agentPreset: 'fieldbook-chat' })
  })

  it("changes the subagent row's limits while dsh runs", async () => {
    await expect(setSubagentLimit(gw, { depth: 0, atOnce: 0 })).resolves.toEqual({ maxDepth: 0, maxActiveSubagents: 1 })
    await expect(setSubagentLimit(gw, { depth: 1, atOnce: 2 })).resolves.toEqual({ maxDepth: 1, maxActiveSubagents: 2 })
    const subagent = (await describeSettings(gw)).namespaces.find((namespace) => namespace.ns === 'subagent')
    expect(subagent?.value).toEqual({ maxDepth: 1, maxActiveSubagents: 2 })
  })

  it("refuses a call with argument names that are not dsh's", async () => {
    await expect(gw.rpc('session/list', { request: {} })).rejects.toMatchObject({ code: 'gateway/arguments-invalid' })
  })
})
