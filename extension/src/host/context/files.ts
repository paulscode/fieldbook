// A file of the folder, read to go in the message (PLAN §4.7, "small things go inline, large things by path"). Only a
// regular file whose real path is inside the folder is read, through a descriptor opened on that real path and checked
// again once open (a link swapped in meanwhile is not followed out of the folder), at most INLINE_BYTES of it; text
// only. Anything else is named, and the model reads it, or not, with its own tools, in its own sandbox.
//
// How it is checked once open depends on the system (the shared core's no-follow.ts): on Linux the kernel names what
// was opened (/proc/self/fd); on macOS, where Node has O_NOFOLLOW_ANY, the open itself refuses a link anywhere on the
// real path; elsewhere (Windows) the file opened must be the very file at the real path, which must still be its own
// real path. That last leaves a race: a folder on the way swapped for a link just before the open and back just
// between the two looks after it.
import { constants } from 'node:fs'
import { lstat, open, readlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { noFollowAnyFlag, noFollowMethod, realPathNow, sameFile, samePlace } from '@fieldbook/shared'
import type { NoFollowMethod } from '@fieldbook/shared'
import { isInside, realPathOf } from '../paths.ts'
import { INLINE_BYTES } from './estimate.ts'

/** What a file of the folder is, for the message. */
export type FileContent =
  /** Small text: it goes in the message. */
  | { readonly kind: 'text'; readonly text: string; readonly bytes: number }
  /** Too large to go in the message: named. */
  | { readonly kind: 'large'; readonly bytes: number }
  /** Not text (a NUL in it, or not UTF-8): named. */
  | { readonly kind: 'binary'; readonly bytes: number }
  /** Not a regular file (a folder, say), or not readable here: named, for the model to look at with its own tools. */
  | { readonly kind: 'other'; readonly why: string }
  /** Not inside the folder (through a link, say): not sent at all, not even its name. */
  | { readonly kind: 'refused'; readonly why: string }

/**
 * Read a file of `folder` (`path` relative to it) for the message: its text when it is small text, otherwise what it
 * is. Never follows a link out of the folder.
 * @param method - how links on the way are kept out: this system's when left out (no-follow.ts).
 * @param platform - the system, for comparing real paths: this one when left out.
 */
export async function readForMessage(folder: string, path: string, maxBytes = INLINE_BYTES, method: NoFollowMethod = noFollowMethod(), platform: NodeJS.Platform = process.platform): Promise<FileContent> {
  const [real, realFolder] = await Promise.all([realPathOf(join(folder, path)), realPathOf(folder)])
  if (real === undefined || realFolder === undefined || !isInside(real, realFolder) || real === realFolder) return { kind: 'refused', why: 'it is not a file inside this folder' }
  let handle
  try {
    // The real path, opened without following a link at its end (and, with O_NOFOLLOW_ANY, anywhere on it): one put
    // there since is refused.
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | noFollowAnyFlag(method))
  } catch {
    return { kind: 'other', why: 'it cannot be read here' }
  }
  try {
    // What was opened: a folder on the way swapped for a link between the look and the open (a command of the agent's
    // can do that, again and again) shows here, and nothing of it is read.
    const moved: FileContent = { kind: 'refused', why: 'it moved out of the folder while it was read' }
    if (!(await openedInside(handle, real, realFolder, method, platform))) return moved
    const content = await readOpened(handle, maxBytes)
    // Without a kernel's word for what was opened, looked at again once read (before and after): a swap that the
    // first look missed may show now, and then nothing of what was read is used.
    if (method.kind === 'realpath' && !(await openedInside(handle, real, realFolder, method, platform))) return moved
    return content
  } finally {
    await handle.close()
  }
}

/** What an open file is, for the message: its text when it is small text, otherwise what it is. */
async function readOpened(handle: FileHandle, maxBytes: number): Promise<FileContent> {
  const status = await handle.stat()
  if (!status.isFile()) return { kind: 'other', why: status.isDirectory() ? 'it is a folder' : 'it is not a regular file' }
  if (status.size > maxBytes) return { kind: 'large', bytes: status.size }
  const buffer = Buffer.alloc(maxBytes + 1)
  let length = 0
  for (;;) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
    if (bytesRead === 0) break
    length += bytesRead
    if (length > maxBytes) return { kind: 'large', bytes: Math.max(status.size, length) }
  }
  const bytes = buffer.subarray(0, length)
  if (bytes.includes(0)) return { kind: 'binary', bytes: length }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { kind: 'binary', bytes: length }
  }
  return { kind: 'text', text, bytes: length }
}

/** The language a fence names for a file, from its extension: what readers of Markdown know. */
export function fenceLanguage(path: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(path)
  return match?.[1]?.toLowerCase() ?? ''
}

/**
 * Whether the file opened at `real` (a real path inside `realFolder`) is inside it. Linux: the path the kernel has
 * for it (openedPath). macOS with O_NOFOLLOW_ANY: the open refused a link anywhere on `real`, so it is the file at
 * `real`. Otherwise: it is the very file (device and file ID) at `real`, and `real` is still its own real path; a
 * race remains (above).
 */
export async function openedInside(handle: FileHandle, real: string, realFolder: string, method: NoFollowMethod, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (method.kind === 'proc') {
    const opened = await openedPath(handle.fd)
    return opened !== undefined && isInside(opened, realFolder) && opened !== realFolder
  }
  if (method.kind === 'nofollow-any') return true
  const [opened, there] = await Promise.all([handle.stat({ bigint: true }), lstat(real, { bigint: true }).catch(() => undefined)])
  if (there === undefined || !sameFile(opened, there)) return false
  const now = await realPathNow(real)
  return now !== undefined && samePlace(now, real, platform)
}

/**
 * The path the kernel has for an open descriptor (`/proc/self/fd/<fd>`): where the file really is, whatever links led
 * there. `undefined` when it cannot be told (no /proc), which is taken as outside.
 */
export async function openedPath(fd: number): Promise<string | undefined> {
  try {
    const path = await readlink(`/proc/self/fd/${fd}`)
    return path.startsWith('/') && !path.endsWith(' (deleted)') ? path : undefined
  } catch {
    return undefined
  }
}
