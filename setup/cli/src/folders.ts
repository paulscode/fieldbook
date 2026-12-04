// The folders on the way to Fieldbook's own, which are not Fieldbook's (~/.local, ~/.local/share, ~/.config,
// ~/.local/bin, ...): setup notes those it makes, in install.json, and uninstall removes each of them that is empty
// then, so that the home folder is left as it was. A folder that was there before is never noted, so never removed.
import { existsSync } from 'node:fs'
import { rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, posix } from 'node:path'
import type { FieldbookPaths } from '@fieldbook/shared'

/** The bootstrap's note of the folders it made before handing over (newline-separated absolute paths). */
export const BOOTSTRAP_MADE_VARIABLE = 'FIELDBOOK_BOOTSTRAP_MADE'

/**
 * The folders that hold Fieldbook's own and the command's, up to /, but for Fieldbook's own folders, the home folder
 * and the folders above it.
 */
export function outerFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  const own = [paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir]
  const home = env['HOME'] !== undefined && isAbsolute(env['HOME']) ? posix.normalize(env['HOME']) : undefined
  const found = new Set<string>()
  const climb = (from: string): void => {
    for (let folder = from; folder !== dirname(folder); folder = dirname(folder)) found.add(folder)
  }
  for (const folder of own) climb(dirname(folder))
  climb(dirname(paths.binLink))
  const inside = (folder: string, outer: string): boolean => folder === outer || folder.startsWith(`${outer}/`)
  return [...found]
    .filter((folder) => !own.some((ours) => inside(folder, ours)))
    .filter((folder) => home === undefined || !inside(home, folder))
    .sort()
}

/** Those of them that are not there now: what this run of setup will have made, if it makes them. */
export function missingFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  return outerFolders(paths, env).filter((folder) => !existsSync(folder))
}

/** The folders the bootstrap says it made: only those that are such folders. */
export function bootstrapMade(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  const outer = new Set(outerFolders(paths, env))
  return (env[BOOTSTRAP_MADE_VARIABLE] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((folder) => folder !== '' && isAbsolute(folder) && outer.has(posix.normalize(folder)))
    .map((folder) => posix.normalize(folder))
}

/**
 * Remove each folder that is empty, the deepest first, so that one that held only another goes too.
 * @returns those removed.
 */
export async function removeEmptyFolders(folders: readonly string[]): Promise<string[]> {
  const removed: string[] = []
  for (const folder of [...new Set(folders)].sort((left, right) => right.length - left.length)) {
    try {
      await rmdir(folder)
      removed.push(folder)
    } catch {
      // not empty, or not there: kept
    }
  }
  return removed
}
