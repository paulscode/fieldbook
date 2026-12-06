// The status line (PLAN §4.4): what is happening, from sources that are real, not guessed: the server's `/health`,
// its status endpoint (where it has one), dsh's own events and stream, and the session list. A pure function of
// them, so that every phase can be tested.
import type { OutcropHealth, OutcropRequest, OutcropStatus } from '@fieldbook/shared'
import type { Action, StatusLine } from '../../shared/model.ts'
import { duration, turnFigures } from '../../shared/summary.ts'
import type { Activity } from '../sessions/projector.ts'
import { switchingText } from './models.ts'

/** How long a request may be missing from the server's status, while dsh waits for it, before it counts as lost. */
export const LOST_AFTER_MS = 30_000

/** After this long in one phase, a second line says the person can keep working. */
export const LONG_WAIT_MS = 30_000

/** What the server said, as the monitor last heard it. */
export interface ServerFacts {
  /** The server's name, as the person knows it. */
  readonly host: string
  readonly health: OutcropHealth | undefined
  /** `/health` did not answer: nothing at the address, or no answer in time. */
  readonly unreachable: boolean
  /** Something answers at the address, but not as Outcrop does: Outcrop is starting, or stopped. */
  readonly notOutcrop: boolean
  /** When `/health` will be asked again, for "Trying again in 10 s". */
  readonly nextCheckAt: number | undefined
  /** `undefined`: not asked; `null`: the server has no status endpoint. */
  readonly status: OutcropStatus | null | undefined
}

export interface PhaseInput {
  readonly now: number
  readonly server: ServerFacts
  /** The session's activity, from the projector; `undefined` when no session is open. */
  readonly activity: Activity | undefined
  readonly sessionId: string | undefined
  /** This session's subagents with a turn running, from the session list. */
  readonly subagentsRunning: readonly { readonly id: string; readonly label: string | undefined; readonly since: number | undefined }[]
  /**
   * Since when the server's status has shown no request of this session while dsh waited for one: the monitor
   * keeps it. `undefined` while it shows one (or is not asked).
   */
  readonly missingSince: number | undefined
}

const TRY_NOW: Action = { id: 'tryNow', label: 'Try now' }
const CHANGE_SERVER: Action = { id: 'changeServer', label: 'Change server' }
const SEND_AGAIN: Action = { id: 'sendAgain', label: 'Send again' }
const KEEP_WORKING = "You can keep working. You'll be told when it's done."

/** The status line, or `undefined` when there is nothing to say. */
export function statusLine(input: PhaseInput): StatusLine | undefined {
  const line = phaseOf(input)
  if (line === undefined) return undefined
  const waited = line.since === undefined ? 0 : input.now - line.since
  const patient = line.phase === 'queued' || line.phase === 'reading' || line.phase === 'waiting-server' || line.phase === 'switching' || line.phase === 'model-loading' || line.phase === 'waiting-subagent' || line.phase === 'compacting' || line.phase === 'thinking'
  return patient && waited >= LONG_WAIT_MS && line.note === undefined ? { ...line, note: KEEP_WORKING } : line
}

function line(phase: StatusLine['phase'], text: string, extra: Partial<StatusLine> = {}): StatusLine {
  return { phase, text, since: undefined, progress: undefined, note: undefined, tone: 'info', actions: [], ...extra }
}

