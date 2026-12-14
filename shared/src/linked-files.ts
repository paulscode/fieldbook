// Files in a project that are hard links: the same file is also somewhere else (pnpm's store, which its node_modules
// link into; a `git clone --local`'s objects; anything the person linked). The sandbox lets commands write in the
// project, and a write through such a name changes the one file wherever it is (SEC3: measured on Linux with bwrap and on
// Windows, where a grant's inherited entries also reach the one file). On Windows the grant keeps commands from writing
// to them (acl.ts); on Linux and macOS the sandbox script keeps them read-only, from what the supervisor finds here
// (linked-protection.ts).
import { lstat, readdir } from 'node:fs/promises'
import { join as posixJoin } from 'node:path'

/** How the walk reads folders and files: node:fs by default (tests give their own). */
export interface LinkFs {
  /** A folder's entries: whether each is a folder, and whether it is a link (symbolic link, junction: not followed). */
  readdir(folder: string): Promise<{ readonly name: string; readonly directory: boolean; readonly link: boolean }[]>
  /**
   * How many names a file has (its link count), and, where the file system can tell, which file it is (device and
   * inode): names of one file found in the walk are counted, and a file with no name outside it is not linked.
   */
  links(path: string): Promise<number | { readonly links: number; readonly id: string }>
}

/** What the walk found. */
export interface LinkedFiles {
  /**
   * Regular files with more than one name, in the order found (at most `limit`); where the file system says which file
   * each is, only those with a name the walk did not find (outside the folder, or in a part skipped): two names of one
   * file both in the folder (cargo's target/debug/app and deps/app-<hash>, ccache, `cp -al`) are the folder's own.
   */
  readonly files: readonly string[]
  /** How many there are in all (counted past `limit`). */
  readonly count: number
  /** The walk stopped at `maxEntries`, or a folder could not be read: what is past it was not looked at. */
  readonly partial: boolean
  /** Folders or files that could not be read, with why: at most 20. */
  readonly unreadable: readonly string[]
  /**
   * With `mixed`: each folder that holds, itself, something other than a folder, a link or a hard-linked file (a file
   * of the project's own): a folder with none of those at any depth can be kept read-only whole.
   */
  readonly mixed?: readonly string[]
  /**
   * A folder listed was gone (or no longer a folder) when the walk came to it: something moved or removed it meanwhile,
   * and what was in it may now be somewhere the walk had already been.
   */
  readonly changed?: boolean
  /** Folders holding a name that is not valid UTF-8, which the walk cannot name (the walk is partial): at most 20. */
  readonly undecodable?: readonly string[]
}

/** The most entries the walk reads before it stops (a big node_modules has a few hundred thousand). */
export const MAX_LINK_ENTRIES = 2_000_000

/** How many files' link counts are asked for at once. */
const LINK_BATCH = 64

/** What a folder's listing throws for a name that is not valid UTF-8: a path built from it would name another file. */
export class UndecodableNameError extends Error {
  override name = 'UndecodableNameError'
  readonly code = 'EILSEQ'
}

const nodeLinkFs: LinkFs = {
  async readdir(folder) {
    const entries: { name: string; directory: boolean; link: boolean }[] = []
    // Names as bytes: Node decodes them as UTF-8 otherwise, and a name that is not would become another (U+FFFD in
    // place of each bad byte), which the walk would look up in vain and pass over.
    for (const entry of await readdir(folder, { withFileTypes: true, encoding: 'buffer' })) {
      const bytes = entry.name as unknown as Buffer
      const name = bytes.toString('utf8')
      if (!Buffer.from(name, 'utf8').equals(bytes)) throw new UndecodableNameError(`a name in it is not valid UTF-8 (${JSON.stringify(name)})`)
      // On Windows Node calls every reparse point a link; those are passed over as links are (never followed).
      entries.push({ name, directory: entry.isDirectory(), link: entry.isSymbolicLink() })
    }
    return entries
  },
  async links(path) {
    const stats = await lstat(path, { bigint: true })
    return { links: Number(stats.nlink), id: `${String(stats.dev)}:${String(stats.ino)}` }
  },
}

