// The supervisor's checkpoints (PLAN §4.6): every folder's shadow repository, its snapshots one at a time, the record
// of each turn (which snapshots it began and ended with, who else ran meanwhile), and what the control socket asks of
// them: a turn's changes, a file as it was, an undo's plan and the undo itself, forgetting a session's checkpoints,
// and pruning old ones. The tracker (tracker.ts) says when turns begin and end.
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { CheckpointOptions } from '../config.ts'
import type { NoFollowMethod } from '../no-follow.ts'
import { changedFiles, changedGitFiles, isSafeRelative, newRepositories, undoPlan, unavailableTurn } from './changes.ts'
import type { Attribution, RawChange, TreeEntry } from './changes.ts'
import { findGit } from './git.ts'
import type { GitTool } from './git.ts'
import { foldersOf, restoreFiles } from './restore.ts'
import type { RestoreStep } from './restore.ts'
import { MAX_FILES, shadowLayout, ShadowRepo, SnapshotError } from './store.ts'
import type { SnapshotRecord } from './store.ts'
import type { CheckpointAvailability, CheckpointProblem, TurnCheckpoint, UndoOutcome, UndoPlan } from './types.ts'

/** What config.json's `checkpoints` says, with its defaults. */
export interface CheckpointSettings {
  readonly enabled: boolean
  /** Files larger than this are left out of snapshots. */
  readonly maxFileBytes: number
  /** Checkpoints older than this many days are pruned. */
  readonly keepDays: number
}

export const DEFAULT_CHECKPOINT_SETTINGS: CheckpointSettings = { enabled: true, maxFileBytes: 5 * 1024 * 1024, keepDays: 30 }

/** The settings config.json's `checkpoints` makes, its defaults filling in what it leaves out. */
export function checkpointSettingsOf(options: CheckpointOptions | undefined): CheckpointSettings {
  return {
    enabled: options?.enabled ?? DEFAULT_CHECKPOINT_SETTINGS.enabled,
    maxFileBytes: options?.maxFileMB === undefined ? DEFAULT_CHECKPOINT_SETTINGS.maxFileBytes : Math.round(options.maxFileMB * 1024 * 1024),
    keepDays: options?.keepDays ?? DEFAULT_CHECKPOINT_SETTINGS.keepDays,
  }
}

/** The most turns a folder keeps a record of; the oldest go first. */
const MAX_TURNS = 2000

/** A snapshot no turn uses is let go once it is this old (a window's "before" whose turn never came). */
const LOOSE_SNAPSHOT_MS = 60 * 60_000

/** The most a folder's state file may hold, in bytes. */
export const MAX_STATE_BYTES = 8 * 1024 * 1024

/** The most one turn's record may hold, in bytes: its lists are cut to fit (its counts stay whole). */
export const MAX_TURN_BYTES = 256 * 1024

/** Cut a turn's lists, halving the longest first, until its record fits MAX_TURN_BYTES. */
export function capTurn(record: TurnRecord): void {
  const size = (): number => Buffer.byteLength(JSON.stringify(record))
  for (let round = 0; round < 200 && size() > MAX_TURN_BYTES; round += 1) {
    const view = record.view
    const lists: [number, () => void][] = [
      [view?.files.length ?? 0, () => view !== null && (record.view = { ...view, files: view.files.slice(0, Math.floor(view.files.length / 2)) })],
      [record.own.length, () => (record.own = record.own.slice(0, Math.floor(record.own.length / 2)))],
      [record.others.length, () => (record.others = record.others.slice(0, Math.floor(record.others.length / 2)))],
      [view?.skipped.length ?? 0, () => view !== null && (record.view = { ...view, skipped: view.skipped.slice(0, Math.floor(view.skipped.length / 2)) })],
      [view?.protectedFiles?.length ?? 0, () => view !== null && (record.view = { ...view, protectedFiles: (view.protectedFiles ?? []).slice(0, Math.floor((view.protectedFiles ?? []).length / 2)) })],
      [view?.protectedGit.length ?? 0, () => view !== null && (record.view = { ...view, protectedGit: view.protectedGit.slice(0, Math.floor(view.protectedGit.length / 2)) })],
      [view?.newRepos.length ?? 0, () => view !== null && (record.view = { ...view, newRepos: view.newRepos.slice(0, Math.floor(view.newRepos.length / 2)) })],
    ]
    // The file list goes first; the protected files, which the warning names, last.
    const cut = lists.find(([length]) => length > 0)
    if (cut === undefined) break
    cut[1]()
  }
}

/** How long a folder found to have too many files is not looked at again. */
const TOO_MANY_MS = 10 * 60_000

