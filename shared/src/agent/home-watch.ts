// Watching dsh's home while dsh runs. dsh reads its configuration layers again at every settings write, and a file
// put into its home after the checks before the start would be read then: so the supervisor watches the folders
// those layers and dsh's profile are in (the home's top level, profiles/ and profiles/web/), and the agents' home
// dsh is given, where instructions and skills for every session go (Fieldbook's own empty folder, or the person's
// ~/.agents with config.json's options.useAgentsHome), and checks again when what is in them has changed.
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
import { readdirSync, statSync, watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { AgentsHomeInUse } from '../lockdown.ts'
import type { FieldbookPaths } from '../paths.ts'
import { kindOf, NotPlainFileError, readPlainFile } from '../plain-file.ts'
import type { CheckFinding } from './files.ts'

/**
 * The folders watched: dsh's home itself, its profiles, the web profile, and the agents' home dsh is given (Fieldbook's
 * own, unless config.json's options.useAgentsHome gives it the person's ~/.agents).
 */
export function watchedFolders(paths: FieldbookPaths, agentsHome: string = paths.agentsHome): string[] {
  return [paths.dshHome, join(paths.dshHome, 'profiles'), dirname(paths.profilePackageJson), agentsHome]
}

// --- Names the check refuses ---
//
// A file can be put into dsh's home and taken away again between two checks; the final pass on part 1 did so,
// timed by dsh's settings lock, and dsh loaded the layer. So a name the watch reports is judged by itself, at once,
// whether or not it is still there: these are the names checkHomeFiles refuses, folder by folder.

/** What dsh writes into its profile folder itself, as checkHomeFiles has it (lockdown.ts, PROFILE_FILES). */
const PROFILE_FILES = new Set(['cordis.patch.yml', 'cordis.yml', 'package.json', 'pnpm-workspace.yaml'])

/**
 * What the pinned dsh writes into its profile folder for a moment while it runs, at each settings write
 * (dsh-config-editor, through dsh-atomic-write): the writer lock beside package.json, the claim it makes on a lock
 * left by a writer that died, and the temporary file the profile's patch layer is written to before it is renamed.
 */
const DSH_TRANSIENT = [/^package\.json\.lock$/, /^package\.json\.lock\.takeover-[0-9a-f]{16}$/, /^cordis\.patch\.yml\.[0-9a-f]{12}\.tmp$/]

/** Whether dsh writes a name into its profile folder itself, for good or for a moment. */
export function isDshProfileName(name: string): boolean {
  return PROFILE_FILES.has(name) || isDshTransientName(name)
}

/** Whether dsh writes a name into its profile folder only for a moment, while it writes its settings. */
export function isDshTransientName(name: string): boolean {
  return DSH_TRANSIENT.some((pattern) => pattern.test(name))
}

/** How often waitForDshWrite looks at the profile folder again. */
const WRITE_POLL_MS = 25

/**
 * Wait for dsh's settings write under way in its profile folder (`folder`) to end, until `deadline` (a time, as from
 * Date.now()) at most: until no name dsh writes there for a moment is left. dsh holds its writer lock only while it
 * writes and reloads, a few tens of milliseconds, longer on a busy computer.
 * @returns true when none is left (or none was there); false when one is still there at the deadline, or when the
 * folder holds a name that dsh does not write there at all (`node_modules` aside, which is no write of dsh's either):
 * then there is nothing of dsh's to wait for.
 */
export async function waitForDshWrite(folder: string, deadline: number): Promise<boolean> {
  for (;;) {
    let names: string[]
    try {
      names = await readdir(folder)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
    if (names.some((name) => !isDshProfileName(name))) return false
    if (!names.some(isDshTransientName)) return true
    const left = deadline - Date.now()
    if (left <= 0) return false
    await new Promise((resolve) => setTimeout(resolve, Math.min(WRITE_POLL_MS, left)))
  }
}

/**
 * The finding for a name reported in one of the watched folders, when checkHomeFiles would refuse what bears it
 * (with the same code); none for any other name. `folder` is one of watchedFolders(paths, agentsHome.path).
 */
export function refusedName(paths: FieldbookPaths, folder: string, name: string, agentsHome: AgentsHomeInUse = { path: paths.agentsHome, persons: false }): CheckFinding | undefined {
  const path = join(folder, name)
  const saw = (where: string, why: string, code: string): CheckFinding => ({
    code,
    message: `Fieldbook saw ${path} appear in ${where} (it may be gone again). ${why} Delete it if it is still there, then run \`fieldbook doctor\`.`,
  })
  const profiles = join(paths.dshHome, 'profiles')
  const web = dirname(paths.profilePackageJson)
  const instructions = (what: string): CheckFinding =>
    saw(what, `DeepSeek Harness adds an AGENTS.md in ${what} to the instructions of every session, in every project, where nobody sees it.`, 'home-instructions')
  const skills = (what: string): CheckFinding => saw(what, `DeepSeek Harness offers the agent every skill in a skills folder in ${what}, in every session, and a skill can tell it to do anything.`, 'home-skills')
  const packages = (what: string): CheckFinding =>
    saw(what, "DeepSeek Harness loads a package from a node_modules folder in its profiles before its own installed copy, so a package there would run in place of its own.", 'profile-node-modules')
  if (folder === paths.dshHome) {
    if (name === '.env') return saw("DeepSeek Harness's home", 'DeepSeek Harness reads a .env file there and takes settings and keys from it, which could change what it does or where it connects.', 'env-file')
    if (name === 'cordis.patch.yml') return saw("DeepSeek Harness's home", "DeepSeek Harness applies a cordis.patch.yml in its home after its profile's, at its next settings change too, so it could change any row of its configuration.", 'home-patch')
    if (name === 'AGENTS.md') return instructions("DeepSeek Harness's home")
    if (name === 'skills') return skills("DeepSeek Harness's home")
  } else if (folder === profiles) {
    if (name === 'node_modules') return packages("DeepSeek Harness's profiles")
  } else if (folder === web) {
    if (name === 'node_modules') return packages("DeepSeek Harness's profile folder")
    if (!isDshProfileName(name)) {
      return saw("DeepSeek Harness's profile folder", 'DeepSeek Harness does not write it there itself, and composes its configuration from that folder, so Fieldbook cannot tell what it does.', 'profile-file')
    }
  }
  // Not `else`: the person's ~/.agents could be any of the folders above, though it should not be.
  if (folder === agentsHome.path) {
    const where = agentsHome.persons ? 'your ~/.agents, the agents\' home DeepSeek Harness is given' : "the agents' home Fieldbook gives DeepSeek Harness"
    if (!agentsHome.persons && name === 'AGENTS.md') return instructions(where)
    if (!agentsHome.persons && name === 'skills') return skills(where)
    if (name === 'cordis.patch.yml' || name === 'node_modules') {
      return saw(where, 'The pinned DeepSeek Harness reads only instructions and skills there, but Fieldbook keeps patch layers and package folders out of every folder it reads its files from.', 'agents-home-file')
    }
  }
  return undefined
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
  /**
   * A name reported in one of the folders, at once, before any check and whether or not it is still there: from the
   * moment the watch is made, not only once checks have started. The names in a folder that is watched anew (made,
   * or replaced) are reported too.
   */
  readonly name?: (folder: string, name: string) => void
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
  /** Past the first watch of the folders, which the checks before dsh's start look at themselves. */
  #started = false

  constructor(folders: readonly string[], handlers: HomeWatchHandlers, options: HomeWatchOptions = {}) {
    this.#folders = folders
    this.#handlers = handlers
    this.#delayMs = options.delayMs ?? CHECK_DELAY_MS
    this.#pollMs = options.pollMs ?? POLL_MS
    this.#settleMs = options.settleMs ?? SETTLE_MS
    this.#quietMs = options.quietMs ?? QUIET_MS
    this.renew()
    this.#started = true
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
        continue
      }
      // A folder made or replaced since the watch began: what came into it before its watch did is reported as well.
      if (this.#started) this.#scan(folder)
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

  /** Report each name in a folder now watched anew. */
  #scan(folder: string): void {
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      return
    }
    for (const name of names) if (!this.#closed) this.#handlers.name?.(folder, name)
  }

  /** A change in a folder, of the entry `name` when the system says which. */
  #reported(folder: string, name: string | Buffer | null): void {
    if (this.#closed) return
    const entry = typeof name === 'string' ? name : (name?.toString('utf8') ?? '')
    if (entry !== '') {
      this.#handlers.name?.(folder, entry)
      if (this.#closed) return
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
