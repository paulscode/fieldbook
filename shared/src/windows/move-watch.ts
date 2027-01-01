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
// Looked for again (Relooks, RelookWatch): an object that could not be told for a reason that passes is looked for
// once more RELOOK_MS later, and only then decided. Those reasons: refused (a delete pending: deleted, or replaced by a
// rename over it, while another program, an antivirus or an indexer, still holds it open), found with its delete
// pending, with no name left, with its name in its volume's $Extend\$Deleted (deleted with POSIX semantics, still held
// open: measured on GitHub's Server 2022 runners, for DeleteFileW and for a rename over a file), or with a folder of
// one of its names refused (an unelevated supervisor may be refused $Extend\$Deleted: not seen on CI, where the
// delete-pending check came first under a filtered token too). Gone by then, it was deleted;
// every name of it in the folder, nothing; still deleted and held (any of those reasons again), it waits again (as
// long as it has waited so far, RELOOK_MS to four times it), until RELOOK_PATIENCE_MS after its first look (another program can hold a
// file just saved over for longer than RELOOK_MS: on Windows 11, an editor's save while idle was taken for a move out,
// security review 8, F-R8-ROTATE-1); anything else (still there under a name outside the folder, an error that does
// not pass, the budget spent, still held past the patience), moved out. Never taken as deleted while it is still held,
// but for one case: a command could set a classic delete pending on a file it moved out just as it is looked for, and
// clear it after, and the file would stay outside, still writable by its project's SID; so the patience ends in a move
// out, never in a delete. The one case (acl-native.ts exists()): a file deleted with POSIX semantics, no name left but
// its one in $Extend\$Deleted, which no handle, held or opened anew, can rename or link out or undelete (measured,
// F-R8-ROTATE-1): gone at once. A classic delete pending cleared meanwhile shows the file's name outside (moved,
// at once). The patience adds no exposure: while no session runs there, no command runs that could write what
// left, and the next session's start decides every one still waiting before its commands start (MoveWatch.drain
// 'wait': at its deadline, RELOOK_MS at most, each one waiting is decided at once, still held counting as moved);
// while a session runs, a move out's renewal waits for the session's end anyway, and its end's drain decides them the
// same way. What counts as gone is what OpenFileById says of an ID no object has: file or
// path not found, or invalid parameter (NTFS's answer for a record not in use or one whose sequence number is not the
// ID's). An NTFS file ID is its record's number and the record's sequence number, which NTFS changes each time the
// record is used again, so an object that still exists is never taken for gone; and an ID a new object came to have
// (65,536 reuses of one record) names that new object, which is found and judged by its own names (outside: moved;
// inside: nothing, and the object that left is gone either way). Everything that left before a session's start was
// drained is decided before that session's commands start (MoveWatch.drain); at most RELOOKS_MOST wait in a watch
// (past it, the rest count as moved at once), each look again out of the same budget. What a move out is told with
// says what the look (or looks) found (`why`: a name outside it, a delete pending, no name left, a Windows error, the
// budget spent), for the supervisor's log: never a name outside the folder, nor anything of a file's contents.
//
// An arrival whose open is refused (ERROR_ACCESS_DENIED, `refused`) is looked at again the same way (once only: no
// patience), unless it came under a protected name. On Windows without POSIX deletes (Server 2019, measured on the owner's run), a file whose
// delete is pending cannot be opened at all: a program that deletes a file another one holds open and then names a
// new one in its place (PowerShell's Move-Item -Force over a file an editor holds) leaves a note of the held file
// coming in that cannot be looked at, and the file is gone a moment later. Looked at again RELOOK_MS later: gone,
// nothing; opened, judged as any other (inherits: nothing; its own: arrived); still refused, or anything not decided
// (the budget spent, a round that cannot be made, more waiting than RELOOKS_MOST), arrived, as before. Security: one
// moved in by someone else whose permissions refuse the supervisor still ends as arrived (a renewal), up to RELOOK_MS
// later, and never after the commands of a session that started meanwhile: a session's start (and its end) waits for
// it or decides it (MoveWatch.drain 'wait'); a renewal does not run while a session does, so those RELOOK_MS change
// nothing for the session running. Not so under a protected name (by the note's name, or a name that may be a short
// one): there its deny is given at once (F-R7-ARRIVAL-1: a `.git\hooks` file or a link a command made is written or
// followed by the person's git as soon as it is there, while the session's commands run), so a refused one is still
// arrived and protected at once (a deny does no harm). An ordinary name's arrival only makes the folder due, which
// waits for the session's end anyway; the object's other names under a protected path, if any, came with notes of
// their own, which are guarded.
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
  /**
   * No object of that ID on the volume: it was deleted. Or (acl-native.ts exists()) a file deleted with POSIX semantics
   * and still held open, its one name in $Extend\$Deleted, which cannot come back out.
   */
  | { readonly state: 'gone' }
  /**
   * It is there, with these names (absolute paths), all of them but `refused` (where any: names whose folder refused
   * the supervisor, as $Extend\$Deleted may an unelevated one; not told apart, so it waits unless a name is outside).
   */
  | { readonly state: 'names'; readonly names: readonly string[]; readonly refused?: number }
  /**
   * It could not be told (refused, deleted but still held open in any other way, its names not read whole, an error): taken as moved
   * out. `again`: for a reason that may pass (refused: a delete pending while another program holds it), looked for
   * again later (Relooks) where the watch does that.
   */
  | { readonly state: 'unknown'; readonly why: string; readonly again?: boolean }

