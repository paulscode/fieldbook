// The folders on the way to Fieldbook's own, which are not Fieldbook's (~/.local, ~/.local/share, ~/.config,
// ~/.local/bin, ...): setup notes those it makes, and uninstall removes each of them that is empty then, so that the
// home folder is left as it was. A folder that was there before is never noted, so never removed.
//
// The note is a file of its own beside install.json (MADE_FOLDERS_FILE), written at the very start of every run of
// setup, before anything is made, and merged with what is there (setup.sh adds the folders it made before it hands
// over): so a run that stops early, or an install.json written again, loses nothing. Whatever reads a list of folders
// (that file, install.json's copy of it, the bootstrap's) keeps only the outer folders of this home (outerFolders):
// a list that names any other folder names nothing uninstall may remove.
//
// And where FIELDBOOK_HOME moves Fieldbook's folders, whether that home is one Fieldbook may use (homeProblem): not the
// person's home folder or one that holds it, and not a folder that already holds data, config, state or cache of
// someone else's, since uninstall removes what Fieldbook put in those.
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, posix, sep } from 'node:path'
import { readPlainFile, writeFileAtomic } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'

/** The note of the folders setup made on the way to Fieldbook's own: in the data folder, one absolute path a line. */
export const MADE_FOLDERS_FILE = 'made-folders'

/** The bootstrap's note of the folders it made before handing over (newline-separated absolute paths). */
export const BOOTSTRAP_MADE_VARIABLE = 'FIELDBOOK_BOOTSTRAP_MADE'

/**
 * The folders that hold Fieldbook's own and the command's, up to /, but for Fieldbook's own folders, the home folder
 * and the folders above it.
 */
export function outerFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  const own = [paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir]
  // The home folder: HOME, or on Windows the profile folder.
  const windows = process.platform === 'win32'
  const homeVariable = windows ? (env['USERPROFILE'] ?? env['HOME']) : env['HOME']
  const home = homeVariable !== undefined && isAbsolute(homeVariable) ? normalize(homeVariable).replace(/(.)[\\/]$/, '$1') : undefined
  const found = new Set<string>()
  const climb = (from: string): void => {
    for (let folder = from; folder !== dirname(folder); folder = dirname(folder)) found.add(folder)
  }
  for (const folder of own) climb(dirname(folder))
  climb(dirname(paths.binLink))
  // Windows compares names in any case.
  const key = (path: string): string => (windows ? path.toLowerCase() : path)
  const inside = (folder: string, outer: string): boolean => key(folder) === key(outer) || key(folder).startsWith(key(outer.endsWith(sep) ? outer : `${outer}${sep}`))
  return [...found]
    .filter((folder) => !own.some((ours) => inside(folder, ours)))
    .filter((folder) => home === undefined || !inside(home, folder))
    .sort()
}

/** Those of them that are not there now: what this run of setup will have made, if it makes them. */
export function missingFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  return outerFolders(paths, env).filter((folder) => !existsSync(folder))
}

/** Those of a list of folders that are outer folders of this home (outerFolders), each once, sorted. */
export function onlyOuter(paths: FieldbookPaths, env: NodeJS.ProcessEnv, folders: readonly string[]): string[] {
  const outer = new Set(outerFolders(paths, env))
  return [...new Set(folders.filter((folder) => folder !== '' && isAbsolute(folder) && outer.has(normalize(folder))).map((folder) => normalize(folder)))].sort()
}

/** The folders the bootstrap says it made: only those that are such folders. */
export function bootstrapMade(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  return onlyOuter(
    paths,
    env,
    (env[BOOTSTRAP_MADE_VARIABLE] ?? '').split('\n').map((line) => line.trim()),
  )
}

/** Where the note of the folders setup made is. */
export function madeFoldersFile(paths: FieldbookPaths): string {
  return join(paths.dataDir, MADE_FOLDERS_FILE)
}

/** The folders the note names, only those that are outer folders of this home; none when there is no note. */
export async function readMadeFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv): Promise<string[]> {
  let bytes: Buffer | undefined
  try {
    bytes = await readPlainFile(madeFoldersFile(paths), { maxBytes: 64 * 1024 })
  } catch {
    return []
  }
  return onlyOuter(paths, env, (bytes?.toString('utf8') ?? '').split('\n'))
}

/**
 * Add folders to the note, with those it names already, keeping only outer folders of this home.
 * @returns what the note names now.
 */
export async function recordMadeFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv, folders: readonly string[]): Promise<string[]> {
  const before = await readMadeFolders(paths, env)
  const all = onlyOuter(paths, env, [...before, ...folders])
  if (all.join('\n') !== before.join('\n') || !existsSync(madeFoldersFile(paths))) {
    await writeFileAtomic(madeFoldersFile(paths), all.map((folder) => `${folder}\n`).join(''), { mode: 0o600, dirMode: 0o700 })
  }
  return all
}

