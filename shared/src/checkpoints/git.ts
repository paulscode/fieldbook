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
// - A folder inside the project that is a repository of its own (a nested .git) is never handed to git: a git command
//   that looks into one (status does, which a snapshot never runs) reads its configuration and runs its core.fsmonitor
//   (shown in the tests). store.ts keeps such folders out of every command, and reports them.
// - git itself is taken only from the system's folders (GIT_FOLDERS), by a real path nobody else can write to. On macOS
//   (MACOS_GIT_FOLDERS): Apple's (/usr/bin/git, only where Apple's command line tools are installed: otherwise it is a
//   stand-in that opens an install dialog), then Homebrew's, whose folders belong to the person and to the admin group
//   (gitTrust: group-writable only by admin, whose members can act as root anyway; never by everyone). On Windows
//   (windowsGitFolders): Git for Windows where its installer puts it, for the computer (Program Files) or for the
//   person alone (their AppData\Local\Programs), each file and folder on the way owned by the person, SYSTEM, the
//   Administrators or TrustedInstaller and changeable by nobody else (isTrustedWindowsPath).
import { spawn, spawnSync } from 'node:child_process'
import { access, constants, lstat, realpath } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import { windowsSecurityReader } from '../file-access.ts'
import { normalSid, parseSddl } from '../windows/acl.ts'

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

export type GitErrorCode = 'timeout' | 'failed' | 'too-large' | 'too-many' | 'spawn'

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
 * The only folders git is taken from: the system's own, as the sandbox script takes readlink (sandbox-runner.ts). Never
 * the PATH of whoever started the agent, which a project's own bin/ or node_modules/.bin may lead.
 */
export const GIT_FOLDERS: readonly string[] = ['/usr/bin', '/bin', '/run/current-system/sw/bin', '/run/current-system/profile/bin']

/** On macOS: Apple's, then Homebrew's (Apple silicon, then Intel). */
export const MACOS_GIT_FOLDERS: readonly string[] = ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']

/** macOS's admin group (gid 80): the people who may act as root, and the group Homebrew gives its folders. */
export const MACOS_ADMIN_GID = 80

/** Whether Apple's command line tools (or Xcode) are installed, by `xcode-select -p`, which opens no dialog. */
export function appleToolsInstalled(): boolean {
  return spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 10_000 }).status === 0
}

/**
 * Where git is looked for, and how a path is trusted, on a system: on macOS Homebrew's folders too (their group, admin,
 * may write to them), and Apple's /usr/bin/git only where the command line tools are installed.
 */
export function gitSearch(platform: NodeJS.Platform = process.platform, toolsInstalled: () => boolean = appleToolsInstalled, env: NodeJS.ProcessEnv = process.env): { folders: readonly string[]; trusted: (path: string) => Promise<boolean>; program?: string } {
  if (platform === 'win32') return { folders: windowsGitFolders(env), trusted: (path) => isTrustedGitForWindows(path), program: 'git.exe' }
  if (platform !== 'darwin') return { folders: GIT_FOLDERS, trusted: (path) => isTrustedPath(path) }
  return { folders: MACOS_GIT_FOLDERS.filter((folder) => folder !== '/usr/bin' || toolsInstalled()), trusted: (path) => isTrustedPath(path, { writableGroup: MACOS_ADMIN_GID }) }
}

/**
 * Find git: the first `git` in GIT_FOLDERS (on macOS, gitSearch's) that can be run, at OLDEST_GIT or newer, by its real
 * path, when that path and every folder above it belong to root or to the person and nobody else can write to them.
 * @returns the program, or `undefined` when there is none (or only an older one, or one others could replace).
 */
export async function findGit({ folders, run = gitVersion, trusted, program }: { folders?: readonly string[]; run?: (path: string) => Promise<string | undefined>; trusted?: (path: string) => Promise<boolean>; program?: string | undefined } = {}): Promise<GitTool | undefined> {
  const search = folders === undefined || trusted === undefined ? gitSearch() : undefined
  folders ??= search?.folders ?? GIT_FOLDERS
  trusted ??= search?.trusted ?? ((path) => isTrustedPath(path))
  program ??= search?.program ?? 'git'
  for (const folder of folders) {
    let path: string
    try {
      path = await realpath(join(folder, program))
      await access(path, constants.X_OK)
    } catch {
      continue
    }
    if (!(await trusted(path))) continue
    const version = await run(path)
    if (version !== undefined && isRecentEnough(version)) return { path, version }
  }
  return undefined
}

/**
 * Whether a real path and every folder above it belong to root or to this person, and only the owner can write them
 * (or, with `writableGroup`, that group too: macOS's admin group, for Homebrew's folders).
 */
export async function isTrustedPath(path: string, { look = lstat, writableGroup }: { look?: (path: string) => Promise<{ uid: number; gid?: number; mode: number; isDirectory(): boolean; isSymbolicLink(): boolean }>; writableGroup?: number } = {}): Promise<boolean> {
  const uid = process.getuid?.()
  for (let at = path; ; at = dirname(at)) {
    try {
      const status = await look(at)
      if (status.uid !== 0 && status.uid !== uid) return false
      // A folder others may write to is trusted only when it is root's and sticky: then nobody can remove or replace
      // what another put there. NixOS's /nix/store is so (root:nixbld, mode 1775): its builders add, never replace.
      const stickyRoot = status.isDirectory() && status.uid === 0 && (status.mode & 0o1000) !== 0
      // Homebrew's folders on macOS: the person's, writable by the admin group too; never by everyone.
      const others = writableGroup !== undefined && status.gid === writableGroup ? 0o002 : 0o022
      if ((status.mode & others) !== 0 && !status.isSymbolicLink() && !(stickyRoot && at !== path)) return false
    } catch {
      return false
    }
    if (at === dirname(at)) return true
  }
}

