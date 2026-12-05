// Repositories a command plants in a project (N1). The sandbox keeps the project's own `.git` read-only, but it cannot
// forbid the name `.git` at any depth (bwrap mounts what exists; Linux has no rule by name), so a command can make
// `docs/.git` with a `core.fsmonitor`, or a `.git` file naming a folder of its own (`gitdir: ../x`), or move a folder
// into that name; and the person's git (`git -C docs status`), or VS Code's git extension, which opens repositories in
// subfolders by itself, runs the program it names outside the sandbox. The sandbox runs as the person, so git's
// safe.directory does not help.
//
// What this file gives the supervisor (agent/nested-git-guard.ts):
// - findGitEntries: every entry named `.git` in a folder, at any depth, the top included, with what it is (its
//   identity), never following a link and never going into a `.git`;
// - NestedGitWatch: a watch of every folder of a project (one inotify watch each, by fs.watch on that folder alone,
//   so that it goes into no `.git` and follows no link), which says at once when an entry named `.git` comes, changes
//   or goes anywhere in it; up to a number of folders, past which it says it cannot watch them all;
// - quarantineEntry: move such an entry aside to `.git.fieldbook-quarantine-<time>-<random>`, in the same folder, by
//   its name in that folder held open, so that no link swapped in on the way sends the rename elsewhere (Linux, through
//   /proc/self/fd, as undo writes: checkpoints/restore.ts). Elsewhere there is no such way yet (no-follow.ts), and
//   nothing is moved: the person is told.
//
// Names are compared in any case: on a case-insensitive file system (an ext4 folder with casefold, vfat, NTFS, APFS),
// git finds `.GIT` as `.git`.
import { createHash, randomBytes } from 'node:crypto'
import { constants, readFileSync, watch } from 'node:fs'
import type { Dirent, FSWatcher, Stats } from 'node:fs'
import { lstat, open, readdir, readlink, rename } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { noFollowMethod } from './no-follow.ts'
import type { NoFollowMethod } from './no-follow.ts'

/** The start of the name a `.git` is moved aside to. */
export const QUARANTINE_PREFIX = '.git.fieldbook-quarantine-'

/** Whether a name is `.git`, in any case. */
export function isGitName(name: string): boolean {
  return name.length === 4 && name.toLowerCase() === '.git'
}

/** Whether a name is one a `.git` was moved aside to: such a folder is neither watched nor looked into. */
export function isQuarantineName(name: string): boolean {
  return name.toLowerCase().startsWith(QUARANTINE_PREFIX)
}

