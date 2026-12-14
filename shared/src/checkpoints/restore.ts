// Undo's writes into the project (PLAN §4.6): as the person, outside the sandbox, so with care.
//
// - Only paths isSafeRelative accepts: inside the folder by their name, no `..`, never a `.git` part.
// - Every name is resolved once, and no link is followed. The folder is opened (O_DIRECTORY|O_NOFOLLOW), then each
//   folder on the way is opened the same way inside the one before it, through that folder's open descriptor
//   (`/proc/self/fd/<fd>/<name>`): a folder swapped for a link at any moment makes the open fail (ELOOP), and a folder
//   renamed elsewhere meanwhile is still the one held open, never a path string looked up again. What is done to the
//   file itself is done to its name inside the held folder: a new file made there exclusively (O_CREAT|O_EXCL|
//   O_NOFOLLOW), then renamed over the name, so a link that was there is replaced, not written through; a file to
//   remove is unlinked by its name (a link is removed, never what it leads to); a folder there is refused.
// - A folder emptied by a removal is removed too only when the turn proved it made it: it was not a folder of the
//   snapshot before the turn, and the file system says it was born after the turn began (a birth time equal to the
//   change time counts only on a file system seen to keep real ones: birth-times.ts). Never on an overlay file system
//   (a container's, a live system's): a folder of its lower layer is copied up, as new, the first time anything in it
//   changes, and so looks born in the turn though it was there before.
// - The supervisor refuses an undo while any session or background command runs in the folder, above it or inside it,
//   and asks again just before these writes (service.ts).
// On Linux through /proc/self/fd, as above; on macOS and Windows the same rules through the system's handle-relative
// calls (restore-held.ts); where neither is there it refuses every step (no-follow.ts says why).
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm, rmdir, statfs, symlink, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { insideHeld, NOFOLLOW_DIRECTORY, noFollowMethod } from '../no-follow.ts'
import type { NoFollowMethod } from '../no-follow.ts'
import { isSafeRelative } from './changes.ts'
import { restoreThrough } from './restore-held.ts'
import type { TreeEntry } from './changes.ts'

/** One file to put back. */
export type RestoreStep =
  | { readonly path: string; readonly action: 'restore'; readonly entry: TreeEntry; readonly content: Buffer }
  | { readonly path: string; readonly action: 'delete' }

export interface RestoreResult {
  readonly restored: string[]
  readonly deleted: string[]
  readonly failed: { path: string; why: string }[]
}

export interface RestoreOptions {
  /** The folders (relative) of the snapshot before the turn. */
  readonly foldersBefore: ReadonlySet<string>
  /** When the turn began (its snapshot before it began): a folder born after it, emptied, is removed. */
  readonly turnStartedAt: number
  /** Whether names can be reached without following a link: this system's when left out (no-follow.ts). */
  readonly method?: NoFollowMethod
  /**
   * Whether the file system of a device was seen to keep real birth times (birth-times.ts, realBirthTimes); none
   * proved when left out.
   */
  readonly realBirthTimes?: (device: number) => Promise<boolean>
  /** Whether a folder (a path to it) is on an overlay file system: statfs's type, when left out (isOverlay). */
  readonly isOverlay?: (folder: string) => Promise<boolean>
}

/** statfs's type of an overlay file system (OVERLAYFS_SUPER_MAGIC). */
const OVERLAY_MAGIC = 0x794c7630

/** Whether a folder is on an overlay file system, by statfs; where that cannot be told, it is taken to be. */
export async function isOverlay(folder: string): Promise<boolean> {
  try {
    return Number((await statfs(folder)).type) === OVERLAY_MAGIC
  } catch {
    return true
  }
}

/** Why undo writes nothing on a system without a safe way (no-follow.ts). */
export const UNDO_UNAVAILABLE = 'Undo cannot write files on this system yet: Fieldbook has no safe way here to keep a link swapped in meanwhile from sending a write out of the folder.'

