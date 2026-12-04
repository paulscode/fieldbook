// When turns begin and end, for the checkpoints (PLAN §4.6), whoever started them: a window, `fieldbook run`, dsh's
// own page, a background command finishing, a subagent settling, a goal round.
//
// How the supervisor learns of them: it opens dsh's `$events` stream through its own gateway client (supervisor.ts),
// as every window does, and reads `api-session/status`: dsh says `running` true the moment a session's loop wakes,
// before it has asked the model anything (dsh-agent-loop's setPhase emits it as the phase changes, and the model is
// asked only after that), and false when it is idle again. One running stretch may hold several turns (a message that
// waited in the queue starts the next turn at once), so while a session runs the supervisor also follows its log
// (`session/follow`, not activating it, without the model's stream): `turn/start` and `turn/end` mark each turn,
// `tool/call` the moment its first tool runs, and `tool/result` the files dsh's own file tools changed. The supervisor
// answers no request on its `$events` stream: a request it holds waits for a window, as it would with no window open.
//
// Snapshots:
// - before the first turn of a stretch: the one a window asked for just before it sent its message (checkpoint-before,
//   when it is recent), or one taken the moment dsh says the session runs;
// - at each turn's end, which is also the start of the next turn of the same stretch;
// - when the stretch ends with a turn still open (its end was missed), and when dsh goes away.
// A parent and the subagents it started count as one turn: a subagent's session takes no snapshot of its own, its file
// tools' changes are the parent's, and a turn dsh ends while a subagent of it still works stays open until the
// subagents have finished too (dsh ends the parent's turn and starts another when a subagent's result comes).
//
// The "before" snapshot races the turn: dsh asks the model as soon as it has said the session runs, and a tool may run
// once the model answers. A window's own snapshot comes first (it waits for it, a few seconds at most, before it sends);
// for the others, a turn whose snapshot finished after its first tool call began is marked late, and the panel says
// so. Nothing here holds a turn up.
import type { SessionEvent } from '../gateway/wire.ts'
import { CheckpointService } from './service.ts'
import type { Attribution } from './changes.ts'
import { SnapshotError } from './store.ts'
import type { SnapshotRecord } from './store.ts'

/** What the tracker needs of the running dsh. */
export interface TrackerHost {
  /** A session's folder and parent, from dsh's session list; `undefined` for a session dsh does not list. */
  sessionInfo(sessionId: string): Promise<{ readonly cwd: string | undefined; readonly parentSessionId: string | undefined } | undefined>
  /** Follow a session's log (the snapshot's events first, then each new one) until closed. */
  follow(sessionId: string, handlers: { onEvents(events: readonly SessionEvent[]): void; onEnd(): void }): Promise<{ close(): void }>
  /** Whether another session than this one (and its subagents) in the folder has a background command running. */
  backgroundCommandsElsewhere(folder: string, rootSessionId: string): Promise<boolean>
  readonly log: (line: string) => void
  readonly now?: () => number
  /** A folder's real path (links resolved), so that one folder named two ways is one; the path itself by default. */
  readonly realFolder?: (folder: string) => Promise<string | undefined>
}

/** What the tracker needs of the checkpoints. */
export type TrackerSink = Pick<CheckpointService, 'snapshot' | 'openTurn' | 'closeTurn'>

/** A window's "before" is used for the stretch that starts within this long of it. */
export const BEFORE_FRESH_MS = 2 * 60_000

/** Events this long before dsh said the session runs still belong to the stretch (clocks and order differ). */
const EVENT_SLACK_MS = 3000

type Snapshot = Promise<SnapshotRecord | SnapshotError>

interface OpenTurn {
  readonly turn: number
  readonly startedAt: number
  readonly before: Snapshot
  /** The before snapshot is known to be late: the supervisor began watching the turn after it began. */
  readonly beforeLate: boolean
  firstToolAt: number | undefined
  /** dsh ended the turn while a subagent it started still works: it ends when the subagents do. */
  ending: boolean
  readonly own: Set<string>
  readonly others: Set<string>
  readonly otherSessions: Set<string>
}

