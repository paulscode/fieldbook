// The calls Fieldbook makes to dsh, one function each, with dsh's argument names and a checked answer.
//
// dsh checks argument names strictly: they are the TypeScript parameter names of its methods. Most take
// `{request: {...}}`; `session/list` takes `{_request: {}}`; `commands/execute` takes `{agentId, line,
// submittedAttachments}`; the settings calls take `{ns, patch, expectedRevision}`. Each was taken from the pinned
// dsh's generated client declarations (`lib/typert.remote-client.d.ts` of its packages) and run against it.
//
// Answers are checked for the fields Fieldbook reads. An answer without them is `client/unexpected-answer`, so a
// change in dsh shows up as a clear error at the call that changed, not as an undefined somewhere later.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { PROVIDER_ID } from '../rows.ts'
import type { CallOptions, GatewayRpc, GatewayStream, GatewayStreams } from './client.ts'
import { GatewayError } from './errors.ts'
import { eventsOfRecords, isRecord, parseFollowFrame, parseSessionSummary } from './wire.ts'
import type { FollowFrame, SessionEvent, SessionSummary } from './wire.ts'

/** A session, or one subagent of a session (`mode` as dsh's session list reports it). */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'subagent'
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly mode: 'one-shot' | 'continuable' | 'unknown'
    }

function addressOf(target: string | SessionAddress): SessionAddress {
  return typeof target === 'string' ? { kind: 'session', sessionId: target } : target
}

function unexpected(method: string): GatewayError {
  return new GatewayError('client/unexpected-answer', `${method}: the agent's answer is not what Fieldbook expects from this version of dsh.`)
}

function record(method: string, value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw unexpected(method)
  return value
}

function textField(method: string, value: Record<string, unknown>, key: string): string {
  const found = value[key]
  if (typeof found !== 'string' || found === '') throw unexpected(method)
  return found
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

// --- Sessions ---

/** Every session dsh knows, in every folder; a subagent's session carries `parentSessionId`. */
export async function listSessions(gw: GatewayRpc, options?: CallOptions): Promise<SessionSummary[]> {
  const value = record('session/list', await gw.rpc('session/list', { _request: {} }, options))
  const items = value['items']
  if (!Array.isArray(items)) throw unexpected('session/list')
  return items.flatMap((item): SessionSummary[] => {
    const summary = parseSessionSummary(item)
    return summary === undefined ? [] : [summary]
  })
}

export interface CreateSessionRequest {
  /** The project folder, as an absolute path. The session's commands may write inside it. */
  readonly cwd: string
  /** One of Fieldbook's presets; dsh's default preset when left out. Fixed for the session's life. */
  readonly agentPreset?: string | undefined
}

/** Start a new session in a folder. */
export async function createSession(
  gw: GatewayRpc,
  request: CreateSessionRequest,
  options?: CallOptions,
): Promise<{ sessionId: string; agentPreset: string | undefined }> {
  if (!isAbsolute(request.cwd)) throw new TypeError('createSession: cwd must be an absolute path.')
  const args = { request: { cwd: request.cwd, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) } }
  const value = record('session/create', await gw.rpc('session/create', args, options))
  return { sessionId: textField('session/create', value, 'sessionId'), agentPreset: optionalText(value['agentPreset']) }
}

export interface FollowHandlers {
  /** A snapshot first, then the log's events and the model's stream as they happen. */
  onFrame(frame: FollowFrame): void
  onEnd?(): void
  /** dsh failed the follow, or the socket was lost (`client/disconnected`). */
  onError?(error: GatewayError): void
}

export interface FollowOptions extends CallOptions {
  /** Load the session's agent so that it can run turns. On unless `false`. */
  readonly activate?: boolean
  /** Include the model's stream, chunk by chunk. On unless `false`. */
  readonly assistantStream?: boolean
  /** How many messages of history the snapshot holds at most. dsh's own budget when left out. */
  readonly maxMessages?: number
  /** Where the snapshot's history begins: at the start of a turn, once it holds enough (see {@link TurnWindow}). */
  readonly turnWindow?: TurnWindow
}

