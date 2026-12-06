// The runtime folder (paths.runDir) on disk: made when missing, and used only when it is a real folder of the
// person's, mode 0700, not a link. The agent's socket, agent.json, leases and dsh's copy of the patch are there, and
// dsh is started in it: a link would put them wherever it leads, and a folder others may enter would show them.
import { lstat, mkdir, readFile, readlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { ACCESS_NOT_CHECKED, checkOwnerOnly } from '../file-access.ts'
import type { AccessCheck, AccessFacts } from '../file-access.ts'
import type { CheckFinding } from './files.ts'
import { makeOwnFolder } from '../own-folders.ts'

/** The runtime folder is not one Fieldbook uses. The message says what to do. */
export class RunFolderError extends Error {
  override name = 'RunFolderError'
}

/**
 * Make the runtime folder when it is missing (its parent too, mode 0700), then check it (checkRunFolder).
 * @returns what checkRunFolder found: `ok`, or, on Windows, `not-checked`.
 * @throws RunFolderError when it is not a folder Fieldbook uses; what the file system said, when it cannot be made.
 */
export async function makeRunFolder(folder: string, facts: AccessFacts = {}): Promise<Exclude<AccessCheck, { kind: 'refused' }>> {
  await makeOwnFolder(dirname(folder))
  try {
    await mkdir(folder, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return checkRunFolder(folder, facts)
}

/**
 * Check the runtime folder, without following a link: it must be a folder, owned by the person (`uid`, this
 * process's user when left out), of mode 0700. On Windows, who may enter it is not checked yet (file-access.ts).
 * @returns `ok`; or `not-checked` on Windows, for the caller to show as a warning.
 * @throws RunFolderError when it is not, with a plain message; what the file system said, when it cannot be looked at.
 */
export async function checkRunFolder(folder: string, facts: AccessFacts = {}): Promise<Exclude<AccessCheck, { kind: 'refused' }>> {
  const status = await lstat(folder)
  const refuse = (what: string, todo: string): never => {
    throw new RunFolderError(
      `${folder} ${what}. Fieldbook keeps the running agent's files there (its control socket, its record, dsh's copy of the patch) and starts dsh in it, so it uses it only as a folder of your own that only you may enter (mode 0700). ${todo}`,
    )
  }
  if (status.isSymbolicLink()) {
    const target = await readlink(folder).catch(() => 'somewhere')
    refuse(`is a link (to ${target}), not a folder`, `Remove the link (Fieldbook makes the folder again), then try again.`)
  }
  if (!status.isDirectory()) refuse('is not a folder', 'Move it out of the way (Fieldbook makes the folder again), then try again.')
  const { platform = process.platform, uid = process.getuid?.() } = facts
  // The owner is compared only where there is a user ID to compare with (checkOwnerOnly would refuse without one).
  const owner = uid ?? status.uid
  const access = checkOwnerOnly(folder, status, 'exact', { platform, uid: owner })
  if (access.kind === 'refused') {
    if (status.uid !== owner) refuse(`belongs to another user (user ID ${status.uid})`, 'Remove it, or have it removed (Fieldbook makes the folder again), then try again.')
    refuse(access.what, platform === 'win32' ? 'Remove it (Fieldbook makes the folder again, as yours alone), then try again.' : `Run chmod 700 ${folder}, then try again.`)
  }
  return access.kind === 'not-checked' ? access : { kind: 'ok' }
}

/**
 * What the privacy check says of a folder made by makeRunFolder, which checked it then: on Windows, where who may enter
 * it is not checked yet, a warning that says so (and a finding that stops the start, should checkRunFolder refuse it);
 * nothing elsewhere, where makeRunFolder refused it unless it was the person's alone (its mode is not checked again
 * here, as it was not before).
 */
export async function runFolderFindings(folder: string, facts: AccessFacts = {}): Promise<CheckFinding[]> {
  if ((facts.platform ?? process.platform) !== 'win32') return []
  try {
    const access = await checkRunFolder(folder, facts)
    return access.kind === 'not-checked' ? [{ code: ACCESS_NOT_CHECKED, message: `${folder}, where the agent's files for this start are, ${access.what}.`, warning: true }] : []
  } catch (error) {
    if (error instanceof RunFolderError) return [{ code: 'run-folder', message: error.message }]
    throw error
  }
}

/**
 * The longest path a Unix socket may have, in bytes: the size of `sun_path`, 108 on Linux and 104 on macOS and the
 * BSDs. Node accepts a path that fills it whole.
 */
export const SOCKET_PATH_LIMIT = process.platform === 'linux' ? 108 : 104

/**
 * Why the agent's control socket cannot be at `socket`: its path is longer than a socket's may be. `undefined` when it
 * fits.
 */
export function socketPathProblem(socket: string, limit: number = SOCKET_PATH_LIMIT, platform: NodeJS.Platform = process.platform): string | undefined {
  // Windows: the path is a file naming the supervisor's pipe (control.ts), of any length a file may have.
  if (platform === 'win32') return undefined
  const bytes = Buffer.byteLength(socket)
  if (bytes <= limit) return undefined
  return (
    `The agent's control socket would be ${socket}, a path of ${bytes} bytes, and this system allows at most ${limit} for a socket. ` +
    "Give Fieldbook a shorter data folder (FIELDBOOK_HOME, or XDG_DATA_HOME), or set XDG_RUNTIME_DIR to a short folder of your own of mode 0700 (such as /run/user/<your user ID>), where Fieldbook then keeps the agent's files."
  )
}

/**
 * The note, in the data folder, of every runtime folder an agent of this home has used (a terminal's XDG_RUNTIME_DIR
 * may differ from another's): `fieldbook uninstall` removes each that is still this home's (isOwnRunDir).
 */
export const RUN_FOLDERS_FILE = 'run-folders'

/** The runtime folders the note names. */
export async function readRunFolders(dataDir: string): Promise<string[]> {
  const text = await readFile(join(dataDir, RUN_FOLDERS_FILE), 'utf8').catch(() => '')
  return text.split('\n').filter((line) => isAbsolute(line) && !/[\0\r]/.test(line))
}

/** Add a runtime folder to the note, where it is not there yet. */
export async function noteRunFolder(dataDir: string, folder: string): Promise<void> {
  const known = await readRunFolders(dataDir)
  if (known.includes(folder)) return
  await writeFileAtomic(join(dataDir, RUN_FOLDERS_FILE), [...known, folder].map((line) => `${line}\n`).join(''), { mode: 0o600, dirMode: 0o700 })
}
