// Installing the pinned dsh (PLAN §3.6 step 2, §3.7): the pin's package.json and package-lock.json installed as `npm ci
// --ignore-scripts` would install them, into dsh/<version>/ in the Fieldbook home. By default Fieldbook's own installer
// does it (tarball-install.ts: each of the lockfile's tarballs fetched from the registry, checked against its sha512
// and unpacked, with npm's own tree, settings and bin links), about ten times quicker than npm ci on Windows; where it
// cannot (npm settings it does not follow, a proxy it cannot use, the download failing) before it has written a
// package's file, npm ci of the private Node's own npm does the install instead, in the same folder, and the log and
// setup say why. A tarball whose sha512 is not the lockfile's stops the install, never falling back. No package's
// install script runs either way (SPIKE.md §1: on Linux dsh needs none; on macOS the one thing they would do, the
// executable bit of node-pty's spawn-helper, is done here: restoreSpawnHelper).
//
// The install goes into a folder beside the final one, which takes the final name only once the install has finished
// and been checked: so dsh/<version> is always a whole install, and a new pin can be installed beside an older one
// that is in use (the switch to it is then one write of install.json).
//
// "Whole" means more than the versions: once the locked packages are installed (each checked against the lockfile's
// integrity hash), the SHA-256 of every file put there is listed in DSH_FILES, in the install, and a deep check reads
// every file again against that list, and finds any file that is not on it.
//
// Reading all of them again is slow where it matters most: some 95,000 files, 2.4 to 3.3 ms each on Windows with
// Defender looking at every one it is asked to open (240 to 319 s for setup run again, measured on Server 2019 and
// Windows 11 VMs), 8 to 11 s on CI's runners, which have Defender exclusions. So beside the list, DSH_STATS keeps what
// the file system says of each file when the list is made: its size, its last write time, its file ID (the inode on
// Linux and macOS) and, off Windows, its change time. A routine check (setup run again, doctor) only looks at those,
// and reads again only a file whose stats differ, which says whether it is still as listed. The full read runs where
// the install is made, where fieldbook update checks it, and with fieldbook doctor --deep.
//
// What the stats cannot see is a file rewritten in place to the same size whose times were then set back (and, on
// Windows, where the change time is not kept, its file ID kept). That takes a program that means it: the check is for
// an install that is broken or partial (npm stopped, a disk that failed, a folder copied in part, a file removed or
// edited by mistake), not for tampering by the person, who owns these files and could rewrite the lists as well (as
// doctor's help says). The agent's commands cannot write here at all: on Linux the data folder is hidden from them and
// node/ and dsh/ are mounted again read-only (sandbox-runner.ts sandboxFolders), on macOS the profile allows dsh/ only
// file-read (seatbelt-runner.ts), and on Windows the sandbox's group is given read and execute on dsh/<version> and
// nothing more (windows/acl.ts readPlan), with its token at Low integrity besides. A disk's own damage (a bit flipped
// on the platter) changes no stat either: that is what doctor --deep is for.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import { existsSync } from 'node:fs'
import { killTree, resolveDshLauncher, writeFileAtomic } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { filesIn, filesList, sha256OfFile } from './node-files.ts'
import { makeOwnFolder } from '@fieldbook/shared'
import { installFromTarballs, NpmFallback, npmCiArgs, TarballRefused } from './tarball-install.ts'
import type { Get, Target } from './tarball-install.ts'

/** The list of the install's files and their SHA-256, in the install's folder, as made right after the install. */
export const DSH_FILES = '.fieldbook-files'

/**
 * What the file system said of each file of DSH_FILES when it was made (statLine), for the routine check: its first
 * line `fieldbook-stats 1 <SHA-256 of DSH_FILES>`, so that it counts only beside the list it was made with; then
 * `<stats>  ./<path>` a line, in the list's order. An install made by an older Fieldbook has none, and is read in full
 * until setup or update writes one.
 */
export const DSH_STATS = '.fieldbook-stats'

/**
 * The stats' write in progress (writeFileAtomic's temp file beside DSH_STATS, `.fieldbook-stats.<hex>.tmp`): setup and
 * update write the stats into an install in use, so a check that runs meanwhile (doctor takes no lock), or after a
 * write that was cut short, must not take it for a file npm did not install. removeLeftovers removes one left behind.
 */
const STATS_TEMP = /^\.fieldbook-stats\.[0-9a-f]{12}\.tmp$/

/** The lists kept in the install, and the stats' write in progress: none of them npm's files. */
const LISTS = [DSH_FILES, DSH_STATS, STATS_TEMP]

