// The one interface the rest of the extension uses to drive the agent (PLAN §3.5). It hides which of dsh's surfaces
// is in use, and says what that surface can do, so that the panel hides or disables what is missing instead of
// needing a second design. The gateway adapter (gateway-backend.ts) is the only implementation today.
import type {
  ApprovalDecision,
  ApprovalInteraction,
  AssistantStreamFrame,
  FollowSnapshot,
  GoalRef,
  GoalState,
  OtherInteraction,
  PresetId,
  PromptPart,
  QuestionAnswer,
  QueueAction,
  QuestionsInteraction,
  SessionEvent,
  SessionMatch,
  SessionNotice,
  SessionSummary,
  CheckpointAvailability,
  TurnCheckpoint,
  UndoOutcome,
  UndoPlan,
  NetworkMode,
  NetworkQuestion,
  SiteAnswer,
  NestedGitNotice,
  OlderCommandsNote,
  StopOutcome,
  StoppedCommandsNotice,
} from '@fieldbook/shared'
import type { Mode } from '../../shared/model.ts'
import type { ConnectionState } from './connection.ts'

export interface Disposable {
  dispose(): void
}

/** What a backend can do. Each is true only where the adapter does it end to end. */
export interface BackendCapabilities {
  /** Text, thinking and tool calls as they are written. */
  readonly streaming: boolean
  /** A session's earlier history, in pages. */
  readonly history: boolean
  /** A message sent into a running turn, at its next step. */
  readonly steer: boolean
  /** Each session has its own mode. */
  readonly perSessionMode: boolean
  /** Plan mode, and the review of a plan. */
  readonly planReview: boolean
  /** The agent's questions to the person. */
  readonly questions: boolean
  readonly fork: boolean
  readonly compact: boolean
  readonly goals: boolean
  /** The limits on subagents can be changed while the agent runs. */
  readonly subagents: boolean
  /** The sessions' own words can be searched. */
  readonly search: boolean
  /** A session can be archived (hidden from the list, and kept from running) and restored. */
  readonly archive: boolean
  /** A session's files can be deleted. */
  readonly deleteSessions: boolean
  /** The agent keeps checkpoints of each turn's start and end: the turn summary's changes, Review, Undo (PLAN §4.6). */
  readonly checkpoints: boolean
}

/** An approval, as this window got it, with the way to answer it. Every window gets it; the first answer settles it. */
export interface ApprovalRequest {
  readonly interaction: ApprovalInteraction
  answer(decision: ApprovalDecision): Promise<void>
}

/** Questions, or a plan to review, with the way to answer them. */
export interface QuestionRequest {
  readonly interaction: QuestionsInteraction
  answer(answers: readonly QuestionAnswer[]): Promise<void>
  decline(message: string): Promise<void>
  /** Set them aside as dsh's own page does: a plan review so ends its turn, and the session stays in plan mode. */
  dismiss(): Promise<void>
}

/** What a new session is made with. dsh fixes the preset for the session's life; mode and thinking can change. */
export interface NewSession {
  /** The project folder. It is checked first (the session-folder rule): see FolderRefusedError. */
  readonly cwd: string
  readonly mode: Mode
  readonly preset: PresetId
  readonly thinking: boolean
}

/**
 * A change to a session's goal, through dsh's goal service: made with its own round limit, its limit set again, or
 * paused (which stops the round that runs), resumed, cleared. Each but `create` names the revision it was read at.
 */
export type GoalAction =
  | { readonly kind: 'create'; readonly objective: string; readonly maxRounds: number }
  | { readonly kind: 'cap'; readonly ref: GoalRef; readonly maxRounds: number }
  | { readonly kind: 'pause' | 'resume' | 'clear'; readonly ref: GoalRef }

/** What keeps a goal in check from outside its session: its round limit set again, or a pause. */
export type GoalKeep = { readonly kind: 'cap'; readonly ref: GoalRef; readonly maxRounds: number } | { readonly kind: 'pause'; readonly ref: GoalRef }

/** What a session's follow delivers. The snapshot comes first, and again after each reconnection. */
export interface SessionHandlers {
  onSnapshot(snapshot: FollowSnapshot): void
  /** The durable log: what dsh records. */
  onEvent(event: SessionEvent): void
  /** The model's reply as it is written: transient. */
  onStream(frame: AssistantStreamFrame): void
}

