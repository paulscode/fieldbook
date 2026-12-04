// How the supervisor runs git for checkpoints (PLAN §4.6), and nothing else: git runs as the person, outside the
// sandbox, on a project folder the model may have written anything into. So nothing in that folder, and nothing in the
// environment the agent was started with, may configure it:
//
// - The repository is Fieldbook's own, in its state folder, named by --git-dir; the project is only the work tree
//   (--work-tree). The project's own .git is never read as a repository: git skips every path component named .git,
//   and with --git-dir it does not look for one.
// - The environment is made from nothing: no GIT_* variable of the person's (GIT_DIR, GIT_CONFIG_*, GIT_EXTERNAL_DIFF,
//   GIT_SSH, GIT_ASKPASS, ...), HOME and XDG_CONFIG_HOME in an empty folder of Fieldbook's, GIT_CONFIG_NOSYSTEM=1,
//   GIT_CONFIG_GLOBAL=/dev/null and GIT_ATTR_NOSYSTEM=1: no system, global or per-user configuration or attributes.
// - What configuration there is, is on the command line (the "command" scope, which outranks the repository's own file,
//   itself written by Fieldbook): no hooks (core.hooksPath names an empty folder), no fsmonitor, no untracked cache,
//   no attributes or excludes file, no line-ending conversion, no transport (protocol.allow=never), no submodule
//   recursion, no automatic gc or maintenance, and the folder and the repository named safe whoever owns them.
// - Attributes the project's .gitattributes sets cannot name a program: a filter, a diff or a merge driver runs only
//   when configuration defines it, and none is defined anywhere git reads here. As well, the repository's
//   info/attributes, which outranks every .gitattributes, unsets filter, diff, merge, text, eol, ident and
//   working-tree-encoding for every path, so that a file is stored byte for byte as it is on disk.
// - A folder inside the project that is a repository of its own (a nested .git) is never handed to git: git opens it
//   to read its HEAD, and with it its configuration, whose core.fsmonitor it then runs (shown: store.ts keeps such
//   folders out of every command, and the tests plant one).
import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

/** The oldest git with what the snapshots use (`git add --pathspec-from-file`). */
export const OLDEST_GIT: readonly [number, number] = [2, 25]

/** A git program found on this computer. */
export interface GitTool {
  /** Its absolute path. */
  readonly path: string
  /** `2.43.0`. */
  readonly version: string
}

/** Where one shadow repository's files are. */
export interface ShadowLayout {
  /** The project folder: the work tree, by its real path. */
  readonly folder: string
  /** The repository (bare), in Fieldbook's state folder. */
  readonly repo: string
  /** Its index file. */
  readonly index: string
  /** An empty folder: git's hooks folder. */
  readonly hooks: string
  /** An empty folder: git's HOME and XDG_CONFIG_HOME. */
  readonly home: string
}

export type GitErrorCode = 'timeout' | 'failed' | 'too-large' | 'spawn'

export class GitError extends Error {
  override name = 'GitError'
  readonly code: GitErrorCode
  /** The end of what git wrote to its error output. */
  readonly stderr: string

  constructor(code: GitErrorCode, message: string, stderr = '') {
    super(message)
    this.code = code
    this.stderr = stderr
  }
}

/**
 * Find git: the first `git` that can be run in one of the PATH's absolute folders (a relative folder, which would be
 * looked up from wherever the supervisor runs, is passed over), at OLDEST_GIT or newer.
 * @returns the program, or `undefined` when there is none, or only an older one.
 */
export async function findGit(pathVariable: string | undefined, { run = gitVersion }: { run?: (path: string) => Promise<string | undefined> } = {}): Promise<GitTool | undefined> {
  const folders = (pathVariable ?? '').split(delimiter).filter((folder) => folder !== '' && isAbsolute(folder))
  for (const folder of folders.length === 0 ? ['/usr/bin', '/bin'] : folders) {
    const path = join(folder, 'git')
    try {
      await access(path, constants.X_OK)
    } catch {
      continue
    }
    const version = await run(path)
    if (version !== undefined && isRecentEnough(version)) return { path, version }
    return undefined
  }
  return undefined
}

/** Whether `2.43.0` (or `2.43.0.windows.1`) is OLDEST_GIT or newer. */
export function isRecentEnough(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version)
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > OLDEST_GIT[0] || (major === OLDEST_GIT[0] && minor >= OLDEST_GIT[1])
}

/** `git --version`, run with the same empty environment as every other call; `undefined` when it fails. */
async function gitVersion(path: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(path, ['--version'], { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (out.length < 200) out += chunk
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(undefined)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const match = /^git version (\S+)/.exec(out.trim())
      resolve(code === 0 && match !== null ? match[1] : undefined)
    })
  })
}

/**
 * The configuration every call is given on its command line. The repository's own config file says the same
 * (store.ts writes it), but the command line is what holds whatever that file says.
 */
