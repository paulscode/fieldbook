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
import { join } from 'node:path'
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

/** The most skipped files and nested repositories a snapshot records by name. */
const MAX_NAMED = 200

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
  /** Folders that are repositories of their own, left out. */
  readonly nested: readonly string[]
  /** Fingerprints of the project's own .git files: `.git/config`, `.git/hooks/<name>`, or `.git` when it is a file. */
  readonly git: Readonly<Record<string, string>>
  /** Some files could not be read (no permission): they are as they were in the snapshot before. */
  readonly unreadable: boolean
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
  async snapshot({ maxFileBytes, signal }: { readonly maxFileBytes: number; readonly signal?: AbortSignal }): Promise<SnapshotRecord> {
    const startedAt = Date.now()
    const first = !(await this.hasIndex())
    const timeoutMs = first ? FIRST_SNAPSHOT_MS : SNAPSHOT_MS
    const deadline = startedAt + timeoutMs
    const left = (): number => Math.max(1000, deadline - Date.now())
    // Only the supervisor uses this repository, one command at a time: a lock left is from a git that was killed.
    await rm(`${this.layout.index}.lock`, { force: true })
    try {
      // What .gitignore leaves in that the index does not hold yet; a folder that is a repository of its own comes
      // as `name/`, and is never handed to git.
      const untracked = nulFields((await this.#git(['ls-files', '-z', '--others', '--exclude-standard'], { timeoutMs: left(), signal })).stdout)
      const nested = untracked.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1))
      const newFiles = untracked.filter((path) => !path.endsWith('/'))
      if (newFiles.length + (await this.#indexCount()) > MAX_FILES) {
        throw new SnapshotError('too-many-files', `This folder has more than ${MAX_FILES.toLocaleString('en-US')} files that .gitignore does not leave out, more than checkpoints take.`)
      }
      // Files the index holds that changed (or went): with the new ones, the only ones whose size may have changed.
      const modified = nulFields((await this.#git(['ls-files', '-z', '--modified'], { timeoutMs: left(), signal })).stdout)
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
      const id = snapshotId()
      await this.#git(['update-ref', `refs/fieldbook/${id}`, tree], { timeoutMs: left(), signal })
      return {
        id,
        tree,
        startedAt,
        doneAt: Date.now(),
        skipped: big.slice(0, MAX_NAMED),
        nested: nested.slice(0, MAX_NAMED),
        git: await gitFingerprints(this.layout.folder),
        unreadable: added.code !== 0,
      }
    } catch (error) {
      if (error instanceof SnapshotError) throw error
      throw new SnapshotError('failed', error instanceof GitError ? `The snapshot failed: ${error.message}` : `The snapshot failed: ${error instanceof Error ? error.message : String(error)}`)
    }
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

/**
 * Fingerprints of the project's own .git files that other programs run what is in (A11): its config and every hook,
 * or `.git` itself when it is a file (it names where the repository is) or a link. Read as bytes (a link by where it
 * leads), never as configuration; nothing is written there.
 */
export async function gitFingerprints(folder: string): Promise<Record<string, string>> {
  const prints: Record<string, string> = {}
  const dotGit = join(folder, '.git')
  const top = await fingerprint(dotGit)
  if (top === undefined) return prints
  if (top !== 'folder') {
    prints['.git'] = top
    return prints
  }
  const config = await fingerprint(join(dotGit, 'config'))
  if (config !== undefined && config !== 'folder') prints['.git/config'] = config
  let hooks: string[] = []
  try {
    if ((await lstat(join(dotGit, 'hooks'))).isDirectory()) hooks = (await readdir(join(dotGit, 'hooks'))).sort().slice(0, MAX_HOOKS)
  } catch {
    hooks = []
  }
  for (const hook of hooks) {
    if (hook.endsWith('.sample')) continue
    const print = await fingerprint(join(dotGit, 'hooks', hook))
    if (print !== undefined && print !== 'folder') prints[`.git/hooks/${hook}`] = print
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
