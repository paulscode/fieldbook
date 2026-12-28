// What setup and doctor find out about this computer: the system and its architecture, glibc or the macOS version,
// free space, git, a proxy in the environment, and whether a folder is on PATH. Each reads; none changes anything (on
// macOS, nothing here runs Apple's stand-in git, which opens a dialog to install the command line tools).
import { spawnSync } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync, statSync, statfsSync } from 'node:fs'
import { release, version as osVersion } from 'node:os'
import { delimiter, dirname, isAbsolute, join, win32 } from 'node:path'
import { appleToolsInstalled, findGit, gitSearch, windowsGitFolders, windowsSecurityReader } from '@fieldbook/shared'

/** Node 24 needs glibc 2.28 or newer (its official Linux builds are made against it). */
export const GLIBC_NEEDED = '2.28'

/** Node 24 needs macOS 13.5 or newer (its MACOSX_DEPLOYMENT_TARGET); setup.sh checks it before Node runs. */
export const MACOS_NEEDED = '13.5'

/**
 * The oldest Windows Fieldbook takes: Windows 10 version 1809 (build 17763), which Node 24 runs on and whose features
 * the sandbox uses. Windows 11 is what it is tested on (DESIGN-platforms D4); setup.ps1 checks this before Node runs.
 */
export const WINDOWS_NEEDED = { build: 17763, name: 'Windows 10 version 1809' } as const

/** Windows' build number (26100 in 10.0.26100), from Node; `undefined` where it cannot be told. */
export function windowsBuild(said: string = release()): number | undefined {
  const match = /^10\.0\.(\d+)/.exec(said)
  return match === null ? undefined : Number(match[1])
}

/** Windows in the person's words: "Windows 11 (build 26100)", or the server edition Node names. */
export function windowsVersionLine(said: string = release(), name: string = osVersion()): string {
  const build = windowsBuild(said)
  if (build === undefined) return `Windows ${said}`
  if (/server/i.test(name)) return `${name} (build ${build})`
  return `Windows ${build >= 22000 ? '11' : '10'} (build ${build})`
}

/** Free space DeepSeek Harness needs where the Fieldbook home is: under 1 GB installed, npm's cache of it, and room to unpack. */
export const SPACE_NEEDED = 1_500_000_000

/** Below this, with everything installed, doctor says space is short: sessions and logs grow. */
export const SPACE_LOW = 200_000_000

export interface OsRelease {
  /** PRETTY_NAME, such as "Ubuntu 24.04.1 LTS". */
  readonly name: string | undefined
  /** ID, such as "ubuntu". */
  readonly id: string | undefined
  /** ID_LIKE, such as ["debian"]. */
  readonly like: readonly string[]
  readonly versionId: string | undefined
}

/** Read /etc/os-release's text: `KEY=value` lines, the value bare or in quotes. */
export function parseOsRelease(text: string): OsRelease {
  const fields = new Map<string, string>()
  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim())
    if (match === null) continue
    const raw = match[2] ?? ''
    const quoted = /^(["'])(.*)\1$/.exec(raw)
    fields.set(match[1] ?? '', (quoted === null ? raw : (quoted[2] ?? '')).replace(/\\(["$`\\])/g, '$1'))
  }
  const like = (fields.get('ID_LIKE') ?? '').split(/\s+/).filter((word) => word !== '')
  return { name: fields.get('PRETTY_NAME') ?? fields.get('NAME'), id: fields.get('ID'), like, versionId: fields.get('VERSION_ID') }
}

/** /etc/os-release, or nothing known when it cannot be read. */
export function osRelease(): OsRelease {
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      return parseOsRelease(readFileSync(file, 'utf8'))
    } catch {
      // the next one
    }
  }
  return { name: undefined, id: undefined, like: [], versionId: undefined }
}

/** macOS's version, such as "15.5", from sw_vers; `undefined` where it cannot be told (or this is not macOS). */
export function macosVersion(): string | undefined {
  const result = spawnSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 10_000 })
  const version = result.status === 0 ? result.stdout.trim() : ''
  return /^\d+(\.\d+)*$/.test(version) ? version : undefined
}