/**
 * dsh's rule for where a page of history begins: at the start of a turn, once the page holds at least `minMessages`
 * messages and reaches back over `minTurns` turn starts; earlier only when `maxMessages` runs out first, or the history
 * does. So a page shows whole turns.
 */
export interface TurnWindow {
  /** No more than the page's `maxMessages`. */
  readonly minMessages: number
  readonly minTurns: number
}

/**
 * Follow a session: its log as it grows, and the model's reply as it is written.
 *
 * To pick up again after the socket was lost, follow again: the new snapshot holds the newest events (compare
 * `seq` with the last one handled) and, while a reply is being written, the chunks so far
 * (`snapshot.activeAttempt`), after which live chunks continue from `activeAttempt.nextIndex`.
 */
export function followSession(
  gw: GatewayStreams,
  target: string | SessionAddress,
  handlers: FollowHandlers,
  options: FollowOptions = {},
): Promise<GatewayStream> {
  const request = {
    address: addressOf(target),
    ...(options.activate === false ? {} : { activate: true }),
    ...(options.assistantStream === false ? {} : { assistantStream: true }),
    ...(options.maxMessages === undefined ? {} : { maxMessages: options.maxMessages }),
    ...(options.turnWindow === undefined ? {} : { turnWindow: options.turnWindow }),
  }
  return gw.openStream(
    'session/follow',
    { request },
    {
      onItem: (value) => handlers.onFrame(parseFollowFrame(value)),
      ...(handlers.onEnd === undefined ? {} : { onEnd: () => handlers.onEnd?.() }),
      ...(handlers.onError === undefined ? {} : { onError: (error: GatewayError) => handlers.onError?.(error) }),
    },
    options,
  )
}

/** One part of a prompt. A picture is checked by dsh: it must really be one. */
export type PromptPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string; readonly name?: string }

export interface PromptRequest {
  readonly sessionId: string
  /** Text, or parts. An empty list continues a session whose last turn failed. */
  readonly content: string | readonly PromptPart[]
  /** `queue`: a turn of its own, after the running one. `steer`: into the running turn, at its next step. */
  readonly mode?: 'queue' | 'steer'
  /** Identifies the prompt in the session's log and in its queue. A new one when left out. */
  readonly requestId?: string
  /**
   * The person's time zone (an IANA name), which dsh tells the model. This computer's when left out; `null` sends
   * none, and dsh then tells the model the zone is unknown.
   */
  readonly clientTimeZone?: string | null
}

/** Send a prompt. It is accepted when it is in the session's inbox; the turn runs on its own. */
export async function promptSession(gw: GatewayRpc, request: PromptRequest, options?: CallOptions): Promise<{ requestId: string }> {
  const requestId = request.requestId ?? randomUUID()
  const content = typeof request.content === 'string' ? [{ type: 'text', text: request.content }] : request.content
  const timeZone = request.clientTimeZone === undefined ? localTimeZone() : request.clientTimeZone
  const args = {
    request: {
      requestId,
      sessionId: request.sessionId,
      mode: request.mode ?? 'queue',
      content,
      ...(timeZone === null || timeZone === undefined ? {} : { clientTimeZone: timeZone }),
    },
  }
  record('session/prompt', await gw.rpc('session/prompt', args, options))
  return { requestId }
}

function localTimeZone(): string | undefined {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return typeof zone === 'string' && zone !== '' ? zone : undefined
}

/** Stop the running turn. dsh keeps what was written and ends the turn as `aborted`. */
export async function cancelTurn(gw: GatewayRpc, sessionId: string, options?: CallOptions): Promise<void> {
  await gw.rpc('session/cancel', { request: { sessionId } }, options)
}

/** One prompt waiting in a session's inbox. */
export interface QueuedPrompt {
  readonly id: string
  /** `queued` (its own turn, later), `steering` (into the running turn), `context`, or newer. */
  readonly placement: string
  readonly requestId: string | undefined
  readonly content: readonly unknown[]
}

/** What a session is doing now. */
export interface SessionState {
  /** The seq of the newest event. */
  readonly cursor: number
  /** dsh has the session's agent loaded. */
  readonly active: boolean
  readonly running: boolean
  /** Prompts waiting; `null` when the agent is not loaded, so there is no queue to read. */
  readonly queue: readonly QueuedPrompt[] | null
  /** What the session waits for: `approval`, `question`, `other`. */
  readonly pendingInput: readonly string[]
}

