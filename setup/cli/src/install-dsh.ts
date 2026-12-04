// Installing the pinned dsh (PLAN §3.6 step 2, §3.7): `npm ci --ignore-scripts` of the pin's package.json and
// package-lock.json, with the private Node's own npm and a cache of Fieldbook's own, into dsh/<version>/ in the
// Fieldbook home. No package's install script runs (SPIKE.md §1: on Linux dsh needs none).
//
// npm installs into a folder beside the final one, which takes the final name only once npm has finished and the
// install has been checked: so dsh/<version> is always a whole install, and a new pin can be installed beside an older
// one that is in use (the switch to it is then one write of install.json).
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshLauncher } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'

/** What the install takes, as SPIKE.md §1 measured it: for the person, before it starts. */
export const DSH_DOWNLOAD = 'about 300 MB to download, 1.3 GB on disk, about two minutes'

/** Folders npm was installing into when it stopped: `.<version>.partial-<hex>`. */
const PARTIAL = /^\.[0-9A-Za-z.+-]+\.(partial|old)-[0-9a-f]{12}$/

interface LockPackage {
  readonly version?: unknown
  readonly optional?: unknown
  readonly dev?: unknown
  readonly link?: unknown
}

/**
 * Whether dsh/<version> is a whole install of this pin: the lockfile npm installed it from is the pin's, dsh is the
 * pinned version, and every package the lockfile installs on this computer is there with its locked version.
 * Packages for other systems (optional ones npm leaves out) may be missing.
 * @returns what is wrong; nothing when it is whole.
 */
export async function checkDshInstall(root: string, pinDir: string, version: string): Promise<string[]> {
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
  await mkdir(paths.dshFolder, { recursive: true, mode: 0o700 })
  const partial = join(paths.dshFolder, `.${version}.partial-${randomBytes(6).toString('hex')}`)
  await mkdir(partial, { mode: 0o700 })
  try {
    await copyFile(join(pinDir, 'package.json'), join(partial, 'package.json'))
    await copyFile(join(pinDir, 'package-lock.json'), join(partial, 'package-lock.json'))
    await runNpm(options, partial)
    const problems = await checkDshInstall(partial, pinDir, version)
    if (problems.length > 0) throw new DshInstallError(`npm finished, but the install is not whole: ${problems.join(' ')}`)
    await replace(target, partial)
    return target
  } finally {
    await rm(partial, { recursive: true, force: true })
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

/** npm ci in a folder, with the private Node's npm, the cache in Fieldbook's cache folder, and no install scripts. */
function runNpm(options: InstallDshOptions, folder: string): Promise<void> {
  const npm = join(dirname(dirname(options.nodePath)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const args = [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--prefer-offline', '--cache', join(options.paths.cacheDir, 'npm'), '--loglevel', 'warn']
  options.onOutput(`npm ci: ${[options.nodePath, ...args].join(' ')}`)
  return new Promise((resolve, reject) => {
    const child = spawn(options.nodePath, args, { cwd: folder, env: { ...options.env, npm_config_update_notifier: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] })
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
      reject(new DshInstallError(`npm could not be started: ${error.message}`))
    })
    child.once('close', (code, signal) => {
      clearInterval(ticker)
      if (pending !== '') options.onOutput(pending)
      if (code === 0) resolve()
      else {
        const said = lastLines.filter((line) => line.trim() !== '').join(' / ')
        reject(new DshInstallError(`npm ci ended with ${signal === null ? `exit code ${code ?? '?'}` : `signal ${signal}`}${said === '' ? '' : `: ${said}`}`))
      }
    })
  })
}
