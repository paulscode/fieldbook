// The supervisor's guard against repositories a command plants in a project (N1; nested-git.ts says why).
//
// When: while a session of a folder runs (the tracker of the checkpoints says when one starts and stops, from dsh's
// `$events`), and after it has stopped for as long as a background command of any session in that folder (or one
// inside or above it) runs, and a grace period beyond (GRACE_MS). Every sandboxed command runs in one of those.
//
// What: the folder is watched, every folder of it (NestedGitWatch); the `.git` entries there when the watch began are
// the project's own and the person's. An entry named `.git` that comes below the top, at any depth, or one of those replaced or rewritten (a `.git` file that names another folder now), is moved
// aside at once to `.git.fieldbook-quarantine-<time>-<random>` beside it, and the person is told, in the panel
// (`nested-git-notices`, a long poll, as the network questions are), with how to put it back. One of those moved
// elsewhere in the project (the same folder, by its device and inode, no longer where it was) is left. When each turn
// ends, and when the watch stops, the whole folder is read for `.git` entries as well: that finds what the watch
// missed (a folder past its limit, a change the system dropped).
//
// The top's own `.git` is left whatever happens to it: where it exists the sandbox mounts it read-only, and where it
// does not, a new one is as likely the person's own `git init` (while the watch lasts after a turn) as a command's;
// PLAN §3.4 lists that case among the limits.
//
// The agent's own `git init` or `git clone` in the project makes a `.git` too, and it is moved aside the same way:
// commands are not refused for it (a command line cannot be read reliably for what it does), the notice says what to
// do if it was wanted.
//
// What it does not do: a `.git` folder that was there when the watch began is not watched inside (its config and
// hooks): the sandbox keeps only the project's own top `.git` read-only. Nor does it stop a command that plants one
// while the watch starts (the folders are read one by one), or while the supervisor was not running.
//
// Linux moves it; macOS's sandbox refuses the name itself (seatbelt-runner.ts), and here, with no safe way to move it
// (no-follow.ts), the person is told and nothing is moved. Windows: left to its own sandbox's design (W1), so off.
import { randomBytes } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { ControlRefusal } from './control.ts'
import type { ControlAnswer, ControlHandler } from './control.ts'
import type { CheckFinding } from './files.ts'
import { findGitEntries, identityOf, kindOfIdentity, NestedGitWatch, quarantineEntry } from '../nested-git.ts'
import type { GitEntryKind, QuarantineOutcome } from '../nested-git.ts'
import { noFollowMethod } from '../no-follow.ts'
import type { NoFollowMethod } from '../no-follow.ts'

/** How long a folder stays watched after the last session in it stopped, with no background command running. */
export const GRACE_MS = 30_000

/** How often, past that, whether a background command still runs there is asked. */
export const JOBS_POLL_MS = 10_000

/** The most notices kept: the oldest go first. */
export const MAX_NOTICES = 50

/** The longest a long poll for the notices waits. */
export const MAX_WAIT_MS = 60_000

/** A `.git` the guard found, and what it did. */
export interface NestedGitNotice {
  readonly id: string
  /** The session's folder (its real path) the `.git` is in. */
  readonly folder: string
  /** Where it was, relative to the folder: `docs/.git`. */
  readonly path: string
  readonly kind: GitEntryKind
  /** `moved` aside, to `movedTo`; `left` where it is, for `why`. */
  readonly outcome: 'moved' | 'left'
  /** Where it is now, relative to the folder, when moved. */
  readonly movedTo?: string
  readonly why?: string
  /** When, as an ISO time. */
  readonly at: string
}