function parseState(method: string, value: unknown): SessionState {
  const state = record(method, value)
  const cursor = state['cursor']
  if (typeof cursor !== 'number' || typeof state['running'] !== 'boolean') throw unexpected(method)
  const queue = state['queue']
  const pending = state['pendingInput']
  return {
    cursor,
    active: state['active'] === true,
    running: state['running'],
    queue: Array.isArray(queue)
      ? queue.flatMap((item): QueuedPrompt[] => {
          if (!isRecord(item) || typeof item['id'] !== 'string') return []
          return [
            {
              id: item['id'],
              placement: typeof item['placement'] === 'string' ? item['placement'] : 'unknown',
              requestId: optionalText(item['rpcId']),
              content: Array.isArray(item['content']) ? item['content'] : [],
            },
          ]
        })
      : null,
    pendingInput: Array.isArray(pending) ? pending.filter((entry): entry is string => typeof entry === 'string') : [],
  }
}

/** Read a session's state without loading its agent. */
export async function sessionState(gw: GatewayRpc, sessionId: string, options?: CallOptions): Promise<SessionState> {
  return parseState('session/state', await gw.rpc('session/state', { request: { sessionId } }, options))
}

export interface WaitRequest {
  readonly sessionId: string
  /** How long dsh waits; dsh's default is 30 s. */
  readonly timeoutMs?: number
  /** Only replies after this seq. */
  readonly afterSeq?: number
  /** At most this many replies. */
  readonly maxMessages?: number
}

/** Why a wait returned, the state then, and the model's replies in the window (newest first). */
export interface WaitResult {
  readonly reason: 'idle' | 'input-required' | 'timeout' | string
  readonly state: SessionState
  readonly replies: readonly SessionEvent[]
  readonly truncated: boolean
}

/** Wait until the session is idle or needs an answer, or until the time is up. */
export async function waitForSession(gw: GatewayRpc, request: WaitRequest, options: CallOptions = {}): Promise<WaitResult> {
  const args = {
    request: {
      sessionId: request.sessionId,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      ...(request.afterSeq === undefined ? {} : { afterSeq: request.afterSeq }),
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
    },
  }
  // The call itself lasts as long as the wait; give it room beyond that.
  const timeoutMs = options.timeoutMs ?? (request.timeoutMs ?? 30_000) + 30_000
  const value = record('session/wait', await gw.rpc('session/wait', args, { ...options, timeoutMs }))
  const reason = value['reason']
  const output = value['output']
  if (typeof reason !== 'string') throw unexpected('session/wait')
  return {
    reason,
    state: parseState('session/wait', value['state']),
    replies: isRecord(output) ? eventsOfRecords(output['records']) : [],
    truncated: isRecord(output) && output['truncated'] === true,
  }
}

export interface EventsRequest {
  /** Only events before this seq: page backwards from a snapshot or an earlier page. */
  readonly beforeSeq?: number
  /** Read up to this seq, so that pages agree with a snapshot taken there. */
  readonly throughSeq?: number
  /** At most this many messages; dsh decides how many events that is. */
  readonly maxMessages?: number
  /** Begin the page at the start of a turn (see {@link TurnWindow}). */
  readonly turnWindow?: TurnWindow
}

/** One page of a session's history, oldest event first. */
export interface EventsPage {
  readonly events: readonly SessionEvent[]
  /** Older events exist. */
  readonly hasMore: boolean
  /** The seq the page was read up to. */
  readonly cursor: number
}

/** Read a session's history, newest page first; page back with `beforeSeq` set to the oldest seq seen. */
export async function sessionEvents(
  gw: GatewayRpc,
  target: string | SessionAddress,
  request: EventsRequest = {},
  options?: CallOptions,
): Promise<EventsPage> {
  const args = {
    request: {
      address: addressOf(target),
      ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
      ...(request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq }),
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
    },
  }
  const value = record('session/events', await gw.rpc('session/events', args, options))
  const cursor = value['cursor']
  if (!Array.isArray(value['records']) || typeof cursor !== 'number') throw unexpected('session/events')
  return { events: eventsOfRecords(value['records']), hasMore: value['hasMore'] === true, cursor }
}