/**
 * The deepest a path undo writes may be, in folders: each folder on the way is held open while it writes, and the
 * supervisor that does it is shared, so a path deeper than this is refused rather than allowed to use up its files.
 */
export const MAX_DEPTH = 512

/** A path undo will not write, with why, in words. */
class Refused extends Error {}

const DIRECTORY = NOFOLLOW_DIRECTORY
const inside = insideHeld

/**
 * Put files back, one at a time; a failure of one does not stop the others.
 * @param folder - the folder's real path.
 */
export async function restoreFiles(folder: string, steps: readonly RestoreStep[], options: RestoreOptions): Promise<RestoreResult> {
  const method = options.method ?? noFollowMethod()
  if (method.kind === 'at' || method.kind === 'nt') return restoreThrough(method.files, folder, steps, options, MAX_DEPTH, errorText, bornAfter)
  const result: RestoreResult = { restored: [], deleted: [], failed: [] }
  if (method.kind !== 'proc') {
    result.failed.push(...steps.map((step) => ({ path: step.path, why: UNDO_UNAVAILABLE })))
    return result
  }
  for (const step of steps) {
    try {
      if (!isSafeRelative(step.path)) throw new Refused('Its name is not one Fieldbook writes.')
      if (step.path.split('/').length - 1 > MAX_DEPTH) throw new Refused(`It is more than ${MAX_DEPTH} folders deep, deeper than undo goes.`)
      if (step.action === 'delete') {
        if (await removeOne(folder, step.path, options)) result.deleted.push(step.path)
      } else {
        await writeOne(folder, step.path, step.entry, step.content)
        result.restored.push(step.path)
      }
    } catch (error) {
      result.failed.push({ path: step.path, why: error instanceof Refused ? error.message : `It could not be written: ${errorText(error)}` })
    }
  }
  return result
}

/** Open a folder inside one held open, not through a link; make it first when it is missing and `make`. */
async function openFolder(parent: FileHandle, name: string, make: boolean): Promise<FileHandle | undefined> {
  try {
    return await open(inside(parent, name), DIRECTORY)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      const link = await lstat(inside(parent, name)).then(
        (status) => status.isSymbolicLink(),
        () => false,
      )
      throw new Refused(link ? `${name} on its way is a link: Fieldbook does not write through links.` : `${name} on its way is not a folder.`)
    }
    if (code !== 'ENOENT') throw error
    if (!make) return undefined
  }
  await mkdir(inside(parent, name), { mode: 0o755 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  })
  return openFolder(parent, name, false)
}

/**
 * Every folder from the top to the file's own, each held open; missing ones made when `make`.
 * @returns the handles, the top first; `undefined` when a folder is missing and not to be made.
 */
async function walk(folder: string, parts: readonly string[], make: boolean): Promise<FileHandle[] | undefined> {
  let top: FileHandle
  try {
    top = await open(folder, DIRECTORY)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new Refused('The folder is no longer a folder.')
    throw error
  }
  const held = [top]
  try {
    for (const part of parts) {
      const next = await openFolder(held.at(-1) as FileHandle, part, make)
      if (next === undefined) {
        await closeAll(held)
        return undefined
      }
      held.push(next)
    }
    return held
  } catch (error) {
    await closeAll(held)
    throw error
  }
}

async function closeAll(handles: readonly FileHandle[]): Promise<void> {
  for (const handle of handles) await handle.close().catch(() => undefined)
}