/** One session, followed. */
export interface SessionHandle {
  readonly sessionId: string
  /**
   * The page of history before an event (its seq), newest page first; `more` when older pages exist. A page begins
   * where a turn does, unless that turn alone is longer than a page.
   */
  history(beforeSeq?: number): Promise<{ readonly events: readonly SessionEvent[]; readonly more: boolean }>
  /** Send a message: a turn of its own (`queue`, the default), or into the running turn at its next step (`steer`). */
  prompt(content: readonly PromptPart[], options?: { readonly how?: 'queue' | 'steer' }): Promise<void>
  /** Stop the running turn. dsh keeps what was written. */
  cancel(): Promise<void>
  setMode(mode: Mode): Promise<void>
  /** Think before each step, or not. The server reuses nothing from the conversation across this change. */
  setThinking(on: boolean): Promise<void>
  goal(action: GoalAction): Promise<void>
  /** The session's goal as dsh's goal service has it now (whether it is armed too); `undefined` for none. */
  goalState(): Promise<GoalState | undefined>
  rename(title: string): Promise<void>
  /** A new session with this one's history up to `atSeq` (the last finished turn when left out). */
  fork(atSeq?: number): Promise<string>
  /** Summarise the conversation now, between turns (dsh refuses while a turn runs): what dsh said it did. */
  compact(): Promise<string>
  /** Change, remove, or steer into the running turn, a message waiting in the session's inbox (its id). */
  updateQueue(itemId: string, action: QueueAction): Promise<void>
  /** Stop following. The session goes on in the agent. */
  close(): void
}

