// One shadow repository per project folder (PLAN §4.6): a bare git repository in Fieldbook's state folder, with the
// project folder as its work tree, that only the supervisor uses. A snapshot is a tree of the folder as it is: what
// .gitignore leaves in, with files over the size limit left out, and repositories nested in it left out (git would
// open them, and run what their configuration names: git.ts). Each snapshot's tree is kept by a ref of its own, so
// that git's gc keeps it until it is let go.
//
// Files of the shadow folder, `<state>/checkpoints/<key>/` (key: the folder's real path, hashed):
//   repo/        the repository: Fieldbook's own config, info/attributes, objects and refs
//   index        its index, the stat cache that makes a snapshot after the first quick
//   hooks/       empty: git's hooks folder
//   home/        empty: git's HOME
//   state.json   the snapshots and the turns that use them
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { GitError, nulFields, runGit } from './git.ts'
import type { GitTool, ShadowLayout } from './git.ts'
import type { RawChange, TreeEntry } from './changes.ts'
import { parseNumstat, parseRawDiff } from './changes.ts'
import type { CheckpointProblem } from './types.ts'

/** The most files (left in by .gitignore) a folder may have for snapshots to be taken of it. */
export const MAX_FILES = 200_000

/** How long a snapshot may take: the first of a folder (git reads every file), and any later one. */
export const FIRST_SNAPSHOT_MS = 15 * 60_000
export const SNAPSHOT_MS = 5 * 60_000

/** The most bytes of names (skipped files, nested repositories, protected prefixes) a snapshot keeps in each list. */
export const MAX_NAMES_BYTES = 16 * 1024

/** The names of a list that fit in MAX_NAMES_BYTES, in order. */
export function namesWithin(names: readonly string[]): string[] {
  const kept: string[] = []
  let size = 0
  for (const name of names) {
    size += Buffer.byteLength(JSON.stringify(name)) + 1
    if (size > MAX_NAMES_BYTES) break
    kept.push(name)
  }
  return kept
}

/** The most bytes of one of the project's .git files read for its fingerprint. */
const GIT_FILE_BYTES = 1024 * 1024

/** The most hooks fingerprinted. */
const MAX_HOOKS = 200

/** A snapshot of the folder. */
export interface SnapshotRecord {
  readonly id: string
  /** The tree git made of the folder. */
  readonly tree: string
  readonly startedAt: number
  readonly doneAt: number
  /** Files left out for their size. */
  readonly skipped: readonly string[]
  /** Folders that are repositories of their own, left out: as many names as MAX_NAMES_BYTES holds. */
  readonly nested: readonly string[]
  /** How many there were, named or not. */
  readonly nestedTotal?: number
  /** How many files were left out for their size, named or not. */
  readonly skippedTotal?: number
  /** The state file's cap shrank this record: its lists are empty, and the turn that used it has what it needed. */
  readonly shrunk?: boolean
  /** Fingerprints of the project's own .git files: `.git/config`, `.git/hooks/<name>`, or `.git` when it is a file. */
  readonly git: Readonly<Record<string, string>>
  /** Some files could not be read (no permission): they are as they were in the snapshot before. */
  readonly unreadable: boolean
  /**
   * Folders or files in the folder that the project's git configuration names for its hooks (core.hooksPath) or
   * includes (include.path): what is under them is run, or read as configuration, by the project's own git.
   */
  readonly protectedPrefixes?: readonly string[]
}

/** A snapshot could not be taken, for a reason the panel names. */
export class SnapshotError extends Error {
  override name = 'SnapshotError'
  readonly problem: CheckpointProblem

  constructor(problem: CheckpointProblem, message: string) {
    super(message)
    this.problem = problem
  }
}

/** The shadow folder of a project folder: its key is the SHA-256 of the folder's real path. */
export function shadowKey(folder: string): string {
  return createHash('sha256').update(folder).digest('hex').slice(0, 32)
}

/** Where the files of one folder's shadow repository are. */
export function shadowLayout(root: string, folder: string): ShadowLayout & { readonly dir: string; readonly stateFile: string } {
  const dir = join(root, shadowKey(folder))
  return { folder, dir, repo: join(dir, 'repo'), index: join(dir, 'index'), hooks: join(dir, 'hooks'), home: join(dir, 'home'), stateFile: join(dir, 'state.json') }
}

