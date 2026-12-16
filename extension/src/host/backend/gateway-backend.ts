// The AgentBackend over dsh's web gateway, at the pinned version: the shared gateway client and its calls, through
// one connection that comes back by itself after the agent restarts or the socket drops.
import { lstat, readdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  archivedSessions,
  archiveSession,
  cancelTurn,
  capGoal,
  changeGoal,
  checkpointBefore,
  createGoal,
  getGoal,
  checkpointFile,
  forgetCheckpoints,
  prepareCheckpoints,
  turnCheckpoints,
  undoPlan,
  undoTurn,
  checkSessionFolder,
  createSession,
  executeCommand,
  followSession,
  forkSession,
  listSessions,
  modelCatalog,
  promptSession,
  renameSession,
  searchSessions,
  selectModel,
  sessionEvents,
  setAgentSubagentLimit,
  unarchiveSession,
  updateQueue,
  answerNetworkQuestion,
  forgetNetworkSite,
  networkSites,
  watchNetworkQuestions,
  dismissNestedGitNotice,
  dismissWindowsCommandsNotice,
  stopOlderWindowsCommands,
  watchNestedGitNotices,
  watchWindowsCommandNotes,
} from '@fieldbook/shared'
import type { CheckpointAvailability, GoalState, NestedGitNotice, OlderCommandsNote, StopOutcome, StoppedCommandsNotice, NetworkMode, NetworkQuestion, SiteAnswer, TurnCheckpoint, UndoOutcome, UndoPlan } from '@fieldbook/shared'
import type { EventChannel, FieldbookPaths, GatewayClient, GatewayStream, OtherInteraction, PathEnvironment, SessionEvent, SessionMatch, SessionNotice, SessionSummary, TurnWindow } from '@fieldbook/shared'
import type { Mode } from '../../shared/model.ts'
import { FolderRefusedError } from './AgentBackend.ts'
import type {
  AgentBackend,
  ApprovalRequest,
  BackendCapabilities,
  Disposable,
  GoalAction,
  GoalKeep,
  NewSession,
  QuestionRequest,
  SessionHandle,
  SessionHandlers,
} from './AgentBackend.ts'
import { AgentConnection } from './connection.ts'
import type { ConnectionState, LiveConnection, OpenedAgent } from './connection.ts'

/** What this adapter does, and its contract tests show it doing against the pinned dsh: no more. */
export const GATEWAY_CAPABILITIES: BackendCapabilities = {
  streaming: true,
  history: true,
  steer: true,
  perSessionMode: true,
  planReview: true,
  questions: true,
  fork: true,
  compact: true,
  goals: true,
  subagents: true,
  search: true,
  archive: true,
  deleteSessions: true,
  checkpoints: true,
}

/**
 * How much history a follow's snapshot and each older page hold: whole turns, at least a screenful of messages, at
 * most a few hundred (a turn longer than that is cut where the messages run out).
 */
export const HISTORY_PAGE: { readonly maxMessages: number; readonly turnWindow: TurnWindow } = { maxMessages: 200, turnWindow: { minMessages: 30, minTurns: 1 } }

/**
 * The shape of dsh's session IDs, which name a session's own folder in its home: `session-<uuid>` for a session, a
 * bare UUID for a subagent's (dsh-subagent names its children so). Nothing else is deleted.
 */
export const SESSION_ID = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** dsh's permission presets for Fieldbook's modes. Plan is read-only with dsh's plan mode on. */
const PERMISSION: Readonly<Record<Mode, string>> = {
  edit: 'workspace-write',
  askBeforeEdits: 'read-only',
  plan: 'read-only',
  fullAccess: 'danger-full-access',
}

export interface GatewayBackendOptions {
  readonly paths: FieldbookPaths
  /** The environment the paths come from: its HOME is the home folder the session-folder rule refuses. */
  readonly env: PathEnvironment
  /** How to open the agent: `openAgent` with this window's supervisor command. */
  readonly open: (signal: AbortSignal) => Promise<OpenedAgent>
  readonly log?: (line: string) => void
  /** Waits between connection attempts, in ms. */
  readonly delays?: readonly number[]
}