/** One running stretch of a session (not a subagent's). */
interface Run {
  readonly root: string
  readonly folder: string
  readonly startedAt: number
  /** The snapshot the next turn begins from. */
  nextBefore: Snapshot
  nextBeforeLate: boolean
  open: OpenTurn | undefined
  /** Turns already opened in this stretch. */
  readonly seen: Set<number>
  /** The sessions of the family running now: the session itself, and its subagents. */
  readonly members: Set<string>
}

export class TurnTracker {
  readonly #host: TrackerHost
  readonly #sink: TrackerSink
  readonly #runs = new Map<string, Run>()
  /**
   * For each session running now, the session whose turn it is part of (itself, or its parent's), its folder's real
   * path, and the folder as dsh names it (the paths its file tools give start with that).
   */
  readonly #running = new Map<string, { root: string; folder: string; cwd: string }>()
  readonly #follows = new Map<string, { close(): void }>()
  readonly #pendingBefore = new Map<string, { at: number; snapshot: Snapshot }>()
  /** The highest seq of each session's log handled. */
  readonly #handled = new Map<string, number>()
  /** Status notices, one session at a time each (and in order). */
  readonly #chains = new Map<string, Promise<void>>()
  /** Turns being closed, for whoever waits until all are recorded. */
  readonly #closing = new Set<Promise<void>>()
  #closed = false

  constructor(host: TrackerHost, sink: TrackerSink) {
    this.#host = host
    this.#sink = sink
  }

  #now(): number {
    return (this.#host.now ?? Date.now)()
  }

