// Whether Fieldbook can open, write and remove files in a project, as the person and outside the sandbox, with no link
// on the way: a command of the agent's can swap a folder on the way for a link out of the project at any moment,
// again and again. Undo's writes (checkpoints/restore.ts) and the attach guard (the extension's context/files.ts) need
// it.
//
// Linux has it (`proc`): a folder is held open, and a name in it is reached through its descriptor
// (`/proc/self/fd/<fd>/<name>`), never by looking its path up again; a file opened is named back by
// `/proc/self/fd/<fd>`. No race.
//
// Elsewhere there is no way yet (`unavailable`), and undo and attaching refuse: comparing real paths before and after
// is not safe (a swap race wrote and removed files outside the project in review), and O_NOFOLLOW_ANY, on macOS, does
// not cover removing, renaming or making a folder. What they need is handle-relative open, rename, unlink and mkdir
// (macOS openat/renameat/unlinkat; Windows NtCreateFile relative to a folder's handle): DESIGN-platforms, §7.4.
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

/** How a folder is opened to be held: read-only, a folder, and never through a link at its last part. */
export const NOFOLLOW_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

/**
 * A name inside a folder held open (Linux): the kernel goes from the descriptor, never from a path looked up again.
 * The folder itself with no name.
 */
export function insideHeld(handle: Pick<FileHandle, 'fd'>, name?: string): string {
  return name === undefined ? `/proc/self/fd/${handle.fd}` : `/proc/self/fd/${handle.fd}/${name}`
}

/** Whether links on the way can be kept out on this system. */
export type NoFollowMethod =
  /** Linux: through /proc/self/fd. */
  | { readonly kind: 'proc' }
  /** No safe way on this system yet: undo and attaching refuse. */
  | { readonly kind: 'unavailable' }

/** The method for a system: this process's when left out. */
export function noFollowMethod(platform: NodeJS.Platform = process.platform): NoFollowMethod {
  return platform === 'linux' ? { kind: 'proc' } : { kind: 'unavailable' }
}
