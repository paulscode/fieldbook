// The supervisor's side of the Windows sandbox's project permissions (acl.ts says what they are): granted the first time
// a session runs in a folder, kept between sessions (D3: a standing grant, so that a big folder is not gone through
// again each time), looked through again before each turn for a `.git` or a protected name made since, and recorded
// so that they can be taken back.
//
// The runner waits for it. For each folder a command may write in, the supervisor keeps a marker in its state folder,
// named by the folder's own SID (projectMarkerName: projectWriteSid of the folder alone, which the runner works out the
// same way), saying:
//   ready <generation>  the permissions are as they should be, as of the last time a session began to run there, and
//                       granted to the SID of this generation (projectWriteSid of the folder and it), which the runner
//                       gives the command's token;
//   pending   they are being set (the first grant of a big folder takes seconds: 2.7 s for 25,000 files, measured);
//   stale     no session runs there now: the person may have made a `.git` since, which has no deny entry yet;
//   failed …  they could not be set, and why.
// A command runs only on `ready` with a generation; on pending or stale (or no marker) it waits, and on failed (or a
// `ready` naming no generation, an earlier Fieldbook's) it does not run (fieldbook-sandbox.mjs). So a command never runs
// in a folder whose new `.git` has not been looked for: the folder goes stale when its last session stops, and ready
// again only once looked through when one begins.
//
// Each time a session begins in a folder that is not ready (none runs there, so no command of the folder's does), the
// folder gets a new generation (F-R3-SEC3-1): a new SID is granted on it and the old one's entries taken off, in one
// write that Windows carries to everything in it. A file or folder the person moved out of the project since the last
// session keeps the entries it had, which name only the old SID: no command carries it any more, so none can write it
// there, by its path or through a link back into the project. The new SID is recorded (pendingProjectSid, its entries
// in the record's root) before it is written, so that Forget and uninstall take it back even when the write is cut
// short. A record from before generations has none: its folder gets one at the next session's start.
//
// A session's start goes through the folder once for its hard-linked files and its protected paths both (oneLook), and
// Windows goes through it once more when a new generation's entries are carried down; the log says how long it took.
// Nothing walks the folder at each turn.
//
// What is taken back, and when (DECISIONS-AUTONOMOUS, W3): nothing when a session ends (the grant stands); a folder's
// all when the person forgets it (forget), and every folder's at uninstall (removeAllAccess, which `fieldbook
// uninstall` runs before setup's elevated step removes the group). After setup made the group anew (its SID changes
// with a new install), every recorded folder is granted again under the new SID and the old entries taken off
// (reapplyAccess), at setup and when the supervisor finds the SID changed.
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { dirname, join, win32 } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import type { CheckFinding } from '../agent/files.ts'
import { LockTimeoutError, withLock } from '../agent/lock.ts'
import { EMPTY_RECORD, grantProject, grantReads, oneLook, parseAce, plannedGrant, projectWayPlan, readPlan, refreshProject, removeProjectAccess, removeReads, sameAce, withPlannedReads } from './acl.ts'
import type { AccessIds, AccessRecord, AclBackend, LinkedRecord, PathRecord, ProjectRecord, ProjectScan } from './acl.ts'
import type { LinkedFiles } from '../linked-files.ts'
import { isGeneration, newGeneration, projectMarkerName, projectWriteSid, WINDOWS_RUNNER_NOTES_NAME } from './runner.ts'
import { WINDOWS_ACCESS_CODES, windowsAccessMessage } from './wording.ts'

/** The control request a window sends for "Forget this folder" (the supervisor answers it; forgetWindowsFolder asks). */
export const WINDOWS_FORGET_REQUEST = 'windows-forget'

/** The most of the runner's notes said in the log at each look (the rest are counted). */
export const RUNNER_NOTES_PER_CHECK = 20

/** The record's file name in the state folder. */
export const ACCESS_RECORD_NAME = 'windows-access.json'

/** The markers' folder's name in the state folder. */
export const ACCESS_MARKERS_NAME = 'windows-access'

/** Where the record is kept. */
export function accessRecordFile(stateDir: string): string {
  return join(stateDir, ACCESS_RECORD_NAME)
}

/** The lock file's name in the state folder (SEC4). */
export const ACCESS_LOCK_FILE_NAME = 'windows-access.lock'

/**
 * The lock that one process at a time holds to read the record and change what it records, across processes (SEC4):
 * setup and update around their stop of the agent, reapplyAccess and the record's write; uninstall around
 * removeAllAccess; the supervisor around its first read of the record (open), and around each of its saves, which
 * read the record again and change in it only what the supervisor's work changed (WindowsProjectAccess's #commit).
 * So a supervisor that starts while setup gives the permissions again either is seen alive by setup (which then gives
 * none), or waits and reads the record setup wrote; and one that read the record without the lock (after a long wait,
 * openUnderAccessLock) never writes back what another writer took out since. Not setup.lock: setup holds that in step
 * 6 while it waits for the agent it starts.
 */
export function accessLockFile(stateDir: string): string {
  return join(stateDir, ACCESS_LOCK_FILE_NAME)
}

/**
 * Run `operation` holding the access lock (the state folder made first, as the record's write would).
 * @throws LockTimeoutError when another live process holds it for longer than `waitMs`.
 */
export async function withAccessLock<T>(stateDir: string, operation: () => Promise<T>, { waitMs = 30_000 }: { waitMs?: number } = {}): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  return withLock(accessLockFile(stateDir), operation, { waitMs })
}