const STATS_HEADER = 'fieldbook-stats 1'

/** What the install takes, as SPIKE.md §1 measured it: for the person, before it starts (the shared words). */
export { DSH_DOWNLOAD, dshDownload } from '@fieldbook/shared'

/** Folders an install was going into when it stopped: `.<version>.partial-<hex>`. */
const PARTIAL = /^\.[0-9A-Za-z.+-]+\.(partial|old)-[0-9a-f]{12}$/

interface LockPackage {
  readonly version?: unknown
  readonly optional?: unknown
  readonly dev?: unknown
  readonly link?: unknown
}

/** What checkDshInstall found: the problems, and the stats to keep where the install is whole and they are not kept. */
export interface DshCheck {
  readonly problems: string[]
  /**
   * DSH_STATS as it should be, where the install is whole and the one there is missing (an install of an older
   * Fieldbook), or no longer fits (the files were copied, or their change times moved): taken before the files were
   * read, so that a change made after them shows in the next check. Written by writeDshStats where the caller may
   * write (setup's step 2, update), never by doctor.
   */
  readonly stats?: string
  /** How it was told, for the log: by the stats, with how many files read again; or every file read. */
  readonly how?: { readonly by: 'stats'; readonly readAgain: number; readonly files: number } | { readonly by: 'reading' }
}

export interface DshCheckOptions {
  readonly platform?: NodeJS.Platform
  /** Read every file again against DSH_FILES, whatever their stats say (doctor --deep, update). */
  readonly deep?: boolean
}

/**
 * Whether dsh/<version> is a whole install of this pin: as checkDshVersions says, and every file in it as it was when
 * npm had installed it (DSH_FILES), with no other file beside them. By the files' stats where they are kept for this
 * list (DSH_STATS), with a file read again only where its stats differ; by reading every file with `deep`, or where
 * there are none.
 * @returns what is wrong; nothing when it is whole.
 */
export async function checkDshInstall(root: string, pinDir: string, version: string, platform: NodeJS.Platform = process.platform, { deep = false }: { readonly deep?: boolean } = {}): Promise<string[]> {
  return (await inspectDshInstall(root, pinDir, version, { platform, deep })).problems
}

/** checkDshInstall, with the stats to keep where they are not kept, and how it was told (DshCheck). */
export async function inspectDshInstall(root: string, pinDir: string, version: string, { platform = process.platform, deep = false }: DshCheckOptions = {}): Promise<DshCheck> {
  const versions = await checkDshVersions(root, pinDir, version)
  if (versions.length > 0) return { problems: versions }
  // (Neither list read yet: `how` is left out where the versions or the helper already say it is not whole.)
  const helper = spawnHelperOf(root, platform)
  if (helper !== undefined && !(await isExecutable(helper))) return { problems: [`${helper.slice(root.length + 1)} may not be run, so DeepSeek Harness's terminal cannot start commands.`] }
  let listed: string
  try {
    listed = await readFile(join(root, DSH_FILES), 'utf8')
  } catch {
    return { problems: [`${root} has no list of its files (${DSH_FILES}), so whether each is as it was installed cannot be told.`] }
  }
  const kept = deep ? undefined : await readStats(root, listed)
  if (kept !== undefined) return quickCheck(root, listed, kept, platform)
  // Read in full. The stats first, so that a file changed while the files are read differs from them next time.
  const stats = await statsText(root, listed, platform).catch(() => undefined)
  const now = await filesList(root, LISTS)
  const how = { by: 'reading' } as const
  if (now !== listed) return { problems: listDifferences(listed, now), how }
  const there = await readFile(join(root, DSH_STATS), 'utf8').catch(() => undefined)
  return stats === undefined || stats === there ? { problems: [], how } : { problems: [], stats, how }
}

/**
 * Keep the stats inspectDshInstall gave (DshCheck.stats) in the install. One that cannot be written is no fault: the
 * next check reads every file again, as without it.
 * @returns whether it was written.
 */
export async function writeDshStats(root: string, stats: string): Promise<boolean> {
  return writeFileAtomic(join(root, DSH_STATS), stats, { mode: 0o600 }).then(() => true, () => false)
}

/** Each file's stats as DSH_STATS keeps them, by its path as the list names it (`./<path>`). */
type Stats = ReadonlyMap<string, string>

/**
 * What the file system says of a file: its size, its last write time and its file ID (the inode off Windows; NTFS's
 * file ID on Windows), and off Windows its change time, in nanoseconds. Not Windows' change time: it moves when the
 * file's permissions change, and Fieldbook gives the sandbox read on the install (windows/acl.ts readPlan), so every
 * file's would differ after each new grant.
 */
