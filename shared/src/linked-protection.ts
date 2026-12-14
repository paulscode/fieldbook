// Hard-linked files kept read-only to commands, on Linux and macOS (SEC3).
//
// A file in a project that is a hard link (pnpm links node_modules into its store, ~/.local/share/pnpm/store or
// ~/Library/pnpm/store) is one file with a second name outside the project: a command that writes through the name in
// the project changes the file everywhere, and every other project that uses it runs what it wrote, outside the sandbox.
// Windows keeps commands from them in its grant (windows/acl.ts). Here, the supervisor looks through each folder a
// session works in (findLinkedFiles) and writes what to keep read-only into a file of the data folder, which commands do
// not see (linkedFilesFileOf); the sandbox script reads it as each command starts (sandbox-runner.ts on Linux,
// seatbelt-runner.ts on macOS):
//
// - On Linux, each such file or folder is mounted read-only on itself, after the project is mounted writable. bwrap reads
//   the whole mount table again for each mount it makes (about 0.6 ms a mount, and more as the table grows: 1000 files
//   one by one took 1.2 s a command, measured with bwrap 0.9), and takes 9000 arguments at most, with `--args` too. So
//   files are not mounted one by one past a few: a folder that holds nothing but hard-linked files, folders and links
//   (pnpm's node_modules/.pnpm/<package>) is mounted read-only whole, and where that is still more than
//   MAX_LINKED_MOUNTS mounts, the folder that holds the most of them, deepest first, is mounted whole instead, with what
//   else is in it (pnpm's node_modules/.pnpm, with its lock.yaml). Never the session's folder itself: then commands may
//   not write in it at all.
// - Each folder on the way to one of them, in the project, is mounted on itself (writable, as it was): a mount point
//   cannot be renamed nor removed, so no command can move a protected file's folder aside while another command starts
//   and have that one keep something else read-only in its place. Within one command a protected file is one mount, and
//   a hard link from it, or from anything outside the project's mount, fails (EXDEV), as renaming over it does (EBUSY).
// - On macOS, the same paths are denied to every write (`file-write*`: data, mode, times, extended attributes, removal,
//   a rename onto or from them), and the folders on the way to them to being renamed or removed (a rule on the folder
//   itself, not what is in it). Seatbelt matches the path the kernel resolved, so a link to one, or another case of
//   its name, gets nowhere; and a hard link to one is a write to it. Seatbelt compiles the rules each time: 256 such
//   rules took 87 ms a command, 2000 did not fit its 64 KiB limit (macOS 15.5), so the same plan, with the same limit.
//
// Fails closed. A folder not looked through yet, or not whole (a folder in it that cannot be read, a name that is not
// valid UTF-8, more than MAX_LINK_ENTRIES entries), or with hard links in more places than can be kept read-only, is
// mounted read-only whole for commands (on macOS, not allowed to them for writes), and each command says why. A file
// whose every name the walk found in the folder (cargo's target/debug/app and deps/app-<hash>, ccache, `cp -al`) is the
// project's own and stays writable. The supervisor looks through a folder when a session starts in it (not one where
// only sessions in Full access began) and before each tool call where it has not yet (the guard's session-folder
// question waits for it, up to LINKED_WAIT_MS). Before each tool call it also compares what it found: a kept path no
// longer the one found, or something new at the top of the folder or in a folder on the way that could be a hard link
// to elsewhere (looked at for up to QUICK_LOOK_MS: a file with one name, a link, a new folder with none such in it are
// taken in at once), makes the folder read-only to commands until a new look ends, however long it takes, and no look
// begun before can put an older plan back (generations). Every LINKED_AGAIN_MS a look runs in the background, the plan
// staying meanwhile. A path a command finds moved since the last look is not mounted: the command does not run. Hard
// links made while a session runs deeper than the folder and the folders on the way (a `pnpm install` in a terminal,
// in a workspace's package) are kept read-only from the next look on, not before; and a command started before that
// look does not hold them.
import { lstat, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, posix } from 'node:path'
import { writeFileAtomic } from './atomic.ts'
import type { ControlHandler } from './agent/control.ts'
import type { CheckFinding } from './agent/files.ts'
import { findLinkedFiles, LINKED_FILES_CODE, MAX_LINK_ENTRIES } from './linked-files.ts'
import type { LinkedFiles } from './linked-files.ts'
import type { FieldbookPaths } from './paths.ts'

/** The most mounts (Linux) or rules (macOS) a folder's hard-linked files are kept read-only with. */
export const MAX_LINKED_MOUNTS = 32