/**
 * What looking at an object that came in found: its permissions as the folder gives them, or not (`ownProtected`: not,
 * and one of its names, read from the object, is under a protected path). `refused`: it could not be opened
 * (ERROR_ACCESS_DENIED: a delete pending on Windows without POSIX deletes, or permissions that refuse the supervisor):
 * as `unknown`, except that with `relook` one not under a protected name is looked at again (Relooks).
 */
export type Arrival = 'inherits' | 'own' | 'ownProtected' | 'gone' | 'unknown' | 'refused'

/**
 * The most objects looked at by their IDs in one minute: past it, the rest count as moved out (a renewal). Each costs
 * about 5 to 10 microseconds on GitHub's Windows runners (a delete's lookup), so this is half a second to a second of
 * the supervisor's time in a minute at most.
 */
export const LOOKUPS_PER_MINUTE = 100_000

/**
 * The most objects that came into a watched folder (one watch: each folder has its own) looked at in one minute, not
 * counting those under a protected name (GUARDED_ARRIVALS_PER_MINUTE); each also counts against LOOKUPS_PER_MINUTE.
 * Looking at one that was just made costs about half a millisecond (measured on GitHub's Windows runners: 0.50 ms each
 * for 18,931 files, 0.62 ms for 50,249, made by another process as an install makes them; an antivirus looks at each
 * new file too), against 5 to 10 microseconds for a delete's lookup: so this is about a second of the supervisor's time
 * a minute for each folder watched. Past it, the rest count as "cannot tell" and the folder is due for a renewal, as an
 * install of many thousands of files makes it anyway (Windows' notes overflow: 20,000 files made in 11 s overflowed
 * them).
 */
export const ARRIVALS_PER_MINUTE = 2_000

/**
 * The most objects that came under a protected name (a `.git`: the person's own git writes objects and renames files
 * there) looked at in one minute, for each watched folder: about five seconds of the supervisor's time at most. Past
 * it they count as "cannot tell": the folder is due for a renewal and its protected paths are looked through again at
 * once (project-access.ts), so that none goes without its deny.
 */
export const GUARDED_ARRIVALS_PER_MINUTE = 10_000

/**
 * How long after its first look an object that could not be told for a reason that may pass (a delete pending, no
 * name left: deleted while another program holds it open) is looked for again (ms): an antivirus's or an indexer's
 * look at a file just written takes milliseconds to a few hundred; the watch reads every 500 ms, so it is decided
 * 1.5 to 2 s after it left (well within MOVE_SETTLE_MS, so an idle renewal is not put off by it), or, still held,
 * looked for again (RELOOK_MS to four times it apart) until RELOOK_PATIENCE_MS. A session that
 * starts meanwhile waits that long at most for it (one drain that waits at a session's start: the later ones there,
 * around a renewal, do not wait again).
 */
export const RELOOK_MS = 1_500

/**
 * How long after its first look an object that left and is still deleted but held open (a delete pending, refused, no
 * name left, its name in $Extend\$Deleted) at each look again goes on being looked for again, RELOOK_MS at a time,
 * before it counts as moved out (ms). Only those: one found under a name outside the folder, or that cannot be told for
 * a reason that does not pass, is moved out at once; an arrival is looked at again once. A drain's deadline (a
 * session's start or end) decides every one waiting at once, so a session never waits for it and no session's commands
 * run with one undecided (the top of this file says why it adds no exposure).
 */
export const RELOOK_PATIENCE_MS = 30_000

/**
 * The most objects waiting to be looked for again in one watch: past it, the rest count as moved out at once (a
 * renewal). A few hundred bytes each: a flood of files deleted while held open cannot grow the supervisor's memory.
 */
export const RELOOKS_MOST = 4_096

/** What a batch of Windows' notes comes to: the names of objects moved out, of those moved in with permissions of their own, or why it cannot be told. */
export interface Classified {
  readonly moved: readonly string[]
  /** With `moved` (where any), what the look found of each, in the same order (for the log: `why` of MoveEvents.moved). */
  readonly movedWhy?: readonly string[]
  readonly arrived: readonly string[]
  /** Of those, the ones that came under a protected path (their deny to be given at once). */
  readonly protectedArrivals?: readonly string[]
  readonly unknown?: string | undefined
  /** How many objects were looked at by ID (OpenFileById). */
  readonly lookups: number
  /** With `relook`: those that left and could not be told for a reason that may pass, to be looked for again (Relooks). */
  readonly deferred?: readonly { readonly fileId: bigint; readonly name: string }[]
  /** With `relook`: those that came in, not under a protected name, whose open was refused, to be looked at again (Relooks, `arrival`). */
  readonly deferredArrivals?: readonly { readonly fileId: bigint; readonly name: string }[]
}

/** A FILETIME (100 ns since 1601) as ms since 1970. */
export function filetimeMs(filetime: bigint): number {
  return Number(filetime / 10_000n) - 11_644_473_600_000
}

