// The supervisor's guard against repositories a command plants in a project (N1; nested-git.ts says why).
//
// When: while a session of a folder runs (the tracker of the checkpoints says when each session, subagents included,
// starts and stops, from dsh's `$events`), and after it has stopped for as long as a background command of any
// session in that folder (or one inside or above it) runs, and a grace period beyond (GRACE_MS). Every sandboxed
// command runs in one of those. A session in Full access is not watched: its commands are not sandboxed, they run as
// the person.
//
// What: the folder is watched, every folder of it (NestedGitWatch); what is there when the watch begins is the
// project's own and the person's (unless the file system says it was born after the session began). Then, at once:
// - an entry named `.git` that comes below the top, at any depth, or one of those replaced or rewritten (a `.git` file
//   that names another folder now), is moved aside to `.git.fieldbook-quarantine-<time>-<random>` beside it, and made
//   inert (its HEAD renamed, a note put in it);
// - a folder below the top that comes to look like a git directory (HEAD with objects and refs, or commondir: git
//   takes it for a bare repository, and runs what its config names) has its HEAD moved aside;
// - in a repository that was already nested in the project (a `.git` folder below the top, or a folder shaped like
//   one), a change to `config`, `config.worktree`, `commondir` or the hooks moves that file aside;
// - a folder whose owner may not read or search it is given back u+rx and looked into (a command's `chmod 311` would
//   hide a `.git` in it otherwise);
// and the person is told, in the panel (`nested-git-notices`, a long poll, as the network questions are), with how to
// put it back. A `.git` that was there, moved elsewhere in the project (the same folder, by device and inode, no longer
// where it was), is left. The folders the guard moved aside are not looked into again; any other folder of that name
// is an ordinary folder.
//
// The top of the folder: its own `.git` is mounted read-only in the sandbox where it exists. One that comes where there
// was none, or the top made to look like a git directory, is moved aside while a session runs there or a background
// command is known to; in the grace period after, it is only said (it looks the same as the person's own `git init`).
//
// When the watch cannot watch every folder (more than the folders all watches may watch together, or the system's
// limit), the folders are read through every few seconds instead, and at each turn's end; and when a watch stops.
//
// The agent's own `git init` or `git clone` in a subfolder makes a `.git` too, and it is moved aside the same way, as is
// the person's own (a clone, a submodule update) during a turn or the grace period: commands are not refused for it (a
// command line cannot be read reliably for what it does); the notice says what to do if it was wanted.
//
// Linux moves. macOS and Windows move too, through their handle-relative calls (W4's, loaded with koffi from Fieldbook's
// copy of dsh: useMethod); without koffi there, nothing is moved and the person is told. macOS's sandbox also refuses
// the name `.git` itself (seatbelt-runner.ts), so what moves there is a folder shaped like a git directory under another
// name and a changed setting or hook of a repository nested before; Windows' sandbox accounts are denied every `.git`
// that is there as each turn begins (windows/project-access.ts), which a new one is not until the next turn.
import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { ControlRefusal } from './control.ts'
import type { ControlAnswer, ControlHandler } from './control.ts'
import type { CheckFinding } from './files.ts'
import { bornAfter, isOverlay } from '../checkpoints/restore.ts'
import { identityOf, kindOfIdentity, looksLikeGitDir, MAX_WATCHED_FOLDERS, moveAside, NestedGitWatch, openFolder, QUARANTINE_MARK, REPO_FILES, WatchBudget, watchBudget } from '../nested-git.ts'
import type { Degraded, FolderReading, GitEntryKind, KeepVerdict } from '../nested-git.ts'
import { insideHeld, noFollowMethod } from '../no-follow.ts'
import type { NoFollowMethod } from '../no-follow.ts'

/** How long a folder stays watched after the last session in it stopped, with no background command running. */
export const GRACE_MS = 30_000

/** How often, past that, whether a background command still runs there is asked. */
export const JOBS_POLL_MS = 10_000

/** How often, at least, a folder the watch cannot watch whole is read through again. */
export const SWEEP_MS = 5_000

/** The most notices kept: the oldest go first. */
export const MAX_NOTICES = 50

/** The longest a long poll for the notices waits. */
export const MAX_WAIT_MS = 60_000

/** How long after a move that failed (something open in it, on Windows) the guard looks again, at first. */
export const RETRY_MS = 2_000

/** The longest between two looks again. */
export const MAX_RETRY_MS = 60_000

