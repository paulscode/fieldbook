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
// with it): no deny entry where it lands under a protected path (a `.git`, `.husky`), and its own entries if they let
// others write (an archive unpacked elsewhere); and so does one moved inside the folder into a protected path (a file
// of the project moved into `.git\hooks`: the project's write, and no deny). So an object that comes in with a
// creation time older than ARRIVAL_AGE_MS (made elsewhere, not just now: a file just made inherits as it should), and
// every object that comes to a name under a protected path however new and wherever from, is looked at too: one whose
// permissions are not what the folder gives (the project's SID inherited, and under a protected path the deny
// inherited) makes the folder due as well.
//
// Kept apart from Windows' calls so that it can be tested anywhere.
import { normalSid, parseSddl } from './acl.ts'

/** FILE_ACTION_*, as Windows' notes say them. */
export const FILE_ACTION = { added: 1, removed: 2, modified: 3, renamedOld: 4, renamedNew: 5 } as const

/** One of Windows' notes: what happened to which name (relative to the folder), the object's 64-bit file ID and its creation time (a FILETIME). */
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

/** How old (by its creation time) an object coming into the folder must be to be looked at: made elsewhere, moved in. */
export const ARRIVAL_AGE_MS = 60_000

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
 * The objects a batch of notes says left a name, looked for by ID: those moved out; and those that came in, made
 * before ARRIVAL_AGE_MS ago, looked at: those with permissions of their own. One that came in and also left a name in
 * the same batch was already in the folder (its permissions inherited here): not looked at as an arrival. `budget`
 * counts the lookups left this minute; more than that at once, and the batch is `unknown` (none looked at).
 */
export function classifyChanges(changes: readonly NameChange[], { exists, inside, budget, arrival, protectedName = () => false, nowMs = Date.now() }: { readonly exists: (fileId: bigint) => Existence; readonly inside: (path: string) => boolean; readonly budget: { left: number }; readonly arrival?: ((fileId: bigint, name: string) => Arrival) | undefined; readonly protectedName?: (path: string) => boolean; readonly nowMs?: number }): Classified {
  const left = new Map<bigint, string>()
  const came = new Map<bigint, string>()
  const guarded = new Set<bigint>()
  for (const change of changes) {
    if (change.action === FILE_ACTION.removed || change.action === FILE_ACTION.renamedOld) left.set(change.fileId, change.name)
    else if (change.action === FILE_ACTION.added || change.action === FILE_ACTION.renamedNew) {
      // Under a protected name by the note, or by a name that may be a short (8.3) one: what it is, the object's own
      // names say (the arrival's look).
      if (protectedName(change.name) || /~\d/.test(change.name)) {
        came.set(change.fileId, change.name)
        guarded.add(change.fileId)
      } else if (change.created !== undefined && nowMs - filetimeMs(change.created) > ARRIVAL_AGE_MS) came.set(change.fileId, change.name)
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
  budget.left -= count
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

/** FILE_WRITE_DATA and FILE_APPEND_DATA: what a protected path's deny refuses that the root's own deny (WRITE_DAC, WRITE_OWNER) does not. */
const WRITE_DATA = 0x2 | 0x4

/**
 * Whether a DACL (SDDL) is as the folder gives what is in it: one of the project's SIDs' entry inherited (its
 * generation's, the one being given while a renewal runs, or a held one), and, under a
 * protected path, the group's deny of writes inherited (not only the root's WRITE_DAC and WRITE_OWNER deny, which
 * everything in the project inherits). An object moved in keeps its old place's entries instead. Rights that cannot
 * be read count as not as the folder gives.
 */
export function inheritsHere(dacl: string, { projectSids, groupSid, protectedHere }: { readonly projectSids: readonly string[]; readonly groupSid: string; readonly protectedHere: boolean }): boolean {
  const aces = parseSddl(dacl).dacl?.aces ?? []
  const inherited = (type: 'A' | 'D', sids: readonly string[], mask: number): boolean => aces.some((entry) => entry.type === type && entry.flags.includes('ID') && sids.some((sid) => normalSid(entry.sid) === normalSid(sid)) && entry.mask !== undefined && (entry.mask & mask) === mask)
  return inherited('A', projectSids, WRITE_DATA) && (!protectedHere || inherited('D', [groupSid], WRITE_DATA))
}