/**
 * The supervisor's first read of the record (WindowsProjectAccess.open) under the access lock, waited for in steps of
 * `stepMs` up to `waitMs` (minutes: setup may be giving many folders their permissions again), and given up early
 * when `stopped` says the supervisor is stopping. After the whole wait it reads the record without the lock, and says
 * so: a holder that cannot be told dead (its process ID given to another process, where the start time cannot be
 * read) must not leave the supervisor without its record for good. What it read then is only where it starts from:
 * each save takes the lock, as long as that takes (the folder's commands wait meanwhile), and reads the record again.
 * @throws LockTimeoutError when stopped while waiting; what open throws.
 */
export async function openUnderAccessLock(access: Pick<WindowsProjectAccess, 'open'>, stateDir: string, { waitMs = 10 * 60_000, stepMs = 10_000, stopped = () => false, log = () => undefined }: { waitMs?: number; stepMs?: number; stopped?: () => boolean; log?: (line: string) => void } = {}): Promise<void> {
  const deadline = Date.now() + waitMs
  let said = false
  for (;;) {
    try {
      await withAccessLock(stateDir, () => access.open(), { waitMs: Math.max(0, Math.min(stepMs, deadline - Date.now())) })
      return
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error
      if (stopped()) throw error
      if (Date.now() >= deadline) {
        log(`windows access: ${accessLockFile(stateDir)} was held for ${String(Math.round(waitMs / 1000))} s; the record is read without it`)
        await access.open()
        return
      }
      if (!said) log(`windows access: waiting for ${accessLockFile(stateDir)} (fieldbook setup, update or uninstall is changing the sandbox's permissions)`)
      said = true
      await sleep(10)
    }
  }
}

/** Where the markers are, which the runner reads (its `access.dir`). */
export function accessMarkersDir(stateDir: string): string {
  return join(stateDir, ACCESS_MARKERS_NAME)
}

/** A folder's marker: what the runner reads. `ready` names the generation the folder is granted under. */
export type MarkerState = { readonly ready: string } | 'pending' | 'stale' | { readonly failed: string }

/** A marker's text. */
export function markerText(state: MarkerState): string {
  if (typeof state === 'string') return `${state}\n`
  if ('ready' in state) return `ready ${state.ready}\n`
  return `failed ${state.failed.replace(/[\r\n]+/g, ' ').slice(0, 1000)}\n`
}

/** The folder, next to the record, of each project's hard-linked files' records (a pnpm project has 100,000). */
export const LINKED_RECORDS_NAME = 'windows-linked'

/** A project's hard-linked files as kept in their own file: what each was, once for all that were the same. */
interface LinkedFileRecord {
  readonly v: 1
  readonly originals: readonly string[]
  /** Each file: its path, its original's index, its identity, its other names. */
  readonly files: readonly (readonly [string, number, string | null, readonly string[], (1 | undefined)?])[]
}

/** The file a project's hard-linked files are kept in, by its folder's own SID (one per folder, whatever its generation). */
function linkedRecordFile(recordFile: string, project: ProjectRecord): string {
  return join(dirname(recordFile), LINKED_RECORDS_NAME, `${projectMarkerName(project.real)}.json`)
}

/** What was last written to each such file, so that one not changed is not written again. */
const linkedWritten = new Map<string, string>()

/** The record, as kept; an empty one when there is none or it cannot be read. */
export async function readAccessRecord(file: string): Promise<AccessRecord> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<AccessRecord>
    if (value.v !== 1 || !Array.isArray(value.projects) || !Array.isArray(value.reads)) return EMPTY_RECORD
    const projects: ProjectRecord[] = []
    for (const project of value.projects as (ProjectRecord & { readonly linkedIn?: true })[]) {
      const { linkedIn, ...rest } = project
      if (linkedIn !== true) {
        projects.push(rest)
        continue
      }
      try {
        const kept = JSON.parse(await readFile(linkedRecordFile(file, rest), 'utf8')) as LinkedFileRecord
        const linked: LinkedRecord[] = kept.files.map(([path, original, identity, names, stale]) => ({ path, original: kept.originals[original] ?? '', ...(identity === null ? {} : { identity }), ...(names.length === 0 ? {} : { names }), ...(stale === 1 ? { stale: true as const } : {}) }))
        projects.push({ ...rest, linked })
      } catch {
        // Its hard-linked files' record is gone: looked for again at the next refresh (what each was is then guessed).
        projects.push({ ...rest, linked: undefined, linkedAgain: true })
      }
    }
    return { ...(value as AccessRecord), projects }
  } catch {
    return EMPTY_RECORD
  }
}

/** The revision of the record as kept now (0 where there is none or it cannot be read): its main file alone is read. */
export async function readAccessRevision(file: string): Promise<number> {
  try {
    const revision = (JSON.parse(await readFile(file, 'utf8')) as { readonly revision?: unknown }).revision
    return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : 0
  } catch {
    return 0
  }
}

/** The revision this process last wrote to each record file. */
const revisionWritten = new Map<string, number>()

/**
 * Keep the record: each project's hard-linked files in a file of their own (written first), the rest in one. Written
 * by one process at a time, under the access lock (withAccessLock: setup, update, uninstall, and each of the
 * supervisor's saves), each write one revision past the one kept (whatever the record given says: setup builds new
 * records), so that a writer can tell whether another wrote since it read.
 * @returns the revision written.
 */
