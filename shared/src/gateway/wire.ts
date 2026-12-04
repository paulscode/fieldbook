// What dsh's web gateway sends, as it is at the pinned dsh (0.2.2-rc.5), and readers for it.
//
// The shapes come from dsh's own source (dsh-api-gateway/src/stream-protocol.ts for the socket and the `$events`
// stream, dsh-api-session-controller/src/types.ts for sessions, dsh-llm/src/types.ts for the model's stream) and
// were checked against the frames of recorded sessions.
//
// Nothing here throws on content it does not know. dsh adds event types, chunk types and fields from release to
// release; anything unknown comes through as it is (`unknown`, or a value of kind 'unknown'), for the caller to
// show neutrally or to ignore.

// --- Reading untyped values ---

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function whole(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

// --- The socket: /api/remote.mux ---

/** dsh's account of a failed stream or call. */
export interface WireFailure {
  readonly code: string
  readonly message: string
  readonly details: unknown
}

/** One frame dsh sends on the mux socket, for one logical stream. */
export type MuxServerFrame =
  | { readonly type: 'item'; readonly streamId: string; readonly value: unknown }
  | { readonly type: 'end'; readonly streamId: string }
  | { readonly type: 'error'; readonly streamId: string; readonly error: WireFailure }

/** @returns the frame, or `undefined` for text that is not a frame dsh sends. */
export function parseMuxFrame(raw: string): MuxServerFrame | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const streamId = nonEmpty(value['streamId'])
  if (streamId === undefined) return undefined
  switch (value['type']) {
    case 'item':
      return { type: 'item', streamId, value: value['value'] }
    case 'end':
      return { type: 'end', streamId }
    case 'error': {
      const failure = wireFailure(value['error'])
      return failure === undefined ? undefined : { type: 'error', streamId, error: failure }
    }
    default:
      return undefined
  }
}

/** @returns dsh's `{code, message, details}`, or `undefined` when the value is not one. */
export function wireFailure(value: unknown): WireFailure | undefined {
  if (!isRecord(value)) return undefined
  const code = nonEmpty(value['code'])
  const message = text(value['message'])
  if (code === undefined || message === undefined) return undefined
  return { code, message, details: value['details'] }
}

// --- The `$events` stream: notices for every session, and requests that need an answer ---

/** The first item of the `$events` stream. */
export interface EventsReady {
  readonly type: 'ready'
  /** Names this stream when it answers a request (`$events/result`). */
  readonly clientId: string
  /** The person's home folder on the agent's computer; dsh uses it to shorten paths. */
  readonly home: string | undefined
}

/** A notice: something happened; nothing is expected back. */
export interface EventsEmit {
  readonly type: 'emit'
  readonly event: string
  readonly args: readonly unknown[]
}

/** A request that waits for an answer from one client: an approval, or questions for the person. */
export interface EventsWaterfall {
  readonly type: 'waterfall'
  readonly event: string
  /** Names the request in the answer. */
  readonly eventId: string
  /** The session that asks. dsh's agent IDs are session IDs. */
  readonly agentId: string
  readonly request: Readonly<Record<string, unknown>>
}

/** A request delivered earlier needs no answer from this client any more: another client answered, or it ended. */
export interface EventsCancel {
  readonly type: 'cancel'
  readonly eventId: string
}

export type EventsItem =
  | EventsReady
  | EventsEmit
  | EventsWaterfall
  | EventsCancel
  | { readonly type: 'unknown'; readonly value: unknown }

export function parseEventsItem(value: unknown): EventsItem {
  if (!isRecord(value)) return { type: 'unknown', value }
  switch (value['type']) {
    case 'ready': {
      const clientId = nonEmpty(value['clientId'])
      if (clientId === undefined) break
      const host = value['host']
      return { type: 'ready', clientId, home: isRecord(host) ? text(host['home']) : undefined }
    }
    case 'emit': {
      const event = nonEmpty(value['event'])
      const args = value['args']
      if (event === undefined || !Array.isArray(args)) break
      return { type: 'emit', event, args }
    }
    case 'waterfall': {
      const event = nonEmpty(value['event'])
      const eventId = nonEmpty(value['eventId'])
      const agentId = nonEmpty(value['agentId'])
      const request = value['request']
      if (event === undefined || eventId === undefined || agentId === undefined || !isRecord(request)) break
      return { type: 'waterfall', event, eventId, agentId, request }
    }
    case 'cancel': {
      const eventId = nonEmpty(value['eventId'])
      if (eventId === undefined) break
      return { type: 'cancel', eventId }
    }
  }
  return { type: 'unknown', value }
}

