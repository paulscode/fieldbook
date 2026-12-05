// Who may reach a file or folder of Fieldbook's: the checks that a file is the person's own and that nobody else may
// read or change it, before Fieldbook trusts what is in it (dsh's copy of the patch, the guard's copy, the server's
// certificate authority, the runtime folder).
//
// On Linux and macOS that is the owner (the user ID) and the mode bits. Windows has neither: process.getuid is not
// there, and the mode Node reports is made up from the read-only attribute (0666 or 0444, whoever may reach the
// file), so the same check there would refuse every file, every start. What says who may reach a file on Windows is
// its access control list (and, against the agent's own commands, its integrity label: DESIGN-platforms §4.3). Reading
// one needs code Fieldbook does not have yet; until it has, checkWindowsAccess is the seam, and it says "not checked"
// rather than "fine": callers pass that on as a warning the person sees, never as a pass.
import type { Stats } from 'node:fs'

/** What a check of who may reach a file found. */
export type AccessCheck =
  | { readonly kind: 'ok' }
  /** Someone else may reach it, or it is not the person's: `what` says which, to follow the file's name. */
  | { readonly kind: 'refused'; readonly what: string }
  /** The check could not be made on this system yet: `what` says so, to follow the file's name. */
  | { readonly kind: 'not-checked'; readonly what: string }

/** How strict the mode must be: exactly 0600 (0700 for a folder), or no bits for the group and others. */
export type ModeRule = 'exact' | 'owner-only'

export interface AccessFacts {
  /** The system: this process's when left out. */
  readonly platform?: NodeJS.Platform
  /** The person's user ID: this process's when left out. Not used on Windows, which has none. */
  readonly uid?: number | undefined
}

/** The finding code of a check that could not be made on this system yet (a warning: it does not stop a start). */
export const ACCESS_NOT_CHECKED = 'access-not-checked'

/** What a check that is not made on Windows yet says, after the file's name. */
export const NOT_CHECKED_ON_WINDOWS = 'was not checked for who else may read or change it: Fieldbook does not check that on Windows yet'

/**
 * Whether a file (or a folder) that was looked at, without following a link, is the person's own and nobody else may
 * read or change it. On Linux and macOS: owned by `uid`, and of mode 0600 (`exact`, 0700 for a folder) or with no
 * bits for the group and others (`owner-only`). On Windows: checkWindowsAccess.
 * @param path - the file, for the Windows check.
 * @param stats - what lstat or fstat gave for it.
 */
export function checkOwnerOnly(path: string, stats: Stats, rule: ModeRule, { platform = process.platform, uid = process.getuid?.() }: AccessFacts = {}): AccessCheck {
  if (platform === 'win32') return checkWindowsAccess(path)
  // No user ID to compare with (a POSIX Node always has getuid): another user's, as far as can be told.
  if (uid === undefined || stats.uid !== uid) return { kind: 'refused', what: 'belongs to another user' }
  const mode = stats.mode & 0o777
  const want = stats.isDirectory() ? 0o700 : 0o600
  if (rule === 'exact' ? mode !== want : (mode & 0o077) !== 0) return { kind: 'refused', what: `has mode ${mode.toString(8).padStart(4, '0')}, not ${want.toString(8).padStart(4, '0')}` }
  return { kind: 'ok' }
}

/**
 * The seam for Windows: whether only the person (and the system's own accounts) may reach `path`, from its access
 * control list. TO DO in the Windows phase (DESIGN-platforms §6.2, §9 chunks 6.5 and 6.6): read the list (and the
 * integrity label of §4.3) and refuse a file another account may read or change. Until then it refuses nothing and
 * says the check was not made, which callers show as a warning.
 */
export function checkWindowsAccess(path: string): AccessCheck {
  void path
  return { kind: 'not-checked', what: NOT_CHECKED_ON_WINDOWS }
}