/** The system in the person's words: "macOS 15.5", or Linux's own name ("Ubuntu 24.04.1 LTS"). */
export function systemName(platform: NodeJS.Platform = process.platform, os: OsRelease = osRelease(), macos?: string): string {
  if (platform === 'win32') return windowsVersionLine()
  if (platform === 'darwin') {
    const version = macos ?? macosVersion()
    return version === undefined ? 'macOS' : `macOS ${version}`
  }
  return os.name ?? 'Linux'
}

/** The architecture in the person's words. */
export function architectureName(arch: string): string {
  return arch === 'x64' ? 'x86-64' : arch === 'arm64' ? 'arm64' : arch
}

/** The glibc this Node runs on, as Node itself reports it; `undefined` on a system without glibc (musl). */
export function glibcVersion(): string | undefined {
  const header = (process.report.getReport() as { header?: { glibcVersionRuntime?: unknown } }).header
  return typeof header?.glibcVersionRuntime === 'string' ? header.glibcVersionRuntime : undefined
}

/** Whether version `found` (such as "2.39") is `needed` or newer. */
export function versionAtLeast(found: string, needed: string): boolean {
  const parts = (text: string): number[] => text.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const [a, b] = [parts(found), parts(needed)]
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return true
}

/**
 * The free space for a folder, from the nearest folder of it that exists.
 * @returns the bytes free to this user, and the folder measured; `undefined` when nothing could be measured.
 */
export function freeSpace(folder: string): { readonly bytes: number; readonly measured: string } | undefined {
  for (let current = folder; isAbsolute(current); current = dirname(current)) {
    try {
      if (statSync(current).isDirectory()) {
        const stats = statfsSync(current)
        return { bytes: stats.bavail * stats.bsize, measured: current }
      }
    } catch {
      // not there yet: its parent
    }
    if (current === dirname(current)) break
  }
  return undefined
}

/** A number of bytes in GB or MB, one decimal: "1.5 GB", "310 MB". */
export function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  return `${Math.round(bytes / 1e6)} MB`
}

/**
 * git's version, from `git --version`; `undefined` when git cannot be run. On macOS, `/usr/bin/git` is a stand-in
 * that opens a dialog to install Apple's command line tools when they are not there, so it is run only where
 * `xcode-select -p` says they are (appleToolsInstalled); a git elsewhere on PATH (Homebrew's) is run as it is.
 */
export function gitVersion(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, { toolsInstalled = appleToolsInstalled, standIn = isAppleStandIn }: { toolsInstalled?: () => boolean; standIn?: (path: string) => boolean } = {}): string | undefined {
  let git = 'git'
  if (platform === 'darwin') {
    const found = onPath('git', env)
    if (found === undefined || (standIn(found) && !toolsInstalled())) return undefined
    git = found
  }
  const result = spawnSync(git, ['--version'], { encoding: 'utf8', env, timeout: 10_000 })
  if (result.status !== 0) return undefined
  return /git version (\S+)/.exec(result.stdout)?.[1] ?? result.stdout.trim()
}

/** Whether Apple's command line tools (or Xcode) are installed, by `xcode-select -p`: the shared core's. */
export { appleToolsInstalled }

/** The programs in /usr/bin that macOS makes stand-ins for the command line tools: git is one. */
export function isAppleStandIn(path: string): boolean {
  let real = path
  try {
    real = realpathSync(path)
  } catch {
    // as named
  }
  return dirname(real) === '/usr/bin'
}

/** The first file named `program` that may be run, in the folders of this environment's PATH. */
function onPath(program: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const folder of (env['PATH'] ?? '').split(':')) {
    if (folder === '' || !isAbsolute(folder)) continue
    try {
      accessSync(join(folder, program), constants.X_OK)
      return join(folder, program)
    } catch {
      // not in this folder
    }
  }
  return undefined
}

/**
 * The version of the git Fieldbook's undo will use: on macOS the one the shared core's findGit takes (Apple's, where its
 * command line tools are, or Homebrew's, by the trust rule), not merely the first on PATH; elsewhere gitVersion's.
 * @param find - on macOS, how it is found (tests give one).
 */