/**
 * The objects a batch of notes says left a name, looked for by ID: those moved out; and every one that came in,
 * looked at: those with permissions of their own. One whose first note in the batch is a name leaving, and that came
 * back to a name in the same part of the folder (`region`: the folder itself, or one recorded project inside it), was
 * already there (a rename or a move inside it): not looked at as an arrival, unless it came under a protected path.
 * One that came in first and was renamed after is looked at. Budgets (each per watched folder, for a minute): `budget`
 * counts the lookups left for what left and for ordinary arrivals, `arrivalBudget` the ordinary arrivals left, and
 * `guardedBudget` the arrivals under a protected name left. Past `budget` or `arrivalBudget`, what left and the ordinary
 * arrivals are not looked at and the batch is `unknown` (a renewal); those under a protected name are still looked at,
 * up to `guardedBudget`: past it they are not, and the batch is `unknown` too (the folder's protected paths are then
 * looked through again: project-access.ts). With `relook`, one that left and could not be told for a reason that may
 * pass (again, or no name left) is not decided here but `deferred`, to be looked for again (Relooks); and one that
 * came in, not under a protected name, whose open was refused (`refused`), is `deferredArrivals`, to be looked at again.
 */
export function classifyChanges(changes: readonly NameChange[], { exists, inside, budget, arrivalBudget, guardedBudget, arrival, protectedName = () => false, region, relook = false, deletedArea = inDeletedArea }: { readonly exists: (fileId: bigint) => Existence; readonly inside: (path: string) => boolean; readonly budget: { left: number }; readonly arrivalBudget?: { left: number } | undefined; readonly guardedBudget?: { left: number } | undefined; readonly arrival?: ((fileId: bigint, name: string) => Arrival) | undefined; readonly protectedName?: (path: string) => boolean; readonly region?: ((name: string) => string) | undefined; readonly relook?: boolean; readonly deletedArea?: (path: string) => boolean }): Classified {
  const left = new Map<bigint, string>()
  const came = new Map<bigint, string>()
  const guarded = new Set<bigint>()
  const seen = new Set<bigint>()
  // The IDs whose first note in the batch is a name leaving, and the part of the folder that name was in.
  const leftFirst = new Map<bigint, string>()
  const regionOf = (name: string): string => region?.(name) ?? ''
  for (const change of changes) {
    const first = !seen.has(change.fileId)
    seen.add(change.fileId)
    if (change.action === FILE_ACTION.removed || change.action === FILE_ACTION.renamedOld) {
      left.set(change.fileId, change.name)
      if (first) leftFirst.set(change.fileId, regionOf(change.name))
    } else if (change.action === FILE_ACTION.added || change.action === FILE_ACTION.renamedNew) {
      // Under a protected name by the note, or by a name that may be a short (8.3) one: what it is, the object's own
      // names say (the arrival's look).
      if (guardedName(change.name, protectedName)) guarded.add(change.fileId)
      // Every one, whatever its creation time says (F-R6-ARRIVAL-1).
      came.set(change.fileId, change.name)
    }
  }
  // One that left a name first in the batch and came back to the same part of the folder was there already: as it
  // should be, unless it came under a protected path (whose deny it does not have yet).
  for (const [fileId, from] of leftFirst) {
    const name = came.get(fileId)
    if (name !== undefined && !guarded.has(fileId) && regionOf(name) === from) came.delete(fileId)
  }
  if (arrival === undefined) came.clear()
  if (left.size + came.size === 0) return { moved: [], arrived: [], lookups: 0 }
  const ordinary = [...came.keys()].filter((fileId) => !guarded.has(fileId))
  const underProtected = [...came.keys()].filter((fileId) => guarded.has(fileId))
  const plain = left.size + ordinary.length
  let unknown: string | undefined
  let lookPlain = true
  if (plain > budget.left) {
    budget.left = 0
    unknown = `${String(plain)} names left or came into the folder at once, more than Fieldbook looks at one by one`
    lookPlain = false
  } else if (arrivalBudget !== undefined && ordinary.length > arrivalBudget.left) {
    arrivalBudget.left = 0
    unknown = `${String(ordinary.length)} files or folders came into the folder at once, more than Fieldbook looks at one by one in a minute`
    lookPlain = false
  } else {
    budget.left -= plain
    if (arrivalBudget !== undefined) arrivalBudget.left -= ordinary.length
  }
  let lookGuarded = true
  if (guardedBudget !== undefined && underProtected.length > guardedBudget.left) {
    guardedBudget.left = 0
    unknown ??= `${String(underProtected.length)} names came under a protected path at once, more than Fieldbook looks at one by one in a minute`
    lookGuarded = false
  } else if (guardedBudget !== undefined) guardedBudget.left -= underProtected.length
  const moved: string[] = []
  const movedWhy: string[] = []
  const deferred: { fileId: bigint; name: string }[] = []
  if (lookPlain) {
    for (const [fileId, name] of left) {
      // One that cannot be looked at (an error thrown) cannot be told: moved out.
      const found = safely<Existence>(() => exists(fileId), (why) => ({ state: 'unknown', why }))
      const verdict = leftVerdict(found, inside, deletedArea)
      if (verdict === 'stays') continue
      if (verdict === 'again' && relook) deferred.push({ fileId, name })
      else {
        moved.push(name)
        movedWhy.push(foundWhy(found, inside, deletedArea))
      }
    }
  }
  const arrived: string[] = []
  const protectedArrivals: string[] = []
  const deferredArrivals: { fileId: bigint; name: string }[] = []
  const looked = [...(lookPlain ? ordinary : []), ...(lookGuarded ? underProtected : [])]
  for (const fileId of looked) {
    const name = came.get(fileId) as string
    let found = safely<Arrival>(() => (arrival as (fileId: bigint, name: string) => Arrival)(fileId, name), () => 'unknown')
    // Refused: looked at again, unless under a protected name (its deny at once: see the top of this file).
    if (found === 'refused' && relook && !guarded.has(fileId)) {
      deferredArrivals.push({ fileId, name })
      continue
    }
    if (found === 'refused') found = 'unknown'
    if (found === 'own' || found === 'unknown' || found === 'ownProtected') arrived.push(name)
    // Under a protected name by its note, a look that cannot tell gives the deny too (a deny does no harm).
    if (found === 'ownProtected' || (found === 'unknown' && guarded.has(fileId))) protectedArrivals.push(name)
  }
  const lookups = (lookPlain ? plain : 0) + (lookGuarded ? underProtected.length : 0)
  return { moved, ...(moved.length === 0 ? {} : { movedWhy }), arrived, ...(protectedArrivals.length === 0 ? {} : { protectedArrivals }), ...(unknown === undefined ? {} : { unknown }), lookups, ...(deferred.length === 0 ? {} : { deferred }), ...(deferredArrivals.length === 0 ? {} : { deferredArrivals }) }
}