export interface AgentBackend {
  readonly capabilities: BackendCapabilities
  /** Where the connection stands, and when it changes. */
  readonly state: ConnectionState
  onState(listener: (state: ConnectionState) => void): Disposable
  /** Sign in to the shared agent, starting it if needed. Resolves once connected, or once it has given up for now. */
  connect(): Promise<{ readonly dshVersion: string | undefined }>
  /** Try to connect now, after a failure or during a wait. */
  retry(): void
  /** Every folder's sessions, or one folder's; a subagent's session carries its parent. */
  listSessions(filter?: { readonly cwd?: string }): Promise<SessionSummary[]>
  /** Sessions added, removed, starting or stopping a turn: in every folder. */
  onSessionsChanged(listener: (change: SessionNotice) => void): Disposable
  /** The sessions archived now (the list shows them too). */
  archivedSessions(): Promise<readonly string[]>
  /**
   * Archive a session, or restore it. An archived session does not run: archiving one that runs is refused unless
   * `stopActivity`, which stops its turn, subagents and background commands first.
   */
  setArchived(sessionId: string, archived: boolean, options?: { readonly stopActivity?: boolean }): Promise<void>
  /** Sessions whose own words (the person's and the model's) contain the query, as it is. */
  searchSessions(query: string): Promise<{ readonly matches: readonly SessionMatch[]; readonly hasMore: boolean }>
  /** Give a session a title: the one the agent keeps (normalized), which is returned. */
  renameSession(sessionId: string, title: string): Promise<string>
  /** A new session with a session's history up to `atSeq` (its last finished turn when left out): its ID. */
  forkSession(sessionId: string, atSeq?: number): Promise<string>
  /** Every event of a session's history, oldest first, read page by page without loading its agent. */
  readHistory(sessionId: string): Promise<readonly SessionEvent[]>
  /**
   * Delete a session's files from the agent's home (dsh itself never deletes one). The agent keeps what it holds of
   * the session in memory until it next starts, so the caller archives it first and hides it from then on.
   * @returns whether there were files to delete.
   */
  deleteSessionFiles(sessionId: string): Promise<boolean>
  createSession(options: NewSession, handlers: SessionHandlers): Promise<SessionHandle>
  /** Follow a session (a subagent's too). */
  openSession(sessionId: string, handlers: SessionHandlers): Promise<SessionHandle>
  /** Approvals, for every session, in every window. */
  onApproval(listener: (request: ApprovalRequest) => void): Disposable
  /** Questions and plan reviews, for every session. */
  onQuestion(listener: (request: QuestionRequest) => void): Disposable
  /** A request this backend cannot show. Another client may answer it. */
  onOtherRequest(listener: (request: OtherInteraction) => void): Disposable
  /** A request delivered earlier no longer needs this window's answer (answered, or ended), by its event ID. */
  onRequestGone(listener: (eventId: string) => void): Disposable
  setSubagentLimit(limit: { readonly depth: 0 | 1; readonly atOnce: number }): Promise<void>
  /** A session's goal, open here or not, as dsh's goal service has it now; `undefined` for none. */
  sessionGoal(sessionId: string): Promise<GoalState | undefined>
  /** Change a session's goal, open here or not (its round limit, or pause it). */
  changeSessionGoal(sessionId: string, action: GoalKeep): Promise<void>
  /**
   * Put a session, open in this window or not, in "Edit this folder" (dsh's `workspace-write`): how a session left in
   * Full access is taken out of it once the person's settings no longer offer it.
   */
  leaveFullAccess(sessionId: string): Promise<void>
  /**
   * Follow what a running command (a job of the session's) writes, from what dsh still holds of it: `onOutput` gets
   * each piece as it comes, `onEnd` once the job has settled and all of it was read.
   */
  followJob(sessionId: string, jobId: string, listener: { onOutput(text: string): void; onEnd(): void }): Promise<Disposable>
  /**
   * Have the agent take the snapshot a session's next turn begins from, now, before a message is sent to it: waits at
   * most `timeoutMs`, and never fails (a turn is never held up for it).
   * @returns what the agent said: `taken`, `running` (the next turn begins where the running one ends), or why not.
   */
  checkpointBefore(sessionId: string, timeoutMs: number): Promise<string>
  /**
   * Have the agent take a folder's first snapshot in the background, if it has none. Never fails.
   * @returns `preparing` while that first snapshot is being taken; `ready`; `off` when checkpoints do not work there or
   * the agent did not say.
   */
  prepareCheckpoints(folder: string): Promise<'ready' | 'preparing' | 'off'>
  /** A session's turns' checkpoints in its folder, and whether checkpoints work there. */
  turnCheckpoints(folder: string, sessionId: string): Promise<{ readonly availability: CheckpointAvailability; readonly turns: readonly TurnCheckpoint[] }>
  /** A file (relative to the folder) as it was when a turn began; `undefined` when it did not exist then. */
  checkpointFile(folder: string, sessionId: string, turn: number, path: string): Promise<Uint8Array | undefined>
  /** What undoing a turn would do now. */
  undoPlan(folder: string, sessionId: string, turn: number): Promise<UndoPlan>
  /** Undo a turn as its plan (`token`) said, with `extra`: files of another owner the person ticked. */
  undoTurn(folder: string, sessionId: string, turn: number, token: string, extra: readonly string[]): Promise<UndoOutcome>
  /** Forget the checkpoints of deleted sessions. */
  forgetCheckpoints(sessionIds: readonly string[]): Promise<void>
  /**
   * The questions of the agent's network proxy for its commands (PLAN §4.5, "Ask per site"), for every session: all
   * those waiting now, each time they change, with how the agent's commands reach the network (`off` when not through
   * the proxy, or the agent cannot be asked). Following them tells the agent someone is there to answer.
   */
  onSiteQuestions(listener: (questions: readonly NetworkQuestion[], mode: NetworkMode) => void): Disposable
  /** Allow a site for its session, or deny it: `gone` when the question no longer waits. */
  answerSiteQuestion(id: string, allow: boolean): Promise<'allowed' | 'denied' | 'gone'>
  /** What a session's commands were allowed or denied, site by site (its subagents' answers are its own). */
  sessionSites(sessionId: string): Promise<readonly SiteAnswer[]>
  /** Forget a session's answer for a site: asked again next time. `gone` when there was none. */
  forgetSite(sessionId: string, site: { readonly host: string; readonly port: number }): Promise<'forgotten' | 'gone'>
  /**
   * The notices of a `.git` the agent's commands planted in a session's folder, which the agent moved aside (or could
   * not): all of them, each time they change.
   */
  onNestedGit(listener: (notices: readonly NestedGitNotice[]) => void): Disposable
  /** The person has read a notice: it goes, in every window. */
  dismissNestedGit(id: string): Promise<void>
  /**
   * Windows: the commands of folders that started before the folder's permissions were last renewed and still run, and
   * those the setting stopped: all of them, each time they change.
   */
  onWindowsCommands(listener: (state: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }) => void): Disposable
  /** Windows: stop a folder's commands from before its permissions were last renewed: those `ids` name (the note's). */
  stopOlderCommands(folder: string, ids?: readonly string[]): Promise<StopOutcome>
  /** Windows: the person has read what the setting stopped: it goes, in every window. */
  dismissWindowsCommands(id: string): Promise<void>
  /** Close this window's connection; the agent keeps running. */
  dispose(): Promise<void>
}

/** The folder may not have a session: the message says why, in the person's words, and what to do. */
export class FolderRefusedError extends Error {
  override name = 'FolderRefusedError'
}