/** How often a folder in use is looked through again, at most, when nothing found has changed (ms). */
export const LINKED_AGAIN_MS = 10 * 60_000

/** How often a folder commands could only read is looked through again, at most (ms). */
export const LINKED_REFUSED_AGAIN_MS = 60_000

/**
 * How long a tool call looks at what is new in the folder and the folders on the way, at most (ms), before it takes it
 * as a reason for a whole look (commands can only read the folder until that ends).
 */
export const QUICK_LOOK_MS = 1_000

/** The most entries a new folder is walked for, there. */
const QUICK_LOOK_ENTRIES = 100_000

/** How long a tool call waits for a look Fieldbook must make first (ms): within the guard's 10 s. */
export const LINKED_WAIT_MS = 8_000

/** The most folders the file keeps: those used last. */
const MAX_RECORDED_FOLDERS = 100

/** The file the sandbox script reads the plan of each folder from, in the data folder (which commands do not see). */
export function linkedFilesFileOf(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return posix.join(paths.dataDir, LINKED_FILES_FILE)
}

/** Its name in the data folder (uninstall removes it). */
export const LINKED_FILES_FILE = 'linked-files'

/** What to keep read-only in one folder: absolute paths, each on one line. */
export interface LinkedPlan {
  /** The folders on the way to the others, shallowest first: mounted on themselves (Linux), not renamed (macOS). */
  readonly pins: readonly string[]
  /** Files kept read-only one by one. */
  readonly files: readonly string[]
  /** Folders kept read-only whole. */
  readonly folders: readonly string[]
}

export type LinkedPlanResult = { readonly ok: true; readonly plan: LinkedPlan } | { readonly ok: false; readonly why: string }

/**
 * How to have pnpm copy packages rather than link them, for pnpm 10 to 12: the setting in pnpm-workspace.yaml (pnpm 12
 * no longer reads it from .npmrc), then an install outside the sandbox.
 */
export const PNPM_COPY_ADVICE = "set packageImportMethod: copy in the project's pnpm-workspace.yaml (pnpm 10 and later) and install again"

/** What hard links are, in the words every message uses. */
const WHAT = "files that are also somewhere else (hard links, such as pnpm's node_modules), which it keeps commands from changing"

/** Why a command can only read a folder: the look was not whole. */
export function partialWhy(found: Pick<LinkedFiles, 'unreadable' | 'undecodable'>, maxEntries: number): string {
  if (found.undecodable !== undefined && found.undecodable.length > 0) {
    return `Fieldbook could not look through all of it for ${WHAT}: ${found.undecodable.slice(0, 2).join('; ')}, so it cannot name what is there. Rename it`
  }
  if (found.unreadable.length > 0) {
    return `Fieldbook could not look through all of it for ${WHAT}: it could not read ${found.unreadable.slice(0, 2).join('; ')}. Make that readable, or open a session in a folder that does not hold it`
  }
  return `it is too big for Fieldbook to look through whole (more than ${String(maxEntries)} files and folders) for ${WHAT}: open a session in a smaller folder`
}

/** Why a command can only read a folder: too many places to keep read-only. */
export const TOO_MANY_WHY = `it has ${WHAT.replace(', which it keeps commands from changing', '')} in too many places for Fieldbook to keep them all read-only: to have pnpm copy packages rather than link them, ${PNPM_COPY_ADVICE}, outside the sandbox`

/** Why a command can only read a folder: what was kept moved, and the folder is being looked through again. */
export const MOVED_WHY = 'files Fieldbook keeps read-only in it (files that are also somewhere else, hard links, such as pnpm\'s node_modules) moved since it looked, and it is looking through it again: try again in a moment'

/** Why a command can only read a folder: something new may be a hard link, and the folder is being looked through again. */
export const GROWN_WHY = "something new in it may be a file that is also somewhere else (a hard link, such as an install outside the sandbox makes in pnpm's node_modules), and Fieldbook is looking through it again: try again in a moment"

/** Why a command can only read a folder whose path is not valid UTF-8. */
export const NOT_UTF8_WHY = 'its path is not valid UTF-8, so Fieldbook cannot name it in what it keeps read-only to commands: rename it, or open a session in another folder'

/** Why a command can only read a folder: a path the script cannot read one line at a time. */
export const LINE_BREAK_WHY = 'a file in it that is also somewhere else (a hard link) has a line break in its path, which Fieldbook cannot keep read-only: rename it, or remove the link'

/** A path the plan's file can hold: on one line. */
function oneLine(path: string): boolean {
  return !/[\n\r]/.test(path)
}

