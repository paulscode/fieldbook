// Repositories a command plants in a project (N1). The sandbox keeps the project's own `.git` read-only, but it cannot
// forbid a name at any depth (bwrap mounts what exists; Linux has no rule by name), so a command can make `docs/.git`
// with a `core.fsmonitor`, or a `.git` file naming a folder of its own (`gitdir: ../x`), or move a folder into that
// name, or make a folder look like a git directory itself (HEAD, objects, refs: git takes `docs` for a bare repository,
// and with `core.worktree` set runs its fsmonitor), or change the settings of a repository already nested in the
// project; and the person's git (`git -C docs status`), or VS Code's git extension, which opens repositories in
// subfolders by itself, runs the program they name outside the sandbox. The sandbox runs as the person, so git's
// safe.directory does not help.
//
// What this file gives the supervisor (agent/nested-git-guard.ts):
// - readFolders: every folder of a project read through, with the `.git` entries (any depth, the top's included) and
//   the folders shaped like a git directory found in them; never following a link, never going into a `.git`;
// - NestedGitWatch: a watch of every folder of a project (one inotify watch each, made on the folder held open, so
//   that it goes into no `.git` and follows no link), which says at once when an entry named `.git`, or one of the
//   names that make a folder a git directory, comes, changes or goes; within a number of folders shared by every watch;
// - moveAside: move an entry aside to `<name>.fieldbook-quarantine-<time>-<random>`, in the same folder, by its name in
//   that folder held open, so that no link swapped in on the way sends the rename elsewhere (Linux, through
//   /proc/self/fd, as undo writes: checkpoints/restore.ts; Windows, through NtCreateFile relative to each folder held,
//   never through a junction or a link, held/windows.ts; macOS, through openat and the other *at calls relative to each
//   folder held, the entry looked at, read and renamed in the last one, held/posix.ts). Without such a way (no koffi:
//   no-follow.ts) nothing is moved, and the person is told.
//
// Windows (W5c) and macOS (M2): one watch of the whole tree (ReadDirectoryChangesW or FSEvents, through Node's
// recursive fs.watch, which goes through no junction or link); a folder that comes (made, or moved in whole) is read
// through as it comes; when Windows lost events (its buffer ran over), the whole folder is read through. Folders are
// read by their paths there (a junction or link swapped in on the way could make a reading look elsewhere; what it
// finds is only moved after it is opened again folder by folder, held, never through one). Windows' sandbox accounts
// are denied writing `.git` entries that are there at each turn's start (windows/acl.ts), and macOS's sandbox refuses
// the name `.git` at any depth (seatbelt-runner.ts), but neither can refuse a folder shaped like a git directory under
// another name, or a change to a nested repository's settings: this is what moves those at once (and, on Windows, a
// new `.git`).
//
// A folder the person may not read or search (a command can `chmod 311` one) is given back its owner's read and search
// to be looked into; the folder a `.git` is in, which its owner may not write in (`chmod 555`), is given back write for
// the move, and its mode as it was after.
//
// Names are compared in any case: on a case-insensitive file system (an ext4 folder with casefold, vfat, NTFS, APFS),
// git finds `.GIT` as `.git`.
import { createHash, randomBytes } from 'node:crypto'
import { constants, readFileSync, watch } from 'node:fs'
import type { Dirent, FSWatcher, Stats } from 'node:fs'
import { chmod, lstat, open, readdir, readlink, rename, stat, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { closeEvery, codeOf, heldError } from './held/held.ts'
import type { EntryStatus, HeldFiles, HeldHandle } from './held/held.ts'
import { insideHeld, NOFOLLOW_DIRECTORY, noFollowMethod } from './no-follow.ts'
import type { NoFollowMethod } from './no-follow.ts'

/** The middle of the name an entry is moved aside to. */
export const QUARANTINE_MARK = '.fieldbook-quarantine-'

/** The start of the name a `.git` is moved aside to. */
export const QUARANTINE_PREFIX = `.git${QUARANTINE_MARK}`

/** Whether a name is `.git`, in any case. */
export function isGitName(name: string): boolean {
  return name.length === 4 && name.toLowerCase() === '.git'
}

/** The name to move `name` aside to: the time, as UTC, and a random part no command can guess. */
export function quarantineName(now: Date = new Date(), name = '.git'): string {
  const time = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${name}${QUARANTINE_MARK}${time}-${randomBytes(4).toString('hex')}`
}

/** The names that make a folder a git directory (git's is_git_directory): HEAD, with objects and refs, or commondir. */
export const GITDIR_NAMES = ['head', 'objects', 'refs', 'commondir']

/** Whether a name is one of GITDIR_NAMES, in any case. */
export function isGitDirName(name: string): boolean {
  return GITDIR_NAMES.includes(name.toLowerCase())
}

/** Whether a folder's names make it a git directory: HEAD, and objects and refs, or commondir (in any case). */
export function looksLikeGitDir(names: Iterable<string>): boolean {
  const lower = new Set([...names].map((name) => name.toLowerCase()))
  return lower.has('head') && ((lower.has('objects') && lower.has('refs')) || lower.has('commondir'))
}

/** The files of a repository nested in the project that git runs or reads as its settings (and `hooks/`). */
export const REPO_FILES = ['config', 'config.worktree', 'commondir']

/** The most bytes of a file read for its identity: a `gitdir:` line, a config, a hook are short. */
const FILE_BYTES = 256 * 1024

/**
 * What an entry is, as a string that changes when it is replaced or (a file, a link) rewritten: its kind, device and
 * inode; a file's content; a link's target. A folder's content is not part of it.
 */
export async function identityOf(path: string, stats: Stats): Promise<string> {
  const base = process.platform === 'win32' ? await exactBase(path, stats) : `${stats.dev}:${stats.ino}`
  if (stats.isDirectory()) return `folder ${base}`
  if (stats.isSymbolicLink()) return `link ${base} ${await readlink(path).catch(() => '?')}`
  if (!stats.isFile()) return `other ${base}`
  let handle: FileHandle | undefined
  try {
    // Never waits: a plain file was asked for, and a pipe swapped in since fails the check below.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) return `changed ${base}`
    const bytes = Buffer.alloc(Math.min(FILE_BYTES, opened.size))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    return `file ${base} ${opened.size} ${createHash('sha256').update(bytes.subarray(0, bytesRead)).digest('hex')}`
  } catch {
    // Not readable (a command's chmod 000): by its size, time and mode, which a rewrite changes.
    return `file ${base} ? ${stats.size} ${stats.mtimeMs} ${stats.mode}`
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * Windows: the device and file ID of an entry as exact integers. NTFS's 64-bit file IDs carry a sequence number in
 * their top bits, past what a JavaScript number holds exactly, so that two entries could share a rounded one.
 */
async function exactBase(path: string, stats: Stats): Promise<string> {
  const exact = await lstat(path, { bigint: true }).catch(() => undefined)
  if (exact === undefined || Number(exact.ino) !== stats.ino || Number(exact.dev) !== stats.dev) return `changed ${stats.dev}:${stats.ino}`
  return `${exact.dev}:${exact.ino}`
}

/** The kind of a `.git` entry, as the person is told. */
export type GitEntryKind = 'folder' | 'file' | 'link' | 'other'

export function kindOfIdentity(identity: string): GitEntryKind {
  const word = identity.split(' ', 1)[0]
  return word === 'folder' ? 'folder' : word === 'link' ? 'link' : word === 'file' || word === 'changed' ? 'file' : 'other'
}

/** A folder's device and inode, as `dev:ino`. */
export function folderKey(stats: Pick<Stats, 'dev' | 'ino'>): string {
  return `${stats.dev}:${stats.ino}`
}

/**
 * A folder's `dev:ino` from its path and the Stats read of it: on Windows from exact (bigint) values, as identityOf's
 * (exactBase); elsewhere folderKey.
 */
export async function keyAt(path: string, stats: Pick<Stats, 'dev' | 'ino'>): Promise<string> {
  if (process.platform !== 'win32') return folderKey(stats)
  const exact = await lstat(path, { bigint: true }).catch(() => undefined)
  return exact === undefined || Number(exact.ino) !== stats.ino || Number(exact.dev) !== stats.dev ? `changed ${folderKey(stats)}` : `${exact.dev}:${exact.ino}`
}

// --- Reading a folder, held open ---

/** O_PATH (Linux): a descriptor that names a file without opening it, which needs no permission on the file itself. */
const O_PATH = 0o10000000

/** A folder of the project, open and read. */
export interface OpenFolder {
  /** Held open (Linux): names in it are reached through it. Closed by whoever asked. */
  readonly handle: FileHandle | undefined
  /** `dev:ino`. */
  readonly key: string
  readonly entries: readonly Dirent[]
  /** Its owner could not read or search it: it was given back u+rx to be read. */
  readonly opened: boolean
}

/** Why a folder was not read. */
export type ReadRefusal = 'gone' | 'unreadable'

/**
 * Open and read a folder of the project, `relative` to `folder` (its real path). On Linux it is opened without
 * following a link at its last part, and kept only if the kernel names what was opened by that very path (no folder on
 * the way was a link); one its owner may not read or search is given back u+rx (through an O_PATH descriptor, which
 * needs neither), and read then. Elsewhere it is read by its path, and one that cannot be read is said to be; on macOS
 * (the `at` method), one its owner may not read or search is first given back u+rx through the folders held on its way
 * (fchmodat in the one above it, never through a link), as on Linux.
 * @param beforeRead - on Linux, the folder held open, before its entries are read: a watch made of it then misses
 * nothing that comes into it after the reading (one made after would miss what came between the two). It may return
 * how to let go of what it made, which is done when the folder turns out to be gone.
 */
export async function openFolder(folder: string, relative: string, method: NoFollowMethod = noFollowMethod(), beforeRead?: BeforeRead): Promise<OpenFolder | ReadRefusal> {
  const path = relative === '' ? folder : join(folder, relative)
  if (method.kind !== 'proc') {
    let stats = await lstat(path).catch(() => undefined)
    if (stats === undefined || !stats.isDirectory()) return 'gone'
    let opened = false
    if (method.kind === 'at' && (stats.mode & 0o500) !== 0o500 && giveBackHeld(method.files, folder, relative)) {
      opened = true
      stats = await lstat(path).catch(() => undefined)
      if (stats === undefined || !stats.isDirectory()) return 'gone'
    }
    try {
      return { handle: undefined, key: await keyAt(path, stats), entries: await readdir(path, { withFileTypes: true }), opened }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EACCES' ? 'unreadable' : 'gone'
    }
  }
  let opened = false
  let handle: FileHandle
  try {
    handle = await open(path, NOFOLLOW_DIRECTORY)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') return 'gone'
    if (!(await giveBack(path, 0o500))) return 'unreadable'
    opened = true
    try {
      handle = await open(path, NOFOLLOW_DIRECTORY)
    } catch {
      return 'unreadable'
    }
  }
  const letGo: (() => void)[] = []
  const before = (held: FileHandle): void => {
    const undo = beforeRead?.(held)
    if (undo !== undefined) letGo.push(undo)
  }
  try {
    // A folder on the way that was a link would have the kernel name another path.
    if ((await readlink(insideHeld(handle)).catch(() => '')) !== path) {
      await handle.close()
      return 'gone'
    }
    const stats = await handle.stat()
    if ((stats.mode & 0o500) !== 0o500) {
      // Readable but not searchable: the names in it could not be looked at.
      await handle.chmod((stats.mode & 0o7777) | 0o500)
      opened = true
    }
    before(handle)
    let entries: Dirent[]
    try {
      entries = await readdir(insideHeld(handle), { withFileTypes: true })
    } catch (error) {
      // Read by its /proc name, it is opened anew, and its mode checked again: a command's chmod since it was opened
      // (`chmod 311`) refuses that. Given back u+rx through what is held (only if it lacks them now), it is read again;
      // and watched again (`beforeRead`), as a watch made while it was unreadable fails.
      if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
      try {
        const mode = (await handle.stat()).mode & 0o7777
        if ((mode & 0o500) !== 0o500) {
          await handle.chmod(mode | 0o500)
          opened = true
        }
      } catch {
        // Not given back (EPERM): unreadable, as the reading said.
        throw error
      }
      before(handle)
      entries = await readdir(insideHeld(handle), { withFileTypes: true })
    }
    return { handle, key: folderKey(stats), entries, opened }
  } catch (error) {
    await handle.close().catch(() => undefined)
    if ((error as NodeJS.ErrnoException).code === 'EACCES') return 'unreadable'
    for (const undo of letGo) undo()
    return 'gone'
  }
}

/** What openFolder calls with a folder held open before it reads it (Linux): how to let go of what it made, if anything. */
export type BeforeRead = (handle: FileHandle) => (() => void) | undefined

/**
 * Add `bits` to the mode of the folder at `path` (Linux), through an O_PATH descriptor of it opened without following a
 * link and checked to be that very path, by its /proc name (fchmod of an O_PATH descriptor is refused).
 * @returns whether it was done.
 */
async function giveBack(path: string, bits: number): Promise<boolean> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    if ((await readlink(insideHeld(handle))) !== path) return false
    const stats = await stat(insideHeld(handle))
    await chmod(insideHeld(handle), (stats.mode & 0o7777) | bits)
    return true
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** Whether a mode was given back on the way (openGivingBack): set by the call that changed one. */
interface Given {
  changed: boolean
}

/**
 * Give the folder at `relative` (and any on its way that needs it) back its owner's u+rx through held folders (POSIX:
 * each opened in the one before it, never through a link; openGivingBack).
 * @returns whether a mode was changed (on the way or of the folder itself): false when none needed to be, or none could.
 */
function giveBackHeld(files: HeldFiles, folder: string, relative: string): boolean {
  const held: HeldHandle[] = []
  const given: Given = { changed: false }
  try {
    held.push(openTopGivingBack(files, folder, given))
    for (const part of relative === '' ? [] : relative.split('/')) held.push(openGivingBack(files, held.at(-1) as HeldHandle, part, given))
    return given.changed
  } catch {
    return given.changed
  } finally {
    closeEvery(held.reverse())
  }
}

/** What reading a project through found. */
export interface FolderReading {
  /** Entries named `.git`, by relative path: their identities. */
  readonly gits: Map<string, string>
  /** Folders shaped like a git directory (the top too, as `''`), by relative path: the identity of their HEAD. */
  readonly gitdirs: Map<string, string>
  /** Folders whose owner could not read or search them, given back u+rx to be read. */
  readonly opened: string[]
  /** Folders that could not be read all the same. */
  readonly unreadable: string[]
  /** How many folders were read. */
  readonly folders: number
  /** The reading did not stop short (more than `maxFolders` folders, or the signal). */
  readonly complete: boolean
  /** The `Stats` of each `.git` entry and git directory's HEAD found, by relative path (of the `.git`, or the folder). */
  readonly stats: Map<string, Stats>
}

/** The most folders a reading goes through. */
export const MAX_SCAN_FOLDERS = 1_000_000

export interface ReadOptions {
  readonly maxFolders?: number
  readonly signal?: AbortSignal
  readonly method?: NoFollowMethod
  /** Folders not to go into, by `dev:ino`: those the guard moved aside itself. */
  readonly skip?: (key: string) => boolean
  /**
   * Each folder held open (Linux), before its entries are read: the watch watches it then, so that what comes into it
   * is either read or reported by the watch (a `mkdir upper && mkdir upper/.git` reported neither otherwise). Returns
   * how to let go of the watch it made, done when the folder turns out to be gone.
   */
  readonly visit?: (relative: string, handle: FileHandle) => (() => void) | undefined
}

/**
 * Read a folder through, every folder in it, the shallowest first: the `.git` entries (any case, the top's own too)
 * and the folders shaped like a git directory. No link is followed; no `.git`, and no folder `skip` names, is gone into.
 */
export async function readFolders(folder: string, options: ReadOptions = {}): Promise<FolderReading> {
  const method = options.method ?? noFollowMethod()
  const maxFolders = options.maxFolders ?? MAX_SCAN_FOLDERS
  const gits = new Map<string, string>()
  const gitdirs = new Map<string, string>()
  const stats = new Map<string, Stats>()
  const opened: string[] = []
  const unreadable: string[] = []
  let folders = 0
  let complete = true
  const queue = ['']
  let next = 0
  let busy = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (next >= queue.length) {
        // Others still read folders that may add to the queue: wait for them.
        if (busy === 0) return
        await new Promise((resolve) => setImmediate(resolve))
        continue
      }
      if (options.signal?.aborted === true || folders >= maxFolders) {
        complete = false
        return
      }
      const relative = queue[next++] as string
      folders += 1
      busy += 1
      try {
        const read = await openFolder(folder, relative, method, options.visit === undefined ? undefined : (handle) => options.visit?.(relative, handle))
        if (read === 'gone') continue
        if (read === 'unreadable') {
          unreadable.push(relative)
          continue
        }
        try {
          if (read.opened) opened.push(relative)
          const at = (name: string): string => (read.handle === undefined ? join(folder, relative, name) : insideHeld(read.handle, name))
          /**
           * An entry's Stats, looked up through the held folder: one made unsearchable since it was read (a command's
           * `chmod 600`) is given back u+rx through what is held, and looked up again; if it cannot be, the folder is
           * said to be unreadable rather than its `.git` passed over.
           */
          const lstatAt = async (name: string): Promise<Stats | undefined> => {
            try {
              return await lstat(at(name))
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EACCES' || read.handle === undefined) return undefined
            }
            try {
              const mode = (await read.handle.stat()).mode & 0o7777
              if ((mode & 0o500) !== 0o500) {
                await read.handle.chmod(mode | 0o500)
                if (!opened.includes(relative)) opened.push(relative)
              }
              return await lstat(at(name))
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !unreadable.includes(relative)) unreadable.push(relative)
              return undefined
            }
          }
          if (looksLikeGitDir(read.entries.map((entry) => entry.name))) {
            const head = read.entries.find((entry) => entry.name.toLowerCase() === 'head')
            const headStats = head === undefined ? undefined : await lstatAt(head.name)
            if (head !== undefined && headStats !== undefined) {
              gitdirs.set(relative, await identityOf(at(head.name), headStats))
              stats.set(relative, headStats)
            }
          }
          for (const entry of read.entries) {
            const child = relative === '' ? entry.name : `${relative}/${entry.name}`
            if (isGitName(entry.name)) {
              const entryStats = await lstatAt(entry.name)
              if (entryStats !== undefined) {
                gits.set(child, await identityOf(at(entry.name), entryStats))
                stats.set(child, entryStats)
              }
            } else if (entry.isDirectory()) {
              if (options.skip !== undefined && entry.name.includes(QUARANTINE_MARK)) {
                const childStats = await lstatAt(entry.name)
                if (childStats !== undefined && options.skip(await keyAt(at(entry.name), childStats))) continue
              }
              queue.push(child)
            }
          }
        } finally {
          await read.handle?.close().catch(() => undefined)
        }
      } finally {
        busy -= 1
      }
    }
  }
  // A few folders at a time: a large tree is read in parallel, the shallowest first (the queue is read in order).
  await Promise.all(Array.from({ length: 8 }, worker))
  return { gits, gitdirs, stats, opened, unreadable, folders, complete }
}

// --- Moving aside ---

/** What became of an entry to move aside. */
export type QuarantineOutcome =
  /**
   * Moved aside, to `movedTo` (relative to the project, in the same folder as it was). `notInert`: a folder to be made
   * inert whose HEAD could not be renamed (Windows: something open in it): still a git directory under its new name.
   * `unconfirmed` (POSIX): what is at the new name could not be looked at after the rename, so it is not known to be
   * what was looked at (`key` is that one's): not to be taken for the guard's own.
   */
  | { readonly outcome: 'moved'; readonly movedTo: string; readonly identity: string; readonly key: string; readonly stats: EntryStats; readonly notInert?: true; readonly unconfirmed?: true }
  /** Not there any more (or a folder on its way is no longer a folder): nothing to move. */
  | { readonly outcome: 'gone' }
  /** There, and as `keep` says it may be: left as it is. */
  | { readonly outcome: 'kept'; readonly identity: string; readonly stats: EntryStats }
  /**
   * There, and not moved: this system has no safe way to, the move failed, or `keep` said `left`. `transient`: it failed
   * for something that may pass (Windows: a file open in it, a folder on the way open for removal), worth trying again.
   */
  | { readonly outcome: 'left'; readonly identity: string | undefined; readonly why: string; readonly transient?: true }

/** Why nothing is moved on a system without /proc/self/fd. */
export const NO_SAFE_MOVE = 'there is no safe way on this system yet to move it without following a link a command could put on its way'

/** What a moved-aside `.git` folder holds, beside what it held, so that whoever finds it knows what it is. */
export const QUARANTINE_README = 'FIELDBOOK-README.txt'

export interface MoveOptions {
  readonly method?: NoFollowMethod
  readonly now?: Date
  /**
   * Once moved, a folder is made inert: its HEAD (if any) is moved aside inside it too, so that git does not take the
   * folder for a git directory, and a note says what it is.
   */
  readonly inert?: boolean
}

/** Whether to move what is there: `true` to keep it, `false` to move it, or a reason to leave it (and say so). */
export type KeepVerdict = boolean | { readonly leave: string }

/** What kind of entry was looked at (Node's Stats, or one made of a held folder's fstatat). */
export type EntryStats = Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink'>

/** Decides on what is there, from its identity. */
export type Keep = (identity: string, stats: EntryStats) => KeepVerdict | Promise<KeepVerdict>

/**
 * Move the entry at `relative` aside, unless `keep` says to keep or leave it. Every folder on the way is opened inside
 * the one before it, never through a link (O_NOFOLLOW): a folder on the way swapped for a link makes it stop, with
 * nothing moved. A folder on the way its owner may not search is given back u+rx; the folder the entry is in, which its
 * owner may not write in, is given u+w for the move, and its mode as it was after.
 * @param folder - the project's real path.
 */
export async function moveAside(folder: string, relative: string, keep: Keep, { method = noFollowMethod(), now = new Date(), inert = false }: MoveOptions = {}): Promise<QuarantineOutcome> {
  const parts = relative.split('/')
  const name = parts.pop() ?? ''
  if (name === '' || parts.some((part) => part === '' || part === '.' || part === '..')) return { outcome: 'gone' }
  if (method.kind === 'nt' || method.kind === 'at') return moveAsideHeld(method.files, folder, parts, name, keep, now, inert)
  if (method.kind !== 'proc') {
    const path = join(folder, relative)
    const stats = await lstat(path).catch(() => undefined)
    if (stats === undefined) return { outcome: 'gone' }
    const identity = await identityOf(path, stats)
    const verdict = await keep(identity, stats)
    if (verdict === true) return { outcome: 'kept', identity, stats }
    return { outcome: 'left', identity, why: verdict === false ? NO_SAFE_MOVE : verdict.leave }
  }
  const held: FileHandle[] = []
  try {
    const top = await openHeld(folder)
    if (top === undefined) return { outcome: 'gone' }
    held.push(top)
    for (const part of parts) {
      const next = await openHeld(insideHeld(held.at(-1) as FileHandle, part))
      if (next === undefined) return { outcome: 'gone' }
      held.push(next)
    }
    const parent = held.at(-1) as FileHandle
    const path = insideHeld(parent, name)
    const stats = await lstat(path).catch(() => undefined)
    if (stats === undefined) return { outcome: 'gone' }
    const identity = await identityOf(path, stats)
    const verdict = await keep(identity, stats)
    if (verdict === true) return { outcome: 'kept', identity, stats }
    if (verdict !== false) return { outcome: 'left', identity, why: verdict.leave }
    const aside = quarantineName(now, name)
    const moved = await renameIn(parent, name, aside)
    if (moved !== true) return moved === 'gone' ? { outcome: 'gone' } : { outcome: 'left', identity, why: moved }
    if (inert && stats.isDirectory()) await makeInert(insideHeld(parent, aside), now)
    return { outcome: 'moved', movedTo: [...parts, aside].join('/'), identity, key: folderKey(stats), stats }
  } finally {
    for (const handle of held.reverse()) await handle.close().catch(() => undefined)
  }
}

/**
 * How many times a rename refused because something is open in what is moved is tried at once (Windows), 50 ms apart:
 * briefly, as the guard's looks wait in one line; the guard tries again later, less and less often.
 */
const HELD_RENAME_TRIES = 3

/**
 * How many times what is at a name is looked at again when it was another entry by the time it was renamed (POSIX: a
 * command swapped it between the look and the rename), before the guard is told to look again later.
 */
const SWAPPED_TRIES = 3

/**
 * moveAside through a system's handle-relative calls (held/): every folder on the way opened in the one before it,
 * never through a link or a junction, and held while the entry is looked at and renamed in the last of them.
 *
 * Windows (`nt`): a held folder cannot be renamed or removed by anyone meanwhile (it is held without sharing delete),
 * so the entry's path names the very entry in the folder held, and it is looked at by that path.
 *
 * POSIX (`at`, macOS's): a held folder can still be renamed, so a path may lead elsewhere by then. The entry is looked
 * at in the held folder itself (fstatat, a file read through openat, a link read by readlinkat), and the rename checked
 * after: what is at the new name must be what was looked at (a command may have put another entry at the name in
 * between; that one is put back and looked at in turn). A folder on the way its owner may not read or search is given
 * back u+rx, and the folder the entry is in, which its owner may not write in, u+wx for the move and its mode after,
 * each by fchmodat/fchmod relative to what is held: as moveAside's Linux way does.
 */
async function moveAsideHeld(files: HeldFiles, folder: string, parts: readonly string[], name: string, keep: Keep, now: Date, inert: boolean): Promise<QuarantineOutcome> {
  const posix = files.system !== 'win32'
  const held: HeldHandle[] = []
  try {
    try {
      held.push(posix ? openTopGivingBack(files, folder) : files.openTop(folder))
      for (const part of parts) held.push(posix ? openGivingBack(files, held.at(-1) as HeldHandle, part) : files.openFolder(held.at(-1) as HeldHandle, part))
    } catch (error) {
      const code = codeOf(error)
      // Gone, or a folder on the way is a link or a junction now: nothing of the project's to move there.
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR' || code === 'EINVAL') return { outcome: 'gone' }
      // POSIX: not even its owner may open it, with u+rx given back (a file system that refuses modes): said once.
      if (posix) return { outcome: 'left', identity: undefined, why: `It could not be moved: a folder on its way could not be opened (${code ?? 'error'}).` }
      // Held by another program in a way that keeps it from being held (on Windows, open for removal): said, and tried
      // again while the folder is watched, never taken for gone.
      return { outcome: 'left', identity: undefined, why: `It could not be moved: a folder on its way could not be opened (${code ?? 'error'}). Fieldbook tries again while it watches the folder.`, transient: true }
    }
    const parent = held.at(-1) as HeldHandle
    if (posix) return await moveInHeld(files, parent, folder, parts, name, keep, now, inert)
    const path = join(folder, ...parts, name)
    const stats = await lstat(path).catch(() => undefined)
    if (stats === undefined) return { outcome: 'gone' }
    const identity = await identityOf(path, stats)
    const verdict = await keep(identity, stats)
    if (verdict === true) return { outcome: 'kept', identity, stats }
    if (verdict !== false) return { outcome: 'left', identity, why: verdict.leave }
    const aside = quarantineName(now, name)
    const moved = await renameHeld(files, parent, name, aside)
    if (moved !== true) return moved === 'gone' ? { outcome: 'gone' } : { outcome: 'left', identity, why: moved.why, ...(moved.transient ? { transient: true as const } : {}) }
    const key = await keyAt(join(folder, ...parts, aside), stats)
    const madeInert = inert && stats.isDirectory() ? await makeInertHeld(files, parent, aside, join(folder, ...parts, aside), now) : true
    return { outcome: 'moved', movedTo: [...parts, aside].join('/'), identity, key, stats, ...(madeInert ? {} : { notInert: true }) }
  } finally {
    closeEvery(held.reverse())
  }
}

/** The POSIX calls moving needs (held.ts): an `at` method without them is a mistake, never a path lookup instead. */
function posixCalls(files: HeldFiles): Required<Pick<HeldFiles, 'status' | 'statusOf' | 'readLink' | 'setMode' | 'setModeOf'>> {
  const { status, statusOf, readLink, setMode, setModeOf } = files
  if (status === undefined || statusOf === undefined || readLink === undefined || setMode === undefined || setModeOf === undefined) throw new Error(`the ${files.system} method has no calls to look at an entry in a held folder`)
  return { status: status.bind(files), statusOf: statusOf.bind(files), readLink: readLink.bind(files), setMode: setMode.bind(files), setModeOf: setModeOf.bind(files) }
}

/** What is at `name` in a held folder, or `undefined` when nothing is. */
function statusIn(files: HeldFiles, parent: HeldHandle, name: string): EntryStatus | undefined {
  try {
    return posixCalls(files).status(parent, name)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

/** An EntryStatus as the kind of entry it is. */
function statsOf(status: EntryStatus): EntryStats {
  return { isDirectory: () => status.kind === 'folder', isFile: () => status.kind === 'file', isSymbolicLink: () => status.kind === 'link' }
}

/** The same entry: device and inode. */
function sameEntry(a: EntryStatus, b: EntryStatus): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/** `dev:ino`, as folderKey has it from Node's Stats of the same entry. */
function keyOfStatus(status: EntryStatus): string {
  return `${Number(status.dev)}:${Number(status.ino)}`
}

/**
 * identityOf for `name` in a held folder (POSIX), from what fstatat found there: the same string identityOf makes of
 * the same entry by its path, so that what a reading by path knows is recognised here. A file is opened in the held
 * folder (O_NOFOLLOW, O_NONBLOCK) and must be the entry looked at.
 */
export async function identityInHeld(files: HeldFiles, parent: HeldHandle, name: string, status: EntryStatus): Promise<string> {
  const calls = posixCalls(files)
  const base = keyOfStatus(status)
  if (status.kind === 'folder') return `folder ${base}`
  if (status.kind === 'link') {
    let target = '?'
    try {
      target = calls.readLink(parent, name)
    } catch {
      // as identityOf: a link that cannot be read
    }
    return `link ${base} ${target}`
  }
  if (status.kind !== 'file') return `other ${base}`
  let file: HeldHandle | undefined
  try {
    file = files.openToRead(parent, name)
    const opened = calls.statusOf(file)
    if (opened.kind !== 'file' || !sameEntry(opened, status)) return `changed ${base}`
    const bytes = Buffer.alloc(Math.min(FILE_BYTES, opened.size))
    const bytesRead = bytes.length === 0 ? 0 : await files.read(file, bytes, 0, bytes.length, 0)
    return `file ${base} ${opened.size} ${createHash('sha256').update(bytes.subarray(0, bytesRead)).digest('hex')}`
  } catch {
    return `file ${base} ? ${status.size} ${status.mtimeMs} ${status.mode}`
  } finally {
    file?.close()
  }
}

/**
 * Open the folder `name` of a held one (POSIX). One its owner may not read is given back u+rx by its name in the held
 * folder (fchmodat, never through a link) and opened again, kept only if it is the folder given back; one opened that
 * its owner may not search is given back u+rx by its descriptor. The bits given stay: taking them away again would
 * hide what is in it again (as moveAside's Linux way, openHeld).
 */
function openGivingBack(files: HeldFiles, above: HeldHandle, name: string, given?: Given): HeldHandle {
  const calls = posixCalls(files)
  let handle: HeldHandle
  try {
    handle = files.openFolder(above, name)
  } catch (error) {
    if (codeOf(error) !== 'EACCES') throw error
    const status = calls.status(above, name)
    if (status.kind !== 'folder') throw error
    // By its name (a folder its owner may not read cannot be opened to fchmod it on macOS), never through a link; then
    // looked at again. Another entry put at the name between the two calls (a command's swap) may have been given its
    // owner's u+rx: its mode before cannot be told any more, so it is not undone (bits on the person's own entry, which a
    // command running as the person could give it itself), but nothing is opened through it.
    calls.setMode(above, name, (status.mode & 0o7777) | 0o500)
    if (given !== undefined) given.changed = true
    if (!sameEntry(calls.status(above, name), status)) throw heldError('ENOENT', `${name} is another folder now`)
    handle = files.openFolder(above, name)
    let same: boolean
    try {
      same = sameEntry(calls.statusOf(handle), status)
    } catch (statusError) {
      handle.close()
      throw statusError
    }
    if (!same) {
      handle.close()
      throw heldError('ENOENT', `${name} is another folder now`)
    }
    return handle
  }
  giveSearch(files, handle, given)
  return handle
}

/** The project's folder itself, held (POSIX); one its owner may not read is given back u+rx through the folder above. */
function openTopGivingBack(files: HeldFiles, folder: string, given?: Given): HeldHandle {
  let top: HeldHandle
  try {
    top = files.openTop(folder)
  } catch (error) {
    if (codeOf(error) !== 'EACCES' || folder === dirname(folder)) throw error
    const above = files.openTop(dirname(folder))
    try {
      return openGivingBack(files, above, basename(folder), given)
    } finally {
      above.close()
    }
  }
  giveSearch(files, top, given)
  return top
}

/** A held folder its owner may not search given back u+rx (fchmod). */
function giveSearch(files: HeldFiles, folder: HeldHandle, given?: Given): void {
  try {
    const calls = posixCalls(files)
    const status = calls.statusOf(folder)
    if ((status.mode & 0o500) !== 0o500) {
      calls.setModeOf(folder, (status.mode & 0o7777) | 0o500)
      if (given !== undefined) given.changed = true
    }
  } catch {
    // Opened all the same: what cannot be searched in it fails as it comes.
  }
}

/**
 * The POSIX move in a held folder: the entry looked at there, `keep` asked, renamed to a new name that nothing has, and
 * what is at that name then checked to be what was looked at (else put back and looked at again).
 */
async function moveInHeld(files: HeldFiles, parent: HeldHandle, folder: string, parts: readonly string[], name: string, keep: Keep, now: Date, inert: boolean): Promise<QuarantineOutcome> {
  for (let attempt = 1; ; attempt += 1) {
    let status: EntryStatus | undefined
    try {
      status = statusIn(files, parent, name)
    } catch (error) {
      return { outcome: 'left', identity: undefined, why: `It could not be looked at: ${error instanceof Error ? error.message : String(error)}.` }
    }
    if (status === undefined) return { outcome: 'gone' }
    let identity = await identityInHeld(files, parent, name, status)
    const verdict = await keep(identity, statsOf(status))
    if (verdict === true) return { outcome: 'kept', identity, stats: statsOf(status) }
    if (verdict !== false) return { outcome: 'left', identity, why: verdict.leave }
    const aside = quarantineName(now, name)
    const moved = await renameHeld(files, parent, name, aside)
    if (moved !== true) return moved === 'gone' ? { outcome: 'gone' } : { outcome: 'left', identity, why: moved.why, ...(moved.transient ? { transient: true as const } : {}) }
    const movedTo = [...parts, aside].join('/')
    const makeInert = async (kind: EntryStatus['kind']): Promise<boolean> => (inert && kind === 'folder' ? makeInertHeld(files, parent, aside, join(folder, ...parts, aside), now) : true)
    let after: EntryStatus | undefined
    try {
      after = afterRename(files, parent, aside)
    } catch {
      // What was moved cannot be looked at (a command took search away from the folder, and it could not be given
      // back): moved all the same, as what was looked at, but not confirmed so: not taken for the guard's own.
      const madeInert = await makeInert(status.kind)
      return { outcome: 'moved', movedTo, identity, key: keyOfStatus(status), stats: statsOf(status), unconfirmed: true, ...(madeInert ? {} : { notInert: true }) }
    }
    if (after === undefined) {
      // Nothing at the new name: a command moved what was renamed away again at once. Whatever is at the name now is
      // looked at anew (nothing there: gone, and the watch sees where it went).
      if (attempt < SWAPPED_TRIES) continue
      return { outcome: 'left', identity, why: 'It changed each time it was about to be moved. Fieldbook tries again while it watches the folder.', transient: true }
    }
    if (!sameEntry(after, status)) {
      // Another entry than the one looked at was at the name as it was renamed: what `keep` said was not about it. Put
      // back (never replacing: only something at the name again keeps it aside) and looked at in turn.
      const back = renameGivingBack(files, parent, aside, name)
      if (back === true || back === 'gone') {
        if (attempt < SWAPPED_TRIES) continue
        return { outcome: 'left', identity, why: 'It changed each time it was about to be moved. Fieldbook tries again while it watches the folder.', transient: true }
      }
      if (back.code !== 'EEXIST') return { outcome: 'left', identity, why: `It changed as it was moved, and could not be put back to be looked at: ${back.why}`, transient: true }
      // Something is at the name again: the one moved stays aside, as what it is.
      status = after
      identity = await identityInHeld(files, parent, aside, after)
    }
    const madeInert = await makeInert(status.kind)
    return { outcome: 'moved', movedTo, identity, key: keyOfStatus(status), stats: statsOf(status), ...(madeInert ? {} : { notInert: true }) }
  }
}

/**
 * What is at the new name after a rename (POSIX); a held folder a command took search away from meanwhile is given it
 * back once (fchmod) to look.
 */
function afterRename(files: HeldFiles, parent: HeldHandle, aside: string): EntryStatus | undefined {
  try {
    return statusIn(files, parent, aside)
  } catch (error) {
    if (codeOf(error) !== 'EACCES') throw error
    giveSearch(files, parent)
    return statusIn(files, parent, aside)
  }
}

/**
 * Rename `from` to `to` in a held folder. Windows refuses to rename a folder while a file in it is open (a command's
 * git still writing there): tried a few times at once, then said to be worth trying again later. POSIX: a folder its
 * owner may not write in (a command's `chmod 555`) is given u+wx for the rename, and its mode as it was after, through
 * its descriptor (fchmod), as moveAside's Linux way does.
 * @returns true, `gone`, or why it failed.
 */
async function renameHeld(files: HeldFiles, parent: HeldHandle, from: string, to: string): Promise<true | 'gone' | { readonly why: string; readonly transient: boolean }> {
  if (files.system !== 'win32') return renameGivingBack(files, parent, from, to)
  for (let attempt = 1; ; attempt += 1) {
    try {
      files.rename(parent, from, to)
      return true
    } catch (error) {
      const code = codeOf(error)
      if (code === 'ENOENT') return 'gone'
      const busy = code === 'EACCES' || code === 'EBUSY'
      if (busy && attempt < HELD_RENAME_TRIES) {
        await sleep(50)
        continue
      }
      return busy
        ? { why: `It could not be moved: another program may have a file in it open (${code}). Fieldbook tries again while it watches the folder.`, transient: true }
        : { why: `It could not be moved: ${error instanceof Error ? error.message : String(error)}.`, transient: false }
    }
  }
}

/**
 * renameHeld on POSIX: u+wx given to the held folder where the rename is refused, its mode put back after; and where
 * that is not enough, a folder moved that its owner may not write in given u+w for the move, its mode put back after.
 * macOS 15 refuses to rename such a folder even within the folder it is in (to rewrite its `..`, as a move to another
 * folder needs on every system); macOS 26 and Linux do not.
 */
function renameGivingBack(files: HeldFiles, parent: HeldHandle, from: string, to: string): true | 'gone' | { readonly why: string; readonly transient: boolean; readonly code?: string } {
  const calls = posixCalls(files)
  const attempt = (): true | 'gone' | Error => {
    try {
      files.rename(parent, from, to)
      return true
    } catch (error) {
      return codeOf(error) === 'ENOENT' ? 'gone' : error instanceof Error ? error : new Error(String(error))
    }
  }
  const failed = (error: Error): { readonly why: string; readonly transient: boolean; readonly code?: string } => ({ why: `It could not be moved: ${error.message}.`, transient: false, ...(codeOf(error) === undefined ? {} : { code: codeOf(error) }) })
  const first = attempt()
  if (first === true || first === 'gone') return first
  if (codeOf(first) !== 'EACCES' && codeOf(first) !== 'EPERM') return failed(first)
  let mode: number
  try {
    mode = calls.statusOf(parent).mode & 0o7777
    calls.setModeOf(parent, mode | 0o300)
  } catch {
    return { why: 'It could not be moved: no permission.', transient: false }
  }
  try {
    const second = attempt()
    if (second === true || second === 'gone') return second
    if (codeOf(second) !== 'EACCES' && codeOf(second) !== 'EPERM') return failed(second)
    const third = renameFolderGivingBack(files, parent, from, to, attempt)
    return third === true || third === 'gone' ? third : failed(third ?? second)
  } finally {
    try {
      calls.setModeOf(parent, mode)
    } catch {
      // As moveAside's Linux way: the folder keeps the bits given, which only its owner has.
    }
  }
}

/**
 * The rename tried again with `from`, a folder its owner may not write in, given u+w (fchmodat in the held folder,
 * never through a link), and its mode put back after: on the folder at `to` once moved, where it is still the one given
 * u+w, or at `from` when the move failed.
 * @returns the rename's outcome, or `undefined` when `from` is no such folder, or its mode cannot be given.
 */
function renameFolderGivingBack(files: HeldFiles, parent: HeldHandle, from: string, to: string, attempt: () => true | 'gone' | Error): true | 'gone' | Error | undefined {
  const calls = posixCalls(files)
  let looked: EntryStatus | undefined
  try {
    looked = statusIn(files, parent, from)
    if (looked === undefined || looked.kind !== 'folder' || (looked.mode & 0o200) !== 0) return undefined
    // Looked at, then given u+w by its name: the same window openGivingBack accepts (another entry put at the name
    // between the two gains at most u+w, its owner's own bit, on an entry of the project).
    calls.setMode(parent, from, (looked.mode & 0o7777) | 0o200)
  } catch {
    return undefined
  }
  const outcome = attempt()
  const at = outcome === true ? to : from
  try {
    const now = statusIn(files, parent, at)
    if (now !== undefined && sameEntry(now, looked)) calls.setMode(parent, at, looked.mode & 0o7777)
  } catch {
    // The folder keeps u+w, which only its owner has, as the folders on the way keep u+rx.
  }
  return outcome
}

/**
 * makeInert through held folders: the moved folder opened in the held one, its HEAD renamed, the note written. Its
 * names are read by its path; on POSIX (where that path may lead elsewhere) a HEAD still in the held folder after is
 * renamed too, and none must be left there.
 * @returns whether no HEAD is left in it (false when one could not be renamed, or the folder not opened).
 */
async function makeInertHeld(files: HeldFiles, parent: HeldHandle, aside: string, path: string, now: Date): Promise<boolean> {
  const posix = files.system !== 'win32'
  let folder: HeldHandle
  try {
    folder = posix ? openGivingBack(files, parent, aside) : files.openFolder(parent, aside)
  } catch {
    return false
  }
  let inert = true
  try {
    const names = await readdir(path).catch(() => [] as string[])
    for (const name of names) if (name.toLowerCase() === 'head' && (await renameHeld(files, folder, name, quarantineName(now, name))) !== true) inert = false
    if (posix) {
      try {
        if (statusIn(files, folder, 'HEAD') !== undefined && (await renameHeld(files, folder, 'HEAD', quarantineName(now, 'HEAD'))) !== true) inert = false
        if (statusIn(files, folder, 'HEAD') !== undefined) inert = false
      } catch {
        inert = false
      }
    }
    try {
      files.writeReplacing(folder, QUARANTINE_README, `${QUARANTINE_README}${QUARANTINE_MARK}${randomBytes(4).toString('hex')}`, Buffer.from(README), 0o644)
    } catch {
      // The note is a courtesy: the folder is inert without it.
    }
  } finally {
    folder.close()
  }
  return inert
}

/**
 * Open a folder to hold, by a path that is a held folder's name for it (never through a link); one its owner may not
 * read or search is given back u+rx.
 */
async function openHeld(path: string): Promise<FileHandle | undefined> {
  try {
    const handle = await open(path, NOFOLLOW_DIRECTORY)
    const stats = await handle.stat().catch(() => undefined)
    if (stats !== undefined && (stats.mode & 0o100) === 0) await handle.chmod((stats.mode & 0o7777) | 0o500).catch(() => undefined)
    return handle
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') return undefined
    let pathHandle: FileHandle | undefined
    try {
      pathHandle = await open(path, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const stats = await stat(insideHeld(pathHandle))
      await chmod(insideHeld(pathHandle), (stats.mode & 0o7777) | 0o500)
      // By the same name in the held parent (a /proc/self/fd name is itself a link, which O_NOFOLLOW refuses).
      const handle = await open(path, NOFOLLOW_DIRECTORY)
      if (folderKey(await handle.stat()) !== folderKey(stats)) {
        await handle.close()
        return undefined
      }
      return handle
    } catch {
      return undefined
    } finally {
      await pathHandle?.close().catch(() => undefined)
    }
  }
}

/**
 * Rename `from` to `to` in a folder held open. Where its owner may not write in it (a command's `chmod 555`), it is
 * given u+wx for the rename, and its mode as it was after.
 * @returns true, `gone`, or why it failed.
 */
async function renameIn(parent: FileHandle, from: string, to: string): Promise<true | 'gone' | string> {
  const attempt = async (): Promise<true | 'gone' | NodeJS.ErrnoException> => {
    try {
      await rename(insideHeld(parent, from), insideHeld(parent, to))
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : (error as NodeJS.ErrnoException)
    }
  }
  const first = await attempt()
  if (first === true || first === 'gone') return first
  if (first.code !== 'EACCES' && first.code !== 'EPERM') return `It could not be moved: ${first.message}.`
  let mode: number
  try {
    mode = (await parent.stat()).mode & 0o7777
    await parent.chmod(mode | 0o300)
  } catch {
    return 'It could not be moved: no permission.'
  }
  try {
    const second = await attempt()
    return second === true || second === 'gone' ? second : `It could not be moved: ${second.message}.`
  } finally {
    await parent.chmod(mode).catch(() => undefined)
  }
}

/** A moved-aside folder, made one git does not take for a repository, with a note of what it is. */
async function makeInert(path: string, now: Date): Promise<void> {
  const folder = await openHeld(path)
  if (folder === undefined) return
  try {
    const names = await readdir(insideHeld(folder)).catch(() => [] as string[])
    for (const name of names) if (name.toLowerCase() === 'head') await renameIn(folder, name, quarantineName(now, name))
    await writeFile(insideHeld(folder, QUARANTINE_README), README, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode: 0o644 }).catch(() => undefined)
  } finally {
    await folder.close().catch(() => undefined)
  }
}

const README = `Fieldbook moved this folder aside: it appeared while the agent worked in the project, as a .git or as a
folder git would take for a repository, and a repository's settings can make your git, and VS Code's git
extension, run a program outside the agent's sandbox. Its HEAD was renamed too (HEAD.fieldbook-quarantine-...), so
that git does not take this folder for a repository.

To keep it: read its config file and its hooks folder first. Then rename HEAD.fieldbook-quarantine-... back to HEAD,
delete this file, and rename the folder back to .git.
`

// --- Watching a project ---

/**
 * What a changed path (relative, `/` or the system's separator) is to the watch: in or of a `.git` (`{git:
 * 'docs/.git'}` for `docs/.git/config`), or one of the names that make its folder a git directory (`{gitdir: 'docs'}`
 * for `docs/HEAD`); `undefined` for anything else.
 */
export function changeOf(path: string): { readonly git: string } | { readonly gitdir: string } | undefined {
  const parts = path.split(/[\\/]/)
  const at = parts.findIndex(isGitName)
  if (at >= 0) return { git: parts.slice(0, at + 1).join('/') }
  const last = parts.at(-1) ?? ''
  if (isGitDirName(last)) return { gitdir: parts.slice(0, -1).join('/') }
  return undefined
}

/**
 * The most folders watched at once, by every watch together. Measured on Linux with Node 24: each costs the supervisor
 * about 2.5 KB, and 50,000 folders are read and watched in about 2 s; and each is one of the person's inotify watches,
 * which VS Code's own file watcher needs too.
 */
export const MAX_WATCHED_FOLDERS = 30_000

/**
 * How many folders may be watched here, by every watch together: MAX_WATCHED_FOLDERS, and at most a quarter of the
 * person's inotify watches (fs.inotify.max_user_watches: 8,192 on older kernels).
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

/** The folders every watch may watch together, and how many they do. */
export class WatchBudget {
  used = 0
  readonly max: number
  constructor(max: number = watchBudget()) {
    this.max = max
  }
}

/** Why a watch does not watch every folder. */
export type Degraded = { readonly reason: 'budget'; readonly max: number } | { readonly reason: 'system'; readonly code: string }

export interface NestedGitWatchHandlers {
  /** An entry named `.git` at `relative` came, changed or went: whoever is told looks at what is there now. */
  readonly found: (relative: string) => void
  /** One of the names that make a folder a git directory came, changed or went in the folder `relative`. */
  readonly gitdir: (relative: string) => void
  /** A file of a repository watched with watchRepo changed: `relative` is the repository's folder. */
  readonly repo?: (relative: string) => void
  /** Some folders are not watched (`why`), or every folder is again (`undefined`): said when that changes. */
  readonly degraded: (why: Degraded | undefined) => void
  /** A folder that was not readable, given back u+rx (`opened`), or still not readable. */
  readonly unreadable?: (relative: string, opened: boolean) => void
  /** The system's watch of the whole tree lost changes (Windows' buffer ran over): the folder is to be read through. */
  readonly lost?: () => void
}

interface Watched {
  readonly watcher: FSWatcher
}

export interface NestedGitWatchOptions {
  /** The folders every watch may watch, together. */
  readonly budget?: WatchBudget
  /**
   * The system's own watch of the whole tree, rather than one per folder: macOS's (FSEvents), by default there.
   * Linux has none (Node's watches every folder itself, and every link's target with it).
   */
  readonly recursive?: boolean
  readonly method?: NoFollowMethod
  /** Folders not to go into, by `dev:ino`: those the guard moved aside itself. */
  readonly skip?: (key: string) => boolean
}

/**
 * Watches every folder of a project, each by itself, held open while its watch is made. A folder that comes, or
 * comes again under a name watched before (the same inode may be another folder now), is watched anew, then read (so
 * that what came into it before its watch is seen too); one that goes is let go, with every folder inside it. No `.git`
 * and no folder the guard moved aside is watched or read, and no link is followed.
 */
export class NestedGitWatch {
  readonly #folder: string
  readonly #handlers: NestedGitWatchHandlers
  readonly #budget: WatchBudget
  readonly #recursive: boolean
  readonly #method: NoFollowMethod
  readonly #skip: ((key: string) => boolean) | undefined
  /** The system's watch of the whole tree, where it has one that costs no watch per folder (macOS). */
  #tree: FSWatcher | undefined
  /** By path relative to the project, `''` for the top. */
  readonly #watched = new Map<string, Watched>()
  /** Repositories' folders watched for their files (watchRepo): the folder, and its hooks folder. */
  readonly #repos = new Map<string, Watched[]>()
  /** With the system's watch of the whole tree: the repositories whose files are watched, by relative path. */
  readonly #treeRepos = new Set<string>()
  /** With the system's watch of the whole tree: the folders that came, to read through, one after the other. */
  readonly #treeDue = new Set<string>()
  #treeWork: Promise<void> = Promise.resolve()
  /** Why some folders went unwatched, since the last sweep began. */
  #degraded: Degraded | undefined
  /** What the handler was last told. */
  #told: Degraded | undefined
  #closed = false

  constructor(folder: string, handlers: NestedGitWatchHandlers, options: NestedGitWatchOptions = {}) {
    this.#folder = folder
    this.#handlers = handlers
    this.#budget = options.budget ?? new WatchBudget()
    this.#recursive = options.recursive ?? (process.platform === 'darwin' || process.platform === 'win32')
    this.#method = options.method ?? noFollowMethod()
    this.#skip = options.skip
  }

  /** How many folders this watch watches now. */
  get size(): number {
    let size = this.#watched.size
    for (const list of this.#repos.values()) size += list.length
    return size
  }

  /** Why some folders are not watched, while they are not. */
  get degraded(): Degraded | undefined {
    return this.#told
  }

  /**
   * Watch the project, every folder of it, and read each.
   * @returns what the reading found as each folder was watched: what the watch began with. What comes into a folder
   * already watched is reported instead.
   */
  async start(): Promise<FolderReading> {
    if (this.#recursive) this.#startTree()
    return this.sweep()
  }

  /**
   * Read the project through again, watching every folder not watched yet (within the budget): what the watch could
   * not watch before, or missed, is found. Whether some folders are still not watched is said, when that changed.
   */
  async sweep(): Promise<FolderReading> {
    this.#degraded = undefined
    const reading = await readFolders(this.#folder, {
      method: this.#method,
      ...(this.#skip === undefined ? {} : { skip: this.#skip }),
      visit: (relative, handle) => (!this.#recursive && !this.#watched.has(relative) ? this.#watch(relative, handle) : undefined),
    })
    for (const relative of reading.opened) this.#handlers.unreadable?.(relative, true)
    for (const relative of reading.unreadable) this.#handlers.unreadable?.(relative, false)
    this.#tell()
    return reading
  }

  close(): void {
    const size = this.size
    this.#closed = true
    for (const { watcher } of this.#watched.values()) watcher.close()
    this.#watched.clear()
    for (const list of this.#repos.values()) for (const { watcher } of list) watcher.close()
    this.#repos.clear()
    this.#treeRepos.clear()
    this.#treeDue.clear()
    this.#release(size)
    this.#tree?.close()
    this.#tree = undefined
  }

  #release(count: number): void {
    this.#budget.used = Math.max(0, this.#budget.used - count)
  }

  /**
   * Watch a repository nested in the project (the folder `relative`, a `.git` or one shaped like one) for the files git
   * runs or reads as settings: the folder itself, and its hooks folder. Changes go to `repo`.
   */
  async watchRepo(relative: string): Promise<void> {
    if (this.#closed) return
    if (this.#recursive) {
      this.#treeRepos.add(relative)
      return
    }
    if (this.#repos.has(relative)) return
    const list: Watched[] = []
    this.#repos.set(relative, list)
    for (const path of [relative, relative === '' ? 'hooks' : `${relative}/hooks`]) {
      const read = await openFolder(this.#folder, path, this.#method)
      if (typeof read === 'string') continue
      try {
        const watched = this.#make(read.handle, () => this.#handlers.repo?.(relative))
        if (watched !== undefined && this.#repos.get(relative) === list) list.push(watched)
        else watched?.watcher.close()
      } finally {
        await read.handle?.close().catch(() => undefined)
      }
    }
  }

  /** Stop watching a repository's files. */
  unwatchRepo(relative: string): void {
    this.#treeRepos.delete(relative)
    const list = this.#repos.get(relative)
    if (list === undefined) return
    for (const { watcher } of list) watcher.close()
    this.#release(list.length)
    this.#repos.delete(relative)
  }

  /** The system's own watch of the whole tree (macOS's FSEvents: one stream, however many folders). */
  #startTree(): void {
    try {
      this.#tree = watch(this.#folder, { persistent: false, recursive: true }, (event, name) => {
        if (this.#closed) return
        if (name === null || name === '') {
          // Windows says no name when its buffer of changes ran over: what changed is not known. (macOS may say none
          // for the folder itself: nothing to read through for that.)
          if (name === null && process.platform === 'win32') this.#handlers.lost?.()
          return
        }
        const path = name.split(/[\\/]/).join('/')
        const change = changeOf(path)
        if (change !== undefined) {
          if ('git' in change) this.#handlers.found(change.git)
          else this.#handlers.gitdir(change.gitdir)
          return
        }
        const repo = this.#treeRepoOf(path)
        if (repo !== undefined) this.#handlers.repo?.(repo)
        // Something came, went or was renamed: a folder that came is read through (it may have come whole, with a
        // repository in it, of which the watch says nothing more).
        if (event === 'rename') this.#treeLook(path)
      })
      this.#tree.on('error', () => undefined)
    } catch (error) {
      this.#degrade({ reason: 'system', code: (error as NodeJS.ErrnoException).code ?? 'error' })
      this.#tell()
    }
  }

  /** The repository (watchRepo) a changed path is one of the files of, if any. */
  #treeRepoOf(path: string): string | undefined {
    for (const repo of this.#treeRepos) {
      if (repo !== '' && !path.startsWith(`${repo}/`)) continue
      const first = (repo === '' ? path : path.slice(repo.length + 1)).split('/', 1)[0]?.toLowerCase() ?? ''
      if (first === 'hooks' || REPO_FILES.includes(first)) return repo
    }
    return undefined
  }

  /** With the system's watch of the whole tree: a path that came, read through if it is a folder, in turn. */
  #treeLook(path: string): void {
    if (this.#treeDue.has(path)) return
    this.#treeDue.add(path)
    this.#treeWork = this.#treeWork.then(async () => {
      this.#treeDue.delete(path)
      if (this.#closed) return
      const full = join(this.#folder, path)
      const stats = await lstat(full).catch(() => undefined)
      if (stats === undefined || !stats.isDirectory()) return
      // As readFolders: only a folder named like a quarantine can be one the guard moved aside.
      if (this.#skip !== undefined && (path.split('/').at(-1) ?? '').includes(QUARANTINE_MARK) && this.#skip(await keyAt(full, stats))) return
      await this.#addTree(path).catch(() => undefined)
    })
  }

  /** The folders that came are read through: for tests. */
  async settled(): Promise<void> {
    await this.#treeWork
  }

  /**
   * Watch a folder held open, before it is read, unless the budget is spent or the system refuses.
   * @returns how to let go of that watch (the folder was gone after all), if one was made.
   */
  #watch(relative: string, handle: FileHandle): (() => void) | undefined {
    const watched = this.#make(handle, (name) => this.#event(relative, name))
    if (watched === undefined) return undefined
    this.#watched.set(relative, watched)
    return () => {
      if (this.#watched.get(relative) !== watched) return
      watched.watcher.close()
      this.#watched.delete(relative)
      this.#release(1)
    }
  }

  /** A watch of a folder held open, by its descriptor: the very folder read, whatever its path leads to now. */
  #make(handle: FileHandle | undefined, onEvent: (name: string | null) => void): Watched | undefined {
    if (this.#closed || handle === undefined) return undefined
    if (this.#budget.used >= this.#budget.max) {
      this.#degrade({ reason: 'budget', max: this.#budget.max })
      return undefined
    }
    // An event of the folder itself comes named as the path it was watched by: the descriptor's number. It is passed on
    // all the same, as an entry of that name: one may be there (`F/20`, watched as descriptor 20), and a look finds
    // whether it is.
    try {
      const watcher = watch(insideHeld(handle), { persistent: false }, (_event, name) => onEvent(name))
      watcher.on('error', () => undefined)
      this.#budget.used += 1
      return { watcher }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'error'
      if (code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOMEM') this.#degrade({ reason: 'system', code })
      return undefined
    }
  }

  #degrade(why: Degraded): void {
    this.#degraded ??= why
    // Between sweeps (a folder that came, and could not be watched): said at once.
    if (this.#told === undefined) this.#tell()
  }

  #tell(): void {
    const now = this.#degraded
    if (JSON.stringify(now) === JSON.stringify(this.#told)) return
    this.#told = now
    this.#handlers.degraded(now)
  }

  /** A change in a watched folder, of the entry `name` (or of the folder itself, named as its descriptor: looked at as an entry of that name); `null` when none is said. */
  #event(relative: string, name: string | null): void {
    if (this.#closed || name === null || name === '') return
    const child = relative === '' ? name : `${relative}/${name}`
    if (isGitName(name)) {
      this.#handlers.found(child)
      return
    }
    if (isGitDirName(name)) this.#handlers.gitdir(relative)
    void this.#look(child)
  }

  /**
   * An entry that came, changed or went. A folder under that name is watched and read anew, whatever was watched under
   * it before; one gone is let go, with those inside it.
   */
  async #look(relative: string): Promise<void> {
    const stats = await lstat(join(this.#folder, relative)).catch(() => undefined)
    if (this.#closed) return
    if (this.#watched.has(relative) || this.#hasInside(relative)) this.#forget(relative)
    if (stats === undefined || !stats.isDirectory()) return
    if (this.#skip?.(await keyAt(join(this.#folder, relative), stats)) === true) return
    await this.#addTree(relative)
  }

  /** Watch and read a folder new here, and every folder in it, reporting each `.git` and git directory in them. */
  async #addTree(top: string): Promise<void> {
    const prefix = (relative: string): string => (relative === '' ? top : `${top}/${relative}`)
    const reading = await readFolders(join(this.#folder, top), {
      method: this.#method,
      skip: (key) => this.#skip?.(key) === true,
      visit: (relative, handle) => (!this.#recursive && !this.#watched.has(prefix(relative)) ? this.#watch(prefix(relative), handle) : undefined),
    })
    for (const relative of reading.gits.keys()) this.#handlers.found(prefix(relative))
    for (const relative of reading.gitdirs.keys()) this.#handlers.gitdir(prefix(relative))
    for (const relative of reading.opened) this.#handlers.unreadable?.(prefix(relative), true)
    for (const relative of reading.unreadable) this.#handlers.unreadable?.(prefix(relative), false)
  }

  #hasInside(relative: string): boolean {
    const prefix = `${relative}/`
    for (const key of this.#watched.keys()) if (key.startsWith(prefix)) return true
    return false
  }

  /** Stop watching a folder and every folder inside it (one the guard moved aside, say). */
  forget(relative: string): void {
    this.#forget(relative)
  }

  #forget(relative: string): void {
    const prefix = `${relative}/`
    let closed = 0
    for (const [key, { watcher }] of this.#watched) {
      if (key === relative || key.startsWith(prefix)) {
        watcher.close()
        this.#watched.delete(key)
        closed += 1
      }
    }
    this.#release(closed)
  }
}