export { REPO_FILES }

/** What a notice is about. */
export type NestedGitKind =
  /** A `.git` entry (a folder, a file naming another folder, a link, something else). */
  | GitEntryKind
  /** A folder shaped like a git directory: its HEAD. */
  | 'gitdir'
  /** A file of a repository that was nested in the project before: its config, or a hook. */
  | 'repo-file'
  /** A folder its owner could not read or search. */
  | 'unreadable'

/** Something the guard found, and what it did. */
export interface NestedGitNotice {
  readonly id: string
  /** The session's folder (its real path). */
  readonly folder: string
  /** What, relative to the folder: `docs/.git`; the folder for a `gitdir` or `unreadable` (`.` for the top). */
  readonly path: string
  readonly kind: NestedGitKind
  /** `moved` aside, to `movedTo`; `left` where it is, for `why`; `opened`: an unreadable folder given back u+rx. */
  readonly outcome: 'moved' | 'left' | 'opened'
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
  /** The warnings, for the status answer and doctor, each time they change: folders that cannot be watched whole. */
  readonly warnings?: (warnings: readonly CheckFinding[]) => void
  /** Whether the file system of a device keeps real birth times (checkpoints/birth-times.ts); none are trusted without it. */
  readonly realBirthTimes?: (device: number) => Promise<boolean>
  /** Whether a folder is on an overlay file system, whose birth times are not trusted (restore.ts, isOverlay). */
  readonly isOverlay?: (folder: string) => Promise<boolean>
  readonly graceMs?: number
  readonly jobsPollMs?: number
  readonly sweepMs?: number
  /** Whether repository files' names are taken in any case: Windows' and macOS's when left out. */
  readonly foldCase?: boolean
  /** How long after a move that failed the guard looks again (RETRY_MS). */
  readonly retryMs?: number
  /** The most folders every watch together watches (nested-git.ts, watchBudget). */
  readonly maxFolders?: number
  /** Whether a name can be moved without following a link on the way: this system's when left out. */
  readonly method?: NoFollowMethod
  /** The system's own watch of the whole tree (macOS's): nested-git.ts. */
  readonly recursive?: boolean
  /** Watch nothing: the integration test that shows what the watch closes. */
  readonly off?: boolean
}

/** One folder watched. */
interface Folder {
  readonly folder: string
  readonly watch: NestedGitWatch
  /** The way to move without following a link, as the watch began. */
  readonly method: NoFollowMethod
  /** When the first session began to run there (as dsh said): what is born after is not the project's own. */
  readonly since: number
  /** The `.git` entries the folder had when its watch began, by relative path: their identities. */
  readonly baseline: Map<string, string>
  /** The folders shaped like a git directory it had, by relative path: their `dev:ino`. */
  readonly gitdirs: Map<string, string>
  /** The repositories nested in it before (not the top's own `.git`): their files, by name, and those files' identities. */
  readonly repos: Map<string, Map<string, string>>
  /** The sessions running in it now. */
  readonly roots: Set<string>
  /** The watch's start: everything else waits for it. */
  readonly ready: Promise<void>
  /** The looks at what is there, one after the other. */
  work: Promise<void>
  /** Looks waiting: one each, however many changes come meanwhile. */
  readonly due: Set<string>
  /** What was said and left (by what, its identity), so that each is said once. */
  readonly left: Map<string, string>
  idle: NodeJS.Timeout | undefined
  /** A reading of the whole folder under way. */
  sweeping: Promise<void> | undefined
  sweepTimer: NodeJS.Timeout | undefined
  /** How long the last reading took. */
  sweepMs: number
  degraded: Degraded | undefined
  /** Looks again after moves that failed. */
  readonly retries: Set<NodeJS.Timeout>
  /** How many times each look was tried again, by its key. */
  readonly retried: Map<string, number>
  /** The system lost changes while a reading went on: another reading once it ends. */
  readAgain: boolean
  /** Its watch is stopping: nothing more is tried again. */
  stopping: boolean
  closed: boolean
}

