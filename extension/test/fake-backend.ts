// A stand-in for the agent, for tests of the host and of the extension in VS Code: it answers every message with
// "You said: …", streamed, with the events dsh would record; and can ask for an approval as dsh does.
import type { ApprovalDecision, ApprovalInteraction, AssistantStreamFrame, OtherInteraction, PromptPart, QuestionAnswer, QueueAction, QuestionsInteraction, SessionEvent, SessionNotice, SessionSummary } from '@fieldbook/shared'
import type { AgentBackend, ApprovalRequest, BackendCapabilities, Disposable, NewSession, QuestionRequest, SessionHandle, SessionHandlers } from '../src/host/backend/AgentBackend.ts'
import type { ConnectionState } from '../src/host/backend/connection.ts'
import type { Mode } from '../src/shared/model.ts'

const CAPABILITIES: BackendCapabilities = {
  streaming: true,
  history: true,
  steer: true,
  perSessionMode: true,
  planReview: false,
  questions: true,
  fork: false,
  compact: false,
  goals: false,
  subagents: false,
}

interface FakeSession {
  readonly id: string
  readonly cwd: string
  readonly handlers: SessionHandlers[]
  /** Everything recorded: a follow opened later gets it in its snapshot, as dsh's does. */
  readonly log: SessionEvent[]
  seq: number
  turn: number
  mode: Mode
}

export class FakeBackend implements AgentBackend {
  readonly capabilities = CAPABILITIES
  state: ConnectionState = { kind: 'idle' }
  /** Set before connecting to make the agent fail its checks. */
  failure: { readonly message: string; readonly findings: readonly { readonly code: string; readonly message: string }[] } | undefined
  readonly prompts: { readonly sessionId: string; readonly parts: readonly PromptPart[]; readonly how: string }[] = []
  readonly answers: { readonly eventId: string; readonly decision: ApprovalDecision }[] = []
  /** What questions were answered with, or the message they were declined with. */
  readonly questionAnswers: { readonly eventId: string; readonly answers?: readonly QuestionAnswer[]; readonly declined?: string }[] = []
  /** Every change asked of a waiting message, in order. */
  readonly queueUpdates: { readonly sessionId: string; readonly itemId: string; readonly action: QueueAction }[] = []
  readonly #questionListeners = new Set<(request: QuestionRequest) => void>()
  readonly created: NewSession[] = []
  /** The modes sessions were switched to. */
  readonly modes: Mode[] = []
  /** Each switch of a session's thinking, in order. */
  readonly thinking: boolean[] = []
  retried = 0
  disposed = false
  readonly #sessions = new Map<string, FakeSession>()
  readonly #state = new Set<(state: ConnectionState) => void>()
  readonly #changes = new Set<(change: SessionNotice) => void>()
  readonly #approvals = new Set<(request: ApprovalRequest) => void>()
  readonly #gone = new Set<(eventId: string) => void>()
  /** How each request still waiting is settled, by event ID. */
  readonly #settle = new Map<string, (decision: ApprovalDecision) => void>()
  #next = 1