export interface NestedGitGuardOptions {
  readonly log: (line: string) => void
  /**
   * Whether a background command of any session runs in a folder, or one inside or above it: `unknown` when dsh did
   * not say (the folder stays watched). None runs when left out.
   */
  readonly jobsIn?: (folder: string) => Promise<boolean | 'unknown'>
  /** A warning, for the status answer and doctor, each time the list of them changes: a folder that cannot be watched whole. */
  readonly warnings?: (warnings: readonly CheckFinding[]) => void
  readonly graceMs?: number
  readonly jobsPollMs?: number
  /** The most folders of one project watched (nested-git.ts, watchBudget). */
  readonly maxFolders?: number
  /** Whether a name can be moved without following a link on the way: this system's when left out. */
  readonly method?: NoFollowMethod
  /** Watch nothing: Windows (W1 decides), and the integration test that shows what the watch closes. */
  readonly off?: boolean
}

/** One folder watched. */
interface Folder {
  readonly folder: string
  readonly watch: NestedGitWatch
  /** The `.git` entries the folder had when its watch began, by relative path: their identities. */
  readonly baseline: Map<string, string>
  /** The sessions (by their root) running in it now. */
  readonly roots: Set<string>
  /** The watch's start: everything else waits for it. */
  readonly ready: Promise<void>
  /** The looks at what is there, one after the other. */
  work: Promise<void>
  /** Paths waiting for a look: one look each, however many changes come meanwhile. */
  readonly due: Set<string>
  /** `.git` entries left where they are (identity by path), so that each is said once. */
  readonly left: Map<string, string>
  idle: NodeJS.Timeout | undefined
  closed: boolean
}

export class NestedGitGuard {
  readonly #options: NestedGitGuardOptions
  readonly #method: NoFollowMethod
  readonly #folders = new Map<string, Folder>()
  #notices: NestedGitNotice[] = []
  #version = 0
  readonly #listeners = new Set<() => void>()
  readonly #warnings = new Map<string, CheckFinding>()
  #closed = false

  constructor(options: NestedGitGuardOptions) {
    this.#options = options
    this.#method = options.method ?? noFollowMethod()
  }

