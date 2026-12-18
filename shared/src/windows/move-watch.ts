// What a folder's watch makes of the names that leave it and come into it (acl-native.ts watchMoves; project-access.ts
// acts on it). A file or folder moved out of a project keeps the project's permissions (Windows moves them with it), so
// a move out makes the folder due for a renewal (F-R5-ROTATE-1); a delete does not (nothing is left to write), nor does
// a rename inside the folder. Windows' notes (ReadDirectoryChangesExW, extended: each with the object's file ID and
// creation time) say a name left, not where the object went: so every object whose name left is looked for by its ID
// (OpenFileById on the same volume). Not found: deleted. Found: every name it has now is read from the object itself
// (a file can have several, hard links), and only where all of them are in the folder is it still the folder's alone.
// Every object that left is looked for, whatever else the batch says of it: a name coming back for the same object (a
// rename's new name, a hard link added) never cancels one leaving, since a command could add one as the person moves
// the object out. Anything that cannot be told (refused, an error, a list of names not read whole, too many to look
// at) counts as moved out: the safe side, a renewal.
//
// The other way: a file or folder moved into the project keeps the permissions it had where it was (Windows moves them
// with it): another project's SID (its commands could still write it here), its own entries if they let others write
// (an archive unpacked elsewhere), and no deny entry where it lands under a protected path (a `.git`, `.husky`); and so
// does one moved inside the folder into a protected path (a file of the project moved into `.git\hooks`: the project's
// write, and no deny). So every object that comes to a name in the folder is looked at, however new it says it is (its
// creation time is no guide: a command can set it, F-R6-ARRIVAL-1), unless the same batch says it also left a name in
// the folder (moved inside it) and it does not come under a protected path: one whose permissions are not what the
// folder gives (inheritsHere) makes the folder due as well. A file just made in the folder inherits what the folder
// gives, so it costs a look (an open by ID and one read of its permissions) and nothing more.
//
// Kept apart from Windows' calls so that it can be tested anywhere.
import { allowsWrite, CREATOR_OWNER_SID, EVERYONE_SID, normalSid, OWNER_RIGHTS_SID, parseSddl, RIGHTS } from './acl.ts'
import type { Ace } from './acl.ts'
import { isProjectSid } from './runner.ts'

/** FILE_ACTION_*, as Windows' notes say them. */
export const FILE_ACTION = { added: 1, removed: 2, modified: 3, renamedOld: 4, renamedNew: 5 } as const

/** One of Windows' notes: what happened to which name (relative to the folder), the object's 64-bit file ID and its creation time (a FILETIME: a command can set it, so nothing is decided by it). */
export interface NameChange {
  readonly action: number
  readonly fileId: bigint
  readonly name: string
  readonly created?: bigint | undefined
}

/** What looking for an object by its ID found. */
export type Existence =
  /** No object of that ID on the volume: it was deleted. */
  | { readonly state: 'gone' }
  /** It is there, with these names (absolute paths), all of them. */
  | { readonly state: 'names'; readonly names: readonly string[] }
  /** It could not be told (refused, deleted but still held open, its names not read whole, an error): taken as moved out. */
  | { readonly state: 'unknown'; readonly why: string }

/**
 * What looking at an object that came in found: its permissions as the folder gives them, or not (`ownProtected`: not,
 * and one of its names, read from the object, is under a protected path).
 */
export type Arrival = 'inherits' | 'own' | 'ownProtected' | 'gone' | 'unknown'

/**
 * The most objects looked at by their IDs in one minute: past it, the rest count as moved out (a renewal). Each costs
 * about 5 to 10 microseconds on GitHub's Windows runners (a delete's lookup), so this is half a second to a second of
 * the supervisor's time in a minute at most.
 */
export const LOOKUPS_PER_MINUTE = 100_000

/**
 * The most objects that came into the folder looked at in one minute (each also counts against LOOKUPS_PER_MINUTE).
 * Looking at one that was just made costs about half a millisecond (measured on GitHub's Windows runners: 0.50 ms each
 * for 18,931 files, 0.62 ms for 50,249, made by another process as an install makes them; an antivirus looks at each
 * new file too), against 5 to 10 microseconds for a delete's lookup. So past this (about a second of the supervisor's
 * time in a minute), the rest count as "cannot tell" and the folder is due for a renewal, as an install of many
 * thousands of files makes it anyway (Windows' notes overflow: 20,000 files made in 11 s overflowed them).
 */
export const ARRIVALS_PER_MINUTE = 2_000

/** What a batch of Windows' notes comes to: the names of objects moved out, of those moved in with permissions of their own, or why it cannot be told. */
export interface Classified {
  readonly moved: readonly string[]
  readonly arrived: readonly string[]
  /** Of those, the ones that came under a protected path (their deny to be given at once). */
  readonly protectedArrivals?: readonly string[]
  readonly unknown?: string | undefined
  /** How many objects were looked at by ID (OpenFileById). */
  readonly lookups: number
}