export async function writeAccessRecord(file: string, record: AccessRecord): Promise<number> {
  const kept = await readAccessRevision(file)
  // Another process wrote since this one did: the linked files' contents this one remembers writing may not be theirs.
  if (revisionWritten.get(file) !== kept) linkedWritten.clear()
  const revision = Math.max(kept, record.revision ?? 0) + 1
  const projects: (ProjectRecord & { readonly linkedIn?: true })[] = []
  const sides = new Set<string>()
  for (const project of record.projects) {
    if (project.linked === undefined || project.linked.length === 0) {
      projects.push(project)
      continue
    }
    const originals = [...new Set(project.linked.map((entry) => entry.original))]
    const index = new Map(originals.map((original, at) => [original, at]))
    const content = JSON.stringify({ v: 1, originals, files: project.linked.map((entry) => (entry.stale === true ? [entry.path, index.get(entry.original) ?? 0, entry.identity ?? null, entry.names ?? [], 1] : [entry.path, index.get(entry.original) ?? 0, entry.identity ?? null, entry.names ?? []])) } satisfies LinkedFileRecord)
    const target = linkedRecordFile(file, project)
    sides.add(target)
    if (linkedWritten.get(target) !== content) {
      await writeFileAtomic(target, `${content}\n`, { mode: 0o600, dirMode: 0o700 })
      linkedWritten.set(target, content)
    }
    const { linked: _linked, ...rest } = project
    projects.push({ ...rest, linkedIn: true })
  }
  await writeFileAtomic(file, `${JSON.stringify({ ...record, revision, projects }, null, 1)}\n`, { mode: 0o600, dirMode: 0o700 })
  revisionWritten.set(file, revision)
  // Those of projects no longer recorded go.
  const folder = join(dirname(file), LINKED_RECORDS_NAME)
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const path = join(folder, name)
    if (sides.has(path)) continue
    await rm(path, { force: true })
    linkedWritten.delete(path)
  }
  // With none left, the folder goes too (uninstall leaves no state folder behind).
  if (sides.size === 0) await rm(folder, { recursive: true, force: true })
  return revision
}

/**
 * What the other projects of a record say of a hard-linked file, by its identity: what it was before (the first
 * project to protect it recorded it), and whether one still links it (so that it stays protected when one is forgotten).
 */
export function linkedLookups(projects: readonly ProjectRecord[]): { readonly knownOriginal: (identity: string) => string | undefined; readonly keep: (identity: string) => boolean } {
  const byIdentity = new Map<string, string>()
  // Held: a record of a file the project still names (not one kept only for another's sake: SEC3's last to lose it).
  const held = new Set<string>()
  for (const project of projects) {
    for (const entry of project.linked ?? []) {
      if (entry.identity === undefined) continue
      if (!byIdentity.has(entry.identity)) byIdentity.set(entry.identity, entry.original)
      if (entry.stale !== true) held.add(entry.identity)
    }
  }
  return { knownOriginal: (identity) => byIdentity.get(identity), keep: (identity) => held.has(identity) }
}

/** Every group SID the record names: an earlier setup's too. */
export function recordedGroupSids(record: AccessRecord, current?: string): string[] {
  return [...new Set([...record.projects.flatMap((project) => [project.ids.groupSid, ...(project.pendingGroupSid === undefined ? [] : [project.pendingGroupSid])]), ...(current === undefined ? [] : [current])])]
}

/**
 * Whether a record's reads hold every entry reapplyAccess would give for these folders under this group (readPlan: the
 * folders, and those on the way to them in the profile, each with its own rights). An entry recorded with other
 * rights does not count: one from before RIGHTS.folderOnTheWay, the attributes alone, does not let Node start on
 * Windows before 11 24H2.
 */
export function readsCovered(record: AccessRecord, { groupSid, home, readFolders }: { groupSid: string; home: string; readFolders: readonly string[] }): boolean {
  const key = (path: string): string => path.replace(/\\+$/, '').toLowerCase()
  return readPlan(home, readFolders, groupSid).every((step) => {
    const added = record.reads.filter((entry) => key(entry.path) === key(step.path)).flatMap((entry) => entry.added.map(parseAce))
    return step.aces.every((wanted) => added.some((there) => sameAce(there, wanted)))
  })
}

/**
 * Setup, each run (W5): the read grants (Fieldbook's Node, dsh and runner, and the tool folders the person chose) and
 * every recorded project granted again under the group's SID now, the entries of an earlier group taken off.
 * @returns the new record, and what failed.
 */
