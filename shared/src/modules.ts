// Module folders where Node would find a module dsh asks for and its install leaves out.
//
// Node finds a module in `node_modules` folders: the requiring file's own, then each folder's above it up to /, then
// $HOME/.node_modules, $HOME/.node_libraries and <Node's prefix>/lib/node. dsh's install (npm ci of pin/) holds what
// dsh needs, but some of its packages ask for an optional module that the install leaves out (an optional
// dependency or an optional peer). Node then looks for it above the install, in folders that other programs, or the
// person, could have filled: a package found there would run inside dsh, with the token and outside any sandbox.
//
// optionalModulesOf lists those names for an install; scripts/pin-rows.mjs writes them to pin/optional-modules.json,
// and the integration tests check that the file is current. checkModuleFolders refuses each where Node would find it.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Finding, LockdownResult } from './lockdown.ts'

/**
 * The modules some package of an install asks for as optional (an optional dependency, or a peer marked optional)
 * that the install leaves out: Node would look for each above the install. Sorted, each once.
 * @param installRoot - the folder `npm ci` installed into (it holds `node_modules`).
 */
export function optionalModulesOf(installRoot: string): string[] {
  const root = realpathSync(installRoot)
  const names = new Set<string>()
  for (const folder of packageFolders(join(root, 'node_modules'))) {
    let manifest: Record<string, unknown>
    try {
      manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const peersMeta = isObject(manifest['peerDependenciesMeta']) ? manifest['peerDependenciesMeta'] : {}
    const optional = [
      ...Object.keys(isObject(manifest['optionalDependencies']) ? manifest['optionalDependencies'] : {}),
      ...Object.entries(peersMeta)
        .filter(([, meta]) => isObject(meta) && meta['optional'] === true)
        .map(([name]) => name),
    ]
    for (const name of optional) {
      // The folders Node would look in from this package, as Node itself lists them; those of the install first.
      const searched = createRequire(join(folder, 'package.json')).resolve.paths(name) ?? []
      const inInstall = searched.filter((candidate) => candidate === root || candidate.startsWith(`${root}/`))
      if (!inInstall.some((candidate) => existsSync(join(candidate, name)))) names.add(name)
    }
  }
  return [...names].sort()
}

/** Every package folder under a `node_modules`, scoped ones and nested `node_modules` included, without links. */
function packageFolders(nodeModules: string): string[] {
  const folders: string[] = []
  const entries = (folder: string): string[] => {
    try {
      return readdirSync(folder).sort()
    } catch {
      return []
    }
  }
  for (const name of entries(nodeModules)) {
    if (name.startsWith('.')) continue
    const path = join(nodeModules, name)
    if (!isFolder(path)) continue
    const packages = name.startsWith('@') ? entries(path).map((inner) => join(path, inner)).filter(isFolder) : [path]
    for (const folder of packages) {
      if (existsSync(join(folder, 'package.json'))) folders.push(folder)
      folders.push(...packageFolders(join(folder, 'node_modules')))
    }
  }
  return folders
}

function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** What checkModuleFolders looks at. */
export interface ModuleFolderInput {
  /** dsh's install: the folder `npm ci` of pin/ installed it in. */
  readonly dshRoot: string
  /** The Node that runs dsh: `<its prefix>/lib/node` is one of the folders Node looks in. */
  readonly nodePath: string
  /** The home folder in dsh's environment, for ~/.node_modules and ~/.node_libraries; none when it has none. */
  readonly home: string | undefined
  /** pin/optional-modules.json: the modules dsh's install asks for and leaves out. */
  readonly optionalModules: readonly string[]
}

/**
 * Check the folders where Node would look for a module that dsh's install leaves out, before a start. It fails on
 * any of `optionalModules` in a `node_modules` folder above the install, in ~/.node_modules, ~/.node_libraries or
 * <Node's prefix>/lib/node: dsh would load it. A `node_modules` folder above the install without any of them is a
 * warning, which does not stop a start: a module that some package asks for without saying so could be found there.
 */
export async function checkModuleFolders(input: ModuleFolderInput): Promise<LockdownResult> {
  const findings: Finding[] = []
  const above: string[] = []
  for (let folder = dirname(realpathOr(input.dshRoot)); ; folder = dirname(folder)) {
    above.push(join(folder, 'node_modules'))
    if (folder === dirname(folder)) break
  }
  const nodeOwn = join(dirname(dirname(realpathOr(input.nodePath))), 'lib', 'node')
  const homeFolders = input.home === undefined ? [] : [join(input.home, '.node_modules'), join(input.home, '.node_libraries')]
  for (const folder of [...above, ...homeFolders, nodeOwn]) {
    if (!(await isThere(folder))) continue
    const found = []
    for (const name of input.optionalModules) if (await isThere(join(folder, name))) found.push(name)
    if (found.length > 0) {
      findings.push({
        code: 'module-folder',
        message: `Fieldbook found ${found.map((name) => join(folder, name)).join(', ')}. dsh asks for ${found.length === 1 ? 'that module' : 'those modules'}, its install leaves ${found.length === 1 ? 'it' : 'them'} out, and Node looks in ${folder} next: dsh would run what is there, with its keys and outside any sandbox. Delete ${found.length === 1 ? 'it' : 'them'}, then run \`fieldbook doctor\`.`,
      })
    } else if (above.includes(folder)) {
      findings.push({
        code: 'ancestor-node-modules',
        warning: true,
        message: `${folder} is a node_modules folder above dsh's install, where Node looks for a module the install does not hold. None of the modules dsh is known to ask for is there, but a package there could be loaded into dsh. Unless something needs it, delete or move that folder, then run \`fieldbook doctor\`.`,
      })
    }
  }
  return { ok: findings.every((finding) => finding.warning === true), findings }
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Whether anything is at a path, following links (a link to nowhere counts as nothing Node could load). */
async function isThere(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
