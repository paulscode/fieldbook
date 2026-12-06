// Making Fieldbook's own folders, and writing files in them, without following a link a command put there.
//
// A command the agent runs may write in its session's folder. Where that folder holds a folder on the way to one of
// Fieldbook's that is not there yet (~/.local/state with no ~/.local/state/fieldbook; a session in the home folder,
// which checkSessionFolder refuses, and where dsh's own web UI made one the guard plugin lets no tool run), the
// command can put a link there, or make the folder itself with links in it. When Fieldbook then makes its folder or
// writes its file, the link is followed, and Fieldbook's files (the token, the agent's log, its copies of Node and
// dsh, which run outside the sandbox) land in a place the command can read and change.
//
// So the first time a process names Fieldbook's folders (fieldbookPaths), each is noted as the system names it then,
// links followed, with the time. Links that are there then are the person's, at any depth: a FIELDBOOK_HOME, a
// ~/.config or a /home reached through one, the checkpoints or dsh's home moved to another disk and linked back.
// Before Fieldbook makes a folder in one of them, or writes a file there (writeFileAtomic), it looks again, and stops
// where the way to the folder of Fieldbook's now leads elsewhere, or a link on the way in it was made since (its ctime,
// which no one can set back, is later). A command the agent ran may have made it, or the person, who then starts
// Fieldbook again for it to take the change; the message says both. Files are opened without following a link at
// their own name, and only where they are plain files of this user's with one name (openOwnFile, writeOwnFile).
// The sandbox script refuses commands where a link was put on the way to one of Fieldbook's folders (sandbox-runner.ts).
//
// Only POSIX paths are noted: a Windows path (C:\...) is neither protected nor refused here. The Windows phase is to
// do the same with its own paths (DESIGN-platforms).
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, posix } from 'node:path'

/** Fieldbook's folders as they were written, each with where the system had it when this process first named it, and when. */
const noted = new Map<string, { readonly real: string; readonly at: number }>()

/** A folder or file of Fieldbook's is reached through a link that was not there before, or is not a plain file of this user's. */
export class OwnFolderError extends Error {
  override name = 'OwnFolderError'
}

/** What to do about a link: said the same way everywhere. Whoever made it may have been the person. */
const WHAT_NOW =
  'A command the agent ran may have made that change, or you may have: if it was you, start Fieldbook again (reload the VS Code window, or run the fieldbook command again) so that it takes it; if not, undo it (remove the link), then try again.'

/**
 * A folder as the system names it: the part of it that exists with its links followed, and the rest as written; the
 * folder as it is when no part of it does.
 */
export function realFolder(folder: string): string {
  let rest = ''
  for (let at = folder; ; at = posix.dirname(at)) {
    try {
      // The kernel's own answer (realpath(3)), the one every check here uses: on a file system that ignores case, the
      // name as it is on the disk, whatever case it was written in.
      const real = realpathSync.native(at)
      return rest === '' ? real : posix.join(real, rest)
    } catch {
      if (at === posix.dirname(at)) return folder
      rest = rest === '' ? posix.basename(at) : posix.join(posix.basename(at), rest)
    }
  }
}

/** Where a path leads, links followed, its last name too where it is there; else its folder's, with the name as written. */
export function realPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return posix.join(realFolder(posix.dirname(path)), posix.basename(path))
  }
}

/**
 * Note where each of Fieldbook's folders is now, for those not noted yet in this process: what makeOwnFolder holds
 * them to. fieldbookPaths calls it, so it is done when a process first works out its paths. Windows paths are left
 * out (see above).
 */
export function noteOwnFolders(folders: readonly string[], now: number = Date.now()): void {
  for (const folder of folders) {
    const written = posix.normalize(folder)
    if (posix.isAbsolute(written) && !noted.has(written)) noted.set(written, { real: realFolder(written), at: now })
  }
}

/** For tests: forget what was noted. */
export function forgetOwnFolders(): void {
  noted.clear()
}

/** The noted folder of Fieldbook's that holds `folder` (the deepest), or undefined when none does. */
function rootOf(folder: string): { written: string; real: string; at: number } | undefined {
  let found: { written: string; real: string; at: number } | undefined
  for (const [written, { real, at }] of noted) {
    if ((folder === written || folder.startsWith(`${written}/`)) && (found === undefined || written.length > found.written.length)) found = { written, real, at }
  }
  return found
}

/** What a link leads to, for a message. */
function target(path: string): string {
  try {
    return readlinkSync(path)
  } catch {
    return 'somewhere'
  }
}

/** The first link on the way to `folder`, from the top, as "<path> is a link to <target>"; undefined when there is none. */
function firstLink(folder: string): string | undefined {
  const parts = folder.split('/').filter((part) => part !== '')
  for (let index = 1; index <= parts.length; index += 1) {
    const path = `/${parts.slice(0, index).join('/')}`
    try {
      if (lstatSync(path).isSymbolicLink()) return `${path} is a link to ${target(path)}`
    } catch {
      return undefined
    }
  }
  return undefined
}