async function statLine(file: string, platform: NodeJS.Platform): Promise<string> {
  const found = await stat(file, { bigint: true })
  return `${found.size} ${found.mtimeNs} ${found.ino} ${platform === 'win32' ? '-' : String(found.ctimeNs)}`
}

/** DSH_STATS's text for the files of a list, as they are now. @throws where a file cannot be looked at. */
async function statsText(root: string, listed: string, platform: NodeJS.Platform): Promise<string> {
  const paths = [...parseList(listed).keys()]
  const lines = await inBatches(paths, async (path) => `${await statLine(join(root, path), platform)}  ${path}\n`)
  return `${STATS_HEADER} ${createHash('sha256').update(listed).digest('hex')}\n${lines.join('')}`
}

/** The stats DSH_STATS keeps, where it is there and was made with this list (the same files, in its order). */
async function readStats(root: string, listed: string): Promise<Stats | undefined> {
  let text: string
  try {
    text = await readFile(join(root, DSH_STATS), 'utf8')
  } catch {
    return undefined
  }
  const [header, ...lines] = text.split('\n').filter((line) => line !== '')
  if (header !== `${STATS_HEADER} ${createHash('sha256').update(listed).digest('hex')}`) return undefined
  const stats = new Map<string, string>()
  for (const line of lines) {
    const at = line.indexOf('  ./')
    if (at === -1) return undefined
    stats.set(line.slice(at + 2), line.slice(0, at))
  }
  const paths = [...parseList(listed).keys()]
  return paths.length === stats.size && paths.every((path) => stats.has(path)) ? stats : undefined
}

/**
 * The routine check: the files there now against the list, each by its stats; a file whose stats differ is read again
 * and compared with its SHA-256 in the list, so that only a change of its contents counts (a copy of the folder, or a
 * touch, changes the stats alone), and then the stats are to be kept anew.
 */
async function quickCheck(root: string, listed: string, kept: Stats, platform: NodeJS.Platform): Promise<DshCheck> {
  const sums = parseList(listed)
  const found = await filesIn(root, LISTS)
  const there = new Set(found)
  const changed = new Set<string>()
  const current = new Map<string, string>()
  let readAgain = 0
  await inBatches(found, async (path) => {
    if (!sums.has(path)) return
    const now = await statLine(join(root, path), platform).catch(() => undefined)
    if (now !== undefined) current.set(path, now)
    if (now === kept.get(path)) return
    readAgain += 1
    // Its stats were taken before it was read: a change made after the read shows in the next check.
    if ((await sha256OfFile(join(root, path))) !== sums.get(path)) changed.add(path)
  })
  const problems: string[] = []
  for (const path of sums.keys()) {
    if (!there.has(path)) problems.push(`${path.slice(2)} is missing.`)
    else if (changed.has(path)) problems.push(`${path.slice(2)} is not as it was installed.`)
  }
  for (const path of found) if (!sums.has(path)) problems.push(`${path.slice(2)} was not part of the install.`)
  const how = { by: 'stats', readAgain, files: found.length } as const
  if (problems.length > 0) return { problems: problems.length > 5 ? [...problems.slice(0, 5), '(and maybe more)'] : problems, how }
  const stale = [...sums.keys()].some((path) => current.get(path) !== kept.get(path))
  if (!stale) return { problems: [], how }
  const lines = [...sums.keys()].map((path) => `${current.get(path) ?? ''}  ${path}\n`)
  return { problems: [], stats: `${STATS_HEADER} ${createHash('sha256').update(listed).digest('hex')}\n${lines.join('')}`, how }
}

/** A list's files and their SHA-256, by path (`./<path>`), in its order. */
function parseList(text: string): Map<string, string> {
  return new Map(text.split('\n').filter((line) => line !== '').map((line) => [line.slice(66), line.slice(0, 64)]))
}

/**
 * Do something for each of many paths, some at a time: on Windows each stat is a call on libuv's threads, and one at a
 * time would leave them idle; all at once would queue 95,000.
 */
async function inBatches<T>(items: readonly string[], each: (item: string) => Promise<T>, size = 64): Promise<T[]> {
  const done: T[] = []
  for (let start = 0; start < items.length; start += size) done.push(...(await Promise.all(items.slice(start, start + size).map(each))))
  return done
}

