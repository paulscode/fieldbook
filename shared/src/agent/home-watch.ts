// Watching dsh's home while dsh runs. dsh reads its configuration layers again at every settings write, and a file
// put into its home after the checks before the start would be read then: so the supervisor watches the folders
// those layers and dsh's profile are in (the home's top level, profiles/ and profiles/web/), and the agents' home
// Fieldbook gives dsh, where instructions and skills for every session would go, and checks again when what is in
// them has changed.
//
// What counts as a change is the content: a fingerprint of the names, kinds and file contents in those folders.
// dsh's own configuration dump rewrites profiles/web/cordis.yml with the same text, so it leaves the fingerprint as
// it was, and a check does not set off another one. Only plain files are read for it, without waiting on anything
// (plain-file.ts): a named pipe or a device in those folders is taken by its kind.
//
// When: a quarter of a second after the first change not yet checked, whatever follows (a file rewritten every
// 200 ms once put a check off for 70 s, while a refused setting was live), and every 30 s anyway, directly. If changes
// go on for 5 s with no pause of a second, no check can be made of the folders as they are: the watch says so, and the
// supervisor stops dsh. (A check that is slow to finish is stopped by the checks' own deadlines.)
import { createHash } from 'node:crypto'
import { lstat, readdir, readlink } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { statSync, watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { FieldbookPaths } from '../paths.ts'
import { kindOf, NotPlainFileError, readPlainFile } from '../plain-file.ts'

/** The folders watched: dsh's home itself, its profiles, the web profile, and the agents' home. */
export function watchedFolders(paths: FieldbookPaths): string[] {
  return [paths.dshHome, join(paths.dshHome, 'profiles'), dirname(paths.profilePackageJson), paths.agentsHome]
}

/** Files larger than this are taken by size and time rather than read: dsh's layers and lists are small. */
const READ_LIMIT = 1024 * 1024

/**
 * A fingerprint of what is in the folders, not in their subfolders: each entry's name and kind, a plain file's
 * content, a link's target. The same text written again gives the same fingerprint.
 */
export async function homeFingerprint(folders: readonly string[]): Promise<string> {
  const hash = createHash('sha256')
  for (const folder of folders) {
    hash.update(`${folder}\0`)
    let names: string[]
    try {
      names = await readdir(folder)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      hash.update('(none)\0')
      continue
    }
    for (const name of names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
      hash.update(`${name}\0`)
      hash.update(await entryPrint(join(folder, name)))
    }
  }
  return hash.digest('hex')
}

/** What one entry of a watched folder adds to the fingerprint. */
async function entryPrint(path: string): Promise<string | Buffer> {
  let stats: Stats
  try {
    stats = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'gone\0'
    throw error
  }
  try {
    if (stats.isSymbolicLink()) return `link ${await readlink(path)}\0`
    if (!stats.isFile()) return `${kindOf(stats)}\0`
    if (stats.size > READ_LIMIT) return `file ${stats.size} ${stats.mtimeMs}\0`
    const bytes = await readPlainFile(path, { maxBytes: READ_LIMIT })
    return bytes === undefined ? 'gone\0' : Buffer.concat([Buffer.from('file\0'), bytes, Buffer.from('\0')])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'gone\0'
    // Replaced by something else since it was looked at, or grown past the limit: a change all the same.
    if (error instanceof NotPlainFileError) return `changed ${error.found}\0`
    throw error
  }
}

/** How soon after a change the folders are checked, when the options do not say. */
export const CHECK_DELAY_MS = 250
/** How often they are checked anyway. */
export const POLL_MS = 30_000
/** How long they may go on changing, with no quiet moment, before the watch says they do not settle. */
export const SETTLE_MS = 5_000
/** A pause between changes this long is a quiet moment: what came before it has settled. */
export const QUIET_MS = 1_000

export interface HomeWatchOptions {
  /**
   * How soon after a change the folders are checked. Later changes join that check and none puts it off: however
   * busy the folders are, a change is checked this soon (after a check already under way). CHECK_DELAY_MS when left
   * out.
   */
  readonly delayMs?: number
  /** How often to check anyway, whether a change was reported or not. POLL_MS when left out. */
  readonly pollMs?: number
  /** How long the folders may go on changing with no pause of quietMs before `unsettled`. SETTLE_MS when left out. */
  readonly settleMs?: number
  /** How long a pause between changes must be to end them. QUIET_MS when left out. */
  readonly quietMs?: number
}

export interface HomeWatchHandlers {
  /** Check the folders now: delayMs after a change, and every pollMs; once `startChecks` has been called. */
  readonly check: () => void
  /**
   * The folders went on changing for settleMs with no pause of quietMs: the changes do not stop, so no check can be
   * made of the folders as they are (a check that takes too long is the checks' own deadlines' to stop). `seen` are
   * the last paths a change was reported for.
   */
  readonly unsettled: (seen: readonly string[]) => void
}

/** A watched folder, by the file it is (device and inode), so that a folder replaced by another is watched anew. */
interface Watched {
  readonly watcher: FSWatcher
  readonly identity: string
}

/** How many of the last changed paths `unsettled` is told. */
const SEEN_KEPT = 5

/**
 * Watches the folders; once `startChecks` is called, calls `check` delayMs after the first change not yet checked
 * (never later, however many changes follow) and every pollMs, and `unsettled` when changes have gone on for settleMs
 * without a pause of quietMs. A folder replaced by another of the same name is watched anew,
 * at once when the folder above it reports the name, and at `renew`.
 */
export class HomeWatch {
  readonly #folders: readonly string[]
  readonly #handlers: HomeWatchHandlers
  readonly #delayMs: number
  readonly #pollMs: number
  readonly #settleMs: number
  readonly #quietMs: number
  readonly #watched = new Map<string, Watched>()
  #poll: NodeJS.Timeout | undefined
  /** The check due delayMs after a change. */
  #due: NodeJS.Timeout | undefined
  /** When the changes under way must have stopped by. */
  #settleBy: NodeJS.Timeout | undefined
  /** When the changes under way began, and when the last of them came; none while the folders are quiet. */
  #changingSince: number | undefined
  #lastChange = 0
  /** `unsettled` has been called for the changes under way: once is enough. */
  #told = false
  #seen: string[] = []
  #checking = false
  #closed = false

  constructor(folders: readonly string[], handlers: HomeWatchHandlers, options: HomeWatchOptions = {}) {
    this.#folders = folders
    this.#handlers = handlers
    this.#delayMs = options.delayMs ?? CHECK_DELAY_MS
    this.#pollMs = options.pollMs ?? POLL_MS
    this.#settleMs = options.settleMs ?? SETTLE_MS
    this.#quietMs = options.quietMs ?? QUIET_MS
    this.renew()
  }

  /**
   * From now on, check delayMs after a change and every pollMs (the poll calls `check` itself, not through the delay),
   * and say when the changes do not stop. A first check comes delayMs from now.
   */
  startChecks(): void {
    if (this.#closed || this.#checking) return
    this.#checking = true
    this.#poll = setInterval(() => {
      if (!this.#closed) this.#handlers.check()
    }, this.#pollMs)
    this.#poll.unref()
    this.nudge()
  }

  /** Check again within delayMs, as after a change. */
  nudge(): void {
    if (this.#closed || !this.#checking || this.#due !== undefined) return
    this.#due = setTimeout(() => {
      this.#due = undefined
      if (!this.#closed) this.#handlers.check()
    }, this.#delayMs)
    this.#due.unref()
  }

  /** A change: a check within delayMs; and, while changes keep coming with no pause of quietMs, the clock runs. */
  #changed(): void {
    if (this.#closed || !this.#checking) return
    const now = Date.now()
    if (this.#changingSince === undefined || now - this.#lastChange >= this.#quietMs) {
      this.#changingSince = now
      this.#told = false
      this.#seen = this.#seen.slice(-1)
      clearTimeout(this.#settleBy)
      this.#settleBy = undefined
    }
    this.#lastChange = now
    if (!this.#told) this.#settleBy ??= this.#armSettle()
    this.nudge()
  }

  /** The clock of the changes under way: when it runs out, they must have paused. */
  #armSettle(): NodeJS.Timeout {
    const timer = setTimeout(
      () => {
        this.#settleBy = undefined
        if (this.#closed || this.#changingSince === undefined) return
        const now = Date.now()
        // A pause of quietMs since: what was under way has settled.
        if (now - this.#lastChange >= this.#quietMs) this.#changingSince = undefined
        else if (now - this.#changingSince >= this.#settleMs) {
          this.#told = true
          this.#handlers.unsettled([...this.#seen])
        }
        else this.#settleBy = this.#armSettle()
      },
      Math.max(0, (this.#changingSince ?? Date.now()) + this.#settleMs - Date.now()),
    )
    timer.unref()
    return timer
  }

  /** Watch each folder that is not watched yet, or has been replaced by another of the same name since. */
  renew(): void {
    if (this.#closed) return
    for (const folder of this.#folders) {
      let identity: string | undefined
      try {
        const stats = statSync(folder)
        identity = stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined
      } catch {
        identity = undefined
      }
      const current = this.#watched.get(folder)
      if (current !== undefined && current.identity === identity) continue
      current?.watcher.close()
      this.#watched.delete(folder)
      // Not there (yet): the watch of the folder above sees it made.
      if (identity === undefined) continue
      try {
        const watcher = watch(folder, { persistent: false }, (_event, name) => this.#reported(folder, name))
        watcher.on('error', () => this.#reported(folder, null))
        this.#watched.set(folder, { watcher, identity })
      } catch {
        // Gone again since: as above.
      }
    }
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#due)
    clearTimeout(this.#settleBy)
    clearInterval(this.#poll)
    for (const { watcher } of this.#watched.values()) watcher.close()
    this.#watched.clear()
  }

  /** A change in a folder, of the entry `name` when the system says which. */
  #reported(folder: string, name: string | Buffer | null): void {
    if (this.#closed) return
    const entry = typeof name === 'string' ? name : (name?.toString('utf8') ?? '')
    if (entry !== '') {
      const path = join(folder, entry)
      this.#seen = [...this.#seen.filter((seen) => seen !== path), path].slice(-SEEN_KEPT)
      // The folder itself, or one of the others inside it, made, moved or gone: watch what is there now.
      if (entry === basename(folder) || this.#folders.includes(path)) this.renew()
    } else {
      this.renew()
    }
    this.#changed()
  }
}
