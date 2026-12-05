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
//   snapshot before the turn, and the file system says it was born after the turn began.
// - The supervisor refuses an undo while any session or background command runs in the folder, above it or inside it,
//   and asks again just before these writes (service.ts).
// That is Linux, which has /proc/self/fd (no-follow.ts, `proc`). Elsewhere (no-follow.ts, `realpath` and
// `nofollow-any`) a folder cannot be held and reached through: each is looked at instead, by its path, without
// following a link, and its real path must be that path, before and after each write and removal; the new file is
// made exclusively, as here, and must be the file at its path; on macOS, where Node has O_NOFOLLOW_ANY, every open
// refuses a link anywhere on its path too. A write is still safe against a swap (the new file is renamed over the name
// in the folder it was made in, or not at all), but a removal, or a folder made, can be sent out of the folder by a
// swap between the check and the act: no-follow.ts says so in full.
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, mkdir, open, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { noFollowAnyFlag, noFollowMethod, realPathNow, sameFile, samePlace } from '../no-follow.ts'
import type { NoFollowMethod } from '../no-follow.ts'
import { isSafeRelative } from './changes.ts'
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
  /** How links on the way are kept out: this system's when left out (no-follow.ts). */
  readonly method?: NoFollowMethod
  /** The system, for comparing real paths: this one when left out. */
  readonly platform?: NodeJS.Platform
}

/**
 * The deepest a path undo writes may be, in folders: each folder on the way is held open while it writes, and the
 * supervisor that does it is shared, so a path deeper than this is refused rather than allowed to use up its files.
 */
export const MAX_DEPTH = 512

/** A path undo will not write, with why, in words. */
class Refused extends Error {}

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

/** A folder on the way to a file undo writes or removes. */
interface Folder {
  /** The path the system is given for a name in it. */
  at(name: string): string
  /** What the file system says of the folder itself. */
  stat(): Promise<Stats>
  /** @throws Refused when it is no longer where it was; nothing where it is held open. */
  check(): Promise<void>
  /** A file made in it (open) is the file at `name` in it. @throws Refused when it is not. */
  checkMade(handle: FileHandle, name: string): Promise<void>
  close(): Promise<void>
}

/**
 * A folder held open (Linux): a name inside it is reached through its descriptor, never from a path looked up again,
 * so there is nothing to check after.
 */
class HeldFolder implements Folder {
  constructor(readonly handle: FileHandle) {}
  at(name: string): string {
    return `/proc/self/fd/${this.handle.fd}/${name}`
  }
  stat(): Promise<Stats> {
    return this.handle.stat()
  }
  async check(): Promise<void> {}
  async checkMade(): Promise<void> {}
  async close(): Promise<void> {
    await this.handle.close().catch(() => undefined)
  }
}

/**
 * A folder by its path (no /proc): looked at again, without following a link, before and after each write; its real
 * path must be its path (no-follow.ts, `realpath`; with `nofollow-any`, opened with O_NOFOLLOW_ANY too).
 */
class PathFolder implements Folder {
  constructor(
    readonly path: string,
    readonly method: NoFollowMethod,
    readonly platform: NodeJS.Platform,
  ) {}
  at(name: string): string {
    return join(this.path, name)
  }
  stat(): Promise<Stats> {
    return lstat(this.path)
  }
  async check(): Promise<void> {
    const moved = (): Refused => new Refused('A folder on its way moved, or became a link, while undo wrote it: Fieldbook does not write through links.')
    const status = await lstat(this.path).catch(() => undefined)
    if (status === undefined || status.isSymbolicLink() || !status.isDirectory()) throw moved()
    const real = await realPathNow(this.path)
    if (real === undefined || !samePlace(real, this.path, this.platform)) throw moved()
    if (this.method.kind === 'nofollow-any') {
      // The kernel's own look at the whole path: a link anywhere on it fails the open (ELOOP).
      const handle = await open(this.path, DIRECTORY | this.method.flag).catch(() => undefined)
      if (handle === undefined) throw moved()
      await handle.close()
    }
  }
  async checkMade(handle: FileHandle, name: string): Promise<void> {
    const [made, there] = await Promise.all([handle.stat({ bigint: true }), lstat(this.at(name), { bigint: true }).catch(() => undefined)])
    if (there === undefined || !sameFile(made, there)) throw new Refused('A folder on its way moved, or became a link, while undo wrote it: Fieldbook does not write through links.')
    await this.check()
  }
  async close(): Promise<void> {}
}

/**
 * Put files back, one at a time; a failure of one does not stop the others.
 * @param folder - the folder's real path.
 */
export async function restoreFiles(folder: string, steps: readonly RestoreStep[], options: RestoreOptions): Promise<RestoreResult> {
  const result: RestoreResult = { restored: [], deleted: [], failed: [] }
  const way: Way = { method: options.method ?? noFollowMethod(), platform: options.platform ?? process.platform }
  for (const step of steps) {
    try {
      if (!isSafeRelative(step.path)) throw new Refused('Its name is not one Fieldbook writes.')
      if (step.path.split('/').length - 1 > MAX_DEPTH) throw new Refused(`It is more than ${MAX_DEPTH} folders deep, deeper than undo goes.`)
      if (step.action === 'delete') {
        if (await removeOne(folder, step.path, options, way)) result.deleted.push(step.path)
      } else {
        await writeOne(folder, step.path, step.entry, step.content, way)
        result.restored.push(step.path)
      }
    } catch (error) {
      result.failed.push({ path: step.path, why: error instanceof Refused ? error.message : `It could not be written: ${errorText(error)}` })
    }
  }
  return result
}