/**
 * What to keep read-only in a folder, for the hard-linked files found in it: each file, or the highest folder above it
 * that holds nothing of the project's own at any depth (no file with a single name: `mixed` says which folders hold
 * one); then, while that and the folders on the way to them (`pins`) are more than `maxMounts`, the deepest folder that
 * holds two or more of them (the most first, at one depth) instead of those, then one or more. Never `root` itself.
 * @param root - the folder, as the system names it (links followed), without a slash at its end.
 * @param files - every hard-linked file in it (absolute, in it).
 * @param mixed - the folders that hold a file of the project's own (findLinkedFiles' `mixed`).
 */
export function planLinkedFiles(root: string, files: readonly string[], mixed: readonly string[], maxMounts = MAX_LINKED_MOUNTS): LinkedPlanResult {
  const inRoot = (path: string): boolean => path.startsWith(root === '/' ? '/' : `${root}/`) && path !== root
  // A folder is dirty when it, or a folder in it, holds a file of the project's own; every folder above a dirty one is.
  const dirty = new Set<string>([root])
  for (const folder of mixed) {
    for (let at = folder; inRoot(at) && !dirty.has(at); at = posix.dirname(at)) dirty.add(at)
  }
  // Each file, or the highest clean folder above it.
  const items = new Set<string>()
  const topOf = new Map<string, string | undefined>()
  const highestClean = (folder: string): string | undefined => {
    if (!inRoot(folder) || dirty.has(folder)) return undefined
    if (topOf.has(folder)) return topOf.get(folder)
    const top = highestClean(posix.dirname(folder)) ?? folder
    topOf.set(folder, top)
    return top
  }
  for (const file of files) {
    if (!inRoot(file)) continue
    items.add(highestClean(posix.dirname(file)) ?? file)
  }
  const fileSet = new Set(files)
  const folderItems = new Set([...items].filter((item) => !fileSet.has(item)))
  // The folders on the way to the items, each a node with its children (folders) and the items directly in it.
  interface Node { readonly path: string; readonly depth: number; readonly children: Node[]; readonly direct: string[]; merged: boolean }
  const nodes = new Map<string, Node>()
  const nodeOf = (path: string): Node => {
    let node = nodes.get(path)
    if (node === undefined) {
      node = { path, depth: path.split('/').length, children: [], direct: [], merged: false }
      nodes.set(path, node)
      const parent = posix.dirname(path)
      if (inRoot(parent)) nodeOf(parent).children.push(node)
    }
    return node
  }
  const tops: string[] = []
  for (const item of items) {
    const parent = posix.dirname(item)
    if (inRoot(parent)) nodeOf(parent).direct.push(item)
    else tops.push(item)
  }
  // Items and pins below a node as it is now (a merged node is one item).
  const count = (node: Node): { items: number; pins: number } => {
    let itemsBelow = node.direct.length
    let pinsBelow = 0
    for (const child of node.children) {
      if (child.merged) itemsBelow += 1
      else {
        const below = count(child)
        itemsBelow += below.items
        pinsBelow += below.pins + 1
      }
    }
    return { items: itemsBelow, pins: pinsBelow }
  }
  let mounts = items.size + nodes.size
  const byDepth = [...nodes.values()].sort((a, b) => b.depth - a.depth)
  for (const least of [2, 1]) {
    if (mounts <= maxMounts) break
    let at = 0
    while (at < byDepth.length && mounts > maxMounts) {
      const depth = byDepth[at]?.depth
      const level: { node: Node; items: number; pins: number }[] = []
      for (; at < byDepth.length && byDepth[at]?.depth === depth; at += 1) {
        const node = byDepth[at] as Node
        if (node.merged || isUnderMerged(node)) continue
        level.push({ node, ...count(node) })
      }
      level.sort((a, b) => b.items - a.items || (a.node.path < b.node.path ? -1 : 1))
      for (const { node, items: itemsBelow, pins } of level) {
        if (mounts <= maxMounts) break
        if (itemsBelow < least) continue
        node.merged = true
        mounts -= itemsBelow + pins
      }
    }
  }
  function isUnderMerged(node: Node): boolean {
    for (let at = posix.dirname(node.path); inRoot(at); at = posix.dirname(at)) if (nodes.get(at)?.merged === true) return true
    return false
  }
  if (mounts > maxMounts) return { ok: false, why: TOO_MANY_WHY }
  const pins: string[] = []
  const keptFiles: string[] = []
  const keptFolders: string[] = []
  const walk = (node: Node): void => {
    if (node.merged) {
      keptFolders.push(node.path)
      return
    }
    pins.push(node.path)
    for (const item of node.direct) (folderItems.has(item) ? keptFolders : keptFiles).push(item)
    for (const child of node.children) walk(child)
  }
  for (const item of tops) (folderItems.has(item) ? keptFolders : keptFiles).push(item)
  for (const node of nodes.values()) if (!inRoot(posix.dirname(node.path))) walk(node)
  const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  // Shallowest first: a folder mounted after one in it would hide that one's mount.
  pins.sort((a, b) => a.split('/').length - b.split('/').length || byPath(a, b))
  keptFiles.sort(byPath)
  keptFolders.sort(byPath)
  if (![...pins, ...keptFiles, ...keptFolders].every(oneLine)) return { ok: false, why: LINE_BREAK_WHY }
  return { ok: true, plan: { pins, files: keptFiles, folders: keptFolders } }
}