  onState(listener: (state: ConnectionState) => void): Disposable {
    return subscribe(this.#state, listener)
  }

  setState(state: ConnectionState): void {
    this.state = state
    for (const listener of [...this.#state]) listener(state)
  }

  async connect(): Promise<{ dshVersion: string | undefined }> {
    this.setState(this.failure === undefined ? { kind: 'ready', dshVersion: '0.2.2-rc.5', restarted: false } : { kind: 'failed', message: this.failure.message, findings: this.failure.findings, code: 'failed' })
    return { dshVersion: this.failure === undefined ? '0.2.2-rc.5' : undefined }
  }

  retry(): void {
    this.retried += 1
    this.failure = undefined
    void this.connect()
  }

  async listSessions(filter: { readonly cwd?: string } = {}): Promise<SessionSummary[]> {
    return [...this.#sessions.values()]
      .filter((session) => filter.cwd === undefined || session.cwd === filter.cwd)
      .map((session) => ({ sessionId: session.id, cwd: session.cwd, updatedAt: 0, running: false, blank: false, agentAvailable: true, parentSessionId: undefined, origin: undefined, title: undefined, projections: {} }))
  }

  onSessionsChanged(listener: (change: SessionNotice) => void): Disposable {
    return subscribe(this.#changes, listener)
  }

  async createSession(options: NewSession, handlers: SessionHandlers): Promise<SessionHandle> {
    this.created.push(options)
    const id = `session-fake-${this.#next++}`
    const session: FakeSession = { id, cwd: options.cwd, handlers: [], log: [], seq: 0, turn: 0, mode: options.mode }
    this.#sessions.set(id, session)
    this.#emit(session, 'permission/preset', { preset: presetOf(options.mode) })
    // As dsh does: every client hears of a new session.
    const [summary] = (await this.listSessions()).filter((session) => session.sessionId === id)
    if (summary !== undefined) for (const listener of [...this.#changes]) listener({ kind: 'added', session: summary })
    return this.openSession(id, handlers)
  }

  async openSession(sessionId: string, handlers: SessionHandlers): Promise<SessionHandle> {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.handlers.push(handlers)
    handlers.onSnapshot({
      type: 'snapshot',
      header: { id: sessionId, cwd: session.cwd, createdAt: Date.now(), agentPreset: 'fieldbook', parentSession: undefined, origin: undefined },
      cursor: session.seq - 1,
      events: [...session.log],
      hasMore: false,
      projections: {},
      activeAttempt: undefined,
    })
    return {
      sessionId,
      history: async () => ({ events: [], more: false }),
      prompt: async (parts, options) => {
        this.prompts.push({ sessionId, parts, how: options?.how ?? 'queue' })
        setTimeout(() => this.#answer(session, parts), 5)
      },
      cancel: async () => {
        this.#emit(session, 'turn/end', { turn: session.turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
      },
      setMode: async (mode) => {
        this.modes.push(mode)
        session.mode = mode
        this.#emit(session, 'permission/preset', { preset: presetOf(mode) })
      },
      setThinking: async (on) => {
        this.thinking.push(on)
        this.#emit(session, 'model/selection', { model: 'fake', reasoningEffort: on ? 'high' : 'off' })
      },
      goal: async () => undefined,
      rename: async () => undefined,
      fork: async () => sessionId,
      compact: async () => undefined,
      updateQueue: async (itemId, action) => {
        this.queueUpdates.push({ sessionId, itemId, action })
      },
      close: () => {
        session.handlers.splice(session.handlers.indexOf(handlers), 1)
      },
    }
  }

  /** Something dsh records in a session, as another client might make it happen. */
  record(sessionId: string, type: string, data: unknown): void {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    this.#emit(session, type, data)
  }

  /** dsh asks whether a command may leave the sandbox, in a turn of its own. */
  askApproval(sessionId: string, command: string): string {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.turn += 1
    const callId = `call_fake_${this.#next++}`
    const args = JSON.stringify({ command, description: 'Run it', sandbox_permissions: 'danger-full-access', justification: 'It needs the network.' })
    this.#emit(session, 'turn/start', { turn: session.turn })
    this.#emit(session, 'tool/call', { turn: session.turn, step: 1, callId, name: 'bash', arguments: args })
    const eventId = `event-${this.#next++}`
    this.#emit(session, 'approval/asked', { id: `ap-${eventId}`, toolName: 'bash', callId, reason: 'escalate sandbox to danger-full-access: It needs the network.' })
    const interaction: ApprovalInteraction = { kind: 'approval', eventId, sessionId, toolName: 'bash', callId, reason: 'escalate sandbox to danger-full-access: It needs the network.', displayReason: undefined }
    const turn = session.turn
    // The first answer settles it, from whichever client; a later one is refused, as dsh refuses it.
    this.#settle.set(eventId, (decision) => {
      this.#settle.delete(eventId)
      this.answers.push({ eventId, decision })
      this.#emit(session, 'approval/decided', { id: `ap-${eventId}`, outcome: decision })
      this.#emit(session, 'tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: decision === 'allowed-once' ? 'ran' : 'Error: the user rejected it' }], isError: decision !== 'allowed-once' } })
      this.#emit(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    })
    const request: ApprovalRequest = {
      interaction,
      // As dsh: the client that answers hears nothing back of it; only the others are told it is gone.
      answer: async (decision) => {
        const settle = this.#settle.get(eventId)
        if (settle === undefined) throw new Error('The request was answered already.')
        settle(decision)
      },
    }
    for (const listener of [...this.#approvals]) listener(request)
    return eventId
  }

  /** dsh asks about a call already recorded (`record`): the request only, answered as `askApproval`'s are. */
  askApprovalFor(sessionId: string, callId: string, toolName: string, reason: string): string {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    const eventId = `event-${this.#next++}`
    this.#emit(session, 'approval/asked', { id: `ap-${eventId}`, toolName, callId, reason })
    this.#settle.set(eventId, (decision) => {
      this.#settle.delete(eventId)
      this.answers.push({ eventId, decision })
      this.#emit(session, 'approval/decided', { id: `ap-${eventId}`, outcome: decision })
    })
    const request: ApprovalRequest = {
      interaction: { kind: 'approval', eventId, sessionId, toolName, callId, reason, displayReason: undefined },
      answer: async (decision) => this.#settle.get(eventId)?.(decision),
    }
    for (const listener of [...this.#approvals]) listener(request)
    return eventId
  }

  /** Another client (a second window) answers a request first: this one is told it is gone, as dsh tells it. */
  answerElsewhere(eventId: string, decision: ApprovalDecision): void {
    const settle = this.#settle.get(eventId)
    if (settle === undefined) throw new Error('The request was answered already.')
    for (const listener of [...this.#gone]) listener(eventId)
    settle(decision)
  }

  onApproval(listener: (request: ApprovalRequest) => void): Disposable {
    return subscribe(this.#approvals, listener)
  }

  onQuestion(listener: (request: QuestionRequest) => void): Disposable {
    return subscribe(this.#questionListeners, listener)
  }

  /** The agent asks the person questions (`ask_user_question`), in a turn of its own, and waits for the answer. */
  askQuestions(sessionId: string, questions: QuestionsInteraction['questions']): string {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.turn += 1
    const turn = session.turn
    const callId = `call_fake_${this.#next++}`
    const args = JSON.stringify({ questions: questions.map((question) => ({ id: question.id, question: question.question, options: question.options, multi_select: question.multiSelect })) })
    this.#emit(session, 'turn/start', { turn })
    this.#emit(session, 'tool/call', { turn, step: 1, callId, name: 'ask_user_question', arguments: args })
    const eventId = `event-${this.#next++}`
    const settle = (text: string, failed: boolean): void => {
      this.#emit(session, 'tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], isError: failed } })
      this.#emit(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    }
    const request: QuestionRequest = {
      interaction: { kind: 'questions', eventId, sessionId, questions, callId },
      answer: async (answers) => {
        this.questionAnswers.push({ eventId, answers })
        settle(JSON.stringify({ answers }), false)
      },
      decline: async (message) => {
        this.questionAnswers.push({ eventId, declined: message })
        settle(`Error: ${message}`, true)
      },
    }
    for (const listener of [...this.#questionListeners]) listener(request)
    return eventId
  }

  onOtherRequest(_listener: (request: OtherInteraction) => void): Disposable {
    return { dispose: () => undefined }
  }

  onRequestGone(listener: (eventId: string) => void): Disposable {
    return subscribe(this.#gone, listener)
  }

  async setSubagentLimit(): Promise<void> {}

  readonly #jobFollowers = new Map<string, Set<{ onOutput(text: string): void; onEnd(): void }>>()
  /** Jobs whose output a client follows, by ID. */
  readonly followedJobs: string[] = []

  async followJob(_sessionId: string, jobId: string, listener: { onOutput(text: string): void; onEnd(): void }): Promise<Disposable> {
    this.followedJobs.push(jobId)
    const set = this.#jobFollowers.get(jobId) ?? new Set()
    set.add(listener)
    this.#jobFollowers.set(jobId, set)
    return { dispose: () => set.delete(listener) }
  }

  /** A running command writes: what follows it gets it. */
  jobOutput(jobId: string, text: string): void {
    for (const listener of [...(this.#jobFollowers.get(jobId) ?? [])]) listener.onOutput(text)
  }

  async dispose(): Promise<void> {
    this.disposed = true
  }

  #answer(session: FakeSession, parts: readonly PromptPart[]): void {
    session.turn += 1
    const turn = session.turn
    const said = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ')
    const id = `message-${this.#next++}`
    this.#emit(session, 'turn/start', { turn })
    this.#emit(session, 'step/start', { turn, step: 1 })
    this.#emit(session, 'user/message', { content: parts, source: { kind: 'user' }, role: 'user', id })
    const reply = `You said: ${said}`
    const attemptId = `attempt-${turn}`
    this.#stream(session, { type: 'start', attemptId, turn, step: 1 })
    this.#stream(session, { type: 'chunk', attemptId, index: 0, time: Date.now(), chunk: { type: 'block-start', index: 0, blockType: 'text' } })
    this.#stream(session, { type: 'chunk', attemptId, index: 1, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: reply } })
    this.#emit(session, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: reply }] }, usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 900 } })
    this.#stream(session, { type: 'end', attemptId, outcome: 'committed', seq: session.seq - 1 })
    this.#emit(session, 'step/end', { turn, step: 1 })
    this.#emit(session, 'turn/end', { turn, reason: { kind: 'completed' } })
  }

  #emit(session: FakeSession, type: string, data: unknown): void {
    const event: SessionEvent = { type, seq: session.seq++, time: Date.now(), data, surfaceOp: 'append' }
    session.log.push(event)
    for (const handlers of [...session.handlers]) handlers.onEvent(event)
  }

  #stream(session: FakeSession, frame: AssistantStreamFrame): void {
    for (const handlers of [...session.handlers]) handlers.onStream(frame)
  }
}

/** dsh's permission preset for a mode. */
function presetOf(mode: Mode): string {
  return mode === 'askBeforeEdits' ? 'read-only' : mode === 'fullAccess' ? 'danger-full-access' : 'workspace-write'
}

function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): Disposable {
  listeners.add(listener)
  return { dispose: () => listeners.delete(listener) }
}
