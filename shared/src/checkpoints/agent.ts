// The checkpoints in the supervisor (PLAN §3.3, §4.6): the service, the tracker fed from dsh's `$events` through the
// supervisor's own gateway client while dsh runs, the pruning, and the control socket's requests:
//
//   checkpoint-before   {sessionId}                         → {state: taken | running | unknown | failed, problem?, message?}
//   checkpoint-prepare  {folder}                            → {state: ready | preparing} or {available: false, problem, message}
//   checkpoint-turns    {folder, sessionId}                 → {availability, turns: TurnCheckpoint[]}
//   checkpoint-file     {folder, sessionId, turn, which, path} → {exists, content (base64), mode}
//   checkpoint-undo-plan {folder, sessionId, turn}          → {plan: UndoPlan}
//   checkpoint-undo     {folder, sessionId, turn, token, extra} → {outcome: UndoOutcome}
//   checkpoint-forget   {sessionIds}                        → {forgotten}
import { join } from 'node:path'
import { loadConfig } from '../config.ts'
import { listJobs, listSessions } from '../gateway/api.ts'
import type { EventChannel, GatewayClient } from '../gateway/client.ts'
import type { SessionSummary } from '../gateway/wire.ts'
import { followSession } from '../gateway/api.ts'
import type { FieldbookPaths, PathEnvironment } from '../paths.ts'
import { checkSessionFolder } from '../session-folder.ts'
import { ControlRefusal, MAX_UNDO_PATHS } from '../agent/control.ts'
import type { ControlAnswer, ControlHandler } from '../agent/control.ts'
import { CheckpointRefusal, CheckpointService, checkpointSettingsOf, DEFAULT_CHECKPOINT_SETTINGS, realFolder } from './service.ts'
import { realBirthTimes } from './birth-times.ts'
import { noFollowMethodFor } from '../held/load.ts'
import { SnapshotError } from './store.ts'
import { related, TurnTracker } from './tracker.ts'
import { NestedGitGuard } from '../agent/nested-git-guard.ts'
import type { NestedGitGuardOptions } from '../agent/nested-git-guard.ts'

/** How often old checkpoints are pruned while the agent runs. */
const PRUNE_EVERY_MS = 24 * 60 * 60_000

/** The longest list of paths an undo request may name. */
/** The most paths an undo request may name, each at most MAX_PATH_BYTES: together within the socket's line (control.ts). */
const MAX_EXTRA = MAX_UNDO_PATHS
const MAX_PATH_BYTES = 4096

export interface AgentCheckpointsOptions {
  readonly paths: FieldbookPaths
  /** The environment the agent was started with: its PATH is where git is looked for; its HOME, the home folder. */
  readonly env: Readonly<Record<string, string | undefined>>
  readonly log: (line: string) => void
  /** The watch for a `.git` a command plants in a session's folder: its options besides those given here. */
  readonly nestedGit?: Omit<NestedGitGuardOptions, 'log' | 'jobsIn'>
  /**
   * Told too when each session (a subagent too) begins to run, and stops, with its folder as dsh gives it: the Windows
   * sandbox's project permissions follow these (windows/project-access.ts).
   */
  readonly sessions?: {
    started(cwd: string, sessionId: string, how: { readonly fullAccess: boolean; readonly root?: string | undefined }): void
    stopped(cwd: string, sessionId: string): void
  }
}

export class AgentCheckpoints {
  readonly service: CheckpointService
  /** The watch for a `.git` a command plants in a session's folder (N1): it follows the same sessions. */
  readonly nestedGit: NestedGitGuard
  readonly #options: AgentCheckpointsOptions
  #tracker: TurnTracker | undefined
  #events: EventChannel | undefined
  #gateway: GatewayClient | undefined
  #sessions = new Map<string, SessionSummary>()
  #listing: Promise<void> | undefined
  #pruneTimer: NodeJS.Timeout | undefined
  #attached = 0

  constructor(options: AgentCheckpointsOptions) {
    this.#options = options
    this.service = new CheckpointService({
      root: join(options.paths.stateDir, 'checkpoints'),
      settings: async () => {
        try {
          return checkpointSettingsOf((await loadConfig(options.paths.configJson))?.checkpoints)
        } catch {
          return DEFAULT_CHECKPOINT_SETTINGS
        }
      },
      refusal: (folder) => {
        const check = checkSessionFolder(folder, options.paths, options.env as PathEnvironment)
        return check.ok ? undefined : check.message
      },
      busyIn: (folder) => this.#busyIn(folder),
      // Probed in Fieldbook's own cache and state folders, never in a project.
      realBirthTimes: (device) => realBirthTimes(device, [options.paths.cacheDir, options.paths.stateDir]),
      // macOS and Windows: their handle-relative calls, through koffi from the dsh install.json names.
      noFollow: () => noFollowMethodFor(options.paths.installJson),
      log: options.log,
    })
    this.nestedGit = new NestedGitGuard({
      realBirthTimes: (device) => realBirthTimes(device, [options.paths.cacheDir, options.paths.stateDir]),
      ...options.nestedGit,
      log: options.log,
      jobsIn: (folder) => this.#jobsAnywhereIn(folder),
    })
  }