/** What the file holds of one folder. */
export type LinkedSection = { readonly real: string; readonly ok: true; readonly plan: LinkedPlan } | { readonly real: string; readonly ok: false; readonly why: string }

/**
 * The file's text, the sections in order: for each folder, `folder <path>`, then `ok` and one line for each path to
 * keep (`pin`, `file`, `dir`), or `refuse <why>`. A folder whose path has a line break is left out (its commands can
 * only read it).
 */
export function linkedFilesText(sections: readonly LinkedSection[]): string {
  const lines = ["# Fieldbook's plan of the hard-linked files it keeps read-only to commands, one folder a section (linked-protection.ts)."]
  for (const section of sections) {
    if (!oneLine(section.real)) continue
    lines.push(`folder ${section.real}`)
    if (section.ok) {
      lines.push('ok', ...section.plan.pins.map((path) => `pin ${path}`), ...section.plan.files.map((path) => `file ${path}`), ...section.plan.folders.map((path) => `dir ${path}`))
    } else {
      lines.push(`refuse ${section.why.replace(/[\n\r]+/g, ' ')}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** A path as it was found: the same file or folder while dev and ino are; with nothing new in a folder while mtime is. */
interface Identity {
  readonly path: string
  readonly dev: number
  readonly ino: number
  readonly mtime: number
  readonly folder: boolean
}

interface Entry {
  readonly real: string
  /** The folder as a session named it. */
  readonly shown: string
  readonly result: LinkedPlanResult
  /** How many hard-linked files were found, and some of them. */
  readonly count: number
  readonly examples: readonly string[]
  /** The folder, and each path of the plan, as they were found (the folders' times as last compared). */
  identities: readonly Identity[]
  /** The names in the folder and in each folder on the way, as last compared: what is new is looked at. */
  listings: ReadonlyMap<string, ReadonlyMap<string, string>>
  readonly lookedAt: number
  usedAt: number
}

export interface LinkedProtectionOptions {
  /** The file the sandbox script reads (linkedFilesFileOf). */
  readonly file: string
  /** The warnings for doctor and the panel, each time they change. */
  readonly findings?: ((findings: CheckFinding[]) => void) | undefined
  readonly log?: ((line: string) => void) | undefined
  /** How a folder is looked through (tests give their own). */
  readonly find?: ((real: string) => Promise<LinkedFiles>) | undefined
  readonly now?: (() => number) | undefined
  readonly maxMounts?: number | undefined
  readonly maxEntries?: number | undefined
  /**
   * Whether Fieldbook's sandbox script, which reads the plan, runs the commands (not where the sandbox could not be
   * set up): the warnings say what is kept only where it is.
   */
  readonly enforced?: (() => boolean) | undefined
}

/** The supervisor's part: looks folders through, keeps the plan of each, writes the file. */
export class LinkedProtection {
  readonly #options: LinkedProtectionOptions
  readonly #entries = new Map<string, Entry>()
  readonly #looking = new Map<string, Promise<void>>()
  /** The looks a session's start asked for, under way. */
  readonly #fresh = new Map<string, Promise<void>>()
  /** The look queued after the one under way, by folder. */
  readonly #queued = new Map<string, Promise<void>>()
  /** Each folder's generation: bumped by each look begun and each refusal, so that an older look never wins. */
  readonly #generations = new Map<string, number>()
  #writes: Promise<void> = Promise.resolve()

  constructor(options: LinkedProtectionOptions) {
    this.#options = options
  }

  #now(): number {
    return (this.#options.now ?? Date.now)()
  }

  /** The file with no folder in it, so that commands can only read every folder until it is looked through. */
  async reset(): Promise<void> {
    this.#entries.clear()
    await this.#write()
  }

  /**
   * Look a folder through where it was not, where what was found is no longer there, or where something new in the
   * folder or a folder on the way could be a hard link; again in the background where the last look is old. Until a
   * look that must come first ends, however long it takes, commands can only read the folder; this waits up to
   * `waitMs` for it. `fresh`: look again in any case (a session starting: hard links made since the last look are kept
   * from then on).
   */
  async ensure(folder: string, waitMs = 0, { fresh = false }: { readonly fresh?: boolean } = {}): Promise<void> {
    let raw: Buffer
    try {
      raw = await realpath(folder, { encoding: 'buffer' })
    } catch {
      return
    }
    const real = raw.toString('utf8')
    if (!Buffer.from(real, 'utf8').equals(raw)) {
      // The script compares the folder's path byte for byte: no plan can name it, and commands can only read it.
      if (this.#entries.get(real)?.result.ok !== false) {
        this.#bump(real)
        this.#entries.set(real, this.#entry(real, folder, { ok: false, why: NOT_UTF8_WHY }, 0, [], [], this.#now()))
        await this.#writeOrForget(real)
      }
      return
    }
    const entry = this.#entries.get(real)
    let after = fresh
    if (entry !== undefined && !fresh) {
      entry.usedAt = this.#now()
      // Refused while a look runs (or a look failed): only the look to come counts.
      if (entry.identities.length === 0) {
        await within(this.#queued.get(real) ?? this.#looking.get(real) ?? this.#look(real, folder), waitMs)
        return
      }
      const now = await this.#compare(entry, Math.min(waitMs, QUICK_LOOK_MS))
      if (now === 'same') {
        // A session's fresh look under way: its commands wait for it, as for a first look.
        const starting = this.#fresh.get(real)
        if (starting !== undefined) await within(starting, waitMs)
        else if (this.#now() - entry.lookedAt >= (entry.result.ok ? LINKED_AGAIN_MS : LINKED_REFUSED_AGAIN_MS)) void this.#look(real, folder)
        return
      }
      // A path kept is no longer the one found (moved aside, replaced), or something new could be a hard link (an
      // install outside the sandbox): the plan no longer holds. Commands can only read the folder until the look below
      // ends, however long it takes; and a look under way, which may have begun before, does not count.
      this.#bump(real)
      this.#entries.set(real, { ...entry, result: { ok: false, why: now === 'moved' ? MOVED_WHY : GROWN_WHY }, identities: [], listings: new Map() })
      await this.#writeOrForget(real)
      after = true
    }
    const looking = after ? this.#lookAfter(real, folder) : this.#look(real, folder)
    if (fresh) {
      const settled = looking.finally(() => {
        if (this.#fresh.get(real) === settled) this.#fresh.delete(real)
      })
      this.#fresh.set(real, settled)
    }
    await within(looking, waitMs)
  }

  /** A new generation of a folder's state: a look begun before it ends without effect. */
  #bump(real: string): number {
    const next = (this.#generations.get(real) ?? 0) + 1
    this.#generations.set(real, next)
    return next
  }

  /**
   * How the folder is now beside what was found: `same`, also where what is new in the folder or a folder on the way
   * is nothing that can be a hard link to elsewhere (a file with one name, a link, a folder with no such file in it,
   * looked at within `ms`; the plan then takes it in); `grown` otherwise; `moved` where a path kept is another or gone.
   */
  async #compare(entry: Entry, ms: number): Promise<'same' | 'grown' | 'moved'> {
    const now = await identify(entry.identities.map((identity) => identity.path))
    if (now === undefined || !now.every((identity, index) => identity.dev === entry.identities[index]?.dev && identity.ino === entry.identities[index]?.ino)) return 'moved'
    // A folder kept read-only whole is not looked into: whatever is new in it is read-only with it.
    const whole = new Set(entry.result.ok ? entry.result.plan.folders : [])
    const grown = now.filter((identity, index) => identity.folder && !whole.has(identity.path) && identity.mtime !== entry.identities[index]?.mtime)
    if (grown.length === 0) return 'same'
    const deadline = Date.now() + ms
    const listings = new Map(entry.listings)
    for (const folder of grown) {
      const names = await listNames(folder.path)
      const before = entry.listings.get(folder.path)
      if (names === undefined || before === undefined) return 'grown'
      // Each name new, or now another file (a file renamed over one that was there): looked at.
      for (const [name, id] of names) {
        if (before.get(name) === id) continue
        const left = deadline - Date.now()
        if (left <= 0 || !(await harmless(posix.join(folder.path, name), left))) return 'grown'
      }
      listings.set(folder.path, names)
    }
    // Nothing new can be a hard link to elsewhere: the plan holds, with the folders as they are now.
    entry.identities = entry.identities.map((identity, index) => now[index] ?? identity)
    entry.listings = listings
    return 'same'
  }

  /** Look a folder through after the look under way (or the one queued after it, once). */
  #lookAfter(real: string, shown: string): Promise<void> {
    const queued = this.#queued.get(real)
    if (queued !== undefined) return queued
    const running = this.#looking.get(real)
    if (running === undefined) return this.#look(real, shown)
    const next = running.then(() => {
      this.#queued.delete(real)
      return this.#look(real, shown)
    })
    this.#queued.set(real, next)
    return next
  }

  /** Look a folder through (once at a time), keep its plan unless a newer state came meanwhile, and write the file. */
  #look(real: string, shown: string): Promise<void> {
    const running = this.#looking.get(real)
    if (running !== undefined) return running
    const generation = this.#bump(real)
    const look = (async () => {
      try {
        const entry = await this.#lookThrough(real, shown)
        if (this.#generations.get(real) !== generation) return
        this.#entries.set(real, entry)
        await this.#writeOrForget(real)
      } catch (error) {
        this.#options.log?.(`hard links: could not look through ${real}: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        this.#looking.delete(real)
      }
    })()
    this.#looking.set(real, look)
    return look
  }

  /**
   * Write the file; where that fails, forget the folder (looked through again at the next tool call) and write the
   * others without it, or, failing that too, remove the file (commands can only read every folder).
   */
  async #writeOrForget(real: string): Promise<void> {
    try {
      await this.#write()
    } catch (error) {
      this.#options.log?.(`hard links: could not write the plan of ${real}: ${error instanceof Error ? error.message : String(error)}`)
      this.#entries.delete(real)
      try {
        await this.#write()
      } catch {
        await rm(this.#options.file, { force: true }).catch(() => undefined)
      }
    }
  }

  async #lookThrough(real: string, shown: string): Promise<Entry> {
    const maxEntries = this.#options.maxEntries ?? MAX_LINK_ENTRIES
    // The folder's own .git is read-only to commands whole (its hard links, a `git clone --local`'s objects, are safe).
    // By name as the file system compares it: without case on macOS (APFS).
    const top = posix.join(real, '.git')
    const skip = process.platform === 'darwin' ? (path: string) => path.toLowerCase() === top.toLowerCase() : (path: string) => path === top
    const find = this.#options.find ?? ((folder: string) => findLinkedFiles(folder, { limit: Number.POSITIVE_INFINITY, maxEntries, skip, mixed: true }))
    // Files that change while the folder is looked through can leave a plan of paths no longer there: looked again.
    let last: Entry | undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const lookedAt = this.#now()
      let found: LinkedFiles
      try {
        found = await find(real)
      } catch (error) {
        return this.#entry(real, shown, { ok: false, why: `Fieldbook could not look through it for ${WHAT} (${error instanceof Error ? error.message : String(error)})` }, 0, [], [], lookedAt)
      }
      const result: LinkedPlanResult = found.partial ? { ok: false, why: partialWhy(found, maxEntries) } : planLinkedFiles(real, found.files, found.mixed ?? [], this.#options.maxMounts ?? MAX_LINKED_MOUNTS)
      const paths = [real, ...(result.ok ? [...result.plan.pins, ...result.plan.files, ...result.plan.folders] : [])]
      const identities = await identify(paths)
      // The names in the folder and in each folder on the way, to tell what is new later.
      const listings = new Map<string, ReadonlyMap<string, string>>()
      const whole = new Set(result.ok ? result.plan.folders : [])
      for (const identity of identities ?? []) {
        if (!identity.folder || whole.has(identity.path)) continue
        const names = await listNames(identity.path)
        if (names !== undefined) listings.set(identity.path, names)
      }
      last = this.#entry(real, shown, result, found.count, found.files.slice(0, 3), identities ?? [], lookedAt, listings)
      // A folder gone while the walk came to it: what was in it may have moved where the walk had been.
      if (identities !== undefined && found.changed !== true) return last
    }
    return this.#entry(real, shown, { ok: false, why: `its files changed while Fieldbook looked through it for ${WHAT}` }, last?.count ?? 0, [], [], this.#now())
  }

  #entry(real: string, shown: string, result: LinkedPlanResult, count: number, examples: readonly string[], identities: readonly Identity[], lookedAt: number, listings: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map()): Entry {
    return { real, shown, result, count, examples, identities, lookedAt, usedAt: this.#now(), listings }
  }

  /** Write the file (one write at a time, each with every folder as it is then), and say the warnings. */
  #write(): Promise<void> {
    const write = async (): Promise<void> => {
      const entries = [...this.#entries.values()].sort((a, b) => b.usedAt - a.usedAt)
      for (const old of entries.slice(MAX_RECORDED_FOLDERS)) this.#entries.delete(old.real)
      const kept = entries.slice(0, MAX_RECORDED_FOLDERS)
      // Never made where the data folder is not there (uninstalled meanwhile): without it there is no sandbox to read it.
      if (!(await isFolder(dirname(this.#options.file)))) return
      await writeFileAtomic(this.#options.file, linkedFilesText(kept.map((entry) => (entry.result.ok ? { real: entry.real, ok: true, plan: entry.result.plan } : { real: entry.real, ok: false, why: entry.result.why }))), { mode: 0o600, dirMode: 0o700 })
      const enforced = this.#options.enforced?.() ?? true
      this.#options.findings?.(kept.flatMap((entry) => linkedFinding(entry, enforced)))
    }
    this.#writes = this.#writes.then(write, write)
    return this.#writes
  }
}

/** Whether a path is a folder now. */
async function isFolder(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Wait for a promise (which never rejects) for up to `ms`; not at all for 0. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return
  let timer: NodeJS.Timeout | undefined
  await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}

/** The identities of paths, or `undefined` when one is not there. */
async function identify(paths: readonly string[]): Promise<Identity[] | undefined> {
  const identities: Identity[] = []
  for (const path of paths) {
    try {
      const stats = await lstat(path)
      identities.push({ path, dev: stats.dev, ino: stats.ino, mtime: stats.mtimeMs, folder: stats.isDirectory() })
    } catch {
      return undefined
    }
  }
  return identities
}

/**
 * A folder's names, each with the device and inode of what it names, or `undefined` where it cannot be read. Only for
 * the folder and the folders on the way, which are small: a name renamed over by another file is then told apart.
 */
async function listNames(folder: string): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    const names = new Map<string, string>()
    for (const raw of await readdir(folder, { encoding: 'buffer' })) {
      // A name that is not valid UTF-8 cannot be looked at by name: a whole look then (which refuses it).
      const name = raw.toString('utf8')
      if (!Buffer.from(name, 'utf8').equals(raw)) return undefined
      try {
        const stats = await lstat(posix.join(folder, name))
        names.set(name, `${String(stats.dev)}:${String(stats.ino)}`)
      } catch {
        // Gone meanwhile: as if it never was (a name there again later is new).
      }
    }
    return names
  } catch {
    return undefined
  }
}

/**
 * Whether something new in a folder cannot be a hard link to elsewhere: a link (not followed), a file with one name,
 * or a folder in which a look within `ms` finds none, whole.
 */
async function harmless(path: string, ms: number): Promise<boolean> {
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(path)
  } catch {
    return false
  }
  if (stats.isSymbolicLink()) return true
  if (!stats.isDirectory()) return stats.nlink <= 1
  let timer: NodeJS.Timeout | undefined
  const found = await Promise.race([findLinkedFiles(path, { limit: 1, mixed: true, maxEntries: QUICK_LOOK_ENTRIES }), new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))])
  clearTimeout(timer)
  return found !== undefined && !found.partial && found.count === 0 && found.changed !== true
}