/** A turn's record, as the state file keeps it. */
export interface TurnRecord {
  readonly sessionId: string
  readonly turn: number
  readonly startedAt: number
  endedAt: number | null
  before: string | null
  after: string | null
  problem: CheckpointProblem | null
  message: string | null
  late: boolean
  own: string[]
  others: string[]
  otherSessions: number
  backgroundCommands: boolean
  view: (Pick<TurnCheckpoint, 'files' | 'filesTotal' | 'added' | 'removed' | 'protectedGit' | 'newRepos' | 'skipped'> & { readonly protectedFiles?: readonly string[] }) | null
  undoneAt: number | null
}

interface FolderState {
  readonly version: 1
  readonly folder: string
  snapshots: SnapshotRecord[]
  turns: TurnRecord[]
}

/** What the service needs from its supervisor. */
export interface CheckpointServiceOptions {
  /** `<state folder>/checkpoints`. */
  readonly root: string
  /** config.json's checkpoint settings, read again each time. */
  readonly settings: () => Promise<CheckpointSettings>
  /** Why sessions are not opened in a folder (the session-folder rule), or `undefined` when they may be. */
  readonly refusal: (folder: string) => string | undefined
  /**
   * Why undo must wait in a folder: a session, a subagent or a background command runs in it, in a folder above it or
   * in one inside it. `undefined` when nothing does.
   */
  readonly busyIn?: (folder: string) => Promise<string | undefined>
  readonly log: (line: string) => void
  /** The most a folder's state file holds: MAX_STATE_BYTES, by default (tests make it small). */
  readonly maxStateBytes?: number
  /** The most files a snapshot takes: MAX_FILES, by default (tests make it small). */
  readonly maxFiles?: number
  /** How git is found (findGit, by default). */
  readonly findGit?: () => Promise<GitTool | undefined>
  /**
   * Whether the file system of a device keeps real birth times (birth-times.ts, realBirthTimes, probed in Fieldbook's
   * own folders): what undo trusts before it removes a folder the turn made. None proved when left out.
   */
  readonly realBirthTimes?: (device: number) => Promise<boolean>
  /**
   * How undo reaches a name without a link on the way (no-follow.ts): on macOS and Windows the system's calls through
   * koffi from Fieldbook's copy of dsh (held/load.ts, noFollowMethodFor). This system's without loading anything when
   * left out: Linux's, or none.
   */
  readonly noFollow?: () => Promise<NoFollowMethod>
}

/** A request the service declines, with a code for the control socket. */
export class CheckpointRefusal extends Error {
  override name = 'CheckpointRefusal'
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/** One folder's repository, state and queue. */
class Folder {
  readonly repo: ShadowRepo
  state: FolderState
  /** Every git command on this folder, one after the other. */
  #queue: Promise<unknown> = Promise.resolve()
  /** The first snapshot, while it is being taken: later ones wait for it. */
  firstSnapshot: Promise<unknown> | undefined
  /** Until when the folder is known to have too many files: snapshots are refused at once meanwhile. */
  tooManyUntil = 0

  /** The snapshots the tracker holds now (pinned): their records are never shrunk. */
  readonly #held: () => ReadonlySet<string>

  readonly #maxBytes: number

  constructor(repo: ShadowRepo, state: FolderState, held: () => ReadonlySet<string> = () => new Set(), maxBytes = MAX_STATE_BYTES) {
    this.repo = repo
    this.state = state
    this.#held = held
    this.#maxBytes = maxBytes
  }

  serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task)
    this.#queue = run.catch(() => undefined)
    return run
  }

  async save(): Promise<void> {
    if (this.state.turns.length > MAX_TURNS) this.state.turns = this.state.turns.slice(-MAX_TURNS)
    // At most its cap (MAX_STATE_BYTES). First the names snapshots of ended turns keep (nested repositories, files too large, the
    // fingerprints of .git): an ended turn's record has what it needs of them already; then the largest turns' lists
    // of files (their counts and protected files stay); and only when every list is gone do the oldest turns.
    let size = Buffer.byteLength(JSON.stringify(this.state))
    if (size > this.#maxBytes) {
      const held = this.#held()
      const open = new Set(this.state.turns.filter((record) => record.endedAt === null).flatMap((record) => [record.before, record.after]))
      const recent = new Set(this.state.snapshots.slice(-2).map((snapshot) => snapshot.id))
      this.state.snapshots = this.state.snapshots.map((snapshot) => {
        if (size <= this.#maxBytes || held.has(snapshot.id) || open.has(snapshot.id) || recent.has(snapshot.id)) return snapshot
        const before = Buffer.byteLength(JSON.stringify(snapshot))
        const shrunk: SnapshotRecord = { ...snapshot, nested: [], skipped: [], git: {}, protectedPrefixes: [], shrunk: true }
        size -= before - Buffer.byteLength(JSON.stringify(shrunk))
        return shrunk
      })
      size = Buffer.byteLength(JSON.stringify(this.state))
    }
    while (size > this.#maxBytes) {
      const listed = this.state.turns.filter((record) => (record.view?.files.length ?? 0) > 0)
      const largest = listed.sort((one, other) => Buffer.byteLength(JSON.stringify(other.view?.files)) - Buffer.byteLength(JSON.stringify(one.view?.files)))[0]
      if (largest !== undefined && largest.view !== null) largest.view = { ...largest.view, files: [] }
      else if (this.state.turns.length > 1) this.state.turns = this.state.turns.slice(1)
      else break
      size = Buffer.byteLength(JSON.stringify(this.state))
    }
    await this.repo.writeState(this.state)
  }
}

