// Files in a project that are hard links: the same file is also somewhere else (pnpm's store, which its node_modules
// link into; a `git clone --local`'s objects; anything the person linked). The sandbox lets commands write in the
// project, and a write through such a name changes the one file wherever it is (SEC3: measured on Linux with bwrap and on
// Windows, where a grant's inherited entries also reach the one file). On Windows the grant keeps commands from writing
// to them (acl.ts); on Linux and macOS, Fieldbook says so (the supervisor's warning).
import { lstat, opendir } from 'node:fs/promises'
import { join as posixJoin } from 'node:path'

/** How the walk reads folders and files: node:fs by default (tests give their own). */
export interface LinkFs {
  /** A folder's entries: whether each is a folder, and whether it is a link (symbolic link, junction: not followed). */
  readdir(folder: string): Promise<{ readonly name: string; readonly directory: boolean; readonly link: boolean }[]>
  /** How many names a file has (its link count). */
  links(path: string): Promise<number>
}

/** What the walk found. */
export interface LinkedFiles {
  /** Regular files with more than one name, in the order found (at most `limit`). */
  readonly files: readonly string[]
  /** How many there are in all (counted past `limit`). */
  readonly count: number
  /** The walk stopped at `maxEntries`, or a folder could not be read: what is past it was not looked at. */
  readonly partial: boolean
  /** Folders or files that could not be read, with why: at most 20. */
  readonly unreadable: readonly string[]
}

/** The most entries the walk reads before it stops (a big node_modules has a few hundred thousand). */
export const MAX_LINK_ENTRIES = 2_000_000

const nodeLinkFs: LinkFs = {
  async readdir(folder) {
    const entries: { name: string; directory: boolean; link: boolean }[] = []
    const dir = await opendir(folder, { bufferSize: 256 })
    for await (const entry of dir) {
      // On Windows Node calls every reparse point a link; those are passed over as links are (never followed).
      entries.push({ name: entry.name, directory: entry.isDirectory(), link: entry.isSymbolicLink() })
    }
    return entries
  },
  async links(path) {
    return (await lstat(path)).nlink
  },
}

/**
 * The regular files in a folder (at any depth, links not followed) that have more than one name.
 * @param join - how paths are put together (win32's on Windows).
 * @param limit - how many to list (all are counted).
 * @param skip - names (of files or folders, at any depth) not looked at.
 */
export async function findLinkedFiles(folder: string, { fs = nodeLinkFs, join = posixJoin, limit = 1000, maxEntries = MAX_LINK_ENTRIES, skip = () => false }: { fs?: LinkFs; join?: (...parts: string[]) => string; limit?: number; maxEntries?: number; skip?: (name: string) => boolean } = {}): Promise<LinkedFiles> {
  const files: string[] = []
  const unreadable: string[] = []
  const queue = [folder]
  let count = 0
  let entriesRead = 0
  let partial = false
  const note = (path: string, error: unknown): void => {
    partial = true
    if (unreadable.length < 20) unreadable.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  while (queue.length > 0) {
    const next = queue.shift() as string
    let entries: Awaited<ReturnType<LinkFs['readdir']>>
    try {
      entries = await fs.readdir(next)
    } catch (error) {
      // A folder gone (or no longer one) since it was listed has nothing in it to keep.
      const code = (error as { code?: unknown }).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') note(next, error)
      continue
    }
    const plain: string[] = []
    for (const entry of entries) {
      entriesRead += 1
      if (entry.link || skip(entry.name)) continue
      const path = join(next, entry.name)
      if (entry.directory) queue.push(path)
      else plain.push(path)
    }
    // A folder's files looked at together: thousands of small files are most of a node_modules.
    const counts = await Promise.all(plain.map((path) => fs.links(path).then((links) => ({ path, links }), (error: unknown) => ({ path, links: 0, error }))))
    for (const found of counts) {
      if ('error' in found) {
        const code = (found.error as { code?: unknown }).code
        // Gone since the folder was read: nothing to keep.
        if (code !== 'ENOENT') note(found.path, found.error)
        continue
      }
      if (found.links <= 1) continue
      count += 1
      if (files.length < limit) files.push(found.path)
    }
    if (entriesRead >= maxEntries && queue.length > 0) {
      partial = true
      break
    }
  }
  return { files, count, partial, unreadable }
}

/** Doctor's finding code for a project with hard-linked files (Linux and macOS: their sandbox does not stop writes). */
export const LINKED_FILES_CODE = 'project-hard-links'

/** What is said of a project with hard-linked files, on Linux and macOS. */
export function linkedFilesMessage(folder: string, found: LinkedFiles): string {
  const examples = found.files.slice(0, 3).map((path) => (path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path))
  const more = found.count > examples.length ? `, and ${String(found.count - examples.length)} more` : ''
  return (
    `${folder} has ${String(found.count)} file${found.count === 1 ? '' : 's'} that ${found.count === 1 ? 'is a hard link' : 'are hard links'} (${examples.join(', ')}${more}): the same file is also somewhere else, such as pnpm's store. ` +
    "The agent's commands may change files in this folder, and a change to one of these changes it everywhere it is, outside this folder too. " +
    'To keep them apart, have pnpm copy packages rather than link them (package-import-method=copy) and install again, or remove the links.'
  )
}