/**
 * What an object that left a name comes to by what looking for it found: `stays` (gone: deleted, or deleted with POSIX
 * semantics and unable to come back (Existence); or every name of it
 * in the folder: a rename there, one of its hard links' names removed), `again` (not to be told now, for a reason that
 * may pass: refused, a delete pending; or no name left, deleted while held open), or `moved`.
 */
function leftVerdict(found: Existence, inside: (path: string) => boolean, deletedArea: (path: string) => boolean): 'stays' | 'again' | 'moved' {
  if (found.state === 'gone') return 'stays'
  // No name, or one in its volume's $Extend\$Deleted (where NTFS keeps a file deleted with POSIX semantics while it is
  // held open): deleted, still held.
  if (found.state === 'names') {
    // A name outside (neither in the folder nor in $Deleted) is a move out at once, whatever its other names are: one
    // of them deleted while held (in $Deleted, or a name whose folder refused the supervisor) does not make it wait.
    if (found.names.some((name) => !inside(name) && !deletedArea(name))) return 'moved'
    if (found.names.length === 0 || (found.refused ?? 0) > 0) return 'again'
    return found.names.some((name) => deletedArea(name)) ? 'again' : 'stays'
  }
  return found.again === true ? 'again' : 'moved'
}

/**
 * What a look that did not find an object gone or inside found, in a few words for the supervisor's log: never a name
 * it found (one outside the folder is the person's own business), only what kind of answer it was.
 */
function foundWhy(found: Existence, inside: (path: string) => boolean, deletedArea: (path: string) => boolean): string {
  if (found.state === 'gone') return 'gone'
  if (found.state === 'names') {
    const all = found.names.length + (found.refused ?? 0)
    const outside = found.names.filter((name) => !inside(name) && !deletedArea(name)).length
    if (outside > 0) return all === 1 ? 'a name outside it' : `${String(outside)} of its ${String(all)} names outside it`
    if ((found.refused ?? 0) > 0) return all === 1 ? 'the folder of its one name refused (Windows error 5)' : `the folders of ${String(found.refused)} of its ${String(all)} names refused (Windows error 5)`
    if (found.names.length === 0) return 'no name left: deleted, still held open'
    if (found.names.some((name) => deletedArea(name))) return found.names.length === 1 ? 'its one name in $Extend\\$Deleted: deleted, still held open' : 'a name of it in $Extend\\$Deleted: deleted, still held open'
    return 'every name of it inside'
  }
  const why = found.why.length > 200 ? `${found.why.slice(0, 200)}...` : found.why
  return why
}

/** A time for the log: ms under a second, else seconds (one decimal). */
function seconds(ms: number): string {
  const it = Math.max(0, ms)
  return it < 1000 ? `${String(Math.round(it))} ms` : `${(it / 1000).toFixed(1)} s`
}

/**
 * Whether a name (a path as Windows gives it back: `\\?\` or not) is in a volume's `$Extend\$Deleted`: at the root of
 * a drive letter's or a volume GUID's volume, or of one of `volumeRoots` (where the watched folder's volume is mounted
 * in a folder: GetVolumePathNameW's). Only there: `$Extend` is reserved at a volume's root alone, and a folder of that
 * name elsewhere is any other folder.
 */
/**
 * Whether a file whose delete is pending, as read from a handle to it, was deleted with POSIX semantics and can never
 * come back (acl-native.ts exists(), F-R8-ROTATE-1): not a folder, NumberOfLinks 0, its path in its volume's
 * $Extend\$Deleted, and its list of names that one name alone (NumberOfLinks leaves out a name whose classic delete is
 * pending, which stays in its folder and can be undone; adversarial review M-1). `names`: the leaf names its list of
 * names gives, undefined where it was not read.
 */
export function goneForGood(file: { readonly links: number; readonly directory: boolean; readonly path: string | undefined; readonly names: readonly string[] | undefined }, deletedArea: (path: string) => boolean): boolean {
  if (file.directory || file.links !== 0 || file.path === undefined || !deletedArea(file.path)) return false
  const only = file.names?.length === 1 ? file.names[0] : undefined
  if (only === undefined || only === '') return false
  const leaf = file.path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? ''
  return only.toLowerCase() === leaf.toLowerCase()
}

export function inDeletedArea(path: string, volumeRoots: readonly string[] = []): boolean {
  const plain = (each: string): string => each.replace(/\//g, '\\').replace(/^\\\\\?\\/, '').toLowerCase()
  const it = plain(path)
  const roots = volumeRoots.map((root) => plain(root).replace(/\\*$/, '\\'))
  const own = /^(?:[a-z]:|volume\{[^}\\]+\})\\/.exec(it)
  if (own !== null) roots.push(own[0])
  return roots.some((root) => it.startsWith(`${root}$extend\\$deleted\\`))
}

