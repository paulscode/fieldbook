// koffi, the foreign-function library dsh itself depends on, loaded from Fieldbook's copy of dsh (never from the
// project or the person's own modules): only what the handle-relative operations use of it is typed here.
import { createRequire } from 'node:module'
import { join } from 'node:path'

/** A C function bound by koffi. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NativeFunction = ((...args: any[]) => any) & {
  /** The same call on koffi's own thread; the last argument is a callback (error, result). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async: (...args: any[]) => void
}

export interface KoffiLibrary {
  func(definition: string): NativeFunction
  func(convention: string, name: string, result: string, args: string[]): NativeFunction
}

export interface Koffi {
  load(path: string): KoffiLibrary
  /** errno as the last call left it (POSIX). */
  errno(): number
  /** The address of a buffer koffi is handed, for pointers inside structures. */
  address(value: unknown): bigint
}

/** koffi's own folder in an install of the pinned dsh (`<root>/node_modules/koffi`). */
export function koffiFolderOf(dshRoot: string): string {
  return join(dshRoot, 'node_modules', 'koffi')
}

/**
 * Load koffi from its folder.
 * @throws when it cannot be loaded (missing, or no binary for this system and processor).
 */
export function loadKoffi(folder: string): Koffi {
  const index = join(folder, 'index.cjs')
  return createRequire(index)(index) as Koffi
}
