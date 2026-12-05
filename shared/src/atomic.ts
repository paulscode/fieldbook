// Replacing a file in one step, so a reader sees the old content or the new content and never half of either.
import { randomBytes } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { makeOwnFolder } from './own-folders.ts'

export interface AtomicWriteOptions {
  /** Permission bits of the file, for example `0o600`. */
  readonly mode: number
  /** Permission bits for the folders this call has to create. Folders that exist keep theirs. */
  readonly dirMode?: number
}

/**
 * Write `content` to a new file beside `file`, then rename it over `file`.
 *
 * The new file is created exclusively with exactly `options.mode`, so replacing a file that others could read
 * leaves one they cannot, and its content is on disk before the rename. If anything fails, the temporary file is
 * removed and `file` is left as it was.
 */
export async function writeFileAtomic(file: string, content: string, options: AtomicWriteOptions): Promise<void> {
  // In one of Fieldbook's folders, only where it is where it was when Fieldbook started (own-folders.ts).
  await makeOwnFolder(dirname(file), options.dirMode ?? 0o777)
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, 'wx', options.mode)
    // The mode given to open() is narrowed by the process's umask; this makes it exact.
    await handle.chmod(options.mode)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, file)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(temp, { force: true })
    throw error
  }
}