export async function undoGitVersion(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, find?: () => Promise<string | undefined>): Promise<string | undefined> {
  if (platform === 'win32') return (find ?? (() => windowsUndoGit(env)))()
  if (platform !== 'darwin') return gitVersion(env, platform)
  return (find ?? (async () => (await findGit(gitSearch('darwin')))?.version))()
}

/**
 * Windows: the git undo will use, by the shared core's findGit (Git for Windows where its installer puts it, trusted by
 * who may change it, which needs koffi from Fieldbook's copy of dsh). Before DeepSeek Harness is installed (a first
 * setup's step 1) the trust cannot be read yet: the first git.exe found there is named, as git found there.
 */
async function windowsUndoGit(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (windowsSecurityReader() !== undefined) return (await findGit(gitSearch('win32', undefined, env)))?.version
  for (const folder of windowsGitFolders(env)) {
    const path = win32.join(folder, 'git.exe')
    try {
      accessSync(path)
    } catch {
      continue
    }
    const result = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    const found = result.status === 0 ? /git version (\S+)/.exec(result.stdout)?.[1] : undefined
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * What setup and doctor say of git: its version, or how to get it. Fieldbook's undo uses it, on Linux and on macOS
 * (where it takes Apple's, or Homebrew's: the shared core's gitSearch).
 */
export function gitWords(version: string | undefined, platform: NodeJS.Platform = process.platform, os?: OsRelease): { readonly mark: 'ok' | 'warn'; readonly headline: string; readonly lines: readonly string[] } {
  if (version !== undefined) return { mark: 'ok', headline: `git ${version} (Fieldbook's undo uses it)`, lines: [] }
  return { mark: 'warn', headline: "git is not installed: Fieldbook's undo needs it.", lines: [gitInstallHint(platform, os)] }
}

/** How to get git, as a sentence: the system's package (installCommand), or on macOS Apple's command line tools. */
export function gitInstallHint(platform: NodeJS.Platform = process.platform, os?: OsRelease): string {
  if (platform === 'win32') return 'Install Git for Windows (https://git-scm.com, or winget install Git.Git), for everyone on this computer or for you alone; undo takes it from where its installer puts it, once nobody but you, SYSTEM and the administrators can change it.'
  if (platform === 'darwin') return "Install Apple's command line tools, which have it: xcode-select --install (or git from Homebrew: brew install git; undo uses Homebrew's when its folders are yours and the admin group's, as Homebrew makes them, and nobody else can write to them)."
  return `Install it: ${installCommand(os ?? osRelease(), 'git') ?? "install the package git with your system's package manager"}.`
}

/** The proxy variables set in the environment, by name: dsh would send its requests through them. */
export function proxyVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].includes(name.toUpperCase()) && (env[name] ?? '') !== '')
    .sort()
}

/** Whether a folder is on the PATH of this environment, as written or through a link (on Windows, in any case). */
export function isOnPath(folder: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  if (platform === 'win32') {
    const key = (path: string): string => win32.normalize(path).replace(/\\+$/, '').toLowerCase()
    const target = key(real(folder))
    const value = env['PATH'] ?? env['Path'] ?? ''
    return value.split(';').some((entry) => entry !== '' && (key(entry) === key(folder) || key(real(entry)) === target))
  }
  const target = real(folder)
  return (env['PATH'] ?? '').split(delimiter === ';' ? ';' : ':').some((entry) => entry !== '' && (entry === folder || real(entry) === target))
}

/**
 * How to install a package on this system, as one command, from /etc/os-release; `undefined` when the system's
 * package manager is not one of the usual ones.
 */
export function installCommand(os: OsRelease, pkg: string): string | undefined {
  const family = [os.id ?? '', ...os.like]
  if (family.some((name) => ['debian', 'ubuntu', 'linuxmint', 'pop'].includes(name))) return `sudo apt install ${pkg}`
  if (family.some((name) => ['fedora', 'rhel', 'centos', 'rocky', 'almalinux'].includes(name))) return `sudo dnf install ${pkg}`
  if (family.some((name) => ['arch', 'manjaro', 'endeavouros'].includes(name))) return `sudo pacman -S ${pkg}`
  if (family.some((name) => name.startsWith('opensuse') || name === 'suse' || name === 'sles')) return `sudo zypper install ${pkg}`
  return undefined
}