/** What differs between a list made at install time and one made now, as problems, five at most. */
function listDifferences(before: string, now: string): string[] {
  const then = parseList(before)
  const found = parseList(now)
  const problems: string[] = []
  for (const [path, sum] of then) {
    if (!found.has(path)) problems.push(`${path.slice(2)} is missing.`)
    else if (found.get(path) !== sum) problems.push(`${path.slice(2)} is not as it was installed.`)
  }
  for (const path of found.keys()) if (!then.has(path)) problems.push(`${path.slice(2)} was not part of the install.`)
  if (problems.length === 0) problems.push(`the list of its files, ${DSH_FILES}, is not as it was written.`)
  return problems.length > 5 ? [...problems.slice(0, 5), '(and maybe more)'] : problems
}

/**
 * Whether dsh/<version> is an install of this pin, by its versions: the lockfile npm installed it from is the pin's,
 * dsh is the pinned version, and every package the lockfile installs on this computer is there with its locked
 * version. Packages for other systems (optional ones npm leaves out) may be missing.
 * @returns what is wrong; nothing when the versions are the pin's.
 */
export async function checkDshVersions(root: string, pinDir: string, version: string): Promise<string[]> {
  const pinned = await readFile(join(pinDir, 'package-lock.json'), 'utf8')
  let installedFrom: string
  try {
    installedFrom = await readFile(join(root, 'package-lock.json'), 'utf8')
  } catch {
    return [`${root} is not an install of DeepSeek Harness: it has no package-lock.json.`]
  }
  if (installedFrom !== pinned) return [`${root} was installed from another lockfile than this Fieldbook's pin.`]
  const problems: string[] = []
  try {
    const found = await resolveDshLauncher(root)
    if (found.version !== version) problems.push(`DeepSeek Harness in ${root} is ${found.version}, not ${version}.`)
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)]
  }
  const packages = (JSON.parse(pinned) as { packages?: Record<string, LockPackage> }).packages ?? {}
  for (const [path, entry] of Object.entries(packages)) {
    if (path === '' || entry.link === true || typeof entry.version !== 'string') continue
    let manifest: { version?: unknown } | undefined
    try {
      manifest = JSON.parse(await readFile(join(root, path, 'package.json'), 'utf8')) as { version?: unknown }
    } catch {
      manifest = undefined
    }
    if (manifest === undefined) {
      // npm leaves out the optional packages made for other systems.
      if (entry.optional !== true) problems.push(`${path} is missing.`)
    } else if (manifest.version !== entry.version) {
      problems.push(`${path} is ${String(manifest.version)}, not ${entry.version}.`)
    }
    if (problems.length >= 5) {
      problems.push('(and maybe more)')
      break
    }
  }
  return problems
}

export interface InstallDshOptions {
  readonly paths: FieldbookPaths
  /** The pin folder to install from: its package.json and package-lock.json. */
  readonly pinDir: string
  readonly version: string
  /** The private Node; its own npm installs. */
  readonly nodePath: string
  readonly env: NodeJS.ProcessEnv
  /** Each line npm prints, for the log. */
  readonly onOutput: (line: string) => void
  /** Every so often while npm runs, with the seconds so far. */
  readonly onProgress?: (seconds: number) => void
  /** Stops npm when aborted: the install fails, and its folder is removed. */
  readonly signal?: AbortSignal
  /**
   * Windows: done to the install's folder while it is new and empty, before anything is written into it (the sandbox
   * group's read entry, windows-setup.ts grantDshReadAhead), so that every file inherits it as it is made. Says what
   * it did, for the log; and `remake` where the folder is to be made again, new, without what it may have done.
   */
  readonly prepareFolder?: (folder: string) => Promise<{ readonly done: string } | { readonly remake: string }>
  /** The system whose rules apply (process.platform; tests give Windows'): there the install in use is looked for first. */
  readonly platform?: NodeJS.Platform
  /** How a folder is renamed (node:fs's rename; tests stand in for a folder Windows will not let go of). */
  readonly renameFolder?: RenameFolder
  /**
   * Which installer: Fieldbook's own from the lockfile's tarballs (the default), falling back to npm ci where it cannot
   * run; or npm ci alone. FIELDBOOK_DSH_INSTALLER=npm in `env` chooses npm ci too.
   */
  readonly installer?: 'tarballs' | 'npm'
  /** Once it is known, which installer did the install, and why npm ci did where it was not asked for. */
  readonly onInstaller?: (how: DshInstaller) => void
  /** Tests: the tarballs' system (optional packages judged for it), and how a tarball is fetched. */
  readonly tarballs?: { readonly target?: Target; readonly get?: Get; readonly timeoutMs?: number; readonly deadlineMs?: number; readonly retries?: number; readonly backoffMs?: number }
}