export async function reapplyAccess(backend: AclBackend, record: AccessRecord, { groupSid, personSid, home, readFolders, now = Date.now(), scan, save, accountSids = [] }: { groupSid: string; personSid: string; home: string; readFolders: readonly string[]; now?: number; scan?: (folder: string) => Promise<ProjectScan>; save?: (record: AccessRecord) => Promise<unknown>; accountSids?: readonly string[] }): Promise<{ readonly record: AccessRecord; readonly failed: readonly string[] }> {
  const failed: string[] = []
  const old = recordedGroupSids(record).filter((sid) => sid !== groupSid)
  let reads: readonly PathRecord[] = record.reads
  if (old.length > 0) {
    failed.push(...(await removeReads(backend, reads, old)))
    reads = reads.map((entry) => ({ ...entry, added: entry.added.filter((text) => !old.some((sid) => text.endsWith(`;${sid})`))) }))
  }
  // The reads, and the folders on the way to each recorded project (as the supervisor gives them: projectWayPlan).
  const roots = record.projects.map((project) => project.real)
  const ways = []
  for (const project of record.projects) {
    const way = await projectWayPlan(backend, project.real, groupSid, roots)
    ways.push(...way.steps)
    failed.push(...way.failed)
  }
  const plan = [...readPlan(home, readFolders, groupSid), ...ways]
  // What each project's folder was, where its grant will rewrite it (something from above passes in now), and the
  // reads: recorded before they are written (`save`: setup's record), so that a setup cut short leaves none unrecorded.
  const before = new Map<ProjectRecord, string>()
  for (const project of record.projects) {
    if (project.rootBefore !== undefined) continue
    try {
      const planned = await plannedGrant(backend, project.real, { groupSid, personSid, projectSid: project.ids.projectSid }, { earlier: project, accountSids })
      if (planned.rootBefore !== undefined) before.set(project, planned.rootBefore)
    } catch {
      // Not to be read (gone, a drive unplugged): its grant says why, below.
    }
  }
  const withBefore = (project: ProjectRecord): ProjectRecord => (before.has(project) ? { ...project, rootBefore: before.get(project) } : project)
  await save?.({ ...record, projects: record.projects.map(withBefore), reads: withPlannedReads(reads, plan) })
  const granted = await grantReads(backend, reads, plan)
  failed.push(...granted.failed)
  const projects: ProjectRecord[] = []
  for (const [at, recorded] of record.projects.entries()) {
    const project = withBefore(recorded)
    const ids: AccessIds = { groupSid, personSid, projectSid: project.ids.projectSid }
    try {
      // What the others say now: those granted again already (as they came out), and those still to come.
      const others = linkedLookups([...projects, ...record.projects.slice(at + 1)])
      const look = scan === undefined ? oneLook(project.real) : { scan, linked: undefined }
      const outcome = await grantProject(backend, { folder: project.folder, real: project.real, ids, earlier: project, now, scan: look.scan, linked: look.linked, knownOriginal: others.knownOriginal, keep: others.keep, projectRoots: record.projects.map((each) => each.real), accountSids })
      projects.push(outcome.record)
      failed.push(...outcome.failed)
    } catch (error) {
      projects.push(project)
      failed.push(`${project.real}: ${messageOf(error)}`)
    }
  }
  return { record: { v: 1, projects, reads: granted.reads }, failed }
}

/**
 * Uninstall (before setup's elevated step removes the accounts and the group): everything Fieldbook added, taken back;
 * with `owners` (the sandbox accounts' SIDs), what they made in each project is the person's first.
 * @returns what could not be (the record keeps it).
 */
export async function removeAllAccess(backend: AclBackend, record: AccessRecord, { owners = [], linked }: { owners?: readonly string[]; linked?: ((path: string) => Promise<LinkedFiles>) | undefined } = {}): Promise<{ readonly record: AccessRecord; readonly failed: readonly string[] }> {
  const groups = recordedGroupSids(record)
  const failed: string[] = []
  const left: ProjectRecord[] = []
  for (const [at, project] of record.projects.entries()) {
    // A file another project links stays protected until that one's turn (or for good, where it is left).
    const { keep } = linkedLookups([...record.projects.slice(at + 1), ...left])
    const { knownOriginal } = linkedLookups(record.projects.filter((other) => other !== project))
    const removal = await removeProjectAccess(backend, project, groups, owners, { keep, knownOriginal, projectRoots: record.projects.map((each) => each.real), linked })
    // Kept with what is still protected of it, as it now is (links found since recorded too).
    if (removal.failed.length > 0) left.push({ ...project, linked: removal.linked })
    failed.push(...removal.failed)
  }
  const readProblems = await removeReads(backend, record.reads, groups)
  failed.push(...readProblems)
  return { record: { v: 1, projects: left, reads: readProblems.length > 0 ? record.reads : [] }, failed }
}

export interface WindowsProjectAccessOptions {
  readonly backend: AclBackend
  /**
   * The group's SID as setup made it last, and the person's; and the sandbox accounts' (what they own in a forgotten
   * folder becomes the person's). Asked when first needed.
   */
  readonly ids: () => Promise<{ readonly groupSid: string; readonly personSid: string; readonly accountSids?: readonly string[] }>
  readonly stateDir: string
  readonly log: (line: string) => void
  /** A folder's real path (links followed): node:fs's realpath by default. */
  readonly realFolder?: (folder: string) => Promise<string>
  readonly scan?: (folder: string) => Promise<ProjectScan>
  /** How a folder's hard-linked files are found (tests give their own). */
  readonly linked?: ((folder: string) => Promise<LinkedFiles>) | undefined
  readonly now?: () => number
  /** Told doctor's findings (findings()) each time they change. */
  readonly onFindings?: (findings: readonly CheckFinding[]) => void
  /** Whether the supervisor is stopping: a save waiting for the access lock then gives up. */
  readonly stopped?: () => boolean
  /** How long each wait for the access lock is before `stopped` is asked again (ms). */
  readonly lockStepMs?: number
}

interface FolderState {
  /** The folder as Windows names it, links followed: what dsh lets commands write in, and what is granted. */
  readonly real: string
  /** Sessions running there now. */
  readonly running: Set<string>
  /** Its marker says ready (as this supervisor last wrote it). */
  ready: boolean
  /** The work under way for it, one after another. */
  work: Promise<void>
}

/** What a window's forget came to: the recorded folders it was about, and what could not be taken back. */
export interface ForgetResult {
  readonly folders: readonly string[]
  readonly failed: readonly string[]
}

