// The projector: dsh's session events and stream frames in, the conversation the panel draws out. A pure function
// (`project(state, input)` returns a new state and leaves the old one as it was), so that it can be tested on
// recorded sessions, event by event and frame by frame.
//
// Its input, as dsh sends it at the pinned version:
// - a follow's snapshot: the newest part of the log, and the reply being written when the follow opened;
// - the log's events, the durable record (`turn/start`, `user/message`, `assistant/message`, `tool/call`, …);
// - the model's stream, chunk by chunk, for the reply being written: transient, never saved;
// - pages of older history; and the requests for an answer this window got on dsh's `$events` stream.
//
// A reply is drawn twice over: live, from the stream's blocks, and then for good from the `assistant/message` event
// that commits it, which dsh sends before the stream's `end` (checked on every recorded session). The items keep the
// same ids from the first chunk to the commit (`b:<turn>:<step>:<block>`, `c:<turn>:<step>:<call id>`), so the panel
// never draws a reply twice. A stream attempt that dsh abandons (a retry) loses its items.
//
// A call is known by its turn, its step and its ID together: a server need not keep call IDs unique across replies
// (some take them from what the model writes). What names a call by its ID alone (an approval, a job) is joined to
// the newest call with that ID that is still running, and to none while there is none: an approval for a call this
// window has not seen yet cannot be answered.
//
// Nothing here throws on what it does not know: an unknown event or chunk type becomes a neutral notice.
import type { AssistantStreamFrame, FollowSnapshot, Interaction, QuestionsInteraction, SessionEvent, StreamChunk } from '@fieldbook/shared'
import type {
  GoalView,
  ApprovalItem,
  ContextChip,
  Conversation,
  Item,
  Mode,
  NoticeItem,
  NoticeKind,
  PlanItem,
  QuestionItem,
  QueuedMessage,
  SummaryItem,
  TextItem,
  ThinkingItem,
  TokenCount,
  ToolDetail,
  ToolItem,
  ToolKind,
  TurnOutcome,
} from '../../shared/model.ts'
import { markLineBreaks, showCodePoints, showControls } from '../../shared/text.ts'
import { isProtectedPath } from '../approvals/protected.ts'
import { changedFilesItRuns } from '../approvals/warnings.ts'
import type { TurnFigures } from '../../shared/summary.ts'
import { canSendAgain, describeFailure } from '../errors.ts'
import { readPrompt } from './prompt.ts'
import { resolveWorkdir } from '../paths.ts'
import { changeOf, detailOf, isOutside, isUnclearPath, lineChanges, parseArguments, proposedChange, resolvedPath, resultFacts, shortDiffs, shownPath, titleOf, todosOf } from './tools.ts'
import type { FileChange, Whereabouts } from './tools.ts'

// --- Input and output ---

export type ProjectorInput =
  | { readonly kind: 'snapshot'; readonly snapshot: FollowSnapshot }
  | { readonly kind: 'event'; readonly event: SessionEvent }
  | { readonly kind: 'stream'; readonly frame: AssistantStreamFrame }
  /** A page of older history, from `session/events` with `beforeSeq`. */
  | { readonly kind: 'older'; readonly events: readonly SessionEvent[]; readonly hasMore: boolean }
  /** A request on `$events` for this session that this window may answer. */
  | { readonly kind: 'interaction'; readonly interaction: Interaction }
  /** A request no longer needs this window's answer: answered, by this window or another, or ended. */
  | { readonly kind: 'interaction-gone'; readonly eventId: string }
  /** Whether the session list says the session runs: used when the log shown does not reach the turn's start. */
  | { readonly kind: 'listed-running'; readonly running: boolean }
  /**
   * Where an approval's call really acts, as the host found with symbolic links followed: its real path, whether that is
   * outside the folder, and whether it is a file other programs run (`.git/hooks`, …).
   */
  | { readonly kind: 'real-location'; readonly itemId: string; readonly path: string; readonly real: string; readonly outside: boolean; readonly protectedFile: boolean }
  /** What a running command wrote, as its job's output is followed ("Show output"). */
  | { readonly kind: 'tool-output'; readonly itemId: string; readonly text: string }

/** What is going on in the session now, for the status line. Times are in ms since 1970. */
export interface Activity {
  readonly running: boolean
  readonly turnStartedAt: number | undefined
  /** A step's request is with the server: sent, and its answer not finished. */
  readonly requestInFlight: boolean
  /** When the step began (dsh sends the request at once). */
  readonly requestSince: number | undefined
  /** The model's answer as it is written: what kind of block, since when, and how many pieces so far. */
  readonly writing:
    | {
        readonly block: 'thinking' | 'text' | 'tool-call'
        readonly since: number
        readonly lastAt: number
        /** Pieces of this block that came as they were written: a snapshot's replay is not counted. */
        readonly deltas: number
        /** When the first of them came: the writing speed is measured from it. */
        readonly measuredSince: number | undefined
        /** For a tool call being written: its tool, and what it is about so far ("retry.ts"). */
        readonly toolName: string | undefined
        readonly toolTarget: string | undefined
      }
    | undefined
  /** The newest call still running; for a command dsh runs as a job, its job, whose output can be followed. */
  readonly runningTool:
    | { readonly callId: string; readonly itemId: string; readonly tool: ToolKind; readonly title: string; readonly command: string | undefined; readonly since: number; readonly jobId: string | undefined }
    | undefined
  readonly waitingApproval: boolean
  readonly waitingQuestion: boolean
  readonly retry: { readonly attempt: number; readonly of: number; readonly since: number; readonly message: string | undefined } | undefined
  readonly compactingSince: number | undefined
  /** How the last turn ended, and when. */
  readonly lastTurn:
    | {
        readonly outcome: TurnOutcome
        readonly endedAt: number
        readonly summaryId: string
        /** Its figures, for "Done · 3 min 12 s · read …". */
        readonly figures: TurnFigures
        /** For a turn that ended in an error: what went wrong, in plain words, and whether sending again can help. */
        readonly error: { readonly text: string; readonly sendAgain: boolean } | undefined
      }
    | undefined
  /**
   * How long the server usually took to start answering a step of this session (the middle of the last few waits):
   * an estimate for a server without the status endpoint. `undefined` until two steps were measured.
   */
  readonly usualWaitMs: number | undefined
  /**
   * The last turn ended in a failure dsh lets an empty prompt continue (its own rule: the server's error, after the
   * person's message was taken and an attempt failed). Otherwise, "Continue" is a message of its own.
   */
  readonly continuable: boolean
  /** The last request's tokens, as the server counted them: what a follow-up can expect to reuse. */
  readonly lastUsage: TokenCount | undefined
  /** The subagents this session started (from dsh's catalog), by session ID, with when each was made. */
  readonly subagents: readonly Subagent[]
  /** The newest event seen, by seq; -1 before any. */
  readonly lastSeq: number
  /** The oldest event seen, for paging back. */
  readonly firstSeq: number | undefined
}

export interface Projection {
  readonly conversation: Conversation
  readonly activity: Activity
  /** What the projector keeps for itself. Not for drawing. */
  readonly memory: Memory
}

/** The session, as far as the projector needs it before any event. */
export interface ProjectionStart {
  readonly sessionId: string
  readonly cwd?: string | undefined
}

// --- What the projector remembers ---

interface TurnMemory {
  readonly turn: number
  readonly startedAt: number
  readonly steps: number
  readonly stepOpen: boolean
  readonly stepAnswered: boolean
  readonly stepStartedAt: number | undefined
  readonly usage: TokenCount | undefined
  readonly files: readonly string[]
  readonly retry: Activity['retry']
  /** Messages the turn has had: the first one is what opened it. */
  readonly messages: number
}

interface LiveBlock {
  readonly kind: 'reasoning' | 'text' | 'tool-call' | 'other'
  readonly itemId: string | undefined
  readonly startedAt: number | undefined
  readonly name: string | undefined
  readonly args: string
  /** The pieces of this block that arrived as they were written (not those a snapshot replayed), and when. */
  readonly pieces: number
  readonly firstPieceAt: number | undefined
  readonly lastPieceAt: number | undefined
}

const newBlock = (kind: LiveBlock['kind'], startedAt: number | undefined): LiveBlock => ({ kind, itemId: undefined, startedAt, name: undefined, args: '', pieces: 0, firstPieceAt: undefined, lastPieceAt: undefined })

interface LiveMemory {
  readonly attemptId: string
  readonly turn: number | undefined
  readonly step: number | undefined
  /** The index the next chunk has; a chunk below it was seen already (a follow joined while it was written). */
  readonly nextIndex: number
  readonly blocks: ReadonlyMap<number, LiveBlock>
  /** The items this attempt made, to remove if dsh abandons it. */
  readonly created: readonly string[]
  readonly firstAt: number | undefined
  readonly lastAt: number | undefined
  readonly deltas: number
  readonly current: number | undefined
}

interface CallMemory {
  readonly callId: string
  readonly name: string
  readonly args: string
  readonly exitCode: number | undefined
  readonly settled: boolean
}

interface InboxEntry {
  readonly id: string
  readonly text: string
  readonly chips: readonly ContextChip[]
  readonly user: boolean
  /** Its content as dsh holds it: what an edit keeps of it (the chips' parts). */
  readonly content: readonly unknown[]
}

export interface Memory {
  readonly start: ProjectionStart
  /** The events seen, oldest first, lightened (the parts the projector never reads are left out). */
  readonly events: readonly SessionEvent[]
  readonly lastSeq: number
  readonly now: number
  /** The session's folder. */
  readonly cwd: string | undefined
  /** The agent's working folder now: the session's folder until a `cd` moves it (`working-directory/change`). */
  readonly workdir: string | undefined
  readonly turn: TurnMemory | undefined
  readonly lastTurn: Activity['lastTurn']
  readonly lastUsage: TokenCount | undefined
  readonly live: LiveMemory | undefined
  /** The calls written, by call key: `<turn>:<step>:<call ID>`. */
  readonly calls: ReadonlyMap<string, CallMemory>
  /** The newest call with each call ID, by its key. */
  readonly latestCall: ReadonlyMap<string, string>
  /** Each background job's call, by job ID. */
  readonly jobs: ReadonlyMap<string, string>
  /** The item each request for an answer this window got was joined to, by the request's event ID. */
  readonly requestItems: ReadonlyMap<string, string>
  /** The item each `approval/asked` was joined to, by its ID (`approval/decided` names it). */
  readonly askedItems: ReadonlyMap<string, string>
  /** Files the session's file tools changed, as shown (relative to the folder when inside it). */
  readonly changed: readonly string[]
  /** Requests for an answer this window got, by event ID. */
  readonly interactions: ReadonlyMap<string, Interaction>
  readonly inbox: { readonly turn: readonly InboxEntry[]; readonly step: readonly InboxEntry[] }
  /** Messages the agent took from its inbox lately, and from which part: `step` ones were steered into a turn. */
  readonly claimed: ReadonlyMap<string, 'turn' | 'step'>
  readonly permission: string | undefined
  readonly planActive: boolean
  readonly listedRunning: boolean
  readonly compactingSince: number | undefined
  readonly subagents: readonly Subagent[]
  /** How long the server took to start answering each step lately, in ms: the newest last. */
  readonly waits: readonly number[]
  /** Unknown event types already noted in a turn: `<turn>:<type>` to the notice. */
  readonly unknown: ReadonlyMap<string, string>
  /** dsh's continuation rule, followed event by event (its `conversationContinuation` projection). */
  readonly continuation: Continuation
  /** The session's goal, as its `goal/change` events (or dsh's summary) and its rounds' messages say. */
  readonly goal: GoalMemory | undefined
}