/** Give a session a title of the person's choosing. */
export async function renameSession(
  gw: GatewayRpc,
  sessionId: string,
  title: string,
  options?: CallOptions,
): Promise<{ title: string; seq: number | undefined }> {
  const value = record('session/rename', await gw.rpc('session/rename', { request: { sessionId, title } }, options))
  return { title: textField('session/rename', value, 'title'), seq: typeof value['seq'] === 'number' ? value['seq'] : undefined }
}

/** Branch a session: a new session with the same history up to `atSeq` (the last finished turn when left out). */
export async function forkSession(gw: GatewayRpc, sessionId: string, atSeq?: number, options?: CallOptions): Promise<{ sessionId: string }> {
  const request = { sessionId, ...(atSeq === undefined ? {} : { atSeq }) }
  const value = record('session/fork', await gw.rpc('session/fork', { request }, options))
  return { sessionId: textField('session/fork', value, 'sessionId') }
}

export interface ModelChoice {
  readonly sessionId: string
  /** The model's ID on the server, as in config.json. */
  readonly model: string
  /** Think before each step. dsh sends the server `enable_thinking` accordingly. */
  readonly thinking: boolean
  /** The provider; Fieldbook has one. */
  readonly provider?: string
}

/** Choose a session's model and whether it thinks. Thinking on is the effort `high`; off names no effort. */
export async function selectModel(
  gw: GatewayRpc,
  choice: ModelChoice,
  options?: CallOptions,
): Promise<{ provider: string; model: string; reasoningEffort: string | undefined }> {
  const request = {
    sessionId: choice.sessionId,
    provider: choice.provider ?? PROVIDER_ID,
    model: choice.model,
    ...(choice.thinking ? { reasoningEffort: 'high' } : {}),
  }
  const value = record('session/selectModel', await gw.rpc('session/selectModel', { request }, options))
  const selected = record('session/selectModel', value['selected'])
  return {
    provider: textField('session/selectModel', selected, 'provider'),
    model: textField('session/selectModel', selected, 'model'),
    reasoningEffort: optionalText(selected['reasoningEffort']),
  }
}

