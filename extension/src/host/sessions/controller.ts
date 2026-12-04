// One session, open in this window: its follow, its projection, the approvals this window may answer, and what the
// panel asks of it (send, stop, allow once or deny, change the mode, show older history).
import type { GoalState, PromptPart, QuestionAnswer, QueueAction } from '@fieldbook/shared'
import type { ApprovalAnswer } from '../../shared/bridge.ts'
import type { Mode } from '../../shared/model.ts'
import type { AgentBackend, ApprovalRequest, GoalAction, NewSession, QuestionRequest, SessionHandle, SessionHandlers } from '../backend/AgentBackend.ts'
import { emptyProjection, interactionFor, project } from './projector.ts'
import type { Projection, ProjectorInput } from './projector.ts'

export class SessionController {
  readonly sessionId: string
  #projection: Projection
  #handle: SessionHandle | undefined
  readonly #onChange: () => void
  /** The requests for an answer this window got for this session, by event ID. */
  readonly #approvals = new Map<string, ApprovalRequest>()
  readonly #questions = new Map<string, QuestionRequest>()
  #closed = false

  private constructor(sessionId: string, cwd: string | undefined, onChange: () => void) {
    this.sessionId = sessionId
    this.#projection = emptyProjection({ sessionId, cwd })
    this.#onChange = onChange
  }

  /** A new session in a folder, followed. */
  static async create(backend: AgentBackend, options: NewSession, onChange: () => void): Promise<SessionController> {
    // The session's follow opens, and its snapshot arrives, before createSession returns the session's ID.
    const made: { controller?: SessionController } = {}
    const pending: ProjectorInput[] = []
    const handle = await backend.createSession(options, SessionController.#handlers(() => made.controller, pending))
    const controller = new SessionController(handle.sessionId, options.cwd, onChange)
    made.controller = controller
    controller.#attach(handle, pending)
    return controller
  }

  /** A session that exists, followed. */
  static async open(backend: AgentBackend, sessionId: string, cwd: string | undefined, onChange: () => void): Promise<SessionController> {
    const controller = new SessionController(sessionId, cwd, onChange)
    const pending: ProjectorInput[] = []
    const handle = await backend.openSession(sessionId, SessionController.#handlers(() => controller, pending))
    controller.#attach(handle, pending)
    return controller
  }

  /** Frames that arrive before the controller exists (a follow opens before `createSession` returns) wait in `pending`. */
  static #handlers(controller: () => SessionController | undefined, pending: ProjectorInput[]): SessionHandlers {
    const deliver = (input: ProjectorInput): void => {
      const target = controller()
      if (target === undefined) pending.push(input)
      else target.apply(input)
    }
    return {
      onSnapshot: (snapshot) => deliver({ kind: 'snapshot', snapshot }),
      onEvent: (event) => deliver({ kind: 'event', event }),
      onStream: (frame) => deliver({ kind: 'stream', frame }),
    }
  }

  #attach(handle: SessionHandle, pending: ProjectorInput[]): void {
    this.#handle = handle
    for (const input of pending.splice(0)) this.apply(input)
  }

  get projection(): Projection {
    return this.#projection
  }