/** One row of the session list, and of `api-session/added`. */
export interface SessionSummary {
  readonly sessionId: string
  /** The project folder the session works in. */
  readonly cwd: string | undefined
  readonly updatedAt: number | undefined
  /** A turn is running: the model is answering, a tool runs, or the session waits for an answer. */
  readonly running: boolean
  /** No turn has started yet. */
  readonly blank: boolean
  /** dsh has the session's agent loaded. */
  readonly agentAvailable: boolean
  /** Set on a subagent's session: the session that started it. */
  readonly parentSessionId: string | undefined
  readonly origin: 'subagent' | undefined
  /** The session's title, when dsh sent one. */
  readonly title: string | undefined
  /** dsh's summary values (token use, permission mode, preset, ...), as dsh sent them. */
  readonly projections: Readonly<Record<string, unknown>>
}

/** @returns the row, or `undefined` when the value has no session ID. */
export function parseSessionSummary(value: unknown): SessionSummary | undefined {
  if (!isRecord(value)) return undefined
  const sessionId = nonEmpty(value['sessionId'])
  if (sessionId === undefined) return undefined
  const hints = value['projections']
  const values = isRecord(hints) && isRecord(hints['values']) ? hints['values'] : {}
  return {
    sessionId,
    cwd: text(value['cwd']),
    updatedAt: finite(value['updatedAt']),
    running: value['running'] === true,
    blank: value['blank'] === true,
    agentAvailable: value['agentAvailable'] === true,
    parentSessionId: nonEmpty(value['parentSessionId']),
    origin: value['origin'] === 'subagent' ? 'subagent' : undefined,
    title: text(values['title']),
    projections: values,
  }
}

/** A notice about the session list, read from an `emit` item. */
export type SessionNotice =
  | { readonly kind: 'added'; readonly session: SessionSummary }
  | { readonly kind: 'removed'; readonly sessionId: string }
  | { readonly kind: 'status'; readonly sessionId: string; readonly running: boolean }
  | { readonly kind: 'activity'; readonly sessionId: string; readonly updatedAt: number }
  | { readonly kind: 'error'; readonly sessionId: string; readonly message: string }

/** @returns the notice, or `undefined` for an emit that is not about the session list or is malformed. */
export function sessionNotice(emit: EventsEmit): SessionNotice | undefined {
  const [first, second] = emit.args
  const sessionId = nonEmpty(first)
  switch (emit.event) {
    case 'api-session/added': {
      const session = parseSessionSummary(first)
      return session === undefined ? undefined : { kind: 'added', session }
    }
    case 'api-session/removed':
      return sessionId === undefined ? undefined : { kind: 'removed', sessionId }
    case 'api-session/status': {
      const running = flag(second)
      return sessionId === undefined || running === undefined ? undefined : { kind: 'status', sessionId, running }
    }
    case 'api-session/activity': {
      const updatedAt = finite(second)
      return sessionId === undefined || updatedAt === undefined ? undefined : { kind: 'activity', sessionId, updatedAt }
    }
    case 'api-session/error': {
      const message = text(second)
      return sessionId === undefined || message === undefined ? undefined : { kind: 'error', sessionId, message }
    }
    default:
      return undefined
  }
}

/** How a person answers an approval: once, or not at all. dsh has no "always". */
export type ApprovalDecision = 'allowed-once' | 'rejected'

/** dsh asks whether a tool call may leave the sandbox (`approval/request`). */
export interface ApprovalInteraction {
  readonly kind: 'approval'
  readonly eventId: string
  readonly sessionId: string
  readonly toolName: string
  /** The tool call it is about, as in the session's `tool/call` event. */
  readonly callId: string | undefined
  /** Why, in the words of whatever asked (for an escalation, the model's justification). */
  readonly reason: string | undefined
  /** The same in the person's language, when dsh has it. */
  readonly displayReason: string | undefined
}