/** A FILETIME (100 ns since 1601) as ms since 1970. */
export function filetimeMs(filetime: bigint): number {
  return Number(filetime / 10_000n) - 11_644_473_600_000
}

/**
 * The objects a batch of notes says left a name, looked for by ID: those moved out; and every one that came in,
 * looked at: those with permissions of their own. One that came in and also left a name in the same batch was already
 * in the folder (its permissions inherited here): not looked at as an arrival, unless it came under a protected path.
 * `arrivalBudget` counts the arrivals left to look at this minute; more at once, and the batch is `unknown` too. `budget`
 * counts the lookups left this minute; more than that at once, and the batch is `unknown` (none looked at).
 */
export function classifyChanges(changes: readonly NameChange[], { exists, inside, budget, arrivalBudget, arrival, protectedName = () => false }: { readonly exists: (fileId: bigint) => Existence; readonly inside: (path: string) => boolean; readonly budget: { left: number }; readonly arrivalBudget?: { left: number } | undefined; readonly arrival?: ((fileId: bigint, name: string) => Arrival) | undefined; readonly protectedName?: (path: string) => boolean }): Classified {
  const left = new Map<bigint, string>()
  const came = new Map<bigint, string>()
  const guarded = new Set<bigint>()
  for (const change of changes) {
    if (change.action === FILE_ACTION.removed || change.action === FILE_ACTION.renamedOld) left.set(change.fileId, change.name)
    else if (change.action === FILE_ACTION.added || change.action === FILE_ACTION.renamedNew) {
      // Under a protected name by the note, or by a name that may be a short (8.3) one: what it is, the object's own
      // names say (the arrival's look).
      if (guardedName(change.name, protectedName)) guarded.add(change.fileId)
      // Every one, whatever its creation time says (F-R6-ARRIVAL-1).
      came.set(change.fileId, change.name)
    }
  }
  // One that also left a name in the batch was in the folder already: as it should be, unless it came under a
  // protected path (whose deny it does not have yet).
  for (const fileId of left.keys()) if (!guarded.has(fileId)) came.delete(fileId)
  if (arrival === undefined) came.clear()
  const count = left.size + came.size
  if (count === 0) return { moved: [], arrived: [], lookups: 0 }
  if (count > budget.left) {
    budget.left = 0
    return { moved: [], arrived: [], unknown: `${String(count)} names left or came into the folder at once, more than Fieldbook looks at one by one`, lookups: 0 }
  }
  // Those under a protected name are looked at whatever is left (their deny is given at once).
  const ordinary = [...came.keys()].filter((fileId) => !guarded.has(fileId)).length
  if (arrivalBudget !== undefined && ordinary > arrivalBudget.left) {
    arrivalBudget.left = 0
    return { moved: [], arrived: [], unknown: `${String(ordinary)} files or folders came into the folder at once, more than Fieldbook looks at one by one in a minute`, lookups: 0 }
  }
  budget.left -= count
  if (arrivalBudget !== undefined) arrivalBudget.left -= ordinary
  const moved: string[] = []
  for (const [fileId, name] of left) {
    // One that cannot be looked at (an error thrown) cannot be told: moved out.
    const found = safely<Existence>(() => exists(fileId), (why) => ({ state: 'unknown', why }))
    if (found.state === 'gone') continue
    // Every name of it in the folder: a rename there, or one of its hard links' names removed.
    if (found.state === 'names' && found.names.length > 0 && found.names.every(inside)) continue
    moved.push(name)
  }
  const arrived: string[] = []
  const protectedArrivals: string[] = []
  for (const [fileId, name] of came) {
    const found = safely<Arrival>(() => (arrival as (fileId: bigint, name: string) => Arrival)(fileId, name), () => 'unknown')
    if (found === 'own' || found === 'unknown' || found === 'ownProtected') arrived.push(name)
    if (found === 'ownProtected') protectedArrivals.push(name)
  }
  return protectedArrivals.length === 0 ? { moved, arrived, lookups: count } : { moved, arrived, protectedArrivals, lookups: count }
}

/**
 * Whether a name that came is looked at as under a protected path: by the note's name, or one that may be a short
 * (8.3) name (what it is, the object's own names say).
 */
export function guardedName(name: string, protectedName: (path: string) => boolean): boolean {
  return protectedName(name) || /~\d/.test(name)
}

/**
 * Of a batch, what is looked at while the folder is due for a renewal anyway (MoveEvents.wanted false): only the
 * names that came under a protected path, whose deny is given at once (a renewal is no help there until it is done).
 */
export function wantedWhileDue(changes: readonly NameChange[], protectedName: (path: string) => boolean): NameChange[] {
  return changes.filter((change) => (change.action === FILE_ACTION.added || change.action === FILE_ACTION.renamedNew) && guardedName(change.name, protectedName))
}

/** What `look` gives, or what `failed` makes of its error. */
function safely<T>(look: () => T, failed: (why: string) => T): T {
  try {
    return look()
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error))
  }
}