  /** One more input for the projection. */
  apply(input: ProjectorInput): void {
    if (this.#closed) return
    const next = project(this.#projection, input)
    if (next === this.#projection) return
    this.#projection = next
    this.#onChange()
  }

  /** An approval for this session, as this window got it: its card becomes answerable. */
  addApproval(request: ApprovalRequest): void {
    this.#approvals.set(request.interaction.eventId, request)
    this.apply({ kind: 'interaction', interaction: request.interaction })
  }

  addQuestion(request: QuestionRequest): void {
    this.#questions.set(request.interaction.eventId, request)
    this.apply({ kind: 'interaction', interaction: request.interaction })
  }

  /** A request no longer needs this window's answer. */
  requestGone(eventId: string): void {
    this.#approvals.delete(eventId)
    this.#questions.delete(eventId)
    this.apply({ kind: 'interaction-gone', eventId })
  }

  /**
   * Answer the approval an item shows. Only an approval this window can answer now is answered; the card stops
   * being answerable at once, so a second click does nothing.
   * @returns whether it was answered.
   */
  async answerApproval(itemId: string, answer: ApprovalAnswer): Promise<boolean> {
    const interaction = interactionFor(this.#projection, itemId)
    const request = interaction === undefined ? undefined : this.#approvals.get(interaction.eventId)
    if (interaction === undefined || request === undefined) return false
    this.requestGone(interaction.eventId)
    await request.answer(answer === 'allow-once' ? 'allowed-once' : 'rejected')
    return true
  }

  /** Answer the questions an item shows, as dsh takes them. @returns whether they were answered. */
  async answerQuestion(itemId: string, answers: readonly QuestionAnswer[]): Promise<boolean> {
    const request = this.#questionRequest(itemId)
    if (request === undefined) return false
    this.requestGone(request.interaction.eventId)
    await request.answer(answers)
    return true
  }

  /** Decline the questions an item shows: dsh tells the agent no answer is coming. */
  async declineQuestion(itemId: string, message: string): Promise<boolean> {
    const request = this.#questionRequest(itemId)
    if (request === undefined) return false
    this.requestGone(request.interaction.eventId)
    await request.decline(message)
    return true
  }

  /** Set the questions (or the plan's review) an item shows aside, as dsh's own page does. */
  async dismissQuestion(itemId: string): Promise<boolean> {
    const request = this.#questionRequest(itemId)
    if (request === undefined) return false
    this.requestGone(request.interaction.eventId)
    await request.dismiss()
    return true
  }

  /** Change, remove, or steer a message waiting in the session's inbox. */
  async updateQueue(itemId: string, action: QueueAction): Promise<void> {
    await this.#require().updateQueue(itemId, action)
  }

  /** The request a question item can be answered by, while this window can answer it. */
  #questionRequest(itemId: string): QuestionRequest | undefined {
    const interaction = interactionFor(this.#projection, itemId)
    return interaction?.kind === 'questions' ? this.#questions.get(interaction.eventId) : undefined
  }

  async send(parts: readonly PromptPart[], how: 'queue' | 'steer'): Promise<void> {
    await this.#require().prompt(parts, { how })
  }

  async stop(): Promise<void> {
    await this.#require().cancel()
  }

  async setMode(mode: Mode): Promise<void> {
    await this.#require().setMode(mode)
  }

  /** Thinking on or off, from the next step: the server reads the conversation again then. */
  async setThinking(on: boolean): Promise<void> {
    await this.#require().setThinking(on)
  }

  /** Change the session's goal through dsh's goal service. */
  async goal(action: GoalAction): Promise<void> {
    await this.#require().goal(action)
  }

  /** The session's goal as dsh's goal service has it now; `undefined` for none. */
  goalState(): Promise<GoalState | undefined> {
    return this.#require().goalState()
  }

  /** Summarise the conversation now (dsh's own compaction), between turns: what dsh said it did. */
  compact(): Promise<string> {
    return this.#require().compact()
  }

  /**
   * Continue a turn that failed with an error of the server's: an empty prompt, which dsh takes only then
   * (`activity.continuable`).
   */
  async continue(): Promise<void> {
    await this.#require().prompt([])
  }

  /** Show the page of history before what is shown: one page at a time, however often the panel asks. */
  loadOlder(): Promise<void> {
    this.#loading ??= this.#loadOlder().finally(() => {
      this.#loading = undefined
    })
    return this.#loading
  }

  #loading: Promise<void> | undefined

  async #loadOlder(): Promise<void> {
    const before = this.#projection.activity.firstSeq
    if (!this.#projection.conversation.hasOlder || before === undefined) return
    const page = await this.#require().history(before)
    this.apply({ kind: 'older', events: page.events, hasMore: page.more })
  }

  /** The session list says whether the session runs: for a log that does not reach back to the turn's start. */
  listedRunning(running: boolean): void {
    this.apply({ kind: 'listed-running', running })
  }

  close(): void {
    this.#closed = true
    this.#handle?.close()
  }

  #require(): SessionHandle {
    if (this.#handle === undefined || this.#closed) throw new Error('This session is no longer open here.')
    return this.#handle
  }
}
