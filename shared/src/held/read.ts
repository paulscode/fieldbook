// A file of a folder read for the message on macOS and Windows (the extension's context/files.ts; Linux reads through
// /proc there): its real path is walked from the folder's, each folder opened inside the one before it, never through
// a link, the file opened the same way, and what was opened named back by the system and checked to be inside the
// folder before anything of it is read. A folder on the way swapped for a link meanwhile makes the walk fail: nothing
// outside is opened, let alone read.
import { isAbsolute, relative, sep } from 'node:path'
import { closeEvery, codeOf } from './held.ts'
import type { HeldFiles, HeldHandle } from './held.ts'

/** What reading a file came to. */
export type HeldRead =
  | { readonly kind: 'bytes'; readonly bytes: Buffer }
  | { readonly kind: 'large'; readonly bytes: number }
  | { readonly kind: 'other'; readonly why: string }
  | { readonly kind: 'refused'; readonly why: string }

/** `path` is `folder` itself or inside it, by the names alone (this system's rules: no case on Windows). */
export function isInsideFolder(path: string, folder: string): boolean {
  const inside = relative(folder, path)
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
}

/**
 * Read at most `maxBytes` of the file at `real`, a real path inside the real folder `realFolder`. The opens are quick
 * calls on this thread; the reads are off it.
 * @param hydrate - whether a file whose content is elsewhere (a cloud file's placeholder, on Windows) is fetched to be
 * read: not when only its cost is wanted.
 * @returns its bytes when it is a regular file no larger; otherwise what it is.
 */
export async function readThrough(files: HeldFiles, realFolder: string, real: string, maxBytes: number, { hydrate = true }: { readonly hydrate?: boolean } = {}): Promise<HeldRead> {
  const parts = relative(realFolder, real).split(sep)
  if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..')) return { kind: 'refused', why: 'it is not a file inside this folder' }
  const name = parts.pop() as string
  const held: HeldHandle[] = []
  try {
    try {
      held.push(files.openTop(realFolder))
      for (const part of parts) held.push(files.openFolder(held.at(-1) as HeldHandle, part))
    } catch (error) {
      const code = codeOf(error)
      return code === 'ELOOP' || code === 'ENOTDIR' ? { kind: 'refused', why: 'it moved out of the folder while it was read' } : { kind: 'other', why: 'it cannot be read here' }
    }
    let file: HeldHandle
    try {
      file = files.openToRead(held.at(-1) as HeldHandle, name, { hydrate })
    } catch (error) {
      const code = codeOf(error)
      if (code === 'EAGAIN') return { kind: 'other', why: 'its content is not on this computer yet' }
      return code === 'ELOOP' ? { kind: 'refused', why: 'it moved out of the folder while it was read' } : { kind: 'other', why: 'it cannot be read here' }
    }
    held.push(file)
    // What was opened, as the system names it: never outside the folder (the walk saw to that; this is a second look).
    const opened = files.pathOf(file)
    if (opened === undefined || !isInsideFolder(opened, realFolder) || relative(realFolder, opened) === '') return { kind: 'refused', why: 'it moved out of the folder while it was read' }
    const info = files.info(file)
    if (info.kind !== 'file') return { kind: 'other', why: info.kind === 'folder' ? 'it is a folder' : 'it is not a regular file' }
    if (info.size > maxBytes) return { kind: 'large', bytes: info.size }
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    for (;;) {
      const read = await files.read(file, buffer, length, buffer.length - length, length)
      if (read === 0) break
      length += read
      if (length > maxBytes) return { kind: 'large', bytes: Math.max(info.size, length) }
    }
    return { kind: 'bytes', bytes: buffer.subarray(0, length) }
  } catch {
    return { kind: 'other', why: 'it cannot be read here' }
  } finally {
    closeEvery(held)
  }
}
