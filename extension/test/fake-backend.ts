// A stand-in for the agent, for tests of the host and of the extension in VS Code: it answers every message with
// "You said: …", streamed, with the events dsh would record; and can ask for an approval as dsh does.
import { CheckpointRequestError } from '@fieldbook/shared'
import type { CheckpointAvailability, GoalState, NestedGitNotice, OlderCommandsNote, StopOutcome, StoppedCommandsNotice, NetworkMode, NetworkQuestion, SiteAnswer, TurnCheckpoint, UndoOutcome, UndoPlan } from '@fieldbook/shared'
import type { ApprovalDecision, ApprovalInteraction, AssistantStreamFrame, OtherInteraction, PromptPart, QuestionAnswer, QueueAction, QuestionsInteraction, SessionEvent, SessionMatch, SessionNotice, SessionSummary } from '@fieldbook/shared'
import type { AgentBackend, ApprovalRequest, BackendCapabilities, Disposable, GoalAction, GoalKeep, NewSession, QuestionRequest, SessionHandle, SessionHandlers } from '../src/host/backend/AgentBackend.ts'
import type { ConnectionState } from '../src/host/backend/connection.ts'
import { SESSION_ID } from '../src/host/backend/gateway-backend.ts'
import { randomUUID } from 'node:crypto'
import type { Mode } from '../src/shared/model.ts'