/** Which installer did the install: Fieldbook's own, or npm ci (asked for, or because Fieldbook's could not, and why). */
export type DshInstaller = { readonly by: 'tarballs' } | { readonly by: 'npm'; readonly why?: string }

/** The variable that makes setup and update install with npm ci alone (FIELDBOOK_DSH_INSTALLER=npm). */
export const INSTALLER_VARIABLE = 'FIELDBOOK_DSH_INSTALLER'

/** A folder's rename, as replace and checkReplaceable make it. */
type RenameFolder = (from: string, to: string) => Promise<void>

/** The install did not succeed. Its message says why; npm's own output went to onOutput. */
export class DshInstallError extends Error {
  override name = 'DshInstallError'
  /** What to do, where it is not to look at npm's output and the network: the install there was in use. */
  readonly inUseFix?: string
  /** What to do, where it is not to look at the network: a tarball that is not the one the lockfile names. */
  readonly fix?: string

  constructor(message: string, inUseFix?: string, fix?: string) {
    super(message)
    if (inUseFix !== undefined) this.inUseFix = inUseFix
    if (fix !== undefined) this.fix = fix
  }
}

/**
 * What to do where the install is refused for another reason than a hash (a path or a name the installer does not
 * write): only a pin that changed can hold one, since the pin gate checks the pin for every system npm installs on.
 */
export const REFUSED_FIX =
  'Report it to Fieldbook, with setup.log: a package of the pin holds something its installer does not write. Meanwhile FIELDBOOK_DSH_INSTALLER=npm makes setup and update install with npm ci instead, which writes such packages as npm does.'

/** What to do where a tarball's sha512 is not the lockfile's. */
export const TAMPER_FIX =
  "Run it again later. If it says the same, a package that arrived is not the one Fieldbook's lockfile names (the registry, a proxy or something on the way changed it): do not work around it, and report it to Fieldbook."


/**
 * Install the pinned dsh into dsh/<version>: Fieldbook's installer (or npm ci) into a folder beside it, a check of what
 * was installed, then the rename. A dsh/<version> that was there and not whole is replaced.
 * @returns the folder it is in.
 * @throws DshInstallError
 */
export async function installDsh(options: InstallDshOptions): Promise<string> {
  const { paths, pinDir, version } = options
  const target = paths.dshDir(version)
  await makeOwnFolder(paths.dshFolder)
  const partialName = (): string => join(paths.dshFolder, `.${version}.partial-${randomBytes(6).toString('hex')}`)
  let partial = partialName()
  const renameFolder = options.renameFolder ?? rename
  // Windows: an install of the same version there that is in use cannot be replaced (replace): said now, before npm.
  if ((options.platform ?? process.platform) === 'win32') await checkReplaceable(target, renameFolder)
  await mkdir(partial, { mode: 0o700 })
  try {
    // How long each part took, for the log (setup.log): where an install is slow, which part.
    let since = Date.now()
    const took = (what: string): void => {
      const now = Date.now()
      options.onOutput(`${what}: ${((now - since) / 1000).toFixed(1)} s`)
      since = now
    }
    if (options.prepareFolder !== undefined) {
      const prepared = await options.prepareFolder(partial)
      if ('remake' in prepared) {
        // A new folder, under a new name, which has only what it inherits: whatever was done to the first goes with
        // it, and nothing still at work on the first one's name (a PowerShell past its time) can reach the new one.
        options.onOutput(`the install's folder made again: ${prepared.remake}`)
        await rm(partial, { recursive: true, force: true })
        partial = partialName()
        await mkdir(partial, { mode: 0o700 })
      }
      took('remake' in prepared ? 'its folder prepared, then made again' : prepared.done)
    }
    await copyFile(join(pinDir, 'package.json'), join(partial, 'package.json'))
    await copyFile(join(pinDir, 'package-lock.json'), join(partial, 'package-lock.json'))
    const asked = options.installer ?? (options.env[INSTALLER_VARIABLE] === 'npm' ? 'npm' : 'tarballs')
    if (asked === 'npm') {
      options.onInstaller?.({ by: 'npm' })
      await runNpm(options, partial)
      took('npm ci')
    } else {
      const how = await installByTarballs(options, partial, took)
      options.onInstaller?.(how)
      if (how.by === 'npm') {
        // Nothing of the packages was written: the folder holds the pin's two files, as npm ci wants it.
        const inside = (await readdir(partial)).sort()
        if (inside.join(' ') !== 'package-lock.json package.json') throw new DshInstallError(`the install could not fall back to npm ci: its folder already holds ${inside.join(', ')}`)
        await runNpm(options, partial)
        took('npm ci')
      }
    }
    const problems = await checkDshVersions(partial, pinDir, version)
    if (problems.length > 0) throw new DshInstallError(`the install finished, but is not whole: ${problems.join(' ')}`)
    await restoreSpawnHelper(partial)
    took("the installed packages' versions checked")
    // The list of what was installed, for every later check (checkDshInstall), and the stats of those files for the
    // routine ones. Nothing else writes here meanwhile: the folder is this install's own, and has a name of its own.
    const list = await filesList(partial, LISTS)
    await writeFileAtomic(join(partial, DSH_FILES), list, { mode: 0o600 })
    took(`the list of its ${String(list.split('\n').filter((line) => line !== '').length)} files made`)
    await writeDshStats(partial, await statsText(partial, list, process.platform))
    took('their stats kept')
    await replace(target, partial, renameFolder)
    took('moved into place')
    return target
  } finally {
    await rm(partial, { recursive: true, force: true })
  }
}