/** A goal, as dsh records it. */
export interface GoalMemory {
  readonly id: string
  readonly revision: number
  readonly objective: string
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
  readonly maxGoalRounds: number
  readonly roundsStarted: number
  readonly blockedReason: { readonly code: string; readonly message: string } | undefined
}

/** A subagent of the session, from dsh's catalog. */
export interface Subagent {
  readonly id: string
  readonly label: string | undefined
  /** When dsh made it: its clock starts there. */
  readonly createdAt: number | undefined
}

/** What dsh's continuation rule keeps: whether the turn took the person's message, an attempt failed, how it ended. */
interface Continuation {
  readonly admitted: boolean
  readonly failedAttempt: boolean
  /** The seq of the `turn/end` an empty prompt may continue. */
  readonly ending: number | undefined
}

const NO_CONTINUATION: Continuation = { admitted: false, failedAttempt: false, ending: undefined }

/** The failures dsh lets an empty prompt continue (its fixed product policy at the pinned version). */
const CONTINUABLE_FAILURES = new Set(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED'])

// --- The projection ---

export function emptyProjection(start: ProjectionStart): Projection {
  const memory: Memory = {
    start,
    events: [],
    lastSeq: -1,
    now: 0,
    cwd: start.cwd,
    workdir: start.cwd,
    turn: undefined,
    lastTurn: undefined,
    lastUsage: undefined,
    live: undefined,
    calls: new Map(),
    latestCall: new Map(),
    jobs: new Map(),
    requestItems: new Map(),
    askedItems: new Map(),
    changed: [],
    interactions: new Map(),
    inbox: { turn: [], step: [] },
    claimed: new Map(),
    permission: undefined,
    planActive: false,
    listedRunning: false,
    compactingSince: undefined,
    subagents: [],
    waits: [],
    unknown: new Map(),
    continuation: NO_CONTINUATION,
    goal: undefined,
  }
  const conversation: Conversation = {
    sessionId: start.sessionId,
    cwd: start.cwd,
    workingDirectory: start.cwd,
    title: undefined,
    preset: undefined,
    mode: undefined,
    thinking: false,
    running: false,
    todos: undefined,
    items: [],
    queued: [],
    hasOlder: false,
    context: { window: undefined, used: undefined },
    goal: undefined,
  }
  return { conversation, memory, activity: activityOf(conversation, memory) }
}

/** The projection after one more input. The state given is not changed. */
export function project(state: Projection, input: ProjectorInput): Projection {
  const draft = new Draft(state)
  draft.apply(input)
  return draft.finish()
}

/** The projection after every input, in order. */
export function projectAll(state: Projection, inputs: Iterable<ProjectorInput>): Projection {
  let current = state
  for (const input of inputs) current = project(current, input)
  return current
}

/**
 * Where a branch from the end of a turn is cut: the seq of the `turn/end` of the turn a summary item closes, when the
 * history shown holds it.
 */
export function turnEndSeq(state: Projection, summaryId: string): number | undefined {
  const item = state.conversation.items.find((candidate) => candidate.id === summaryId)
  if (item?.kind !== 'summary' || item.turn === undefined) return undefined
  return state.memory.events.findLast((event) => event.type === 'turn/end' && whole(record(event.data)['turn']) === item.turn)?.seq
}

/** The `$events` request joined to an approval or question item, for answering it: that one, and no other. */
export function interactionFor(state: Projection, itemId: string): Interaction | undefined {
  for (const [eventId, joined] of state.memory.requestItems) if (joined === itemId) return state.memory.interactions.get(eventId)
  return undefined
}

/**
 * What an approval item was made from, unaltered (the card's copy has its hidden characters named): the agent's
 * words and the change a file tool asks for. For the host's own copy in VS Code's dialog.
 */
export function approvalSource(state: Projection, item: ApprovalItem): { readonly reason: string | undefined; readonly change: FileChange | undefined } {
  const key = item.toolItemId === undefined ? undefined : callKeyOf(item.toolItemId)
  const call = key === undefined ? undefined : state.memory.calls.get(key)
  const args = parseArguments(call?.args ?? '')
  const askedId = [...state.memory.askedItems].find(([, joined]) => joined === item.id)?.[0]
  const asked = askedId === undefined ? undefined : state.memory.events.findLast((event) => event.type === 'approval/asked' && text(record(event.data)['id']) === askedId)
  const interaction = interactionFor(state, item.id)
  const reason = (interaction?.kind === 'approval' ? interaction.reason : undefined) ?? (asked === undefined ? undefined : text(record(asked.data)['reason']))
  return { reason: agentReason(args, reason), change: call === undefined ? undefined : changeOf(call.name, args) }
}

/** Why, in the agent's words: its justification, or dsh's reason without the part dsh adds. */
function agentReason(args: Record<string, unknown> | undefined, reason: string | undefined): string | undefined {
  const justification = typeof args?.['justification'] === 'string' ? args['justification'] : undefined
  const said = justification ?? reason?.replace(/^escalate sandbox to [a-z-]+:\s*/i, '')
  return said === undefined || said === '' ? undefined : said
}

/** A call's key: its turn, its step and its ID. */
const keyOf = (turn: number | undefined, step: number | undefined, callId: string): string => `${turn ?? '-'}:${step ?? '-'}:${callId}`
/** The item a call is drawn as: a plan, questions, or a tool card. */
const callItemId = (name: string, key: string): string => (name === 'exit_plan_mode' ? `p:${key}` : name === 'ask_user_question' ? `q:${key}` : `c:${key}`)
/** The call key in an item's id (`c:<key>`, `a:<key>`, …); `undefined` for an item no call is known for (`a:x:…`). */
const callKeyOf = (itemId: string): string | undefined => (itemId.startsWith('a:x:') || itemId.startsWith('q:x:') || itemId.startsWith('p:x:') ? undefined : itemId.slice(2))
const blockId = (turn: number | undefined, step: number | undefined, index: number, seq?: number): string =>
  turn === undefined || step === undefined ? `b:e${seq ?? 0}:${index}` : `b:${turn}:${step}:${index}`

/** The longest tool output an item carries: its end. */
const OUTPUT_LIMIT = 16_000

/** Event types dsh records at the pinned version that the panel deliberately does not draw. */
const NOT_DRAWN = new Set([
  'system/message',
  'developer/message',
  'request/header',
  'sandbox/mode',
  'approval/policy',
  'workspace/changes',
  'session/title-llm-request',
  'session/end-seed',
  'compaction/prune',
  'llm/retry-started',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'deliverables/presented',
  'feedback/record',
  'feedback/message-put',
  'feedback/message-delete',
  'hook/invoked',
  'hook/result',
  'image/offload',
  'schedule/change',
  'session-log-deepseek/delivery-accepted',
  'team/member',
  'team/message/delivered',
  'team/message/queued',
  'team/mode',
  'team/task',
  'tool-workflow/agent-start',
  'tool-workflow/agent-end',
  'tool-workflow/run-start',
  'tool-workflow/run-end',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
  'web/deepseek-search-llm-request',
  'plugin:action-cards/decision',
  'plugin:worktree/created',
])

/** User messages that open a turn nobody typed, by their source. */
const WAKE_SOURCES = new Set(['tool-jobs', 'subagent-settled', 'agent-message', 'goal', 'tool-goal', 'schedule'])

/** One input applied to a copy of the state. */
class Draft {
  readonly #base: Projection
  #conversation: Conversation
  #items: Item[] | undefined
  #memory: Memory
  /** The events list, once this draft has its own copy of it. */
  #events: SessionEvent[] | undefined

  constructor(base: Projection) {
    this.#base = base
    this.#conversation = base.conversation
    this.#memory = base.memory
  }

  get items(): readonly Item[] {
    return this.#items ?? this.#conversation.items
  }

  finish(): Projection {
    let conversation = this.#conversation
    if (this.#items !== undefined) conversation = { ...conversation, items: this.#items }
    const running = this.#memory.turn !== undefined || (this.#memory.listedRunning && this.#memory.lastTurn === undefined)
    if (conversation.running !== running) conversation = { ...conversation, running }
    const queued = queuedOf(this.#memory.inbox, conversation.queued)
    if (queued !== conversation.queued) conversation = { ...conversation, queued }
    const mode = modeOf(this.#memory.permission, this.#memory.planActive)
    if (mode !== conversation.mode) conversation = { ...conversation, mode }
    if (conversation === this.#base.conversation && this.#memory === this.#base.memory) return this.#base
    return { conversation, memory: this.#memory, activity: activityOf(conversation, this.#memory) }
  }

  apply(input: ProjectorInput): void {
    switch (input.kind) {
      case 'snapshot':
        this.#snapshot(input.snapshot)
        return
      case 'event':
        if (input.event.seq > this.#memory.lastSeq) this.#event(input.event)
        return
      case 'stream':
        this.#stream(input.frame)
        return
      case 'older':
        this.#older(input.events, input.hasMore)
        return
      case 'interaction':
        this.#interaction(input.interaction)
        return
      case 'interaction-gone':
        this.#interactionGone(input.eventId)
        return
      case 'listed-running':
        if (this.#memory.listedRunning !== input.running) this.#remember({ listedRunning: input.running })
        return
      case 'real-location': {
        const card = this.#find(input.itemId, 'approval')
        // Only for what the card still says it acts on: a later look at another path changes nothing.
        if (card === undefined || (card.runsIn ?? card.path) !== input.path) return
        this.#put({
          ...card,
          realPath: input.real === input.path ? card.realPath : input.real,
          outsideFolder: card.outsideFolder || input.outside,
          // A file tool's file that really is one other programs run (a link into `.git/hooks`, say).
          confirmation: card.confirmation ?? (card.path !== undefined && input.protectedFile ? 'protected-file' : undefined),
        })
        return
      }
      case 'tool-output': {
        // Until the result comes: then it is the whole of what the command wrote.
        const tool = this.#find(input.itemId, 'tool')
        if (tool === undefined || tool.state !== 'running') return
        const output = (tool.output ?? '') + input.text
        this.#put({ ...tool, output: output.length > OUTPUT_LIMIT ? output.slice(-OUTPUT_LIMIT) : output, outputTruncated: tool.outputTruncated || output.length > OUTPUT_LIMIT, following: true })
        return
      }
    }
  }

  // --- Changing the state ---

  #remember(changes: Partial<Memory>): void {
    this.#memory = { ...this.#memory, ...changes }
  }

  #set(changes: Partial<Omit<Conversation, 'items'>>): void {
    this.#conversation = { ...this.#conversation, ...changes }
  }

  #editable(): Item[] {
    this.#items ??= [...this.#conversation.items]
    return this.#items
  }

  #indexOf(id: string): number {
    const items = this.items
    for (let index = items.length - 1; index >= 0; index -= 1) if (items[index]?.id === id) return index
    return -1
  }

  #find<K extends Item['kind']>(id: string, kind: K): Extract<Item, { kind: K }> | undefined {
    const item = this.items[this.#indexOf(id)]
    return item?.kind === kind ? (item as Extract<Item, { kind: K }>) : undefined
  }

  /** Put an item in: in its place when it is there, at the end when it is new. */
  #put(item: Item): void {
    const items = this.#editable()
    const at = this.#indexOf(item.id)
    if (at === -1) items.push(item)
    else items[at] = item
  }

  #remove(ids: Iterable<string>): void {
    const gone = new Set(ids)
    if (gone.size === 0) return
    this.#items = this.items.filter((item) => !gone.has(item.id))
  }

  #notice(id: string, notice: NoticeKind, tone: NoticeItem['tone'], text: string, time: number, detail?: string): void {
    this.#put({ kind: 'notice', id, turn: this.#memory.turn?.turn, time, notice, tone, text, detail })
  }

  #workingDirectory(directory: string): void {
    if (directory !== this.#memory.workdir) this.#remember({ workdir: directory })
    if (directory !== this.#conversation.workingDirectory) this.#set({ workingDirectory: directory })
  }

  /** Where a call written now starts from. */
  #where(): Whereabouts {
    return { folder: this.#memory.cwd, directory: this.#memory.workdir }
  }

  #tick(time: number | undefined): number {
    const now = time === undefined ? this.#memory.now : Math.max(this.#memory.now, time)
    if (now !== this.#memory.now) this.#remember({ now })
    return time ?? now
  }

  // --- Snapshots and history ---

  #snapshot(snapshot: FollowSnapshot): void {
    const fresh = this.#memory.events.length === 0
    const oldest = snapshot.events[0]?.seq
    if (!fresh && oldest !== undefined && oldest > this.#memory.lastSeq + 1 && snapshot.hasMore) {
      // The follow came back after more had happened than the snapshot holds: start again from the snapshot alone.
      this.#reset(true)
    }
    if (this.#memory.events.length === 0) {
      this.#set({ hasOlder: snapshot.hasMore, preset: snapshot.header.agentPreset ?? this.#conversation.preset })
      if (snapshot.header.cwd !== undefined) {
        this.#remember({ cwd: snapshot.header.cwd, workdir: snapshot.header.cwd })
        this.#set({ cwd: snapshot.header.cwd, workingDirectory: snapshot.header.cwd })
      }
      this.#summary(snapshot.projections)
    }
    for (const event of snapshot.events) if (event.seq > this.#memory.lastSeq) this.#event(event)
    const active = snapshot.activeAttempt
    const live = this.#memory.live
    if (active === undefined) {
      // The reply being written when the connection was lost ended meanwhile; if it was committed, its event above
      // has taken its items over.
      if (live !== undefined) this.#dropLive()
      return
    }
    if (live?.attemptId === active.attemptId && live.nextIndex >= active.nextIndex) return
    if (live !== undefined) this.#dropLive()
    this.#stream({ type: 'start', attemptId: active.attemptId, turn: active.turn, step: active.step })
    active.chunks.forEach((chunk, index) => {
      this.#stream({ type: 'chunk', attemptId: active.attemptId, index, time: undefined, chunk })
    })
  }

  #older(events: readonly SessionEvent[], hasMore: boolean): void {
    const known = new Set(this.#memory.events.map((event) => event.seq))
    const all = [...events.filter((event) => !known.has(event.seq)).map(lighten), ...this.#memory.events].sort((a, b) => a.seq - b.seq)
    const { interactions, live, listedRunning, workdir, permission, planActive, continuation, goal } = this.#memory
    const { title, thinking, todos } = this.#conversation
    const liveItems = live === undefined ? [] : this.items.filter((item) => live.created.includes(item.id))
    this.#reset(hasMore)
    this.#remember({ listedRunning })
    // What the session is now does not change for reading further back. What no event read again sets came from
    // dsh's summary (a snapshot's projections), and stays as it is.
    const seen = new Set(all.map((event) => event.type))
    if (!seen.has('working-directory/change') && workdir !== undefined) this.#workingDirectory(workdir)
    for (const event of all) this.#event(event)
    if (!seen.has('permission/preset')) this.#remember({ permission })
    if (!seen.has('plan/mode')) this.#remember({ planActive })
    if (!seen.has('session/title')) this.#set({ title })
    if (!seen.has('model/selection')) this.#set({ thinking })
    if (!seen.has('todo/write')) this.#set({ todos })
    if (!seen.has('goal/change')) this.#setGoal(goal)
    this.#remember({ continuation })
    // The reply being written is drawn from the stream, which is not kept: its items as they are now carry on.
    if (live !== undefined) {
      for (const item of liveItems) this.#put(item)
      this.#remember({ live })
    }
    for (const interaction of interactions.values()) this.#interaction(interaction)
  }

  /**
   * What dsh's summary of the session says it is now (a snapshot's projections): its mode, title, thinking and
   * working folder, which the events shown may not reach back to. The snapshot's own events, applied after, end the same.
   */
  #summary(projections: Readonly<Record<string, unknown>>): void {
    const permission = record(projections['permissions'])['currentValue']
    if (typeof permission === 'string') this.#remember({ permission })
    const plan = record(projections['plan'])['active']
    if (typeof plan === 'boolean') this.#remember({ planActive: plan })
    const title = projections['title']
    if (typeof title === 'string') this.#set({ title: showControls(title) })
    if ('modelSelection' in projections) {
      const effort = record(record(projections['modelSelection'])['next'])['reasoningEffort']
      this.#set({ thinking: typeof effort === 'string' && effort !== 'off' && effort !== 'none' && effort !== '' })
    }
    const ending = projections['conversationContinuation']
    if ('conversationContinuation' in projections) this.#remember({ continuation: { ...NO_CONTINUATION, ending: typeof ending === 'number' ? ending : undefined } })
    // Where the agent works now: a `cd` before the history shown moved it.
    const directory = projections['workingDirectory']
    if (typeof directory === 'string' && directory !== '') this.#workingDirectory(directory)
    if ('goal' in projections) {
      const summary = projections['goal']
      this.#setGoal(summary === null ? undefined : goalOf(record(record(summary)['goal']), whole(record(summary)['roundsStarted'])))
    }
  }

  #reset(hasOlder: boolean): void {
    this.#events = undefined
    const empty = emptyProjection({ ...this.#memory.start, cwd: this.#memory.cwd })
    this.#conversation = { ...empty.conversation, hasOlder, preset: this.#conversation.preset }
    this.#items = undefined
    this.#memory = empty.memory
  }

  // --- Events ---

  #event(event: SessionEvent): void {
    const time = this.#tick(event.time)
    if (this.#events === undefined || this.#memory.events !== this.#events) this.#events = [...this.#memory.events]
    this.#events.push(lighten(event))
    this.#remember({ events: this.#events, lastSeq: event.seq })
    const data = record(event.data)
    this.#continuation(event.type, data, event.seq, event.surfaceOp)
    switch (event.type) {
      case 'turn/start':
        this.#turnStart(whole(data['turn']), time)
        return
      case 'turn/end':
        this.#turnEnd(data, time)
        return
      case 'step/start': {
        const turn = this.#memory.turn ?? this.#implicitTurn(whole(data['turn']), time)
        this.#remember({ turn: { ...turn, steps: turn.steps + 1, stepOpen: true, stepAnswered: false, stepStartedAt: time } })
        return
      }
      case 'step/end': {
        const turn = this.#memory.turn
        if (turn !== undefined) this.#remember({ turn: { ...turn, stepOpen: false, retry: undefined } })
        return
      }
      case 'user/message':
        this.#userMessage(data, event.seq, time)
        return
      case 'agent/inbox/spliced':
        this.#inbox(data)
        return
      case 'assistant/message':
        this.#commit(data, event.seq, time)
        return
      case 'assistant/attempt': {
        const live = this.#memory.live
        if (live !== undefined && live.turn === whole(data['turn']) && live.step === whole(data['step'])) this.#dropLive()
        return
      }
      case 'tool/call':
        this.#toolCall(data, time)
        return
      case 'tool/result':
        this.#toolResult(data, time)
        return
      case 'job/registered':
        this.#jobRegistered(data)
        return
      case 'job/settled':
        this.#jobSettled(data, time)
        return
      case 'approval/asked':
        this.#approvalAsked(data, time)
        return
      case 'approval/decided':
        this.#approvalDecided(data)
        return
      case 'todo/write':
        this.#set({ todos: todosOf(data['todos']) })
        return
      case 'plan/mode':
        this.#remember({ planActive: data['active'] === true })
        return
      case 'permission/preset':
        if (typeof data['preset'] === 'string') this.#remember({ permission: data['preset'] })
        return
      case 'model/selection': {
        const effort = data['reasoningEffort']
        this.#set({ thinking: typeof effort === 'string' && effort !== 'off' && effort !== 'none' && effort !== '' })
        return
      }
      case 'agent-preset/selected':
        if (typeof data['preset'] === 'string') this.#set({ preset: data['preset'] })
        else if (typeof data['id'] === 'string') this.#set({ preset: data['id'] })
        return
      case 'session/title':
        // The model writes the title: it is drawn among Fieldbook's own words, with its hidden characters named.
        if (typeof data['title'] === 'string') this.#set({ title: showControls(data['title']) })
        return
      case 'request/context': {
        const window = whole(data['contextWindow'])
        if (window !== undefined) this.#set({ context: { ...this.#conversation.context, window } })
        return
      }
      case 'compaction/start':
        this.#remember({ compactingSince: time })
        this.#notice(`n:compaction:${text(data['compactionId']) ?? event.seq}`, 'compaction', 'info', 'Summarising the conversation so far, to keep it within the model\'s window…', time)
        return
      case 'compaction/summary':
        return
      case 'compaction/end':
        this.#remember({ compactingSince: undefined })
        // A summary that failed (cut off, or empty): dsh keeps the conversation as it was (PLAN §4.12).
        if (data['error'] !== undefined && data['error'] !== null) this.#notice(`n:compaction:${text(data['compactionId']) ?? event.seq}`, 'compaction', 'warning', 'The server could not summarise this long session, so it goes on as it was. Starting fresh will work: "Continue in a new session".', time)
        else this.#notice(`n:compaction:${text(data['compactionId']) ?? event.seq}`, 'compaction', 'info', 'The conversation so far was summarised: the model now reads the summary and the newest part.', time)
        return
      case 'llm/retry':
        this.#retry(data, time)
        return
      case 'subagent/catalog': {
        const id = text(data['childId'])
        if (id !== undefined && !this.#memory.subagents.some((child) => child.id === id)) {
          this.#remember({ subagents: [...this.#memory.subagents, { id, label: text(data['label']) ?? text(data['name']), createdAt: finite(data['childCreatedAt']) }] })
        }
        return
      }
      case 'goal/change':
        this.#goal(data, event.seq, time)
        return
      case 'working-directory/change': {
        const cwd = text(data['cwd'])
        if (cwd !== undefined && cwd !== '') this.#workingDirectory(cwd)
        return
      }
      case 'command/run':
        return
      case 'command/done':
        if (data['kind'] === 'error' && typeof data['text'] === 'string') this.#notice(`n:${event.seq}`, 'mode', 'warning', showControls(data['text']), time)
        return
      default:
        if (!NOT_DRAWN.has(event.type)) this.#unknown(event.type, event.seq, time)
    }
  }

  /** dsh's continuation rule, as its `conversationContinuation` projection applies it. */
  #continuation(type: string, data: Record<string, unknown>, seq: number, surfaceOp: string | undefined): void {
    const state = this.#memory.continuation
    let next = state
    switch (type) {
      case 'turn/start':
        next = NO_CONTINUATION
        break
      case 'step/start':
      case 'assistant/message':
        if (state.failedAttempt) next = { ...state, failedAttempt: false }
        break
      case 'user/message': {
        const source = text(record(data['source'])['kind'])
        const content = Array.isArray(data['content']) ? data['content'] : []
        // As dsh: only a message appended to the conversation counts.
        if (!state.admitted && surfaceOp === 'append' && ((source === 'user' && content.length > 0) || (source === 'retry' && content.length === 0))) next = { ...state, admitted: true }
        break
      }
      case 'assistant/attempt':
        if (!state.failedAttempt) next = { ...state, failedAttempt: true }
        break
      case 'turn/end': {
        const reason = record(data['reason'])
        const code = text(record(reason['error'])['code'])
        const continuable = reason['kind'] === 'error' && code !== undefined && CONTINUABLE_FAILURES.has(code) && state.admitted && state.failedAttempt
        next = { ...NO_CONTINUATION, ending: continuable ? seq : undefined }
        break
      }
      default:
        break
    }
    if (next !== state) this.#remember({ continuation: next })
  }

  #turnStart(turnNumber: number | undefined, time: number): void {
    const turn: TurnMemory = {
      turn: turnNumber ?? (this.#memory.turn?.turn ?? 0) + 1,
      startedAt: time,
      steps: 0,
      stepOpen: false,
      stepAnswered: false,
      stepStartedAt: undefined,
      usage: undefined,
      files: [],
      retry: undefined,
      messages: 0,
    }
    this.#remember({ turn })
  }

  /** A turn whose start is before the history shown: what follows still belongs to it. */
  #implicitTurn(turnNumber: number | undefined, time: number): TurnMemory {
    this.#turnStart(turnNumber, time)
    return this.#memory.turn as TurnMemory
  }

  #turnEnd(data: Record<string, unknown>, time: number): void {
    const turn = this.#memory.turn ?? this.#implicitTurn(whole(data['turn']), time)
    const reason = record(data['reason'])
    const kind = text(reason['kind']) ?? 'unknown'
    const outcome = outcomeOf(kind)
    const failure = record(reason['error'])
    const error = kind === 'error' ? describeFailure({ code: text(failure['code']), message: text(failure['message']), status: whole(failure['status']) }) : undefined
    // What the turn left unfinished ends with it.
    const items = this.#editable()
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item === undefined || (item.turn !== turn.turn && item.turn !== undefined)) continue
      if (item.kind === 'tool' && (item.state === 'running' || item.state === 'preparing')) {
        items[index] = { ...item, state: 'cancelled', endedAt: item.endedAt ?? time }
      } else if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming) {
        items[index] = { ...item, streaming: false }
      } else if (item.kind === 'approval' && item.state === 'waiting') {
        items[index] = { ...item, state: 'gone', answerable: false }
      } else if (item.kind === 'question' && item.state === 'waiting') {
        items[index] = { ...item, state: 'gone', answerable: false }
      } else if (item.kind === 'plan' && item.state === 'proposed') {
        items[index] = { ...item, state: 'set-aside', answerable: false }
      }
    }
    const summary: SummaryItem = {
      kind: 'summary',
      id: `s:${turn.turn}`,
      turn: turn.turn,
      time,
      outcome,
      reason: kind === 'aborted' ? `aborted:${text(record(reason['reason'])['kind']) ?? 'unknown'}` : kind,
      durationMs: Math.max(0, time - turn.startedAt),
      tokens: turn.usage,
      steps: turn.steps,
      filesChanged: turn.files.map(showControls),
      error,
    }
    this.#put(summary)
    const said = kind === 'error' ? { code: text(failure['code']), message: text(failure['message']), status: whole(failure['status']) } : undefined
    this.#remember({
      turn: undefined,
      lastTurn: {
        outcome,
        endedAt: time,
        summaryId: summary.id,
        figures: { files: turn.files.length, durationMs: summary.durationMs, tokens: summary.tokens },
        error: said === undefined || error === undefined ? undefined : { text: error, sendAgain: canSendAgain(said) },
      },
      compactingSince: undefined,
    })
  }

  #userMessage(data: Record<string, unknown>, seq: number, time: number): void {
    const source = record(data['source'])
    const kind = text(source['kind'])
    const turn = this.#memory.turn
    // The turn's first message is what opened it (dsh records it after the step's start).
    const opening = turn !== undefined && turn.messages === 0
    if (turn !== undefined) this.#remember({ turn: { ...turn, messages: turn.messages + 1 } })
    if (kind === 'user') {
      const { text: typed, chips } = readPrompt(data['content'])
      const id = text(data['id'])
      // Steered: taken from the part of the inbox that goes into a running turn. Without the inbox in view (history
      // that starts later), a message after the turn's first step was steered into it.
      const from = id === undefined ? undefined : this.#memory.claimed.get(id)
      // A message that opened its turn went into none: steered while nothing ran, it began a turn of its own.
      const steered = !opening && (from === undefined ? (turn?.steps ?? 0) > 1 : from === 'step')
      this.#put({ kind: 'user', id: `u:${id ?? seq}`, turn: turn?.turn, time, text: typed, chips, steered })
      return
    }
    if (kind === undefined) return
    if (kind === 'retry') {
      if (opening) this.#notice(`n:${text(data['id']) ?? seq}`, 'woke', 'info', 'The turn the server failed goes on.', time)
      return
    }
    if (!WAKE_SOURCES.has(kind)) {
      // Something else opened a turn: said, by dsh's name for it. Within a turn, such messages are dsh's own context.
      if (opening) this.#notice(`n:${text(data['id']) ?? seq}`, 'woke', 'info', `A turn began that you did not start (the agent says it came from "${showControls(kind)}").`, time)
      return
    }
    if (kind === 'goal') this.#goalRound(source)
    const summary = text(source['summary'])
    const content = readPrompt(data['content']).text
    let what: string
    switch (kind) {
      case 'tool-jobs': {
        const label = /\(\w+: ([^)\n]*)\) finished/.exec(content)?.[1]
        what = label === undefined ? 'A background command finished' : `A background command finished (\`${showCodePoints(label.length > 80 ? `${label.slice(0, 80)}…` : label)}\`)`
        break
      }
      case 'subagent-settled':
        what = 'A subagent finished'
        break
      case 'agent-message':
        what = 'A message came from another agent of this session'
        break
      case 'goal': {
        const round = whole(source['round'])
        const of = this.#memory.goal?.maxGoalRounds
        what = round === undefined ? 'The agent works on toward its goal' : `The agent works on toward its goal (round ${round}${of === undefined ? '' : ` of ${of}`})`
        break
      }
      case 'tool-goal':
        what = 'The goal changed'
        break
      default:
        what = 'A scheduled task began'
    }
    const sentence = kind === 'goal' ? `${what}.` : opening ? `${what}, so the agent continued.` : `${what}.`
    this.#notice(`n:${text(data['id']) ?? seq}`, 'woke', 'info', sentence, time, summary)
  }

  #inbox(data: Record<string, unknown>): void {
    const target = data['target'] === 'next-step' ? 'step' : data['target'] === 'next-turn' ? 'turn' : undefined
    if (target === undefined) return
    const start = whole(data['start']) ?? 0
    const removed = whole(data['removedCount']) ?? 0
    const inserted = Array.isArray(data['inserted'])
      ? data['inserted'].flatMap((entry): InboxEntry[] => {
          const fields = record(entry)
          const id = text(fields['id'])
          if (id === undefined) return []
          const content = Array.isArray(fields['content']) ? (fields['content'] as readonly unknown[]) : []
          const { text: typed, chips } = readPrompt(content)
          return [{ id, text: typed, chips, user: text(record(fields['source'])['kind']) === 'user', content }]
        })
      : []
    const list = [...this.#memory.inbox[target]]
    const taken = list.splice(start, removed, ...inserted)
    const claimed = new Map(this.#memory.claimed)
    for (const entry of taken) claimed.set(entry.id, target)
    // Only the last few matter: a message is taken just before it enters the conversation.
    for (const id of [...claimed.keys()].slice(0, Math.max(0, claimed.size - 32))) claimed.delete(id)
    this.#remember({ inbox: { ...this.#memory.inbox, [target]: list }, claimed })
  }

  #commit(data: Record<string, unknown>, seq: number, time: number): void {
    const turnNumber = whole(data['turn'])
    const step = whole(data['step'])
    const message = record(data['message'])
    const content = Array.isArray(message['content']) ? message['content'] : []
    const live = this.#memory.live !== undefined && this.#memory.live.turn === turnNumber && this.#memory.live.step === step ? this.#memory.live : undefined
    const timing = streamTiming(data['stream'])
    const kept = new Set<string>()
    const lastText = content.reduce<number>((last, block, index) => (record(block)['type'] === 'text' ? index : last), -1)
    content.forEach((block, index) => {
      const fields = record(block)
      const id = blockId(turnNumber, step, index, seq)
      const liveBlock = live?.blocks.get(index)
      switch (fields['type']) {
        case 'reasoning': {
          // The stream's own times when this window saw the block begin; otherwise dsh's record of the stream.
          const started = liveBlock?.startedAt ?? timing.get(index)?.start ?? this.#find(id, 'thinking')?.time ?? time
          const old = this.#find(id, 'thinking')
          const durationMs = old?.durationMs ?? timing.get(index)?.duration
          this.#put({ kind: 'thinking', id, turn: turnNumber, time: started, text: text(fields['text']) ?? '', streaming: false, durationMs })
          kept.add(id)
          return
        }
        case 'text': {
          const old = this.#find(id, 'text')
          this.#put({
            kind: 'text',
            id,
            turn: turnNumber,
            time: liveBlock?.startedAt ?? timing.get(index)?.start ?? old?.time ?? time,
            text: text(fields['text']) ?? '',
            streaming: false,
            interrupted: data['interrupted'] === true && index === lastText,
          })
          kept.add(id)
          return
        }
        case 'tool-call': {
          const callId = text(fields['id'])
          const name = text(fields['name'])
          if (callId === undefined || name === undefined) return
          const args = text(fields['arguments']) ?? ''
          const key = this.#callWritten(callId, name, args, turnNumber, step, liveBlock?.startedAt ?? timing.get(index)?.start ?? time, true, true)
          kept.add(callItemId(name, key))
          return
        }
        default:
          this.#unknown(`block:${text(fields['type']) ?? '?'}`, seq, time)
      }
    })
    if (live !== undefined) {
      this.#remove(live.created.filter((id) => !kept.has(id)))
      this.#remember({ live: undefined })
    }
    // How long the server took to start answering this step: from the step's start to the reply's first piece.
    const started = this.#memory.turn?.stepStartedAt
    const firstPiece = live?.firstAt ?? Math.min(...[...timing.values()].map((block) => block.start))
    if (started !== undefined && Number.isFinite(firstPiece) && firstPiece >= started) this.#remember({ waits: [...this.#memory.waits, firstPiece - started].slice(-9) })
    const usage = usageOf(data['usage'])
    const turn = this.#memory.turn
    if (turn !== undefined) {
      this.#remember({ turn: { ...turn, stepAnswered: true, retry: undefined, usage: usage === undefined ? turn.usage : addUsage(turn.usage, usage) } })
    }
    if (usage !== undefined) {
      this.#remember({ lastUsage: usage })
      this.#set({ context: { ...this.#conversation.context, used: usage.read + usage.reused } })
    }
  }

  /** The key of a call written in a turn and a step; where either is not said, the turn and step running now. */
  #keyOf(callId: string, turn: number | undefined, step: number | undefined): string {
    const running = this.#memory.turn
    return keyOf(turn ?? running?.turn, step ?? (running === undefined || running.steps === 0 ? undefined : running.steps), callId)
  }

  /**
   * The call something names by its ID alone (an approval, a job) is about: the newest call with that ID, and only
   * while it runs (one that has finished was asked about already). `undefined` while this window has not seen it.
   */
  #runningCall(callId: string | undefined): string | undefined {
    if (callId === undefined) return undefined
    const key = this.#memory.latestCall.get(callId)
    if (key === undefined) return undefined
    const call = this.#memory.calls.get(key)
    const item = call === undefined ? undefined : this.items[this.#indexOf(callItemId(call.name, key))]
    if (item === undefined) return undefined
    if (item.kind === 'tool' && item.state !== 'running') return undefined
    if (item.kind === 'question' && item.state !== 'waiting') return undefined
    if (item.kind === 'plan' && item.state !== 'proposed') return undefined
    return key
  }

  /**
   * The call a request for answers that names none is about (dsh names it only for a timed wait): the newest call
   * asking the same questions that still waits, and no other request is joined to.
   */
  #askingCall(interaction: QuestionsInteraction): string | undefined {
    const asked = interaction.questions.map((question) => question.id).join('\n')
    const taken = new Set([...this.#memory.requestItems].filter(([eventId]) => eventId !== interaction.eventId).map(([, id]) => id))
    const items = this.items
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item?.kind !== 'question' || item.state !== 'waiting' || taken.has(item.id)) continue
      const key = callKeyOf(item.id)
      if (key !== undefined && item.questions.map((question) => question.id).join('\n') === asked) return key
    }
    return undefined
  }

  /** A call the model has written (live, or committed): its card, or its plan or questions. Returns its key. */
  #callWritten(callId: string, name: string, args: string, turn: number | undefined, step: number | undefined, time: number, complete: boolean, exactTime = false): string {
    const key = this.#keyOf(callId, turn, step)
    const id = callItemId(name, key)
    const parsed = parseArguments(args)
    if (name === 'exit_plan_mode') {
      const old = this.#find(id, 'plan')
      const markdown = typeof parsed?.['plan'] === 'string' ? parsed['plan'] : ''
      const plan: PlanItem = { kind: 'plan', id, turn, time: exactTime ? time : (old?.time ?? time), callId, title: planTitle(markdown), markdown, state: old?.state ?? 'proposed', answerable: old?.answerable ?? false }
      this.#put(plan)
    } else if (name === 'ask_user_question') {
      const old = this.#find(id, 'question')
      const question: QuestionItem = {
        kind: 'question',
        id,
        turn,
        time: exactTime ? time : (old?.time ?? time),
        callId,
        questions: questionsOf(parsed?.['questions']),
        state: old?.state ?? 'waiting',
        answerable: old?.answerable ?? false,
      }
      this.#put(question)
    } else {
      const old = this.#find(id, 'tool')
      const detail = old !== undefined && old.state !== 'preparing' && !complete ? old.detail : mergeDetail(old?.detail, detailOf(name, parsed, args, this.#where()))
      const state = old !== undefined && old.state !== 'preparing' ? old.state : complete ? 'running' : 'preparing'
      const item: ToolItem = {
        kind: 'tool',
        id,
        turn: old?.turn ?? turn,
        time: exactTime ? time : (old?.time ?? time),
        callId,
        name,
        title: titleOf(name, detail, this.#memory.cwd, state),
        state,
        detail,
        endedAt: old?.endedAt,
        output: old?.output,
        outputTruncated: old?.outputTruncated ?? false,
        errorCode: old?.errorCode,
        following: old?.following ?? false,
      }
      this.#put(item)
    }
    if (this.#memory.latestCall.get(callId) !== key) this.#remember({ latestCall: new Map([...this.#memory.latestCall, [callId, key]]) })
    if (complete) {
      const calls = new Map(this.#memory.calls)
      const known = calls.get(key)
      calls.set(key, { callId, name, args, exitCode: known?.exitCode, settled: known?.settled ?? true })
      this.#remember({ calls })
      // A request for an answer that came before this window saw its call is joined to it now (questions that name no
      // call, by the questions they ask).
      for (const [eventId, interaction] of this.#memory.interactions) {
        const joined = this.#memory.requestItems.get(eventId)
        if (interaction.kind === 'other' || joined === undefined || callKeyOf(joined) !== undefined) continue
        const named = interaction.kind === 'questions' ? (interaction.callId ?? reviewedCall(interaction)) : interaction.callId
        if (named === callId || (interaction.kind === 'questions' && named === undefined && name === 'ask_user_question')) this.#interaction(interaction)
      }
    }
    return key
  }

  #toolCall(data: Record<string, unknown>, time: number): void {
    const callId = text(data['callId'])
    const name = text(data['name'])
    if (callId === undefined || name === undefined) return
    const args = typeof data['arguments'] === 'string' ? data['arguments'] : JSON.stringify(data['arguments'] ?? null)
    const key = this.#callWritten(callId, name, args, whole(data['turn']), whole(data['step']), time, true)
    const tool = this.#find(`c:${key}`, 'tool')
    if (tool !== undefined && tool.state === 'preparing') this.#put({ ...tool, state: 'running' })
  }

  #toolResult(data: Record<string, unknown>, time: number): void {
    const message = record(data['message'])
    const callId = text(message['toolCallId']) ?? text(record(message['source'])['callId'])
    if (callId === undefined) return
    const facts = resultFacts(data)
    // The call by its turn and step when the result says them and the call is known by them; otherwise the newest.
    const said = this.#keyOf(callId, whole(data['turn']), whole(data['step']))
    const key = this.#memory.calls.has(said) ? said : (this.#memory.latestCall.get(callId) ?? said)
    const call = this.#memory.calls.get(key)
    const plan = this.#find(`p:${key}`, 'plan')
    if (plan !== undefined) {
      // dsh's own words for each ending (dsh-plan-mode): approved; dismissed (the turn ends, plan mode stays); and
      // otherwise a failure the model reads, "keep planning" among them.
      const state = facts.failed ? 'rejected' : /^Plan approved/i.test(facts.output) ? 'approved' : /dismissed the plan review/i.test(facts.output) ? 'set-aside' : 'rejected'
      this.#put({ ...plan, state, answerable: false })
      return
    }
    const question = this.#find(`q:${key}`, 'question')
    if (question !== undefined) {
      this.#put({ ...question, state: 'answered', answerable: false })
      return
    }
    let tool = this.#find(`c:${key}`, 'tool')
    if (tool === undefined) {
      // A result whose call is before the history shown.
      const name = call?.name ?? 'tool'
      const detail = detailOf(name, parseArguments(call?.args ?? ''), call?.args ?? '', this.#where())
      tool = { kind: 'tool', id: `c:${key}`, turn: whole(data['turn']) ?? this.#memory.turn?.turn, time, callId, name, title: titleOf(name, detail, this.#memory.cwd, 'running'), state: 'running', detail, endedAt: undefined, output: undefined, outputTruncated: false, errorCode: undefined, following: false }
    }
    let detail: ToolDetail = tool.detail
    let failed = facts.failed
    switch (detail.tool) {
      case 'command': {
        const exitCode = call?.exitCode ?? facts.exitCode
        // Where it ran, as dsh says.
        const runsIn = facts.cwd ?? detail.runsIn
        detail = { ...detail, exitCode, runsIn, outsideFolder: isOutside(runsIn, this.#memory.cwd) }
        failed = failed || (exitCode !== undefined && exitCode !== 0)
        break
      }
      case 'edit': {
        const counts = facts.diffs.reduce((sum, diff) => {
          const one = lineChanges(diff.oldText, diff.newText)
          return { added: sum.added + one.added, removed: sum.removed + one.removed }
        }, { added: 0, removed: 0 })
        const content = parseArguments(call?.args ?? '')?.['content']
        const created = facts.created
        const added = created && typeof content === 'string' ? content.split('\n').length - (content.endsWith('\n') ? 1 : 0) : counts.added
        detail = { ...detail, path: facts.path ?? detail.path, created, added, removed: counts.removed, diffs: shortDiffs(facts.diffs) }
        if (!failed) this.#changed(shownPath(facts.path ?? detail.path, this.#memory.cwd))
        break
      }
      case 'search':
        detail = { ...detail, found: facts.found }
        break
      default:
        break
    }
    const quiet = !failed && (detail.tool === 'read' || detail.tool === 'edit' || detail.tool === 'todo')
    const output = quiet ? undefined : facts.output.length > OUTPUT_LIMIT ? facts.output.slice(-OUTPUT_LIMIT) : facts.output
    // A call stopped with its turn did not fail: it was stopped, whether it had begun ("tool call aborted") or not
    // ("aborted before dispatch").
    const state = facts.aborted ? 'cancelled' : failed ? 'failed' : 'done'
    this.#put({
      ...tool,
      state,
      detail,
      title: titleOf(tool.name, detail, this.#memory.cwd, state),
      endedAt: time,
      output: output === '' ? undefined : output,
      outputTruncated: !quiet && facts.output.length > OUTPUT_LIMIT,
      errorCode: facts.errorCode,
      following: false,
    })
  }

  #changed(path: string): void {
    if (path === '') return
    if (!this.#memory.changed.includes(path)) this.#remember({ changed: [...this.#memory.changed, path] })
    const turn = this.#memory.turn
    if (turn !== undefined && !turn.files.includes(path)) this.#remember({ turn: { ...turn, files: [...turn.files, path] } })
  }

  #jobRegistered(data: Record<string, unknown>): void {
    const jobId = text(data['jobId'])
    const callId = text(record(data['toolCall'])['callId'])
    // A job starts while its call runs: the newest call with that ID.
    const key = callId === undefined ? undefined : this.#memory.latestCall.get(callId)
    if (jobId === undefined || key === undefined) return
    this.#remember({ jobs: new Map([...this.#memory.jobs, [jobId, key]]) })
    const call = this.#memory.calls.get(key)
    if (call !== undefined) this.#remember({ calls: new Map([...this.#memory.calls, [key, { ...call, settled: false }]]) })
  }

  #jobSettled(data: Record<string, unknown>, time: number): void {
    const callId = text(record(data['toolCall'])['callId'])
    const key = this.#memory.jobs.get(text(data['jobId']) ?? '') ?? (callId === undefined ? undefined : this.#memory.latestCall.get(callId))
    if (key === undefined) return
    const code = /exit code: (-?\d+)/.exec(text(data['detail']) ?? '')
    const exitCode = code === null ? undefined : Number(code[1])
    const calls = new Map(this.#memory.calls)
    const call = calls.get(key)
    if (call !== undefined) calls.set(key, { ...call, exitCode: exitCode ?? call.exitCode, settled: true })
    this.#remember({ calls })
    const tool = this.#find(`c:${key}`, 'tool')
    if (tool === undefined || tool.detail.tool !== 'command') return
    if (tool.state === 'done' || tool.state === 'failed' || tool.state === 'cancelled') {
      // It went on running after its call had answered: a background command, now finished.
      const failed = text(data['status']) === 'failed' || (exitCode !== undefined && exitCode !== 0)
      this.#put({ ...tool, detail: { ...tool.detail, background: true, exitCode: exitCode ?? tool.detail.exitCode }, state: failed ? 'failed' : 'done', endedAt: whole(data['finishedAt']) ?? time })
    }
  }

  #approvalAsked(data: Record<string, unknown>, time: number): void {
    const callId = text(data['callId'])
    const askedId = text(data['id']) ?? `${time}`
    // dsh records it while the call it is about runs: that call (the newest with its ID), when it is known.
    const key = this.#runningCall(callId)
    const id = key === undefined ? `a:x:${askedId}` : `a:${key}`
    const known = this.#memory.askedItems.has(askedId)
    this.#remember({ askedItems: new Map([...this.#memory.askedItems, [askedId, id]]) })
    const old = this.#find(id, 'approval')
    const toolName = text(data['toolName']) ?? old?.toolName ?? 'tool'
    const joined = [...this.#memory.requestItems.values()].includes(id)
    // A second question about the same call (Fieldbook's guard asks after dsh's sandbox did, say) waits for its own
    // answer: the card is asked again, whatever the first answer was.
    const again = old !== undefined && !known
    this.#put(this.#approvalItem(id, key, callId, toolName, text(data['reason']), old?.time ?? time, again ? 'waiting' : (old?.state ?? 'waiting'), joined))
  }

  /**
   * An approval's card. `key` is its call's, when known; `joined` says a request this window can answer is joined to
   * it. It can be answered only then, and only once its call is known: what would run is shown before it can be
   * allowed.
   */
  #approvalItem(id: string, key: string | undefined, callId: string | undefined, toolName: string, reason: string | undefined, time: number, state: ApprovalItem['state'], joined: boolean): ApprovalItem {
    const call = key === undefined ? undefined : this.#memory.calls.get(key)
    const args = parseArguments(call?.args ?? '')
    const command = typeof args?.['command'] === 'string' ? args['command'] : undefined
    const path = typeof args?.['file_path'] === 'string' ? args['file_path'] : undefined
    // A web tool's question is about what it sends: the words searched for, or the page's address.
    const sent = toolName.startsWith('mcp__') ? (typeof args?.['query'] === 'string' ? args['query'] : typeof args?.['url'] === 'string' ? args['url'] : undefined) : undefined
    const subject = command ?? path ?? sent ?? call?.args ?? ''
    const said = agentReason(args, reason)
    const fullAccess = args?.['sandbox_permissions'] === 'danger-full-access' || /^escalate sandbox to danger-full-access/i.test(reason ?? '')
    // Where it acts, resolved as dsh will: against the agent's working folder now.
    const runsIn = command === undefined ? undefined : resolveWorkdir(typeof args?.['workdir'] === 'string' ? args['workdir'] : undefined, this.#memory.workdir)
    const file = command === undefined && path !== undefined ? resolvedPath(path, this.#memory.workdir) : undefined
    // Fieldbook's guard says why it asks: a file other programs run, wherever the path's spelling leads.
    const guarded = /: other programs run what is in it$/.test(reason ?? '')
    const confirmation = fullAccess ? 'full-access' : guarded || (file !== undefined && isProtectedPath(file, this.#memory.cwd)) ? 'protected-file' : undefined
    const turn = key === undefined ? undefined : whole(Number(key.split(':')[0]))
    return {
      kind: 'approval',
      id,
      turn: turn ?? this.#memory.turn?.turn,
      time,
      callId,
      toolItemId: key === undefined ? undefined : callItemId(call?.name ?? toolName, key),
      callKnown: call !== undefined,
      toolName,
      subject,
      // What runs, with every character but printable ASCII as its code point; a path with its hidden characters named.
      subjectShown: markLineBreaks(command === undefined ? showControls(subject) : showCodePoints(subject)),
      subjectLines: subject.split('\n').length,
      fullAccess,
      runsIn,
      path: file,
      realPath: undefined,
      outsideFolder: isOutside(runsIn ?? file, this.#memory.cwd),
      background: command !== undefined && args?.['run_in_background'] === true,
      change: call === undefined ? undefined : proposedChange(call.name, args),
      reason: said === undefined ? undefined : showControls(said),
      changedFilesItRuns: command === undefined ? [] : changedFilesItRuns(command, this.#memory.changed, toolName === 'pwsh' ? 'pwsh' : 'bash').map(showControls),
      state,
      answerable: state === 'waiting' && joined && call !== undefined,
      confirmation,
      ...(path !== undefined && command === undefined && isUnclearPath(path) ? { pathUnclear: true } : {}),
      // Fieldbook's guard's own words, which name the file a change really lands in (`l/../config (.git/config)`).
      ...(guarded && reason !== undefined ? { guardReason: showControls(reason) } : {}),
    }
  }

  #approvalDecided(data: Record<string, unknown>): void {
    const decided = text(data['id'])
    const outcome = text(data['outcome'])
    const id = decided === undefined ? undefined : this.#memory.askedItems.get(decided)
    const item = id === undefined ? undefined : this.#find(id, 'approval')
    if (item === undefined) return
    this.#put({ ...item, state: outcome === 'allowed-once' || outcome === 'allowed' ? 'allowed' : outcome === 'rejected' ? 'denied' : 'gone', answerable: false })
  }

  #retry(data: Record<string, unknown>, time: number): void {
    const failure = record(data['failure'])
    const attempt = whole(data['retry']) ?? 1
    const of = whole(data['maxRetries']) ?? attempt
    const message = describeFailure({ code: text(failure['code']), message: text(failure['message']), status: whole(failure['status']) })
    const turn = this.#memory.turn
    if (turn !== undefined) this.#remember({ turn: { ...turn, retry: { attempt, of, since: time, message } } })
    const id = `n:retry:${whole(data['turn']) ?? turn?.turn ?? 0}:${whole(data['step']) ?? turn?.steps ?? 0}`
    this.#notice(id, 'retry', 'warning', `The server didn't answer. Trying again (${attempt} of ${of}).`, time, message)
  }

  #goal(data: Record<string, unknown>, seq: number, time: number): void {
    const operation = text(data['operation'])
    if (operation === 'clear') {
      const cleared = this.#memory.goal
      this.#setGoal(undefined)
      if (cleared !== undefined) this.#notice(`n:${seq}`, 'goal', 'info', `Goal cleared: ${showControls(cleared.objective)}`, time)
      return
    }
    const next = goalOf(record(data['goal']), whole(data['roundsStarted']))
    if (next === undefined || operation === undefined) return
    const before = this.#memory.goal
    this.#setGoal(before !== undefined && before.id === next.id ? { ...next, roundsStarted: Math.max(next.roundsStarted, before.roundsStarted) } : next)
    const objective = showControls(next.objective)
    if (operation === 'block') {
      this.#notice(`n:${seq}`, 'goal', 'warning', `Goal stopped: ${goalBlocked(next) ?? 'the agent cannot go on.'}`, time, objective)
      return
    }
    const said: Record<string, string> = { create: 'Goal set', complete: 'Goal reached', pause: 'Goal paused', resume: 'Goal resumed', edit: 'Goal changed' }
    const limit = operation === 'create' || operation === 'edit' ? ` (at most ${next.maxGoalRounds} ${next.maxGoalRounds === 1 ? 'round' : 'rounds'})` : ''
    this.#notice(`n:${seq}`, 'goal', 'info', `${said[operation] ?? 'Goal changed'}${limit}: ${objective}`, time)
  }

  /** A round of the goal began: dsh counts it when its message is recorded. */
  #goalRound(source: Record<string, unknown>): void {
    const goal = this.#memory.goal
    const round = whole(source['round'])
    if (goal === undefined || round === undefined || text(source['goalId']) !== goal.id) return
    if (round > goal.roundsStarted) this.#setGoal({ ...goal, roundsStarted: round })
  }

  #setGoal(goal: GoalMemory | undefined): void {
    this.#remember({ goal })
    this.#set({ goal: goalView(goal) })
  }

  #unknown(type: string, seq: number, time: number): void {
    const key = `${this.#memory.turn?.turn ?? '-'}:${type}`
    const existing = this.#memory.unknown.get(key)
    const old = existing === undefined ? undefined : this.#find(existing, 'notice')
    const count = old === undefined ? 1 : Number(/\((\d+) times\)$/.exec(old.text)?.[1] ?? '1') + 1
    const id = old?.id ?? `n:unknown:${seq}`
    this.#notice(id, 'unknown', 'info', `The agent recorded something this version of Fieldbook does not show: "${type}"${count > 1 ? ` (${count} times)` : ''}`, old?.time ?? time)
    if (existing === undefined) this.#remember({ unknown: new Map([...this.#memory.unknown, [key, id]]) })
  }

  // --- The stream ---

  #stream(frame: AssistantStreamFrame): void {
    switch (frame.type) {
      case 'start': {
        if (this.#memory.live !== undefined && this.#memory.live.attemptId !== frame.attemptId) this.#dropLive()
        if (this.#memory.live?.attemptId === frame.attemptId) return
        this.#remember({
          live: { attemptId: frame.attemptId, turn: frame.turn, step: frame.step, nextIndex: 0, blocks: new Map(), created: [], firstAt: undefined, lastAt: undefined, deltas: 0, current: undefined },
        })
        return
      }
      case 'chunk': {
        const live = this.#memory.live
        if (live === undefined || live.attemptId !== frame.attemptId || frame.index < live.nextIndex) return
        const time = this.#tick(frame.time)
        this.#remember({ live: { ...live, nextIndex: frame.index + 1, firstAt: live.firstAt ?? frame.time, lastAt: frame.time ?? live.lastAt } })
        this.#chunk(frame.chunk, time, frame.time)
        return
      }
      case 'end': {
        const live = this.#memory.live
        if (live === undefined || live.attemptId !== frame.attemptId) return
        if (frame.outcome === 'abandoned') {
          this.#dropLive()
          return
        }
        // Committed: its event came first and took the items over; anything left stops being written.
        for (const id of live.created) {
          const item = this.items[this.#indexOf(id)]
          if ((item?.kind === 'text' || item?.kind === 'thinking') && item.streaming) this.#put({ ...item, streaming: false })
        }
        this.#remember({ live: undefined })
        return
      }
      case 'unknown':
        this.#unknown('stream frame', this.#memory.lastSeq, this.#memory.now)
        return
    }
  }

  #chunk(chunk: StreamChunk, time: number, exact: number | undefined): void {
    const live = this.#memory.live
    if (live === undefined) return
    switch (chunk.type) {
      case 'block-start': {
        const kind = chunk.blockType === 'reasoning' || chunk.blockType === 'text' || chunk.blockType === 'tool-call' ? chunk.blockType : 'other'
        const block = newBlock(kind, exact)
        this.#setBlock(chunk.index, block, kind === 'other' ? live.current : chunk.index)
        if (kind === 'reasoning' || kind === 'text') this.#ensureTextItem(chunk.index, kind, time)
        return
      }
      case 'text-delta':
      case 'reasoning-delta': {
        const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
        if (live.blocks.get(chunk.index) === undefined) this.#setBlock(chunk.index, newBlock(kind, exact), chunk.index)
        const id = this.#ensureTextItem(chunk.index, kind, time)
        const item = this.items[this.#indexOf(id)]
        if (item?.kind === 'text' || item?.kind === 'thinking') this.#put({ ...item, text: item.text + chunk.text })
        this.#countDelta(chunk.index, exact)
        return
      }
      case 'tool-call-delta': {
        const block = live.blocks.get(chunk.index) ?? newBlock('tool-call', exact)
        const name = block.name ?? chunk.name ?? 'tool'
        const args = block.args + chunk.argumentsDelta
        const itemId = callItemId(name, this.#keyOf(chunk.id, live.turn, live.step))
        const isNew = this.#indexOf(itemId) === -1
        this.#setBlock(chunk.index, { ...block, kind: 'tool-call', name, args, itemId }, chunk.index)
        this.#callWritten(chunk.id, name, args, live.turn, live.step, block.startedAt ?? time, false)
        if (isNew) this.#created(itemId)
        this.#countDelta(chunk.index, exact)
        return
      }
      case 'block-end': {
        const block = live.blocks.get(chunk.index)
        if (block?.itemId === undefined) return
        const item = this.items[this.#indexOf(block.itemId)]
        if (item?.kind === 'thinking') {
          const durationMs = exact !== undefined && block.startedAt !== undefined ? Math.max(0, exact - block.startedAt) : undefined
          this.#put({ ...item, streaming: false, durationMs })
        } else if (item?.kind === 'text') {
          this.#put({ ...item, streaming: false })
        }
        return
      }
      case 'usage':
      case 'finish':
        return
      case 'unknown': {
        const id = `n:${live.attemptId}:unknown`
        if (this.#indexOf(id) === -1) this.#notice(id, 'unknown', 'info', 'The model\'s stream held something this version of Fieldbook does not show.', time)
        return
      }
    }
  }

  #setBlock(index: number, block: LiveBlock, current: number | undefined): void {
    const live = this.#memory.live
    if (live === undefined) return
    const blocks = new Map(live.blocks)
    blocks.set(index, block)
    this.#remember({ live: { ...live, blocks, current } })
  }

  /** One more piece of a block; `exact` is when it was written, for a piece that came as it was (not replayed). */
  #countDelta(index: number, exact: number | undefined): void {
    const live = this.#memory.live
    if (live === undefined) return
    const block = live.blocks.get(index)
    let blocks = live.blocks
    if (block !== undefined && exact !== undefined) {
      const counted = new Map(live.blocks)
      counted.set(index, { ...block, pieces: block.pieces + 1, firstPieceAt: block.firstPieceAt ?? exact, lastPieceAt: exact })
      blocks = counted
    }
    this.#remember({ live: { ...live, blocks, deltas: live.deltas + 1, current: index } })
  }

  #created(id: string): void {
    const live = this.#memory.live
    if (live !== undefined && !live.created.includes(id)) this.#remember({ live: { ...live, created: [...live.created, id] } })
  }

  /** The item a reasoning or text block draws into, made when it is not there yet. */
  #ensureTextItem(index: number, kind: 'reasoning' | 'text', time: number): string {
    const live = this.#memory.live as LiveMemory
    const block = live.blocks.get(index)
    const id = blockId(live.turn, live.step, index)
    if (block !== undefined && block.itemId !== id) this.#setBlock(index, { ...block, itemId: id }, index)
    if (this.#indexOf(id) !== -1) return id
    const item: ThinkingItem | TextItem =
      kind === 'reasoning'
        ? { kind: 'thinking', id, turn: live.turn, time, text: '', streaming: true, durationMs: undefined }
        : { kind: 'text', id, turn: live.turn, time, text: '', streaming: true, interrupted: false }
    this.#put(item)
    this.#created(id)
    return id
  }

  /** The attempt being written ends without a commit: what it drew goes. */
  #dropLive(): void {
    const live = this.#memory.live
    if (live === undefined) return
    this.#remove(live.created)
    this.#remember({ live: undefined })
  }

  // --- Requests for an answer ---

  /**
   * A request for an answer this window can give: joined to the call it names, the newest with its ID that is still
   * running. Before this window has seen that call, its card says so and cannot be answered; it is joined to the call
   * when the call comes.
   */
  #interaction(interaction: Interaction): void {
    if (interaction.kind === 'other') return
    const interactions = new Map(this.#memory.interactions)
    interactions.set(interaction.eventId, interaction)
    this.#remember({ interactions })
    const review = interaction.kind === 'questions' ? reviewOf(interaction) : undefined
    const key =
      review !== undefined
        ? this.#runningCall(review.callId)
        : interaction.kind === 'questions' && interaction.callId === undefined
          ? this.#askingCall(interaction)
          : this.#runningCall(interaction.callId)
    const prefix = interaction.kind === 'approval' ? 'a' : review !== undefined ? 'p' : 'q'
    const id = key === undefined ? `${prefix}:x:${interaction.eventId}` : `${prefix}:${key}`
    const previous = this.#memory.requestItems.get(interaction.eventId)
    if (previous !== undefined && previous !== id) this.#remove([previous])
    if (previous !== id) this.#remember({ requestItems: new Map([...this.#memory.requestItems, [interaction.eventId, id]]) })
    if (interaction.kind === 'approval') {
      const old = this.#find(id, 'approval')
      if (old !== undefined) {
        if (old.state === 'waiting') this.#put({ ...old, answerable: old.callKnown })
        // A new request about a call already answered: dsh asks again (the guard after the sandbox), and it waits.
        else if (previous === undefined) this.#put(this.#approvalItem(id, key, interaction.callId, interaction.toolName, interaction.reason, old.time, 'waiting', true))
        return
      }
      this.#put(this.#approvalItem(id, key, interaction.callId, interaction.toolName, interaction.reason, this.#memory.now, 'waiting', true))
    } else if (review !== undefined) {
      // A plan's review: the plan's card answers it. Before this window has seen the call, the request's own copy of
      // the plan is drawn, so that it can be read and answered.
      const old = this.#find(id, 'plan')
      this.#put(
        old !== undefined
          ? { ...old, answerable: old.state === 'proposed' }
          : { kind: 'plan', id, turn: this.#memory.turn?.turn, time: this.#memory.now, callId: review.callId, title: planTitle(review.plan), markdown: review.plan, state: 'proposed', answerable: true },
      )
    } else if (interaction.kind === 'questions') {
      const old = this.#find(id, 'question')
      const questions = interaction.questions.map((question) => ({
        id: question.id,
        question: showControls(question.question),
        header: question.header === undefined ? undefined : showControls(question.header),
        detail: question.detail === undefined ? undefined : showControls(question.detail),
        options: question.options.map((option) => ({ label: showControls(option.label), description: option.description === undefined ? undefined : showControls(option.description) })),
        multiSelect: question.multiSelect,
      }))
      this.#put(
        old !== undefined
          ? { ...old, answerable: old.state === 'waiting', questions: questions.length > 0 ? questions : old.questions }
          : { kind: 'question', id, turn: this.#memory.turn?.turn, time: this.#memory.now, callId: interaction.callId, questions, state: 'waiting', answerable: true },
      )
    }
  }

  #interactionGone(eventId: string): void {
    const interaction = this.#memory.interactions.get(eventId)
    if (interaction === undefined) return
    const interactions = new Map(this.#memory.interactions)
    interactions.delete(eventId)
    const requestItems = new Map(this.#memory.requestItems)
    const id = requestItems.get(eventId)
    requestItems.delete(eventId)
    this.#remember({ interactions, requestItems })
    if (id === undefined) return
    const item = this.items[this.#indexOf(id)]
    if (item?.kind === 'approval' || item?.kind === 'question' || item?.kind === 'plan') this.#put({ ...item, answerable: false })
  }
}

// --- Helpers ---

function activityOf(conversation: Conversation, memory: Memory): Activity {
  const turn = memory.turn
  const live = memory.live
  let runningTool: Activity['runningTool']
  let waitingApproval = false
  let waitingQuestion = false
  if (conversation.running) {
    for (let index = conversation.items.length - 1; index >= 0; index -= 1) {
      const item = conversation.items[index]
      if (item === undefined) continue
      if (turn !== undefined && item.turn !== undefined && item.turn < turn.turn) break
      if (item.kind === 'tool' && item.state === 'running' && runningTool === undefined) {
        const key = callKeyOf(item.id)
        const jobId = [...memory.jobs].find(([, call]) => call === key)?.[0]
        runningTool = { callId: item.callId, itemId: item.id, tool: item.detail.tool, title: item.title, command: item.detail.tool === 'command' ? item.detail.command : undefined, since: item.time, jobId }
      }
      if (item.kind === 'approval' && item.state === 'waiting') waitingApproval = true
      if (item.kind === 'question' && item.state === 'waiting') waitingQuestion = true
      if (item.kind === 'plan' && item.state === 'proposed' && item.answerable) waitingQuestion = true
    }
  }
  let writing: Activity['writing']
  const block = live?.current === undefined ? undefined : live.blocks.get(live.current)
  if (live !== undefined && block !== undefined && block.kind !== 'other' && live.firstAt !== undefined) {
    const target = block.kind === 'tool-call' ? (parseArguments(block.args)?.['file_path'] ?? toolTargetOf(block.args)) : undefined
    writing = {
      block: block.kind === 'reasoning' ? 'thinking' : block.kind,
      since: block.startedAt ?? live.firstAt,
      lastAt: block.lastPieceAt ?? live.lastAt ?? live.firstAt,
      deltas: block.pieces,
      measuredSince: block.firstPieceAt,
      toolName: block.name,
      toolTarget: typeof target === 'string' ? target : undefined,
    }
  }
  return {
    running: conversation.running,
    turnStartedAt: turn?.startedAt,
    requestInFlight: turn !== undefined && turn.stepOpen && !turn.stepAnswered,
    requestSince: turn?.stepStartedAt,
    writing,
    runningTool,
    waitingApproval,
    waitingQuestion,
    retry: turn?.retry,
    compactingSince: memory.compactingSince,
    lastTurn: memory.lastTurn,
    usualWaitMs: memory.waits.length < 2 ? undefined : middle(memory.waits),
    continuable: memory.continuation.ending !== undefined,
    lastUsage: memory.lastUsage,
    subagents: memory.subagents,
    lastSeq: memory.lastSeq,
    firstSeq: memory.events[0]?.seq,
  }
}

/** The middle of some numbers. */
function middle(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const half = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[half] ?? 0) : ((sorted[half - 1] ?? 0) + (sorted[half] ?? 0)) / 2
}

function toolTargetOf(args: string): string | undefined {
  const match = /"(?:file_path|path|command|pattern)"\s*:\s*"([^"\\]{1,200})/.exec(args)
  return match?.[1]
}