/** What is wrong with the Fieldbook home FIELDBOOK_HOME names, and what to do instead. */
export interface HomeProblem {
  readonly message: string
  readonly fix: string
}

/** Fieldbook's own folders in a FIELDBOOK_HOME, by their names there. */
const OWN_NAMES = ['data', 'config', 'state', 'cache'] as const

/**
 * Whether FIELDBOOK_HOME names a folder Fieldbook may use as its home: not the person's home folder, nor one that
 * holds it; none of its own folders there a link; and data, config, state or cache there only when Fieldbook's: with
 * its install.json, or its note of the folders it made (an earlier run that stopped before install.json). Without
 * FIELDBOOK_HOME the folders are Fieldbook's own by name (~/.local/share/fieldbook, ...), and there is nothing to check.
 * @returns the problem; `undefined` when there is none.
 */
export function homeProblem(paths: FieldbookPaths, env: NodeJS.ProcessEnv): HomeProblem | undefined {
  const given = env['FIELDBOOK_HOME']
  if (given === undefined || given === '' || !isAbsolute(given)) return undefined
  const root = posix.normalize(given).replace(/(.)\/$/, '$1')
  const instead = `FIELDBOOK_HOME=${root === '/' ? '' : root}/fieldbook`
  // Both as the system names them, links followed, as far as they exist: a link to the home folder is the home folder.
  const real = realAsFarAsItExists(root)
  const home = env['HOME'] !== undefined && isAbsolute(env['HOME']) ? realAsFarAsItExists(posix.normalize(env['HOME']).replace(/(.)\/$/, '$1')) : undefined
  if (home !== undefined && (home === real || home.startsWith(real === '/' ? '/' : `${real}/`))) {
    return {
      message: `FIELDBOOK_HOME is ${root}, ${home === real ? 'your home folder' : 'a folder that holds your home folder'}. Fieldbook puts folders named data, config, state, cache and bin there, and uninstall removes what it put in them, so it needs a folder of its own.`,
      fix: `Give it a new folder of its own, such as ${instead}.`,
    }
  }
  const links = OWN_NAMES.map((name) => join(root, name)).filter((folder) => isLink(folder))
  if (links.length > 0) {
    return { message: `In FIELDBOOK_HOME, ${links.join(' and ')} ${links.length === 1 ? 'is a link' : 'are links'}: Fieldbook uses only folders of its own there.`, fix: `Give it a new folder of its own, such as ${instead}.` }
  }
  const ours = existsSync(paths.installJson) || existsSync(madeFoldersFile(paths))
  const taken = OWN_NAMES.filter((name) => existsSync(join(root, name)))
  if (!ours && taken.length > 0) {
    return {
      message: `FIELDBOOK_HOME, ${root}, already holds ${taken.join(', ')}, and they are not Fieldbook's: Fieldbook puts folders of those names there, and uninstall removes what it put in them.`,
      fix: `Give it a new folder of its own, such as ${instead}.`,
    }
  }
  return undefined
}

/** A path with the part of it that exists as the system names it (links followed), and the rest as it is. */
function realAsFarAsItExists(path: string): string {
  let rest = ''
  for (let folder = path; ; folder = dirname(folder)) {
    try {
      const real = realpathSync(folder)
      return rest === '' ? real : posix.join(real, rest)
    } catch {
      if (folder === dirname(folder)) return path
      rest = rest === '' ? posix.basename(folder) : posix.join(posix.basename(folder), rest)
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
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

/**
 * Windows: the note of what setup did to the person's Path (`added` or `created`), where install.json was not there yet
 * to hold it (the extension's first run installs, `--install-only`, before it connects and writes install.json). Setup
 * moves it into install.json's `userPath` when it writes that; uninstall reads either.
 */
export const USER_PATH_FILE = 'user-path'

/** The note's file. */
export function userPathFile(paths: FieldbookPaths): string {
  return join(paths.dataDir, USER_PATH_FILE)
}

/** What the note says; `undefined` where there is none, or it says something else. */
export async function readUserPathNote(paths: FieldbookPaths): Promise<'added' | 'created' | undefined> {
  try {
    const text = (await readPlainFile(userPathFile(paths), { maxBytes: 64 }))?.toString('utf8').trim()
    return text === 'added' || text === 'created' ? text : undefined
  } catch {
    return undefined
  }
}

/** Write the note. */
export async function writeUserPathNote(paths: FieldbookPaths, change: 'added' | 'created'): Promise<void> {
  await writeFileAtomic(userPathFile(paths), `${change}\n`, { mode: 0o600, dirMode: 0o700 })
}