function phaseOf(input: PhaseInput): StatusLine | undefined {
  const { activity, server, now } = input
  const running = activity?.running === true
  const children = input.subagentsRunning
  if (activity === undefined || (!running && children.length === 0)) return idleLine(input)

  // What dsh's own events say comes first: they are the truth about what the agent is doing.
  if (activity.waitingApproval) return line('waiting-you', 'Waiting for your OK', { tone: 'warning' })
  if (activity.waitingQuestion) return line('waiting-you', 'Waiting for your answer', { tone: 'warning' })
  if (activity.compactingSince !== undefined) {
    return line('compacting', "Summarising the conversation so far, to keep it within the model's window", { since: activity.compactingSince })
  }
  if (activity.retry !== undefined) {
    return line('retrying', `The server didn't answer. Trying again (${activity.retry.attempt} of ${activity.retry.of})`, { since: activity.retry.since, tone: 'warning' })
  }
  if (activity.runningTool !== undefined) {
    const tool = activity.runningTool
    const text = tool.command !== undefined ? `Running \`${firstLine(tool.command)}\`` : tool.title
    // A command dsh runs as a job: what it writes can be followed as it is written.
    const actions: Action[] = tool.jobId === undefined ? [] : [{ id: 'showOutput', label: 'Show output', target: tool.itemId }]
    return line('running-tool', text, { since: tool.since, actions })
  }
  const writing = activity.writing
  // A request the server no longer has: dsh would wait up to its two-hour limit for it (PLAN §4.4).
  if (activity.requestInFlight && input.missingSince !== undefined && now - input.missingSince > LOST_AFTER_MS && (writing === undefined || now - writing.lastAt > LOST_AFTER_MS)) {
    return line('lost-request', 'The server is no longer working on this request', { since: input.missingSince, tone: 'warning', actions: [SEND_AGAIN] })
  }
  if (writing !== undefined && activity.requestInFlight) {
    if (writing.block === 'thinking') return line('thinking', 'Thinking', { since: writing.since })
    if (writing.block === 'text') {
      // This block's own pieces, between the first and the last that came as they were written.
      const seconds = writing.measuredSince === undefined ? 0 : (writing.lastAt - writing.measuredSince) / 1000
      const rate = seconds >= 1 && writing.deltas > 1 ? Math.round((writing.deltas - 1) / seconds) : undefined
      return line('writing', rate === undefined ? 'Writing' : `Writing · ${rate} tokens a second`, { since: writing.since })
    }
    return line('preparing-tool', preparing(writing.toolName, writing.toolTarget), { since: writing.since })
  }
  if (activity.requestInFlight) return waitingLine(input, activity)
  if (children.length > 0) {
    const [first] = children
    const label = first?.label === undefined ? '' : `: ${first.label}`
    const more = children.length > 1 ? ` (and ${children.length - 1} more)` : ''
    return line('waiting-subagent', `Waiting for a subagent${label}${more}`, { since: first?.since })
  }
  // Between steps: dsh is about to send the next request.
  return line('waiting-server', 'Waiting for the server', { since: activity.requestSince ?? activity.turnStartedAt ?? now })

  function idleLine(idle: PhaseInput): StatusLine | undefined {
    const serverLine = serverTrouble(idle.server, idle.now)
    if (serverLine !== undefined) return serverLine
    const last = idle.activity?.lastTurn
    if (last === undefined) return undefined
    if (last.outcome === 'error') return line('done', last.error?.text ?? 'The turn ended with an error', { tone: 'error', actions: last.error?.sendAgain === true ? [SEND_AGAIN] : [] })
    const figures = turnFigures(last.figures)
    return line('done', `${last.outcome === 'stopped' ? 'Stopped' : 'Done'}${figures === '' ? '' : ` · ${figures}`}`)
  }

  function waitingLine(waiting: PhaseInput, act: Activity): StatusLine {
    const since = act.requestSince ?? act.turnStartedAt ?? now
    const trouble = serverTrouble(server, now)
    if (trouble !== undefined) return trouble
    if (server.health?.status === 'switching') return line('switching', switchingWords(server), { since })
    if (server.health?.status === 'loading' || server.health?.loaded === false) return line('model-loading', 'The server is loading its model…', { since })
    if (server.status === null || server.status === undefined) {
      // Without the status endpoint, queued and reading are one line; how long it usually takes here is an estimate.
      const usual = act.usualWaitMs === undefined ? '' : ` · usually about ${duration(act.usualWaitMs)} here`
      return line('waiting-server', `Waiting for the server${usual}`, { since })
    }
    const request = mine(server.status, waiting.sessionId, waiting.subagentsRunning)
    if (request === undefined) return line('waiting-server', 'Waiting for the server', { since })
    switch (request.phase) {
      case 'held':
        return line('switching', switchingWords(server), { since })
      case 'queued': {
        const ahead = request.ahead ?? 0
        const who = ahead === 1 ? '1 ahead of you' : `${ahead} ahead of you`
        return line('queued', `Waiting: the server is answering another request (${who})`, { since })
      }
      case 'reading':
        return readingLine(request, server.status, act, since)
      case 'thinking':
        return line('thinking', 'Thinking', { since })
      case 'answering':
        return line('writing', 'Writing', { since })
      default:
        return line('waiting-server', 'Waiting for the server', { since })
    }
  }
}

/** The server is off, or not Outcrop, or loading or switching, whatever the session is doing. */
function serverTrouble(server: ServerFacts, now: number): StatusLine | undefined {
  if (server.unreachable || server.notOutcrop) {
    const seconds = server.nextCheckAt === undefined ? undefined : Math.max(1, Math.round((server.nextCheckAt - now) / 1000))
    const again = seconds === undefined ? '' : `. Trying again in ${seconds} s`
    if (server.notOutcrop) return line('server-off', `The server is on, but Outcrop isn't answering yet${again}`, { tone: 'warning', actions: [TRY_NOW] })
    return line('server-off', `Can't reach ${server.host}${again}`, { tone: 'warning', note: 'Is the server on, and is this computer on the same network?', actions: [TRY_NOW, CHANGE_SERVER] })
  }
  if (server.health?.status === 'switching') return line('switching', switchingWords(server))
  if (server.health?.status === 'loading') return line('model-loading', 'The server is loading its model…')
  return undefined
}