/**
 * Where Git for Windows' installer puts git.exe: for the computer (Program Files, 64-bit then 32-bit), or for the
 * person alone (AppData\Local\Programs\Git). Its cmd folder: the git.exe there is the one meant to be run from outside
 * Git Bash. A PortableGit unpacked anywhere else is not looked for (it could be anywhere the person may write).
 */
export function windowsGitFolders(env: NodeJS.ProcessEnv): string[] {
  const roots = [env['ProgramW6432'], env['ProgramFiles'], env['ProgramFiles(x86)']].filter((root): root is string => root !== undefined && /^[A-Za-z]:\\/.test(root))
  const local = env['LOCALAPPDATA']
  const folders = roots.map((root) => win32.join(root, 'Git', 'cmd'))
  if (local !== undefined && /^[A-Za-z]:\\/.test(local)) folders.push(win32.join(local, 'Programs', 'Git', 'cmd'))
  return [...new Set(folders.map((folder) => folder.toLowerCase()))].map((lower) => folders.find((folder) => folder.toLowerCase() === lower) ?? lower)
}

/** Who may own and change what git is taken from on Windows: SYSTEM, the Administrators, TrustedInstaller. */
const WINDOWS_TRUSTED_OWNERS = new Set(['S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'])

/**
 * The rights that let another account change what runs: any write of the file itself; on its folder, adding a file
 * too (a DLL beside git.exe is loaded by it); on each folder above, deleting or renaming what is in it, or the folder
 * itself, or its permissions or owner. Generic all and generic write count everywhere they could reach.
 */
const FILE_CHANGING = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000
const NEAREST_FOLDER_CHANGING = 0x2 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000
const FOLDER_CHANGING = 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000

/**
 * Whether one path's security (SDDL with its owner and DACL) lets only the trusted (WINDOWS_TRUSTED_OWNERS and the
 * person) change it, as `rights` counts a change.
 */
export function windowsSecurityTrusted(sddl: string, personSid: string | undefined, rights: number): boolean {
  try {
    const owner = /(?:^|\))O:(S-[0-9-]+|[A-Z]{2})/i.exec(sddl)?.[1]
    if (owner === undefined) return false
    const ownerSid = normalSid(owner)
    const person = personSid?.toUpperCase()
    const ok = (sid: string): boolean => WINDOWS_TRUSTED_OWNERS.has(sid) || (person !== undefined && sid === person)
    if (!ok(ownerSid)) return false
    const { dacl } = parseSddl(sddl)
    if (dacl === null) return false
    // Deny entries and those for what is in a folder alone do not count; an allow of another kind than `A` fails.
    return dacl.aces.every((ace) => ['D', 'OD', 'XD'].includes(ace.type) || ace.flags.includes('IO') || (ace.type === 'A' && (ok(ace.sid) || ace.sid === 'S-1-3-4' || (ace.mask !== undefined && (ace.mask & rights) === 0))))
  } catch {
    return false
  }
}

/**
 * Windows: whether git.exe at a real path, its folder and every folder above it are owned by the person, SYSTEM, the
 * Administrators or TrustedInstaller, and no other account may change them (windowsSecurityTrusted). Read through the
 * process's reader of security (file-access.ts, useWindowsSecurity); without one, nothing is trusted.
 */
export async function isTrustedWindowsPath(path: string, reader = windowsSecurityReader()): Promise<boolean> {
  if (reader === undefined) return false
  let rights = FILE_CHANGING
  for (let at = path; ; at = win32.dirname(at)) {
    try {
      if (!windowsSecurityTrusted(reader.read(at), reader.personSid, rights)) return false
    } catch {
      return false
    }
    if (at === win32.dirname(at)) return true
    rights = rights === FILE_CHANGING ? NEAREST_FOLDER_CHANGING : FOLDER_CHANGING
  }
}

/**
 * Git for Windows' cmd\\git.exe starts its mingw64\\bin\\git.exe (or the arm64 one), which is what runs: both chains
 * must be trusted, where the second is there.
 */
async function isTrustedGitForWindows(path: string): Promise<boolean> {
  if (!(await isTrustedWindowsPath(path))) return false
  const root = win32.dirname(win32.dirname(path))
  for (const bin of ['mingw64', 'clangarm64', 'mingw32']) {
    const inner = win32.join(root, bin, 'bin', 'git.exe')
    const there = await access(inner).then(() => true, () => false)
    if (there && !(await isTrustedWindowsPath(inner))) return false
  }
  return true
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
  /** The most NUL-separated fields it may write; more, and it is killed (`too-many`), without reading the rest. */
  readonly maxFields?: number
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
    let fields = 0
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
      if (options.maxFields !== undefined) {
        for (const byte of chunk) if (byte === 0) fields += 1
        if (fields > options.maxFields) {
          kill(new GitError('too-many', `git ${args[0] ?? ''} listed more than ${options.maxFields} names.`))
          return
        }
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