/** The repository's own config: what the command line says too (git.ts), so that nothing else is in it. */
const REPO_CONFIG = ['[core]', '\trepositoryformatversion = 0', '\tbare = true', '\tlogallrefupdates = false', '\tfsmonitor = false', '[gc]', '\tauto = 0', ''].join('\n')

/**
 * Outranks every .gitattributes of the project: nothing converts a file's bytes on the way in or out, and no driver is
 * named for any path. `!diff` leaves git to tell text from binary by itself.
 */
export const INFO_ATTRIBUTES = '* -text -eol -crlf -ident -filter -working-tree-encoding !diff !merge\n'

export class ShadowRepo {
  readonly tool: GitTool
  readonly layout: ReturnType<typeof shadowLayout>

  private constructor(tool: GitTool, layout: ReturnType<typeof shadowLayout>) {
    this.tool = tool
    this.layout = layout
  }

  /**
   * Open a folder's shadow repository, making it the first time. Its config, attributes and empty folders are written
   * again each time it is opened: they are Fieldbook's, whatever was there.
   */
  static async open(tool: GitTool, root: string, folder: string): Promise<ShadowRepo> {
    const layout = shadowLayout(root, folder)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await mkdir(layout.dir, { recursive: true, mode: 0o700 })
    await mkdir(layout.hooks, { recursive: true, mode: 0o700 })
    await mkdir(layout.home, { recursive: true, mode: 0o700 })
    const empty = join(layout.dir, 'template')
    await mkdir(empty, { recursive: true, mode: 0o700 })
    const repo = new ShadowRepo(tool, layout)
    if (!(await exists(join(layout.repo, 'HEAD')))) {
      await runGit(tool, layout, ['init', '--bare', '--quiet', `--template=${empty}`, layout.repo], { timeoutMs: 30_000, noRepository: true })
    }
    await writeFile(join(layout.repo, 'config'), REPO_CONFIG, { mode: 0o600 })
    await mkdir(join(layout.repo, 'info'), { recursive: true, mode: 0o700 })
    await writeFile(join(layout.repo, 'info', 'attributes'), INFO_ATTRIBUTES, { mode: 0o600 })
    await writeFile(join(layout.repo, 'info', 'exclude'), '', { mode: 0o600 })
    await writeFile(join(layout.dir, 'folder'), `${folder}\n`, { mode: 0o600 })
    return repo
  }