/** Whether content holds only text: dsh's edit of a queued message takes text alone. */
function isTextOnly(content: readonly unknown[]): boolean {
  return content.every((part) => record(part)['type'] === 'text' && typeof record(part)['text'] === 'string')
}

/**
 * A waiting message's content with its words changed and its chips kept: for dsh's edit, which takes text alone. The
 * words the panel shows are every part but the chips' (readPrompt), so all of those are replaced. `undefined` when it
 * no longer waits, or holds more than text.
 */
export function editedQueued(state: Projection, id: string, words: string): readonly { readonly type: 'text'; readonly text: string }[] | undefined {
  const entry = [...state.memory.inbox.step, ...state.memory.inbox.turn].find((candidate) => candidate.id === id && candidate.user)
  if (entry === undefined || !isTextOnly(entry.content)) return undefined
  const chips = entry.content.slice(1).flatMap((part) => {
    const said = String(record(part)['text'])
    return readPrompt([{ type: 'text', text: '' }, { type: 'text', text: said }]).chips.length > 0 ? [{ type: 'text' as const, text: said }] : []
  })
  return [{ type: 'text', text: words }, ...chips]
}

/** A plan review's request: the call it is about (dsh names it in the review's intent) and the plan it shows. */
function reviewOf(interaction: QuestionsInteraction): { readonly callId: string | undefined; readonly plan: string } | undefined {
  const question = interaction.questions.find((candidate) => candidate.planReview !== undefined)
  if (question === undefined) return undefined
  return { callId: interaction.callId ?? reviewedCall(interaction), plan: question.detail ?? '' }
}

