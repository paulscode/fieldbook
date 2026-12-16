// Installing the pinned dsh (PLAN §3.6 step 2, §3.7): `npm ci --ignore-scripts` of the pin's package.json and
// package-lock.json, with the private Node's own npm and a cache of Fieldbook's own, into dsh/<version>/ in the
// Fieldbook home. No package's install script runs (SPIKE.md §1: on Linux dsh needs none; on macOS the one thing
// they would do, the executable bit of node-pty's spawn-helper, is done here: restoreSpawnHelper).
//
// npm installs into a folder beside the final one, which takes the final name only once npm has finished and the
// install has been checked: so dsh/<version> is always a whole install, and a new pin can be installed beside an older
// one that is in use (the switch to it is then one write of install.json).
//
// "Whole" means more than the versions: once npm has installed the locked packages (each checked by npm against the
// lockfile's integrity hash), the SHA-256 of every file it put there is listed in DSH_FILES, in the install, and a
// later check reads every file again against that list, and finds any file that is not on it.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import { killTree, resolveDshLauncher, writeFileAtomic } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { filesList } from './node-files.ts'
import { makeOwnFolder } from '@fieldbook/shared'

/** The list of the install's files and their SHA-256, in the install's folder, as made right after npm ci. */
export const DSH_FILES = '.fieldbook-files'

/** What the install takes, as SPIKE.md §1 measured it: for the person, before it starts (the shared words). */
export { DSH_DOWNLOAD, dshDownload } from '@fieldbook/shared'

/** Folders npm was installing into when it stopped: `.<version>.partial-<hex>`. */
const PARTIAL = /^\.[0-9A-Za-z.+-]+\.(partial|old)-[0-9a-f]{12}$/

interface LockPackage {
  readonly version?: unknown
  readonly optional?: unknown
  readonly dev?: unknown
  readonly link?: unknown
}

/**
 * Whether dsh/<version> is a whole install of this pin: as checkDshVersions says, and every file in it as it was when
 * npm had installed it (DSH_FILES), with no other file beside them.
 * @returns what is wrong; nothing when it is whole.
 */
export async function checkDshInstall(root: string, pinDir: string, version: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const versions = await checkDshVersions(root, pinDir, version)
  if (versions.length > 0) return versions
  const helper = spawnHelperOf(root, platform)
  if (helper !== undefined && !(await isExecutable(helper))) return [`${helper.slice(root.length + 1)} may not be run, so DeepSeek Harness's terminal cannot start commands.`]
  let listed: string
  try {
    listed = await readFile(join(root, DSH_FILES), 'utf8')
  } catch {
    return [`${root} has no list of its files (${DSH_FILES}), so whether each is as npm installed it cannot be told.`]
  }
  const now = await filesList(root, DSH_FILES)
  return now === listed ? [] : listDifferences(listed, now)
}

/** What differs between a list made at install time and one made now, as problems, five at most. */
function listDifferences(before: string, now: string): string[] {
  const parse = (text: string): Map<string, string> => new Map(text.split('\n').filter((line) => line !== '').map((line) => [line.slice(66), line.slice(0, 64)]))
  const then = parse(before)
  const found = parse(now)
  const problems: string[] = []
  for (const [path, sum] of then) {
    if (!found.has(path)) problems.push(`${path.slice(2)} is missing.`)
    else if (found.get(path) !== sum) problems.push(`${path.slice(2)} is not as npm installed it.`)
  }
  for (const path of found.keys()) if (!then.has(path)) problems.push(`${path.slice(2)} was not installed by npm.`)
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
}

/** The install did not succeed. Its message says why; npm's own output went to onOutput. */
export class DshInstallError extends Error {
  override name = 'DshInstallError'
}

/**
 * Install the pinned dsh into dsh/<version>: npm ci into a folder beside it, a check of what npm installed, then the
 * rename. A dsh/<version> that was there and not whole is replaced.
 * @returns the folder it is in.
 * @throws DshInstallError
 */
export async function installDsh(options: InstallDshOptions): Promise<string> {
  const { paths, pinDir, version } = options
  const target = paths.dshDir(version)
  await makeOwnFolder(paths.dshFolder)
  const partial = join(paths.dshFolder, `.${version}.partial-${randomBytes(6).toString('hex')}`)
  await mkdir(partial, { mode: 0o700 })
  try {
    await copyFile(join(pinDir, 'package.json'), join(partial, 'package.json'))
    await copyFile(join(pinDir, 'package-lock.json'), join(partial, 'package-lock.json'))
    // How long each part took, for the log (setup.log): where an install is slow, which part.
    let since = Date.now()
    const took = (what: string): void => {
      const now = Date.now()
      options.onOutput(`${what}: ${((now - since) / 1000).toFixed(1)} s`)
      since = now
    }
    await runNpm(options, partial)
    took('npm ci')
    const problems = await checkDshVersions(partial, pinDir, version)
    if (problems.length > 0) throw new DshInstallError(`npm finished, but the install is not whole: ${problems.join(' ')}`)
    await restoreSpawnHelper(partial)
    took("the installed packages' versions checked")
    // The list of what npm installed, for every later check (checkDshInstall).
    const list = await filesList(partial, DSH_FILES)
    await writeFileAtomic(join(partial, DSH_FILES), list, { mode: 0o600 })
    took(`the list of its ${String(list.split('\n').filter((line) => line !== '').length)} files made`)
    await replace(target, partial)
    took('moved into place')
    return target
  } finally {
    await rm(partial, { recursive: true, force: true })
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

/** Remove what an install that was stopped left beside the versions: its partial folder, or an old one set aside. */
export async function removeLeftovers(paths: FieldbookPaths): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(paths.dshFolder)
  } catch {
    return []
  }
  const removed: string[] = []
  for (const name of names.filter((entry) => PARTIAL.test(entry))) {
    await rm(join(paths.dshFolder, name), { recursive: true, force: true })
    removed.push(name)
  }
  return removed
}

/** Put `fresh` where `target` is, setting aside and then removing what was there. */
async function replace(target: string, fresh: string): Promise<void> {
  const aside = join(dirname(target), `.${target.slice(dirname(target).length + 1)}.old-${randomBytes(6).toString('hex')}`)
  let setAside = false
  try {
    await rename(target, aside)
    setAside = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await rename(fresh, target)
  if (setAside) await rm(aside, { recursive: true, force: true })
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
  const args = [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--prefer-offline', '--cache', join(options.paths.cacheDir, 'npm'), '--loglevel', 'warn']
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