/** A link in the folder of Fieldbook's `root`, on the way to `folder` (or at it), made after `at`; undefined when none. */
function newLink(root: string, folder: string, at: number): string | undefined {
  const parts = posix.relative(root, folder).split('/').filter((part) => part !== '')
  for (let index = 0; index <= parts.length; index += 1) {
    const path = posix.join(root, ...parts.slice(0, index))
    let status
    try {
      status = lstatSync(path)
    } catch {
      return undefined
    }
    if (status.isSymbolicLink() && status.ctimeMs >= at) return path
  }
  return undefined
}

/** Where `folder` must be: checked now, and given for the check after mkdir; undefined when it is in none of Fieldbook's. */
function check(folder: string): { written: string; at: number } | undefined {
  const normal = posix.normalize(folder)
  const root = rootOf(normal)
  if (root === undefined) return undefined
  const now = realFolder(root.written)
  if (now !== root.real) {
    const link = firstLink(root.written)
    throw new OwnFolderError(
      `Fieldbook did not make or use ${normal}: ${root.written} now leads to ${now}${link === undefined ? '' : ` (${link})`}, and it led to ${root.real} when this Fieldbook process started, so Fieldbook's files would go somewhere else. ${WHAT_NOW}`,
    )
  }
  inside(normal, root)
  return root
}

/** Stop where a link in the folder of Fieldbook's, on the way to `folder`, was made since the folders were noted. */
function inside(folder: string, root: { written: string; at: number }): void {
  const link = newLink(root.written, folder, root.at)
  if (link !== undefined) {
    throw new OwnFolderError(`Fieldbook did not make or use ${folder}: ${link} is a link to ${target(link)}, made after this Fieldbook process started, so Fieldbook's files would go wherever it leads. ${WHAT_NOW}`)
  }
}

/**
 * Make a folder, and those on the way, as mkdir -p does; where it is in one of Fieldbook's folders, only where that
 * folder leads where it did when this process started, and no link on the way in it was made since; checked again
 * after, for one made meanwhile.
 * @throws OwnFolderError when a link leads elsewhere; what the file system said, when the folder cannot be made.
 */
export async function makeOwnFolder(folder: string, mode = 0o700): Promise<void> {
  const root = check(folder)
  await mkdir(folder, { recursive: true, mode })
  if (root !== undefined) inside(posix.normalize(folder), root)
}

/** makeOwnFolder, for code that cannot wait (the setup log). */
export function makeOwnFolderSync(folder: string, mode = 0o700): void {
  const root = check(folder)
  mkdirSync(folder, { recursive: true, mode })
  if (root !== undefined) inside(posix.normalize(folder), root)
}

/** Flags that keep a link at the file's own name, and a named pipe's wait, out (none on systems without them). */
const NO_FOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

function notOurs(file: string, what: string): OwnFolderError {
  return new OwnFolderError(`Fieldbook did not write ${file}: ${what}. ${WHAT_NOW}`)
}

/** Why a file opened is not one to write: not a plain file, another user's, or with a second name elsewhere. */
function refusal(stats: { isFile(): boolean; uid: number; nlink: number }, uid: number | undefined): string | undefined {
  if (!stats.isFile()) return 'it is not a plain file'
  if (uid !== undefined && stats.uid !== uid) return 'it belongs to another user'
  if (stats.nlink > 1) return 'it has another name somewhere else (a hard link), which a write here would change too'
  return undefined
}

/** The open's error, as an OwnFolderError where it is a link at the file's name. */
function opening(file: string, error: unknown): unknown {
  return (error as NodeJS.ErrnoException).code === 'ELOOP' ? notOurs(file, 'it is a link') : error
}

/**
 * Open a file of Fieldbook's to write, made where it is missing: never through a link at its own name, and only where
 * it is a plain file of this user's with no other name. Its folder is made as makeOwnFolder makes it. `append` adds at
 * the end; `replace` empties it first (after the checks).
 * @throws OwnFolderError when it is not such a file; what the file system said otherwise.
 */
export async function openOwnFile(file: string, how: 'append' | 'replace', mode = 0o600, uid: number | undefined = process.getuid?.()): Promise<FileHandle> {
  // The system's own dirname: a Windows path has no / in it.
  await makeOwnFolder(dirname(file))
  let handle: FileHandle
  try {
    handle = await open(file, constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW | (how === 'append' ? constants.O_APPEND : 0), mode)
  } catch (error) {
    throw opening(file, error)
  }
  try {
    const why = refusal(await handle.stat(), uid)
    if (why !== undefined) throw notOurs(file, why)
    if (how === 'replace') await handle.truncate(0)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** openOwnFile, for code that cannot wait (logs): a file descriptor, to close. */
export function openOwnFileSync(file: string, how: 'append' | 'replace', mode = 0o600, uid: number | undefined = process.getuid?.()): number {
  makeOwnFolderSync(dirname(file))
  let fd: number
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW | (how === 'append' ? constants.O_APPEND : 0), mode)
  } catch (error) {
    throw opening(file, error)
  }
  try {
    const why = refusal(fstatSync(fd), uid)
    if (why !== undefined) throw notOurs(file, why)
    if (how === 'replace') ftruncateSync(fd, 0)
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/** Write a file of Fieldbook's whole, as openOwnFile opens it. */
export async function writeOwnFile(file: string, content: string, mode = 0o600): Promise<void> {
  const handle = await openOwnFile(file, 'replace', mode)
  try {
    await handle.writeFile(content, 'utf8')
  } finally {
    await handle.close()
  }
}