/**
 * The regular files in a folder (at any depth, links not followed) that have more than one name.
 * @param join - how paths are put together (win32's on Windows).
 * @param limit - how many to list (all are counted).
 * @param skip - paths (files or folders) not looked at.
 */
export async function findLinkedFiles(folder: string, { fs = nodeLinkFs, join = posixJoin, limit = 1000, maxEntries = MAX_LINK_ENTRIES, skip = () => false, mixed: withMixed = false }: { fs?: LinkFs; join?: (...parts: string[]) => string; limit?: number; maxEntries?: number; skip?: (path: string) => boolean; mixed?: boolean } = {}): Promise<LinkedFiles> {
  const files: string[] = []
  const mixed = new Set<string>()
  const unreadable: string[] = []
  const undecodable: string[] = []
  // Each file with more than one name, in the order found, and how many of each file's names the walk found.
  const candidates: { path: string; folder: string; links: number; id: string | undefined }[] = []
  const namesFound = new Map<string, number>()
  const queue = [folder]
  let count = 0
  let entriesRead = 0
  let partial = false
  let changed = false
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
      if (error instanceof UndecodableNameError) {
        partial = true
        if (undecodable.length < 20) undecodable.push(`${next}: ${error.message}`)
      } else if (code !== 'ENOENT' && code !== 'ENOTDIR') note(next, error)
      else if (next !== folder) changed = true
      continue
    }
    const plain: string[] = []
    for (const entry of entries) {
      entriesRead += 1
      if (entry.link) continue
      const path = join(next, entry.name)
      if (skip(path)) continue
      if (entry.directory) queue.push(path)
      else plain.push(path)
    }
    // A folder's files looked at together, LINK_BATCH at a time: thousands of small files are most of a node_modules.
    const counts: ({ path: string; links: number | { readonly links: number; readonly id: string } } | { path: string; links: number; error: unknown })[] = []
    for (let at = 0; at < plain.length; at += LINK_BATCH) {
      counts.push(...(await Promise.all(plain.slice(at, at + LINK_BATCH).map((path) => fs.links(path).then((links) => ({ path, links }), (error: unknown) => ({ path, links: 0, error }))))))
    }
    for (const found of counts) {
      if ('error' in found) {
        const code = (found.error as { code?: unknown }).code
        // Gone since the folder was read: nothing to keep.
        if (code !== 'ENOENT') note(found.path, found.error)
        continue
      }
      const links = typeof found.links === 'number' ? found.links : found.links.links
      const id = typeof found.links === 'number' ? undefined : found.links.id
      if (links <= 1) {
        mixed.add(next)
        continue
      }
      candidates.push({ path: found.path, folder: next, links, id })
      if (id !== undefined) namesFound.set(id, (namesFound.get(id) ?? 0) + 1)
    }
    if (entriesRead >= maxEntries && queue.length > 0) {
      partial = true
      break
    }
  }
  for (const candidate of candidates) {
    // Every name of the file is in the folder: it is the folder's own, as a file with one name is.
    if (candidate.id !== undefined && candidate.links <= (namesFound.get(candidate.id) ?? 0)) {
      mixed.add(candidate.folder)
      continue
    }
    count += 1
    if (files.length < limit) files.push(candidate.path)
  }
  if (!withMixed) return { files, count, partial, unreadable }
  return { files, count, partial, unreadable, mixed: [...mixed].sort(), changed, ...(undecodable.length > 0 ? { undecodable } : {}) }
}

/** Doctor's finding code for a project with hard-linked files, or one commands can only read for want of a whole look (Linux and macOS). */
export const LINKED_FILES_CODE = 'project-hard-links'