/** One choice offered with a question. */
export interface QuestionOption {
  readonly label: string
  readonly description: string | undefined
}

/** One question in a `user-questions/request`. */
export interface Question {
  readonly id: string
  readonly question: string
  readonly detail: string | undefined
  readonly header: string | undefined
  readonly options: readonly QuestionOption[]
  readonly multiSelect: boolean
  /** Set when the question is a plan to review: the option that approves it. Every other option declines. */
  readonly planReview: { readonly approve: string } | undefined
  /** dsh's presentation hint, as it sent it. */
  readonly intent: unknown
}

/** dsh asks the person questions (`ask_user_question`), or asks them to review a plan (`user-questions/request`). */
export interface QuestionsInteraction {
  readonly kind: 'questions'
  readonly eventId: string
  readonly sessionId: string
  readonly questions: readonly Question[]
  /** The tool call it is about, when dsh says. */
  readonly callId: string | undefined
}

/** A request this client does not know how to show. It can still be declined. */
export interface OtherInteraction {
  readonly kind: 'other'
  readonly event: string
  readonly eventId: string
  readonly sessionId: string
  readonly request: Readonly<Record<string, unknown>>
}

export type Interaction = ApprovalInteraction | QuestionsInteraction | OtherInteraction

/** Read a waterfall as the interaction it asks for. */
export function interactionOf(item: EventsWaterfall): Interaction {
  const { event, eventId, agentId: sessionId, request } = item
  if (event === 'approval/request') {
    const toolName = nonEmpty(request['toolName'])
    if (toolName !== undefined) {
      const display = request['displayReason']
      return {
        kind: 'approval',
        eventId,
        sessionId,
        toolName,
        callId: nonEmpty(request['callId']),
        reason: text(request['reason']),
        displayReason: isRecord(display) ? text(display['en']) : undefined,
      }
    }
  }
  if (event === 'user-questions/request' && Array.isArray(request['questions'])) {
    const questions = request['questions'].map(parseQuestion)
    if (questions.every((question) => question !== undefined)) {
      const wait = request['wait']
      return {
        kind: 'questions',
        eventId,
        sessionId,
        questions,
        callId: isRecord(wait) ? nonEmpty(wait['callId']) : undefined,
      }
    }
  }
  return { kind: 'other', event, eventId, sessionId, request }
}

function parseQuestion(value: unknown): Question | undefined {
  if (!isRecord(value)) return undefined
  const id = nonEmpty(value['id'])
  const question = text(value['question'])
  if (id === undefined || question === undefined) return undefined
  const options = Array.isArray(value['options'])
    ? value['options'].flatMap((option): QuestionOption[] => {
        if (!isRecord(option)) return []
        const label = text(option['label'])
        return label === undefined ? [] : [{ label, description: text(option['description']) }]
      })
    : []
  const intent = value['intent']
  const approve = isRecord(intent) && intent['kind'] === 'plan-review' ? text(intent['approve']) : undefined
  return {
    id,
    question,
    detail: text(value['detail']),
    header: text(value['header']),
    options,
    multiSelect: value['multiSelect'] === true,
    planReview: approve === undefined ? undefined : { approve },
    intent,
  }
}

// --- A session's log, and the model's stream as it is written ---

/** One event of a session's durable log (`session.v4`). `data` depends on `type`; unknown types are normal. */
export interface SessionEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
  /** How dsh put the event on the session's surface (`append`, …), when it says. */
  readonly surfaceOp?: string | undefined
}

/** @returns the event, or `undefined` when the value is not one. */
export function parseSessionEvent(value: unknown): SessionEvent | undefined {
  if (!isRecord(value)) return undefined
  const type = nonEmpty(value['type'])
  const seq = whole(value['seq'])
  const time = finite(value['time'])
  if (type === undefined || seq === undefined || time === undefined) return undefined
  const surfaceOp = nonEmpty(value['surfaceOp'])
  return surfaceOp === undefined ? { type, seq, time, data: value['data'] } : { type, seq, time, data: value['data'], surfaceOp }
}