  /** dsh said a session runs, or no longer does. `late`: it was already running when the supervisor began watching. */
  status(sessionId: string, running: boolean, { late = false }: { late?: boolean } = {}): Promise<void> {
    const at = this.#now()
    const previous = this.#chains.get(sessionId) ?? Promise.resolve()
    const next = previous.then(() => (running ? this.#started(sessionId, at, late) : this.#stopped(sessionId))).catch((error: unknown) => this.#host.log(`checkpoints: ${messageOf(error)}`))
    this.#chains.set(sessionId, next)
    void next.then(() => {
      if (this.#chains.get(sessionId) === next) this.#chains.delete(sessionId)
    })
    return next
  }

  /** The root session (no parent) a session belongs to, and its folder. */
  async #familyOf(sessionId: string): Promise<{ root: string; folder: string; cwd: string; child: boolean } | undefined> {
    let id = sessionId
    let info = await this.#host.sessionInfo(id)
    for (let depth = 0; info?.parentSessionId !== undefined && depth < 8; depth += 1) {
      id = info.parentSessionId
      const parent = await this.#host.sessionInfo(id)
      if (parent === undefined) break
      info = parent
    }
    const own = id === sessionId ? info : await this.#host.sessionInfo(sessionId)
    const cwd = own?.cwd ?? info?.cwd
    if (cwd === undefined) return undefined
    const folder = (await this.#host.realFolder?.(cwd)) ?? cwd
    return { root: id, folder, cwd, child: id !== sessionId }
  }

  async #started(sessionId: string, at: number, late: boolean): Promise<void> {
    if (this.#closed || this.#running.has(sessionId)) return
    const family = await this.#familyOf(sessionId)
    if (family === undefined || this.#closed) return
    const wasActive = this.#activeRoots(family.folder)
    this.#running.set(sessionId, { root: family.root, folder: family.folder, cwd: family.cwd })
    // Every turn already open in the folder, of another session, now overlaps with this one.
    if (!wasActive.has(family.root)) for (const run of this.#runs.values()) if (run.folder === family.folder && run.root !== family.root) run.open?.otherSessions.add(family.root)
    let run = this.#runs.get(family.root)
    if (run === undefined) {
      const pending = this.#pendingBefore.get(family.root)
      this.#pendingBefore.delete(family.root)
      const fresh = !family.child && pending !== undefined && at - pending.at <= BEFORE_FRESH_MS
      const before = fresh ? pending.snapshot : this.#snapshot(family.folder)
      run = { root: family.root, folder: family.folder, startedAt: at, nextBefore: before, nextBeforeLate: late, open: undefined, seen: new Set(), members: new Set() }
      this.#runs.set(family.root, run)
    }
    run.members.add(sessionId)
    await this.#follow(sessionId, family.root)
  }

  async #stopped(sessionId: string): Promise<void> {
    const member = this.#running.get(sessionId)
    this.#follows.get(sessionId)?.close()
    this.#follows.delete(sessionId)
    this.#running.delete(sessionId)
    if (member === undefined) return
    const run = this.#runs.get(member.root)
    if (run === undefined) return
    run.members.delete(sessionId)
    if (run.members.size > 0) {
      // The session's own turn ended while a subagent of it still works: it ends once only the session is left, idle.
      if (run.open?.ending === true && ![...run.members].some((id) => id !== run.root)) this.#endOpen(run, this.#now())
      return
    }
    this.#runs.delete(member.root)
    // A turn whose end the log did not show (the follow came too late, or was lost), or that waited for its subagents.
    if (run.open !== undefined) this.#endOpen(run, this.#now())
  }

  /** The sessions (by their root) running in a folder now. */
  #activeRoots(folder: string): Set<string> {
    return new Set([...this.#running.values()].filter((member) => member.folder === folder).map((member) => member.root))
  }

  #snapshot(folder: string): Snapshot {
    return this.#sink.snapshot(folder).catch((error: unknown) => (error instanceof SnapshotError ? error : new SnapshotError('failed', messageOf(error))))
  }

  async #follow(sessionId: string, root: string): Promise<void> {
    try {
      const follow = await this.#host.follow(sessionId, {
        onEvents: (events) => this.#events(sessionId, root, events),
        onEnd: () => this.#follows.delete(sessionId),
      })
      if (this.#closed || !this.#running.has(sessionId)) follow.close()
      else this.#follows.set(sessionId, follow)
    } catch (error) {
      this.#host.log(`checkpoints: could not follow session ${sessionId}: ${messageOf(error)}`)
    }
  }

  /** Events from a session's log: its snapshot's first, then each new one. */
  #events(sessionId: string, root: string, events: readonly SessionEvent[]): void {
    const member = this.#running.get(sessionId)
    if (member === undefined) return
    const run = this.#runs.get(root)
    for (const event of events) {
      if (sessionId === root && run !== undefined) {
        // Each event once, across stretches: a follow opened again sends its snapshot's events again.
        if (event.seq <= (this.#handled.get(root) ?? -1)) continue
        this.#handled.set(root, event.seq)
        if (event.time < run.startedAt - EVENT_SLACK_MS) continue
        if (event.type === 'turn/start') this.#turnStart(run, numberField(event.data, 'turn'), event.time)
        else if (event.type === 'turn/end') this.#turnEnd(run, numberField(event.data, 'turn'), event.time)
      }
      if (event.type === 'tool/call') {
        const open = run?.open
        if (open !== undefined && open.firstToolAt === undefined) open.firstToolAt = event.time
      } else if (event.type === 'tool/result') {
        const paths = changedPaths(event.data)
        if (paths.length > 0) this.#attribute(member.folder, member.cwd, root, paths)
      }
    }
  }

  #turnStart(run: Run, turn: number | undefined, time: number): void {
    if (turn === undefined || run.seen.has(turn)) return
    // A turn still open (its end did not come, or it waited for its subagents): it ends where the next begins.
    if (run.open !== undefined) this.#endOpen(run, time)
    run.seen.add(turn)
    const others = this.#activeRoots(run.folder)
    others.delete(run.root)
    run.open = { turn, startedAt: time, before: run.nextBefore, beforeLate: run.nextBeforeLate, firstToolAt: undefined, ending: false, own: new Set(), others: new Set(), otherSessions: others }
    void this.#sink.openTurn(run.folder, run.root, turn, time).catch((error: unknown) => this.#host.log(`checkpoints: ${messageOf(error)}`))
  }

  #turnEnd(run: Run, turn: number | undefined, time: number): void {
    const open = run.open
    if (open === undefined || (turn !== undefined && turn !== open.turn)) return
    // A parent and the subagents it started are one turn: while one of them works, the turn stays open.
    if ([...run.members].some((id) => id !== run.root)) {
      open.ending = true
      return
    }
    this.#endOpen(run, time)
  }

  /** End the open turn now: a snapshot of its end, which the next turn of the stretch begins from. */
  #endOpen(run: Run, time: number): void {
    const open = run.open
    if (open === undefined) return
    run.open = undefined
    const after = this.#snapshot(run.folder)
    run.nextBefore = after
    run.nextBeforeLate = false
    this.#close(run, open, after, time)
  }