/** A change to a prompt that waits in the queue. Steering moves it into the running turn. */
export type QueueAction =
  | { readonly kind: 'edit'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** Edit, remove or steer a queued prompt (its `id` from {@link sessionState}). */
export async function updateQueue(gw: GatewayRpc, sessionId: string, itemId: string, action: QueueAction, options?: CallOptions): Promise<void> {
  record('session/updateQueue', await gw.rpc('session/updateQueue', { request: { sessionId, itemId, action } }, options))
}

/**
 * A command's outcome: `success`; `error`, the command refusing (for example an unknown permission mode); or
 * `unknown-command`, when the session has no command of that name.
 */
export interface CommandOutcome {
  readonly commandId: string | undefined
  readonly kind: 'success' | 'error' | 'unknown-command' | string
  readonly text: string | undefined
}

/**
 * Run one of the session's commands, as a person types it: `/permission read-only`, `/plan`, `/compact`,
 * `/goal ...` (whose text may run over several lines). The session's log records it (`command/run`,
 * `command/done`).
 */
export async function executeCommand(gw: GatewayRpc, sessionId: string, line: string, options?: CallOptions): Promise<CommandOutcome> {
  if (!/^\/[a-z][a-z0-9_-]*(?:$|[\t\n\r ])/.test(line)) throw new TypeError('executeCommand: a command starts with "/" and its name.')
  const value = await gw.rpc('commands/execute', { agentId: sessionId, line, submittedAttachments: [] }, options)
  // dsh returns nothing for a line whose command the session does not have.
  if (value === undefined || value === null) return { commandId: undefined, kind: 'unknown-command', text: undefined }
  const execution = record('commands/execute', value)
  const result = record('commands/execute', execution['result'])
  const kind = result['kind']
  if (typeof kind !== 'string') throw unexpected('commands/execute')
  return { commandId: optionalText(execution['commandId']), kind, text: optionalText(result['text']) }
}

/** Archive a session: dsh's session list keeps it, marked archived. `stopActivity` stops its running work first. */
export async function archiveSession(
  gw: GatewayRpc,
  sessionId: string,
  { stopActivity = false }: { stopActivity?: boolean } = {},
  options?: CallOptions,
): Promise<{ archivedSessionIds: readonly string[] }> {
  const request = { sessionId, ...(stopActivity ? { stopActivity: true } : {}) }
  const value = record('workspace/archiveSession', await gw.rpc('workspace/archiveSession', { request }, options))
  const ids = value['archivedSessionIds']
  if (!Array.isArray(ids)) throw unexpected('workspace/archiveSession')
  return { archivedSessionIds: ids.filter((id): id is string => typeof id === 'string') }
}

/** Restore an archived session: dsh's session list shows it as it was, and it may run again. */
export async function unarchiveSession(gw: GatewayRpc, sessionId: string, options?: CallOptions): Promise<{ archivedSessionIds: readonly string[] }> {
  const value = record('workspace/unarchiveSession', await gw.rpc('workspace/unarchiveSession', { request: { sessionId } }, options))
  const ids = value['archivedSessionIds']
  if (!Array.isArray(ids)) throw unexpected('workspace/unarchiveSession')
  return { archivedSessionIds: ids.filter((id): id is string => typeof id === 'string') }
}

/**
 * The sessions archived now. dsh's session list does not say; its workspace stream does, in the first item
 * (`workspace/follow`'s baseline), which this reads before closing the stream, within the time limit (15 s when left
 * out), the connection included.
 */
export async function archivedSessions(gw: GatewayStreams, options: CallOptions = {}): Promise<readonly string[]> {
  return firstItem(gw, 'workspace/follow', {}, (value) => {
    const baseline = isRecord(value) && value['type'] === 'baseline' && isRecord(value['value']) ? value['value'] : undefined
    const ids = baseline?.['archivedSessionIds']
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : unexpected('workspace/follow')
  }, options)
}

/** One session whose words match a search, with the words around the match. */
export interface SessionMatch {
  readonly sessionId: string
  readonly snippet: string
}

/**
 * Search what the person and the model wrote in every session, for the text as it is (not a pattern), without loading
 * any session's agent. dsh returns at most 20 sessions; `hasMore` says it found more.
 */
export async function searchSessions(gw: GatewayRpc, query: string, options?: CallOptions): Promise<{ matches: readonly SessionMatch[]; hasMore: boolean }> {
  const value = record('session/search', await gw.rpc('session/search', { request: { query } }, options))
  const items = value['items']
  if (!Array.isArray(items)) throw unexpected('session/search')
  return {
    matches: items.flatMap((item): SessionMatch[] =>
      isRecord(item) && typeof item['sessionId'] === 'string' && item['sessionId'] !== '' ? [{ sessionId: item['sessionId'], snippet: optionalText(item['snippet']) ?? '' }] : [],
    ),
    hasMore: value['hasMore'] === true,
  }
}

/**
 * The first item of one of dsh's streams, read as `read` says, and the stream closed: within the time limit (15 s when
 * left out), the connection included.
 */
async function firstItem<T>(gw: GatewayStreams, endpoint: string, args: Readonly<Record<string, unknown>>, read: (value: unknown) => T | GatewayError, options: CallOptions): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const deadline = Date.now() + timeoutMs
  let settle: (outcome: T | GatewayError) => void = () => undefined
  const first = new Promise<T | GatewayError>((resolve) => {
    settle = resolve
  })
  const stream = await gw.openStream(
    endpoint,
    args,
    {
      onItem: (value) => settle(read(value)),
      onEnd: () => settle(unexpected(endpoint)),
      onError: (error) => settle(error),
    },
    { ...options, timeoutMs },
  )
  let timer: NodeJS.Timeout | undefined
  const outcome = await Promise.race([
    first,
    new Promise<GatewayError>((resolve) => {
      timer = setTimeout(() => resolve(new GatewayError('client/timeout', `${endpoint}: no answer within ${Math.round(timeoutMs / 1000)} s.`)), Math.max(0, deadline - Date.now()))
    }),
  ])
  clearTimeout(timer)
  stream.close()
  if (outcome instanceof GatewayError) throw outcome
  return outcome
}

