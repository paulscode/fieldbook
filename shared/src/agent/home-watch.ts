// Watching dsh's home while dsh runs. dsh reads its configuration layers again at every settings write, and a file
// put into its home after the checks before the start would be read then: so the supervisor watches the folders
// those layers and dsh's profile are in (the home's top level, profiles/ and profiles/web/), and the agents' home
// Fieldbook gives dsh, where instructions and skills for every session would go, and checks again when what is in
// them has changed.
//
// What counts as a change is the content: a fingerprint of the names, kinds and file contents in those folders.
// dsh's own configuration dump rewrites profiles/web/cordis.yml with the same text, so it leaves the fingerprint as
// it was, and a check does not set off another one.
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FieldbookPaths } from '../paths.ts'

/** The folders watched: dsh's home itself, its profiles, the web profile, and the agents' home. */
export function watchedFolders(paths: FieldbookPaths): string[] {
  return [paths.dshHome, join(paths.dshHome, 'profiles'), dirname(paths.profilePackageJson), paths.agentsHome]
}

/** Files larger than this are taken by size and time rather than read: dsh's layers and lists are small. */
const READ_LIMIT = 1024 * 1024

/**
 * A fingerprint of what is in the folders, not in their subfolders: each entry's name and kind, a file's content, a
 * link's target. The same text written again gives the same fingerprint.
 */
export async function homeFingerprint(folders: readonly string[]): Promise<string> {
  const hash = createHash('sha256')
  for (const folder of folders) {
    hash.update(`${folder}\0`)
    let entries: Dirent[]
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      hash.update('(none)\0')
      continue
    }
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const path = join(folder, entry.name)
      hash.update(`${entry.name}\0`)
      try {
        if (entry.isFile()) {
          const stats = await lstat(path)
          if (stats.size > READ_LIMIT) hash.update(`file ${stats.size} ${stats.mtimeMs}\0`)
          else hash.update('file\0').update(await readFile(path)).update('\0')
        } else if (entry.isSymbolicLink()) {
          hash.update(`link ${await readlink(path)}\0`)
        } else {
          hash.update(entry.isDirectory() ? 'folder\0' : 'other\0')
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        hash.update('gone\0')
      }
    }
  }
  return hash.digest('hex')
}

export interface HomeWatchOptions {
  /** How long the folders must be quiet before `onChange` is called. Half a second when left out. */
  readonly quietMs?: number
  /** How often to call `onChange` anyway, in case a change was not reported. 30 s when left out. */
  readonly pollMs?: number
}

/**
 * Calls `onChange` once the watched folders have been quiet for a moment after a change (or after `nudge`), and
 * every `pollMs` anyway; `onChange` decides, by the fingerprint, whether anything did change. `renew` watches the
 * folders afresh, for a folder that was replaced by another of the same name.
 */
export class HomeWatch {
  readonly #folders: readonly string[]
  readonly #onChange: () => void
  readonly #quietMs: number
  readonly #poll: NodeJS.Timeout
  #watchers: FSWatcher[] = []
  #timer: NodeJS.Timeout | undefined
  #closed = false

  constructor(folders: readonly string[], onChange: () => void, options: HomeWatchOptions = {}) {
    this.#folders = folders
    this.#onChange = onChange
    this.#quietMs = options.quietMs ?? 500
    this.#poll = setInterval(() => this.nudge(), options.pollMs ?? 30_000)
    this.#poll.unref()
    this.renew()
  }

  renew(): void {
    for (const watcher of this.#watchers) watcher.close()
    this.#watchers = []
    if (this.#closed) return
    for (const folder of this.#folders) {
      try {
        const watcher = watch(folder, { persistent: false }, () => this.nudge())
        watcher.on('error', () => this.nudge())
        this.#watchers.push(watcher)
      } catch {
        // Not there (yet): the watch of the folder above sees it made, and the next renew watches it.
      }
    }
  }

  /** As a change would: `onChange` once the folders have been quiet for the moment. */
  nudge(): void {
    if (this.#closed) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      if (!this.#closed) this.#onChange()
    }, this.#quietMs)
    this.#timer.unref()
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#timer)
    clearInterval(this.#poll)
    for (const watcher of this.#watchers) watcher.close()
    this.#watchers = []
  }
}
