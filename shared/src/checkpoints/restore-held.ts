// Undo's writes on macOS and Windows: the same rules as restore.ts's on Linux, through a method's handle-relative
// operations (held/held.ts) instead of /proc/self/fd. The folder is opened, then each folder on the way inside the one
// before it, by its name relative to that held folder and never through a link (one swapped in at any moment is
// refused, never followed); a file is made new beside its name and renamed over it, removed by its name, in its held
// folder; a folder the turn proved it made, emptied, is removed by its name in the folder held above it.
import { randomBytes } from 'node:crypto'
import { closeEvery, codeOf } from '../held/held.ts'
import type { HeldFiles, HeldHandle } from '../held/held.ts'
import { isSafeRelative } from './changes.ts'
import type { TreeEntry } from './changes.ts'
import type { RestoreOptions, RestoreResult, RestoreStep } from './restore.ts'

/** A path undo will not write, with why, in words. */
class Refused extends Error {}

/** Why undo does not make links on Windows. */
export const NO_LINKS_HERE = 'It is a link, and undo does not make links on Windows.'

/**
 * Put files back through a method's operations, one at a time; a failure of one does not stop the others.
 * @param folder - the folder's real path.
 */
export async function restoreThrough(files: HeldFiles, folder: string, steps: readonly RestoreStep[], options: RestoreOptions, maxDepth: number, errorText: (error: unknown) => string, bornAfter: (status: { birthtimeMs: number; ctimeMs: number }, time: number, real: boolean) => boolean): Promise<RestoreResult> {
  const result: RestoreResult = { restored: [], deleted: [], failed: [] }
  for (const step of steps) {
    try {
      if (!isSafeRelative(step.path)) throw new Refused('Its name is not one Fieldbook writes.')
      const parts = step.path.split('/')
      if (parts.length - 1 > maxDepth) throw new Refused(`It is more than ${maxDepth} folders deep, deeper than undo goes.`)
      for (const part of parts) {
        const why = files.refusal(part)
        if (why !== undefined) throw new Refused(why)
      }
      if (step.action === 'delete') {
        if (await removeOne(files, folder, parts, options, bornAfter)) result.deleted.push(step.path)
      } else {
        writeOne(files, folder, parts, step.entry, step.content)
        result.restored.push(step.path)
      }
    } catch (error) {
      // Windows: a folder or file another program holds without sharing (a command renaming it, say).
      const text = codeOf(error) === 'EBUSY' ? 'another program is using it or its folder.' : errorText(error)
      result.failed.push({ path: step.path, why: error instanceof Refused ? error.message : `It could not be written: ${text}` })
    }
  }
  return result
}

/** Open a folder inside one held open, not through a link; make it first when it is missing and `make`. */
function openFolder(files: HeldFiles, parent: HeldHandle, name: string, make: boolean): HeldHandle | undefined {
  try {
    return files.openFolder(parent, name)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      const link = (() => {
        try {
          return files.look(parent, name).kind === 'link'
        } catch {
          return false
        }
      })()
      throw new Refused(link ? `${name} on its way is a link: Fieldbook does not write through links.` : `${name} on its way is not a folder.`)
    }
    if (code !== 'ENOENT') throw error
    if (!make) return undefined
  }
  try {
    files.makeFolder(parent, name)
  } catch (error) {
    // Windows: a junction put there since the look (OBJ_DONT_REPARSE refuses to make anything through it).
    if (codeOf(error) === 'ELOOP') throw new Refused(`${name} on its way is a link: Fieldbook does not write through links.`)
    if (codeOf(error) !== 'EEXIST') throw error
  }
  return openFolder(files, parent, name, false)
}

/**
 * Every folder from the top to the file's own, each held open; missing ones made when `make`.
 * @returns the handles, the top first; `undefined` when a folder is missing and not to be made.
 */
function walk(files: HeldFiles, folder: string, parts: readonly string[], make: boolean): HeldHandle[] | undefined {
  let top: HeldHandle
  try {
    top = files.openTop(folder)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new Refused('The folder is no longer a folder.')
    throw error
  }
  const held = [top]
  try {
    for (const part of parts) {
      const next = openFolder(files, held.at(-1) as HeldHandle, part, make)
      if (next === undefined) {
        closeEvery(held)
        return undefined
      }
      held.push(next)
    }
    return held
  } catch (error) {
    closeEvery(held)
    throw error
  }
}

function writeOne(files: HeldFiles, folder: string, path: readonly string[], entry: TreeEntry, content: Buffer): void {
  const parts = [...path]
  const name = parts.pop() ?? ''
  if (entry.mode !== '120000' && entry.mode !== '100644' && entry.mode !== '100755') throw new Refused('It is not a file or a link.')
  const held = walk(files, folder, parts, true)
  if (held === undefined) throw new Refused('Its folder could not be made.')
  const parent = held.at(-1) as HeldHandle
  try {
    const existing = files.look(parent, name)
    if (existing.kind === 'folder') throw new Refused('A folder is there now.')
    const temp = `.${name.slice(0, 40)}.fieldbook-undo-${randomBytes(6).toString('hex')}`
    if (entry.mode === '120000') {
      try {
        files.linkReplacing(parent, name, temp, content.toString('utf8'))
      } catch (error) {
        if (codeOf(error) === 'ENOTSUP') throw new Refused(NO_LINKS_HERE)
        throw error
      }
      return
    }
    // The file's own permissions when it is still a plain file, with the executable bits as they were before the turn;
    // otherwise those a new file gets.
    const base = existing.kind === 'file' && existing.mode !== undefined ? existing.mode & 0o666 : 0o644 & ~process.umask()
    files.writeReplacing(parent, name, temp, content, entry.mode === '100755' ? base | ((base & 0o444) >> 2) : base)
  } finally {
    closeEvery(held)
  }
}

/** @returns whether there was something to remove. */
async function removeOne(files: HeldFiles, folder: string, path: readonly string[], options: RestoreOptions, bornAfter: (status: { birthtimeMs: number; ctimeMs: number }, time: number, real: boolean) => boolean): Promise<boolean> {
  const parts = [...path]
  const name = parts.pop() ?? ''
  const held = walk(files, folder, parts, false)
  // Its folder is gone: so is the file.
  if (held === undefined) return false
  try {
    const parent = held.at(-1) as HeldHandle
    let status
    try {
      status = files.look(parent, name)
    } catch {
      return false
    }
    if (status.kind === 'missing') return false
    if (status.kind === 'folder') throw new Refused('A folder is there now.')
    files.remove(parent, name)
    // The folders the turn made for it, emptied now: each removed by its name in the folder held above it.
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const relative = parts.slice(0, depth).join('/')
      const self = held[depth] as HeldHandle
      const above = held[depth - 1] as HeldHandle
      if (options.foldersBefore.has(relative)) break
      const times = files.folderTimes(self)
      // The file system is asked about only where its answer decides.
      const real = times.birthtimeMs >= options.turnStartedAt && times.birthtimeMs > 0 && times.birthtimeMs === times.ctimeMs && (await options.realBirthTimes?.(times.dev)) === true
      if (!bornAfter(times, options.turnStartedAt, real)) break
      // An overlay's copy-up makes a folder from before the turn look born in it (Linux only).
      if (options.isOverlay !== undefined ? await options.isOverlay(`${folder}/${relative}`) : await files.isOverlay(self)) break
      try {
        files.removeFolder(above, parts[depth - 1] ?? '', self)
      } catch {
        break
      }
    }
    return true
  } finally {
    closeEvery(held)
  }
}