/** A background job: a command that went on running after its turn (`run_in_background`, or past 60 s). */
export interface BackgroundJob {
  readonly id: string
  /** For example `bash`. */
  readonly kind: string
  readonly label: string
  /** The session that started it; `undefined` for a job no session owns. */
  readonly owner: string | undefined
  /** `running`, `stopping`, `completed`, `killed`, `failed`, or newer. */
  readonly status: string
}

/**
 * The background jobs a session can see: its own and every job no session owns. dsh offers them only as a stream
 * (`job/list`), whose first item is the whole set; this reads that item and closes the stream, all within the time
 * limit (15 s when left out), the connection included.
 */
export async function listJobs(gw: GatewayStreams, sessionId: string, options: CallOptions = {}): Promise<BackgroundJob[]> {
  return firstItem(gw, 'job/list', { request: { sessionId } }, (value) => {
    const jobs = isRecord(value) && value['type'] === 'rows' ? value['jobs'] : undefined
    return Array.isArray(jobs) ? jobs.flatMap(parseJob) : unexpected('job/list')
  }, options)
}

function parseJob(value: unknown): BackgroundJob[] {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['status'] !== 'string') return []
  return [
    {
      id: value['id'],
      kind: optionalText(value['kind']) ?? '',
      label: optionalText(value['label']) ?? '',
      owner: optionalText(value['owner']),
      status: value['status'],
    },
  ]
}

// --- What dsh offers ---

/** One agent preset dsh can start a session with. */
export interface AgentPreset {
  readonly id: string
  readonly isDefault: boolean
  readonly name: string | undefined
  readonly description: string | undefined
  /** Why the preset cannot start a session; `undefined` when it can. */
  readonly broken: string | undefined
}

export async function listAgentPresets(gw: GatewayRpc, options?: CallOptions): Promise<AgentPreset[]> {
  const value = record('agentPresets/list', await gw.rpc('agentPresets/list', {}, options))
  const presets = value['presets']
  if (!Array.isArray(presets)) throw unexpected('agentPresets/list')
  return presets.map((preset) => {
    const row = record('agentPresets/list', preset)
    return {
      id: textField('agentPresets/list', row, 'id'),
      isDefault: row['isDefault'] === true,
      name: optionalText(row['name']),
      description: optionalText(row['description']),
      broken: optionalText(row['broken']),
    }
  })
}

/** The models dsh can use, by provider, and the default for new sessions. */
export interface ModelCatalog {
  readonly default: { readonly provider: string; readonly model: string } | undefined
  /** Providers with at least one model available now. */
  readonly routableProviders: readonly string[]
  readonly providers: readonly { readonly id: string; readonly name: string; readonly models: readonly { readonly id: string; readonly name: string }[] }[]
  /** Providers whose model list could not be read, with dsh's message. */
  readonly failures: readonly { readonly id: string; readonly message: string }[]
}

export async function modelCatalog(gw: GatewayRpc, options?: CallOptions): Promise<ModelCatalog> {
  const value = record('session/modelCatalog', await gw.rpc('session/modelCatalog', {}, options))
  const groups = value['groups']
  if (!Array.isArray(groups)) throw unexpected('session/modelCatalog')
  const fallback = value['default']
  const routable = value['routableProviders']
  const failures = value['failures']
  return {
    default:
      isRecord(fallback) && typeof fallback['provider'] === 'string' && typeof fallback['model'] === 'string'
        ? { provider: fallback['provider'], model: fallback['model'] }
        : undefined,
    routableProviders: Array.isArray(routable) ? routable.filter((id): id is string => typeof id === 'string') : [],
    providers: groups.map((group) => {
      const row = record('session/modelCatalog', group)
      const models = Array.isArray(row['models']) ? row['models'] : []
      return {
        id: textField('session/modelCatalog', row, 'id'),
        name: optionalText(row['name']) ?? '',
        models: models.flatMap((model) =>
          isRecord(model) && typeof model['id'] === 'string' ? [{ id: model['id'], name: optionalText(model['name']) ?? model['id'] }] : [],
        ),
      }
    }),
    failures: Array.isArray(failures)
      ? failures.flatMap((failure) =>
          isRecord(failure) && typeof failure['id'] === 'string' ? [{ id: failure['id'], message: optionalText(failure['message']) ?? '' }] : [],
        )
      : [],
  }
}

