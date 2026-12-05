// Making Fieldbook's own folders, and the folders in them, without following a link that was not there before.
//
// A command the agent runs may write in its session's folder. Where that folder holds a folder on the way to one of
// Fieldbook's that is not there yet (~/.local/state with no ~/.local/state/fieldbook; a session in the home folder,
// which checkSessionFolder refuses but dsh's own web UI does not ask about), the command can put a link there. When
// Fieldbook then makes its folder, mkdir follows the link, and Fieldbook's files (the token, the agent's log, its
// copies of Node and dsh, which run outside the sandbox) land in a folder the command can read and change.
//
// So the first time a process names Fieldbook's folders (fieldbookPaths), each is noted as the system names it then,
// links followed (a FIELDBOOK_HOME, a ~/.config or a /home reached through a link of the person's are as they were).
// Before Fieldbook makes a folder in one of them, or writes a file there (writeFileAtomic), it looks again: where the
// way to it now leads elsewhere, it stops, and says which link is to blame. After making it, the folder must be where
// it was to be, with no link in it either. The sandbox script refuses commands where the same is found (sandbox-runner.ts).
import { lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { posix } from 'node:path'

/** Fieldbook's folders as they were written, each with where the system had it when this process first named it. */
const noted = new Map<string, string>()

/** A folder of Fieldbook's is reached through a link that was not there when Fieldbook started. */
export class OwnFolderError extends Error {
  override name = 'OwnFolderError'
}

/**
 * A folder as the system names it: the part of it that exists with its links followed, and the rest as written; the
 * folder as it is when no part of it does.
 */
export function realFolder(folder: string): string {
  let rest = ''
  for (let at = folder; ; at = posix.dirname(at)) {
    try {
      const real = realpathSync(at)
      return rest === '' ? real : posix.join(real, rest)
    } catch {
      if (at === posix.dirname(at)) return folder
      rest = rest === '' ? posix.basename(at) : posix.join(posix.basename(at), rest)
    }
  }
}

/**
 * Note where each of Fieldbook's folders is now, for those not noted yet in this process: what makeOwnFolder holds
 * them to. fieldbookPaths calls it, so it is done when a process first works out its paths.
 */
export function noteOwnFolders(folders: readonly string[]): void {
  for (const folder of folders) {
    const written = posix.normalize(folder)
    if (posix.isAbsolute(written) && !noted.has(written)) noted.set(written, realFolder(written))
  }
}

/** For tests: forget what was noted. */
export function forgetOwnFolders(): void {
  noted.clear()
}

/** The noted folder of Fieldbook's that holds `folder` (the deepest), or undefined when none does. */
function rootOf(folder: string): [written: string, real: string] | undefined {
  let found: [string, string] | undefined
  for (const [written, real] of noted) {
    if ((folder === written || folder.startsWith(`${written}/`)) && (found === undefined || written.length > found[0].length)) found = [written, real]
  }
  return found
}

/** The first link on the way to `folder`, from the top, and what it leads to; undefined when there is none. */
function firstLink(folder: string, isLink: (path: string) => boolean, target: (path: string) => string): string | undefined {
  const parts = folder.split('/').filter((part) => part !== '')
  for (let index = 1; index <= parts.length; index += 1) {
    const path = `/${parts.slice(0, index).join('/')}`
    try {
      if (isLink(path)) return `${path} is a link to ${target(path)}`
    } catch {
      return undefined
    }
  }
  return undefined
}

function moved(folder: string, written: string, real: string, now: string, link: string | undefined): OwnFolderError {
  const why = link === undefined ? `${written} now leads to ${now}` : link
  return new OwnFolderError(
    `Fieldbook did not make or use ${folder}: ${why}, which it did not when Fieldbook started (it was ${real}), so Fieldbook's files would go wherever that leads. If you did not make that link, a command the agent ran may have: remove it, then try again.`,
  )
}

const linkOnDisk = (path: string): boolean => lstatSync(path).isSymbolicLink()
const targetOnDisk = (path: string): string => readlinkSync(path)

/** Where `folder` must be, as the system names it, when it is in a noted folder of Fieldbook's; else undefined. */
function expected(folder: string): { written: string; real: string; at: string } | undefined {
  const normal = posix.normalize(folder)
  const root = rootOf(normal)
  if (root === undefined) return undefined
  const [written, real] = root
  const now = realFolder(written)
  if (now !== real) throw moved(normal, written, real, now, firstLink(written, linkOnDisk, targetOnDisk))
  const at = posix.join(real, posix.relative(written, normal))
  // The part of it that is there already, in the folder of Fieldbook's: no link either, before anything is made.
  const there = realFolder(normal)
  if (there !== at) throw moved(normal, written, at, there, firstLink(normal, linkOnDisk, targetOnDisk))
  return { written, real, at }
}

/**
 * Make a folder, and those on the way, as mkdir -p does; where it is in one of Fieldbook's folders, only where that
 * folder is where it was when Fieldbook started, and with no link in the part in it.
 * @throws OwnFolderError when a link leads elsewhere; what the file system said, when the folder cannot be made.
 */
export async function makeOwnFolder(folder: string, mode = 0o700): Promise<void> {
  const want = expected(folder)
  await mkdir(folder, { recursive: true, mode })
  if (want !== undefined) made(folder, want, await realpath(folder))
}

/** makeOwnFolder, for code that cannot wait (the setup log). */
export function makeOwnFolderSync(folder: string, mode = 0o700): void {
  const want = expected(folder)
  mkdirSync(folder, { recursive: true, mode })
  if (want !== undefined) made(folder, want, realpathSync(folder))
}

/** After mkdir: the folder must be where it was to be, as the system names it (so no link on the way in it either). */
function made(folder: string, want: { written: string; at: string }, now: string): void {
  const normal = posix.normalize(folder)
  if (now !== want.at) throw moved(normal, want.written, want.at, now, firstLink(normal, linkOnDisk, targetOnDisk))
}