/**
 * Fieldbook's own installer into the partial folder (tarball-install.ts), with a word every 30 s as npm's has.
 * @returns how the install is to go on: done; or by npm ci, and why, where it could not run and wrote nothing.
 * @throws DshInstallError where it was refused (a tarball not the lockfile's among them) or failed after writing.
 */
async function installByTarballs(options: InstallDshOptions, partial: string, took: (what: string) => void): Promise<DshInstaller> {
  const started = Date.now()
  const ticker = setInterval(() => options.onProgress?.(Math.round((Date.now() - started) / 1000)), 30_000)
  try {
    await installFromTarballs({
      folder: partial,
      cacheDir: options.paths.cacheDir,
      nodePath: options.nodePath,
      env: options.env,
      onOutput: options.onOutput,
      took,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.tarballs ?? {}),
    })
    return { by: 'tarballs' }
  } catch (error) {
    if (options.signal?.aborted === true) throw new DshInstallError('the install was stopped')
    if (error instanceof NpmFallback) {
      options.onOutput(`npm ci instead of Fieldbook's installer: ${error.message}`)
      return { by: 'npm', why: error.message }
    }
    if (error instanceof TarballRefused) {
      options.onOutput(`refused: ${error.message}`)
      if (error.integrity) throw new DshInstallError(`${error.message}.`, undefined, TAMPER_FIX)
      throw new DshInstallError(`the install was refused: ${error.message}.`, undefined, REFUSED_FIX)
    }
    const text = error instanceof Error ? error.message : String(error)
    options.onOutput(`the install from the tarballs failed: ${text}`)
    throw new DshInstallError(`the install from the lockfile's tarballs failed: ${text}`)
  } finally {
    clearInterval(ticker)
  }
}

/**
 * node-pty's helper on macOS, through which DeepSeek Harness's terminal starts commands: `prebuilds/darwin-<arch>/
 * spawn-helper`, as dsh's own install script (dsh-subprocess-local's ensure-spawn-helper, which --ignore-scripts
 * skips) finds it. `undefined` off macOS, where node-pty has none.
 */
export function spawnHelperOf(root: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  return platform === 'darwin' ? join(root, 'node_modules', 'node-pty', 'prebuilds', `darwin-${arch}`, 'spawn-helper') : undefined
}

/**
 * Give node-pty's helper its executable bit, on macOS, as dsh's skipped install script would: after npm has checked
 * the package against the lockfile's integrity, and before the list of files is made (it holds contents, not modes).
 */
export async function restoreSpawnHelper(root: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const helper = spawnHelperOf(root, platform)
  if (helper === undefined || !(await stat(helper).then((found) => found.isFile(), () => false))) return
  await chmod(helper, 0o755)
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    const found = await stat(file)
    return found.isFile() && (found.mode & 0o111) === 0o111
  } catch {
    // No helper for this processor in the package: nothing to run.
    return true
  }
}

/**
 * Remove what an install that was stopped left beside the versions: its partial folder, or an old one set aside; and in
 * each version's folder, a write of its stats that was cut short (STATS_TEMP). An old one set aside whose version's
 * folder is not there is put back instead: it is the install, left there by a rename back that failed (replace,
 * checkReplaceable), and install.json and the sandbox's records name it by its own name. Where more than one is set
 * aside for a version whose folder is not there, none is put back or removed: which is the install cannot be told. A
 * leftover that cannot be removed now (a file held open, by Defender say) is left for the next run, not an error.
 * @returns what was removed, what was put back, and what was left, by name.
 */
