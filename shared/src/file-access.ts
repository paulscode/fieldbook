// Who may reach a file or folder of Fieldbook's: the checks that a file is the person's own and that nobody else may
// read or change it, before Fieldbook trusts what is in it (dsh's copy of the patch, the guard's copy, the server's
// certificate authority, the runtime folder).
//
// On Linux and macOS that is the owner (the user ID) and the mode bits. Windows has neither: process.getuid is not
// there, and the mode Node reports is made up from the read-only attribute (0666 or 0444, whoever may reach the
// file), so the same check there would refuse every file, every start. What says who may reach a file on Windows is
// its owner and access control list: checkWindowsAccess reads them (through koffi, from Fieldbook's copy of dsh, once a
// process has said where it is: useWindowsSecurity) and refuses a file that another account than the person, SYSTEM
// and the Administrators may read or change (judgeWindowsSecurity). Until a process has said where koffi is (before
// dsh is installed), it says "not checked" rather than "fine": callers pass that on as a warning the person sees,
// never as a pass.
import type { Stats } from 'node:fs'
import { normalSid, parseSddl } from './windows/acl.ts'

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
export const NOT_CHECKED_ON_WINDOWS = 'was not checked for who else may read or change it: Fieldbook checks that on Windows once DeepSeek Harness is installed'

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
 * Who, besides the person, may reach Fieldbook's files on Windows: SYSTEM and the Administrators (and the owner's own
 * rights), and this computer's built-in Administrator account (RID 500: GitHub's runners give it the profile's folders),
 * who is an administrator anyway. That one is known by this computer's own SID (the reader gives it), or by SDDL's
 * alias LA where the reader left that (which names this computer's, by definition); a -500 of another computer's or a
 * domain's SID is not trusted.
 */
const WINDOWS_TRUSTED = new Set(['S-1-5-18', 'S-1-5-32-544', 'S-1-3-4', 'LA'])

/** Whether a SID is one of WINDOWS_TRUSTED's, or this computer's built-in Administrator by its number. */
function trustedOnWindows(sid: string, machineSid: string | undefined): boolean {
  return WINDOWS_TRUSTED.has(sid) || (machineSid !== undefined && sid === `${machineSid.toUpperCase()}-500`)
}

/** The ACE types that deny (an allow of any other kind than `A`, an object or callback one, is not trusted). */
const DENY_TYPES = new Set(['D', 'OD', 'XD'])

/**
 * The rights that reach a file's content or its security: reading or listing it, any write, appending, its extended
 * attributes and attributes, deleting it or what is in it, changing its permissions or owner, and the generic rights.
 * FILE_READ_ATTRIBUTES, READ_CONTROL, SYNCHRONIZE and traversal alone are not (the sandbox's group has the first and
 * the third on the folders on the way to Fieldbook's Node: acl.ts RIGHTS.folderOnTheWay).
 */
const REACHING_RIGHTS = 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000 | 0x80000000

/**
 * Whether a file's security, as SDDL with its owner and DACL (`O:…D:…`), lets nobody but the person, SYSTEM and the
 * Administrators read or change it: its owner is one of them, its DACL is there (no DACL lets everyone in), and no entry
 * that applies to it allows another account a right that reaches it (REACHING_RIGHTS). Deny entries and entries for
 * what is in a folder alone (inherit-only) do not count; an allow entry of another kind than `A`, or no owner, fails.
 */
export function judgeWindowsSecurity(sddl: string, personSid: string, machineSid?: string): AccessCheck {
  let owner: string | undefined
  try {
    owner = /(?:^|\))O:(S-[0-9-]+|[A-Z]{2})/i.exec(sddl)?.[1]
    const security = parseSddl(sddl)
    if (security.dacl === null) return { kind: 'refused', what: 'has no access control list, so every account may read and change it' }
    const person = personSid.toUpperCase()
    const ownerSid = owner === undefined ? undefined : normalSid(owner)
    if (ownerSid === undefined) return { kind: 'refused', what: 'has no owner that can be told' }
    if (ownerSid !== person && !trustedOnWindows(ownerSid, machineSid)) return { kind: 'refused', what: `belongs to another account (${ownerSid})` }
    for (const ace of security.dacl.aces) {
      if (DENY_TYPES.has(ace.type) || ace.flags.includes('IO')) continue
      if (ace.type !== 'A') return { kind: 'refused', what: `has an entry of a kind Fieldbook does not judge (${ace.type}), so who may reach it cannot be told` }
      if (ace.sid === person || trustedOnWindows(ace.sid, machineSid)) continue
      if (ace.mask === undefined || (ace.mask & REACHING_RIGHTS) !== 0) return { kind: 'refused', what: `may be read or changed by another account (${ace.sid}), as its permissions say` }
    }
    return { kind: 'ok' }
  } catch (error) {
    return { kind: 'not-checked', what: `could not be checked for who else may read or change it (${error instanceof Error ? error.message : String(error)})` }
  }
}

/** How a process reads a path's owner and DACL as SDDL on Windows, and the person's SID: set by useWindowsSecurity. */
let windowsSecurity: WindowsSecurity | undefined

/** How a process reads a path's owner and DACL, the person's SID, and this computer's own SID where known. */
export interface WindowsSecurity {
  readonly read: (path: string) => string
  readonly personSid: string
  readonly machineSid?: string | undefined
}

/**
 * Say how this process reads a file's security on Windows (acl-native.ts's readOwnerAndDacl, with koffi from
 * Fieldbook's copy of dsh) and who the person is: checkWindowsAccess checks from then on. `undefined` stops it.
 */
export function useWindowsSecurity(security: WindowsSecurity | undefined): void {
  windowsSecurity = security
}

/** How this process reads security on Windows, where it has said (useWindowsSecurity); undefined otherwise. */
export function windowsSecurityReader(): WindowsSecurity | undefined {
  return windowsSecurity
}

/**
 * Windows: whether only the person (and SYSTEM and the Administrators) may reach `path`, from its owner and access
 * control list (judgeWindowsSecurity). Not checked (a warning, never a pass) until the process has said how to read
 * them (useWindowsSecurity), or when they cannot be read.
 */
export function checkWindowsAccess(path: string): AccessCheck {
  if (windowsSecurity === undefined) return { kind: 'not-checked', what: NOT_CHECKED_ON_WINDOWS }
  let sddl: string
  try {
    sddl = windowsSecurity.read(path)
  } catch (error) {
    return { kind: 'not-checked', what: `could not be checked for who else may read or change it (${error instanceof Error ? error.message : String(error)})` }
  }
  return judgeWindowsSecurity(sddl, windowsSecurity.personSid, windowsSecurity.machineSid)
}
