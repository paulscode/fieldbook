// Reading a file that something else may have put in place. The checks read files in dsh's home, Fieldbook's own
// files and the pin, and no such read may wait for ever or take in without end: a named pipe (FIFO) where a file
// should be holds an ordinary read until something writes to it, and a device can give without end.
//
// readPlainFile reads a plain (regular) file and nothing else. It looks first (lstat, or stat where a link is to be
// followed), opens without blocking (O_NONBLOCK) and, unless told to follow a link, without following one
// (O_NOFOLLOW); checks again what it opened (fstat), in case something else was put there in between; and reads no
// more than a set number of bytes.
import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'

export interface PlainFileOptions {
  /** The most bytes the file may hold. */
  readonly maxBytes: number
  /**
   * Whether a symbolic link at the path is followed to the file it names (config.json may be a link a person keeps
   * with their other settings). Off when left out: a link is then not a plain file.
   */
  readonly followLink?: boolean
}

/** What is at a path is not a plain file, or holds more than the caller reads. Its message says which, plainly. */
export class NotPlainFileError extends Error {
  override name = 'NotPlainFileError'
  readonly path: string
  /** What is there instead, in words: "a named pipe", "a folder", ...; or, for a file too large, "larger than 1 MiB". */
  readonly found: string
  /** A plain file, but larger than the caller reads. */
  readonly tooLarge: boolean

  constructor(path: string, found: string, tooLarge = false) {
    super(tooLarge ? `${path} is ${found}, more than Fieldbook reads there.` : `${path} is ${found}, not a plain file.`)
    this.path = path
    this.found = found
    this.tooLarge = tooLarge
  }
}

/**
 * Read a plain file, without waiting on anything else that may be at its path.
 * @returns its bytes; `undefined` when nothing is there.
 * @throws NotPlainFileError when what is there is not a plain file (a folder, a named pipe, a socket, a device; a
 * link, unless `followLink`), or holds more than `maxBytes`; the error of the file system when it cannot be read.
 */
export async function readPlainFile(path: string, options: PlainFileOptions): Promise<Buffer | undefined> {
  const { maxBytes } = options
  const follow = options.followLink === true
  let seen: Stats
  try {
    seen = follow ? await stat(path) : await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    // A link that leads round in a circle.
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new NotPlainFileError(path, 'a link that leads nowhere')
    throw error
  }
  refuse(path, seen, maxBytes)
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | (follow ? 0 : constants.O_NOFOLLOW))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Gone, or replaced by a link, since it was looked at.
    if (code === 'ENOENT') return undefined
    if (code === 'ELOOP') throw new NotPlainFileError(path, follow ? 'a link that leads nowhere' : 'a symbolic link')
    throw error
  }
  try {
    // What was opened, which may not be what was looked at.
    refuse(path, await handle.stat(), maxBytes)
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      // One byte past the limit at most: a file that grew since it was looked at is caught.
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      chunks.push(chunk.subarray(0, bytesRead))
      total += bytesRead
      if (total > maxBytes) throw new NotPlainFileError(path, `larger than ${sizeText(maxBytes)}`, true)
    }
    return Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

/** @throws NotPlainFileError unless the stats are a plain file's of at most maxBytes. */
function refuse(path: string, stats: Stats, maxBytes: number): void {
  if (!stats.isFile()) throw new NotPlainFileError(path, kindOf(stats))
  if (stats.size > maxBytes) throw new NotPlainFileError(path, `larger than ${sizeText(maxBytes)}`, true)
}

/** What something that is not a plain file is, in words. */
export function kindOf(stats: Stats): string {
  if (stats.isDirectory()) return 'a folder'
  if (stats.isSymbolicLink()) return 'a symbolic link'
  if (stats.isFIFO()) return 'a named pipe'
  if (stats.isSocket()) return 'a socket'
  if (stats.isCharacterDevice() || stats.isBlockDevice()) return 'a device'
  return 'something other than a file'
}

/** A size limit in words: "1 MiB", "4 KiB", "300 bytes". */
function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`
  return `${bytes} bytes`
}