function reviewedCall(interaction: QuestionsInteraction): string | undefined {
  for (const question of interaction.questions) {
    const callId = text(record(question.intent)['callId'])
    if (question.planReview !== undefined && callId !== undefined && callId !== '') return callId
  }
  return undefined
}

/** A plan's own name: its first Markdown heading, with its hidden characters named. */
export function planTitle(markdown: string): string | undefined {
  for (const line of markdown.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (match?.[1] !== undefined) return showControls(match[1])
  }
  return undefined
}

function queuedOf(inbox: Memory['inbox'], previous: readonly QueuedMessage[]): readonly QueuedMessage[] {
  const next: QueuedMessage[] = [
    ...inbox.step.filter((entry) => entry.user).map((entry) => ({ id: entry.id, text: entry.text, chips: entry.chips, steering: true, editable: isTextOnly(entry.content) })),
    ...inbox.turn.filter((entry) => entry.user).map((entry) => ({ id: entry.id, text: entry.text, chips: entry.chips, steering: false, editable: isTextOnly(entry.content) })),
  ]
  const same = next.length === previous.length && next.every((entry, index) => {
    const old = previous[index]
    return old !== undefined && old.id === entry.id && old.text === entry.text && old.steering === entry.steering && old.editable === entry.editable && old.chips.length === entry.chips.length
  })
  return same ? previous : next
}

