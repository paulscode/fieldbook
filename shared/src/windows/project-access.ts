// The supervisor's side of the Windows sandbox's project permissions (acl.ts says what they are): granted the first time
// a session runs in a folder, kept between sessions (D3: a standing grant, so that a big folder is not gone through
// again each time), looked through again before each turn for a `.git` or a protected name made since, and recorded
// so that they can be taken back.
//
// The runner waits for it. For each folder a command may write in, the supervisor keeps a marker in its state folder,
// named by the folder's SID (projectWriteSid, which the runner works out the same way), saying:
//   ready     the permissions are as they should be, as of the last time a session began to run there;
//   pending   they are being set (the first grant of a big folder takes seconds: 2.7 s for 25,000 files, measured);
//   stale     no session runs there now: the person may have made a `.git` since, which has no deny entry yet;
//   failed …  they could not be set, and why.
// A command runs only on `ready`; on pending or stale (or no marker) it waits, and on failed it does not run
// (fieldbook-sandbox.mjs). So a command never runs in a folder whose new `.git` has not been looked for: the folder
// goes stale when its last session stops, and ready again only once looked through when one begins.
//
// What is taken back, and when (DECISIONS-AUTONOMOUS, W3): nothing when a session ends (the grant stands); a folder's
// all when the person forgets it (forget), and every folder's at uninstall (removeAllAccess, which `fieldbook
// uninstall` runs before setup's elevated step removes the group). After setup made the group anew (its SID changes
// with a new install), every recorded folder is granted again under the new SID and the old entries taken off
// (reapplyAccess), at setup and when the supervisor finds the SID changed.
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import type { CheckFinding } from '../agent/files.ts'
import { EMPTY_RECORD, grantProject, grantReads, readPlan, refreshProject, removeProjectAccess, removeReads } from './acl.ts'
import type { AccessIds, AccessRecord, AclBackend, PathRecord, ProjectRecord, ProjectScan } from './acl.ts'
import { projectWriteSid } from './runner.ts'
import { WINDOWS_ACCESS_CODES, windowsAccessMessage } from './wording.ts'

/** The record's file name in the state folder. */
export const ACCESS_RECORD_NAME = 'windows-access.json'

/** The markers' folder's name in the state folder. */
export const ACCESS_MARKERS_NAME = 'windows-access'

/** Where the record is kept. */
export function accessRecordFile(stateDir: string): string {
  return join(stateDir, ACCESS_RECORD_NAME)
}

/** Where the markers are, which the runner reads (its `access.dir`). */
export function accessMarkersDir(stateDir: string): string {
  return join(stateDir, ACCESS_MARKERS_NAME)
}

/** A folder's marker: what the runner reads. */
export type MarkerState = 'ready' | 'pending' | 'stale' | { readonly failed: string }

/** A marker's text. */
export function markerText(state: MarkerState): string {
  if (typeof state === 'string') return `${state}\n`
  return `failed ${state.failed.replace(/[\r\n]+/g, ' ').slice(0, 1000)}\n`
}

/** The record, as kept; an empty one when there is none or it cannot be read. */
export async function readAccessRecord(file: string): Promise<AccessRecord> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<AccessRecord>
    if (value.v !== 1 || !Array.isArray(value.projects) || !Array.isArray(value.reads)) return EMPTY_RECORD
    return value as AccessRecord
  } catch {
    return EMPTY_RECORD
  }
}

/** Keep the record. */
export async function writeAccessRecord(file: string, record: AccessRecord): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(record, null, 1)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** Every group SID the record names: an earlier setup's too. */
export function recordedGroupSids(record: AccessRecord, current?: string): string[] {
  return [...new Set([...record.projects.map((project) => project.ids.groupSid), ...(current === undefined ? [] : [current])])]
}

/**
 * Setup, each run (W5): the read grants (Fieldbook's Node, dsh and runner, and the tool folders the person chose) and
 * every recorded project granted again under the group's SID now, the entries of an earlier group taken off.
 * @returns the new record, and what failed.
 */