/** The events of a history page or snapshot (`[{type: 'event', event}]`), leaving out anything else. */
export function eventsOfRecords(records: unknown): SessionEvent[] {
  if (!Array.isArray(records)) return []
  return records.flatMap((record): SessionEvent[] => {
    if (!isRecord(record) || record['type'] !== 'event') return []
    const event = parseSessionEvent(record['event'])
    return event === undefined ? [] : [event]
  })
}

/** What a session is, from the snapshot that opens a follow. */
export interface SessionHeader {
  readonly id: string
  readonly cwd: string | undefined
  readonly createdAt: number | undefined
  readonly agentPreset: string | undefined
  readonly parentSession: string | undefined
  readonly origin: 'subagent' | undefined
}

/** A reply being written when a follow opened: what was written so far, and where live chunks continue. */
export interface ActiveAttempt {
  readonly attemptId: string
  readonly turn: number | undefined
  readonly step: number | undefined
  /** The index the next live chunk has: chunks 0 to nextIndex - 1 are in `chunks`. */
  readonly nextIndex: number
  /** The chunks written so far, expanded from dsh's compact form. */
  readonly chunks: readonly StreamChunk[]
}

/** The first item of a follow: the newest part of the log, and the reply being written, if any. */
export interface FollowSnapshot {
  readonly type: 'snapshot'
  readonly header: SessionHeader
  /** The seq of the last event the snapshot covers. */
  readonly cursor: number
  readonly events: readonly SessionEvent[]
  /** Older events exist; page back with `session/events`. */
  readonly hasMore: boolean
  /** dsh's summary values at the snapshot, as it sent them. */
  readonly projections: Readonly<Record<string, unknown>>
  readonly activeAttempt: ActiveAttempt | undefined
}

/** The model's stream, chunk by chunk. Never saved by dsh: a follow that opens later gets a snapshot instead. */
export type AssistantStreamFrame =
  | {
      readonly type: 'start'
      readonly attemptId: string
      readonly turn: number | undefined
      readonly step: number | undefined
    }
  | {
      readonly type: 'chunk'
      readonly attemptId: string
      /** 0 for the attempt's first chunk, then one more for each. */
      readonly index: number
      readonly time: number | undefined
      readonly chunk: StreamChunk
    }
  | {
      readonly type: 'end'
      readonly attemptId: string
      /** `committed`: saved as an event (`seq`); `abandoned`: discarded, for example by a retry. */
      readonly outcome: 'committed' | 'abandoned' | 'unknown'
      readonly seq: number | undefined
    }
  | { readonly type: 'unknown'; readonly value: unknown }

/** One item of a `session/follow` stream. */
export type FollowFrame =
  | FollowSnapshot
  | { readonly type: 'event'; readonly event: SessionEvent }
  | { readonly type: 'assistant-stream'; readonly frame: AssistantStreamFrame }
  | { readonly type: 'unknown'; readonly value: unknown }

export function parseFollowFrame(value: unknown): FollowFrame {
  if (!isRecord(value)) return { type: 'unknown', value }
  switch (value['type']) {
    case 'snapshot': {
      const snapshot = parseSnapshot(value)
      if (snapshot !== undefined) return snapshot
      break
    }
    case 'event': {
      const event = parseSessionEvent(value['event'])
      if (event !== undefined) return { type: 'event', event }
      break
    }
    case 'assistant-stream':
      return { type: 'assistant-stream', frame: parseAssistantStreamFrame(value['frame']) }
  }
  return { type: 'unknown', value }
}

function parseSnapshot(value: Record<string, unknown>): FollowSnapshot | undefined {
  const header = value['header']
  const cursor = whole(value['cursor'])
  if (!isRecord(header) || cursor === undefined) return undefined
  const id = nonEmpty(header['id'])
  if (id === undefined) return undefined
  const projections = value['projections']
  const stream = value['assistantStream']
  return {
    type: 'snapshot',
    header: {
      id,
      cwd: text(header['cwd']),
      createdAt: finite(header['createdAt']),
      agentPreset: text(header['agentPreset']),
      parentSession: nonEmpty(header['parentSession']),
      origin: header['origin'] === 'subagent' ? 'subagent' : undefined,
    },
    cursor,
    events: eventsOfRecords(value['records']),
    hasMore: value['hasMore'] === true,
    projections: isRecord(projections) && isRecord(projections['values']) ? projections['values'] : {},
    activeAttempt: isRecord(stream) ? parseActiveAttempt(stream['activeAttempt']) : undefined,
  }
}

