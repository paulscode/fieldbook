// install.json: where setup put the private Node and the pinned dsh. Setup writes it; the agent reads it to know
// what to start. Options can name both instead (tests, and development, use FIELDBOOK_DSH_ROOT and the running Node).
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'

export interface InstallRecord {
  readonly version: 1
  readonly node: {
    /** The `node` program, as an absolute path. */
    readonly path: string
    readonly version: string
  }
  readonly dsh: {
    /** The folder the pinned dsh was installed into (`npm ci` from pin/); its `node_modules` holds dsh. */
    readonly root: string
    readonly version: string
  }
}

/** install.json is not one this code can read. */
export class InstallError extends Error {
  override name = 'InstallError'
}

/** @returns the record, or `undefined` when setup has not written one. */
export async function readInstall(file: string): Promise<InstallRecord | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new InstallError(`${file} is not JSON. Run fieldbook setup again.`)
  }
  return parseInstall(value, file)
}

/** @throws InstallError when the value is not a version 1 install record with absolute paths. */
export function parseInstall(value: unknown, file = 'install.json'): InstallRecord {
  const problem = (what: string): InstallError => new InstallError(`${file} ${what}. Run fieldbook setup again.`)
  if (typeof value !== 'object' || value === null) throw problem('is not an object')
  const record = value as Record<string, unknown>
  if (record['version'] !== 1) throw problem('is not version 1')
  const node = record['node'] as Record<string, unknown> | undefined
  const dsh = record['dsh'] as Record<string, unknown> | undefined
  const nodePath = node?.['path']
  const nodeVersion = node?.['version']
  const dshRoot = dsh?.['root']
  const dshVersion = dsh?.['version']
  if (typeof nodePath !== 'string' || !isAbsolute(nodePath) || typeof nodeVersion !== 'string') throw problem("does not say where Node is")
  if (typeof dshRoot !== 'string' || !isAbsolute(dshRoot) || typeof dshVersion !== 'string') throw problem('does not say where DeepSeek Harness is')
  return { version: 1, node: { path: nodePath, version: nodeVersion }, dsh: { root: dshRoot, version: dshVersion } }
}

export async function writeInstall(file: string, record: InstallRecord): Promise<void> {
  const checked = parseInstall(record, file)
  await writeFileAtomic(file, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** dsh's own launcher in an install, and its version. */
export interface DshLauncher {
  /** The JavaScript file `node` runs: dsh's package's `bin`. */
  readonly launcher: string
  readonly version: string
}

/**
 * Find dsh's launcher the way npm would: the `bin` of `node_modules/@deepseek-ai/dsh/package.json`.
 * @throws InstallError when dsh is not installed there.
 */
export async function resolveDshLauncher(dshRoot: string): Promise<DshLauncher> {
  const packageDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh')
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8')) as Record<string, unknown>
  } catch {
    throw new InstallError(`DeepSeek Harness is not installed in ${dshRoot}. Run fieldbook setup.`)
  }
  const bin = manifest['bin']
  const entry = typeof bin === 'string' ? bin : typeof bin === 'object' && bin !== null ? (bin as Record<string, unknown>)['dsh'] : undefined
  const version = manifest['version']
  if (typeof entry !== 'string' || typeof version !== 'string') throw new InstallError(`${packageDir}/package.json does not name dsh's launcher.`)
  const launcher = resolve(packageDir, entry)
  // The launcher must be inside dsh's own package: a `bin` of "../../x" would run something else.
  const inside = relative(packageDir, launcher)
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new InstallError(`${packageDir}/package.json names a launcher outside dsh's package.`)
  return { launcher, version }
}