function modeOf(permission: string | undefined, planActive: boolean): Mode | undefined {
  // No sandbox is said as such, plan mode or not: plan mode's own rules are words to the model, not a sandbox.
  if (permission === 'danger-full-access') return 'fullAccess'
  if (planActive) return 'plan'
  switch (permission) {
    case 'workspace-write':
      return 'edit'
    case 'read-only':
      return 'askBeforeEdits'
    case 'danger-full-access':
      return 'fullAccess'
    default:
      return undefined
  }
}

function outcomeOf(kind: string): TurnOutcome {
  switch (kind) {
    case 'completed':
      return 'completed'
    case 'aborted':
      return 'stopped'
    case 'error':
      return 'error'
    case 'max-tokens':
      return 'max-tokens'
    case 'blocked':
      return 'blocked'
    case 'interrupted':
      return 'interrupted'
    case 'forked':
      return 'forked'
    default:
      return 'other'
  }
}

function usageOf(value: unknown): TokenCount | undefined {
  const usage = record(value)
  const read = whole(usage['inputTokens'])
  const written = whole(usage['outputTokens'])
  if (read === undefined || written === undefined) return undefined
  return { read, reused: whole(usage['cacheReadTokens']) ?? 0, written }
}

function addUsage(total: TokenCount | undefined, more: TokenCount): TokenCount {
  return total === undefined ? more : { read: total.read + more.read, reused: total.reused + more.reused, written: total.written + more.written }
}