export function gitConfigArgs(layout: ShadowLayout): string[] {
  const settings: [string, string][] = [
    ['core.hooksPath', layout.hooks],
    ['core.fsmonitor', 'false'],
    ['core.untrackedCache', 'false'],
    ['core.splitIndex', 'false'],
    ['core.attributesFile', '/dev/null'],
    ['core.excludesFile', '/dev/null'],
    ['core.autocrlf', 'false'],
    ['core.safecrlf', 'false'],
    ['core.symlinks', 'true'],
    ['core.fileMode', 'true'],
    ['core.ignoreCase', 'false'],
    ['core.precomposeUnicode', 'false'],
    ['core.quotePath', 'false'],
    ['core.bigFileThreshold', '512m'],
    ['core.logAllRefUpdates', 'false'],
    ['protocol.allow', 'never'],
    ['submodule.recurse', 'false'],
    ['diff.ignoreSubmodules', 'all'],
    ['diff.renames', 'false'],
    ['gc.auto', '0'],
    ['gc.autoDetach', 'false'],
    ['maintenance.auto', 'false'],
    ['commit.gpgSign', 'false'],
    ['advice.addEmbeddedRepo', 'false'],
    ['advice.addIgnoredFile', 'false'],
    ['safe.directory', layout.folder],
    ['safe.directory', layout.repo],
  ]
  return [`--git-dir=${layout.repo}`, `--work-tree=${layout.folder}`, ...settings.flatMap(([key, value]) => ['-c', `${key}=${value}`])]
}

/** The environment every call is given: made from nothing (none of the person's variables). */
export function gitEnvironment(layout: ShadowLayout): Record<string, string> {
  return {
    PATH: '/usr/bin:/bin',
    HOME: layout.home,
    XDG_CONFIG_HOME: layout.home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_INDEX_FILE: layout.index,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
  }
}

export interface RunOptions {
  /** What git reads on its standard input. */
  readonly input?: string | Buffer
  /** Killed after this long. */
  readonly timeoutMs: number
  /** The most it may write to its standard output; more, and it is killed (`too-large`). */
  readonly maxBytes?: number
  /** Exit codes that are not a failure; `[0]` when left out. */
  readonly okCodes?: readonly number[]
  readonly signal?: AbortSignal
  /** Without --git-dir and --work-tree: for `init`, which is given the repository's path itself. */
  readonly noRepository?: boolean
}

/** What a call wrote. */
export interface GitOutput {
  readonly stdout: Buffer
  readonly stderr: string
  readonly code: number
}

/**
 * Run git on one shadow repository, with the fixed configuration and environment, in Fieldbook's empty folder (never
 * the project's).
 * @throws GitError `timeout`, `too-large`, `spawn`, or `failed` with the end of what git said.
 */
export function runGit(tool: GitTool, layout: ShadowLayout, args: readonly string[], options: RunOptions): Promise<GitOutput> {
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      const config = gitConfigArgs(layout)
      child = spawn(tool.path, [...(options.noRepository === true ? config.slice(2) : config), ...args], {
        cwd: layout.home,
        env: gitEnvironment(layout),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: false,
      })
    } catch (error) {
      reject(new GitError('spawn', `git could not be started: ${error instanceof Error ? error.message : String(error)}`))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    let failure: GitError | undefined
    let settled = false
    const kill = (why: GitError): void => {
      failure ??= why
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => kill(new GitError('timeout', `git ${args[0] ?? ''} did not finish within ${Math.round(options.timeoutMs / 1000)} s.`)), options.timeoutMs)
    const onAbort = (): void => kill(new GitError('timeout', `git ${args[0] ?? ''} was stopped.`))
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        kill(new GitError('too-large', `git ${args[0] ?? ''} wrote more than ${Math.round(maxBytes / 1024 / 1024)} MB.`))
        return
      }
      chunks.push(chunk)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000)
    })
    const finish = (outcome: GitOutput | GitError): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (outcome instanceof GitError) reject(outcome)
      else resolve(outcome)
    }
    child.on('error', (error) => finish(new GitError('spawn', `git could not be started: ${error.message}`)))
    child.on('close', (code) => {
      if (failure !== undefined) {
        finish(failure)
        return
      }
      const exit = code ?? -1
      if (!(options.okCodes ?? [0]).includes(exit)) {
        finish(new GitError('failed', `git ${args[0] ?? ''} failed (exit code ${exit}): ${lastLine(stderr)}`, stderr))
        return
      }
      finish({ stdout: Buffer.concat(chunks), stderr, code: exit })
    })
    child.stdin?.on('error', () => undefined)
    if (options.input !== undefined) child.stdin?.end(options.input)
    else child.stdin?.end()
  })
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n').filter((line) => line.trim() !== '')
  return (lines.at(-1) ?? 'no message').slice(0, 300)
}

/** Split git's NUL-separated output. */
export function nulFields(output: Buffer): string[] {
  const text = output.toString('utf8')
  const fields = text.split('\0')
  if (fields.at(-1) === '') fields.pop()
  return fields
}