/** A path for the person: relative to the folder when it is in it. */
function shownIn(folder: string, path: string): string {
  return path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path
}

/**
 * The warning for a folder, for doctor and the panel: none for a folder with no hard links that commands may write in.
 * `enforced`: Fieldbook's sandbox script runs the commands, and keeps what the plan says.
 */
function linkedFinding(entry: Entry, enforced: boolean): CheckFinding[] {
  const folder = entry.shown
  const shown = (path: string): string => shownIn(entry.real, path)
  if (!enforced) {
    if (entry.count === 0) return []
    const more = entry.count > entry.examples.length ? `, and ${String(entry.count - entry.examples.length)} more` : ''
    return [
      {
        code: LINKED_FILES_CODE,
        row: folder,
        message:
          `${folder} has ${String(entry.count)} file${entry.count === 1 ? '' : 's'} that ${entry.count === 1 ? 'is a hard link' : 'are hard links'} (${entry.examples.map(shown).join(', ')}${more}): the same file is also somewhere else, such as pnpm's store. ` +
          "Fieldbook's sandbox, which keeps such files read-only, is not running the agent's commands here (doctor says why), so a command that changes one changes it everywhere it is, outside this folder too. " +
          `To keep them apart, have pnpm copy packages rather than link them: ${PNPM_COPY_ADVICE}.`,
        warning: true,
      },
    ]
  }
  if (!entry.result.ok) {
    return [{ code: LINKED_FILES_CODE, row: folder, message: `Commands in the sandbox can only read ${folder}, not write in it: ${entry.result.why}.`, warning: true }]
  }
  if (entry.count === 0) return []
  return [{ code: LINKED_FILES_CODE, row: folder, message: linkedFilesMessage(folder, entry.count, entry.examples.map(shown), entry.result.plan.folders.map(shown)), warning: true }]
}