/** Whether a path is a folder's or in it (Windows' terms: no case, either slash, `\\?\` or not). */
export function insideFolder(folder: string, path: string): boolean {
  const normal = (each: string): string => each.replace(/\//g, '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '').toLowerCase()
  const [root, it] = [normal(folder), normal(path)]
  return it === root || it.startsWith(`${root}\\`)
}

/** FILE_WRITE_DATA and FILE_APPEND_DATA: what the project's SID is given here, which an object inheriting from the folder has. */
const WRITE_DATA = 0x2 | 0x4

/** What the folder's own entries and the folders above it give and deny, as `inheritsHere` is told them. */
export interface Expected {
  /** The folder's SIDs a thing in it may inherit now: its generation's, the one being given, those held. */
  readonly projectSids: readonly string[]
  /** The sandbox accounts' group. */
  readonly groupSid: string
  /** The sandbox accounts themselves (fieldbook-sandbox, fieldbook-sandboxnet): an entry for one passes its commands' second check. */
  readonly accountSids?: readonly string[]
}

/**
 * Whether a DACL (SDDL) is as the folder gives what is in it, so that no command but this folder's can write the
 * object (F-R6-ARRIVAL-2). A command's token is write-restricted: a write needs an entry for one of its restricting
 * SIDs (its account, its logon session, Everyone, and the SIDs of the folders it may write in, fieldbook-sandbox.mjs)
 * as well. So the object is as the folder gives only where:
 * - one of the folder's SIDs (`projectSids`) is given the write of data, inherited;
 * - no entry, of whatever kind or flag (an entry's "inherited" flag can be written as it is, through the older calls),
 *   lets a write of any kind (rightsWrite) to a SID any command's token holds: Everyone, a logon session's, a sandbox
 *   account's, another project's (or one of this folder's, but not inherited), OWNER RIGHTS where the object's owner
 *   is a sandbox account (or one carried down), CREATOR OWNER's carried down (what a command makes there would be its
 *   account's);
 * - where its owner is a sandbox account (or cannot be read), an OWNER RIGHTS entry takes from it what an owner may
 *   always do (change the permissions): the folder gives READ_CONTROL alone;
 * - under a protected path, the group's denies before any entry that lets a command write cover the whole of
 *   RIGHTS.protectedPath (a deny after an allow takes nothing away).
 * Rights that cannot be read count as a write; a DACL that cannot be read, or none (all allowed), is not as the folder
 * gives.
 */
export function inheritsHere(dacl: string, { projectSids, groupSid, accountSids = [], protectedHere, owner }: Expected & { readonly protectedHere: boolean; readonly owner?: string | undefined }): boolean {
  let aces: readonly Ace[]
  try {
    const parsed = parseSddl(dacl).dacl
    if (parsed === null || parsed === undefined) return false
    aces = parsed.aces
  } catch {
    return false
  }
  const ours = new Set(projectSids.map(normalSid))
  const accounts = new Set(accountSids.map(normalSid))
  const group = normalSid(groupSid)
  const ownerSid = owner === undefined ? undefined : normalSid(owner)
  const ownedByCommand = ownerSid === undefined || accounts.has(ownerSid) || ownerSid === EVERYONE_SID || /^S-1-5-5-/i.test(ownerSid) || isProjectSid(ownerSid)
  const carried = (entry: Ace): boolean => entry.flags.includes('OI') || entry.flags.includes('CI')
  /** Whether an entry lets the commands of some project (another's, or this one's past its own inherited grant) write. */
  const letsCommandsWrite = (entry: Ace): boolean => {
    if (!allowsWrite(entry)) return false
    const sid = normalSid(entry.sid)
    if (ours.has(sid)) return !entry.flags.includes('ID')
    if (sid === EVERYONE_SID || accounts.has(sid) || /^S-1-5-5-/i.test(sid) || isProjectSid(sid)) return true
    if (sid === OWNER_RIGHTS_SID) return ownedByCommand || carried(entry)
    if (sid === CREATOR_OWNER_SID) return carried(entry)
    return false
  }
  if (aces.some(letsCommandsWrite)) return false
  if (!aces.some((entry) => entry.type === 'A' && entry.flags.includes('ID') && ours.has(normalSid(entry.sid)) && entry.mask !== undefined && (entry.mask & WRITE_DATA) === WRITE_DATA)) return false
  if (ownedByCommand && !aces.some((entry) => normalSid(entry.sid) === OWNER_RIGHTS_SID)) return false
  if (!protectedHere) return true
  // The group's denies before the first entry that lets this folder's commands (or any) write.
  let denied = 0
  for (const entry of aces) {
    if (entry.type === 'D' && normalSid(entry.sid) === group && entry.mask !== undefined) denied |= entry.mask
    else if (allowsWrite(entry) && (ours.has(normalSid(entry.sid)) || normalSid(entry.sid) === group)) break
  }
  return (denied & RIGHTS.protectedPath) === RIGHTS.protectedPath
}