/** The name to move a `.git` aside to: the time, as UTC, and a random part no command can guess. */
export function quarantineName(now: Date = new Date()): string {
  const time = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${QUARANTINE_PREFIX}${time}-${randomBytes(4).toString('hex')}`
}

/** The most bytes of a `.git` file read for its identity: a `gitdir:` line is short. */
const FILE_BYTES = 64 * 1024

/**
 * What an entry is, as a string that changes when it is replaced or (a file, a link) rewritten: its kind, device and
 * inode; a file's content; a link's target. A folder's content is not part of it: what is in a `.git` folder changes
 * as git is used.
 */
export async function identityOf(path: string, stats: Stats): Promise<string> {
  const base = `${stats.dev}:${stats.ino}`
  if (stats.isDirectory()) return `folder ${base}`
  if (stats.isSymbolicLink()) return `link ${base} ${await readlink(path).catch(() => '?')}`
  if (!stats.isFile()) return `other ${base}`
  let handle: FileHandle | undefined
  try {
    // Never waits: a plain file was asked for, and a pipe swapped in since fails O_NOFOLLOW's check below.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) return `changed ${base}`
    const bytes = Buffer.alloc(Math.min(FILE_BYTES, opened.size))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    return `file ${base} ${createHash('sha256').update(bytes.subarray(0, bytesRead)).digest('hex')}`
  } catch {
    return `file ${base} ?`
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** The kind of a `.git` entry, as the person is told. */
export type GitEntryKind = 'folder' | 'file' | 'link' | 'other'

export function kindOfIdentity(identity: string): GitEntryKind {
  const word = identity.split(' ', 1)[0]
  return word === 'folder' ? 'folder' : word === 'link' ? 'link' : word === 'file' || word === 'changed' ? 'file' : 'other'
}

/** The most folders a scan goes through: a project larger than this is scanned that far. */
export const MAX_SCAN_FOLDERS = 1_000_000

/**
 * Every entry named `.git` (in any case) in a folder, at any depth, the folder's own included, by its path relative
 * to the folder, with its identity. No link is followed, no `.git` and no quarantined folder is gone into.
 * @returns the entries, and whether the scan stopped short (`complete: false`: the folder holds more than
 * MAX_SCAN_FOLDERS folders, or the signal was aborted).
 */
export async function findGitEntries(folder: string, { maxFolders = MAX_SCAN_FOLDERS, signal }: { readonly maxFolders?: number; readonly signal?: AbortSignal } = {}): Promise<{ entries: Map<string, string>; complete: boolean }> {
  const entries = new Map<string, string>()
  const queue = ['']
  let visited = 0
  let complete = true
  const worker = async (): Promise<void> => {
    for (let relative = queue.pop(); relative !== undefined; relative = queue.pop()) {
      if (signal?.aborted === true || visited >= maxFolders) {
        complete = false
        queue.length = 0
        return
      }
      visited += 1
      let names: Dirent[]
      try {
        names = await readdir(join(folder, relative), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of names) {
        const child = relative === '' ? entry.name : `${relative}/${entry.name}`
        if (isGitName(entry.name)) {
          const path = join(folder, child)
          const stats = await lstat(path).catch(() => undefined)
          if (stats !== undefined) entries.set(child, await identityOf(path, stats))
        } else if (entry.isDirectory() && !isQuarantineName(entry.name)) {
          queue.push(child)
        }
      }
    }
  }
  // A few folders at a time: a large tree is read in parallel, and a folder never waits for all the others.
  await Promise.all(Array.from({ length: 8 }, worker))
  return { entries, complete }
}

// --- Moving a `.git` aside ---

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

/** A name inside a folder held open: the kernel goes from the descriptor, never from a path looked up again. */
function inside(handle: FileHandle, name: string): string {
  return `/proc/self/fd/${handle.fd}/${name}`
}

/** What became of a `.git` found. */
export type QuarantineOutcome =
  /** Moved aside, to `movedTo` (relative to the folder, in the same folder as it was). */
  | { readonly outcome: 'moved'; readonly movedTo: string; readonly identity: string }
  /** Not there any more (or a folder on its way is no longer a folder): nothing to move. */
  | { readonly outcome: 'gone' }
  /** There, and as `keep` says it may be (the identity it had when the watch began): left as it is. */
  | { readonly outcome: 'kept'; readonly identity: string }
  /** There, and not moved: this system has no safe way to, or the move failed. */
  | { readonly outcome: 'left'; readonly identity: string | undefined; readonly why: string }

/** Why nothing is moved on a system without /proc/self/fd. */
export const NO_SAFE_MOVE = 'Fieldbook has no safe way on this system yet to move it without following a link a command could put on its way.'

/**
 * Move the `.git` at `relative` (its last part is the `.git` name) aside, unless it is what `keep` says it may be.
 * Every folder on the way is opened inside the one before it, never through a link (O_NOFOLLOW): a folder on the way
 * swapped for a link makes it stop, with nothing moved.
 * @param folder - the project's real path.
 * @param keep - whether an entry with this identity, at this path, is one to leave (it was there when the watch began).
 */
export async function quarantineEntry(folder: string, relative: string, keep: (identity: string) => boolean | Promise<boolean>, { method = noFollowMethod(), now = new Date() }: { readonly method?: NoFollowMethod; readonly now?: Date } = {}): Promise<QuarantineOutcome> {
  const parts = relative.split('/')
  const name = parts.pop() ?? ''
  if (!isGitName(name) || parts.some((part) => part === '' || part === '.' || part === '..')) return { outcome: 'gone' }
  if (method.kind !== 'proc') {
    const path = join(folder, relative)
    const stats = await lstat(path).catch(() => undefined)
    if (stats === undefined) return { outcome: 'gone' }
    const identity = await identityOf(path, stats)
    return (await keep(identity)) ? { outcome: 'kept', identity } : { outcome: 'left', identity, why: NO_SAFE_MOVE }
  }
  const held: FileHandle[] = []
  try {
    try {
      held.push(await open(folder, DIRECTORY))
      for (const part of parts) held.push(await open(inside(held.at(-1) as FileHandle, part), DIRECTORY))
    } catch {
      // A folder on the way gone, or no longer a folder (a link, now): what was found is not at that path any more.
      return { outcome: 'gone' }
    }
    const parent = held.at(-1) as FileHandle
    const path = inside(parent, name)
    const stats = await lstat(path).catch(() => undefined)
    if (stats === undefined) return { outcome: 'gone' }
    const identity = await identityOf(path, stats)
    if (await keep(identity)) return { outcome: 'kept', identity }
    const aside = quarantineName(now)
    try {
      await rename(path, inside(parent, aside))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { outcome: 'gone' }
      return { outcome: 'left', identity, why: `It could not be moved: ${code === 'EACCES' || code === 'EPERM' ? 'no permission' : error instanceof Error ? error.message : String(error)}.` }
    }
    return { outcome: 'moved', movedTo: [...parts, aside].join('/'), identity }
  } finally {
    for (const handle of held.reverse()) await handle.close().catch(() => undefined)
  }
}

// --- Watching a project ---

/**
 * The `.git` a changed path (relative, with `/` or the system's separator) is, or is in: `docs/.git` for
 * `docs/.git/config`; `undefined` when it is in none.
 */
export function gitEntryOf(path: string): string | undefined {
  const parts = path.split(/[\\/]/)
  const at = parts.findIndex(isGitName)
  if (at < 0 || parts.slice(0, at).some(isQuarantineName)) return undefined
  return parts.slice(0, at + 1).join('/')
}

/**
 * The most folders one watch watches. Measured on Linux with Node 24: each costs the supervisor about 2.5 KB, and the
 * start reads 50,000 folders in about 2 s; and each is one of the person's inotify watches, which VS Code's own file
 * watcher needs too.
 */
export const MAX_WATCHED_FOLDERS = 30_000

/**
 * How many folders a watch may watch here: MAX_WATCHED_FOLDERS, and at most a quarter of the person's inotify
 * watches (fs.inotify.max_user_watches: 8,192 on older kernels), so that VS Code's own watcher and others keep theirs.
 */
export function watchBudget(limitFile = '/proc/sys/fs/inotify/max_user_watches'): number {
  if (process.platform !== 'linux') return MAX_WATCHED_FOLDERS
  try {
    const limit = Number.parseInt(readFileSync(limitFile, 'utf8').trim(), 10)
    return Number.isSafeInteger(limit) && limit > 0 ? Math.min(MAX_WATCHED_FOLDERS, Math.floor(limit / 4)) : MAX_WATCHED_FOLDERS
  } catch {
    return MAX_WATCHED_FOLDERS
  }
}

export interface NestedGitWatchHandlers {
  /**
   * An entry named `.git` at `relative` came, changed or went, after the watch began (or it is in a folder that came
   * since): whoever is told looks at what is there now.
   */
  readonly found: (relative: string) => void
  /** The watch cannot watch every folder (too many, or the system's limit on watches): said once, with why. */
  readonly degraded: (why: string) => void
}

interface Watched {
  readonly watcher: FSWatcher
  readonly identity: string
}

/**
 * Watches every folder of a project, each by itself, for entries named `.git`. A folder that comes is watched, then
 * read (so that what came into it before its watch is seen too); one that goes, or is replaced, is let go, with all
 * the folders inside it. No `.git` and no quarantined folder is watched or read, and no link is followed.
 */
export class NestedGitWatch {
  readonly #folder: string
  readonly #handlers: NestedGitWatchHandlers
  readonly #maxFolders: number
  readonly #recursive: boolean
  /** The system's watch of the whole tree, where it has one that costs no watch per folder (macOS). */
  #tree: FSWatcher | undefined
  /** By path relative to the project, `''` for the top. */
  readonly #watched = new Map<string, Watched>()
  #degraded = false
  #closed = false

  /**
   * @param recursive - the system's own watch of the whole tree, rather than one watch per folder: macOS's (FSEvents),
   * by default there. Linux has none (Node's watches every folder itself, and every link's target with it).
   */
  constructor(folder: string, handlers: NestedGitWatchHandlers, { maxFolders = watchBudget(), recursive = process.platform === 'darwin' }: { readonly maxFolders?: number; readonly recursive?: boolean } = {}) {
    this.#folder = folder
    this.#handlers = handlers
    this.#maxFolders = maxFolders
    this.#recursive = recursive
  }

  /** How many folders are watched now. */
  get size(): number {
    return this.#watched.size
  }

  /** Whether the watch could not watch every folder. */
  get degraded(): boolean {
    return this.#degraded
  }

  /**
   * Watch the project, every folder of it, and read each.
   * @returns the `.git` entries there were when each folder was read, with their identities: what the watch began
   * with. One that comes into a folder already watched is reported to `found` instead.
   */
  async start(): Promise<Map<string, string>> {
    if (this.#recursive) return this.#startRecursive()
    const found = new Map<string, string>()
    await this.#add('', found)
    return found
  }

  close(): void {
    this.#closed = true
    for (const { watcher } of this.#watched.values()) watcher.close()
    this.#watched.clear()
    this.#tree?.close()
    this.#tree = undefined
  }

  /**
   * The system's own watch of the whole tree (macOS's FSEvents: one stream, however many folders), then a read of it:
   * every change is reported with its path, and one inside a `.git` (or that is one) is reported as that `.git`.
   */
  async #startRecursive(): Promise<Map<string, string>> {
    try {
      this.#tree = watch(this.#folder, { persistent: false, recursive: true }, (_event, name) => {
        if (this.#closed) return
        const path = name ?? ''
        const entry = path === '' ? undefined : gitEntryOf(path)
        if (entry !== undefined) this.#handlers.found(entry)
      })
      this.#tree.on('error', (error: Error) => this.#degrade(`The system stopped watching the folder: ${error.message}`))
    } catch (error) {
      this.#degrade(`The system would not watch the folder: ${error instanceof Error ? error.message : String(error)}`)
    }
    return (await findGitEntries(this.#folder)).entries
  }

  #path(relative: string): string {
    return relative === '' ? this.#folder : join(this.#folder, relative)
  }

  /**
   * Watch a folder and every folder in it, and read each once watched. A `.git` in them goes into `initial` when
   * given (the start), and is reported otherwise. The shallowest first: past the limit, the folders left unwatched are
   * the deepest, and VS Code's git extension looks for repositories near the top by itself.
   */
  async #add(top: string, initial?: Map<string, string>): Promise<void> {
    const queue = [top]
    for (let next = 0; next < queue.length; next += 1) {
      const relative = queue[next] as string
      if (this.#closed) return
      // Watched already (a change reported it while the start read the folders): read when it was watched.
      if (this.#watched.has(relative)) continue
      const path = this.#path(relative)
      const stats = await lstat(path).catch(() => undefined)
      if (stats === undefined || !stats.isDirectory() || this.#closed || this.#watched.has(relative)) continue
      // Past the limit, the folders are still read (a `.git` in them counts), only not watched.
      this.#watch(relative, `${stats.dev}:${stats.ino}`)
      let names: Dirent[]
      try {
        names = await readdir(path, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of names) {
        const child = relative === '' ? entry.name : `${relative}/${entry.name}`
        if (isGitName(entry.name)) {
          if (initial === undefined) this.#handlers.found(child)
          else {
            const entryStats = await lstat(join(path, entry.name)).catch(() => undefined)
            if (entryStats !== undefined) initial.set(child, await identityOf(join(path, entry.name), entryStats))
          }
        } else if (entry.isDirectory() && !isQuarantineName(entry.name)) {
          queue.push(child)
        }
      }
    }
  }

  /** Watch one folder, unless the limit is reached or the system refuses. */
  #watch(relative: string, identity: string): void {
    if (this.#watched.size >= this.#maxFolders) {
      this.#degrade(`The project has more than ${this.#maxFolders} folders, more than Fieldbook watches.`)
      return
    }
    try {
      const watcher = watch(this.#path(relative), { persistent: false }, (_event, name) => this.#event(relative, name))
      watcher.on('error', () => this.#forget(relative))
      this.#watched.set(relative, { watcher, identity })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOMEM') {
        this.#degrade(`The system would not let Fieldbook watch more folders (${code}): its limit on watches (fs.inotify.max_user_watches) or open files is reached.`)
      }
      // ENOENT, ENOTDIR: gone since it was looked at; the folder above reports it.
    }
  }

  #degrade(why: string): void {
    if (this.#degraded) return
    this.#degraded = true
    this.#handlers.degraded(why)
  }

  /** A change in a watched folder, of the entry `name` when the system says which. */
  #event(relative: string, name: string | Buffer | null): void {
    if (this.#closed) return
    const entry = typeof name === 'string' ? name : (name?.toString('utf8') ?? '')
    if (entry === '') {
      void this.#reread(relative)
      return
    }
    const child = relative === '' ? entry : `${relative}/${entry}`
    if (isGitName(entry)) {
      this.#handlers.found(child)
      return
    }
    if (isQuarantineName(entry)) return
    void this.#look(child)
  }

  /** An entry that came, changed or went: a folder new here is watched and read; one gone or replaced, let go. */
  async #look(relative: string): Promise<void> {
    const stats = await lstat(this.#path(relative)).catch(() => undefined)
    if (this.#closed) return
    const current = this.#watched.get(relative)
    if (stats === undefined || !stats.isDirectory()) {
      if (current !== undefined || this.#hasInside(relative)) this.#forget(relative)
      return
    }
    if (current !== undefined) {
      if (current.identity === `${stats.dev}:${stats.ino}`) return
      // Another folder under that name now: its watch, and those inside it, are of the one that was there.
      this.#forget(relative)
    }
    await this.#add(relative)
  }

  /** A change the system did not name: the folder is read again for what came. */
  async #reread(relative: string): Promise<void> {
    let names: Dirent[]
    try {
      names = await readdir(this.#path(relative), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of names) {
      if (this.#closed) return
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (isGitName(entry.name)) this.#handlers.found(child)
      else if (entry.isDirectory() && !isQuarantineName(entry.name) && !this.#watched.has(child)) await this.#add(child)
    }
  }

  #hasInside(relative: string): boolean {
    const prefix = `${relative}/`
    for (const key of this.#watched.keys()) if (key.startsWith(prefix)) return true
    return false
  }

  /** Stop watching a folder and every folder inside it. */
  #forget(relative: string): void {
    const prefix = `${relative}/`
    for (const [key, { watcher }] of this.#watched) {
      if (key === relative || key.startsWith(prefix)) {
        watcher.close()
        this.#watched.delete(key)
      }
    }
  }
}