export class CheckpointService {
  readonly #options: CheckpointServiceOptions
  #git: GitTool | undefined
  readonly #folders = new Map<string, Promise<Folder>>()
  /** Snapshots the tracker still holds (a turn's start not yet recorded, a window's "before"): never let go. */
  readonly #pins = new Map<string, number>()

  constructor(options: CheckpointServiceOptions) {
    this.#options = options
  }

  /** git, found once; looked for again each time it is asked for while it is missing (installed meanwhile). */
  async gitTool(): Promise<GitTool | undefined> {
    if (this.#git === undefined) {
      this.#git = await (this.#options.findGit ?? (() => findGit()))()
      if (this.#git === undefined) this.#options.log('checkpoints are off: git 2.25 or newer was not found in the system\'s folders')
    }
    return this.#git
  }

  /** Keep a snapshot from being let go until it is unpinned. */
  pin(id: string): void {
    this.#pins.set(id, (this.#pins.get(id) ?? 0) + 1)
  }

  unpin(id: string): void {
    const count = (this.#pins.get(id) ?? 0) - 1
    if (count > 0) this.#pins.set(id, count)
    else this.#pins.delete(id)
  }

  /** Whether checkpoints work for a folder (a session's, as dsh names it), and why not. */
  async availability(folder: string): Promise<CheckpointAvailability> {
    const settings = await this.#options.settings()
    if (!settings.enabled) return { available: false, problem: 'off', message: 'Checkpoints are turned off in Fieldbook\'s configuration (config.json, "checkpoints").' }
    const tool = await this.gitTool()
    if (tool === undefined) return { available: false, problem: 'no-git', message: 'Undo is off: it needs git (2.25 or newer).' }
    const real = await realFolder(folder)
    if (real === undefined) return { available: false, problem: 'failed', message: 'The folder cannot be found.' }
    if (CheckpointService.relativePath(real, tool.path) !== undefined) return { available: false, problem: 'no-git', message: 'The git Fieldbook found is inside this folder, so it does not run it here.' }
    const refused = this.#options.refusal(real)
    if (refused !== undefined) return { available: false, problem: 'folder-refused', message: refused }
    return { available: true, problem: null, message: null }
  }

  /** The folder's repository and state, opened once. @throws SnapshotError when checkpoints do not work there. */
  async #folder(folder: string): Promise<Folder> {
    const real = await realFolder(folder)
    if (real === undefined) throw new SnapshotError('failed', 'The folder cannot be found.')
    let opened = this.#folders.get(real)
    if (opened === undefined) {
      opened = (async () => {
        const availability = await this.availability(real)
        const tool = await this.gitTool()
        if (!availability.available || tool === undefined) throw new SnapshotError(availability.problem ?? 'failed', availability.message ?? 'Checkpoints are off.')
        const repo = await ShadowRepo.open(tool, this.#options.root, real)
        const empty: FolderState = { version: 1, folder: real, snapshots: [], turns: [] }
        const state = await repo.readState(empty, (value) => parseFolderState(value, real))
        return new Folder(repo, state, () => new Set(this.#pins.keys()), this.#options.maxStateBytes)
      })()
      this.#folders.set(real, opened)
      // A failure is not kept: git may be installed, the setting turned on.
      opened.catch(() => this.#folders.delete(real))
    }
    return opened
  }

  /**
   * Take a snapshot of a folder, after the snapshots asked for before it. While the first of a folder runs (it reads
   * every file, and may take minutes), later ones wait for it.
   * @throws SnapshotError
   */
  async snapshot(folder: string, { pin = false }: { readonly pin?: boolean } = {}): Promise<SnapshotRecord> {
    return this.#snapshotIn(await this.#folder(folder), pin)
  }

  /** A snapshot of an opened folder, put in its queue now (before this returns to the event loop). */
  #snapshotIn(opened: Folder, pin: boolean): Promise<SnapshotRecord> {
    return opened.serial(async () => {
      // Each time: the setting may have been turned off since the folder was opened.
      const settings = await this.#options.settings()
      if (!settings.enabled) throw new SnapshotError('off', 'Checkpoints are turned off in Fieldbook\'s configuration (config.json, "checkpoints").')
      if (Date.now() < opened.tooManyUntil) throw new SnapshotError('too-many-files', `This folder has more than ${MAX_FILES.toLocaleString('en-US')} files that .gitignore does not leave out, more than checkpoints take.`)
      const first = !(await opened.repo.hasIndex())
      const started = Date.now()
      let record: SnapshotRecord
      try {
        record = await opened.repo.snapshot({ maxFileBytes: settings.maxFileBytes, maxFiles: this.#options.maxFiles })
      } catch (error) {
        if (error instanceof SnapshotError && error.problem === 'too-many-files') opened.tooManyUntil = Date.now() + TOO_MANY_MS
        throw error
      }
      if (first) this.#options.log(`checkpoints: first snapshot of ${opened.state.folder} took ${Math.round((Date.now() - started) / 1000)} s`)
      opened.state.snapshots.push(record)
      // Pinned here, in the folder's queue, before anything queued behind it (a forget, a prune) can look.
      if (pin) this.pin(record.id)
      await opened.save()
      return record
    })
  }

  /**
   * Take a folder's first snapshot now, in the background, when it has none: the panel asks when it opens a folder, so
   * that the first turn does not wait for it.
   * @returns `ready` when it has one already, `preparing`, or why checkpoints do not work there.
   */
  async prepare(folder: string): Promise<{ state: 'ready' | 'preparing' } | CheckpointAvailability> {
    const availability = await this.availability(folder)
    if (!availability.available) return availability
    const opened = await this.#folder(folder)
    // Its index appears while the first snapshot is taken: ready only once that has finished.
    if (opened.firstSnapshot === undefined && opened.state.snapshots.length > 0) return { state: 'ready' }
    if (opened.firstSnapshot === undefined) {
      // Put in the folder's queue before prepare returns, so that a snapshot asked for after it waits for this one. (By
      // snapshot(), it would first wait for the folder's path to be resolved, and one asked for meanwhile could go first.)
      const first = this.#snapshotIn(opened, false)
        .then(() => undefined)
        .catch((error: unknown) => this.#options.log(`checkpoints: the first snapshot of ${opened.state.folder} failed: ${messageOf(error)}`))
        .finally(() => {
          if (opened.firstSnapshot === first) opened.firstSnapshot = undefined
        })
      opened.firstSnapshot = first
    }
    return { state: 'preparing' }
  }

  /**
   * A turn began: its record says so (`running`), until it ends. Its snapshot of the start is recorded with it as soon
   * as it is taken, so that nothing lets it go meanwhile (a forget, a prune).
   */
  async openTurn(folder: string, sessionId: string, turn: number, startedAt: number, before?: Promise<SnapshotRecord | SnapshotError>): Promise<void> {
    const opened = await this.#folder(folder).catch(() => undefined)
    if (opened === undefined) return
    await opened.serial(async () => {
      if (findTurn(opened.state, sessionId, turn) !== undefined) return
      opened.state.turns.push(newRecord(sessionId, turn, startedAt))
      await opened.save()
    })
    const taken = await before
    if (taken === undefined || taken instanceof SnapshotError) return
    await opened.serial(async () => {
      const record = findTurn(opened.state, sessionId, turn)
      if (record === undefined || record.before !== null) return
      record.before = taken.id
      await opened.save()
    })
  }

  /**
   * A turn ended: its record gets both snapshots (or why one is missing) and what changed between them.
   * @param before - the snapshot of its start, or why there is none.
   * @param after - the snapshot of its end, or why there is none.
   */
  async closeTurn(input: {
    readonly folder: string
    readonly sessionId: string
    readonly turn: number
    readonly startedAt: number
    readonly endedAt: number
    readonly before: SnapshotRecord | SnapshotError
    readonly after: SnapshotRecord | SnapshotError
    readonly late: boolean
    readonly attribution: Attribution
  }): Promise<void> {
    let opened: Folder
    try {
      opened = await this.#folder(input.folder)
    } catch {
      return
    }
    await opened.serial(async () => {
      let record = findTurn(opened.state, input.sessionId, input.turn)
      if (record === undefined) {
        record = newRecord(input.sessionId, input.turn, input.startedAt)
        opened.state.turns.push(record)
      }
      record.endedAt = input.endedAt
      record.late = input.late
      record.own = [...input.attribution.own].slice(0, 5000)
      record.others = [...input.attribution.others].slice(0, 5000)
      record.otherSessions = input.attribution.otherSessions
      record.backgroundCommands = input.attribution.backgroundCommands
      const failure = input.before instanceof SnapshotError ? input.before : input.after instanceof SnapshotError ? input.after : undefined
      if (failure !== undefined || input.before instanceof SnapshotError || input.after instanceof SnapshotError) {
        record.problem = failure?.problem ?? 'failed'
        record.message = failure?.message ?? null
      } else {
        record.before = input.before.id
        record.after = input.after.id
        try {
          const { raw, numstat } = await opened.repo.diff(input.before.tree, input.after.tree)
          const skipped = [...new Set([...input.before.skipped, ...input.after.skipped])].sort()
          const protectedPrefixes = [...new Set([...(input.before.protectedPrefixes ?? []), ...(input.after.protectedPrefixes ?? [])])]
          const listed = changedFiles(raw, numstat, { skipped: new Set(skipped), protectedPrefixes })
          record.view = {
            files: listed.files,
            filesTotal: listed.total,
            added: listed.added,
            removed: listed.removed,
            protectedFiles: listed.protected,
            protectedGit: changedGitFiles(input.before.git, input.after.git),
            newRepos: newRepositories(input.before.nested, input.after.nested),
            skipped,
          }
        } catch (error) {
          record.problem = 'failed'
          record.message = `What the turn changed could not be worked out: ${messageOf(error)}`
        }
      }
      // One turn's record, however many and however long the names it changed, is never so large that keeping the
      // state file within its size would push other turns out.
      capTurn(record)
      await opened.save()
    })
  }

  /** The checkpoints of a session's turns in a folder, oldest first; and whether checkpoints work there. */
  async turns(folder: string, sessionId: string): Promise<{ availability: CheckpointAvailability; turns: TurnCheckpoint[] }> {
    const availability = await this.availability(folder)
    if (!availability.available) return { availability, turns: [] }
    const opened = await this.#folder(folder).catch(() => undefined)
    if (opened === undefined) return { availability, turns: [] }
    return { availability, turns: opened.state.turns.filter((record) => record.sessionId === sessionId).map(viewOf) }
  }

  /** A turn's record, with both snapshots. @throws CheckpointRefusal when it has none. */
  #complete(opened: Folder, sessionId: string, turn: number): { record: TurnRecord; before: SnapshotRecord; after: SnapshotRecord } {
    const record = findTurn(opened.state, sessionId, turn)
    if (record === undefined) throw new CheckpointRefusal('no-checkpoint', 'There is no checkpoint of that turn.')
    const before = opened.state.snapshots.find((snapshot) => snapshot.id === record.before)
    const after = opened.state.snapshots.find((snapshot) => snapshot.id === record.after)
    if (before === undefined || after === undefined) throw new CheckpointRefusal('no-checkpoint', record.message ?? (record.endedAt === null ? 'The turn has not ended yet.' : 'That turn has no checkpoint.'))
    return { record, before, after }
  }

  /**
   * A file of the folder as it was when a turn began (`before`) or ended (`after`).
   * @returns its bytes and mode; `undefined` when it did not exist then.
   * @throws CheckpointRefusal `too-large` for a file left out for its size, `bad-path`, `no-checkpoint`.
   */
  async fileAt(folder: string, sessionId: string, turn: number, which: 'before' | 'after', path: string): Promise<{ content: Buffer; mode: string } | undefined> {
    if (!isSafeRelative(path)) throw new CheckpointRefusal('bad-path', 'That is not a path in the folder.')
    const opened = await this.#folder(folder)
    const { before, after } = this.#complete(opened, sessionId, turn)
    const snapshot = which === 'before' ? before : after
    if (snapshot.skipped.includes(path)) throw new CheckpointRefusal('too-large', 'That file is larger than checkpoints keep.')
    const settings = await this.#options.settings()
    return opened.serial(async () => {
      const entry = (await opened.repo.entries(snapshot.tree, [path])).get(path)
      if (entry === undefined || entry.mode === '160000') return undefined
      return { content: await opened.repo.blob(entry.oid, settings.maxFileBytes + 1024), mode: entry.mode }
    })
  }

  /** What undoing a turn would do, against the folder as it is now (a snapshot is taken of it). */
  async undoPlan(folder: string, sessionId: string, turn: number): Promise<UndoPlan> {
    const opened = await this.#folder(folder)
    const { record, before, after } = this.#complete(opened, sessionId, turn)
    const now = await this.snapshot(folder)
    return opened.serial(async () => this.#plan(opened, record, before, after, now))
  }

  async #plan(opened: Folder, record: TurnRecord, before: SnapshotRecord, after: SnapshotRecord, now: SnapshotRecord): Promise<UndoPlan & { readonly changes: readonly RawChange[] }> {
    const { raw } = await opened.repo.diff(before.tree, after.tree)
    const paths = raw.map((change) => change.path)
    const live = await opened.repo.entries(now.tree, paths)
    // Too large to keep: as the snapshots and the turn's record name them, and, whatever their names lists kept, any
    // file of the turn that is too large on disk now (never put back over, never removed).
    const skipped = new Set([...before.skipped, ...after.skipped, ...now.skipped, ...(record.view?.skipped ?? [])])
    const { maxFileBytes } = await this.#options.settings()
    for (const path of paths) {
      if (skipped.has(path) || !isSafeRelative(path)) continue
      const status = await lstat(join(opened.state.folder, ...path.split('/'))).catch(() => undefined)
      if (status?.isFile() === true && status.size > maxFileBytes) skipped.add(path)
    }
    const plan = undoPlan({
      sessionId: record.sessionId,
      turn: record.turn,
      token: tokenOf(after.tree, live, paths),
      changes: raw,
      now: live,
      skipped,
      attribution: { otherSessions: record.otherSessions, backgroundCommands: record.backgroundCommands, own: new Set(record.own), others: new Set(record.others) },
      // As the turn's record has them, taken when it ended: its snapshots' own lists may have been shrunk since.
      protectedGit: record.view?.protectedGit ?? changedGitFiles(before.git, after.git),
      newRepos: record.view?.newRepos ?? newRepositories(before.nested, after.nested),
      late: record.late,
      protectedPrefixes: [...new Set([...(before.protectedPrefixes ?? []), ...(after.protectedPrefixes ?? []), ...(now.protectedPrefixes ?? [])])],
    })
    return { ...plan, changes: raw }
  }

  /**
   * Undo a turn: put back every file of its plan whose owner is the turn, and those of `extra` (files the person
   * ticked, of another owner), as they were when it began. Refused while a session runs in the folder, and when any
   * file it would touch changed since the plan named by `token` was made.
   */
  async undo(folder: string, sessionId: string, turn: number, token: string, extra: readonly string[]): Promise<UndoOutcome> {
    const opened = await this.#folder(folder)
    await this.#refuseWhileBusy(opened)
    const { record, before, after } = this.#complete(opened, sessionId, turn)
    const now = await this.snapshot(folder)
    const settings = await this.#options.settings()
    return opened.serial(async () => {
      const plan = await this.#plan(opened, record, before, after, now)
      if (plan.token !== token) throw new CheckpointRefusal('changed', 'Files of this turn changed since the undo was shown. Look at it again.')
      const wanted = new Set(extra)
      const chosen = plan.entries.filter((entry) => entry.owner === 'turn' || wanted.has(entry.path))
      const beforeEntries = await opened.repo.entries(before.tree, chosen.map((entry) => entry.path))
      const steps: RestoreStep[] = []
      const failed: { path: string; why: string }[] = []
      for (const entry of chosen) {
        if (entry.action === 'delete') {
          steps.push({ path: entry.path, action: 'delete' })
          continue
        }
        const was = beforeEntries.get(entry.path)
        if (was === undefined) {
          failed.push({ path: entry.path, why: 'Its content before the turn could not be found.' })
          continue
        }
        try {
          steps.push({ path: entry.path, action: 'restore', entry: was, content: await opened.repo.blob(was.oid, settings.maxFileBytes + 1024) })
        } catch (error) {
          failed.push({ path: entry.path, why: `Its content before the turn could not be read: ${messageOf(error)}` })
        }
      }
      const foldersBefore = foldersOf(await this.#treePaths(opened, before.tree))
      // Asked again just before the writes: the snapshot and the plan may have taken minutes.
      await this.#refuseWhileBusy(opened)
      const method = await this.#options.noFollow?.()
      const done = await restoreFiles(opened.state.folder, steps, { foldersBefore, turnStartedAt: before.startedAt, realBirthTimes: this.#options.realBirthTimes, ...(method === undefined ? {} : { method }) })
      record.undoneAt = Date.now()
      await opened.save()
      this.#options.log(`checkpoints: undid turn ${record.turn} of ${record.sessionId} in ${opened.state.folder}: ${done.restored.length} restored, ${done.deleted.length} removed, ${done.failed.length + failed.length} failed`)
      return { restored: done.restored, deleted: done.deleted, failed: [...failed, ...done.failed] }
    })
  }

  /** @throws CheckpointRefusal `running` while anything runs in the folder, above it or inside it. */
  async #refuseWhileBusy(opened: Folder): Promise<void> {
    const busy = await this.#options.busyIn?.(opened.state.folder)
    if (busy !== undefined) throw new CheckpointRefusal('running', `${busy} Undo waits until nothing runs there, so that no command changes a file while it is put back.`)
  }

  async #treePaths(opened: Folder, tree: string): Promise<string[]> {
    return opened.repo.paths(tree)
  }

  /** Forget the checkpoints of these sessions (deleted), in every folder. @returns how many turns were forgotten. */
  async forget(sessionIds: readonly string[]): Promise<number> {
    const ids = new Set(sessionIds)
    let forgotten = 0
    for (const opened of await this.#allFolders()) {
      const outcome = await opened.serial(async () => {
        const kept = opened.state.turns.filter((record) => !ids.has(record.sessionId))
        const gone = opened.state.turns.length - kept.length
        if (gone === 0) return { gone, empty: false }
        opened.state.turns = kept
        // No turn left, and nothing held: the whole shadow folder goes, its index (the folder's copies) with it.
        if (kept.length === 0 && !this.#holds(opened)) {
          await opened.repo.remove()
          return { gone, empty: true }
        }
        await this.#letGo(opened, 0)
        return { gone, empty: false }
      })
      if (outcome.empty) this.#folders.delete(opened.state.folder)
      forgotten += outcome.gone
    }
    return forgotten
  }

  /** Prune turns older than the setting's days, and snapshots no turn uses; a folder left with nothing is removed. */
  async prune(): Promise<void> {
    const settings = await this.#options.settings()
    const cutoff = Date.now() - settings.keepDays * 24 * 60 * 60_000
    for (const opened of await this.#allFolders()) {
      const empty = await opened.serial(async () => {
        opened.state.turns = opened.state.turns.filter((record) => (record.endedAt ?? record.startedAt) >= cutoff)
        await this.#letGo(opened, LOOSE_SNAPSHOT_MS)
        return opened.state.turns.length === 0 && !this.#holds(opened) && opened.state.snapshots.every((snapshot) => snapshot.doneAt < cutoff)
      })
      // A folder that is not there now (a disk not mounted) keeps its checkpoints until they are old enough to go anyway.
      const gone = !(await exists(opened.state.folder)) && opened.state.turns.length === 0 && !this.#holds(opened)
      if (empty || gone) {
        await opened.serial(() => opened.repo.remove())
        this.#folders.delete(opened.state.folder)
        this.#options.log(`checkpoints: removed the shadow repository of ${opened.state.folder}${gone ? ', which no longer exists' : ''}`)
      }
    }
  }

  /** Drop the snapshots no turn uses (older than `minAgeMs`), and what only they held. */
  async #letGo(opened: Folder, minAgeMs: number): Promise<void> {
    const used = new Set(opened.state.turns.flatMap((record) => [record.before, record.after]).filter((id): id is string => id !== null))
    const loose = opened.state.snapshots.filter((snapshot) => !used.has(snapshot.id) && !this.#pins.has(snapshot.id) && Date.now() - snapshot.doneAt >= minAgeMs)
    if (loose.length > 0) {
      const ids = new Set(loose.map((snapshot) => snapshot.id))
      opened.state.snapshots = opened.state.snapshots.filter((snapshot) => !ids.has(snapshot.id))
      await opened.repo.drop([...ids])
      await opened.repo.collect()
    }
    await opened.save()
  }

  /** Whether the tracker holds a snapshot of this folder, or a turn of it is still open. */
  #holds(opened: Folder): boolean {
    return opened.state.snapshots.some((snapshot) => this.#pins.has(snapshot.id)) || opened.state.turns.some((record) => record.endedAt === null)
  }

  /** Every folder with a shadow repository under the root, opened. */
  async #allFolders(): Promise<Folder[]> {
    let names: string[]
    try {
      names = await readdir(this.#options.root)
    } catch {
      return []
    }
    const folders: Folder[] = []
    for (const name of names) {
      if (!/^[0-9a-f]{32}$/.test(name)) continue
      let folder: string
      try {
        folder = (await readFile(join(this.#options.root, name, 'folder'), 'utf8')).replace(/\n$/, '')
      } catch {
        continue
      }
      if (!isAbsolute(folder) || shadowLayout(this.#options.root, folder).dir !== join(this.#options.root, name)) continue
      const known = this.#folders.get(folder)
      if (known !== undefined) {
        const opened = await known.catch(() => undefined)
        if (opened !== undefined) folders.push(opened)
        continue
      }
      const tool = await this.gitTool()
      if (tool === undefined) continue
      try {
        const repo = await ShadowRepo.open(tool, this.#options.root, folder)
        const state = await repo.readState<FolderState>({ version: 1, folder, snapshots: [], turns: [] }, (value) => parseFolderState(value, folder))
        const opened = new Folder(repo, state, () => new Set(this.#pins.keys()), this.#options.maxStateBytes)
        this.#folders.set(folder, Promise.resolve(opened))
        folders.push(opened)
      } catch (error) {
        this.#options.log(`checkpoints: could not open the shadow repository of ${folder}: ${messageOf(error)}`)
      }
    }
    return folders
  }

  /** A path of a session's folder, as the snapshots name it: relative, `/` between parts; `undefined` outside it. */
  static relativePath(folder: string, path: string): string | undefined {
    if (!isAbsolute(path)) return undefined
    const inside = relative(folder, path)
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
    return inside.split(sep).join('/')
  }
}

/** The folder's real path, or `undefined` when it cannot be found. */
export async function realFolder(folder: string): Promise<string | undefined> {
  if (!isAbsolute(folder)) return undefined
  try {
    const real = await realpath(folder)
    return (await lstat(real)).isDirectory() ? real : undefined
  } catch {
    return undefined
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

function findTurn(state: FolderState, sessionId: string, turn: number): TurnRecord | undefined {
  return state.turns.findLast((record) => record.sessionId === sessionId && record.turn === turn)
}

function newRecord(sessionId: string, turn: number, startedAt: number): TurnRecord {
  return { sessionId, turn, startedAt, endedAt: null, before: null, after: null, problem: null, message: null, late: false, own: [], others: [], otherSessions: 0, backgroundCommands: false, view: null, undoneAt: null }
}

/** A turn's record as the panel sees it. */
export function viewOf(record: TurnRecord): TurnCheckpoint {
  if (record.problem !== null) return { ...unavailableTurn(record.sessionId, record.turn, record.startedAt, record.problem, record.message), endedAt: record.endedAt }
  const view = record.view
  return {
    sessionId: record.sessionId,
    turn: record.turn,
    state: record.endedAt === null || view === null ? 'running' : 'done',
    problem: null,
    message: null,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    files: view?.files ?? [],
    filesTotal: view?.filesTotal ?? 0,
    added: view?.added ?? 0,
    removed: view?.removed ?? 0,
    protectedFiles: view?.protectedFiles ?? (view?.files ?? []).filter((file) => file.protected).map((file) => file.path),
    protectedGit: view?.protectedGit ?? [],
    newRepos: view?.newRepos ?? [],
    skipped: view?.skipped ?? [],
    late: record.late,
    overlap: record.otherSessions > 0 || record.backgroundCommands ? { sessions: record.otherSessions, backgroundCommands: record.backgroundCommands } : null,
    undoneAt: record.undoneAt,
  }
}

/** Names the state of the files a plan touches now, and the turn's end it undoes. */
function tokenOf(afterTree: string, live: ReadonlyMap<string, TreeEntry>, paths: readonly string[]): string {
  const hash = createHash('sha256').update(afterTree)
  for (const path of paths) hash.update(`\0${path}\0${live.get(path)?.mode ?? '-'}:${live.get(path)?.oid ?? '-'}`)
  return hash.digest('hex').slice(0, 32)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read a folder's state file; `undefined` when it is not one (it is then started again empty). */
function parseFolderState(value: unknown, folder: string): FolderState | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const fields = value as Record<string, unknown>
  if (fields['version'] !== 1 || fields['folder'] !== folder || !Array.isArray(fields['snapshots']) || !Array.isArray(fields['turns'])) return undefined
  const snapshots = (fields['snapshots'] as unknown[]).filter(isSnapshotRecord)
  const turns = (fields['turns'] as unknown[]).filter(isTurnRecord)
  return { version: 1, folder, snapshots, turns }
}

function isSnapshotRecord(value: unknown): value is SnapshotRecord {
  if (typeof value !== 'object' || value === null) return false
  const fields = value as Record<string, unknown>
  return (
    typeof fields['id'] === 'string' &&
    typeof fields['tree'] === 'string' &&
    /^[0-9a-f]{40,64}$/.test(fields['tree']) &&
    typeof fields['doneAt'] === 'number' &&
    Array.isArray(fields['skipped']) &&
    Array.isArray(fields['nested']) &&
    typeof fields['git'] === 'object' &&
    fields['git'] !== null
  )
}

function isTurnRecord(value: unknown): value is TurnRecord {
  if (typeof value !== 'object' || value === null) return false
  const fields = value as Record<string, unknown>
  return typeof fields['sessionId'] === 'string' && Number.isSafeInteger(fields['turn']) && typeof fields['startedAt'] === 'number' && Array.isArray(fields['own']) && Array.isArray(fields['others'])
}