function questionsOf(value: unknown): QuestionItem['questions'] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry, index) => {
    const fields = record(entry)
    const question = text(fields['question'])
    if (question === undefined) return []
    const shown = (value: string | undefined): string | undefined => (value === undefined ? undefined : showControls(value))
    const options = Array.isArray(fields['options'])
      ? fields['options'].flatMap((option) => {
          const label = text(record(option)['label'])
          return label === undefined ? [] : [{ label: showControls(label), description: shown(text(record(option)['description'])) }]
        })
      : []
    return [{ id: text(fields['id']) ?? `${index}`, question: showControls(question), header: shown(text(fields['header'])), detail: shown(text(fields['detail'])), options, multiSelect: fields['multiSelect'] === true || fields['multi_select'] === true }]
  })
}

/** A finished call's details, keeping what the result added when the call is written again. */
function mergeDetail(old: ToolDetail | undefined, next: ToolDetail): ToolDetail {
  if (old === undefined || old.tool !== next.tool) return next
  if (old.tool === 'command' && next.tool === 'command') return { ...next, exitCode: old.exitCode, background: old.background || next.background }
  return next
}

/** When each block of a committed reply began, and how long it took, from dsh's timed compact stream. */
function streamTiming(value: unknown): Map<number, { start: number; duration: number | undefined }> {
  const timing = new Map<number, { start: number; end: number; explicit: boolean }>()
  if (!Array.isArray(value)) return new Map()
  for (const entry of value) {
    const fields = record(entry)
    if (fields['type'] === 'chunk') {
      const chunk = record(fields['chunk'])
      const index = whole(chunk['index'])
      const time = finite(fields['time'])
      if (index === undefined || time === undefined) continue
      const known = timing.get(index)
      if (chunk['type'] === 'block-start') timing.set(index, { start: time, end: known?.end ?? time, explicit: known?.explicit ?? false })
      if (chunk['type'] === 'block-end') timing.set(index, { start: known?.start ?? time, end: time, explicit: true })
      continue
    }
    const index = whole(fields['index'])
    const time0 = finite(fields['time0'])
    if (index === undefined || time0 === undefined) continue
    const gaps = Array.isArray(fields['dt']) ? fields['dt'].reduce<number>((sum, gap) => sum + (typeof gap === 'number' ? gap : 0), 0) : 0
    const known = timing.get(index)
    timing.set(index, { start: Math.min(known?.start ?? time0, time0), end: known?.explicit === true ? known.end : Math.max(known?.end ?? 0, time0 + gaps), explicit: known?.explicit ?? false })
  }
  return new Map([...timing].map(([index, { start, end }]) => [index, { start, duration: Math.max(0, end - start) }]))
}