export async function removeLeftovers(
  paths: FieldbookPaths,
): Promise<{ readonly removed: string[]; readonly restored: string[]; readonly kept: string[] }> {
  let names: string[]
  try {
    names = await readdir(paths.dshFolder)
  } catch {
    return { removed: [], restored: [], kept: [] }
  }
  const removed: string[] = []
  const restored: string[] = []
  const kept: string[] = []
  const asideOf = (name: string): string | undefined => /^\.(.+)\.old-[0-9a-f]{12}$/.exec(name)?.[1]
  const leftovers = names.filter((entry) => PARTIAL.test(entry)).sort()
  for (const name of leftovers) {
    const version = asideOf(name)
    if (version !== undefined && !existsSync(join(paths.dshFolder, version))) {
      if (leftovers.filter((other) => asideOf(other) === version).length > 1) {
        // Two or more set aside, and no install: never put back the wrong one, or remove the right one.
        kept.push(name)
        continue
      }
      try {
        await rename(join(paths.dshFolder, name), join(paths.dshFolder, version))
        restored.push(name)
      } catch {
        // Not to be put back now (held): left as it is, never removed while it may be the only install.
        kept.push(name)
      }
      continue
    }
    try {
      await rm(join(paths.dshFolder, name), { recursive: true, force: true })
      removed.push(name)
    } catch {
      kept.push(name)
    }
  }
  for (const name of names.filter((entry) => !entry.startsWith('.'))) {
    let inside: string[]
    try {
      inside = await readdir(join(paths.dshFolder, name))
    } catch {
      continue
    }
    for (const left of inside.filter((entry) => STATS_TEMP.test(entry))) {
      try {
        await rm(join(paths.dshFolder, name, left), { force: true })
        removed.push(`${name}/${left}`)
      } catch {
        kept.push(`${name}/${left}`)
      }
    }
  }
  return { removed, restored, kept }
}

/**
 * The codes a rename gets on Windows where a program holds a file in the folder open (a DLL it loaded, its cwd): EPERM
 * (libuv's word for ERROR_ACCESS_DENIED, which a folder with a file in use gives) and EBUSY; and EACCES, which a
 * folder Fieldbook may not rename at all gives as well, so its words say both (inUse).
 */
