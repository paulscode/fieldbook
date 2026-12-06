// Whether Fieldbook can open, write and remove files in a project, as the person and outside the sandbox, with no link
// on the way: a command of the agent's can swap a folder on the way for a link out of the project at any moment,
// again and again. Undo's writes (checkpoints/restore.ts) and the attach guard (the extension's context/files.ts) need
// it.
//
// Linux has it (`proc`): a folder is held open, and a name in it is reached through its descriptor
// (`/proc/self/fd/<fd>/<name>`), never by looking its path up again; a file opened is named back by
// `/proc/self/fd/<fd>`. No race.
//
// macOS (`at`) and Windows (`nt`) have it through the system's own handle-relative calls, reached with koffi from
// Fieldbook's copy of dsh (held/): openat/mkdirat/renameat/unlinkat with O_NOFOLLOW (and O_NOFOLLOW_ANY) and
// fcntl(F_GETPATH) on macOS; NtCreateFile relative to a held folder's handle, never through a reparse point, and
// GetFinalPathNameByHandleW on Windows (DESIGN-platforms, §7.4). Where koffi cannot be loaded, or on another system,
// there is no way (`unavailable`), and undo and attaching refuse: comparing real paths before and after is not safe (a
// swap race wrote and removed files outside the project in review).
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import type { HeldFiles } from './held/held.ts'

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
  /** macOS: openat and the other *at calls, relative to held descriptors (held/posix.ts). */
  | { readonly kind: 'at'; readonly files: HeldFiles }
  /** Windows: NtCreateFile relative to held handles (held/windows.ts). */
  | { readonly kind: 'nt'; readonly files: HeldFiles }
  /** No safe way on this system yet: undo and attaching refuse. */
  | { readonly kind: 'unavailable' }

/**
 * The method for a system without loading anything: Linux's, or none. macOS's and Windows' need koffi, which
 * held/load.ts loads from Fieldbook's copy of dsh (noFollowMethodFor).
 */
export function noFollowMethod(platform: NodeJS.Platform = process.platform): NoFollowMethod {
  return platform === 'linux' ? { kind: 'proc' } : { kind: 'unavailable' }
}