export class NestedGitGuard {
  readonly #options: NestedGitGuardOptions
  #method: NoFollowMethod
  readonly #budget: WatchBudget
  readonly #folders = new Map<string, Folder>()
  /** The folders the guard moved aside itself, by `dev:ino`: never looked into again. */
  readonly #own = new Set<string>()
  #notices: NestedGitNotice[] = []
  /** Which supervisor this is: a client's version from another (one started again) is no version of this one's. */
  readonly #instance = randomBytes(6).toString('hex')
  #version = 0
  readonly #listeners = new Set<() => void>()
  readonly #warnings = new Map<string, CheckFinding>()
  readonly #fullAccess = new Set<string>()
  #closed = false
  #readings = 0

  constructor(options: NestedGitGuardOptions) {
    this.#options = options
    this.#method = options.method ?? noFollowMethod()
    this.#budget = new WatchBudget(options.maxFolders ?? watchBudget())
  }

  /**
   * The way to move without following a link, from now on (folders watched already keep theirs): macOS's or Windows',
   * once koffi is loaded from Fieldbook's copy of dsh (checkpoints/agent.ts, as dsh is attached).
   */
  useMethod(method: NoFollowMethod): void {
    if (this.#options.method === undefined) this.#method = method
  }

  /**
   * A session (a root or a subagent) began to run in a folder (its real path), at `at` as dsh said (now when left out).
   * One in Full access is not watched for.
   */
  sessionStarted(folder: string, session: string, { fullAccess = false, at = Date.now() }: { readonly fullAccess?: boolean; readonly at?: number } = {}): void {
    if (this.#options.off === true || this.#closed) return
    if (fullAccess) {
      if (!this.#fullAccess.has(session)) this.#options.log(`nested-git: session ${session} is in Full access, its commands are not sandboxed: ${folder} is not watched for it`)
      this.#fullAccess.add(session)
      return
    }
    const watched = this.#folders.get(folder) ?? this.#watch(folder, at)
    watched.roots.add(session)
    clearTimeout(watched.idle)
    watched.idle = undefined
  }

  /** A session stopped running in a folder: its nested repositories are looked at; it stays watched while commands may run. */
  sessionStopped(folder: string, session: string): void {
    this.#fullAccess.delete(session)
    const watched = this.#folders.get(folder)
    if (watched === undefined || !watched.roots.delete(session)) return
    this.#checkRepos(watched)
    if (watched.degraded !== undefined) void this.#sweep(watched)
    if (watched.roots.size === 0) this.#armIdle(watched, this.#options.graceMs ?? GRACE_MS)
  }

  /** A turn ended in a folder: its nested repositories are looked at, and, if not every folder is watched, all of it. */
  turnEnded(folder: string): void {
    const watched = this.#folders.get(folder)
    if (watched === undefined) return
    this.#checkRepos(watched)
    if (watched.degraded !== undefined) void this.#sweep(watched)
  }

  /** dsh went away: its commands with it (bwrap dies with its parent). Each folder is read through once more, and let go. */
  async detached(): Promise<void> {
    await Promise.all([...this.#folders.values()].map((watched) => this.#stop(watched)))
  }

  /** The supervisor stops. */
  async close(): Promise<void> {
    this.#closed = true
    await this.detached()
    for (const listener of [...this.#listeners]) listener()
  }

  /** Every look and reading under way done: for tests. */
  async settled(): Promise<void> {
    for (const watched of [...this.#folders.values()]) {
      await watched.ready
      await watched.sweeping
      await watched.watch.settled()
      await watched.work
    }
  }

  /**
   * The system lost changes in a folder (Windows' buffer of changes ran over): it is read through; if a reading is under
   * way, once more after it, as it may have read past what changed.
   */
  changesLost(folder: string): void {
    const watched = this.#folders.get(folder)
    if (watched === undefined || watched.closed) return
    this.#options.log(`nested-git: the system lost changes in ${folder}: reading it through`)
    if (watched.sweeping !== undefined) watched.readAgain = true
    else void this.#sweep(watched)
  }

  /** How many readings of whole folders began: for tests. */
  get readings(): number {
    return this.#readings
  }

  /** The folders watched now: for tests. */
  get watching(): readonly string[] {
    return [...this.#folders.keys()]
  }

  /** How many folders all watches watch together: for tests. */
  get watchedFolders(): number {
    return this.#budget.used
  }

  get notices(): readonly NestedGitNotice[] {
    return this.#notices
  }

  /** The notices, once they differ from version `after` of this supervisor (`instance`), or after `waitMs`. */
  async wait(after: number | undefined, waitMs: number, { instance, signal }: { readonly instance?: string; readonly signal?: AbortSignal } = {}): Promise<{ readonly instance: string; readonly version: number; readonly notices: readonly NestedGitNotice[] }> {
    const same = after === this.#version && (instance === undefined || instance === this.#instance)
    if (same && waitMs > 0 && signal?.aborted !== true && !this.#closed) {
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
    return { instance: this.#instance, version: this.#version, notices: this.#notices }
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
        const instance = request['instance']
        const waitMs = typeof wait === 'number' && Number.isFinite(wait) ? Math.max(0, Math.min(MAX_WAIT_MS, wait)) : 0
        return { ...(await this.wait(typeof after === 'number' ? after : undefined, waitMs, typeof instance === 'string' ? { instance } : {})) }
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

  #watch(folder: string, since: number): Folder {
    const method = this.#method
    const watch = new NestedGitWatch(
      folder,
      {
        found: (relative) => this.#due(watched, `git:${relative}`, () => this.#lookGit(watched, relative)),
        gitdir: (relative) => this.#due(watched, `gitdir:${relative}`, () => this.#lookGitDir(watched, relative)),
        repo: (relative) => this.#due(watched, `repo:${relative}`, () => this.#checkRepo(watched, relative)),
        degraded: (why) => this.#degraded(watched, why),
        unreadable: (relative, opened) => this.#unreadable(watched, relative, opened),
        lost: () => this.changesLost(folder),
      },
      { budget: this.#budget, method, skip: (key) => this.#own.has(key), ...(this.#options.recursive === undefined ? {} : { recursive: this.#options.recursive }) },
    )
    const watched: Folder = {
      folder,
      watch,
      method,
      since,
      baseline: new Map(),
      gitdirs: new Map(),
      repos: new Map(),
      roots: new Set(),
      ready: Promise.resolve(),
      work: Promise.resolve(),
      due: new Set(),
      left: new Map(),
      idle: undefined,
      sweeping: undefined,
      sweepTimer: undefined,
      sweepMs: 0,
      degraded: undefined,
      retries: new Set(),
      retried: new Map(),
      readAgain: false,
      stopping: false,
      closed: false,
    }
    const ready = (async () => {
      const started = Date.now()
      try {
        await this.#begin(watched, await watch.start())
        this.#options.log(`nested-git: watching ${folder} (${watch.size} folders, ${watched.baseline.size} .git and ${watched.gitdirs.size} other repositories already there) after ${Date.now() - started} ms`)
      } catch (error) {
        this.#options.log(`nested-git: could not watch ${folder}: ${messageOf(error)}`)
      }
    })()
    Object.assign(watched, { ready, work: ready })
    this.#folders.set(folder, watched)
    return watched
  }

  /**
   * What the watch began with: the project's own, unless the file system says it was born after the session began
   * (and its birth times can be trusted: not on an overlay); that is looked at as anything new.
   */
  async #begin(watched: Folder, reading: FolderReading): Promise<void> {
    const overlay = await (this.#options.isOverlay ?? isOverlay)(watched.folder).catch(() => true)
    const born = async (stats: Stats | undefined): Promise<boolean> =>
      stats !== undefined && !overlay && bornAfter(stats, watched.since, (await this.#options.realBirthTimes?.(stats.dev).catch(() => false)) ?? false)
    for (const [relative, identity] of reading.gits) {
      if (await born(reading.stats.get(relative))) this.#due(watched, `git:${relative}`, () => this.#lookGit(watched, relative))
      else watched.baseline.set(relative, identity)
    }
    for (const relative of reading.gitdirs.keys()) {
      const read = await openFolder(watched.folder, relative, watched.method)
      if (typeof read === 'string') continue
      await read.handle?.close().catch(() => undefined)
      if (await born(reading.stats.get(relative))) this.#due(watched, `gitdir:${relative}`, () => this.#lookGitDir(watched, relative))
      else watched.gitdirs.set(relative, read.key)
    }
    // The repositories nested before, but the top's own `.git` (read-only in the sandbox): their files, watched.
    const repos = [
      ...[...watched.baseline].filter(([relative, identity]) => relative.includes('/') && kindOfIdentity(identity) === 'folder').map(([relative]) => relative),
      ...[...watched.gitdirs.keys()].filter((relative) => relative !== ''),
    ]
    for (const relative of repos) {
      watched.repos.set(relative, await this.#repoFiles(watched, relative))
      await this.#watchRepo(watched, relative)
    }
  }

  /** The files of a nested repository git runs or reads as settings, by name (`hooks/<name>` for a hook): their identities. */
  async #repoFiles(watched: Folder, repo: string): Promise<Map<string, string>> {
    const folder = watched.folder
    const files = new Map<string, string>()
    for (const [inside, names] of [
      ['', [...REPO_FILES, 'hooks']],
      ['hooks', undefined],
    ] as const) {
      const read = await openFolder(folder, inside === '' ? repo : `${repo}/${inside}`, watched.method)
      if (typeof read === 'string') continue
      try {
        for (const entry of read.entries) {
          // In any case where the file system takes `Config` for `config` (NTFS, APFS), as git then reads it.
          if (names !== undefined && !names.includes((this.#options.foldCase ?? FOLDED_NAMES) ? entry.name.toLowerCase() : entry.name)) continue
          // What the guard moved aside itself, beside the hooks: git runs a hook by its exact name, never one of these.
          if (names === undefined && entry.name.includes(QUARANTINE_MARK)) continue
          const path = read.handle === undefined ? join(folder, repo, inside, entry.name) : insideHeld(read.handle, entry.name)
          const stats = await lstat(path).catch(() => undefined)
          if (stats !== undefined) files.set(inside === '' ? entry.name : `${inside}/${entry.name}`, await identityOf(path, stats))
        }
      } finally {
        await read.handle?.close().catch(() => undefined)
      }
    }
    return files
  }

  #degraded(watched: Folder, why: Degraded | undefined): void {
    watched.degraded = why
    if (why === undefined) {
      clearTimeout(watched.sweepTimer)
      watched.sweepTimer = undefined
      if (this.#warnings.delete(watched.folder)) this.#options.warnings?.([...this.#warnings.values()])
      this.#options.log(`nested-git: every folder of ${watched.folder} is watched again`)
      return
    }
    const message =
      why.reason === 'budget'
        ? `${watched.folder} has more folders than Fieldbook watches for a new .git: it watches at most ${why.max.toLocaleString('en-US')} folders at once, for every project together (${MAX_WATCHED_FOLDERS.toLocaleString('en-US')}, or a quarter of this system's fs.inotify.max_user_watches where that is less). It reads the other folders through every few seconds instead, so VS Code's git extension may open a repository there first.${why.max < MAX_WATCHED_FOLDERS ? ' Raising fs.inotify.max_user_watches raises the limit.' : ''}`
        : `The system would not let Fieldbook watch every folder of ${watched.folder} for a new .git (${why.code}). It reads them through every few seconds instead, so VS Code's git extension may open a repository there first. Raising fs.inotify.max_user_watches helps.`
    this.#options.log(`nested-git: ${message}`)
    this.#warnings.set(watched.folder, { code: 'nested-git-watch', warning: true, message })
    this.#options.warnings?.([...this.#warnings.values()])
    this.#armSweep(watched)
  }

  /** While not every folder is watched: a reading of the whole folder every few seconds (or four times as long as one takes). */
  #armSweep(watched: Folder): void {
    if (watched.closed || watched.sweepTimer !== undefined || watched.degraded === undefined) return
    watched.sweepTimer = setTimeout(
      () => {
        watched.sweepTimer = undefined
        void this.#sweep(watched).then(() => this.#armSweep(watched))
      },
      Math.max(this.#options.sweepMs ?? SWEEP_MS, 4 * watched.sweepMs),
    )
    watched.sweepTimer.unref()
  }

  /**
   * Read the whole folder through (watching what is not watched yet), and look at what is not as it was. Not in the
   * line of looks: a look a change asks for goes ahead while it reads.
   */
  #sweep(watched: Folder): Promise<void> {
    if (watched.sweeping !== undefined) return watched.sweeping
    this.#readings += 1
    const sweeping = (async () => {
      await watched.ready
      const started = Date.now()
      try {
        const reading = await watched.watch.sweep()
        for (const [relative, identity] of reading.gits) if (watched.baseline.get(relative) !== identity) this.#due(watched, `git:${relative}`, () => this.#lookGit(watched, relative))
        for (const relative of reading.gitdirs.keys()) this.#due(watched, `gitdir:${relative}`, () => this.#lookGitDir(watched, relative))
      } catch (error) {
        this.#options.log(`nested-git: could not read ${watched.folder} through: ${messageOf(error)}`)
      } finally {
        watched.sweepMs = Date.now() - started
      }
    })()
    watched.sweeping = sweeping
    void sweeping.finally(() => {
      if (watched.sweeping === sweeping) watched.sweeping = undefined
      if (watched.readAgain && !watched.closed) {
        watched.readAgain = false
        void this.#sweep(watched)
      }
    })
    return sweeping
  }

  /** A look soon (after the looks already due), once however many changes are reported meanwhile. */
  #due(watched: Folder, key: string, look: () => Promise<void>): void {
    if (watched.closed || watched.due.has(key)) return
    watched.due.add(key)
    watched.work = watched.work.then(async () => {
      watched.due.delete(key)
      try {
        await look()
      } catch (error) {
        this.#options.log(`nested-git: could not look at ${key} in ${watched.folder}: ${messageOf(error)}`)
      }
    })
  }

  /** Whether a command may run in the folder now: a session runs there, or a background command is known to. */
  async #active(watched: Folder): Promise<boolean> {
    if (watched.roots.size > 0) return true
    return ((await this.#options.jobsIn?.(watched.folder).catch(() => false as const)) ?? false) === true
  }

  /** What is at a `.git` path now: left when it is one of the folder's own, moved aside otherwise. */
  async #lookGit(watched: Folder, relative: string): Promise<void> {
    const top = !relative.includes('/')
    const keep = async (identity: string): Promise<KeepVerdict> => {
      if (watched.baseline.get(relative) === identity) return true
      for (const [path, known] of watched.baseline) {
        if (known !== identity || path === relative) continue
        // A file's identity can be had twice (a hard link): only one no longer where it was is a move.
        return (await this.#identityAt(watched.folder, path)) !== identity
      }
      if (top && !(await this.#active(watched))) return { leave: TOP_LEFT }
      return false
    }
    const outcome = await moveAside(watched.folder, relative, keep, { method: watched.method, inert: true })
    switch (outcome.outcome) {
      case 'gone':
        return
      case 'kept':
        for (const [path, identity] of watched.baseline) if (identity === outcome.identity && path !== relative) this.#moved(watched, path, relative)
        watched.baseline.set(relative, outcome.identity)
        // A repository nested before: its files may be what changed.
        if (watched.repos.has(relative)) await this.#checkRepo(watched, relative)
        return
      case 'moved':
        if (outcome.stats.isDirectory() && outcome.notInert !== true && outcome.unconfirmed !== true) {
          this.#own.add(outcome.key)
          // Its new name may have been watched already, as any folder that came.
          watched.watch.forget(outcome.movedTo)
        } else if (outcome.stats.isDirectory() || outcome.notInert === true) {
          // Its HEAD could not be renamed (something open in it), or what was moved could not be looked at after: not
          // taken for the guard's own, so that it is looked at as any folder shaped like a git directory, and its HEAD
          // moved when it can be.
          this.#options.log(`nested-git: ${outcome.movedTo} in ${watched.folder} ${outcome.notInert === true ? 'still has its HEAD' : 'could not be looked at once moved'}: looking at it again`)
          this.#due(watched, `gitdir:${outcome.movedTo}`, () => this.#lookGitDir(watched, outcome.movedTo))
        }
        this.#forgetRepo(watched, relative)
        this.#options.log(`nested-git: moved ${relative} in ${watched.folder} aside to ${outcome.movedTo}`)
        this.#notice({ folder: watched.folder, path: relative, kind: kindOfIdentity(outcome.identity), outcome: 'moved', movedTo: outcome.movedTo })
        return
      case 'left':
        this.#leftNotice(watched, `git:${relative}`, outcome.identity, { path: relative, kind: outcome.identity === undefined ? 'other' : kindOfIdentity(outcome.identity), why: outcome.why })
        this.#retry(watched, outcome, `git:${relative}`, () => this.#lookGit(watched, relative))
        return
    }
  }

  /** A nested repository known at one path, now at another: its files are known there. */
  #moved(watched: Folder, from: string, to: string): void {
    watched.baseline.delete(from)
    const files = watched.repos.get(from)
    if (files === undefined) return
    this.#forgetRepo(watched, from)
    watched.repos.set(to, files)
    void this.#watchRepo(watched, to)
  }

  /**
   * Watch a nested repository's files, then look at them once: what changed between the reading of them known and the
   * watch (a config rewritten as the watch was made) is reported by neither, and git (VS Code's too) may read it during
   * the turn.
   */
  async #watchRepo(watched: Folder, relative: string): Promise<void> {
    await watched.watch.watchRepo(relative)
    this.#due(watched, `repo:${relative}`, () => this.#checkRepo(watched, relative))
  }

  #forgetRepo(watched: Folder, relative: string): void {
    watched.repos.delete(relative)
    watched.watch.unwatchRepo(relative)
  }

  /** A folder that may look like a git directory now: its HEAD moved aside, unless it is one of the folder's own. */
  async #lookGitDir(watched: Folder, relative: string): Promise<void> {
    const read = await openFolder(watched.folder, relative, watched.method)
    if (typeof read === 'string') return
    await read.handle?.close().catch(() => undefined)
    if (this.#own.has(read.key) || !looksLikeGitDir(read.entries.map((entry) => entry.name))) return
    if (watched.gitdirs.get(relative) === read.key) {
      if (watched.repos.has(relative)) await this.#checkRepo(watched, relative)
      return
    }
    const head = read.entries.find((entry) => entry.name.toLowerCase() === 'head')?.name ?? 'HEAD'
    const top = relative === ''
    const keep = async (): Promise<KeepVerdict> => (top && !(await this.#active(watched)) ? { leave: TOP_LEFT } : false)
    const outcome = await moveAside(watched.folder, top ? head : `${relative}/${head}`, keep, { method: watched.method })
    const path = top ? '.' : relative
    if (outcome.outcome === 'moved') {
      this.#options.log(`nested-git: ${path} in ${watched.folder} looked like a git directory: moved its ${head} aside to ${outcome.movedTo}`)
      this.#notice({ folder: watched.folder, path, kind: 'gitdir', outcome: 'moved', movedTo: outcome.movedTo })
    } else if (outcome.outcome === 'left') {
      this.#leftNotice(watched, `gitdir:${relative}`, `${read.key} ${outcome.identity ?? ''}`, { path, kind: 'gitdir', why: outcome.why })
      this.#retry(watched, outcome, `gitdir:${relative}`, () => this.#lookGitDir(watched, relative))
    }
  }

  /** Every nested repository's files looked at (a turn ended, a session stopped). */
  #checkRepos(watched: Folder): void {
    for (const relative of watched.repos.keys()) this.#due(watched, `repo:${relative}`, () => this.#checkRepo(watched, relative))
  }

  /** A nested repository's files as they were: each changed or new one moved aside. */
  async #checkRepo(watched: Folder, relative: string): Promise<void> {
    const known = watched.repos.get(relative)
    if (known === undefined) return
    const now = await this.#repoFiles(watched, relative)
    let hooksMoved = false
    /** Those left where they are: what they were stays what is known of them, so that a look again sees the change. */
    const left = new Set<string>()
    const moved = new Set<string>()
    /** What a move found when it looked (kept as it was known, or gone since the reading): known as that. */
    const found = new Map<string, string | undefined>()
    for (const [name, identity] of now) {
      if (known.get(name) === identity || (hooksMoved && name.startsWith('hooks/'))) continue
      const outcome = await moveAside(watched.folder, `${relative}/${name}`, (current) => known.get(name) === current, { method: watched.method })
      if (outcome.outcome === 'kept') found.set(name, outcome.identity)
      else if (outcome.outcome === 'gone') found.set(name, undefined)
      if (outcome.outcome === 'moved') {
        moved.add(name)
        if (name.toLowerCase() === 'hooks') hooksMoved = true
        this.#options.log(`nested-git: ${relative}/${name} in ${watched.folder} changed: moved aside to ${outcome.movedTo}`)
        this.#notice({ folder: watched.folder, path: `${relative}/${name}`, kind: 'repo-file', outcome: 'moved', movedTo: outcome.movedTo })
      } else if (outcome.outcome === 'left') {
        this.#leftNotice(watched, `repo:${relative}/${name}`, outcome.identity, { path: `${relative}/${name}`, kind: 'repo-file', why: outcome.why })
        left.add(name)
        this.#retry(watched, outcome, `repo:${relative}`, () => this.#checkRepo(watched, relative))
      }
    }
    if (!watched.repos.has(relative)) return
    // What is known from now on is what was looked at, never a reading taken after: a file that came meanwhile (a
    // config removed, then one made under another case) must still be new to the next look. Those moved are gone;
    // those left stay as they were known.
    const after = new Map(now)
    for (const name of now.keys()) if (moved.has(name) || (hooksMoved && name.toLowerCase().startsWith('hooks/'))) after.delete(name)
    for (const [name, identity] of found) {
      if (identity === undefined) after.delete(name)
      else after.set(name, identity)
    }
    for (const name of left) {
      const was = known.get(name)
      if (was === undefined) after.delete(name)
      else after.set(name, was)
    }
    watched.repos.set(relative, after)
    if (hooksMoved) {
      // The hooks folder watched was the one moved: the new one, if any, is watched in its place.
      watched.watch.unwatchRepo(relative)
      await this.#watchRepo(watched, relative)
    }
  }

  #unreadable(watched: Folder, relative: string, opened: boolean): void {
    const path = relative === '' ? '.' : relative
    if (opened) {
      this.#options.log(`nested-git: ${path} in ${watched.folder} could not be read or searched: given back u+rx`)
      this.#notice({ folder: watched.folder, path, kind: 'unreadable', outcome: 'opened' })
    } else {
      this.#leftNotice(watched, `unreadable:${relative}`, 'unreadable', { path, kind: 'unreadable', why: 'Fieldbook could not read it, nor give it back the permission to.' })
    }
  }

  /**
   * A move that failed for something that may pass (Windows will not rename a folder while a file in it is open): looked
   * at again in a while, less and less often, until the watch begins to stop. Failures that will not pass (and those
   * left on purpose, or for want of a safe way) are not tried again.
   */
  #retry(watched: Folder, outcome: { readonly transient?: true }, key: string, look: () => Promise<void>): void {
    if (outcome.transient !== true || watched.closed || watched.stopping) return
    // Less and less often: 2 s, 4 s, ... up to a minute.
    const tries = watched.retried.get(key) ?? 0
    watched.retried.set(key, tries + 1)
    const timer = setTimeout(
      () => {
        watched.retries.delete(timer)
        if (!watched.stopping) this.#due(watched, key, look)
      },
      Math.min(MAX_RETRY_MS, (this.#options.retryMs ?? RETRY_MS) * 2 ** Math.min(tries, 5)),
    )
    timer.unref()
    watched.retries.add(timer)
  }

  /** Something left where it is: said once for what it is. */
  #leftNotice(watched: Folder, key: string, identity: string | undefined, fields: { readonly path: string; readonly kind: NestedGitKind; readonly why: string }): void {
    if (watched.left.get(key) === (identity ?? '')) return
    watched.left.set(key, identity ?? '')
    this.#options.log(`nested-git: found ${fields.path} in ${watched.folder}, not moved: ${fields.why}`)
    this.#notice({ folder: watched.folder, ...fields, outcome: 'left' })
  }

  /** The identity of what is at a path in a folder now (links not followed), or `undefined`. */
  async #identityAt(folder: string, relative: string): Promise<string | undefined> {
    const path = join(folder, relative)
    const stats = await lstat(path).catch(() => undefined)
    return stats === undefined ? undefined : identityOf(path, stats)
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

  /** Read the folder through once more, look at its repositories, and stop watching it. */
  async #stop(watched: Folder): Promise<void> {
    if (watched.closed) return
    clearTimeout(watched.idle)
    clearTimeout(watched.sweepTimer)
    watched.idle = undefined
    watched.sweepTimer = undefined
    // Nothing is tried again from now on: the drain below ends.
    watched.stopping = true
    for (const timer of watched.retries) clearTimeout(timer)
    watched.retries.clear()
    if (this.#folders.get(watched.folder) === watched) this.#folders.delete(watched.folder)
    await watched.ready
    this.#checkRepos(watched)
    await this.#sweep(watched)
    // The looks the reading asked for, and any they ask for in turn.
    do await watched.work.catch(() => undefined)
    while (watched.due.size > 0)
    watched.closed = true
    watched.watch.close()
    if (this.#warnings.delete(watched.folder)) this.#options.warnings?.([...this.#warnings.values()])
    this.#options.log(`nested-git: stopped watching ${watched.folder}`)
  }
}

/** Whether repository files' names are taken in any case: the file systems of Windows and macOS fold case by default. */
const FOLDED_NAMES = process.platform === 'win32' || process.platform === 'darwin'

/** Why a `.git` at the top, or the top made to look like a git directory, is only said. */
const TOP_LEFT = "it appeared at the top of the folder after the agent's commands had ended, so it may be your own (a git init); Fieldbook left it"

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