/** One waiting to be looked at again (Relooks). */
interface Waiting {
  readonly fileId: bigint
  readonly name: string
  readonly due: number
  readonly first: number
  readonly arrival: boolean
}

/**
 * The objects that left a watched folder and could not be told for a reason that may pass, and those that came into it
 * whose open was refused (`arrival`), each waiting RELOOK_MS from when it was first looked at, then looked at once more
 * and decided. One that left: gone, or every name of it in the folder, nothing; still deleted and held (refused, a
 * delete pending, no name, its name in $Extend\$Deleted: leftVerdict's `again`), waiting again as long as it has
 * waited so far (RELOOK_MS to four times it), until
 * `patienceMs` (RELOOK_PATIENCE_MS) after it was first looked at, unless decided with `all` (a drain's deadline);
 * anything else (still there outside, an error, the budget spent, still held past the patience or with `all`) moved
 * out, with what the look found (`movedWhy`). One that came: gone, or as the folder gives (inherits), nothing; anything
 * else (its own permissions, still refused, an error, the budget spent, no look given) arrived: looked at again once,
 * no patience. Never more than `most` wait, of both (one waiting again takes no more room). Times are a monotonic
 * clock's (ms); those waiting are not kept in order (nextDue and decide look through them all).
 */
export class Relooks {
  // Keyed by kind and ID: an object can leave one part of the folder and come into another in one batch. `first`: when
  // it was first put to wait (its patience counts from there).
  readonly #pending = new Map<string, Waiting>()
  readonly #delayMs: number
  readonly #most: number
  readonly #patienceMs: number

  constructor({ delayMs = RELOOK_MS, most = RELOOKS_MOST, patienceMs = RELOOK_PATIENCE_MS }: { readonly delayMs?: number; readonly most?: number; readonly patienceMs?: number } = {}) {
    this.#delayMs = delayMs
    this.#most = most
    this.#patienceMs = patienceMs
  }

  /** How many wait. */
  get size(): number {
    return this.#pending.size
  }