  get #git() {
    return (args: readonly string[], options: Parameters<typeof runGit>[3]) => runGit(this.tool, this.layout, args, options)
  }

  /** Whether a snapshot was ever taken here: the first is slow. */
  async hasIndex(): Promise<boolean> {
    return exists(this.layout.index)
  }

  /**
   * Take a snapshot of the folder.
   * @throws SnapshotError `too-many-files`, or `failed` (git failed, or did not finish in time).
   */
  async snapshot({ maxFileBytes, signal, maxFiles = MAX_FILES }: { readonly maxFileBytes: number; readonly signal?: AbortSignal; readonly maxFiles?: number }): Promise<SnapshotRecord> {
    const startedAt = Date.now()
    const first = !(await this.hasIndex())
    const timeoutMs = first ? FIRST_SNAPSHOT_MS : SNAPSHOT_MS
    const deadline = startedAt + timeoutMs
    const left = (): number => Math.max(1000, deadline - Date.now())
    // Only the supervisor uses this repository, one command at a time: a lock left is from a git that was killed.
    await rm(`${this.layout.index}.lock`, { force: true })
    try {
      // Files the index holds that .gitignore now leaves out (node_modules installed before the line that ignores it):
      // out of the index, before anything is counted or taken.
      const ignored = nulFields((await this.#git(['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], { timeoutMs: left(), signal, maxFields: maxFiles })).stdout)
      if (ignored.length > 0) await this.#git(['update-index', '-z', '--force-remove', '--stdin'], { input: `${ignored.join('\0')}\0`, timeoutMs: left(), signal })
      // What .gitignore leaves in that the index does not hold yet; a folder that is a repository of its own comes
      // as `name/`, and is never handed to git. The listing stops at MAX_FILES.
      const untracked = nulFields((await this.#git(['ls-files', '-z', '--others', '--exclude-standard'], { timeoutMs: left(), signal, maxFields: maxFiles })).stdout)
      const nested = untracked.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1))
      const newFiles = untracked.filter((path) => !path.endsWith('/'))
      if (newFiles.length + (await this.#indexCount()) > maxFiles) throw tooManyFiles()
      // Files the index holds that changed (or went): with the new ones, the only ones whose size may have changed.
      const modified = nulFields((await this.#git(['ls-files', '-z', '--modified'], { timeoutMs: left(), signal, maxFields: maxFiles })).stdout)
      const big = await this.#tooLarge([...newFiles, ...modified], maxFileBytes)
      const modifiedSet = new Set(modified)
      const bigTracked = big.filter((path) => modifiedSet.has(path))
      if (bigTracked.length > 0) {
        // A file that grew past the limit: out of the index, so that no snapshot holds an old copy as if it were now.
        await this.#git(['update-index', '-z', '--force-remove', '--stdin'], { input: `${bigTracked.join('\0')}\0`, timeoutMs: left(), signal })
      }
      const pathspecs = ['.', ...[...nested, ...big].map((path) => `:(exclude,literal)${path}`)]
      const added = await this.#git(['add', '--all', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: `${pathspecs.join('\0')}\0`,
        timeoutMs: left(),
        okCodes: [0, 1],
        signal,
      })
      const tree = (await this.#git(['write-tree'], { timeoutMs: left(), signal })).stdout.toString('utf8').trim()
      if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new SnapshotError('failed', 'git did not name the snapshot it made.')
      // A folder the snapshot holds files of that became a repository of its own: git lists none of those as `name/`.
      const folders = nulFields((await this.#git(['ls-tree', '-r', '-d', '-z', '--name-only', '--full-tree', tree], { timeoutMs: left(), signal, maxFields: maxFiles })).stdout)
      const nestedTracked = await this.#repositoriesAmong(folders)
      const id = snapshotId()
      await this.#git(['update-ref', `refs/fieldbook/${id}`, tree], { timeoutMs: left(), signal })
      const { prints, prefixes } = await gitFingerprints(this.layout.folder)
      return {
        id,
        tree,
        startedAt,
        doneAt: Date.now(),
        skipped: namesWithin(big),
        skippedTotal: big.length,
        nested: namesWithin([...new Set([...nested, ...nestedTracked])].sort()),
        nestedTotal: new Set([...nested, ...nestedTracked]).size,
        git: prints,
        unreadable: added.code !== 0,
        protectedPrefixes: prefixes,
      }
    } catch (error) {
      if (error instanceof SnapshotError) throw error
      if (error instanceof GitError && error.code === 'too-many') throw tooManyFiles()
      throw new SnapshotError('failed', error instanceof GitError ? `The snapshot failed: ${error.message}` : `The snapshot failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Of these folders (relative), those with a `.git` in them, looked at without following links. */
  async #repositoriesAmong(folders: readonly string[]): Promise<string[]> {
    const found: string[] = []
    const queue = [...folders]
    const worker = async (): Promise<void> => {
      for (let folder = queue.pop(); folder !== undefined; folder = queue.pop()) {
        try {
          await lstat(join(this.layout.folder, folder, '.git'))
          found.push(folder)
        } catch {
          // None there.
        }
      }
    }
    await Promise.all(Array.from({ length: 16 }, worker))
    return found
  }

  /** How many entries the index holds (its header says), 0 without one. */
  async #indexCount(): Promise<number> {
    let handle
    try {
      handle = await open(this.layout.index, 'r')
      const header = Buffer.alloc(12)
      const { bytesRead } = await handle.read(header, 0, 12, 0)
      return bytesRead === 12 && header.toString('latin1', 0, 4) === 'DIRC' ? header.readUInt32BE(8) : 0
    } catch {
      return 0
    } finally {
      await handle?.close()
    }
  }

  /** Of these paths, the plain files larger than the limit (links are not followed). */
  async #tooLarge(paths: readonly string[], maxFileBytes: number): Promise<string[]> {
    const big: string[] = []
    const queue = [...new Set(paths)]
    const worker = async (): Promise<void> => {
      for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
        try {
          const status = await lstat(join(this.layout.folder, path))
          if (status.isFile() && status.size > maxFileBytes) big.push(path)
        } catch {
          // Gone meanwhile: git sees it so too.
        }
      }
    }
    await Promise.all(Array.from({ length: 16 }, worker))
    return big.sort()
  }

  /** The changes between two snapshots' trees, with their line counts. */
  async diff(before: string, after: string): Promise<{ raw: RawChange[]; numstat: ReturnType<typeof parseNumstat> }> {
    const common = ['diff-tree', '-r', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
    const raw = parseRawDiff(nulFields((await this.#git([...common, before, after], { timeoutMs: SNAPSHOT_MS })).stdout))
    const numstat = parseNumstat(nulFields((await this.#git([...common, '--numstat', before, after], { timeoutMs: SNAPSHOT_MS })).stdout))
    return { raw, numstat }
  }

  /** The entries of a tree at these paths; a path that is not in it is not in the map. */
  async entries(tree: string, paths: readonly string[]): Promise<Map<string, TreeEntry>> {
    const found = new Map<string, TreeEntry>()
    if (paths.length === 0) return found
    const wanted = new Set(paths)
    // The whole tree, once: `ls-tree` takes no pathspec from a file, and a list of paths could be longer than a
    // command line may be.
    const fields = nulFields((await this.#git(['ls-tree', '-r', '-z', '--full-tree', tree], { timeoutMs: SNAPSHOT_MS })).stdout)
    for (const field of fields) {
      const match = /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]*)$/.exec(field)
      if (match === null) continue
      const [, mode = '', oid = '', path = ''] = match
      if (wanted.has(path)) found.set(path, { mode, oid })
    }
    return found
  }

  /** Every path of a tree. */
  async paths(tree: string): Promise<string[]> {
    return nulFields((await this.#git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', tree], { timeoutMs: SNAPSHOT_MS })).stdout)
  }

  /** An object's bytes. @throws GitError `too-large` above `maxBytes`. */
  async blob(oid: string, maxBytes: number): Promise<Buffer> {
    if (!/^[0-9a-f]{40,64}$/.test(oid)) throw new GitError('failed', 'That is not the name of an object.')
    return (await this.#git(['cat-file', 'blob', oid], { timeoutMs: 60_000, maxBytes })).stdout
  }

  /** Let snapshots go: their refs are removed. */
  async drop(ids: readonly string[]): Promise<void> {
    const lines = ids.filter((id) => SNAPSHOT_ID.test(id)).map((id) => `delete refs/fieldbook/${id}\n`)
    if (lines.length === 0) return
    await this.#git(['update-ref', '--stdin'], { input: lines.join(''), timeoutMs: 60_000 })
  }

  /** Remove what no kept snapshot (and not the index) holds. */
  async collect(): Promise<void> {
    await this.#git(['prune', '--expire=now'], { timeoutMs: 10 * 60_000 })
  }

  /** Read the folder's state file; an empty state when there is none, or it cannot be read. */
  async readState<T>(empty: T, parse: (value: unknown) => T | undefined): Promise<T> {
    try {
      return parse(JSON.parse(await readFile(this.layout.stateFile, 'utf8'))) ?? empty
    } catch {
      return empty
    }
  }

  async writeState(value: unknown): Promise<void> {
    await writeFileAtomic(this.layout.stateFile, `${JSON.stringify(value)}\n`, { mode: 0o600, dirMode: 0o700 })
  }

  /** Remove the whole shadow folder. */
  async remove(): Promise<void> {
    await rm(this.layout.dir, { recursive: true, force: true })
  }
}

const SNAPSHOT_ID = /^[0-9a-z]{1,12}-[0-9a-f]{12}$/

function tooManyFiles(): SnapshotError {
  return new SnapshotError('too-many-files', `This folder has more than ${MAX_FILES.toLocaleString('en-US')} files that .gitignore does not leave out, more than checkpoints take.`)
}

function snapshotId(): string {
  return `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** The most entries of the project's .git fingerprinted. */
const MAX_GIT_ENTRIES = 2000

/** Folders of a .git whose changes are the repository's ordinary work: its objects, refs and their logs. */
const ORDINARY_FOLDERS = new Set(['objects', 'refs', 'logs'])

/**
 * Files of a .git that change as git is used and that nothing runs or reads as configuration: its index, what HEAD and
 * the other `*_HEAD` files name, packed refs, the messages of a commit or merge, and lock files.
 */
function isOrdinaryGitFile(name: string): boolean {
  return name === 'index' || name === 'HEAD' || name.endsWith('_HEAD') || name === 'packed-refs' || name === 'COMMIT_EDITMSG' || name === 'MERGE_MSG' || name === 'SQUASH_MSG' || name === 'MERGE_MODE' || name.endsWith('.lock')
}

/**
 * Fingerprints of the project's own .git, read as bytes (a link by where it leads), never as a repository; nothing is
 * written there. `.git` itself (a folder, a file naming where the repository is, or a link), and every file in it but
 * the repository's ordinary work (isOrdinaryGitFile, ORDINARY_FOLDERS): its config, config.worktree, commondir, gitdir,
 * hooks, info/, a submodule's or worktree's config. And what its config names for hooks (core.hooksPath) and includes
 * (include.path, includeIf.*.path): inside the folder, as `prefixes` (the snapshot's diff flags what changed under
 * them); outside it, fingerprinted here.
 */
export async function gitFingerprints(folder: string): Promise<{ prints: Record<string, string>; prefixes: string[] }> {
  const prints: Record<string, string> = {}
  const prefixes: string[] = []
  const dotGit = join(folder, '.git')
  const top = await fingerprint(dotGit)
  if (top === undefined) return { prints, prefixes }
  prints['.git'] = top
  if (top !== 'folder') return { prints, prefixes }
  let count = 0
  const walk = async (at: string, name: string, depth: number): Promise<void> => {
    let entries: string[]
    try {
      entries = (await readdir(at)).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      if (count >= MAX_GIT_ENTRIES) return
      const path = join(at, entry)
      const shown = `${name}/${entry}`
      const print = await fingerprint(path)
      if (print === undefined) continue
      if (print === 'folder') {
        if (!ORDINARY_FOLDERS.has(entry) && depth < 6) await walk(path, shown, depth + 1)
        continue
      }
      if (isOrdinaryGitFile(entry) || entry.endsWith('.sample')) continue
      count += 1
      prints[shown] = print
    }
  }
  await walk(dotGit, '.git', 0)
  capPrints(prints)
  for (const file of ['config', 'config.worktree']) {
    for (const named of await namedByConfig(join(dotGit, file), folder, dotGit)) {
      const inside = relativeInside(folder, named)
      if (inside !== undefined) prefixes.push(inside)
      else for (const [key, print] of Object.entries(await fingerprintsUnder(named))) prints[`outside:${key}`] = print
    }
  }
  return { prints, prefixes: namesWithin([...new Set(prefixes)].sort()) }
}

/** The most bytes of fingerprints a snapshot records by name; the rest are folded into one, so a change still shows. */
const MAX_PRINT_BYTES = 64 * 1024

function capPrints(prints: Record<string, string>): void {
  let size = 0
  const rest = createHash('sha256')
  let folded = false
  for (const key of Object.keys(prints).sort()) {
    size += key.length + (prints[key]?.length ?? 0)
    if (size <= MAX_PRINT_BYTES) continue
    rest.update(`${key}\0${prints[key] ?? ''}\0`)
    delete prints[key]
    folded = true
  }
  if (folded) prints['.git/(the rest)'] = rest.digest('hex')
}

/** What a git config file names for hooks and includes, as absolute paths; read as text, never by git. */
async function namedByConfig(file: string, folder: string, dotGit: string): Promise<string[]> {
  let text: string
  try {
    const status = await lstat(file)
    if (!status.isFile() || status.size > GIT_FILE_BYTES) return []
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const named: string[] = []
  let section = ''
  for (const raw of text.split('\n')) {
    // A comment ends a line where it begins outside quotes (a command may hold a # or a ; inside them).
    let line = withoutComment(raw).trim()
    // A section's header, and whatever setting follows it on the same line.
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\]\s*(.*)$/.exec(line)
    if (header !== null) {
      section = (header[1] ?? '').toLowerCase()
      line = header[2] ?? ''
    }
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line)
    if (pair === null) continue
    const key = (pair[1] ?? '').toLowerCase()
    const value = (pair[2] ?? '').replace(/^"(.*)"$/, '$1').trim()
    if (value === '' || value.startsWith('~')) continue
    if (section === 'core' && key === 'hookspath') named.push(isAbsolute(value) ? value : join(folder, value))
    else if ((section === 'include' || section === 'includeif') && key === 'path') named.push(isAbsolute(value) ? value : join(dotGit, value))
    else if (isProgramSetting(section, key, value)) {
      // Every path the command names, the program and what it is given (`sh tools/fsmon.sh`): git runs it from the top
      // of the work tree, so a relative one is in the folder.
      for (const word of (value.startsWith('!') ? value.slice(1) : value).split(/\s+/)) {
        const path = word.replace(/^['"]+|['"]+$/g, '')
        if (path.includes('/') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) named.push(isAbsolute(path) ? path : join(folder, path))
      }
    }
  }
  return named.slice(0, 40)
}

/** A line of a git config file without its comment: from the first `#` or `;` outside double quotes. */
export function withoutComment(line: string): string {
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (character === '\\') {
      index += 1
      continue
    }
    if (character === '"') quoted = !quoted
    else if (!quoted && (character === '#' || character === ';')) return line.slice(0, index)
  }
  return line
}

/** A setting of a git config file whose value is a program git runs. */
function isProgramSetting(section: string, key: string, value: string): boolean {
  if (section === 'alias') return value.startsWith('!')
  if (section === 'filter') return key === 'clean' || key === 'smudge' || key === 'process'
  if (section === 'diff') return key === 'textconv' || key === 'command'
  if (section === 'merge') return key === 'driver'
  if (section === 'core') return ['fsmonitor', 'sshcommand', 'editor', 'pager', 'askpass', 'gitproxy'].includes(key)
  if (section === 'credential') return key === 'helper'
  if (section === 'sequence') return key === 'editor'
  if (section === 'gpg' || section.startsWith('gpg.')) return key === 'program'
  if (section === 'ssh') return key === 'command'
  if (section === 'pager' || section === 'web' || section === 'browser' || section === 'man' || section === 'difftool' || section === 'mergetool') return key === 'cmd' || key === 'path'
  return false
}

/** A path inside the folder, relative, `/` between parts; `undefined` when it is not inside it. */
function relativeInside(folder: string, path: string): string | undefined {
  const inside = relative(folder, path)
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
  return inside.split(sep).join('/')
}

/** Fingerprints of a file, or of the files of a folder (not below it), by their absolute paths. */
async function fingerprintsUnder(path: string): Promise<Record<string, string>> {
  const print = await fingerprint(path)
  if (print === undefined) return {}
  if (print !== 'folder') return { [path]: print }
  const prints: Record<string, string> = {}
  let entries: string[] = []
  try {
    entries = (await readdir(path)).sort().slice(0, MAX_HOOKS)
  } catch {
    return prints
  }
  for (const entry of entries) {
    const each = await fingerprint(join(path, entry))
    if (each !== undefined && each !== 'folder') prints[join(path, entry)] = each
  }
  return prints
}

/** `folder`, `link:<where it leads>`, the SHA-256 of a file's first MB and its size, or `undefined` when absent. */
async function fingerprint(path: string): Promise<string | undefined> {
  try {
    const status = await lstat(path)
    if (status.isDirectory()) return 'folder'
    if (status.isSymbolicLink()) return `link:${await readlink(path)}`
    if (!status.isFile()) return `other:${status.mode}`
    // Not through a link, and never waiting on a pipe put there meanwhile.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const buffer = Buffer.alloc(Math.min(GIT_FILE_BYTES, status.size))
      await handle.read(buffer, 0, buffer.length, 0)
      return `${createHash('sha256').update(buffer).digest('hex')}:${status.size}:${status.mode & 0o777}`
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}