  #close(run: Run, open: OpenTurn, after: Snapshot, endedAt: number): void {
    const closing = (async () => {
      const [before, end] = await Promise.all([open.before, after])
      const backgroundCommands = await this.#host.backgroundCommandsElsewhere(run.folder, run.root).catch(() => false)
      const late = open.beforeLate || (!(before instanceof SnapshotError) && open.firstToolAt !== undefined && before.doneAt > open.firstToolAt)
      const attribution: Attribution = { otherSessions: open.otherSessions.size, backgroundCommands, own: open.own, others: open.others }
      await this.#sink.closeTurn({ folder: run.folder, sessionId: run.root, turn: open.turn, startedAt: open.startedAt, endedAt, before, after: end, late, attribution })
    })().catch((error: unknown) => this.#host.log(`checkpoints: could not record turn ${open.turn} of ${run.root}: ${messageOf(error)}`))
    this.#closing.add(closing)
    void closing.then(() => this.#closing.delete(closing))
  }

  /** Paths a session's file tools changed: this session's turn's own, every other open turn's in the folder others'. */
  #attribute(folder: string, cwd: string, root: string, absolute: readonly string[]): void {
    for (const run of this.#runs.values()) {
      if (run.folder !== folder || run.open === undefined) continue
      for (const path of absolute) {
        const inside = CheckpointService.relativePath(folder, path) ?? CheckpointService.relativePath(cwd, path)
        if (inside === undefined) continue
        if (run.root === root) run.open.own.add(inside)
        else run.open.others.add(inside)
      }
    }
  }

  /**
   * A window is about to send a message to a session: take the snapshot its turn begins from now, before the message
   * goes. Not while the session runs (its next turn begins where the running one ends).
   * @returns `taken`, `running`, or why there is none.
   */
  async before(sessionId: string): Promise<{ state: 'taken' | 'running' | 'unknown' } | { state: 'failed'; error: SnapshotError }> {
    if (this.#running.has(sessionId)) return { state: 'running' }
    const family = await this.#familyOf(sessionId)
    if (family === undefined) return { state: 'unknown' }
    if (family.child || this.#runs.has(family.root)) return { state: 'running' }
    const snapshot = this.#snapshot(family.folder)
    this.#pendingBefore.set(sessionId, { at: this.#now(), snapshot })
    const taken = await snapshot
    return taken instanceof SnapshotError ? { state: 'failed', error: taken } : { state: 'taken' }
  }

  /** Whether a session (or a subagent of one) runs in a folder now. */
  runningIn(folder: string): boolean {
    return this.#activeRoots(folder).size > 0
  }

  /** Every turn noticed so far recorded (for tests, and a stop). */
  async settled(): Promise<void> {
    await Promise.all([...this.#chains.values()])
    while (this.#closing.size > 0) await Promise.all([...this.#closing])
  }

  /**
   * dsh went away (or the supervisor stops): every open turn ends now, with a snapshot of the folder as it is; nothing
   * is followed any more.
   */
  async close(): Promise<void> {
    this.#closed = true
    for (const follow of this.#follows.values()) follow.close()
    this.#follows.clear()
    for (const run of this.#runs.values()) if (run.open !== undefined) this.#close(run, run.open, this.#snapshot(run.folder), this.#now())
    this.#runs.clear()
    this.#running.clear()
    this.#pendingBefore.clear()
    await this.settled()
  }
}

function numberField(data: unknown, key: string): number | undefined {
  const value = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[key] : undefined
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/** The absolute paths a file tool's result says it changed: `meta.diffs[].path`, and `meta.path` beside them. */
export function changedPaths(data: unknown): string[] {
  if (typeof data !== 'object' || data === null) return []
  const meta = (data as Record<string, unknown>)['meta']
  if (typeof meta !== 'object' || meta === null) return []
  const fields = meta as Record<string, unknown>
  const diffs = fields['diffs']
  if (!Array.isArray(diffs)) return []
  const paths = diffs.flatMap((diff: unknown) => {
    const path = typeof diff === 'object' && diff !== null ? (diff as Record<string, unknown>)['path'] : undefined
    return typeof path === 'string' ? [path] : []
  })
  if (typeof fields['path'] === 'string') paths.push(fields['path'])
  return [...new Set(paths)]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