export async function reapplyAccess(backend: AclBackend, record: AccessRecord, { groupSid, personSid, home, readFolders, now = Date.now(), scan }: { groupSid: string; personSid: string; home: string; readFolders: readonly string[]; now?: number; scan?: (folder: string) => Promise<ProjectScan> }): Promise<{ readonly record: AccessRecord; readonly failed: readonly string[] }> {
  const failed: string[] = []
  const old = recordedGroupSids(record).filter((sid) => sid !== groupSid)
  let reads: readonly PathRecord[] = record.reads
  if (old.length > 0) {
    failed.push(...(await removeReads(backend, reads, old)))
    reads = reads.map((entry) => ({ ...entry, added: entry.added.filter((text) => !old.some((sid) => text.endsWith(`;${sid})`))) }))
  }
  const granted = await grantReads(backend, reads, readPlan(home, readFolders, groupSid))
  failed.push(...granted.failed)
  const projects: ProjectRecord[] = []
  for (const project of record.projects) {
    const ids: AccessIds = { groupSid, personSid, projectSid: project.ids.projectSid }
    try {
      const outcome = await grantProject(backend, { folder: project.folder, real: project.real, ids, earlier: project, now, scan })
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
export async function removeAllAccess(backend: AclBackend, record: AccessRecord, { owners = [] }: { owners?: readonly string[] } = {}): Promise<{ readonly record: AccessRecord; readonly failed: readonly string[] }> {
  const groups = recordedGroupSids(record)
  const failed: string[] = []
  const left: ProjectRecord[] = []
  for (const project of record.projects) {
    const problems = await removeProjectAccess(backend, project, groups, owners)
    if (problems.length > 0) left.push(project)
    failed.push(...problems)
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
  readonly now?: () => number
  /** Told doctor's findings (findings()) each time they change. */
  readonly onFindings?: (findings: readonly CheckFinding[]) => void
}

interface FolderState {
  /** The folder as dsh gives it (the runner's writable root). */
  readonly folder: string
  /** Sessions running there now. */
  readonly running: Set<string>
  /** The work under way for it, one after another. */
  work: Promise<void>
}

/** The supervisor's keeper of project permissions on Windows: follows sessions as the checkpoints' tracker sees them. */
export class WindowsProjectAccess {
  readonly #options: WindowsProjectAccessOptions
  readonly #folders = new Map<string, FolderState>()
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
    for (const project of this.#record.projects) await this.#mark(project.folder, 'stale').catch(() => undefined)
  }

  /** A session (or subagent) began to run in a folder, as dsh gives it: look it through before its commands run. */
  started(folder: string, sessionId: string): Promise<void> {
    const state = this.#state(folder)
    state.running.add(sessionId)
    return this.#queue(state, async () => {
      await this.#mark(folder, 'pending')
      await this.#prepare(folder)
    })
  }

  /** A session stopped there. The last one gone, the folder goes stale. */
  stopped(folder: string, sessionId: string): Promise<void> {
    const state = this.#state(folder)
    if (!state.running.delete(sessionId)) return state.work
    return this.#queue(state, async () => {
      if (state.running.size === 0) await this.#mark(folder, 'stale')
    })
  }

  /** The person forgets a folder: what Fieldbook added there is taken back. @returns what could not be. */
  async forget(folder: string): Promise<readonly string[]> {
    const state = this.#state(folder)
    let failed: readonly string[] = []
    await this.#queue(state, async () => {
      const project = this.#find(folder)
      if (project === undefined) return
      this.#ids ??= this.#options.ids()
      const owners = await this.#ids.then((ids) => ids.accountSids ?? [], () => [])
      failed = await removeProjectAccess(this.#options.backend, project, recordedGroupSids(this.#record), owners)
      if (failed.length === 0) await this.#save({ ...this.#record, projects: this.#record.projects.filter((each) => each !== project) })
      await rm(this.#markerFile(folder), { force: true })
    })
    return failed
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
    await Promise.all([...this.#folders.values()].map((state) => state.work))
    await this.#saving
  }

  #state(folder: string): FolderState {
    const key = folder.toLowerCase()
    let state = this.#folders.get(key)
    if (state === undefined) {
      state = { folder, running: new Set(), work: Promise.resolve() }
      this.#folders.set(key, state)
    }
    return state
  }

  #queue(state: FolderState, work: () => Promise<void>): Promise<void> {
    const next = state.work.then(work).catch((error: unknown) => this.#options.log(`windows access: ${state.folder}: ${messageOf(error)}`))
    state.work = next
    return next
  }

  #find(folder: string): ProjectRecord | undefined {
    const key = folder.toLowerCase()
    return this.#record.projects.find((project) => project.folder.toLowerCase() === key)
  }

  async #prepare(folder: string): Promise<void> {
    const now = this.#options.now?.() ?? Date.now()
    let ids: AccessIds
    let real: string
    try {
      this.#ids ??= this.#options.ids()
      const { groupSid, personSid } = await this.#ids
      ids = { groupSid, personSid, projectSid: projectWriteSid(folder) }
      real = await (this.#options.realFolder ?? defaultRealFolder)(folder)
    } catch (error) {
      this.#ids = undefined
      await this.#failed(folder, `the sandbox's group or this folder could not be found (${messageOf(error)})`)
      return
    }
    const earlier = this.#find(folder)
    const first = earlier === undefined || earlier.ids.groupSid !== ids.groupSid || earlier.ids.personSid !== ids.personSid || earlier.real.toLowerCase() !== real.toLowerCase()
    const started = Date.now()
    try {
      const outcome =
        first || earlier === undefined
          ? await grantProject(this.#options.backend, { folder, real, ids, earlier: earlier?.real.toLowerCase() === real.toLowerCase() ? earlier : undefined, now, scan: this.#options.scan })
          : await refreshProject(this.#options.backend, earlier, { now, scan: this.#options.scan })
      const others = this.#record.projects.filter((project) => project.folder.toLowerCase() !== folder.toLowerCase())
      await this.#save({ ...this.#record, projects: [...others, outcome.record] })
      if (first) this.#options.log(`windows access: ${folder}: granted to the sandbox in ${String(Date.now() - started)} ms (${String(outcome.scan.folders)} folders looked through, ${String(outcome.record.protected.length)} protected paths)`)
      if (outcome.failed.length > 0) {
        this.#problems.set(folder.toLowerCase(), { code: WINDOWS_ACCESS_CODES.incomplete, message: windowsAccessMessage('incomplete', { folder, detail: outcome.failed.slice(0, 5).join('; ') }), warning: true })
        this.#options.log(`windows access: ${folder}: ${outcome.failed.length} problems: ${outcome.failed.slice(0, 5).join('; ')}`)
      } else this.#problems.delete(folder.toLowerCase())
      this.#options.onFindings?.(this.findings())
      // A protected path that could not be denied leaves a way out: no command runs there until it can be.
      const unprotected = outcome.failed.filter((line) => !line.startsWith('could not look in') && !line.includes('were not looked through'))
      await this.#mark(folder, unprotected.length === 0 ? 'ready' : { failed: windowsAccessMessage('incomplete', { folder, detail: unprotected.slice(0, 3).join('; ') }) })
    } catch (error) {
      await this.#failed(folder, messageOf(error))
    }
  }

  async #failed(folder: string, why: string): Promise<void> {
    const message = windowsAccessMessage('failed', { folder, detail: why })
    this.#problems.set(folder.toLowerCase(), { code: WINDOWS_ACCESS_CODES.failed, message, warning: true })
    this.#options.onFindings?.(this.findings())
    this.#options.log(`windows access: ${folder}: ${why}`)
    await this.#mark(folder, { failed: message })
  }

  async #save(record: AccessRecord): Promise<void> {
    this.#record = record
    const saving = this.#saving.then(() => writeAccessRecord(accessRecordFile(this.#options.stateDir), record))
    this.#saving = saving.catch(() => undefined)
    await saving
  }

  #markerFile(folder: string): string {
    return join(accessMarkersDir(this.#options.stateDir), projectWriteSid(folder))
  }

  async #mark(folder: string, state: MarkerState): Promise<void> {
    await writeFileAtomic(this.#markerFile(folder), markerText(state), { mode: 0o600, dirMode: 0o700 })
  }
}

async function defaultRealFolder(folder: string): Promise<string> {
  const { realpath } = await import('node:fs/promises')
  return realpath(folder)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