  /** Prune now, and every day from now on, until disposed. */
  startPruning(): void {
    if (this.#pruneTimer !== undefined) return
    const prune = (): void => void this.service.prune().catch((error: unknown) => this.#options.log(`checkpoints: pruning failed: ${messageOf(error)}`))
    prune()
    this.#pruneTimer = setInterval(prune, PRUNE_EVERY_MS)
    this.#pruneTimer.unref()
  }

  /**
   * dsh is ready: follow what its sessions do through the supervisor's own client. Sessions already running are taken
   * as begun now, late (their turn's start was not seen).
   */
  async attach(gateway: GatewayClient): Promise<void> {
    await this.detach()
    const attached = ++this.#attached
    // macOS and Windows: the guard moves through the system's handle-relative calls, with koffi from Fieldbook's copy of
    // dsh (loaded once; tried again at the next attach when it could not be: until then it only tells). Linux has its own.
    if (process.platform === 'win32' || process.platform === 'darwin') this.nestedGit.useMethod(await noFollowMethodFor(this.#options.paths.installJson))
    this.#gateway = gateway
    const tracker = new TurnTracker(
      {
        sessionInfo: (sessionId) => this.#sessionInfo(sessionId),
        follow: async (sessionId, handlers) => {
          const stream = await followSession(
            gateway,
            sessionId,
            {
              onFrame: (frame) => {
                if (frame.type === 'snapshot') handlers.onEvents(frame.events)
                else if (frame.type === 'event') handlers.onEvents([frame.event])
              },
              onEnd: () => handlers.onEnd(),
              onError: () => handlers.onEnd(),
            },
            { activate: false, assistantStream: false, maxMessages: 60, turnWindow: { minMessages: 1, minTurns: 1 }, timeoutMs: 15_000 },
          )
          return { close: () => stream.close() }
        },
        backgroundCommandsElsewhere: (folder, root) => this.#backgroundElsewhere(gateway, folder, root),
        realFolder: (folder) => realFolder(folder),
        log: this.#options.log,
        running: {
          started: (folder, sessionId, how) => {
            this.#options.sessions?.started(how.cwd, sessionId, { fullAccess: how.fullAccess, root: how.root })
            this.nestedGit.sessionStarted(folder, sessionId, how)
          },
          stopped: (folder, sessionId, cwd) => {
            this.#options.sessions?.stopped(cwd, sessionId)
            this.nestedGit.sessionStopped(folder, sessionId)
          },
          turnEnded: (folder) => this.nestedGit.turnEnded(folder),
        },
      },
      this.service,
    )
    this.#tracker = tracker
    await this.#openEvents(gateway, tracker, attached)
  }

  async #openEvents(gateway: GatewayClient, tracker: TurnTracker, attached: number): Promise<void> {
    try {
      const events = await gateway.openEvents(
        {
          onNotice: (notice) => {
            switch (notice.kind) {
              case 'added':
                this.#sessions.set(notice.session.sessionId, notice.session)
                return
              case 'removed':
                this.#sessions.delete(notice.sessionId)
                return
              case 'status':
                void tracker.status(notice.sessionId, notice.running)
                return
              default:
                return
            }
          },
          // A request for an answer is never answered here: it waits for a window, as with no window open.
        },
        { timeoutMs: 15_000 },
      )
      if (attached !== this.#attached) {
        events.close()
        return
      }
      this.#events = events
      // Lost while dsh still runs (the socket dropped): opened again, and what runs then taken up.
      void events.done.then(() => {
        if (attached !== this.#attached || this.#events !== events) return
        this.#events = undefined
        setTimeout(() => {
          if (attached === this.#attached) void this.#openEvents(gateway, tracker, attached)
        }, 2000).unref()
      })
      await this.#refreshSessions(true)
      // What runs now: taken up (late), followed again; what stopped while the stream was closed, stopped.
      await tracker.resync(new Set([...this.#sessions.values()].filter((session) => session.running).map((session) => session.sessionId)))
    } catch (error) {
      this.#options.log(`checkpoints: could not follow dsh's sessions, so turns get no snapshots until it is ready again: ${messageOf(error)}`)
    }
  }

  /** dsh went away, or the supervisor stops: open turns end now. */
  async detach(): Promise<void> {
    this.#attached += 1
    this.#events?.close()
    this.#events = undefined
    this.#gateway = undefined
    const tracker = this.#tracker
    this.#tracker = undefined
    this.#sessions.clear()
    await tracker?.close()
    // dsh's commands went with it: each folder watched is read through once more, and let go.
    await this.nestedGit.detached()
  }

  async dispose(): Promise<void> {
    if (this.#pruneTimer !== undefined) clearInterval(this.#pruneTimer)
    this.#pruneTimer = undefined
    await this.detach()
    await this.nestedGit.close()
  }

  /** Every turn noticed so far recorded: for tests. */
  async settled(): Promise<void> {
    await this.#tracker?.settled()
  }

  async #sessionInfo(sessionId: string): Promise<{ cwd: string | undefined; parentSessionId: string | undefined; fullAccess: boolean } | undefined> {
    let found = this.#sessions.get(sessionId)
    if (found === undefined) {
      await this.#refreshSessions(false)
      found = this.#sessions.get(sessionId)
    }
    return found === undefined ? undefined : { cwd: found.cwd, parentSessionId: found.parentSessionId, fullAccess: isFullAccess(found) }
  }

  /** dsh's session list again; calls that come while one is under way share it. */
  async #refreshSessions(force: boolean): Promise<void> {
    const gateway = this.#gateway
    if (gateway === undefined) return
    if (this.#listing !== undefined && !force) return this.#listing
    const listing = (async () => {
      try {
        const sessions = await listSessions(gateway, { timeoutMs: 10_000 })
        this.#sessions = new Map(sessions.map((session) => [session.sessionId, session]))
      } catch (error) {
        this.#options.log(`checkpoints: could not list dsh's sessions: ${messageOf(error)}`)
      }
    })()
    this.#listing = listing
    try {
      await listing
    } finally {
      if (this.#listing === listing) this.#listing = undefined
    }
  }

  /**
   * Whether a session other than `except` (and its subagents), in the folder or one inside or above it, has a
   * background command running: `true`, `false`, or `unknown` when dsh did not say.
   */
  async #jobsIn(gateway: GatewayClient, folder: string, except: string | undefined, limit: number): Promise<boolean | 'unknown'> {
    const rootOf = (session: SessionSummary): string => {
      let at: SessionSummary | undefined = session
      for (let depth = 0; at?.parentSessionId !== undefined && depth < 8; depth += 1) at = this.#sessions.get(at.parentSessionId) ?? undefined
      return at?.sessionId ?? session.sessionId
    }
    // Sessions are named by the folder dsh was given; the folder here is its real path.
    const realOf = new Map<string, string | undefined>()
    for (const cwd of new Set([...this.#sessions.values()].flatMap((session) => (session.cwd === undefined ? [] : [session.cwd])))) realOf.set(cwd, await realFolder(cwd))
    const others = [...this.#sessions.values()]
      // Only a session whose agent dsh has loaded can have a command running: the others are not asked.
      .filter((session) => session.agentAvailable && session.cwd !== undefined && related(realOf.get(session.cwd) ?? session.cwd, folder) && (except === undefined || rootOf(session) !== except))
      .sort((one, other) => (other.updatedAt ?? 0) - (one.updatedAt ?? 0))
    // Every one of them, at once; more than `limit`, and dsh is not asked: it cannot be told in time.
    if (others.length > limit) return 'unknown'
    let unknown = false
    const answers = await Promise.all(
      others.map((session) =>
        listJobs(gateway, session.sessionId, { timeoutMs: 5000 }).catch(() => {
          unknown = true
          return []
        }),
      ),
    )
    if (answers.some((jobs) => jobs.some((job) => job.status === 'running' || job.status === 'stopping'))) return true
    return unknown ? 'unknown' : false
  }

  /** Whether a background command of any session runs in a folder, or one inside or above it; none once dsh is gone. */
  async #jobsAnywhereIn(folder: string): Promise<boolean | 'unknown'> {
    const gateway = this.#gateway
    if (gateway === undefined) return false
    await this.#refreshSessions(true)
    return this.#jobsIn(gateway, folder, undefined, 50)
  }

  async #backgroundElsewhere(gateway: GatewayClient, folder: string, root: string): Promise<boolean> {
    // Not answered: counted as running, so that the turn's files are asked about rather than taken as its own.
    return (await this.#jobsIn(gateway, folder, root, 50)) !== false
  }

  /** Why undo must wait in a folder now, or `undefined`: sessions and background commands, in it, above or inside it. */
  async #busyIn(folder: string): Promise<string | undefined> {
    const tracker = this.#tracker
    const gateway = this.#gateway
    if (tracker === undefined || gateway === undefined) return 'The agent is not ready, so Fieldbook cannot tell whether a command runs in this folder.'
    if (tracker.runningIn(folder)) return 'A session runs in this folder, or in a folder inside or above it.'
    await this.#refreshSessions(true)
    const jobs = await this.#jobsIn(gateway, folder, undefined, 50)
    if (jobs === true) return 'A background command of a session runs in this folder, or in a folder inside or above it.'
    if (jobs === 'unknown') return 'The agent did not say whether a background command runs in this folder (or more than 50 sessions are loaded there, above it and inside it).'
    return undefined
  }

  /** The control socket's checkpoint requests. */
  handlers(): Record<string, ControlHandler> {
    const service = this.service
    const guarded = (handler: (request: Readonly<Record<string, unknown>>) => Promise<ControlAnswer>): ControlHandler => async (request) => {
      try {
        return await handler(request)
      } catch (error) {
        if (error instanceof CheckpointRefusal) throw new ControlRefusal(error.code, error.message)
        if (error instanceof SnapshotError) throw new ControlRefusal(error.problem, error.message)
        throw error
      }
    }
    return {
      'checkpoint-before': guarded(async (request) => {
        const sessionId = text(request, 'sessionId')
        const tracker = this.#tracker
        if (tracker === undefined) throw new ControlRefusal('not-ready', 'The agent is not ready.')
        const outcome = await tracker.before(sessionId)
        return outcome.state === 'failed' ? { state: 'failed', problem: outcome.error.problem, message: outcome.error.message } : { state: outcome.state }
      }),
      'checkpoint-prepare': guarded(async (request) => ({ ...(await service.prepare(folderOf(request))) })),
      'checkpoint-turns': guarded(async (request) => {
        const { availability, turns } = await service.turns(folderOf(request), text(request, 'sessionId'))
        return { availability, turns }
      }),
      'checkpoint-file': guarded(async (request) => {
        const which = request['which'] === 'after' ? 'after' : 'before'
        const found = await service.fileAt(folderOf(request), text(request, 'sessionId'), turnOf(request), which, text(request, 'path'))
        return found === undefined ? { exists: false } : { exists: true, content: found.content.toString('base64'), mode: found.mode }
      }),
      'checkpoint-undo-plan': guarded(async (request) => ({ plan: await service.undoPlan(folderOf(request), text(request, 'sessionId'), turnOf(request)) })),
      'checkpoint-undo': guarded(async (request) => {
        const extra = request['extra']
        if (!Array.isArray(extra) || extra.length > MAX_EXTRA || !extra.every((path) => typeof path === 'string' && Buffer.byteLength(path) <= MAX_PATH_BYTES)) throw new ControlRefusal('bad-request', 'extra is a list of paths.')
        return { outcome: await service.undo(folderOf(request), text(request, 'sessionId'), turnOf(request), text(request, 'token'), extra as string[]) }
      }),
      'checkpoint-forget': guarded(async (request) => {
        const ids = request['sessionIds']
        if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string')) throw new ControlRefusal('bad-request', 'sessionIds is a list of session IDs.')
        // A window's "before" for one of them is let go first, so that nothing of theirs is held.
        await this.#tracker?.forget(ids as string[])
        return { forgotten: await service.forget(ids as string[]) }
      }),
    }
  }
}

/** Whether dsh's list says a session is in Full access (its permission preset `danger-full-access`): its commands are not sandboxed. */
function isFullAccess(session: SessionSummary): boolean {
  const permissions = session.projections['permissions']
  return typeof permissions === 'object' && permissions !== null && (permissions as Record<string, unknown>)['currentValue'] === 'danger-full-access'
}

function text(request: Readonly<Record<string, unknown>>, key: string): string {
  const value = request[key]
  if (typeof value !== 'string' || value === '' || value.length > 4096) throw new ControlRefusal('bad-request', `${key} is missing.`)
  return value
}

function folderOf(request: Readonly<Record<string, unknown>>): string {
  const folder = text(request, 'folder')
  if (!folder.startsWith('/')) throw new ControlRefusal('bad-request', 'folder is an absolute path.')
  return folder
}

function turnOf(request: Readonly<Record<string, unknown>>): number {
  const turn = request['turn']
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0) throw new ControlRefusal('bad-request', 'turn is a turn number.')
  return turn
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