function parseActiveAttempt(value: unknown): ActiveAttempt | undefined {
  if (!isRecord(value)) return undefined
  const attemptId = nonEmpty(value['attemptId'])
  const nextIndex = whole(value['nextIndex'])
  if (attemptId === undefined || nextIndex === undefined || nextIndex < 0) return undefined
  return {
    attemptId,
    turn: whole(value['turn']),
    step: whole(value['step']),
    nextIndex,
    chunks: expandCompactStream(Array.isArray(value['stream']) ? value['stream'] : []),
  }
}

export function parseAssistantStreamFrame(value: unknown): AssistantStreamFrame {
  if (!isRecord(value)) return { type: 'unknown', value }
  const attemptId = nonEmpty(value['attemptId'])
  if (attemptId === undefined) return { type: 'unknown', value }
  switch (value['type']) {
    case 'start':
      return { type: 'start', attemptId, turn: whole(value['turn']), step: whole(value['step']) }
    case 'chunk': {
      const index = whole(value['index'])
      if (index === undefined) break
      return { type: 'chunk', attemptId, index, time: finite(value['time']), chunk: parseStreamChunk(value['chunk']) }
    }
    case 'end': {
      const outcome = value['outcome']
      const kind = isRecord(outcome) ? outcome['kind'] : undefined
      return {
        type: 'end',
        attemptId,
        outcome: kind === 'committed' || kind === 'abandoned' ? kind : 'unknown',
        seq: isRecord(outcome) ? whole(outcome['seq']) : undefined,
      }
    }
  }
  return { type: 'unknown', value }
}

/** Token counts of one model call. `inputTokens` leaves out what the server reused (`cacheReadTokens`). */
export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number | undefined
  readonly reasoningTokens: number | undefined
}

/** One chunk of the model's stream (dsh's `StreamChunk`). Block indexes tie the deltas of one block together. */
export type StreamChunk =
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: string }
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | {
      readonly type: 'tool-call-delta'
      readonly index: number
      readonly id: string
      /** The tool's name; on the first delta of a call. */
      readonly name: string | undefined
      /** More of the arguments, as raw JSON text. */
      readonly argumentsDelta: string
    }
  | { readonly type: 'block-end'; readonly index: number; readonly block: unknown }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'finish'; readonly reason: string; readonly failure: unknown }
  | { readonly type: 'unknown'; readonly value: unknown }

export function parseStreamChunk(value: unknown): StreamChunk {
  if (!isRecord(value)) return { type: 'unknown', value }
  const index = whole(value['index'])
  const type = value['type']
  switch (type) {
    case 'block-start': {
      const blockType = text(value['blockType'])
      if (index === undefined || blockType === undefined) break
      return { type: 'block-start', index, blockType }
    }
    case 'text-delta':
    case 'reasoning-delta': {
      const delta = text(value['text'])
      if (index === undefined || delta === undefined) break
      return { type, index, text: delta }
    }
    case 'tool-call-delta': {
      const id = text(value['id'])
      const argumentsDelta = text(value['argumentsDelta'])
      if (index === undefined || id === undefined || argumentsDelta === undefined) break
      return { type: 'tool-call-delta', index, id, name: text(value['name']), argumentsDelta }
    }
    case 'block-end':
      if (index === undefined) break
      return { type: 'block-end', index, block: value['block'] }
    case 'usage': {
      const usage = value['usage']
      if (!isRecord(usage)) break
      const inputTokens = whole(usage['inputTokens'])
      const outputTokens = whole(usage['outputTokens'])
      if (inputTokens === undefined || outputTokens === undefined) break
      return {
        type: 'usage',
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: whole(usage['cacheReadTokens']),
          reasoningTokens: whole(usage['reasoningTokens']),
        },
      }
    }
    case 'finish': {
      const reason = value['reason']
      const kind = isRecord(reason) ? nonEmpty(reason['kind']) : undefined
      if (kind === undefined || !isRecord(reason)) break
      return { type: 'finish', reason: kind, failure: reason['failure'] }
    }
  }
  return { type: 'unknown', value }
}