// --- Settings that apply while dsh runs ---

/** One namespace of dsh's live settings. */
export interface SettingsNamespace {
  readonly ns: string
  /** The value in effect. */
  readonly value: unknown
  /** Changes with every write; a write names the revision it was based on. */
  readonly revision: number
}

export async function describeSettings(gw: GatewayRpc, options?: CallOptions): Promise<{ writable: boolean; namespaces: readonly SettingsNamespace[] }> {
  const value = record('settings/describe', await gw.rpc('settings/describe', {}, options))
  const namespaces = value['namespaces']
  if (!Array.isArray(namespaces)) throw unexpected('settings/describe')
  return { writable: value['writable'] === true, namespaces: namespaces.map((namespace) => parseNamespace('settings/describe', namespace)) }
}

function parseNamespace(method: string, value: unknown): SettingsNamespace {
  const namespace = record(method, value)
  const revision = namespace['revision']
  if (typeof revision !== 'number') throw unexpected(method)
  return { ns: textField(method, namespace, 'ns'), value: namespace['value'], revision }
}

/**
 * Change keys of one namespace. dsh refuses a namespace that the `--patch` file sets (`settings/rejected`), and a
 * write based on an old revision (`settings/conflict`).
 */
export async function updateSettings(
  gw: GatewayRpc,
  update: { readonly ns: string; readonly patch: Readonly<Record<string, unknown>>; readonly expectedRevision?: number },
  options?: CallOptions,
): Promise<SettingsNamespace> {
  const args = { ns: update.ns, patch: update.patch, ...(update.expectedRevision === undefined ? {} : { expectedRevision: update.expectedRevision }) }
  return parseNamespace('settings/update', await gw.rpc('settings/update', args, options))
}

/** How deep subagents may go and how many may run at a time, for each session's own tree. */
export interface SubagentLimit {
  /** 0: no subagents (dsh refuses a delegation with a plain message, and the tool list stays as it is); 1: one level. */
  readonly depth: 0 | 1
  /** How many at one time. dsh needs at least 1 here; with depth 0 it makes no difference. */
  readonly atOnce: number
}

/**
 * Set dsh's limits for subagents while it runs: the `subagent` row's `maxDepth` and `maxActiveSubagents`. Sessions
 * that are running get the new limits at their next delegation. The write names the revision it read, and is tried
 * again on a conflict with another writer.
 *
 * dsh reads its home's configuration layers again at every settings write, so this is what the supervisor sends,
 * with a check of dsh before and after; clients ask the supervisor (setAgentSubagentLimit), never dsh directly.
 * @returns the limits dsh then has.
 */
export async function setSubagentLimit(gw: GatewayRpc, limit: SubagentLimit, options?: CallOptions): Promise<{ maxDepth: number; maxActiveSubagents: number }> {
  if (limit.depth !== 0 && limit.depth !== 1) throw new TypeError('setSubagentLimit: depth must be 0 or 1.')
  if (!Number.isSafeInteger(limit.atOnce) || limit.atOnce < 0) throw new TypeError('setSubagentLimit: atOnce must be a whole number, 0 or more.')
  const patch = { maxDepth: limit.depth, maxActiveSubagents: Math.max(1, limit.atOnce) }
  for (let attempt = 1; ; attempt += 1) {
    const { namespaces } = await describeSettings(gw, options)
    const row = namespaces.find((namespace) => namespace.ns === 'subagent')
    if (row === undefined) throw new GatewayError('client/unexpected-answer', "settings/describe: dsh has no 'subagent' settings to change.")
    try {
      const updated = await updateSettings(gw, { ns: 'subagent', patch, expectedRevision: row.revision }, options)
      const value = record('settings/update', updated.value)
      const { maxDepth, maxActiveSubagents } = value
      if (typeof maxDepth !== 'number' || typeof maxActiveSubagents !== 'number') throw unexpected('settings/update')
      return { maxDepth, maxActiveSubagents }
    } catch (error) {
      if (!(error instanceof GatewayError) || error.code !== 'settings/conflict' || attempt >= 3) throw error
    }
  }
}