/** Whether one folder holds the other, or is it: by their names, as Windows compares them (no case, either slash). */
function related(one: string, other: string): boolean {
  const normal = (path: string): string => win32.normalize(path).replace(/\\+$/, '').toLowerCase()
  const [a, b] = [normal(one), normal(other)]
  return a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`)
}

/** A folder's key: the same normal form as its SID's (case, a final backslash), so that one folder is one key. */
function keyOf(folder: string): string {
  return projectWriteSid(folder)
}

export class WindowsProjectAccess {
  readonly #options: WindowsProjectAccessOptions
  readonly #folders = new Map<string, FolderState>()
  /** The work on every folder's permissions, one after another (#locked). */
  #everything: Promise<void> = Promise.resolve()
  /** Each folder dsh named, as Windows names it: one lookup, shared by a session's start and stop, in their order. */
  readonly #reals = new Map<string, Promise<string>>()
  #record: AccessRecord = EMPTY_RECORD
  #ids: Promise<{ readonly groupSid: string; readonly personSid: string; readonly accountSids?: readonly string[] }> | undefined
  #saving: Promise<void> = Promise.resolve()
  /** Problems of the last grant or refresh, by folder: doctor's "worth a look". */
  readonly #problems = new Map<string, CheckFinding>()

  constructor(options: WindowsProjectAccessOptions) {
    this.#options = options
  }

  /** Read the record, and mark every folder stale: while the supervisor was not running, anything may have changed. */
  async open(): Promise<void> {
    this.#record = await readAccessRecord(accessRecordFile(this.#options.stateDir))
    for (const project of this.#record.projects) await this.#mark(project.real, 'stale').catch(() => undefined)
  }

  /**
   * A session (or subagent) began to run in a folder, as dsh gives it: look it through before its commands run. The
   * folder is taken as Windows names it (links followed), as dsh hands it to the runner, whose marker it reads.
   */
  started(folder: string, sessionId: string): Promise<void> {
    return this.#real(folder).then(async (real) => {
      const state = this.#state(real)
      state.running.add(sessionId)
      await this.#queue(state, async () => {
        // Not ready (stale, failed, or never marked by this supervisor): no command of the folder's runs now, so the
        // folder may get a new generation.
        const fresh = !state.ready
        await this.#mark(real, 'pending')
        await this.#prepare(folder, real, fresh)
      })
    })
  }

  /** A session stopped there. The last one gone, the folder goes stale. */
  stopped(folder: string, sessionId: string): Promise<void> {
    return this.#real(folder).then(async (real) => {
      const state = this.#state(real)
      if (!state.running.delete(sessionId)) return state.work
      await this.#queue(state, async () => {
        if (state.running.size === 0) await this.#mark(real, 'stale')
      })
    })
  }

  /**
   * The person forgets a folder: what Fieldbook added there is taken back, under whatever folder it was granted (one
   * the folder named before, through another link, too). A folder that is gone has nothing left to take back.
   * @returns what could not be.
   */
  async forget(folder: string): Promise<readonly string[]> {
    const outcome = await this.#forget(folder, false)
    return outcome === 'busy' ? [] : outcome.failed
  }

  /**
   * A window's "Forget this folder": what was given in every recorded folder that holds this one or is inside it (a
   * grant to a folder above covers this one too), each in its own queue, after whatever was under way for it. Not while
   * a session runs in any of them (its commands would find the folder closed to them): `busy`, and nothing is taken
   * back. A session that starts in one meanwhile keeps it: it is named in `failed`.
   * @returns the recorded folders it was about, and what could not be taken back; or `busy`.
   */
  forgetUnlessRunning(folder: string): Promise<ForgetResult | 'busy'> {
    return this.#forget(folder, true)
  }

  async #forget(folder: string, unlessRunning: boolean): Promise<ForgetResult | 'busy'> {
    const real = await this.#real(folder)
    // The window's: every recorded folder that holds this one or is inside it. Otherwise this folder alone.
    const keys = new Set([keyOf(folder), keyOf(real)])
    const matches = (project: ProjectRecord): boolean =>
      unlessRunning ? [project.folder, project.real].some((each) => related(each, folder) || related(each, real)) : keys.has(keyOf(project.folder)) || keys.has(keyOf(project.real))
    const projects = this.#record.projects.filter(matches)
    if (unlessRunning && [...this.#folders.values()].some((state) => state.running.size > 0 && (related(state.real, real) || projects.some((project) => related(state.real, project.real))))) return 'busy'
    // The folder's own queue too, where it has no record of its own: what was under way for it is done first.
    const queues = projects.length === 0 ? [this.#state(real)] : [...new Map(projects.map((project) => [keyOf(project.real), this.#state(project.real)])).values()]
    const failed: string[] = []
    const folders: string[] = []
    await Promise.all(
      queues.map((state) =>
        this.#queue(state, async () => {
          try {
            await this.#catchUp()
          } catch (error) {
            failed.push(`${state.real}: ${messageOf(error)}`)
            return
          }
          const here = this.#record.projects.filter((project) => matches(project) && keyOf(project.real) === keyOf(state.real))
          if (here.length === 0) return
          if (unlessRunning && state.running.size > 0) {
            failed.push(`a session began in ${state.real} meanwhile, so its permissions stay`)
            return
          }
          try {
            this.#ids ??= this.#options.ids()
            const owners = await this.#ids.then((ids) => ids.accountSids ?? [], () => [])
            const left: ProjectRecord[] = []
            for (const [at, project] of here.entries()) {
              folders.push(project.real)
              // Others' records, those of this folder still to come, and those of it kept (not finished): a file any of
              // them links stays protected.
              const { keep } = linkedLookups([...this.#record.projects.filter((each) => !here.includes(each)), ...here.slice(at + 1), ...left])
              const removal = await removeProjectAccess(this.#options.backend, project, recordedGroupSids(this.#record), owners, { keep, knownOriginal: this.#knownOriginal(project.real), projectRoots: this.#projectRoots(project.real), linked: this.#options.linked })
              // Kept with what is still protected of it, as it now is (links found since recorded too).
              if (removal.failed.length > 0) left.push({ ...project, linked: removal.linked })
              failed.push(...removal.failed)
              await rm(this.#markerFile(project.real), { force: true })
            }
            // Those taken back go from the record as kept then (another writer's changes since kept), those not finished stay.
            const gone = (each: ProjectRecord): boolean => matches(each) && keyOf(each.real) === keyOf(state.real)
            await this.#commit((latest) => ({ ...latest, projects: [...latest.projects.filter((each) => !gone(each)), ...left] }))
          } catch (error) {
            // Said, never taken for done: the request answers with it.
            failed.push(`${state.real}: ${messageOf(error)}`)
          }
        }),
      ),
    )
    return { folders, failed }
  }

  /**
   * The runner's notes of its failures (fieldbook-sandbox.mjs noteFailure: a command that did not run, and why), moved
   * to the log, oldest first: at most RUNNER_NOTES_PER_CHECK said each time, with how many more there were; every one
   * removed once looked at. A note that cannot be read is left for the next time.
   * @returns how many were said.
   */
  async collectRunnerNotes(): Promise<number> {
    const folder = join(accessMarkersDir(this.#options.stateDir), WINDOWS_RUNNER_NOTES_NAME)
    const names = (await readdir(folder).catch(() => [] as string[]))
      .filter((each) => /^\d+-[0-9a-f]+\.txt$/.test(each))
      .sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]) || a.localeCompare(b))
    let said = 0
    let more = 0
    for (const name of names) {
      const file = join(folder, name)
      const text = await readFile(file, 'utf8').catch(() => undefined)
      if (text === undefined) continue
      if (said < RUNNER_NOTES_PER_CHECK) {
        const when = new Date(Number(name.split('-')[0]))
        this.#options.log(`windows runner: a command did not run (${Number.isNaN(when.getTime()) ? 'at an unknown time' : when.toISOString()}): ${text.replace(/[\r\n]+/g, ' ').trim().slice(0, 2000)}`)
        said += 1
      } else more += 1
      await rm(file, { force: true }).catch(() => undefined)
    }
    if (more > 0) this.#options.log(`windows runner: and ${String(more)} more commands did not run, not said one by one`)
    return said
  }

  /** What another recorded project says a hard-linked file was before it was protected. */
  #knownOriginal(real: string): (identity: string) => string | undefined {
    return linkedLookups(this.#record.projects.filter((project) => keyOf(project.real) !== keyOf(real))).knownOriginal
  }

  /** Whether another recorded project's record has a hard-linked file (by identity). */
  #keep(real: string): (identity: string) => boolean {
    return linkedLookups(this.#record.projects.filter((project) => keyOf(project.real) !== keyOf(real))).keep
  }

  /** Every recorded project's folder, and this one: a linked file is put back only through a name in none of them. */
  #projectRoots(real: string): string[] {
    return [...new Set([real, ...this.#record.projects.map((project) => project.real)])]
  }

  /** What doctor should say: folders whose permissions could not all be set, or not all looked through. */
  findings(): CheckFinding[] {
    return [...this.#problems.values()]
  }

  /** The record, as kept now: for tests and doctor. */
  get record(): AccessRecord {
    return this.#record
  }

  /** Every queued piece of work done. */
  async settled(): Promise<void> {
    await Promise.all([...this.#reals.values()].map((real) => real.catch(() => undefined)))
    await Promise.all([...this.#folders.values()].map((state) => state.work))
    await this.#saving
  }

  #real(folder: string): Promise<string> {
    const key = keyOf(folder)
    let real = this.#reals.get(key)
    if (real === undefined) {
      // A folder Windows cannot name is kept as dsh gave it: its grant then fails, and says why.
      real = (this.#options.realFolder ?? defaultRealFolder)(folder).catch(() => folder)
      this.#reals.set(key, real)
      // Looked up again next time: a link may lead elsewhere by then.
      void real.then(() => setTimeout(() => this.#reals.get(key) === real && this.#reals.delete(key), 1000).unref?.())
    }
    return real
  }

  #state(real: string): FolderState {
    const key = keyOf(real)
    let state = this.#folders.get(key)
    if (state === undefined) {
      state = { real, running: new Set(), ready: false, work: Promise.resolve() }
      this.#folders.set(key, state)
    }
    return state
  }

  #queue(state: FolderState, work: () => Promise<void>): Promise<void> {
    const next = state.work.then(() => this.#locked(work)).catch((error: unknown) => {
      this.#options.log(`windows access: ${state.real}: ${messageOf(error)}`)
    })
    state.work = next
    return next
  }

  /**
   * Work on one folder's permissions, one at a time across all folders (SEC3): a folder's hard-linked files may be
   * another's too, so one folder's grant (protecting a file, then writing what is carried down) must never interleave
   * with another's Forget or refresh (putting that file back from a record read before the grant was saved). What
   * another project's record says (keep, knownOriginal) is read inside, from the record as it is then.
   */
  #locked(work: () => Promise<void>): Promise<void> {
    const next = this.#everything.then(work)
    this.#everything = next.catch(() => undefined)
    return next
  }

  #find(real: string): ProjectRecord | undefined {
    const key = keyOf(real)
    return this.#record.projects.find((project) => keyOf(project.real) === key)
  }

  /**
   * Grant a folder, or look it through again, before its session's commands run. `fresh`: no command of the folder's
   * runs (its marker was not ready), so it gets a new generation (a new project SID, the old one's entries taken off);
   * otherwise (a second session there) it keeps its own. A record with no generation, or one cut short in giving a new
   * one, gets a new one either way.
   */
  async #prepare(folder: string, real: string, fresh: boolean): Promise<void> {
    const now = this.#options.now?.() ?? Date.now()
    let group: { readonly groupSid: string; readonly personSid: string; readonly accountSids?: readonly string[] }
    try {
      this.#ids ??= this.#options.ids()
      group = await this.#ids
    } catch (error) {
      this.#ids = undefined
      await this.#failed(real, `the sandbox's group could not be found (${messageOf(error)})`)
      return
    }
    const started = Date.now()
    try {
      // The record as kept now (SEC4): another process may have changed it since this one read it.
      await this.#catchUp()
      // Granted under another real folder before (the folder dsh names now leads elsewhere): that record stays, apart,
      // until the folder is forgotten or Fieldbook uninstalled.
      const earlier = this.#find(real)
      const kept = earlier !== undefined && !fresh && earlier.pendingProjectSid === undefined && isGeneration(earlier.generation) && projectWriteSid(real, earlier.generation) === earlier.ids.projectSid ? earlier.generation : undefined
      const generation = kept ?? newGeneration()
      // The SID the runner gives the command's token is worked out from the folder dsh lets it write in, which is the
      // folder as Windows names it, and the generation its marker names.
      const ids: AccessIds = { groupSid: group.groupSid, personSid: group.personSid, projectSid: projectWriteSid(real, generation) }
      const first = earlier === undefined || earlier.ids.groupSid !== ids.groupSid || earlier.ids.personSid !== ids.personSid || earlier.ids.projectSid !== ids.projectSid
      const accountSids = group.accountSids ?? []
      // What the grant is about to add (the new SID's entry among it), and what the folder's DACL was where it is to be
      // rewritten (something from above passes in), recorded before anything is written: a grant cut short is still
      // taken back, and the folder put back as it was.
      const planned = await plannedGrant(this.#options.backend, real, ids, { earlier, accountSids })
      const rootBefore = earlier?.rootBefore ?? planned.rootBefore
      if (first) {
        const provisional: ProjectRecord =
          earlier === undefined
            ? { folder, real, ids, generation, root: planned.root, label: planned.label, protected: [], grantedAt: now, refreshedAt: 0, rootBefore }
            : { ...earlier, root: [...new Set([...earlier.root, ...planned.root])], label: earlier.label ?? planned.label, pendingGroupSid: ids.groupSid, pendingProjectSid: ids.projectSid, rootBefore }
        await this.#commit((latest) => withProject(latest, provisional))
      } else if (earlier.rootBefore === undefined && rootBefore !== undefined) {
        await this.#commit((latest) => withProject(latest, { ...earlier, rootBefore }))
      }
      // One walk through the folder for its hard-linked files and its protected paths both (oneLook), where no test
      // gives its own; Windows' own walk, carrying the folder's entries down, is apart.
      const look = this.#options.scan === undefined && this.#options.linked === undefined ? oneLook(real) : { scan: this.#options.scan, linked: this.#options.linked }
      const outcome =
        first || earlier === undefined
          ? await grantProject(this.#options.backend, { folder, real, ids, generation, earlier, now, scan: look.scan, linked: look.linked, knownOriginal: this.#knownOriginal(real), keep: this.#keep(real), projectRoots: this.#projectRoots(real), accountSids, rootBefore })
          : await refreshProject(this.#options.backend, { ...earlier, rootBefore }, { now, scan: look.scan, linked: look.linked, knownOriginal: this.#knownOriginal(real), keep: this.#keep(real), projectRoots: this.#projectRoots(real), accountSids })
      await this.#commit((latest) => withProject(latest, outcome.record))
      const way = await this.#grantWay(real, ids.groupSid)
      const what = earlier === undefined ? 'granted to the sandbox' : first ? 'granted under a new generation' : 'looked through again'
      this.#options.log(`windows access: ${real}: ${what} in ${String(Date.now() - started)} ms (${String(outcome.scan.folders)} folders looked through, ${String(outcome.record.protected.length)} protected paths, ${String(outcome.record.linked?.length ?? 0)} hard-linked files kept from being changed)`)
      if (outcome.failed.length > 0) {
        this.#problems.set(keyOf(real), { code: WINDOWS_ACCESS_CODES.incomplete, message: windowsAccessMessage('incomplete', { folder: real, detail: outcome.failed.slice(0, 5).join('; ') }), warning: true })
        this.#options.log(`windows access: ${real}: ${outcome.failed.length} problems: ${outcome.failed.slice(0, 5).join('; ')}`)
      } else this.#problems.delete(keyOf(real))
      this.#options.onFindings?.(this.findings())
      // Not reaching it, where the folders on the way could not be given, the runner says itself (its folder check).
      if (way.failed.length > 0) {
        this.#problems.set(keyOf(real), { code: WINDOWS_ACCESS_CODES.incomplete, message: windowsAccessMessage('incomplete', { folder: real, detail: way.failed.slice(0, 5).join('; ') }), warning: true })
        this.#options.log(`windows access: ${real}: the folders on the way to it: ${way.failed.slice(0, 5).join('; ')}`)
        this.#options.onFindings?.(this.findings())
      }
      // A protected path that could not be denied leaves a way out: no command runs there until it can be.
      const unprotected = outcome.failed.filter((line) => !line.startsWith('could not look in') && !line.includes('were not looked through'))
      await this.#mark(real, unprotected.length === 0 && outcome.record.ids.projectSid === ids.projectSid && outcome.record.pendingProjectSid === undefined ? { ready: generation } : { failed: windowsAccessMessage('incomplete', { folder: real, detail: (unprotected.length > 0 ? unprotected : outcome.failed).slice(0, 3).join('; ') }) })
    } catch (error) {
      await this.#failed(real, messageOf(error))
    }
  }

  /**
   * The folders on the way to a folder, each time a session starts there (projectWayPlan: only those the sandbox cannot
   * reach yet), recorded with the reads before they are written: uninstall takes them back; Forget leaves them, as
   * another project or Fieldbook's own reads may need the same entry, and they give nothing to read.
   */
  async #grantWay(real: string, groupSid: string): Promise<{ readonly failed: readonly string[] }> {
    const plan = await projectWayPlan(this.#options.backend, real, groupSid, this.#record.projects.map((project) => project.real))
    if (plan.steps.length === 0) return { failed: plan.failed }
    const planned = withPlannedReads(this.#record.reads, plan.steps)
    if (!sameReads(planned, this.#record.reads)) await this.#commit((latest) => ({ ...latest, reads: withPlannedReads(latest.reads, plan.steps) }))
    const granted = await grantReads(this.#options.backend, this.#record.reads, plan.steps)
    if (!sameReads(granted.reads, this.#record.reads)) await this.#commit((latest) => ({ ...latest, reads: withReadsOf(latest.reads, granted.reads, plan.steps) }))
    return { failed: [...plan.failed, ...granted.failed] }
  }

  async #failed(folder: string, why: string): Promise<void> {
    const message = windowsAccessMessage('failed', { folder, detail: why })
    this.#problems.set(keyOf(folder), { code: WINDOWS_ACCESS_CODES.failed, message, warning: true })
    this.#options.onFindings?.(this.findings())
    this.#options.log(`windows access: ${folder}: ${why}`)
    await this.#mark(folder, { failed: message })
  }

  /**
   * Hold the access lock for `work`, waiting as long as another process holds it (setup, update or uninstall changing
   * the permissions; the folder's commands wait meanwhile), said once in the log; given up when the supervisor stops.
   * @throws LockTimeoutError when it stops while waiting.
   */
  async #underLock<T>(work: () => Promise<T>): Promise<T> {
    let said = false
    for (;;) {
      try {
        return await withAccessLock(this.#options.stateDir, work, { waitMs: this.#options.lockStepMs ?? 1000 })
      } catch (error) {
        if (!(error instanceof LockTimeoutError) || this.#options.stopped?.() === true) throw error
        if (!said) this.#options.log(`windows access: waiting for ${accessLockFile(this.#options.stateDir)} (fieldbook setup, update or uninstall is changing the sandbox's permissions)`)
        said = true
      }
    }
  }

  /** The record as kept now, read again where another process wrote it since this one read or wrote it (its revision). */
  async #latest(): Promise<AccessRecord> {
    const file = accessRecordFile(this.#options.stateDir)
    const kept = await readAccessRevision(file)
    if (kept === (this.#record.revision ?? 0)) return this.#record
    this.#options.log(`windows access: the record was changed by another process (revision ${String(kept)}, this one had ${String(this.#record.revision ?? 0)}): read again, and only what this one changes is changed in it`)
    return readAccessRecord(file)
  }

  /**
   * Catch up with the record as kept, under the lock (SEC4): what another process wrote since (setup, uninstall, a
   * second supervisor) is what this one works from next.
   */
  async #catchUp(): Promise<void> {
    await this.#serially(() => this.#underLock(async () => {
      this.#record = await this.#latest()
    }))
  }

  /**
   * Save a change (SEC4): under the lock, `change` is made to the record as kept then (#latest), never to this
   * supervisor's copy of it, which may be older (read without the lock, or another process wrote since): so whatever
   * another writer changed meanwhile stays changed, and only what this supervisor's work did is written over it. Its
   * saves one after another, each waiting for the lock as long as that takes.
   */
  async #commit(change: (latest: AccessRecord) => AccessRecord): Promise<void> {
    await this.#serially(() => this.#underLock(async () => {
      const next = change(await this.#latest())
      const revision = await writeAccessRecord(accessRecordFile(this.#options.stateDir), next)
      this.#record = { ...next, revision }
    }))
  }

  /** One of the record's reads or writes at a time. */
  #serially(work: () => Promise<void>): Promise<void> {
    const next = this.#saving.then(work)
    this.#saving = next.catch(() => undefined)
    return next
  }

  /** The marker of a folder, by its own SID: the runner reads it by the folder dsh lets the command write in. */
  #markerFile(real: string): string {
    return join(accessMarkersDir(this.#options.stateDir), projectMarkerName(real))
  }

  async #mark(real: string, state: MarkerState): Promise<void> {
    const folder = this.#folders.get(keyOf(real))
    // Not ready from the moment anything else is to be written (a write that fails leaves it so).
    if (folder !== undefined) folder.ready = false
    await writeFileAtomic(this.#markerFile(real), markerText(state), { mode: 0o600, dirMode: 0o700 })
    if (folder !== undefined) folder.ready = typeof state === 'object' && 'ready' in state
  }
}

/** A record with this project's record in place of any of the same folder (as Windows names it). */
function withProject(record: AccessRecord, project: ProjectRecord): AccessRecord {
  return { ...record, projects: [...record.projects.filter((each) => keyOf(each.real) !== keyOf(project.real)), project] }
}

/** Reads with the steps' paths as `granted` has them (the others as they are). */
function withReadsOf(reads: readonly PathRecord[], granted: readonly PathRecord[], steps: readonly { readonly path: string }[]): PathRecord[] {
  const paths = new Set(steps.map((step) => step.path.toLowerCase()))
  const byPath = new Map(reads.map((entry) => [entry.path.toLowerCase(), entry]))
  for (const entry of granted) if (paths.has(entry.path.toLowerCase())) byPath.set(entry.path.toLowerCase(), entry)
  return [...byPath.values()]
}

/** Whether two lists of reads say the same (paths and entries, in order). */
function sameReads(a: readonly PathRecord[], b: readonly PathRecord[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

async function defaultRealFolder(folder: string): Promise<string> {
  const { realpath } = await import('node:fs/promises')
  return realpath(folder)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