async function writeOne(folder: string, path: string, entry: TreeEntry, content: Buffer): Promise<void> {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  if (entry.mode !== '120000' && entry.mode !== '100644' && entry.mode !== '100755') throw new Refused('It is not a file or a link.')
  const held = await walk(folder, parts, true)
  if (held === undefined) throw new Refused('Its folder could not be made.')
  const parent = held.at(-1) as FileHandle
  try {
    const target = inside(parent, name)
    let existing
    try {
      existing = await lstat(target)
    } catch {
      existing = undefined
    }
    if (existing?.isDirectory() === true) throw new Refused('A folder is there now.')
    const temp = inside(parent, `.${name.slice(0, 40)}.fieldbook-undo-${randomBytes(6).toString('hex')}`)
    try {
      if (entry.mode === '120000') {
        await symlink(content.toString('utf8'), temp)
      } else {
        // Created new, never opened through what is there: O_EXCL with O_CREAT fails on a link as on a file.
        const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        try {
          await handle.writeFile(content)
          // The file's own permissions when it is still a plain file, with the executable bits as they were before
          // the turn; otherwise those a new file gets.
          const base = existing?.isFile() === true ? existing.mode & 0o666 : 0o644 & ~process.umask()
          await handle.chmod(entry.mode === '100755' ? base | ((base & 0o444) >> 2) : base)
          await handle.sync()
        } finally {
          await handle.close()
        }
      }
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  } finally {
    await closeAll(held)
  }
}

/** @returns whether there was something to remove. */
async function removeOne(folder: string, path: string, options: RestoreOptions): Promise<boolean> {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  const held = await walk(folder, parts, false)
  // Its folder is gone: so is the file.
  if (held === undefined) return false
  try {
    const parent = held.at(-1) as FileHandle
    let status
    try {
      status = await lstat(inside(parent, name))
    } catch {
      return false
    }
    if (status.isDirectory()) throw new Refused('A folder is there now.')
    await unlink(inside(parent, name))
    // The folders the turn made for it, emptied now: each removed by its name in the folder held above it.
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const relative = parts.slice(0, depth).join('/')
      const self = held[depth] as FileHandle
      const above = held[depth - 1] as FileHandle
      if (options.foldersBefore.has(relative)) break
      const status = await self.stat()
      // The file system is asked about only where its answer decides.
      const real = status.birthtimeMs >= options.turnStartedAt && status.birthtimeMs > 0 && status.birthtimeMs === status.ctimeMs && (await options.realBirthTimes?.(status.dev)) === true
      if (!bornAfter(status, options.turnStartedAt, real)) break
      // An overlay's copy-up makes a folder from before the turn look born in it.
      if (await (options.isOverlay ?? isOverlay)(inside(self, '.'))) break
      try {
        await rmdir(inside(above, parts[depth - 1] ?? ''))
      } catch {
        break
      }
    }
    return true
  } finally {
    await closeAll(held)
  }
}

function errorText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') return 'no permission.'
  if (code === 'ENOSPC') return 'the disk is full.'
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether the file system says a folder was born after a time. Only a real birth time proves it: where there is none
 * (0, or the change time put in its place where statx is not available), it was not. A birth time equal to the change
 * time is taken as real only where `realBirthTimes` says the file system keeps real ones (birth-times.ts).
 *
 * The time is a whole millisecond (Date.now(), or dsh's), rounded down, while a birth time has a fraction: one in the
 * same millisecond may be from before the time, so only a birth time a millisecond or more after it counts. Both ways
 * this is used, that errs toward "there before": Undo keeps the folder, and the nested-git guard leaves the `.git` (as
 * the guard moved, on CI, a `.git` made just before a session began).
 */
export function bornAfter(status: { readonly birthtimeMs: number; readonly ctimeMs: number }, time: number, realBirthTimes = false): boolean {
  const born = status.birthtimeMs
  return born > 0 && (realBirthTimes || born !== status.ctimeMs) && born >= Math.floor(time) + 1
}

/** The folders (relative) that hold the paths of a tree: every parent of every path. */
export function foldersOf(paths: Iterable<string>): Set<string> {
  const folders = new Set<string>()
  for (const path of paths) {
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth += 1) folders.add(parts.slice(0, depth).join('/'))
  }
  return folders
}