  /** A session (`root`, its family) began to run in a folder (its real path). */
  sessionStarted(folder: string, root: string): void {
    if (this.#options.off === true || this.#closed) return
    const watched = this.#folders.get(folder) ?? this.#watch(folder)
    watched.roots.add(root)
    clearTimeout(watched.idle)
    watched.idle = undefined
  }

  /** A session stopped running in a folder: the folder is read through; it stays watched while commands may run. */
  sessionStopped(folder: string, root: string): void {
    const watched = this.#folders.get(folder)
    if (watched === undefined) return
    watched.roots.delete(root)
    this.#scan(watched)
    if (watched.roots.size === 0) this.#armIdle(watched, this.#options.graceMs ?? GRACE_MS)
  }

  /** A turn ended in a folder: the folder is read through for a `.git` the watch missed. */
  turnEnded(folder: string): void {
    const watched = this.#folders.get(folder)
    if (watched !== undefined) this.#scan(watched)
  }

  /** dsh went away: its commands with it (bwrap dies with its parent). Each folder is read through once more, and let go. */
  async detached(): Promise<void> {
    await Promise.all([...this.#folders.values()].map((watched) => this.#stop(watched)))
  }

  /** The supervisor stops. */
  async close(): Promise<void> {
    await this.detached()
    this.#closed = true
    for (const listener of [...this.#listeners]) listener()
  }

  /** Every look under way done: for tests. */
  async settled(): Promise<void> {
    for (const watched of [...this.#folders.values()]) {
      await watched.ready
      await watched.work
    }
  }

  /** The folders watched now: for tests. */
  get watching(): readonly string[] {
    return [...this.#folders.keys()]
  }

  get notices(): readonly NestedGitNotice[] {
    return this.#notices
  }

  /** The notices, once they differ from version `after`, or after `waitMs`. */
  async wait(after: number | undefined, waitMs: number, signal?: AbortSignal): Promise<{ readonly version: number; readonly notices: readonly NestedGitNotice[] }> {
    if (after === this.#version && waitMs > 0 && signal?.aborted !== true && !this.#closed) {
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer)
          this.#listeners.delete(finish)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, waitMs)
        this.#listeners.add(finish)
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
    return { version: this.#version, notices: this.#notices }
  }

  /** The person has read a notice: it goes, in every window. @returns whether it was there. */
  dismiss(id: string): boolean {
    const before = this.#notices.length
    this.#notices = this.#notices.filter((notice) => notice.id !== id)
    if (this.#notices.length === before) return false
    this.#changed()
    return true
  }

  /** The control socket's requests. */
  handlers(): Record<string, ControlHandler> {
    return {
      'nested-git-notices': async (request): Promise<ControlAnswer> => {
        const after = request['after']
        const wait = request['waitMs']
        const waitMs = typeof wait === 'number' && Number.isFinite(wait) ? Math.max(0, Math.min(MAX_WAIT_MS, wait)) : 0
        const { version, notices } = await this.wait(typeof after === 'number' ? after : undefined, waitMs)
        return { version, notices }
      },
      'nested-git-dismiss': (request): ControlAnswer => {
        const id = request['noticeId']
        if (typeof id !== 'string' || id === '' || id.length > 100) throw new ControlRefusal('bad-request', 'A notice is named by its noticeId.')
        return { outcome: this.dismiss(id) ? 'dismissed' : 'gone' }
      },
    }
  }

  #changed(): void {
    this.#version += 1
    for (const listener of [...this.#listeners]) listener()
  }

  #watch(folder: string): Folder {
    const baseline = new Map<string, string>()
    const watch = new NestedGitWatch(
      folder,
      {
        found: (relative) => this.#due(watched, relative),
        degraded: (why) => this.#degraded(folder, why),
      },
      { maxFolders: this.#options.maxFolders },
    )
    const ready = (async () => {
      const started = Date.now()
      try {
        for (const [path, identity] of await watch.start()) baseline.set(path, identity)
        this.#options.log(`nested-git: watching ${folder} (${watch.size} folders, ${baseline.size} .git already there) after ${Date.now() - started} ms`)
      } catch (error) {
        this.#options.log(`nested-git: could not watch ${folder}: ${messageOf(error)}`)
      }
    })()
    const watched: Folder = { folder, watch, baseline, roots: new Set(), ready, work: ready, due: new Set(), left: new Map(), idle: undefined, closed: false }
    this.#folders.set(folder, watched)
    return watched
  }

  #degraded(folder: string, why: string): void {
    this.#options.log(`nested-git: ${folder}: ${why}`)
    this.#warnings.set(folder, {
      code: 'nested-git-watch',
      warning: true,
      message: `Fieldbook could not watch every folder of ${folder} for a new .git while the agent worked there: ${why} It still looks for one when each turn ends, but VS Code's git extension may open it first. Raising fs.inotify.max_user_watches helps.`,
    })
    this.#options.warnings?.([...this.#warnings.values()])
  }

  /** Look at a path soon (after the looks already due), once however many changes are reported meanwhile. */
  #due(watched: Folder, relative: string): void {
    if (watched.closed || watched.due.has(relative)) return
    watched.due.add(relative)
    watched.work = watched.work.then(async () => {
      watched.due.delete(relative)
      await this.#look(watched, relative)
    })
  }

  /** Read the whole folder for `.git` entries, after the looks already due. */
  #scan(watched: Folder): void {
    watched.work = watched.work.then(async () => {
      const { entries, complete } = await findGitEntries(watched.folder).catch(() => ({ entries: new Map<string, string>(), complete: false }))
      if (!complete) this.#options.log(`nested-git: ${watched.folder} could not be read through for .git entries`)
      for (const [relative, identity] of entries) if (watched.baseline.get(relative) !== identity) await this.#look(watched, relative)
    })
  }

  /** What is at a `.git` path now: left when it is one of the folder's own, moved aside otherwise. */
  async #look(watched: Folder, relative: string): Promise<void> {
    // The top's own: see above.
    if (!relative.includes('/')) return
    let outcome: QuarantineOutcome
    try {
      outcome = await quarantineEntry(watched.folder, relative, (identity) => this.#keep(watched, relative, identity), { method: this.#method })
    } catch (error) {
      this.#options.log(`nested-git: could not look at ${relative} in ${watched.folder}: ${messageOf(error)}`)
      return
    }
    switch (outcome.outcome) {
      case 'gone':
        return
      case 'kept':
        // One of the folder's own, there or moved there: known here from now on.
        for (const [path, identity] of watched.baseline) if (identity === outcome.identity && path !== relative) watched.baseline.delete(path)
        watched.baseline.set(relative, outcome.identity)
        return
      case 'moved':
        this.#options.log(`nested-git: moved ${relative} in ${watched.folder} aside to ${outcome.movedTo}`)
        this.#notice({ folder: watched.folder, path: relative, kind: kindOfIdentity(outcome.identity), outcome: 'moved', movedTo: outcome.movedTo })
        return
      case 'left':
        if (watched.left.get(relative) === outcome.identity) return
        watched.left.set(relative, outcome.identity ?? '')
        this.#options.log(`nested-git: found ${relative} in ${watched.folder}, not moved: ${outcome.why}`)
        this.#notice({ folder: watched.folder, path: relative, kind: outcome.identity === undefined ? 'other' : kindOfIdentity(outcome.identity), outcome: 'left', why: outcome.why })
        return
    }
  }

  /**
   * Whether a `.git` with this identity at this path is the folder's own: the one there when the watch began, or one
   * of those, moved here from where it no longer is.
   */
  async #keep(watched: Folder, relative: string, identity: string): Promise<boolean> {
    if (watched.baseline.get(relative) === identity) return true
    for (const [path, known] of watched.baseline) {
      if (known !== identity || path === relative) continue
      // A file's identity can be had twice (a hard link): only one no longer where it was is a move.
      const still = await findAt(watched.folder, path)
      return still !== identity
    }
    return false
  }

  #notice(fields: Omit<NestedGitNotice, 'id' | 'at'>): void {
    this.#notices = [...this.#notices, { id: randomBytes(8).toString('hex'), at: new Date().toISOString(), ...fields }].slice(-MAX_NOTICES)
    this.#changed()
  }

  /** No session runs in the folder: after `delayMs`, unless one starts, it is let go once no background command runs there. */
  #armIdle(watched: Folder, delayMs: number): void {
    clearTimeout(watched.idle)
    watched.idle = setTimeout(() => {
      watched.idle = undefined
      void (async () => {
        if (watched.closed || watched.roots.size > 0) return
        const jobs = (await this.#options.jobsIn?.(watched.folder).catch(() => 'unknown' as const)) ?? false
        if (watched.closed || watched.roots.size > 0) return
        if (jobs !== false) this.#armIdle(watched, this.#options.jobsPollMs ?? JOBS_POLL_MS)
        else await this.#stop(watched)
      })()
    }, delayMs)
    watched.idle.unref()
  }

  /** Read the folder through once more, and stop watching it. */
  async #stop(watched: Folder): Promise<void> {
    if (watched.closed) return
    clearTimeout(watched.idle)
    watched.idle = undefined
    this.#scan(watched)
    watched.closed = true
    if (this.#folders.get(watched.folder) === watched) this.#folders.delete(watched.folder)
    await watched.work.catch(() => undefined)
    watched.watch.close()
    this.#options.log(`nested-git: stopped watching ${watched.folder}`)
  }
}

/** The identity of what is at a path in a folder now (links not followed), or `undefined`. */
async function findAt(folder: string, relative: string): Promise<string | undefined> {
  const path = join(folder, relative)
  const stats = await lstat(path).catch(() => undefined)
  return stats === undefined ? undefined : identityOf(path, stats)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