export class GatewayBackend implements AgentBackend {
  readonly capabilities = GATEWAY_CAPABILITIES
  readonly #options: GatewayBackendOptions
  readonly #connection: AgentConnection
  readonly #sessionListeners = new Set<(change: SessionNotice) => void>()
  readonly #approvalListeners = new Set<(request: ApprovalRequest) => void>()
  readonly #questionListeners = new Set<(request: QuestionRequest) => void>()
  readonly #otherListeners = new Set<(request: OtherInteraction) => void>()
  readonly #goneListeners = new Set<(eventId: string) => void>()
  /** Requests delivered on the current `$events` stream and not yet gone. */
  readonly #pending = new Set<string>()
  readonly #followers = new Set<Follower>()
  /** Who follows the network proxy's questions, and the last ones, for a listener that comes later. */
  readonly #siteListeners = new Set<(questions: readonly NetworkQuestion[], mode: NetworkMode) => void>()
  #siteQuestions: { readonly questions: readonly NetworkQuestion[]; readonly mode: NetworkMode } = { questions: [], mode: 'off' }
  #stopSites: (() => void) | undefined
  /** Who follows the notices of a `.git` moved aside, and the last ones, for a listener that comes later. */
  readonly #nestedGitListeners = new Set<(notices: readonly NestedGitNotice[]) => void>()
  #nestedGit: readonly NestedGitNotice[] = []
  readonly #windowsCommandsListeners = new Set<(state: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }) => void>()
  #windowsCommands: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] } = { older: [], stopped: [] }
  #stopWindowsCommands: (() => void) | undefined
  #stopNestedGit: (() => void) | undefined