/** What is said of a folder with hard-linked files that commands may write in (they cannot change those). */
export function linkedFilesMessage(folder: string, count: number, examples: readonly string[], wholeFolders: readonly string[]): string {
  const more = count > examples.length ? `, and ${String(count - examples.length)} more` : ''
  const whole = wholeFolders.length === 0 ? '' : ` Fieldbook keeps ${wholeFolders.slice(0, 3).join(', ')}${wholeFolders.length > 3 ? ` and ${String(wholeFolders.length - 3)} more folders` : ''} read-only whole, with what else is in ${wholeFolders.length === 1 ? 'it' : 'them'}.`
  return (
    `${folder} has ${String(count)} file${count === 1 ? '' : 's'} that ${count === 1 ? 'is a hard link' : 'are hard links'} (${examples.join(', ')}${more}): the same file is also somewhere else, such as pnpm's store. ` +
    `Commands in the sandbox can read ${count === 1 ? 'it' : 'them'} but not change, move or remove ${count === 1 ? 'it' : 'them'}, so removing or reinstalling node_modules there is for a terminal outside the sandbox.${whole} ` +
    "A hard link made while a session runs is kept read-only from Fieldbook's next look through the folder (within 10 minutes), not before. " +
    `To keep packages apart from pnpm's store instead, ${PNPM_COPY_ADVICE}.`
  )
}

