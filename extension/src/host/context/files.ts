// A file of the folder, read to go in the message (PLAN §4.7, "small things go inline, large things by path"). Only a
// regular file whose real path is inside the folder is read, through a descriptor opened on that real path and checked
// again once open (a link swapped in meanwhile is not followed out of the folder), at most INLINE_BYTES of it; text
// only. Anything else is named, and the model reads it, or not, with its own tools, in its own sandbox. On macOS and
// Windows the real path is walked from the folder's through the system's handle-relative calls instead, never through a
// link (the shared core's held/read.ts).
import { constants } from 'node:fs'
import { open, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { noFollowMethod, readThrough } from '@fieldbook/shared'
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

/** Why no file is read for the message on a system without a safe way (the shared core's no-follow.ts). */
export const ATTACH_UNAVAILABLE = 'reading a file into the message is not available on this system yet'

/**
 * Read a file of `folder` (`path` relative to it) for the message: its text when it is small text, otherwise what it
 * is. Never follows a link out of the folder. Where there is no safe way (no-follow.ts) every file is refused
 * (ATTACH_UNAVAILABLE).
 * @param method - how a name is reached without a link on the way: Linux's when left out there, none elsewhere.
 * @param hydrate - on Windows, whether a cloud file's content is fetched to be read (not for a cost alone).
 */
export async function readForMessage(folder: string, path: string, maxBytes = INLINE_BYTES, method: NoFollowMethod = noFollowMethod(), { hydrate = true }: { readonly hydrate?: boolean } = {}): Promise<FileContent> {
  if (method.kind === 'unavailable') return { kind: 'refused', why: ATTACH_UNAVAILABLE }
  const [real, realFolder] = await Promise.all([realPathOf(join(folder, path)), realPathOf(folder)])
  if (real === undefined || realFolder === undefined || !isInside(real, realFolder) || real === realFolder) return { kind: 'refused', why: 'it is not a file inside this folder' }
  if (method.kind !== 'proc') {
    const read = await readThrough(method.files, realFolder, real, maxBytes, { hydrate })
    return read.kind === 'bytes' ? contentOf(read.bytes) : read
  }
  let handle
  try {
    // The real path, opened without following a link at its end: one put there since is refused.
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return { kind: 'other', why: 'it cannot be read here' }
  }
  try {
    // What was opened, as the kernel names it: a folder on the way swapped for a link between the look and the open
    // (a command of the agent's can do that, again and again) shows here, and nothing of it is read.
    const opened = await openedPath(handle.fd)
    if (opened === undefined || !isInside(opened, realFolder) || opened === realFolder) return { kind: 'refused', why: 'it moved out of the folder while it was read' }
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
  } finally {
    await handle.close()
  }
}

/** Bytes read through a handle-relative method, as text when they are UTF-8 with no NUL (as the Linux reading above). */
function contentOf(bytes: Buffer): FileContent {
  if (bytes.includes(0)) return { kind: 'binary', bytes: bytes.length }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { kind: 'binary', bytes: bytes.length }
  }
  return { kind: 'text', text, bytes: bytes.length }
}

/** The language a fence names for a file, from its extension: what readers of Markdown know. */
export function fenceLanguage(path: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(path)
  return match?.[1]?.toLowerCase() ?? ''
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
