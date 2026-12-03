// dsh's own copy of the patch for one start: written in the runtime folder, which only the person can enter, from
// the text generated from config.json for this start; the dump and the started dsh are given this copy, and it is
// checked again just before dsh starts. The patch in the configuration folder is the person's to read: nothing
// that changes it after the check reaches dsh.
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { NotPlainFileError, readPlainFile } from '../plain-file.ts'
import type { CheckFinding } from './files.ts'

/** The copy's name in the runtime folder. */
export const START_PATCH_NAME = 'dsh.patch.yml'

/** Where the copy for a runtime folder is. */
export function startPatchIn(runDir: string): string {
  return join(runDir, START_PATCH_NAME)
}

/** Write the copy for this start, mode 0600, in one step. */
export async function writeStartPatch(file: string, text: string): Promise<void> {
  await writeFileAtomic(file, text, { mode: 0o600 })
}

/**
 * Check the copy: a plain file of the person's, mode 0600, holding exactly the text written for this start.
 * @param uid - the person's user ID; this process's when left out.
 * @returns the findings; none when it is as written.
 */
export async function checkStartPatch(file: string, text: string, uid: number = process.getuid?.() ?? -1): Promise<CheckFinding[]> {
  const found = (what: string): CheckFinding[] => [
    { code: 'patch-copy', message: `dsh's copy of the patch for this start, ${file}, ${what}. dsh composes its configuration from it, so Fieldbook does not let it run with this copy.` },
  ]
  let stats
  try {
    stats = await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return found('is missing')
    throw error
  }
  if (!stats.isFile()) return found('is not a plain file')
  if (stats.uid !== uid) return found('belongs to another user')
  if ((stats.mode & 0o777) !== 0o600) return found(`has mode ${(stats.mode & 0o777).toString(8).padStart(4, '0')}, not 0600`)
  const changed = found('is not what Fieldbook wrote for this start: it was changed')
  let written: Buffer | undefined
  try {
    // Never more than was written: a longer file is not the one written.
    written = await readPlainFile(file, { maxBytes: Buffer.byteLength(text) })
  } catch (error) {
    if (!(error instanceof NotPlainFileError)) throw error
    // Longer than what was written, or replaced by something else since it was looked at.
    return error.tooLarge ? changed : found(`is not a plain file: it is ${error.found}`)
  }
  if (written === undefined) return found('is missing')
  return written.toString('utf8') === text ? [] : changed
}