  /** When the first of them is due (ms), or undefined where none waits (looked through: they are not kept in order, as one waiting again can be due after one added later). */
  nextDue(): number | undefined {
    let first: number | undefined
    for (const { due } of this.#pending.values()) if (first === undefined || due < first) first = due
    return first
  }

  /**
   * One more to wait (one already waiting keeps its time: it is decided no later for leaving, or coming, again).
   * `arrival`: one that came in, its open refused.
   * @returns false where `most` wait already: it is not taken, and counts as moved out (arrived).
   */
  add(fileId: bigint, name: string, now: number, arrival = false): boolean {
    const key = `${arrival ? 'a' : 'l'}${String(fileId)}`
    if (this.#pending.has(key)) return true
    if (this.#pending.size >= this.#most) return false
    this.#pending.set(key, { fileId, name, due: now + this.#delayMs, first: now, arrival })
    return true
  }


  /**
   * Those due by `now` (every one with `all`), looked at again and decided, each a lookup out of `budget` (none left:
   * moved out or arrived, not looked at). One that left and is still deleted but held waits again, within its
   * patience and without `all`. Those that came are looked at with `arrival` (none: arrived).
   * @returns the names of those moved out (with what was found of each, in the same order), of those arrived (where
   * any: with whether under a protected path by the object's own names), and how many were looked at.
   */
  decide(now: number, { exists, inside, budget, all = false, deletedArea = inDeletedArea, arrival }: { readonly exists: (fileId: bigint) => Existence; readonly inside: (path: string) => boolean; readonly budget: { left: number }; readonly all?: boolean; readonly deletedArea?: (path: string) => boolean; readonly arrival?: ((fileId: bigint, name: string) => Arrival) | undefined }): { readonly moved: string[]; readonly movedWhy?: string[]; readonly arrived?: { readonly name: string; readonly protectedHere: boolean }[]; readonly lookups: number } {
    const moved: string[] = []
    const movedWhy: string[] = []
    const arrived: { name: string; protectedHere: boolean }[] = []
    const again: [string, Waiting][] = []
    let lookups = 0
    for (const [key, waiting] of this.#pending) {
      const { fileId, name, due, first, arrival: came } = waiting
      if (!all && due > now) continue
      this.#pending.delete(key)
      if (budget.left <= 0 || (came && arrival === undefined)) {
        if (came) arrived.push({ name, protectedHere: false })
        else {
          moved.push(name)
          movedWhy.push('not looked for again: the budget for looks was spent')
        }
        continue
      }
      budget.left -= 1
      lookups += 1
      if (came) {
        const found = safely<Arrival>(() => (arrival as (fileId: bigint, name: string) => Arrival)(fileId, name), () => 'unknown')
        if (found !== 'gone' && found !== 'inherits') arrived.push({ name, protectedHere: found === 'ownProtected' })
        continue
      }
      const found = safely<Existence>(() => exists(fileId), (why) => ({ state: 'unknown', why }))
      const verdict = leftVerdict(found, inside, deletedArea)
      if (verdict === 'stays') continue
      // Still deleted and held: looked for again, within its patience (a drain's deadline, `all`, decides it now).
      // Each wait as long as it has waited so far, from RELOOK_MS up to four times it: about seven looks in the half
      // minute, not twenty (a flood of held files would otherwise spend the budget of looks).
      // The last wait ends at the patience, not before it (the watch looks on its ticks, a little late each time).
      const left = first + this.#patienceMs - now
      const wait = Math.min(Math.max(this.#delayMs, now - first), 4 * this.#delayMs, left)
      if (verdict === 'again' && !all && left > 0) {
        again.push([key, { ...waiting, due: now + wait }])
        continue
      }
      moved.push(name)
      movedWhy.push(`looked for again ${seconds(now - first)} after the first look: ${foundWhy(found, inside, deletedArea)}`)
    }
    // Put back after the loop (a Map's loop would come to them again), each where its time falls.
    for (const [key, waiting] of again) this.#pending.set(key, waiting)
    return { moved, ...(moved.length === 0 ? {} : { movedWhy }), ...(arrived.length === 0 ? {} : { arrived }), lookups }
  }

  /** Those that left let go (a renewal covers them); those that came still wait. */
  clearLeft(): void {
    for (const [key, { arrival }] of this.#pending) if (!arrival) this.#pending.delete(key)
  }

  /** Those that came, let go, and their names. */
  takeArrivals(): string[] {
    const names: string[] = []
    for (const [key, { name, arrival }] of this.#pending) {
      if (!arrival) continue
      this.#pending.delete(key)
      names.push(name)
    }
    return names
  }

  /** None waits any more (the watch closed: its folder's next session renews first). */
  clear(): void {
    this.#pending.clear()
  }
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

/**
 * Of a batch, the names under a protected path whose attributes changed (FILE_ACTION_MODIFIED: the watch asks for
 * FILE_NOTIFY_CHANGE_ATTRIBUTES), one per object: a folder a command made there and still holds open can be made a
 * junction in place (FSCTL_SET_REPARSE_POINT sets FILE_ATTRIBUTE_REPARSE_POINT), with no name changed (F-R7, systematic
 * review H2). Each is looked at again for a link. Not what git changes all the time in a `.git` (its objects, refs and
 * logs, made read-only as written): a link there leads nowhere git runs anything from.
 */
export function changedUnderProtected(changes: readonly NameChange[], protectedName: (path: string) => boolean): NameChange[] {
  const seen = new Set<bigint>()
  const found: NameChange[] = []
  for (const change of changes) {
    if (change.action !== FILE_ACTION.modified || seen.has(change.fileId) || !protectedName(change.name)) continue
    const segments = change.name.toLowerCase().split(/[\\/]+/)
    const git = segments.indexOf('.git')
    if (git !== -1 && ['objects', 'refs', 'logs'].includes(segments[git + 1] ?? '')) continue
    seen.add(change.fileId)
    found.push(change)
  }
  return found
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

/** WRITE RESTRICTED (S-1-5-33) and RESTRICTED (S-1-5-12): SIDs a restricted token may match; taken as a command's. */
const RESTRICTED_SIDS = new Set(['S-1-5-33', 'S-1-5-12'])

/**
 * SIDs no command's token holds, in either of its checks: SYSTEM, the Administrators (the sandbox accounts are not
 * among them), and the services' (TrustedInstaller); the person is added where known.
 */
function outsideEveryToken(sid: string): boolean {
  return sid === 'S-1-5-18' || sid === 'S-1-5-32-544' || /^S-1-5-80-/.test(sid)
}

/** What the folder's own entries and the folders above it give and deny, as `inheritsHere` is told them. */
export interface Expected {
  /** The SIDs a thing there may inherit now: the folder's generation's, the one being given, those held (and those of a recorded project it is in, where the folder inherits from it). */
  readonly projectSids: readonly string[]
  /** The sandbox accounts' group. */
  readonly groupSid: string
  /** The sandbox accounts themselves (fieldbook-sandbox, fieldbook-sandboxnet): an entry for one passes its commands' second check. */
  readonly accountSids?: readonly string[]
  /** The person, whose entries no command's token holds. */
  readonly personSid?: string | undefined
}

/** Whether an entry applies to the object it is on (not inherit-only: IO entries are only carried down). */
function applies(entry: Ace): boolean {
  return !entry.flags.includes('IO')
}

/**
 * Whether, under a protected path, a DACL (SDDL) denies the sandbox accounts' group all of RIGHTS.protectedPath before
 * any entry that lets a write of any kind to a SID a command's token may hold, in either check: the token's own groups
 * (Users, Authenticated Users, INTERACTIVE, LOCAL, the machine's None…) pass its first check, so every SID but those no
 * command holds (outsideEveryToken, the person, OWNER RIGHTS where the person owns it) counts. Windows grants a right
 * at the first entry that gives it; a deny after it takes nothing away. Inherit-only (IO) entries apply to nothing here.
 */
export function deniedBeforeWrites(dacl: string, { groupSid, personSid, owner, accountSids = [] }: { readonly groupSid: string; readonly personSid?: string | undefined; readonly owner?: string | undefined; readonly accountSids?: readonly string[] }): boolean {
  let aces: readonly Ace[]
  try {
    const parsed = parseSddl(dacl).dacl
    if (parsed === null || parsed === undefined) return false
    aces = parsed.aces
  } catch {
    return false
  }
  const group = normalSid(groupSid)
  const person = personSid === undefined ? undefined : normalSid(personSid)
  const ownedByPerson = owner !== undefined && !ownedByCommandSid(normalSid(owner), new Set(accountSids.map(normalSid)))
  let denied = 0
  for (const entry of aces) {
    if (!applies(entry)) continue
    const sid = normalSid(entry.sid)
    if (entry.type === 'D' && sid === group && entry.mask !== undefined) denied |= entry.mask
    else if (allowsWrite(entry) && !outsideEveryToken(sid) && sid !== person && !(sid === OWNER_RIGHTS_SID && ownedByPerson)) break
  }
  return (denied & RIGHTS.protectedPath) === RIGHTS.protectedPath
}

/** Whether an owner may be a command's: a sandbox account, Everyone, a logon session's, a project's (or cannot be told). */
function ownedByCommandSid(owner: string | undefined, accounts: ReadonlySet<string>): boolean {
  return owner === undefined || accounts.has(owner) || owner === EVERYONE_SID || /^S-1-5-5-/i.test(owner) || isProjectSid(owner) || RESTRICTED_SIDS.has(owner)
}

/**
 * Whether a DACL (SDDL) is as the folder gives what is in it, so that no command but this folder's can write the
 * object (F-R6-ARRIVAL-2). A command's token is write-restricted: a write needs an entry for one of its restricting
 * SIDs (its account, its logon session, Everyone, and the SIDs of the folders it may write in, fieldbook-sandbox.mjs)
 * as well. So the object is as the folder gives only where:
 * - one of the SIDs it may inherit there (`projectSids`) is given the write of data, inherited, by an entry that
 *   applies to it;
 * - no entry, of whatever kind or flag (an entry's "inherited" flag can be written as it is, through the older calls),
 *   lets a write of any kind (allowsWrite) to a SID any command's token may hold in its second check: Everyone, a
 *   logon session's, a sandbox account's, WRITE RESTRICTED's and RESTRICTED's, another project's (or one of those it
 *   may inherit, but not inherited), OWNER RIGHTS where the object's owner may be a command's (or one carried down),
 *   CREATOR OWNER's carried down (what a command makes there would be its account's);
 * - where its owner may be a command's (or cannot be read), an OWNER RIGHTS entry that applies to it (not inherit-only)
 *   takes from the owner what an owner may always do (change the permissions): the folder gives READ_CONTROL alone;
 * - under a protected path, deniedBeforeWrites.
 * Rights that cannot be read count as a write; a DACL that cannot be read, or none (all allowed), is not as the folder
 * gives.
 */
export function inheritsHere(dacl: string, { projectSids, groupSid, accountSids = [], personSid, protectedHere, owner }: Expected & { readonly protectedHere: boolean; readonly owner?: string | undefined }): boolean {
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
  const ownerSid = owner === undefined ? undefined : normalSid(owner)
  const ownedByCommand = ownedByCommandSid(ownerSid, accounts)
  const carried = (entry: Ace): boolean => entry.flags.includes('OI') || entry.flags.includes('CI')
  /** Whether an entry lets the commands of some project (another's, or this one's past its own inherited grant) write. */
  const letsCommandsWrite = (entry: Ace): boolean => {
    if (!allowsWrite(entry)) return false
    const sid = normalSid(entry.sid)
    if (ours.has(sid)) return !entry.flags.includes('ID')
    if (sid === EVERYONE_SID || accounts.has(sid) || /^S-1-5-5-/i.test(sid) || isProjectSid(sid) || RESTRICTED_SIDS.has(sid)) return true
    if (sid === OWNER_RIGHTS_SID) return ownedByCommand || carried(entry)
    if (sid === CREATOR_OWNER_SID) return carried(entry)
    return false
  }
  if (aces.some(letsCommandsWrite)) return false
  if (!aces.some((entry) => entry.type === 'A' && applies(entry) && entry.flags.includes('ID') && ours.has(normalSid(entry.sid)) && entry.mask !== undefined && (entry.mask & WRITE_DATA) === WRITE_DATA)) return false
  if (ownedByCommand && !aces.some((entry) => applies(entry) && normalSid(entry.sid) === OWNER_RIGHTS_SID)) return false
  if (!protectedHere) return true
  return deniedBeforeWrites(dacl, { groupSid, personSid, owner, accountSids })
}

/** How a watch's drain takes what waits to be looked for again (RelookWatch.drain). */
export type DrainRelooks =
  /**
   * Each waited for until it is due, RELOOK_MS at most from the drain's start; those still waiting then (left during
   * the drain, or still held and waiting within their patience) looked for at once: moved unless already gone (or back
   * inside).
   */
  | 'wait'
  /**
   * Let go: a renewal begins now, after they left, and covers them (and, not given, leaves the folder due again). Those
   * that came are looked at again at once (arrived unless gone or as the folder gives), not let go: an arrival is also
   * looked at once more after the renewal (project-access.ts #recheckFlagged).
   */
  | 'covered'
  /** Those due decided, the rest left waiting (decided by the watch's timer). */
  | 'leave'

/** What a round of looks again needs, made afresh for each (the folder's path as it is now): what looks, and the budget. */
export interface RelookRound {
  readonly exists: (fileId: bigint) => Existence
  readonly inside: (path: string) => boolean
  readonly budget: { left: number }
  readonly deletedArea?: (path: string) => boolean
  /** How one that came in is looked at (watchMoves' arrival look). */
  readonly arrival?: ((fileId: bigint, name: string) => Arrival) | undefined
}

/**
 * A watch's looks again (watchMoves: Windows' calls in `round`), apart from Windows so that it can be tested anywhere.
 * `defer` takes what a batch could not tell yet (past `most`, the rest are told as `undecided` at once: a renewal),
 * `deferArrivals` the arrivals whose open was refused (past `most`, told as `arrived` at once); `due` decides those due
 * (every one with `all`): moved ones told as `moved` (with what the look found), arrived ones as `arrived`; one that
 * left and is still deleted but held waits again (Relooks: RELOOK_PATIENCE_MS at most), so the watch's timer can see it
 * gone after an indexer or an antivirus lets it go, while a drain's deadline (`all`: a session's start or end) decides
 * it at once, before that session's commands (no exposure: the top of this file); while `wanted` says no (a renewal is
 * due and none has begun: it begins after now, and covers them whatever became of them), those that left are let go
 * (those that came are still decided: see DrainRelooks 'covered'); a round that cannot be made (its path not read:
 * thrown) lets those that left go and tells `undecided`, and tells those that came as `arrived`. `drain` reads all that
 * is told (`read`) and takes those waiting as `mode` says.
 */
export class RelookWatch {
  readonly #relooks: Relooks
  readonly #delayMs: number
  readonly #now: () => number
  readonly #sleep: (ms: number) => Promise<void>
  readonly #round: () => RelookRound
  readonly #moved: (path: string, why?: string) => void
  readonly #arrived: (path: string, protectedHere: boolean) => void
  readonly #undecided: (why: string) => void
  readonly #wanted: () => boolean
  readonly #closed: () => boolean
  readonly #spent: (lookups: number, ms: number) => void

  constructor({ delayMs = RELOOK_MS, most = RELOOKS_MOST, patienceMs = RELOOK_PATIENCE_MS, now, sleep, round, moved, arrived, undecided, wanted = () => true, closed = () => false, spent = () => undefined }: { readonly delayMs?: number; readonly most?: number; readonly patienceMs?: number; readonly now: () => number; readonly sleep: (ms: number) => Promise<void>; readonly round: () => RelookRound; readonly moved: (path: string, why?: string) => void; readonly arrived?: (path: string, protectedHere: boolean) => void; readonly undecided: (why: string) => void; readonly wanted?: () => boolean; readonly closed?: () => boolean; readonly spent?: (lookups: number, ms: number) => void }) {
    this.#relooks = new Relooks({ delayMs, most, patienceMs })
    this.#delayMs = delayMs
    this.#now = now
    this.#sleep = sleep
    this.#round = round
    this.#moved = moved
    this.#arrived = arrived ?? ((path) => moved(path))
    this.#undecided = undecided
    this.#wanted = wanted
    this.#closed = closed
    this.#spent = spent
  }

  /** How many wait, undecided. */
  get undecided(): number {
    return this.#relooks.size
  }

  /** Those a batch could not tell yet, to wait; past the most that may, told at once as undecided. */
  defer(deferred: readonly { readonly fileId: bigint; readonly name: string }[]): void {
    let full = 0
    for (const { fileId, name } of deferred) if (!this.#relooks.add(fileId, name, this.#now())) full += 1
    if (full > 0) this.#undecided(`${String(full)} ${full === 1 ? 'file or folder' : 'files or folders'} that left it and could not be told yet, more than Fieldbook looks for again`)
  }

  /** Arrivals whose open was refused, to wait; past the most that may, told at once as arrived (as before the look again). */
  deferArrivals(deferred: readonly { readonly fileId: bigint; readonly name: string }[]): void {
    for (const { fileId, name } of deferred) if (!this.#relooks.add(fileId, name, this.#now(), true)) this.#arrived(name, false)
  }

  /** Those due (every one with `all`), decided. */
  due(all: boolean): void {
    if (this.#closed() || this.#relooks.size === 0) return
    if (!this.#wanted()) {
      this.#relooks.clearLeft()
      if (this.#relooks.size === 0) return
    }
    const started = this.#now()
    let lookups = 0
    try {
      const round = this.#round()
      const outcome = this.#relooks.decide(started, { ...round, all })
      lookups = outcome.lookups
      outcome.moved.forEach((path, index) => this.#moved(path, outcome.movedWhy?.[index]))
      for (const { name, protectedHere } of outcome.arrived ?? []) this.#arrived(name, protectedHere)
    } catch (error) {
      // Those that came, arrived (as before the look again): never dropped.
      const came = this.#relooks.takeArrivals()
      const left = this.#relooks.size > 0
      this.#relooks.clear()
      for (const name of came) this.#arrived(name, false)
      if (left || came.length === 0) this.#undecided(`what left it could not be looked for again (${error instanceof Error ? error.message : String(error)})`)
    } finally {
      this.#spent(lookups, this.#now() - started)
    }
  }

  /** All that is told read (`read`), and those waiting taken as `mode` says. */
  async drain(read: () => Promise<void>, mode: DrainRelooks = 'wait'): Promise<void> {
    const deadline = this.#now() + this.#delayMs
    for (;;) {
      await read()
      if (this.#closed()) return
      if (mode === 'covered') {
        this.#relooks.clearLeft()
        this.due(true)
        this.#relooks.clear()
        return
      }
      // At the deadline, every one still waiting is looked for at once: one that left during the drain gets its second
      // look just after its first, so it counts as moved unless it is gone already (the safe side).
      this.due(mode === 'wait' && this.#now() >= deadline)
      if (mode === 'leave') return
      const next = this.#relooks.nextDue()
      if (next === undefined || this.#closed()) return
      await this.#sleep(Math.max(1, Math.min(next, deadline) - this.#now()))
    }
  }

  /** None waits any more (the watch closed: its folder's next session renews first). */
  clear(): void {
    this.#relooks.clear()
  }
}