  constructor(options: GatewayBackendOptions) {
    this.#options = options
    this.#connection = new AgentConnection({
      open: options.open,
      log: options.log,
      delays: options.delays,
      events: {
        onNotice: (notice) => {
          for (const listener of [...this.#sessionListeners]) listener(notice)
        },
        onInteraction: (interaction, channel) => {
          this.#pending.add(interaction.eventId)
          if (interaction.kind === 'approval') {
            const request: ApprovalRequest = { interaction, answer: (decision) => channel.answerApproval(interaction.eventId, decision) }
            for (const listener of [...this.#approvalListeners]) listener(request)
          } else if (interaction.kind === 'questions') {
            const request: QuestionRequest = {
              interaction,
              answer: (answers) => channel.answerQuestions(interaction.eventId, answers),
              decline: (message) => channel.decline(interaction.eventId, message),
              dismiss: () => channel.dismiss(interaction.eventId),
            }
            for (const listener of [...this.#questionListeners]) listener(request)
          } else {
            for (const listener of [...this.#otherListeners]) listener(interaction)
          }
        },
        onCancel: (eventId) => this.#gone(eventId),
      },
      onReady: (live, again) => {
        if (!again) return
        // What the old event stream delivered is void: dsh delivers what still waits to the new one.
        for (const eventId of [...this.#pending]) this.#gone(eventId)
        for (const follower of this.#followers) follower.restart(live.client)
      },
    })
  }

  get state(): ConnectionState {
    return this.#connection.state
  }

  onState(listener: (state: ConnectionState) => void): Disposable {
    return { dispose: this.#connection.onState(listener) }
  }

  async connect(): Promise<{ dshVersion: string | undefined }> {
    await this.#connection.start()
    const state = this.#connection.state
    return { dshVersion: state.kind === 'ready' ? state.dshVersion : undefined }
  }

  retry(): void {
    this.#connection.retryNow()
  }

  async listSessions(filter: { readonly cwd?: string } = {}): Promise<SessionSummary[]> {
    const all = await this.#call((client) => listSessions(client))
    return filter.cwd === undefined ? all : all.filter((session) => session.cwd === filter.cwd)
  }

  onSessionsChanged(listener: (change: SessionNotice) => void): Disposable {
    return subscribe(this.#sessionListeners, listener)
  }

  archivedSessions(): Promise<readonly string[]> {
    return this.#call((client) => archivedSessions(client))
  }

  async setArchived(sessionId: string, archived: boolean, options: { readonly stopActivity?: boolean } = {}): Promise<void> {
    if (archived) await this.#call((client) => archiveSession(client, sessionId, { stopActivity: options.stopActivity === true }))
    else await this.#call((client) => unarchiveSession(client, sessionId))
  }

  searchSessions(query: string): Promise<{ readonly matches: readonly SessionMatch[]; readonly hasMore: boolean }> {
    return this.#call((client) => searchSessions(client, query))
  }

  async renameSession(sessionId: string, title: string): Promise<string> {
    return (await this.#call((client) => renameSession(client, sessionId, title))).title
  }

  async forkSession(sessionId: string, atSeq?: number): Promise<string> {
    return (await this.#call((client) => forkSession(client, sessionId, atSeq))).sessionId
  }

  async readHistory(sessionId: string): Promise<readonly SessionEvent[]> {
    const pages: (readonly SessionEvent[])[] = []
    let before: number | undefined
    // Pinned to the end the first page read, so that what happens meanwhile does not shift the pages.
    let through: number | undefined
    for (;;) {
      const page = await this.#call((client) => sessionEvents(client, sessionId, { maxMessages: 500, ...(before === undefined ? {} : { beforeSeq: before }), ...(through === undefined ? {} : { throughSeq: through }) }))
      through ??= page.cursor
      pages.unshift(page.events)
      const oldest = page.events[0]?.seq
      if (!page.hasMore || oldest === undefined || oldest === before) break
      before = oldest
    }
    return pages.flat()
  }

  async deleteSessionFiles(sessionId: string): Promise<boolean> {
    // Only what is named as dsh names a session's, found where dsh keeps them: its folder,
    // `<dsh home>/sessions/<folder>/<id>`, and its projection cache, `<dsh home>/storages/session_projcache/sessions/
    // <id>.json` (which holds its words too); none of them reached through a link. Nothing a page or a session's own
    // words name.
    if (!SESSION_ID.test(sessionId)) throw new Error(`"${sessionId.slice(0, 80)}" is not the name of one of dsh's sessions.`)
    let found = await removeFile(join(this.#options.paths.dshHome, 'storages', 'session_projcache', 'sessions'), `${sessionId}.json`)
    const sessions = join(this.#options.paths.dshHome, 'sessions')
    let folders: string[]
    try {
      if (!(await lstat(sessions)).isDirectory()) return false
      folders = await readdir(sessions)
    } catch {
      return false
    }
    for (const folder of folders) {
      const parent = join(sessions, folder)
      const target = join(parent, sessionId)
      try {
        if (!(await lstat(parent)).isDirectory() || !(await lstat(target)).isDirectory()) continue
      } catch {
        continue
      }
      await rm(target, { recursive: true, force: true })
      found = true
    }
    return found
  }

  async checkpointBefore(sessionId: string, timeoutMs: number): Promise<string> {
    try {
      const answer = await checkpointBefore(this.#options.paths, sessionId, timeoutMs)
      if (answer.state === 'failed') this.#options.log?.(`The snapshot before the turn was not taken: ${answer.message ?? answer.problem ?? 'no reason given'}`)
      return answer.state
    } catch (error) {
      // The agent did not answer in time (a first snapshot of a large folder, say): the turn goes on, and is marked
      // late if the snapshot finishes after its first tool call.
      this.#options.log?.(`The snapshot before the turn did not come in time: ${error instanceof Error ? error.message : String(error)}`)
      return 'timeout'
    }
  }

  async prepareCheckpoints(folder: string): Promise<'ready' | 'preparing' | 'off'> {
    try {
      const answer = await prepareCheckpoints(this.#options.paths, folder)
      return 'state' in answer ? answer.state : 'off'
    } catch (error) {
      this.#options.log?.(`Checkpoints could not be prepared: ${error instanceof Error ? error.message : String(error)}`)
      return 'off'
    }
  }

  turnCheckpoints(folder: string, sessionId: string): Promise<{ availability: CheckpointAvailability; turns: TurnCheckpoint[] }> {
    return turnCheckpoints(this.#options.paths, folder, sessionId)
  }

  async checkpointFile(folder: string, sessionId: string, turn: number, path: string): Promise<Uint8Array | undefined> {
    return checkpointFile(this.#options.paths, folder, sessionId, turn, 'before', path)
  }

  undoPlan(folder: string, sessionId: string, turn: number): Promise<UndoPlan> {
    return undoPlan(this.#options.paths, folder, sessionId, turn)
  }

  undoTurn(folder: string, sessionId: string, turn: number, token: string, extra: readonly string[]): Promise<UndoOutcome> {
    return undoTurn(this.#options.paths, folder, sessionId, turn, token, extra)
  }

  async forgetCheckpoints(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length > 0) await forgetCheckpoints(this.#options.paths, sessionIds)
  }

  async createSession(options: NewSession, handlers: SessionHandlers): Promise<SessionHandle> {
    // The session-folder rule, on the folder as the kernel finds it (links followed): a session in the home folder,
    // a system folder, /tmp, or one of Fieldbook's own could rewrite what keeps the agent in check.
    let folder: string
    try {
      folder = await realpath(options.cwd)
    } catch {
      throw new FolderRefusedError(`Fieldbook cannot open a session in ${JSON.stringify(options.cwd)}: the folder cannot be found.`)
    }
    const check = checkSessionFolder(folder, this.#options.paths, this.#options.env)
    if (!check.ok) throw new FolderRefusedError(check.message)
    const { sessionId } = await this.#call((client) => createSession(client, { cwd: folder, agentPreset: options.preset }))
    const handle = await this.openSession(sessionId, handlers)
    // A new session starts in "Edit this folder" with thinking off: change only what differs.
    if (options.mode !== 'edit') await handle.setMode(options.mode)
    if (options.thinking) await handle.setThinking(true)
    return handle
  }

  async openSession(sessionId: string, handlers: SessionHandlers): Promise<SessionHandle> {
    const follower = new Follower(sessionId, handlers, this.#options.log)
    this.#followers.add(follower)
    const client = this.#client()
    try {
      await follower.start(client)
    } catch (error) {
      this.#followers.delete(follower)
      this.#connection.report(error)
      throw error
    }
    const call = <T>(work: (client: GatewayClient) => Promise<T>): Promise<T> => this.#call(work)
    const command = async (line: string): Promise<string> => {
      const outcome = await call((client) => executeCommand(client, sessionId, line))
      if (outcome.kind !== 'success') throw new Error(outcome.text ?? `dsh did not run ${line.split(' ', 1)[0] ?? 'the command'}.`)
      return outcome.text ?? ''
    }
    return {
      sessionId,
      history: async (beforeSeq) => {
        const page = await call((client) => sessionEvents(client, sessionId, beforeSeq === undefined ? HISTORY_PAGE : { beforeSeq, ...HISTORY_PAGE }))
        return { events: page.events, more: page.hasMore }
      },
      prompt: async (content, options) => {
        await call((client) => promptSession(client, { sessionId, content, mode: options?.how ?? 'queue' }))
      },
      cancel: () => call((client) => cancelTurn(client, sessionId)),
      setMode: async (mode) => {
        await command(`/permission ${PERMISSION[mode]}`)
        if (mode === 'plan' && !follower.planActive) await command('/plan')
        if (mode !== 'plan' && follower.planActive) await command('/plan off')
      },
      setThinking: async (on) => {
        const catalog = await call((client) => modelCatalog(client))
        const model = catalog.default?.model
        if (model === undefined) throw new Error('The agent has no model to choose: its configuration names none.')
        await call((client) => selectModel(client, { sessionId, model, thinking: on, ...(catalog.default === undefined ? {} : { provider: catalog.default.provider }) }))
      },
      // dsh's goal service itself, not its `/goal` command: only the service takes a goal's own round limit.
      goal: async (action: GoalAction) => {
        switch (action.kind) {
          case 'create':
            await call((client) => createGoal(client, sessionId, { objective: action.objective, maxGoalRounds: action.maxRounds }))
            return
          case 'cap':
            await call((client) => capGoal(client, sessionId, action.ref, action.maxRounds))
            return
          default:
            await call((client) => changeGoal(client, sessionId, action.kind, action.ref))
        }
      },
      goalState: () => call((client) => getGoal(client, sessionId)),
      rename: async (title) => {
        await call((client) => renameSession(client, sessionId, title))
      },
      fork: async (atSeq) => (await call((client) => forkSession(client, sessionId, atSeq))).sessionId,
      compact: () => command('/compact'),
      updateQueue: (itemId, action) => call((client) => updateQueue(client, sessionId, itemId, action)),
      close: () => {
        this.#followers.delete(follower)
        follower.close()
      },
    }
  }

  onApproval(listener: (request: ApprovalRequest) => void): Disposable {
    return subscribe(this.#approvalListeners, listener)
  }

  onQuestion(listener: (request: QuestionRequest) => void): Disposable {
    return subscribe(this.#questionListeners, listener)
  }

  onOtherRequest(listener: (request: OtherInteraction) => void): Disposable {
    return subscribe(this.#otherListeners, listener)
  }

  onRequestGone(listener: (eventId: string) => void): Disposable {
    return subscribe(this.#goneListeners, listener)
  }

  async setSubagentLimit(limit: { readonly depth: 0 | 1; readonly atOnce: number }): Promise<void> {
    // Through the supervisor, never by a settings write of this window's own: the supervisor checks dsh's files
    // around every setting it writes.
    await setAgentSubagentLimit(this.#options.paths, limit)
  }

  sessionGoal(sessionId: string): Promise<GoalState | undefined> {
    return this.#call((client) => getGoal(client, sessionId))
  }

  async changeSessionGoal(sessionId: string, action: GoalKeep): Promise<void> {
    if (action.kind === 'cap') await this.#call((client) => capGoal(client, sessionId, action.ref, action.maxRounds))
    else await this.#call((client) => changeGoal(client, sessionId, 'pause', action.ref))
  }

  async leaveFullAccess(sessionId: string): Promise<void> {
    const outcome = await this.#call((client) => executeCommand(client, sessionId, `/permission ${PERMISSION.edit}`))
    if (outcome.kind !== 'success') throw new Error(outcome.text ?? 'dsh did not change the permission of the session.')
  }

  async followJob(sessionId: string, jobId: string, listener: { onOutput(text: string): void; onEnd(): void }): Promise<Disposable> {
    // dsh's job stream: an `opened` frame, `output` batches as the command writes, a `status` once it has settled.
    const stream = await this.#client().openStream(
      'job/follow',
      { request: { sessionId, jobId } },
      {
        onItem: (frame) => {
          if (typeof frame !== 'object' || frame === null) return
          const { type, chunks } = frame as { type?: unknown; chunks?: unknown }
          if (type === 'output' && Array.isArray(chunks)) {
            const text = chunks.map((chunk) => (typeof chunk === 'object' && chunk !== null && typeof (chunk as { text?: unknown }).text === 'string' ? (chunk as { text: string }).text : '')).join('')
            if (text !== '') listener.onOutput(text)
          } else if (type === 'status') {
            listener.onEnd()
          }
        },
        onEnd: () => listener.onEnd(),
        onError: () => listener.onEnd(),
      },
    )
    return { dispose: () => stream.close() }
  }

  onSiteQuestions(listener: (questions: readonly NetworkQuestion[], mode: NetworkMode) => void): Disposable {
    this.#siteListeners.add(listener)
    // Followed from the first listener on, a long poll on the agent's control socket after another.
    this.#stopSites ??= watchNetworkQuestions(this.#options.paths, {
      onQuestions: (questions, mode) => {
        this.#siteQuestions = { questions, mode }
        for (const each of [...this.#siteListeners]) each(questions, mode)
      },
    })
    if (this.#siteQuestions.questions.length > 0) listener(this.#siteQuestions.questions, this.#siteQuestions.mode)
    return {
      dispose: () => {
        this.#siteListeners.delete(listener)
        if (this.#siteListeners.size === 0) this.#stopWatchingSites()
      },
    }
  }

  async answerSiteQuestion(id: string, allow: boolean): Promise<'allowed' | 'denied' | 'gone'> {
    // A window's answer is always kept: never left to another client ('waiting' comes only of a no for this once).
    const outcome = await answerNetworkQuestion(this.#options.paths, id, allow)
    return outcome === 'waiting' ? 'gone' : outcome
  }

  sessionSites(sessionId: string): Promise<readonly SiteAnswer[]> {
    return networkSites(this.#options.paths, sessionId)
  }

  forgetSite(sessionId: string, site: { readonly host: string; readonly port: number }): Promise<'forgotten' | 'gone'> {
    return forgetNetworkSite(this.#options.paths, sessionId, site)
  }

  onNestedGit(listener: (notices: readonly NestedGitNotice[]) => void): Disposable {
    this.#nestedGitListeners.add(listener)
    // Followed from the first listener on, a long poll on the agent's control socket after another.
    this.#stopNestedGit ??= watchNestedGitNotices(this.#options.paths, {
      onNotices: (notices) => {
        this.#nestedGit = notices
        for (const each of [...this.#nestedGitListeners]) each(notices)
      },
    })
    if (this.#nestedGit.length > 0) listener(this.#nestedGit)
    return {
      dispose: () => {
        this.#nestedGitListeners.delete(listener)
        if (this.#nestedGitListeners.size === 0) this.#stopWatchingNestedGit()
      },
    }
  }

  async dismissNestedGit(id: string): Promise<void> {
    await dismissNestedGitNotice(this.#options.paths, id)
  }

  onWindowsCommands(listener: (state: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }) => void): Disposable {
    this.#windowsCommandsListeners.add(listener)
    // Followed from the first listener on, on Windows only (elsewhere there is nothing to say), as the `.git` notices.
    if (process.platform === 'win32') this.#stopWindowsCommands ??= watchWindowsCommandNotes(this.#options.paths, {
      onChange: (state) => {
        this.#windowsCommands = state
        for (const each of [...this.#windowsCommandsListeners]) each(state)
      },
    })
    if (this.#windowsCommands.older.length > 0 || this.#windowsCommands.stopped.length > 0) listener(this.#windowsCommands)
    return {
      dispose: () => {
        this.#windowsCommandsListeners.delete(listener)
        if (this.#windowsCommandsListeners.size === 0) {
          this.#stopWindowsCommands?.()
          this.#stopWindowsCommands = undefined
          this.#windowsCommands = { older: [], stopped: [] }
        }
      },
    }
  }

  stopOlderCommands(folder: string, ids?: readonly string[]): Promise<StopOutcome> {
    return stopOlderWindowsCommands(this.#options.paths, folder, ids)
  }

  async dismissWindowsCommands(id: string): Promise<void> {
    await dismissWindowsCommandsNotice(this.#options.paths, id)
  }

  #stopWatchingNestedGit(): void {
    this.#stopNestedGit?.()
    this.#stopNestedGit = undefined
    this.#nestedGit = []
  }

  #stopWatchingSites(): void {
    this.#stopSites?.()
    this.#stopSites = undefined
    this.#siteQuestions = { questions: [], mode: 'off' }
  }

  async dispose(): Promise<void> {
    this.#siteListeners.clear()
    this.#stopWatchingSites()
    this.#nestedGitListeners.clear()
    this.#stopWatchingNestedGit()
    this.#windowsCommandsListeners.clear()
    this.#stopWindowsCommands?.()
    this.#stopWindowsCommands = undefined
    for (const follower of this.#followers) follower.close()
    this.#followers.clear()
    await this.#connection.dispose()
  }

  /** The connection's event channel, while there is one. For tests and diagnostics. */
  get events(): EventChannel | undefined {
    return this.#connection.live?.events
  }

  #gone(eventId: string): void {
    if (!this.#pending.delete(eventId)) return
    for (const listener of [...this.#goneListeners]) listener(eventId)
  }

  #client(): GatewayClient {
    const live: LiveConnection | undefined = this.#connection.live
    if (live === undefined) throw new Error(this.#notConnected())
    return live.client
  }

  #notConnected(): string {
    const state = this.#connection.state
    switch (state.kind) {
      case 'failed':
        return state.message
      case 'reconnecting':
        return `Fieldbook is not connected to its agent just now (${state.message}). It is trying again.`
      default:
        return 'Fieldbook is not connected to its agent yet.'
    }
  }

  /** One call on the connection; a failure that means the connection is gone makes it connect again. */
  async #call<T>(work: (client: GatewayClient) => Promise<T>): Promise<T> {
    try {
      return await work(this.#client())
    } catch (error) {
      this.#connection.report(error)
      throw error
    }
  }
}

/** One session's follow stream, opened again on each new connection. */
class Follower {
  readonly sessionId: string
  readonly #handlers: SessionHandlers
  readonly #log: ((line: string) => void) | undefined
  #stream: GatewayStream | undefined
  #closed = false
  /** Plan mode, as the session's log last said. */
  planActive = false

  constructor(sessionId: string, handlers: SessionHandlers, log: ((line: string) => void) | undefined) {
    this.sessionId = sessionId
    this.#handlers = handlers
    this.#log = log
  }

  async start(client: GatewayClient): Promise<void> {
    this.#stream = await followSession(
      client,
      this.sessionId,
      {
        onFrame: (frame) => {
          if (this.#closed) return
          switch (frame.type) {
            case 'snapshot': {
              // dsh's summary says whether plan mode is on, when the events shown begin after it was switched.
              const plan = frame.projections['plan']
              if (typeof plan === 'object' && plan !== null && typeof (plan as { active?: unknown }).active === 'boolean') this.planActive = (plan as { active: boolean }).active
              for (const event of frame.events) this.#note(event.type, event.data)
              this.#handlers.onSnapshot(frame)
              return
            }
            case 'event':
              this.#note(frame.event.type, frame.event.data)
              this.#handlers.onEvent(frame.event)
              return
            case 'assistant-stream':
              this.#handlers.onStream(frame.frame)
              return
            case 'unknown':
              return
          }
        },
        onError: (error) => {
          // A lost socket is the connection's to handle: it follows again once it is back.
          if (error.code !== 'client/disconnected') this.#log?.(`Following ${this.sessionId} stopped: ${error.message}`)
        },
      },
      // The snapshot begins where a turn does: a turn that ran while no window watched is drawn whole when it opens.
      HISTORY_PAGE,
    )
  }

  restart(client: GatewayClient): void {
    if (this.#closed) return
    this.#stream?.close()
    this.start(client).catch((error: unknown) => {
      this.#log?.(`Could not follow ${this.sessionId} again: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  close(): void {
    this.#closed = true
    this.#stream?.close()
  }

  #note(type: string, data: unknown): void {
    if (type === 'plan/mode' && typeof data === 'object' && data !== null) this.planActive = (data as { active?: unknown }).active === true
  }
}

/** Remove a plain file of a folder, neither of them a link: whether there was one. */
async function removeFile(folder: string, name: string): Promise<boolean> {
  try {
    if (!(await lstat(folder)).isDirectory() || !(await lstat(join(folder, name))).isFile()) return false
  } catch {
    return false
  }
  await rm(join(folder, name), { force: true })
  return true
}

function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): Disposable {
  listeners.add(listener)
  return { dispose: () => listeners.delete(listener) }
}