/** The method of keeping links out, and the system. */
interface Way {
  readonly method: NoFollowMethod
  readonly platform: NodeJS.Platform
}

/** The refusal for a name on the way that is not a folder: a link (or, on Windows, a junction), or something else. */
function notAFolder(name: string, link: boolean): Refused {
  return new Refused(link ? `${name} on its way is a link: Fieldbook does not write through links.` : `${name} on its way is not a folder.`)
}

/** Open a folder inside one held open, not through a link; make it first when it is missing and `make`. */
async function openFolder(parent: Folder, name: string, make: boolean, way: Way): Promise<Folder | undefined> {
  if (way.method.kind !== 'proc') return pathFolder(parent, name, make, way)
  try {
    return new HeldFolder(await open(parent.at(name), DIRECTORY))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      const link = await lstat(parent.at(name)).then(
        (status) => status.isSymbolicLink(),
        () => false,
      )
      throw notAFolder(name, link)
    }
    if (code !== 'ENOENT') throw error
    if (!make) return undefined
  }
  await mkdir(parent.at(name), { mode: 0o755 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  })
  return openFolder(parent, name, false, way)
}

/** openFolder without /proc: the folder looked at by its path, not through a link, and checked (PathFolder). */
async function pathFolder(parent: Folder, name: string, make: boolean, way: Way): Promise<Folder | undefined> {
  const path = parent.at(name)
  let status = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (status === undefined) {
    if (!make) return undefined
    // The folder above, checked just before: a race remains here (no-follow.ts).
    await parent.check()
    await mkdir(path, { mode: 0o755 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
    status = await lstat(path)
  }
  if (status.isSymbolicLink() || !status.isDirectory()) throw notAFolder(name, status.isSymbolicLink())
  const folder = new PathFolder(path, way.method, way.platform)
  await folder.check()
  return folder
}

/** The top folder, held open (Linux) or checked by its path. */
async function topFolder(folder: string, way: Way): Promise<Folder> {
  if (way.method.kind !== 'proc') {
    const top = new PathFolder(folder, way.method, way.platform)
    await top.check().catch(() => {
      throw new Refused('The folder is no longer a folder.')
    })
    return top
  }
  try {
    return new HeldFolder(await open(folder, DIRECTORY))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new Refused('The folder is no longer a folder.')
    throw error
  }
}

/**
 * Every folder from the top to the file's own, each held open (or checked by its path); missing ones made when `make`.
 * @returns the folders, the top first; `undefined` when a folder is missing and not to be made.
 */
async function walk(folder: string, parts: readonly string[], make: boolean, way: Way): Promise<Folder[] | undefined> {
  const held = [await topFolder(folder, way)]
  try {
    for (const part of parts) {
      const next = await openFolder(held.at(-1) as Folder, part, make, way)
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

async function closeAll(folders: readonly Folder[]): Promise<void> {
  for (const folder of folders) await folder.close()
}

async function writeOne(folder: string, path: string, entry: TreeEntry, content: Buffer, way: Way): Promise<void> {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  if (entry.mode !== '120000' && entry.mode !== '100644' && entry.mode !== '100755') throw new Refused('It is not a file or a link.')
  const held = await walk(folder, parts, true, way)
  if (held === undefined) throw new Refused('Its folder could not be made.')
  const parent = held.at(-1) as Folder
  try {
    const target = parent.at(name)
    let existing
    try {
      existing = await lstat(target)
    } catch {
      existing = undefined
    }
    if (existing?.isDirectory() === true) throw new Refused('A folder is there now.')
    const tempName = `.${name.slice(0, 40)}.fieldbook-undo-${randomBytes(6).toString('hex')}`
    const temp = parent.at(tempName)
    try {
      if (entry.mode === '120000') {
        await parent.check()
        await symlink(content.toString('utf8'), temp)
      } else {
        // Created new, never opened through what is there: O_EXCL with O_CREAT fails on a link as on a file.
        const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | noFollowAnyFlag(way.method), 0o600)
        try {
          // Without /proc: the file made is the one at its name in the folder, and the folder is where it was.
          await parent.checkMade(handle, tempName)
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
      // Renamed within the folder the new file was made in, or not at all: a swap meanwhile makes it fail.
      await parent.check()
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
    await parent.check()
  } finally {
    await closeAll(held)
  }
}

/** @returns whether there was something to remove. */
async function removeOne(folder: string, path: string, options: RestoreOptions, way: Way): Promise<boolean> {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  const held = await walk(folder, parts, false, way)
  // Its folder is gone: so is the file.
  if (held === undefined) return false
  try {
    const parent = held.at(-1) as Folder
    let status
    try {
      status = await lstat(parent.at(name))
    } catch {
      return false
    }
    if (status.isDirectory()) throw new Refused('A folder is there now.')
    // Without /proc, a race remains between this check and the removal (no-follow.ts).
    await parent.check()
    await unlink(parent.at(name))
    await parent.check()
    // The folders the turn made for it, emptied now: each removed by its name in the folder held above it.
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const relative = parts.slice(0, depth).join('/')
      const self = held[depth] as Folder
      const above = held[depth - 1] as Folder
      if (options.foldersBefore.has(relative)) break
      if (!bornAfter(await self.stat(), options.turnStartedAt)) break
      try {
        await above.check()
        await rmdir(above.at(parts[depth - 1] ?? ''))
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
 * (0, or the change time put in its place where statx is not available), it was not.
 */
export function bornAfter(status: { readonly birthtimeMs: number; readonly ctimeMs: number }, time: number): boolean {
  const born = status.birthtimeMs
  return born > 0 && born !== status.ctimeMs && born >= time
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