const IN_USE = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Put a folder set aside back, a few times over about two seconds: what made the first rename go and this one fail
 * is most likely brief (Defender or the indexer opening a file in the folder just moved, without sharing its delete).
 * @throws DshInstallError naming the folder it is left in, where it still cannot be put back (removeLeftovers puts it
 * back on the next run, as it never removes one whose version's folder is missing).
 */
async function renameBack(aside: string, target: string, renameFolder: RenameFolder, waitsMs: readonly number[] = [50, 100, 200, 400, 800]): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFolder(aside, target)
      return
    } catch (error) {
      const wait = waitsMs[attempt]
      if (wait === undefined) {
        const code = (error as NodeJS.ErrnoException).code ?? String(error)
        throw new DshInstallError(
          `DeepSeek Harness's install was set aside as ${aside} and could not be put back as ${target} (${code}), so it cannot be used until it is.`,
          'Run this again: it puts it back first. Or rename that folder back yourself.',
        )
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

/**
 * Put `fresh` where `target` is, setting aside and then removing what was there. Where the install that is there is in
 * use, it cannot be set aside: on Windows a folder in which a program has a file open (koffi's DLL, which VS Code's
 * Fieldbook extension loads from it, host.ts; or the agent's Node running its files) cannot be renamed, EPERM. That
 * happens where an install replaces one of the same version (a pin that keeps DeepSeek Harness's version but changes
 * its packages, or an install that was not whole): a new version goes in a folder of its own, beside. Then nothing is
 * changed, the install there stays as it was (whole or not), and the error says what holds it and what to do. Setting
 * aside or putting in place is all or nothing: a rename that fails changes nothing, and where the second fails after
 * the first went through, what was set aside is put back.
 * @throws DshInstallError where the install there is in use.
 */
export async function replace(target: string, fresh: string, renameFolder: RenameFolder = rename, waitsMs?: readonly number[]): Promise<void> {
  const aside = join(dirname(target), `.${target.slice(dirname(target).length + 1)}.old-${randomBytes(6).toString('hex')}`)
  let setAside = false
  try {
    await renameFolder(target, aside)
    setAside = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') throw IN_USE.has(code ?? '') ? inUse(target, code ?? '') : error
  }
  try {
    await renameFolder(fresh, target)
  } catch (error) {
    // The one that was there, put back in place: the install stays as it was.
    if (setAside) await renameBack(aside, target, renameFolder, waitsMs)
    const code = (error as NodeJS.ErrnoException).code ?? ''
    throw IN_USE.has(code) ? inUse(target, code) : error
  }
  if (setAside) await rm(aside, { recursive: true, force: true })
}

/**
 * Whether the install at `target` could be replaced now: set aside and put straight back, where it is there. Windows
 * runs it before npm, so that an install in use is said before npm's minutes rather than after them (replace still
 * checks again at the end: a VS Code window may load it meanwhile).
 * @throws DshInstallError where it is in use.
 */
export async function checkReplaceable(target: string, renameFolder: RenameFolder = rename, waitsMs?: readonly number[]): Promise<void> {
  const aside = join(dirname(target), `.${target.slice(dirname(target).length + 1)}.old-${randomBytes(6).toString('hex')}`)
  try {
    await renameFolder(target, aside)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    throw IN_USE.has(code ?? '') ? inUse(target, code ?? '') : error
  }
  await renameBack(aside, target, renameFolder, waitsMs)
}

function inUse(target: string, code: string): DshInstallError {
  if (code === 'EACCES') {
    // Also what a folder gives whose permissions do not let Fieldbook rename it: both said.
    return new DshInstallError(
      `${target} could not be renamed (EACCES), so the install there could not be replaced, and is as it was: a program holds it (a VS Code window with Fieldbook's extension loads a part of it, koffi, and the agent runs from it), or its permissions do not let you rename it.`,
      'Close every VS Code window and stop the agent (fieldbook agent stop), then run this again; if it says the same, check that you may rename that folder (its permissions).',
    )
  }
  return new DshInstallError(
    `${target} is in use (${code}), so the install there could not be replaced, and is as it was: a VS Code window with Fieldbook's extension loads a part of it (koffi), and the agent runs from it.`,
    'Close every VS Code window and stop the agent (fieldbook agent stop), then run this again.',
  )
}

/** npm's own program beside a Node as nodejs.org ships it. */
export function npmCliOf(nodePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return win32.join(win32.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return join(dirname(dirname(nodePath)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
}

/** npm ci in a folder, with the private Node's npm, the cache in Fieldbook's cache folder, and no install scripts. */
function runNpm(options: InstallDshOptions, folder: string): Promise<void> {
  // npm beside Node as nodejs.org ships it: lib/node_modules/npm, or on Windows node_modules\npm beside node.exe.
  const npm = npmCliOf(options.nodePath)
  const args = [npm, ...npmCiArgs(join(options.paths.cacheDir, 'npm'))]
  options.onOutput(`npm ci: ${[options.nodePath, ...args].join(' ')}`)
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(new DshInstallError('the install was stopped before npm began'))
      return
    }
    const child = spawn(options.nodePath, args, { cwd: folder, env: { ...options.env, npm_config_update_notifier: 'false' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const stop = (): void => {
      // Windows: npm and whatever it started, as a tree (no signal there to ask it to stop).
      if (process.platform === 'win32' && child.pid !== undefined) void killTree(child.pid)
      else child.kill('SIGTERM')
    }
    options.signal?.addEventListener('abort', stop, { once: true })
    const started = Date.now()
    const ticker = setInterval(() => options.onProgress?.(Math.round((Date.now() - started) / 1000)), 30_000)
    let pending = ''
    let lastLines: string[] = []
    const take = (chunk: Buffer): void => {
      pending += chunk.toString('utf8')
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        options.onOutput(line)
        lastLines = [...lastLines, line].slice(-5)
      }
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.once('error', (error) => {
      clearInterval(ticker)
      options.signal?.removeEventListener('abort', stop)
      reject(new DshInstallError(`npm could not be started: ${error.message}`))
    })
    child.once('close', (code, signal) => {
      clearInterval(ticker)
      options.signal?.removeEventListener('abort', stop)
      if (pending !== '') options.onOutput(pending)
      if (code === 0) resolve()
      else {
        const said = lastLines.filter((line) => line.trim() !== '').join(' / ')
        reject(new DshInstallError(`npm ci ended with ${signal === null ? `exit code ${code ?? '?'}` : `signal ${signal}`}${said === '' ? '' : `: ${said}`}`))
      }
    })
  })
}