const CAPABILITIES: BackendCapabilities = {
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

interface FakeSession {
  readonly id: string
  readonly cwd: string
  readonly handlers: SessionHandlers[]
  /** Everything recorded: a follow opened later gets it in its snapshot, as dsh's does. */
  readonly log: SessionEvent[]
  seq: number
  turn: number
  mode: Mode
  /** The agent preset it was made with. */
  preset: string
  title: string | undefined
  updatedAt: number
  running: boolean
  parent: string | undefined
  /** Its goal, as dsh's goal service would have it. */
  goal: FakeGoal | undefined
}

/** A goal, as dsh's goal service keeps it. */
export interface FakeGoal {
  id: string
  revision: number
  objective: string
  phase: GoalState['phase']
  roundsStarted: number
  maxGoalRounds: number
  blockedReason: GoalState['blockedReason']
  armed: boolean
}

export class FakeBackend implements AgentBackend {
  readonly capabilities = CAPABILITIES
  state: ConnectionState = { kind: 'idle' }
  /** Set before connecting to make the agent fail its checks. */
  failure: { readonly message: string; readonly findings: readonly { readonly code: string; readonly message: string }[] } | undefined
  readonly prompts: { readonly sessionId: string; readonly parts: readonly PromptPart[]; readonly how: string }[] = []
  readonly answers: { readonly eventId: string; readonly decision: ApprovalDecision }[] = []
  /** What questions were answered with, or the message they were declined with. */
  readonly questionAnswers: { readonly eventId: string; readonly answers?: readonly QuestionAnswer[]; readonly declined?: string; readonly dismissed?: true }[] = []
  /** Every change asked of a waiting message, in order. */
  readonly queueUpdates: { readonly sessionId: string; readonly itemId: string; readonly action: QueueAction }[] = []
  readonly archived = new Set<string>()
  /** Sessions whose files were deleted. */
  readonly deletedFiles: string[] = []
  /** dsh refuses changes to waiting messages (the agent took them meanwhile). */
  failQueue = false
  /** dsh refuses answers to plan reviews (the review ended meanwhile). */
  failPlanAnswers = false
  /** Sessions whose files cannot be deleted. */
  readonly failDelete = new Set<string>()
  /** Every archive asked, with whether running work was to be stopped. */
  readonly archiveCalls: { readonly sessionId: string; readonly archived: boolean; readonly stopActivity: boolean }[] = []
  /** Branches made: from which session, at which seq. */
  readonly forks: { readonly from: string; readonly atSeq: number | undefined; readonly id: string }[] = []
  /** What a search finds, by the query. */
  readonly found = new Map<string, readonly SessionMatch[]>()
  /** Every search asked, in order. */
  readonly searches: string[] = []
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
      .map((session) => ({
        sessionId: session.id,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        running: session.running,
        blank: session.turn === 0,
        agentAvailable: true,
        parentSessionId: session.parent,
        origin: session.parent === undefined ? undefined : 'subagent',
        title: session.title,
        projections: { ...(session.title === undefined ? {} : { title: session.title }), goal: session.goal === undefined ? null : { goal: { id: session.goal.id, phase: session.goal.phase }, roundsStarted: session.goal.roundsStarted }, permissions: { currentValue: session.mode === 'fullAccess' ? 'danger-full-access' : session.mode === 'edit' ? 'workspace-write' : 'read-only' } },
      }))
  }

  /** A session as dsh might have it from another window or an earlier day: in a folder, with a title and a time. */
  addSession(options: { readonly cwd: string; readonly title?: string; readonly updatedAt?: number; readonly running?: boolean; readonly parent?: string; readonly turns?: number; readonly preset?: string }): string {
    // As dsh names them: `session-<uuid>`, and a subagent's session a bare UUID.
    const id = options.parent === undefined ? `session-${randomUUID()}` : randomUUID()
    this.#sessions.set(id, { id, cwd: options.cwd, handlers: [], log: [], seq: 0, turn: options.turns ?? 1, mode: 'edit', preset: options.preset ?? 'fieldbook', title: options.title, updatedAt: options.updatedAt ?? 0, running: options.running ?? false, parent: options.parent, goal: undefined })
    return id
  }

  /** dsh says a session changed: its list row, and the notice every window gets. */
  touch(sessionId: string, changes: { readonly updatedAt?: number; readonly running?: boolean }): void {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    if (changes.updatedAt !== undefined) {
      session.updatedAt = changes.updatedAt
      for (const listener of [...this.#changes]) listener({ kind: 'activity', sessionId, updatedAt: changes.updatedAt })
    }
    if (changes.running !== undefined) {
      session.running = changes.running
      for (const listener of [...this.#changes]) listener({ kind: 'status', sessionId, running: changes.running })
    }
  }

  async archivedSessions(): Promise<readonly string[]> {
    return [...this.archived]
  }

  async setArchived(sessionId: string, archived: boolean, options: { readonly stopActivity?: boolean } = {}): Promise<void> {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    this.archiveCalls.push({ sessionId, archived, stopActivity: options.stopActivity === true })
    if (archived && session.running && options.stopActivity !== true) throw new Error('workspace/session-active')
    if (archived) {
      session.running = false
      this.archived.add(sessionId)
    } else this.archived.delete(sessionId)
  }

  async searchSessions(query: string): Promise<{ readonly matches: readonly SessionMatch[]; readonly hasMore: boolean }> {
    this.searches.push(query)
    return { matches: this.found.get(query) ?? [], hasMore: false }
  }

  async renameSession(sessionId: string, title: string): Promise<string> {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.title = title
    this.#emit(session, 'session/title', { title })
    return title
  }

  async forkSession(sessionId: string, atSeq?: number): Promise<string> {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    const id = `session-${randomUUID()}`
    const log = session.log.filter((event) => atSeq === undefined || event.seq <= atSeq)
    this.#sessions.set(id, { ...session, id, handlers: [], log: [...log], seq: log.length, running: false })
    this.forks.push({ from: sessionId, atSeq, id })
    return id
  }

  async readHistory(sessionId: string): Promise<readonly SessionEvent[]> {
    return [...(this.#sessions.get(sessionId)?.log ?? [])]
  }

  async deleteSessionFiles(sessionId: string): Promise<boolean> {
    // The real adapter's rule: only a name dsh gives a session.
    if (!SESSION_ID.test(sessionId)) throw new Error(`"${sessionId.slice(0, 80)}" is not the name of one of dsh's sessions.`)
    if (this.failDelete.has(sessionId)) throw new Error('EACCES: the files could not be deleted')
    this.deletedFiles.push(sessionId)
    return this.#sessions.has(sessionId)
  }

  onSessionsChanged(listener: (change: SessionNotice) => void): Disposable {
    return subscribe(this.#changes, listener)
  }

  async createSession(options: NewSession, handlers: SessionHandlers): Promise<SessionHandle> {
    this.created.push(options)
    const id = `session-${randomUUID()}`
    const session: FakeSession = { id, cwd: options.cwd, handlers: [], log: [], seq: 0, turn: 0, mode: options.mode, preset: options.preset, title: undefined, updatedAt: Date.now(), running: false, parent: undefined, goal: undefined }
    this.#sessions.set(id, session)
    this.#emit(session, 'permission/preset', { preset: presetOf(options.mode) })
    if (options.mode === 'plan') this.#emit(session, 'plan/mode', { active: true })
    if (options.thinking) this.#emit(session, 'model/selection', { model: 'fake', reasoningEffort: 'high' })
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
      header: { id: sessionId, cwd: session.cwd, createdAt: Date.now(), agentPreset: session.preset, parentSession: undefined, origin: undefined },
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
        const wasPlan = session.mode === 'plan'
        session.mode = mode
        this.#emit(session, 'permission/preset', { preset: presetOf(mode) })
        if (mode === 'plan' && !wasPlan) this.#emit(session, 'plan/mode', { active: true })
        if (mode !== 'plan' && wasPlan) this.#emit(session, 'plan/mode', { active: false })
      },
      setThinking: async (on) => {
        this.thinking.push(on)
        this.#emit(session, 'model/selection', { model: 'fake', reasoningEffort: on ? 'high' : 'off' })
      },
      goal: async (action) => this.#goal(session, action),
      goalState: async () => (session.goal === undefined ? undefined : { ...session.goal }),
      rename: async () => undefined,
      fork: async (atSeq) => this.forkSession(sessionId, atSeq),
      compact: async () => {
        this.compacted.push(sessionId)
        if (this.failCompact !== undefined) throw new Error(this.failCompact)
        this.#emit(session, 'compaction/start', { compactionId: `c${this.#next}`, turn: null })
        this.#emit(session, 'compaction/end', { compactionId: `c${this.#next++}`, turn: null })
        return 'Compacted 9 history items (~523 tokens).'
      },
      updateQueue: async (itemId, action) => {
        if (this.failQueue) throw new Error('session/queue-item-not-found: the message no longer waits')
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
    // A change of permission another client makes is the session's mode from then on, in the list too.
    const preset = type === 'permission/preset' ? (data as { preset?: unknown }).preset : undefined
    if (preset === 'danger-full-access') session.mode = 'fullAccess'
    else if (preset === 'workspace-write') session.mode = 'edit'
    else if (preset === 'read-only' && session.mode !== 'plan') session.mode = 'askBeforeEdits'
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

  /** A request this window got is gone (another window answered it): this one is told, as dsh tells it. */
  requestGone(eventId: string): void {
    for (const listener of [...this.#gone]) listener(eventId)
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
      dismiss: async () => {
        this.questionAnswers.push({ eventId, dismissed: true })
        settle('Error: the user cancelled ask_user_question', true)
      },
    }
    for (const listener of [...this.#questionListeners]) listener(request)
    return eventId
  }

  /**
   * The agent, in plan mode, presents a plan (`exit_plan_mode`) and dsh asks for its review, as dsh-plan-mode does at
   * the pin: one question, `plan-review`, with Approve and Keep planning. Settled as dsh settles it.
   */
  askPlanReview(sessionId: string, plan: string): string {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.turn += 1
    const turn = session.turn
    const callId = `call_fake_${this.#next++}`
    this.#emit(session, 'turn/start', { turn })
    this.#emit(session, 'tool/call', { turn, step: 1, callId, name: 'exit_plan_mode', arguments: JSON.stringify({ plan }) })
    const eventId = `event-${this.#next++}`
    const settle = (text: string, failed: boolean, planOff: boolean): void => {
      this.#emit(session, 'tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], isError: failed } })
      if (planOff) this.#emit(session, 'plan/mode', { active: false })
      this.#emit(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    }
    const questions: QuestionsInteraction['questions'] = [
      {
        id: 'plan-review',
        question: 'Approve this plan and leave plan mode?',
        detail: plan,
        header: 'Plan review',
        options: [
          { label: 'Approve', description: 'Leave plan mode; the plan is carried out from the next step.' },
          { label: 'Keep planning', description: 'Stay in plan mode; feedback goes back to the model.' },
        ],
        multiSelect: false,
        planReview: { approve: 'Approve' },
        intent: { kind: 'plan-review', approve: 'Approve', callId },
      },
    ]
    const request: QuestionRequest = {
      interaction: { kind: 'questions', eventId, sessionId, questions, callId: undefined },
      answer: async (answers) => {
        if (this.failPlanAnswers) throw new Error('session/agent-busy: the review is no longer pending')
        this.questionAnswers.push({ eventId, answers })
        const answer = answers[0]
        const approved = answer?.selected.length === 1 && answer.selected[0] === 'Approve' && answer.custom === undefined
        settle(approved ? 'Plan approved — plan mode exited; carry out the plan starting with your next step.' : `Error: The user chose to keep planning; their feedback: ${answer?.custom ?? ''}`, !approved, approved)
      },
      decline: async (message) => {
        this.questionAnswers.push({ eventId, declined: message })
        settle(`Error: ${message}`, true, false)
      },
      dismiss: async () => {
        this.questionAnswers.push({ eventId, dismissed: true })
        settle('The user dismissed the plan review to reply in their own words; plan mode remains active.', false, false)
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

  /** Every subagent limit set, in order. */
  readonly subagentLimits: { readonly depth: 0 | 1; readonly atOnce: number }[] = []

  async setSubagentLimit(limit: { readonly depth: 0 | 1; readonly atOnce: number }): Promise<void> {
    this.subagentLimits.push(limit)
  }

  /** Sessions compacted, in order; and the message dsh refuses a compaction with, when set. */
  readonly compacted: string[] = []
  failCompact: string | undefined
  /** Every change asked of a goal, in order. */
  readonly goalActions: { readonly sessionId: string; readonly action: GoalAction }[] = []

  async sessionGoal(sessionId: string): Promise<GoalState | undefined> {
    const goal = this.#sessions.get(sessionId)?.goal
    return goal === undefined ? undefined : { ...goal }
  }

  async changeSessionGoal(sessionId: string, action: GoalKeep): Promise<void> {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    this.#goal(session, action)
  }

  /** Give a session not open here a goal, as the model's tools would, with the list's summary saying so. */
  giveGoal(sessionId: string, maxGoalRounds: number): void {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.goal = { id: `goal-${this.#next++}`, revision: 1, objective: 'The model wants many rounds.', phase: 'active', roundsStarted: 1, maxGoalRounds, blockedReason: undefined, armed: true }
    this.#goalChanged(session, 'create')
  }

  /** A session's goal now. */
  goalOf(sessionId: string): FakeGoal | undefined {
    return this.#sessions.get(sessionId)?.goal
  }

  /**
   * The goal changed as the model's goal tools (or another client) would change it: recorded as dsh records it. With
   * `round`, a round of it begins and ends, opened by a message whose source is the goal.
   */
  changeGoalElsewhere(sessionId: string, change: Partial<FakeGoal> & { readonly operation?: string; readonly round?: boolean }): void {
    const session = this.#sessions.get(sessionId)
    if (session === undefined || session.goal === undefined) throw new Error(`No goal in ${sessionId}.`)
    const { operation, round, ...fields } = change
    Object.assign(session.goal, fields)
    if (round === true) {
      session.goal.roundsStarted += 1
      session.turn += 1
      const turn = session.turn
      this.#emit(session, 'turn/start', { turn })
      this.#emit(session, 'user/message', { content: [{ type: 'text', text: '<goal_round>' }], source: { kind: 'goal', goalId: session.goal.id, revision: session.goal.revision, round: session.goal.roundsStarted }, role: 'user', id: `message-${this.#next++}` })
      this.#emit(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      return
    }
    session.goal.revision += 1
    this.#goalChanged(session, operation ?? 'edit')
  }

  #goalChanged(session: FakeSession, operation: string): void {
    const goal = session.goal
    if (goal === undefined) return
    this.#emit(session, 'goal/change', {
      kind: 'goal/change',
      version: 1,
      operation,
      goal: { id: goal.id, revision: goal.revision, objective: goal.objective, phase: goal.phase, maxGoalRounds: goal.maxGoalRounds, ...(goal.blockedReason === undefined ? {} : { blockedReason: goal.blockedReason }) },
      roundsStarted: goal.roundsStarted,
    })
  }

  #goal(session: FakeSession, action: GoalAction): void {
    this.goalActions.push({ sessionId: session.id, action })
    if (action.kind === 'create') {
      if (session.goal !== undefined && session.goal.phase !== 'complete') throw new Error('A goal is already active.')
      session.goal = { id: `goal-${this.#next++}`, revision: 1, objective: action.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: action.maxRounds, blockedReason: undefined, armed: true }
      this.#goalChanged(session, 'create')
      return
    }
    const goal = session.goal
    if (goal === undefined || goal.id !== action.ref.id) throw new Error('goals: no such goal')
    if (goal.revision !== action.ref.revision) throw new Error(`goals/${action.kind}: stale goal ref "${goal.id}" revision ${action.ref.revision}; current is "${goal.id}" revision ${goal.revision}`)
    switch (action.kind) {
      case 'cap':
        goal.maxGoalRounds = action.maxRounds
        goal.revision += 1
        this.#goalChanged(session, 'edit')
        return
      case 'pause':
        if (goal.phase !== 'active') throw new Error('The goal command is not valid for the current state.')
        goal.phase = 'paused'
        goal.revision += 1
        this.#goalChanged(session, 'pause')
        return
      case 'resume':
        if (goal.phase === 'blocked' && goal.blockedReason?.code === 'round-limit') throw new Error(`goal "${goal.id}" exhausted ${goal.roundsStarted} goal rounds; increase maxGoalRounds before resuming`)
        goal.phase = 'active'
        goal.armed = true
        goal.blockedReason = undefined
        goal.revision += 1
        this.#goalChanged(session, 'resume')
        return
      case 'clear':
        session.goal = undefined
        this.#emit(session, 'goal/change', { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: goal.id, revision: goal.revision } })
        return
    }
  }

  /** Give a session another preset, as if it had been made with it. */
  setPreset(sessionId: string, preset: string): void {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    session.preset = preset
  }

  /** Sessions taken out of Full access by `leaveFullAccess`, in order. */
  readonly leftFullAccess: string[] = []

  async leaveFullAccess(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) throw new Error(`No session ${sessionId}.`)
    this.leftFullAccess.push(sessionId)
    session.mode = 'edit'
    this.#emit(session, 'permission/preset', { preset: 'workspace-write' })
  }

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

  // --- Checkpoints: what a test sets, and what was asked ---

  /** Whether checkpoints work, for every folder. */
  checkpointAvailability: CheckpointAvailability = { available: true, problem: null, message: null }
  /** Each session's turns' checkpoints, as the agent would give them. */
  readonly checkpoints = new Map<string, TurnCheckpoint[]>()
  /** Files as they were before a turn, by `<turn>:<path>`. */
  readonly checkpointFiles = new Map<string, string>()
  /** The plan an undo is shown, by `<session>:<turn>`; one made from the turn's files when there is none. */
  readonly undoPlans = new Map<string, UndoPlan>()
  /** The sessions a "before" snapshot was asked for, in order. */
  readonly befores: string[] = []
  /** The folders whose first snapshot was asked for. */
  readonly prepared: string[] = []
  /** Every undo made: the turn, its token and the extra paths ticked. */
  readonly undos: { readonly sessionId: string; readonly turn: number; readonly token: string; readonly extra: readonly string[] }[] = []
  /** What the next undo refuses with: the agent's refusal code. */
  undoRefusal: string | undefined
  /** Sessions whose checkpoints were forgotten. */
  readonly forgotten: string[] = []

  async checkpointBefore(sessionId: string): Promise<string> {
    this.befores.push(sessionId)
    return this.#sessions.get(sessionId)?.running === true ? 'running' : 'taken'
  }

  /** What the next answers to "prepare" say, in turn; `ready` once they are used up. */
  readonly preparing: ('ready' | 'preparing' | 'off')[] = []

  async prepareCheckpoints(folder: string): Promise<'ready' | 'preparing' | 'off'> {
    this.prepared.push(folder)
    return this.preparing.shift() ?? 'ready'
  }

  /** Forgets that fail, before one succeeds. */
  failForget = 0

  async turnCheckpoints(_folder: string, sessionId: string): Promise<{ availability: CheckpointAvailability; turns: TurnCheckpoint[] }> {
    return { availability: this.checkpointAvailability, turns: this.checkpointAvailability.available ? [...(this.checkpoints.get(sessionId) ?? [])] : [] }
  }

  async checkpointFile(_folder: string, _sessionId: string, turn: number, path: string): Promise<Uint8Array | undefined> {
    const text = this.checkpointFiles.get(`${turn}:${path}`)
    return text === undefined ? undefined : new TextEncoder().encode(text)
  }

  async undoPlan(_folder: string, sessionId: string, turn: number): Promise<UndoPlan> {
    const set = this.undoPlans.get(`${sessionId}:${turn}`)
    if (set !== undefined) return set
    const record = this.checkpoints.get(sessionId)?.find((candidate) => candidate.turn === turn)
    if (record === undefined) throw new Error('There is no checkpoint of that turn.')
    return {
      sessionId,
      turn,
      token: `token-${turn}`,
      entries: record.files.map((file) => ({ path: file.path, action: file.status === 'added' ? 'delete' : 'restore', owner: 'turn', changedSince: false, protected: file.protected })),
      notRestorable: [],
      protectedGit: record.protectedGit,
      newRepos: record.newRepos,
      late: record.late,
      overlap: record.overlap,
    }
  }

  async undoTurn(_folder: string, sessionId: string, turn: number, token: string, extra: readonly string[]): Promise<UndoOutcome> {
    if (this.undoRefusal !== undefined) {
      const code = this.undoRefusal
      this.undoRefusal = undefined
      throw new CheckpointRequestError(code, code === 'changed' ? 'Files of this turn changed since the undo was shown. Look at it again.' : code === 'not-running' ? 'The agent did not answer within 300 s.' : 'A session is running in this folder.')
    }
    this.undos.push({ sessionId, turn, token, extra })
    const plan = await this.undoPlan('', sessionId, turn)
    const chosen = plan.entries.filter((entry) => entry.owner === 'turn' || extra.includes(entry.path))
    const records = this.checkpoints.get(sessionId) ?? []
    this.checkpoints.set(sessionId, records.map((record) => (record.turn === turn ? { ...record, undoneAt: Date.now() } : record)))
    return { restored: chosen.filter((entry) => entry.action === 'restore').map((entry) => entry.path), deleted: chosen.filter((entry) => entry.action === 'delete').map((entry) => entry.path), failed: [] }
  }

  async forgetCheckpoints(sessionIds: readonly string[]): Promise<void> {
    if (this.failForget > 0) {
      this.failForget -= 1
      throw new Error('The agent is not running.')
    }
    this.forgotten.push(...sessionIds)
    for (const id of sessionIds) this.checkpoints.delete(id)
  }

  readonly #siteListeners = new Set<(questions: readonly NetworkQuestion[], mode: NetworkMode) => void>()
  /** The network proxy's questions waiting now, as `setSiteQuestions` last gave them. */
  siteQuestions: readonly NetworkQuestion[] = []
  siteMode: NetworkMode = 'per-site'
  /** Every answer to a site's question, in order. */
  readonly siteAnswers: { readonly id: string; readonly allow: boolean }[] = []

  onSiteQuestions(listener: (questions: readonly NetworkQuestion[], mode: NetworkMode) => void): Disposable {
    this.#siteListeners.add(listener)
    if (this.siteQuestions.length > 0) listener(this.siteQuestions, this.siteMode)
    return { dispose: () => this.#siteListeners.delete(listener) }
  }

  readonly #nestedGitListeners = new Set<(notices: readonly NestedGitNotice[]) => void>()
  nestedGit: readonly NestedGitNotice[] = []
  /** Every notice dismissed, in order. */
  readonly nestedGitDismissed: string[] = []

  onNestedGit(listener: (notices: readonly NestedGitNotice[]) => void): Disposable {
    this.#nestedGitListeners.add(listener)
    if (this.nestedGit.length > 0) listener(this.nestedGit)
    return { dispose: () => this.#nestedGitListeners.delete(listener) }
  }

  /** The agent moved a `.git` aside (or could not): every window hears it. */
  setNestedGit(notices: readonly NestedGitNotice[]): void {
    this.nestedGit = notices
    for (const listener of [...this.#nestedGitListeners]) listener(notices)
  }

  async dismissNestedGit(id: string): Promise<void> {
    this.nestedGitDismissed.push(id)
    this.setNestedGit(this.nestedGit.filter((notice) => notice.id !== id))
  }

  readonly #windowsCommandsListeners = new Set<(state: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }) => void>()
  windowsCommands: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] } = { older: [], stopped: [] }
  /** The folders whose older commands Stop was asked for (with the ids), and those dismissed. */
  readonly olderStopped: string[] = []
  readonly olderStoppedIds: (readonly string[] | undefined)[] = []
  readonly windowsCommandsDismissed: string[] = []
  /** What the next Stop answers. */
  stopAnswer: StopOutcome | Error = { stopped: [], failed: [] }

  onWindowsCommands(listener: (state: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }) => void): Disposable {
    this.#windowsCommandsListeners.add(listener)
    if (this.windowsCommands.older.length > 0 || this.windowsCommands.stopped.length > 0) listener(this.windowsCommands)
    return { dispose: () => this.#windowsCommandsListeners.delete(listener) }
  }

  /** As the agent says them, to every window. */
  setWindowsCommands(state: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }): void {
    this.windowsCommands = state
    for (const listener of [...this.#windowsCommandsListeners]) listener(state)
  }

  async stopOlderCommands(folder: string, ids?: readonly string[]): Promise<StopOutcome> {
    this.olderStopped.push(folder)
    this.olderStoppedIds.push(ids)
    if (this.stopAnswer instanceof Error) throw this.stopAnswer
    this.setWindowsCommands({ ...this.windowsCommands, older: this.windowsCommands.older.filter((note) => note.folder !== folder) })
    return this.stopAnswer
  }

  async dismissWindowsCommands(id: string): Promise<void> {
    this.windowsCommandsDismissed.push(id)
    this.setWindowsCommands({ ...this.windowsCommands, stopped: this.windowsCommands.stopped.filter((notice) => notice.id !== id) })
  }

  /** The agent's proxy asks these now (none answered meanwhile): every window hears it. */
  setSiteQuestions(questions: readonly NetworkQuestion[], mode: NetworkMode = this.siteMode): void {
    this.siteQuestions = questions
    this.siteMode = mode
    for (const listener of [...this.#siteListeners]) listener(questions, mode)
  }

  async answerSiteQuestion(id: string, allow: boolean): Promise<'allowed' | 'denied' | 'gone'> {
    this.siteAnswers.push({ id, allow })
    if (!this.siteQuestions.some((question) => question.id === id)) return 'gone'
    // The agent drops the question once it is answered.
    this.setSiteQuestions(this.siteQuestions.filter((question) => question.id !== id))
    return allow ? 'allowed' : 'denied'
  }

  /** What the agent keeps of each session's sites, by session. */
  readonly sitesKept = new Map<string, SiteAnswer[]>()
  /** Every site forgotten, in order. */
  readonly sitesForgotten: { readonly sessionId: string; readonly host: string; readonly port: number }[] = []

  async sessionSites(sessionId: string): Promise<readonly SiteAnswer[]> {
    return [...(this.sitesKept.get(sessionId) ?? [])]
  }

  async forgetSite(sessionId: string, site: { readonly host: string; readonly port: number }): Promise<'forgotten' | 'gone'> {
    this.sitesForgotten.push({ sessionId, ...site })
    const kept = this.sitesKept.get(sessionId) ?? []
    const left = kept.filter((answer) => answer.site.host !== site.host || answer.site.port !== site.port)
    this.sitesKept.set(sessionId, left)
    return left.length < kept.length ? 'forgotten' : 'gone'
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
    session.updatedAt = event.time
    session.log.push(event)
    for (const handlers of [...session.handlers]) handlers.onEvent(event)
  }

  #stream(session: FakeSession, frame: AssistantStreamFrame): void {
    for (const handlers of [...session.handlers]) handlers.onStream(frame)
  }
}

/** dsh's permission preset for a mode. */
function presetOf(mode: Mode): string {
  return mode === 'askBeforeEdits' || mode === 'plan' ? 'read-only' : mode === 'fullAccess' ? 'danger-full-access' : 'workspace-write'
}

function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): Disposable {
  listeners.add(listener)
  return { dispose: () => listeners.delete(listener) }
}