/**
 * The chunks of dsh's compact form of a stream, one by one, in order: what a follow's snapshot carries for a reply
 * that is still being written. It is the same expansion as dsh's own `expandAssistantStream`: runs of text,
 * reasoning or tool-call deltas become one chunk per member, and other chunks are kept as they are. A record this
 * reader does not know becomes one unknown chunk, so the count still matches dsh's `nextIndex`.
 */
export function expandCompactStream(records: readonly unknown[]): StreamChunk[] {
  const chunks: StreamChunk[] = []
  for (const record of records) {
    if (!isRecord(record)) {
      chunks.push({ type: 'unknown', value: record })
      continue
    }
    const index = whole(record['index'])
    switch (record['type']) {
      case 'chunk':
        chunks.push(parseStreamChunk(record['chunk']))
        continue
      case 'text-chunks':
      case 'reasoning-chunks': {
        const texts = record['texts']
        if (index === undefined || !Array.isArray(texts)) break
        const type: 'text-delta' | 'reasoning-delta' = record['type'] === 'text-chunks' ? 'text-delta' : 'reasoning-delta'
        for (const member of texts) chunks.push({ type, index, text: typeof member === 'string' ? member : '' })
        continue
      }
      case 'tool-call-chunks': {
        const args = record['args']
        const id = text(record['id'])
        if (index === undefined || id === undefined || !Array.isArray(args)) break
        const name = text(record['name'])
        for (const member of args) {
          chunks.push({ type: 'tool-call-delta', index, id, name, argumentsDelta: typeof member === 'string' ? member : '' })
        }
        continue
      }
    }
    chunks.push({ type: 'unknown', value: record })
  }
  return chunks
}

// --- Reading the events Fieldbook acts on ---

/** Why a turn ended (`turn/end`). Kinds dsh may add later come through with their own name. */
export interface TurnEnd {
  readonly turn: number | undefined
  /** `completed`, `aborted` (cancelled), `error`, `max-tokens`, `blocked`, `interrupted`, `forked`, or newer. */
  readonly kind: string
  /** For `error`: what went wrong, as dsh recorded it. */
  readonly message: string | undefined
  readonly code: string | undefined
}

/** @returns the reason a turn ended, for a `turn/end` event; otherwise `undefined`. */
export function turnEndOf(event: SessionEvent): TurnEnd | undefined {
  if (event.type !== 'turn/end' || !isRecord(event.data)) return undefined
  const reason = event.data['reason']
  const kind = isRecord(reason) ? nonEmpty(reason['kind']) : undefined
  if (kind === undefined || !isRecord(reason)) return undefined
  const failure = reason['error']
  return {
    turn: whole(event.data['turn']),
    kind,
    message: isRecord(failure) ? text(failure['message']) : undefined,
    code: isRecord(failure) ? text(failure['code']) : undefined,
  }
}

/** A tool call the model made (`tool/call`). */
export interface ToolCall {
  readonly name: string
  readonly callId: string | undefined
  /** The arguments as the model wrote them: JSON text, usually. */
  readonly arguments: string
}

export function toolCallOf(event: SessionEvent): ToolCall | undefined {
  if (event.type !== 'tool/call' || !isRecord(event.data)) return undefined
  const name = nonEmpty(event.data['name'])
  if (name === undefined) return undefined
  const args = event.data['arguments']
  return { name, callId: nonEmpty(event.data['callId']), arguments: typeof args === 'string' ? args : JSON.stringify(args ?? null) }
}

/** @returns the text blocks of an `assistant/message`, joined; `undefined` for any other event. */
export function assistantTextOf(event: SessionEvent): string | undefined {
  if (event.type !== 'assistant/message' || !isRecord(event.data)) return undefined
  const message = event.data['message']
  const content = isRecord(message) ? message['content'] : undefined
  if (!Array.isArray(content)) return undefined
  return content.flatMap((block) => (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' ? [block['text']] : [])).join('')
}