/**
 * While the server switches: where the switch is, from the status where the server says (DESIGN-model-choice §2.5),
 * else the words for a server older than that.
 */
function switchingWords(server: ServerFacts): string {
  const said = switchingText(server.status)
  return said === undefined ? "The server is switching presets. Requests wait until it's done" : `${said}. Requests wait until it's done`
}

/** This session's request in the server's status: by the conversation key dsh sends (its session ID), or a child's. */
function mine(status: OutcropStatus, sessionId: string | undefined, children: PhaseInput['subagentsRunning']): OutcropRequest | undefined {
  const requests = status.you.requests ?? []
  return requests.find((request) => request.conversation === sessionId) ?? requests.find((request) => children.some((child) => child.id === request.conversation))
}

/**
 * "Reading the prompt: about 3,300 of 12,200 tokens · about 45 s left". The engine reports what it has read only after
 * each large chunk, so the number is worked out from the time spent and the server's measured speed, and says
 * "about"; when the engine has reported a count, that is shown instead. When the last step reused much more than this
 * one can, the server is reading the conversation again: a lost cache.
 */
function readingLine(request: OutcropRequest, status: OutcropStatus, activity: Activity, since: number): StatusLine {
  const total = request.promptTokens
  const speed = status.speed.readsTokS
  if (total === null) return line('reading', 'Reading the prompt', { since })
  const counted = request.promptRead
  // An estimate of nothing yet (no time spent, or no speed measured) is not said as "about 0 of" the total.
  const reckoned = speed === null || request.readingForS === null ? undefined : Math.min(total, Math.round(request.readingForS * speed))
  const estimated = reckoned === undefined || reckoned <= 0 ? undefined : reckoned
  const done = counted ?? estimated
  const about = counted === null ? 'about ' : ''
  const last = activity.lastUsage
  const expectedNew = last === undefined ? undefined : Math.max(0, total - (last.read + last.reused + last.written))
  const again = expectedNew !== undefined && last !== undefined && last.reused > 0 && done !== undefined && done > expectedNew * 2 + 500
  const lead = again ? 'The server is reading this conversation again' : 'Reading the prompt'
  if (done === undefined) return line('reading', `${lead}: ${formatCount(total)} tokens`, { since })
  const left = speed === null || speed <= 0 ? undefined : Math.max(0, (total - done) / speed)
  const leftText = left === undefined ? '' : ` · about ${formatDuration(left)} left`
  return line('reading', `${lead}: ${about}${formatCount(done)} of ${formatCount(total)} tokens${leftText}`, { since, progress: { done, total } })
}

function preparing(toolName: string | undefined, target: string | undefined): string {
  const about = target === undefined ? '' : ` ${target.split('/').at(-1) ?? target}`
  switch (toolName) {
    case 'edit':
      return `Preparing an edit to${about || ' a file'}…`
    case 'write':
      return `Preparing to write${about || ' a file'}…`
    case 'bash':
    case 'pwsh':
      return 'Preparing a command…'
    case 'read':
    case 'read_image':
      return `Preparing to read${about || ' a file'}…`
    default:
      return toolName === undefined ? 'Preparing a tool call…' : `Preparing a call to ${toolName}…`
  }
}

/** A count as people write it: 12,200. */
export function formatCount(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

/** A duration in seconds, rounded as a person would say it: 45 s, 1 min 40 s, 12 min. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s} s`
  const minutes = Math.floor(s / 60)
  const rest = s % 60
  if (minutes >= 10 || rest === 0) return `${minutes} min`
  return `${minutes} min ${rest} s`
}

function firstLine(text: string): string {
  const one = text.trim().split('\n', 1)[0] ?? ''
  return one.length > 60 ? `${one.slice(0, 60)}…` : one
}

/** The status bar's few words for the same: `idle`, `reading 62%`, `needs your OK`, `server offline`. */
export function statusBarText(line: StatusLine | undefined): string {
  if (line === undefined) return 'idle'
  switch (line.phase) {
    case 'server-off':
      return 'server offline'
    case 'waiting-you':
      return 'needs your OK'
    case 'reading':
      return line.progress === undefined || line.progress.total === 0 ? 'reading' : `reading ${Math.min(99, Math.floor((line.progress.done / line.progress.total) * 100))}%`
    case 'queued':
      return 'waiting in the queue'
    case 'thinking':
      return 'thinking'
    case 'writing':
    case 'preparing-tool':
      return 'writing'
    case 'running-tool':
      return 'running a command'
    case 'waiting-subagent':
      return 'waiting for a subagent'
    case 'retrying':
      return 'retrying'
    case 'lost-request':
      return 'request lost'
    case 'switching':
      return 'server switching presets'
    case 'model-loading':
      return 'server loading its model'
    case 'compacting':
      return 'summarising'
    case 'waiting-server':
      return 'waiting for the server'
    case 'done':
      return 'idle'
  }
}