/**
 * The folders sessions began in, by how: a folder where only sessions in Full access (no sandbox) began is not looked
 * through for them. One where a sandboxed session began, or none Fieldbook heard of (a session made in dsh's own page
 * before Fieldbook heard of it), is.
 */
export class LinkedSessions {
  readonly #sandboxed = new Set<string>()
  readonly #fullAccess = new Set<string>()

  /** A session began in `folder`, in Full access or not. */
  started(folder: string, fullAccess: boolean): void {
    ;(fullAccess ? this.#fullAccess : this.#sandboxed).add(folder)
  }

  /** Whether only sessions in Full access began in `folder`. */
  onlyFullAccess(folder: string): boolean {
    return this.#fullAccess.has(folder) && !this.#sandboxed.has(folder)
  }
}

/**
 * The session-folder rule's handler (session-folder.ts), whose answer to the guard comes once the folder's hard-linked
 * files are looked through where they must be first, for up to `waitMs`: so that the tool call's commands find the plan.
 * Not on Windows (its runner keeps them in its grant), nor for a folder the rule refuses, nor one where only sessions in
 * Full access began.
 */
export function linkedSessionFolderHandler(rule: ControlHandler, linked: Pick<LinkedProtection, 'ensure'>, { platform = process.platform, sessions, waitMs = LINKED_WAIT_MS }: { readonly platform?: NodeJS.Platform; readonly sessions?: LinkedSessions | undefined; readonly waitMs?: number } = {}): ControlHandler {
  return async (request) => {
    const answer = await rule(request)
    const folder = request['folder']
    if (platform !== 'win32' && answer['allowed'] === true && typeof folder === 'string' && sessions?.onlyFullAccess(folder) !== true) await linked.ensure(folder, waitMs)
    return answer
  }
}

/**
 * Every plan of hard-linked files forgotten, as the supervisor starts (none from an earlier one is trusted): the file
 * emptied, or removed where it cannot be written. Commands can then only read each folder until it is looked through.
 */
export async function forgetLinkedPlans(linked: Pick<LinkedProtection, 'reset'>, file: string, log: (line: string) => void): Promise<void> {
  try {
    await linked.reset()
  } catch (error) {
    log(`hard links: could not empty the plan of hard-linked files: ${error instanceof Error ? error.message : String(error)}`)
    await rm(file, { force: true }).catch((removal: unknown) => log(`hard links: could not remove it either: ${removal instanceof Error ? removal.message : String(removal)}`))
  }
}