/** An event as the projector keeps it: the parts it never reads (prompts, tool lists, failed attempts) left out. */
function lighten(event: SessionEvent): SessionEvent {
  switch (event.type) {
    case 'request/header':
    case 'system/message':
    case 'developer/message':
      return { ...event, data: {} }
    case 'assistant/attempt':
      return { ...event, data: {} }
    default:
      return event
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function whole(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** A goal from dsh's record of it; `undefined` when it is not one. */
function goalOf(goal: Record<string, unknown>, roundsStarted: number | undefined): GoalMemory | undefined {
  const id = text(goal['id'])
  const objective = text(goal['objective'])
  const phase = text(goal['phase'])
  const maxGoalRounds = whole(goal['maxGoalRounds'])
  if (id === undefined || objective === undefined || maxGoalRounds === undefined || (phase !== 'active' && phase !== 'paused' && phase !== 'blocked' && phase !== 'complete')) return undefined
  const reason = record(goal['blockedReason'])
  const code = text(reason['code'])
  const message = text(reason['message'])
  return {
    id,
    revision: whole(goal['revision']) ?? 0,
    objective,
    phase,
    maxGoalRounds,
    roundsStarted: roundsStarted ?? 0,
    blockedReason: code === undefined ? undefined : { code, message: message ?? '' },
  }
}

/** Why a goal stopped, in the panel's words; the agent's own reason said as its. */
export function goalBlocked(goal: GoalMemory): string | undefined {
  const reason = goal.blockedReason
  if (goal.phase !== 'blocked' || reason === undefined) return undefined
  if (reason.code === 'round-limit') return `it ran its ${goal.maxGoalRounds} ${goal.maxGoalRounds === 1 ? 'round' : 'rounds'}, its limit.`
  if (reason.code === 'model-reported') return `the agent says it cannot go on: "${showControls(reason.message)}"`
  return `the agent stopped it (${showControls(reason.code)}): ${showControls(reason.message)}`
}

/** The goal, as the panel draws it: none once complete. */
function goalView(goal: GoalMemory | undefined): GoalView | undefined {
  if (goal === undefined || goal.phase === 'complete') return undefined
  return {
    objective: showControls(goal.objective),
    phase: goal.phase,
    rounds: goal.roundsStarted,
    maxRounds: goal.maxGoalRounds,
    blocked: goalBlocked(goal),
    exhausted: goal.phase === 'blocked' && goal.blockedReason?.code === 'round-limit',
    waiting: false,
  }
}
