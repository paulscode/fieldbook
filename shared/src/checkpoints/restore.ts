// Undo's writes into the project (PLAN §4.6): as the person, outside the sandbox, so with care.
//
// - Only paths isSafeRelative accepts: inside the folder by their name, no `..`, never a `.git` part.
// - No link is followed. Every folder on the way is looked at (lstat) and must be a real folder, not a link; one that
//   is missing is made, and looked at again. The file itself is written to a new name beside it (created exclusively,
//   so not through anything already there) and renamed over it: a link that was there is replaced, not written
//   through. A file to remove is unlinked (a link is removed, never what it leads to); a folder there is refused.
// - What is left open: between the look at a folder on the way and the rename, a command running at that moment could
//   put a link in its place. The supervisor refuses an undo while a session runs in the folder, so that no command of
//   the agent's runs then.
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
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

/** A path undo will not write, with why, in words. */
class Refused extends Error {}

/**
 * Put files back, one at a time; a failure of one does not stop the others.
 * @param folder - the folder's real path.
 * @param foldersBefore - the folders (relative) that existed at the turn's start: a folder emptied by removing what the
 *   turn created is removed too only when it is not among them.
 */
export async function restoreFiles(folder: string, steps: readonly RestoreStep[], foldersBefore: ReadonlySet<string>): Promise<RestoreResult> {
  const result: RestoreResult = { restored: [], deleted: [], failed: [] }
  for (const step of steps) {
    try {
      if (!isSafeRelative(step.path)) throw new Refused('Its name is not one Fieldbook writes.')
      if (step.action === 'delete') {
        await removeOne(folder, step.path, foldersBefore)
        result.deleted.push(step.path)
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

/** Every folder from the top to the file's own, each a real folder; missing ones made when `make`. */
async function walkFolders(folder: string, parts: readonly string[], make: boolean): Promise<string> {
  let at = folder
  const top = await lstat(folder)
  if (!top.isDirectory()) throw new Refused('The folder is no longer a folder.')
  for (const part of parts) {
    at = join(at, part)
    let status
    try {
      status = await lstat(at)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !make) throw error
      await mkdir(at, { mode: 0o755 })
      status = await lstat(at)
    }
    if (status.isSymbolicLink()) throw new Refused(`${part} on its way is a link now: Fieldbook does not write through links.`)
    if (!status.isDirectory()) throw new Refused(`${part} on its way is not a folder now.`)
  }
  return at
}

async function writeOne(folder: string, path: string, entry: TreeEntry, content: Buffer): Promise<void> {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  const parent = await walkFolders(folder, parts, true)
  const target = join(parent, name)
  let existing
  try {
    existing = await lstat(target)
  } catch {
    existing = undefined
  }
  if (existing?.isDirectory() === true) throw new Refused('A folder is there now.')
  const temp = join(parent, `.${name.slice(0, 40)}.fieldbook-undo-${randomBytes(6).toString('hex')}`)
  try {
    if (entry.mode === '120000') {
      await symlink(content.toString('utf8'), temp)
    } else if (entry.mode === '100644' || entry.mode === '100755') {
      // Created new, never opened through what is there: O_EXCL with O_CREAT fails on a link as on a file.
      const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try {
        await handle.writeFile(content)
        await handle.sync()
      } finally {
        await handle.close()
      }
      const executable = entry.mode === '100755'
      // The file's own permissions when it is still a plain file, with the executable bits as they were before the
      // turn; otherwise those a new file gets.
      const base = existing?.isFile() === true ? existing.mode & 0o666 : 0o644 & ~process.umask()
      await chmod(temp, executable ? base | ((base & 0o444) >> 2) : base)
    } else {
      throw new Refused('It is not a file or a link.')
    }
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function removeOne(folder: string, path: string, foldersBefore: ReadonlySet<string>): Promise<void> {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  let parent: string
  try {
    parent = await walkFolders(folder, parts, false)
  } catch (error) {
    // Its folder is gone: so is the file.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const target = join(parent, name)
  let status
  try {
    status = await lstat(target)
  } catch {
    return
  }
  if (status.isDirectory()) throw new Refused('A folder is there now.')
  await unlink(target)
  // The folders the turn made for it, emptied now.
  for (let depth = parts.length; depth > 0; depth -= 1) {
    const relative = parts.slice(0, depth).join('/')
    if (foldersBefore.has(relative)) break
    try {
      await rmdir(join(folder, relative))
    } catch {
      break
    }
  }
}

function errorText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') return 'no permission.'
  if (code === 'ENOSPC') return 'the disk is full.'
  return error instanceof Error ? error.message : String(error)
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
