// How Fieldbook makes sure a file it opens or writes in a project, as the person and outside the sandbox, is where its
// path says, with no link on the way: a command of the agent's can swap a folder on the way for a link out of the
// project at any moment, again and again. Undo's writes (checkpoints/restore.ts) and the attach guard (the
// extension's context/files.ts) use it. One method for each system (DESIGN-platforms §7.4):
//
// - Linux, `proc`: what was opened is named by the kernel. A folder is held open, and a name in it is reached through
//   its descriptor (`/proc/self/fd/<fd>/<name>`), never by looking its path up again; a file opened is named back by
//   `/proc/self/fd/<fd>`. No race.
// - macOS, `nofollow-any`, where Node has `fs.constants.O_NOFOLLOW_ANY` (macOS 11 and later refuse, with ELOOP, an open
//   whose path has a link anywhere in it): files and folders are opened with it, so what is opened is at the path as
//   written; and the checks of `realpath` are made too, for what is done by path (making a folder, renaming,
//   removing). Node 24 is not known to have the constant (Electron's Node on macOS, checked, has not); where it has
//   not, macOS uses `realpath`.
// - Otherwise (Windows; macOS without the constant), `realpath`: every folder on the way is looked at without
//   following a link (a symbolic link or a junction is refused), its real path must be the path as written, and that
//   before and after each write; a file opened must be the very file (device and file ID) at its real path. What
//   remains is a race: a command that swaps a folder for a link between the check and the write, and back again
//   before the check after it, can still send a removal (or a new folder) out of the project. The supervisor refuses
//   an undo while any command of the agent's runs in the folder (checkpoints/service.ts), so only a command that
//   escaped that count could race it.
import { constants as fsConstants } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { realpath } from 'node:fs/promises'

/** How links on the way are kept out, on this system. */
export type NoFollowMethod =
  /** Linux: through /proc/self/fd. */
  | { readonly kind: 'proc' }
  /** macOS, where Node has O_NOFOLLOW_ANY: `flag` is its value, given to every open; and the checks of `realpath`. */
  | { readonly kind: 'nofollow-any'; readonly flag: number }
  /** Real paths compared, before and after: a race remains (above). */
  | { readonly kind: 'realpath' }

export interface NoFollowFacts {
  /** The system: this process's when left out. */
  readonly platform?: NodeJS.Platform
  /** Node's fs.constants: this Node's when left out. O_NOFOLLOW_ANY is in them only where Node has it. */
  readonly constants?: Readonly<Record<string, number | undefined>>
}

/** The method for a system, with what its Node has (fs.constants). */
export function noFollowMethod({ platform = process.platform, constants = fsConstants as unknown as Record<string, number | undefined> }: NoFollowFacts = {}): NoFollowMethod {
  if (platform === 'linux') return { kind: 'proc' }
  const flag = constants['O_NOFOLLOW_ANY']
  if (platform === 'darwin' && typeof flag === 'number' && flag !== 0) return { kind: 'nofollow-any', flag }
  return { kind: 'realpath' }
}

/** The flag to add to every open for a method: O_NOFOLLOW_ANY's value, or 0. */
export function noFollowAnyFlag(method: NoFollowMethod): number {
  return method.kind === 'nofollow-any' ? method.flag : 0
}

/**
 * Whether two real paths are the same place: byte for byte on Linux; without regard to case on macOS and Windows,
 * whose file systems are, as a rule, case-insensitive (a real path there may spell a name otherwise than the path
 * looked up).
 */
export function samePlace(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'darwin' || platform === 'win32') return left.length === right.length && left.toLowerCase() === right.toLowerCase()
  return left === right
}

/** A path's real path, as the system resolves it (realpath, Node's native one); `undefined` when it cannot. */
export async function realPathNow(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return undefined
  }
}

/** Whether two looks at a file found the same one: the same device and file ID (as BigInts: Windows's are 64-bit). */
export function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}
