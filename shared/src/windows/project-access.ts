// The supervisor's side of the Windows sandbox's project permissions (acl.ts says what they are): granted the first time
// a session runs in a folder, kept between sessions (D3: a standing grant), looked through again each time a session
// begins there (dsh starts one for each prompt that follows an idle spell) for a `.git`, a protected name or a hard
// link made since, and recorded so that they can be taken back.
//
// The runner waits for it. For each folder a command may write in, the supervisor keeps a marker in its state folder,
// named by the folder's own SID (projectMarkerName: projectWriteSid of the folder alone, which the runner works out the
// same way), saying:
//   ready <generation>  the permissions are as they should be, as of the last time a session began to run there, and
//                       granted to the SID of this generation (projectWriteSid of the folder and it), which the runner
//                       gives the command's token;
//   pending   they are being set (the first grant of a big folder takes seconds: 2.7 s for 25,000 files, measured);
//   stale     no session runs there now: the person may have made a `.git` since, which has no deny entry yet;
//   failed …  they could not be set, and why.
// A command runs only on `ready` with a generation; on pending or stale (or no marker) it waits, and on failed (or a
// `ready` naming no generation, an earlier Fieldbook's) it does not run (fieldbook-sandbox.mjs). So a command never runs
// in a folder whose new `.git` has not been looked for: the folder goes stale when its last session stops, and ready
// again only once looked through when one begins.
//
// A folder gets a new generation (F-R3-SEC3-1): a new SID granted on it and the old one's entries taken off, in one
// write that Windows carries to everything in it, so that a file or folder the person moved out of the project keeps
// only the old SID, which no command started since carries (by its path, or through a link back into the project).
// A command of the folder may still be running then, a background one included (a dev server, a watcher): each runner
// holds a run file for its folders for as long as it runs, named by the generation it runs under (fieldbook-sandbox.mjs
// holdFolders; runningCommands). That does not keep the folder from its new generation (F-R4-ROTATE-1: one that never
// ends would keep it from it for good): its generation's entry stays on the folder beside the new one's (held,
// HeldGeneration), recorded before that write, so that those commands keep working in the project; the marker names
// the new generation alone, so that every command started from then on carries only the new SID. A held generation's
// entry goes from the folder once no run file of it is left (#checkHeld, on a timer while the folder has one, at the
// next session's start, or at the next new generation), and at Forget and uninstall with the rest; at most MAX_HELD at
// once (past it, the oldest held one's entry goes: its commands lose the folder, the safe side). So what the person
// moves out of a project stays writable by the folder's commands until its next new generation, and after it for as
// long as a command of an earlier generation still runs: that command can write it (whenever it was moved out since
// its generation began; as on Linux and macOS a command that opened a file before it was moved keeps writing it, and
// here it can open it again by its new path too), and so, through it, can any later command that changes what it runs
// or reloads (a dev server or watcher reloading the project's code, a test runner in watch mode, or a command written
// to take requests from a file or a pipe). Such a command can also make new files in a moved-out folder with
// permissions of its own (Everyone's write, say), which stay writable once it has ended. Stopping it (the panel's
// Stop, or the setting) ends that. While a command of an earlier generation runs, the panel and doctor say so (a
// note, with Stop: WindowsCommandNotes), and with the setting (the state folder's windows-settings.json, which the VS
// Code setting fieldbook.windows.stopOlderCommandsOnNewSession writes) a session new to the folder stops such commands
// (but a running turn's, a Full access one's included, and those whose session dsh did not name).
// A new generation is given at the folder's first grant; at the first session there since this supervisor started;
// for what is moved out of it or into it (F-R5-ROTATE-1); and as a backstop. From its first session in this supervisor
// on, the folder is watched (#watch: Windows' own notes of the names that leave it and come into it, at any depth,
// each with the object's file ID and creation time; acl-native.ts watchMoves, move-watch.ts). Every object whose name
// left is looked for by its ID (a name added for it in the same batch never cancels that: a command could add one as
// the person moves it out), and only one still on the volume under a name outside the folder counts (moved out), its
// names read from the object itself; a delete, a rename or a move inside the folder, an editor's save, a hard link's
// name removed while its other names are in the folder count for nothing. Out of a `.git` too (no exemption: the
// note's name is not to be trusted). Every object that comes to a name in it is looked at (its creation time is no guide:
// a command can set it), but one moved inside the folder in the same batch, unless to a name under a protected path:
// with permissions other than the folder gives (move-watch.ts inheritsHere: the project's SID inherited, no entry that
// lets any command write it otherwise, and the deny under a protected path) it makes the folder due too. A move out or in seen while a
// session works there makes the folder due once that session ends; one seen while idle, MOVE_SETTLE_MS after the
// moves (MOVE_SETTLE_MOST_MS at most); the second and later of an idle spell no sooner than ROTATE_EVERY_MS after the
// one before, doubling up to IDLE_BACKOFF_MOST times (#idleDueAt); and a session that begins while one is due renews
// the folder first (it waits, as at any grant). While a renewal runs, the watch goes on looking (#beginCovering takes
// what is due for it): what leaves meanwhile may have the new SID already, and is the next one's. What the watch
// cannot tell (Windows' notes overflowed, more than LOOKUPS_PER_MINUTE objects to look at, one that cannot be opened,
// whose names cannot all be read, or an error) counts as moved out: the folder is renewed once its session ends.
// Where the folder cannot be watched (not NTFS on this computer, whose file IDs name one object for good: a share,
// FAT, a ReFS Dev Drive: Windows gives no notes with file IDs there) doctor says so, and fieldbook.windows.
// unwatchedFolders says when it is renewed: before the commands of the first turn after an idle spell (the default,
// renewBeforeCommands), or in the background once each turn ends (renewAfterTurns: what is moved out between turns
// stays writable by the next turn's commands until then). A watch that fails, or was closed, makes the first turn
// after it renew first (blind). Never renewed while a turn runs there: a session or subagent that begins while
// another's turn runs shares its state, and what is due waits for that turn's end; what comes under a protected name
// is given its deny at once all the same (#protectArrival). The watch is one per folder, closed when the folder has been idle WATCH_IDLE_MS (an hour: it keeps the
// folders above it from being renamed or moved), when it is forgotten and when the supervisor stops; the next session
// there renews first and watches it again. A folder whose generation is BACKSTOP_MS old is renewed anyway once idle
// BACKSTOP_IDLE_MS, never during a session (for what the watch cannot see: a copy keeping the permissions made to
// another drive). So what the person moves out of a folder is writable by its later commands only when it was moved
// out while a session was working there (or a command started before still runs: above), until that session has
// ended and the folder has been renewed (seconds; under a minute for 100,000 files); what is moved out while no session
// works there is renewed away before the next session's commands run. A plain delete never renews a folder; a delete
// to the Recycle Bin is a move, and a flood of deletes counts as one. One of a file another program still holds open (an
// antivirus, an indexer: Windows says the delete is pending, or the file has no name left) is looked for again
// RELOOK_MS later (move-watch.ts Relooks): gone by then, a delete; there under a name outside the folder, a move;
// still held, looked for again, the waits growing from RELOOK_MS to four times it, until RELOOK_PATIENCE_MS, then a move (and at a session's start or end
// at once, a move: the drain below). The log line of a move out says what the look found. Everything that left before a session's start was drained is decided before its commands start
// (#drain, the one drain there that waits: RELOOK_MS at most), and counts as moved where it cannot be. A command can
// make the folder due after its turn this way (moving its own file to its temporary folder):
// that costs a renewal in the background, which the next turn waits for only if it starts before it is done. Never
// renewed while a session runs a turn there but at its first since the supervisor started (or to finish one begun and
// not finished, for a move, or for the setting where no other session runs there): a renewal walks the whole folder
// (40 s for 100,000 files on Server 2019). A session that begins while a renewal runs waits on `pending`, as at any
// grant. A new generation begun and not finished (its write refused, the lock not had) is never given up for the one
// before: the folder is not ready until one is finished, tried again on the timer (it stays due) and at the next
// session.
// The new SID is recorded (pendingProjectSid, its entries in the record's root) before it is written, so that Forget
// and uninstall take it back even when the write is cut short; the next grant takes its entry off and keeps the last
// whole generation. A record from before generations has none: its folder gets one at the next session's start.
//
// A session's start goes through the folder once for its hard-linked files and its protected paths both (oneLook);
// at a new generation, Windows goes through it once more carrying the new entries down, and Fieldbook once more for
// each thing's owner and DACL (settleObjects, the most of a renewal: 6 s for 26,855 files on Server 2019 with a read for
// each, 0.23 ms a file; one read of both, on the supervisor's thread, takes 0.08-0.12 ms a file, measured on GitHub's
// Windows runners against 0.23-0.25 ms with two: about 2.5 s for those 26,855). The log says how long each took.
// Nothing walks the folder at each turn of a session.
//
// What is taken back, and when (DECISIONS-AUTONOMOUS, W3): nothing when a session ends (the grant stands); a folder's
// all when the person forgets it (forget), and every folder's at uninstall (removeAllAccess, which `fieldbook
// uninstall` runs before setup's elevated step removes the group). After setup made the group anew (its SID changes
// with a new install), every recorded folder is granted again under the new SID and the old entries taken off
// (reapplyAccess), at setup and when the supervisor finds the SID changed.
import { mkdir, open, readdir, readFile, readlink, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { dirname, join, win32 } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import type { CheckFinding } from '../agent/files.ts'
import { LockTimeoutError, withLock } from '../agent/lock.ts'
import { addToPath, EMPTY_RECORD, grantProject, isProtectedAtTop, normalSid, sameNameOnWindows, scanProject, protectedAces, readSecurityOf, removeFromPath, grantReads, isTooManyInner, oneLook, parseAce, plannedGrant, projectWayPlan, readPlan, refreshProject, removeProjectAccess, removeReads, sameAce, withPlannedReads } from './acl.ts'
import type { AccessIds, AccessRecord, AclBackend, HeldGeneration, LinkedRecord, NameLook, PathRecord, ProjectRecord, ProjectScan, ProtectedPath } from './acl.ts'
import type { LinkedFiles } from '../linked-files.ts'
import { isGeneration, isProjectSid, newGeneration, projectMarkerName, projectWriteSid, WINDOWS_RUNNER_NAME, WINDOWS_RUNNER_NOTES_NAME } from './runner.ts'
import { commandLabel, WINDOWS_ACCESS_CODES, windowsAccessMessage } from './wording.ts'
import type { OlderCommand, StopOutcome, UnwatchedFolders, WindowsCommandNotes } from './older-commands.ts'
import type { MoveEvents, MoveWatch } from './acl-native.ts'
import type { DrainRelooks } from './move-watch.ts'
import { parseWindowsCommandLine, windowsProcesses } from '../agent/windows-processes.ts'
import { deniedBeforeWrites, inheritsHere, insideFolder } from './move-watch.ts'
import { quarantineName } from '../nested-git.ts'

/** The control request a window sends for "Forget this folder" (the supervisor answers it; forgetWindowsFolder asks). */
export const WINDOWS_FORGET_REQUEST = 'windows-forget'

/** The most of the runner's notes said in the log at each look (the rest are counted). */
export const RUNNER_NOTES_PER_CHECK = 20

/**
 * While a folder stays idle, the least time between two of its new generations for moves out (the first comes as soon
 * as the moves settle, MOVE_SETTLE_MS): each after the second waits twice as long as the one before, up to
 * IDLE_BACKOFF_MOST times this. A folder its next session finds due renews first all the same.
 */
export const ROTATE_EVERY_MS = 2 * 60_000

/** The most times ROTATE_EVERY_MS between two new generations for moves out while a folder stays idle. */
export const IDLE_BACKOFF_MOST = 16

/** How long after the last move out (while idle, or after its session ended) a folder's new generation waits. */
export const MOVE_SETTLE_MS = 5000

/** The most a folder's new generation for moves out waits for them to settle: moves that go on are not waited out. */
export const MOVE_SETTLE_MOST_MS = 30_000

/**
 * How long a folder that stays idle stays watched (F-R5-ROTATE-1): its watch keeps the folders above it from being
 * renamed or moved, so it is closed after an hour with no session there; the next session there renews it first.
 */
/** The most things that came in with permissions of their own a folder keeps to look at again after its renewal. */
const FLAGGED_MOST = 100

/** How many times a link at a protected name is tried (LINK_RETRY_MS apart) before the folder's commands are stopped. */
const LINK_TRIES = 5
const LINK_RETRY_MS = 100

/** How many links taken off protected names doctor names for one folder (the last ones). */
const LINKS_SAID_MOST = 5

/** How soon a stuck link is tried again where the folder's running commands could not be told (ms). */
const LINK_STUCK_RETRY_MS = 10_000

/** When a protected folder is looked at again for a link made in place, after its deny (ms). */
const PROTECTED_RELOOK_MS = [1_000, 5_000] as const

/** The most of those waiting for one folder. */
const LINK_RELOOKS_MOST = 200

/** How many stuck links one walk through a protected folder (#denyInside) tries before it leaves the rest. */
const STUCK_IN_WALK = 3

/**
 * How a link at a protected name was found: it came there while the folder was watched, or what a look while watched
 * found (`arrived`: one of the person's is moved aside unless it is the one kept); or the look as a session starts
 * (`grant`: one not a command's is kept only where it is the one kept before; `firstGrant`, the folder's first: kept,
 * with the deny on the link itself).
 */
type LinkFound = 'arrived' | 'grant' | 'firstGrant'

/** The most things looked at, for their deny, in a folder that came under a protected name, or in one look through a folder's protected paths. */
export const DENY_INSIDE_MOST = 2_000

/** How often at most a folder's protected paths are looked through again after its watch could not tell (ms). */
export const PROTECTED_RECHECK_MS = 30_000

export const WATCH_IDLE_MS = 60 * 60_000

/**
 * A folder whose generation is this old is renewed anyway once it has been idle BACKSTOP_IDLE_MS (never during a
 * session): for what the watch cannot see (a copy that keeps the project's permissions, made by a tool that copies
 * them, to another drive; anything the classifier gets wrong), and to look again at others' entries set in it since.
 */
export const BACKSTOP_MS = 4 * 60 * 60_000

/** How long a folder is idle before its backstop renewal (BACKSTOP_MS) is given: not while the person is between turns. */
export const BACKSTOP_IDLE_MS = 60_000

/** How often, and how long apart, a marker refused for a moment (EPERM, EBUSY) is written again. */
const MARK_RETRIES = 10
const MARK_RETRY_MS = 50

/** The longest between two looks at a folder's held generations after taking one off failed (doubling up to it). */
export const HELD_BACKOFF_MOST_MS = 10 * 60_000

/** How soon an idle folder's new generation is tried again where it failed. */
export const ROTATE_RETRY_MS = 60_000

/**
 * How often a folder with held generations (an earlier generation's entries kept for a command of it that still runs)
 * is looked at again: what the panel says of those commands, and their entries taken off once none runs.
 */
export const HELD_CHECK_MS = 30_000

/** The most a save waits for the access lock: under the runner's ACCESS_WAIT_MS (5 minutes) for a folder. */
export const LOCK_WAIT_MS = 4 * 60_000

/**
 * The variable through which Fieldbook's own live tests (test/windows/run.ps1) make the timers above shorter, so that
 * what they wait for comes in seconds rather than minutes: `rotateEveryMs=20000,heldCheckMs=2000,retryMs=5000`, any of
 * them. A value can only make a timer shorter than Fieldbook's own, never longer (a longer one counts as the default),
 * and never shorter than its floor (SHORTER_TIMER_FLOORS), so the same code runs as with the defaults, only sooner. A
 * shorter timer is never less safe for the person: an idle folder gets its new generation sooner, a held generation is
 * looked at sooner. Only the supervisor reads it, from its own environment, which only the person's side sets (a
 * client keeps it for the supervisor it starts, launch.ts; dsh, and so every command, never gets a FIELDBOOK_
 * variable); the supervisor says in its log when it uses it.
 */
export const SHORTER_TIMERS_VARIABLE = 'FIELDBOOK_WINDOWS_SHORTER_TIMERS'

/** Fieldbook's own value of each timer SHORTER_TIMERS_VARIABLE may shorten: the most it may be. */
export const TIMER_DEFAULTS = { rotateEveryMs: ROTATE_EVERY_MS, retryMs: ROTATE_RETRY_MS, heldCheckMs: HELD_CHECK_MS, watchIdleMs: WATCH_IDLE_MS } as const

/** The least each timer may be made, so that what runs on it still has time to (a new generation takes seconds). */
export const SHORTER_TIMER_FLOORS = { rotateEveryMs: 10_000, retryMs: 2_000, heldCheckMs: 1_000, watchIdleMs: 10_000 } as const

export type ShorterTimers = Partial<Record<keyof typeof TIMER_DEFAULTS, number>>

/**
 * The timers SHORTER_TIMERS_VARIABLE's value asks for, each clamped to [its floor, Fieldbook's own value], and what to
 * say in the log of each (one used, or one passed over and why). Nothing for no value.
 */
export function shorterTimers(value: string | undefined): { readonly timers: ShorterTimers; readonly notes: readonly string[] } {
  const timers: ShorterTimers = {}
  const notes: string[] = []
  if (value === undefined || value.trim() === '') return { timers, notes }
  for (const entry of value.split(',')) {
    const text = entry.trim()
    if (text === '') continue
    const match = /^([A-Za-z]+)=(\d{1,9})$/.exec(text)
    const name = match?.[1]
    if (match === null || name === undefined || !Object.hasOwn(TIMER_DEFAULTS, name)) {
      notes.push(`${SHORTER_TIMERS_VARIABLE}: "${text.slice(0, 40)}" passed over (it takes rotateEveryMs, retryMs, heldCheckMs and watchIdleMs, each as name=milliseconds)`)
      continue
    }
    const key = name as keyof typeof TIMER_DEFAULTS
    const asked = Number(match[2])
    const most = TIMER_DEFAULTS[key]
    const least = SHORTER_TIMER_FLOORS[key]
    const used = Math.min(most, Math.max(least, asked))
    timers[key] = used
    notes.push(`${SHORTER_TIMERS_VARIABLE}: ${key} ${String(used)} ms (Fieldbook's own: ${String(most)} ms${asked > most ? '; it is never made longer' : asked < least ? `; never shorter than ${String(least)} ms` : ''})`)
  }
  return { timers, notes }
}

/** The most of a run file the supervisor reads (the runner writes one line of JSON). */
const RUN_FILE_READ = 4096

/**
 * A command of a folder that runs now, as its run file says: the runner holds `<marker>.run-<generation>-<random>` in
 * the markers' folder for as long as it runs (fieldbook-sandbox.mjs holdFolders), and writes into it what it is.
 */
export interface RunningCommand {
  /** The run file's name. */
  readonly file: string
  /** The generation it runs under (its SID's), from the file's name; `undefined` where the name has none. */
  readonly generation: string | undefined
  /** The runner's (stage 1's) process ID and creation time (a decimal FILETIME): what ends it, and only it. */
  readonly pid?: number | undefined
  readonly created?: string | undefined
  /** The dsh session that ran it (DSH_SESSION_ID), where dsh said. */
  readonly session?: string | undefined
  /** The command, cut short. */
  readonly command?: string | undefined
  /** When it started (ms). */
  readonly at?: number | undefined
}

/** What a run file's content says, as the runner writes it (runFileText); anything else in it is left out. */
export function parseRunFile(text: string): Omit<RunningCommand, 'file' | 'generation'> {
  let value: unknown
  try {
    value = JSON.parse(text.split(/\r?\n/)[0] ?? '')
  } catch {
    return {}
  }
  if (typeof value !== 'object' || value === null) return {}
  const v = value as Record<string, unknown>
  const pid = typeof v['pid'] === 'number' && Number.isSafeInteger(v['pid']) && v['pid'] > 0 ? v['pid'] : undefined
  const created = typeof v['created'] === 'string' && /^\d{1,25}$/.test(v['created']) ? v['created'] : undefined
  const session = typeof v['session'] === 'string' && v['session'] !== '' && v['session'].length <= 200 ? v['session'] : undefined
  const command = typeof v['command'] === 'string' && v['command'] !== '' ? v['command'].slice(0, 300) : undefined
  const at = typeof v['at'] === 'number' && Number.isSafeInteger(v['at']) && v['at'] > 0 ? v['at'] : undefined
  return { ...(pid === undefined ? {} : { pid }), ...(created === undefined ? {} : { created }), ...(session === undefined ? {} : { session }), ...(command === undefined ? {} : { command }), ...(at === undefined ? {} : { at }) }
}

/**
 * The commands of a folder that run now: each run file of the folder's in the markers' folder (the runner holds one
 * for as long as it runs, fieldbook-sandbox.mjs holdFolders) that cannot be deleted, with what it says it is. One that
 * can be is left over (its runner gone without closing it, which Windows does not let happen, or another program's
 * copy) and goes. `unknown` where the markers' folder cannot be read (any doubt: every generation is then taken to
 * have a command running). Only the person's own processes can write there: a sandboxed command cannot make one.
 */
export async function runningCommands(markersDir: string, real: string): Promise<readonly RunningCommand[] | 'unknown'> {
  const prefix = `${projectMarkerName(real)}.run-`.toLowerCase()
  let names: string[]
  try {
    names = await readdir(markersDir)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : 'unknown'
  }
  const found: RunningCommand[] = []
  for (const name of names) {
    if (!name.toLowerCase().startsWith(prefix)) continue
    const rest = name.slice(prefix.length)
    const generation = isGeneration(rest.slice(0, 32)) && rest[32] === '-' ? rest.slice(0, 32) : undefined
    // What it says, read before it is looked at for being held: one that goes meanwhile is gone either way.
    const info = await readRunFile(join(markersDir, name))
    try {
      await rm(join(markersDir, name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') found.push({ file: name, generation, ...info })
    }
  }
  return found
}

/** A run file's content, at most RUN_FILE_READ bytes of it; nothing where it cannot be read. */
async function readRunFile(path: string): Promise<Omit<RunningCommand, 'file' | 'generation'>> {
  let handle
  try {
    handle = await open(path, 'r')
    const buffer = Buffer.alloc(RUN_FILE_READ)
    const { bytesRead } = await handle.read(buffer, 0, RUN_FILE_READ, 0)
    return parseRunFile(buffer.subarray(0, bytesRead).toString('utf8'))
  } catch {
    return {}
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** Whether a command of a folder runs now (runningCommands): any doubt says yes. */
export async function commandsRunning(markersDir: string, real: string): Promise<boolean> {
  const found = await runningCommands(markersDir, real)
  return found === 'unknown' || found.length > 0
}

/** The record's file name in the state folder. */
export const ACCESS_RECORD_NAME = 'windows-access.json'

/** The markers' folder's name in the state folder. */
export const ACCESS_MARKERS_NAME = 'windows-access'

/** Where the record is kept. */
export function accessRecordFile(stateDir: string): string {
  return join(stateDir, ACCESS_RECORD_NAME)
}

/** The lock file's name in the state folder (SEC4). */
export const ACCESS_LOCK_FILE_NAME = 'windows-access.lock'

/**
 * The lock that one process at a time holds to read the record and change what it records, across processes (SEC4):
 * setup and update around their stop of the agent, reapplyAccess and the record's write; uninstall around
 * removeAllAccess; the supervisor around its first read of the record (open), and around each of its saves, which
 * read the record again and change in it only what the supervisor's work changed (WindowsProjectAccess's #commit).
 * So a supervisor that starts while setup gives the permissions again either is seen alive by setup (which then gives
 * none), or waits and reads the record setup wrote; and one that read the record without the lock (after a long wait,
 * openUnderAccessLock) never writes back what another writer took out since. Not setup.lock: setup holds that in step
 * 6 while it waits for the agent it starts.
 */
export function accessLockFile(stateDir: string): string {
  return join(stateDir, ACCESS_LOCK_FILE_NAME)
}

/**
 * Run `operation` holding the access lock (the state folder made first, as the record's write would).
 * @throws LockTimeoutError when another live process holds it for longer than `waitMs`.
 */
export async function withAccessLock<T>(stateDir: string, operation: () => Promise<T>, { waitMs = 30_000 }: { waitMs?: number } = {}): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  return withLock(accessLockFile(stateDir), operation, { waitMs })
}

/**
 * The supervisor's first read of the record (WindowsProjectAccess.open) under the access lock, waited for in steps of
 * `stepMs` up to `waitMs` (minutes: setup may be giving many folders their permissions again), and given up early
 * when `stopped` says the supervisor is stopping. After the whole wait it reads the record without the lock, and says
 * so: a holder that cannot be told dead (its process ID given to another process, where the start time cannot be
 * read) must not leave the supervisor without its record for good. What it read then is only where it starts from:
 * each save takes the lock, as long as that takes (the folder's commands wait meanwhile), and reads the record again.
 * @throws LockTimeoutError when stopped while waiting; what open throws.
 */
export async function openUnderAccessLock(access: Pick<WindowsProjectAccess, 'open'>, stateDir: string, { waitMs = 10 * 60_000, stepMs = 10_000, stopped = () => false, log = () => undefined }: { waitMs?: number; stepMs?: number; stopped?: () => boolean; log?: (line: string) => void } = {}): Promise<void> {
  const deadline = Date.now() + waitMs
  let said = false
  for (;;) {
    try {
      await withAccessLock(stateDir, () => access.open(), { waitMs: Math.max(0, Math.min(stepMs, deadline - Date.now())) })
      return
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error
      if (stopped()) throw error
      if (Date.now() >= deadline) {
        log(`windows access: ${accessLockFile(stateDir)} was held for ${String(Math.round(waitMs / 1000))} s; the record is read without it`)
        await access.open()
        return
      }
      if (!said) log(`windows access: waiting for ${accessLockFile(stateDir)} (fieldbook setup, update or uninstall is changing the sandbox's permissions)`)
      said = true
      await sleep(10)
    }
  }
}

/** Where the markers are, which the runner reads (its `access.dir`). */
export function accessMarkersDir(stateDir: string): string {
  return join(stateDir, ACCESS_MARKERS_NAME)
}

/** A folder's marker: what the runner reads. `ready` names the generation the folder is granted under. */
export type MarkerState = { readonly ready: string } | 'pending' | 'stale' | { readonly failed: string }

/** A marker's text. */
export function markerText(state: MarkerState): string {
  if (typeof state === 'string') return `${state}\n`
  if ('ready' in state) return `ready ${state.ready}\n`
  return `failed ${state.failed.replace(/[\r\n]+/g, ' ').slice(0, 1000)}\n`
}

/** The folder, next to the record, of each project's hard-linked files' records (a pnpm project has 100,000). */
export const LINKED_RECORDS_NAME = 'windows-linked'

/** A project's hard-linked files as kept in their own file: what each was, once for all that were the same. */
interface LinkedFileRecord {
  readonly v: 1
  readonly originals: readonly string[]
  /** Each file: its path, its original's index, its identity, its other names. */
  readonly files: readonly (readonly [string, number, string | null, readonly string[], (1 | undefined)?])[]
}

/** The file a project's hard-linked files are kept in, by its folder's own SID (one per folder, whatever its generation). */
function linkedRecordFile(recordFile: string, project: ProjectRecord): string {
  return join(dirname(recordFile), LINKED_RECORDS_NAME, `${projectMarkerName(project.real)}.json`)
}

/** What was last written to each such file, so that one not changed is not written again. */
const linkedWritten = new Map<string, string>()

/** The record, as kept; an empty one when there is none or it cannot be read. */
export async function readAccessRecord(file: string): Promise<AccessRecord> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<AccessRecord>
    if (value.v !== 1 || !Array.isArray(value.projects) || !Array.isArray(value.reads)) return EMPTY_RECORD
    const projects: ProjectRecord[] = []
    for (const project of value.projects as (ProjectRecord & { readonly linkedIn?: true })[]) {
      const { linkedIn, ...rest } = project
      if (linkedIn !== true) {
        projects.push(rest)
        continue
      }
      try {
        const kept = JSON.parse(await readFile(linkedRecordFile(file, rest), 'utf8')) as LinkedFileRecord
        const linked: LinkedRecord[] = kept.files.map(([path, original, identity, names, stale]) => ({ path, original: kept.originals[original] ?? '', ...(identity === null ? {} : { identity }), ...(names.length === 0 ? {} : { names }), ...(stale === 1 ? { stale: true as const } : {}) }))
        projects.push({ ...rest, linked })
      } catch {
        // Its hard-linked files' record is gone: looked for again at the next refresh (what each was is then guessed).
        projects.push({ ...rest, linked: undefined, linkedAgain: true })
      }
    }
    return { ...(value as AccessRecord), projects }
  } catch {
    return EMPTY_RECORD
  }
}

/** The revision of the record as kept now (0 where there is none or it cannot be read): its main file alone is read. */
export async function readAccessRevision(file: string): Promise<number> {
  try {
    const revision = (JSON.parse(await readFile(file, 'utf8')) as { readonly revision?: unknown }).revision
    return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : 0
  } catch {
    return 0
  }
}

/** The revision this process last wrote to each record file. */
const revisionWritten = new Map<string, number>()

/**
 * Keep the record: each project's hard-linked files in a file of their own (written first), the rest in one. Written
 * by one process at a time, under the access lock (withAccessLock: setup, update, uninstall, and each of the
 * supervisor's saves), each write one revision past the one kept (whatever the record given says: setup builds new
 * records), so that a writer can tell whether another wrote since it read.
 * @returns the revision written.
 */
export async function writeAccessRecord(file: string, record: AccessRecord): Promise<number> {
  const kept = await readAccessRevision(file)
  // Another process wrote since this one did: the linked files' contents this one remembers writing may not be theirs.
  if (revisionWritten.get(file) !== kept) linkedWritten.clear()
  const revision = Math.max(kept, record.revision ?? 0) + 1
  const projects: (ProjectRecord & { readonly linkedIn?: true })[] = []
  const sides = new Set<string>()
  for (const project of record.projects) {
    if (project.linked === undefined || project.linked.length === 0) {
      projects.push(project)
      continue
    }
    const originals = [...new Set(project.linked.map((entry) => entry.original))]
    const index = new Map(originals.map((original, at) => [original, at]))
    const content = JSON.stringify({ v: 1, originals, files: project.linked.map((entry) => (entry.stale === true ? [entry.path, index.get(entry.original) ?? 0, entry.identity ?? null, entry.names ?? [], 1] : [entry.path, index.get(entry.original) ?? 0, entry.identity ?? null, entry.names ?? []])) } satisfies LinkedFileRecord)
    const target = linkedRecordFile(file, project)
    sides.add(target)
    if (linkedWritten.get(target) !== content) {
      await writeFileAtomic(target, `${content}\n`, { mode: 0o600, dirMode: 0o700 })
      linkedWritten.set(target, content)
    }
    const { linked: _linked, ...rest } = project
    projects.push({ ...rest, linkedIn: true })
  }
  await writeFileAtomic(file, `${JSON.stringify({ ...record, revision, projects }, null, 1)}\n`, { mode: 0o600, dirMode: 0o700 })
  revisionWritten.set(file, revision)
  // Those of projects no longer recorded go.
  const folder = join(dirname(file), LINKED_RECORDS_NAME)
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const path = join(folder, name)
    if (sides.has(path)) continue
    await rm(path, { force: true })
    linkedWritten.delete(path)
  }
  // With none left, the folder goes too (uninstall leaves no state folder behind).
  if (sides.size === 0) await rm(folder, { recursive: true, force: true })
  return revision
}

/**
 * What the other projects of a record say of a hard-linked file, by its identity: what it was before (the first
 * project to protect it recorded it), and whether one still links it (so that it stays protected when one is forgotten).
 */
export function linkedLookups(projects: readonly ProjectRecord[]): { readonly knownOriginal: (identity: string) => string | undefined; readonly keep: (identity: string) => boolean } {
  const byIdentity = new Map<string, string>()
  // Held: a record of a file the project still names (not one kept only for another's sake: SEC3's last to lose it).
  const held = new Set<string>()
  for (const project of projects) {
    for (const entry of project.linked ?? []) {
      if (entry.identity === undefined) continue
      if (!byIdentity.has(entry.identity)) byIdentity.set(entry.identity, entry.original)
      if (entry.stale !== true) held.add(entry.identity)
    }
  }
  return { knownOriginal: (identity) => byIdentity.get(identity), keep: (identity) => held.has(identity) }
}

/** Every group SID the record names: an earlier setup's too. */
export function recordedGroupSids(record: AccessRecord, current?: string): string[] {
  return [...new Set([...record.projects.flatMap((project) => [project.ids.groupSid, ...(project.pendingGroupSid === undefined ? [] : [project.pendingGroupSid])]), ...(current === undefined ? [] : [current])])]
}

/**
 * Whether a record's reads hold every entry reapplyAccess would give for these folders under this group (readPlan: the
 * folders, and those on the way to them in the profile, each with its own rights). An entry recorded with other
 * rights does not count: one from before RIGHTS.folderOnTheWay, the attributes alone, does not let Node start on
 * Windows before 11 24H2.
 */
export function readsCovered(record: AccessRecord, { groupSid, home, readFolders }: { groupSid: string; home: string; readFolders: readonly string[] }): boolean {
  const key = (path: string): string => path.replace(/\\+$/, '').toLowerCase()
  return readPlan(home, readFolders, groupSid).every((step) => {
    const added = record.reads.filter((entry) => key(entry.path) === key(step.path)).flatMap((entry) => entry.added.map(parseAce))
    return step.aces.every((wanted) => added.some((there) => sameAce(there, wanted)))
  })
}

/**
 * Setup, each run (W5): the read grants (Fieldbook's Node, dsh and runner, and the tool folders the person chose) and
 * every recorded project granted again under the group's SID now, the entries of an earlier group taken off.
 * @returns the new record, and what failed.
 */
export async function reapplyAccess(backend: AclBackend, record: AccessRecord, { groupSid, personSid, home, readFolders, now = Date.now(), scan, save, accountSids = [] }: { groupSid: string; personSid: string; home: string; readFolders: readonly string[]; now?: number; scan?: (folder: string) => Promise<ProjectScan>; save?: (record: AccessRecord) => Promise<unknown>; accountSids?: readonly string[] }): Promise<{ readonly record: AccessRecord; readonly failed: readonly string[] }> {
  const failed: string[] = []
  const old = recordedGroupSids(record).filter((sid) => sid !== groupSid)
  let reads: readonly PathRecord[] = record.reads
  if (old.length > 0) {
    failed.push(...(await removeReads(backend, reads, old)))
    reads = reads.map((entry) => ({ ...entry, added: entry.added.filter((text) => !old.some((sid) => text.endsWith(`;${sid})`))) }))
  }
  // The reads, and the folders on the way to each recorded project (as the supervisor gives them: projectWayPlan).
  const roots = record.projects.map((project) => project.real)
  const ways = []
  for (const project of record.projects) {
    const way = await projectWayPlan(backend, project.real, groupSid, roots)
    ways.push(...way.steps)
    failed.push(...way.failed)
  }
  const plan = [...readPlan(home, readFolders, groupSid), ...ways]
  // What each project's folder was, where its grant will rewrite it (something from above passes in now), and the
  // reads: recorded before they are written (`save`: setup's record), so that a setup cut short leaves none unrecorded.
  const before = new Map<ProjectRecord, string>()
  for (const project of record.projects) {
    if (project.rootBefore !== undefined) continue
    try {
      const planned = await plannedGrant(backend, project.real, { groupSid, personSid, projectSid: project.ids.projectSid }, { earlier: project, accountSids })
      if (planned.rootBefore !== undefined) before.set(project, planned.rootBefore)
    } catch {
      // Not to be read (gone, a drive unplugged): its grant says why, below.
    }
  }
  const withBefore = (project: ProjectRecord): ProjectRecord => (before.has(project) ? { ...project, rootBefore: before.get(project) } : project)
  await save?.({ ...record, projects: record.projects.map(withBefore), reads: withPlannedReads(reads, plan) })
  // The read folders are Fieldbook's own: an entry there that DeepSeek Harness's install gave ahead is recorded (grantReads).
  const granted = await grantReads(backend, reads, plan, { own: readFolders })
  failed.push(...granted.failed)
  const projects: ProjectRecord[] = []
  for (const [at, recorded] of record.projects.entries()) {
    const project = withBefore(recorded)
    const ids: AccessIds = { groupSid, personSid, projectSid: project.ids.projectSid }
    try {
      // What the others say now: those granted again already (as they came out), and those still to come.
      const others = linkedLookups([...projects, ...record.projects.slice(at + 1)])
      const look = scan === undefined ? oneLook(project.real) : { scan, linked: undefined }
      const outcome = await grantProject(backend, { folder: project.folder, real: project.real, ids, earlier: project, now, scan: look.scan, linked: look.linked, knownOriginal: others.knownOriginal, keep: others.keep, projectRoots: record.projects.map((each) => each.real), accountSids })
      projects.push(outcome.record)
      failed.push(...outcome.failed)
    } catch (error) {
      projects.push(project)
      failed.push(`${project.real}: ${messageOf(error)}`)
    }
  }
  return { record: { v: 1, projects, reads: granted.reads }, failed }
}

/**
 * Uninstall (before setup's elevated step removes the accounts and the group): everything Fieldbook added, taken back;
 * with `owners` (the sandbox accounts' SIDs), what they made in each project is the person's first.
 * @param keepReads - the read grants not to take back now, which stay in the record: those on Fieldbook's own install
 * folders, which uninstall removes once the group is gone (windows-setup.ts removeWindowsSandbox). Never a project.
 * @param timed - told how long each project and each read grant took, for the log.
 * @returns what could not be (the record keeps it).
 */
export async function removeAllAccess(backend: AclBackend, record: AccessRecord, { owners = [], linked, keepReads = () => false, timed }: { owners?: readonly string[]; linked?: ((path: string) => Promise<LinkedFiles>) | undefined; keepReads?: (path: string) => boolean; timed?: (path: string, ms: number) => void } = {}): Promise<{ readonly record: AccessRecord; readonly failed: readonly string[]; readonly notes: readonly string[] }> {
  const groups = recordedGroupSids(record)
  const failed: string[] = []
  const notes: string[] = []
  const left: ProjectRecord[] = []
  for (const [at, project] of record.projects.entries()) {
    const started = Date.now()
    // A file another project links stays protected until that one's turn (or for good, where it is left).
    const { keep } = linkedLookups([...record.projects.slice(at + 1), ...left])
    const { knownOriginal } = linkedLookups(record.projects.filter((other) => other !== project))
    const removal = await removeProjectAccess(backend, project, groups, owners, { keep, knownOriginal, projectRoots: record.projects.map((each) => each.real), linked })
    // Kept with what is still protected of it, as it now is (links found since recorded too).
    if (removal.failed.length > 0) left.push({ ...project, linked: removal.linked })
    failed.push(...removal.failed)
    notes.push(...(removal.notes ?? []))
    timed?.(project.real, Date.now() - started)
  }
  const kept = record.reads.filter((entry) => keepReads(entry.path))
  const taking = record.reads.filter((entry) => !keepReads(entry.path))
  const readProblems: string[] = []
  for (const entry of taking) {
    const started = Date.now()
    readProblems.push(...(await removeReads(backend, [entry], groups)))
    timed?.(entry.path, Date.now() - started)
  }
  failed.push(...readProblems)
  return { record: { v: 1, projects: left, reads: readProblems.length > 0 ? record.reads : kept }, failed, notes }
}

export interface WindowsProjectAccessOptions {
  readonly backend: AclBackend
  /**
   * The group's SID as setup made it last, and the person's; and the sandbox accounts' (what they own in a forgotten
   * folder becomes the person's). Asked when first needed.
   */
  readonly ids: () => Promise<{ readonly groupSid: string; readonly personSid: string; readonly accountSids?: readonly string[] }>
  readonly stateDir: string
  readonly log: (line: string) => void
  /** A folder's real path (links followed): node:fs's realpath by default. */
  readonly realFolder?: (folder: string) => Promise<string>
  readonly scan?: (folder: string) => Promise<ProjectScan>
  /** How a folder's hard-linked files are found (tests give their own). */
  readonly linked?: ((folder: string) => Promise<LinkedFiles>) | undefined
  /** With scan and linked from a test: the hard-linked files made since the look, and every thing in the folder. */
  readonly relook?: (() => Promise<LinkedFiles>) | undefined
  readonly objects?: (() => Promise<readonly string[]>) | undefined
  readonly now?: () => number
  /** Told doctor's findings (findings()) each time they change. */
  readonly onFindings?: (findings: readonly CheckFinding[]) => void
  /** Whether the supervisor is stopping: a save waiting for the access lock then gives up. */
  readonly stopped?: () => boolean
  /** How long each wait for the access lock is before `stopped` is asked again (ms). */
  readonly lockStepMs?: number
  /** The most a save waits for the access lock before the folder is said failed (LOCK_WAIT_MS). */
  readonly lockWaitMs?: number
  /** How long an idle folder keeps a generation at least (ROTATE_EVERY_MS). */
  readonly rotateEveryMs?: number
  /** How soon a failed new generation is tried again (ROTATE_RETRY_MS). */
  readonly retryMs?: number
  /** How often a folder with held generations is looked at again (HELD_CHECK_MS). */
  readonly heldCheckMs?: number
  /** The commands of a folder that run now (runningCommands by default; tests give their own). */
  readonly runningCommands?: (real: string) => Promise<readonly RunningCommand[] | 'unknown'>
  /** End one command (its runner, whose job ends what it started): stopRunner by default. */
  readonly stopCommand?: (command: RunningCommand) => Promise<'stopped' | 'gone' | 'refused'>
  /** Whether a new session in a folder stops its commands of earlier generations (config.json; off by default). */
  readonly stopOlderOnNewSession?: () => Promise<boolean>
  /**
   * What to do in a folder that cannot be watched (windows-settings.json, which fieldbook.windows.unwatchedFolders
   * writes; older-commands.ts readUnwatchedSetting): renew before commands run (the default) or after each turn.
   */
  readonly unwatchedFolders?: () => Promise<UnwatchedFolders>
  /** What is at a path, not following a link (node:fs's lstat by default; tests give their own). */
  readonly kindOf?: ((path: string) => Promise<'file' | 'directory' | 'link' | undefined>) | undefined
  /** Where a link leads, for the log (node:fs's readlink by default; tests give their own). */
  readonly readLink?: ((path: string) => Promise<string>) | undefined
  /** What is in a folder, each a file, a folder or a link (not followed): a stand-in for tests. */
  readonly listFolder?: ((path: string) => Promise<readonly FolderEntry[]>) | undefined
  /** How often at most a folder's protected paths are looked through again after its watch could not tell (ms). */
  readonly protectedRecheckMs?: number | undefined
  /** Where the panel is told of commands of earlier generations, and of those stopped. */
  readonly notes?: WindowsCommandNotes
  /**
   * Watch a folder for what is moved out of it (acl-native.ts watchMoves; tests give their own). Without it (or where
   * it throws, or the watch fails), a folder's next session renews it first.
   */
  readonly watchMoves?: ((real: string, events: MoveEvents) => MoveWatch) | undefined
  /** How long a folder that stays idle stays watched (WATCH_IDLE_MS). */
  readonly watchIdleMs?: number
  /** How long after the last move out a new generation waits (MOVE_SETTLE_MS; tests give their own). */
  readonly moveSettleMs?: number
}

interface FolderState {
  /** The folder as Windows names it, links followed: what dsh lets commands write in, and what is granted. */
  readonly real: string
  /** Sessions running there now. */
  readonly running: Set<string>
  /** Its marker says ready (as this supervisor last wrote it). */
  ready: boolean
  /** A session has begun there since this supervisor started (the first gives it a new generation). */
  checked: boolean
  /** When this supervisor last gave it a new generation (ms). */
  rotatedAt: number
  /** Its next new generation, when idle. */
  timer: ReturnType<typeof setTimeout> | undefined
  /** When that timer fires (ms, by #now). */
  timerAt?: number | undefined
  /** Its next look at its held generations' commands. */
  heldTimer?: ReturnType<typeof setTimeout> | undefined
  /** Taking a held generation's entry off has failed this many times in a row (the next try waits longer). */
  releaseFailures?: number
  /** The work under way for it, one after another. */
  work: Promise<void>
  /** When its last session stopped (ms); `undefined` while one runs there. */
  idleSince?: number | undefined
  /** New generations it was given for moves out while idle since then (the second and later back off). */
  idleRenewals?: number
  /** Its watch (#watch): at most one, from its first session in this supervisor until it has been idle WATCH_IDLE_MS. */
  watch?: MoveWatch | undefined
  /** The watch's close once the folder has been idle WATCH_IDLE_MS. */
  watchTimer?: ReturnType<typeof setTimeout> | undefined
  /** How many times its watch failed or was closed (a renewal begun before one does not make it watched all along). */
  failures?: number
  /** Its doctor finding for a watch that could not be opened was logged (said once, not at every session). */
  unwatchedSaid?: boolean
  /**
   * Something was moved out of it (or its watch could not tell) that no new generation begun since covers: when the
   * first and the last were told (ms). A new generation is due: soon while idle, at the next session's start at once.
   */
  moved?: { readonly since: number; last: number; readonly what: string } | undefined
  /**
   * It was not watched for a while (no watch, one that failed, or one closed after an hour idle), so what was moved out
   * then is not known: its next session renews it first.
   */
  blind?: boolean
  /** Its watch could not be opened at all (not NTFS on this computer): fieldbook.windows.unwatchedFolders applies. */
  unwatchable?: boolean
  /** Why, and the mode doctor was last told of. */
  unwatchedWhy?: string
  unwatchedSaidMode?: UnwatchedFolders
  /** The denies given at once under protected names (#protectNow), one after another, apart from the lock all folders share. */
  denying?: Promise<void>
  /** When its protected paths were last looked through after its watch could not tell (#recheckProtected), ms. */
  protectedCheckedAt?: number
  /** What came into it with permissions of its own since its last renewal (relative paths, at most FLAGGED_MOST): looked at again once it is renewed. */
  flagged?: Set<string>
  /** Links at protected names that could not be taken off them (lower-cased paths): the folder is failed while any is. */
  stuckLinks?: Set<string>
  /** Looks again for a link made in place (#relookLater) waiting. */
  linkRelooks?: number
  /** A look through its protected paths asked for within PROTECTED_RECHECK_MS of the last, waiting for then. */
  recheckTimer?: ReturnType<typeof setTimeout> | undefined
}

/**
 * The record of the sessions seen in each folder (by root session; a new one is one not there), and of each session's
 * root (a subagent's parent's), in the state folder: kept across supervisors, so that a later turn of a session after a
 * restart is not taken for a new one, nor a subagent for a session of its own.
 */
export const SESSIONS_SEEN_NAME = 'windows-sessions.json'

/** How many sessions the record keeps for each folder (the last seen), how many folders, and how many roots. */
const SESSIONS_KEPT = 200
const SESSION_FOLDERS_KEPT = 500
const ROOTS_KEPT = 2000

/**
 * The most earlier generations a folder holds at once (one more for each new generation given while a command of the
 * one before still runs, which a command kept alive in each would grow without end). Past it, the oldest held one's
 * entry goes from the folder in the new generation's write: its commands can no longer write in the folder (said in the
 * log). The folder still gets its new generation: not giving it would leave what was moved out writable by every later
 * command (F-R4-ROTATE-1), and taking a command's access away is the safe side.
 */
export const MAX_HELD = 16

/**
 * End a command of the agent's on Windows: its runner (stage 1, the person's own process), named by its process ID and
 * creation time (so that an ID Windows gave another process since is never ended), whose job ends the second stage and
 * everything the command started with it (fieldbook-sandbox.mjs: a job that kills all in it when the runner ends). Only
 * a process whose command line is Node running Fieldbook's runner: a run file's word is not taken for it. Never waits.
 */
export async function stopRunner(command: RunningCommand): Promise<'stopped' | 'gone' | 'refused'> {
  if (command.pid === undefined || command.created === undefined) return 'refused'
  const calls = await windowsProcesses()
  if (calls?.terminate === undefined) return 'refused'
  const line = calls.commandLine(command.pid)
  if (line === undefined) return calls.startTime(command.pid) === undefined ? 'gone' : 'refused'
  if (!isRunnerCommandLine(parseWindowsCommandLine(line))) return 'refused'
  return calls.terminate(command.pid, command.created)
}

/** Whether a command line is Node running Fieldbook's Windows runner (its first stage: no `--stage2`). */
export function isRunnerCommandLine(argv: readonly string[]): boolean {
  const program = win32.basename(argv[0] ?? '').toLowerCase()
  return (program === 'node.exe' || program === 'node') && win32.basename(argv[1] ?? '').toLowerCase() === WINDOWS_RUNNER_NAME && argv[2] !== '--stage2'
}

/** What a window's forget came to: the recorded folders it was about, and what could not be taken back. */
export interface ForgetResult {
  readonly folders: readonly string[]
  readonly failed: readonly string[]
}

/** Whether one folder holds the other, or is it: by their names, as Windows compares them (no case, either slash). */
function related(one: string, other: string): boolean {
  const normal = (path: string): string => win32.normalize(path).replace(/\\+$/, '').toLowerCase()
  const [a, b] = [normal(one), normal(other)]
  return a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`)
}

/** A folder's key: the same normal form as its SID's (case, a final backslash), so that one folder is one key. */
function keyOf(folder: string): string {
  return projectWriteSid(folder)
}

export class WindowsProjectAccess {
  readonly #options: WindowsProjectAccessOptions
  readonly #folders = new Map<string, FolderState>()
  /** The work on every folder's permissions, one after another (#locked). */
  #everything: Promise<void> = Promise.resolve()
  /** Each folder dsh named, as Windows names it: one lookup, shared by a session's start and stop, in their order. */
  readonly #reals = new Map<string, Promise<string>>()
  #record: AccessRecord = EMPTY_RECORD
  #ids: Promise<{ readonly groupSid: string; readonly personSid: string; readonly accountSids?: readonly string[] }> | undefined
  /** The sandbox accounts' SIDs, as #ids said last (the watch's arrival check asks for them at once); undefined until read. */
  #accountSids: readonly string[] | undefined
  /** The sandbox group's SID as a record said it last: to take back a deny given at once to a folder Forget took meanwhile. */
  #groupSidSeen: string | undefined
  #saving: Promise<void> = Promise.resolve()
  /** The supervisor is stopping (close): no new generation is begun. */
  #closed = false
  /** Problems of the last grant or refresh, by folder: doctor's "worth a look". */
  readonly #problems = new Map<string, CheckFinding>()
  /** What doctor says of the links taken off protected names, the last LINKS_SAID_MOST of each folder's. */
  readonly #linksSaid = new Map<string, string[]>()
  /** The sessions seen in each folder, and each session's root (SESSIONS_SEEN_NAME), read when first needed. */
  #seen: Promise<{ readonly folders: Map<string, string[]>; readonly roots: Map<string, string> }> | undefined
  /** Sessions in Full access running now (not sandboxed, but a turn all the same), with their folder and root. */
  readonly #unsandboxed = new Map<string, { readonly real: string; readonly root: string }>()

  constructor(options: WindowsProjectAccessOptions) {
    this.#options = options
  }

  /**
   * Read the record, and mark every folder stale: while the supervisor was not running, anything may have changed. A
   * folder with held generations is looked at again on its timer (what the panel says, their entries taken off once no
   * command of theirs runs).
   */
  async open(): Promise<void> {
    this.#record = await readAccessRecord(accessRecordFile(this.#options.stateDir))
    for (const project of this.#record.projects) await this.#mark(project.real, 'stale').catch(() => undefined)
    for (const project of this.#record.projects) if ((project.held ?? []).length > 0) this.#watchHeld(this.#state(project.real), 0)
  }

  /**
   * A session (or subagent) began to run in a folder, as dsh gives it: look it through before its commands run. The
   * folder is taken as Windows names it (links followed), as dsh hands it to the runner, whose marker it reads. `root`:
   * the session it belongs to (a subagent's parent's), where known.
   */
  started(folder: string, sessionId: string, { root }: { readonly root?: string | undefined } = {}): Promise<void> {
    const family = root ?? sessionId
    return this.#real(folder).then(async (real) => {
      const state = this.#state(real)
      // Not idle any more: watched from now (if it was not), what its watch has told so far taken, and kept open.
      state.running.add(sessionId)
      state.idleSince = undefined
      if (state.watchTimer !== undefined) clearTimeout(state.watchTimer)
      state.watchTimer = undefined
      this.#watch(state)
      await this.#queue(state, async () => {
        // All its watch has been told until now, decided (in slices: the event loop is let go between them).
        await this.#drain(state)
        await this.#mark(real, 'pending')
        await this.#rememberRoot(sessionId, family)
        // A session not seen in this folder before, where the person asked that it stop the folder's commands of
        // earlier generations (the VS Code setting; off by default).
        const fresh = await this.#isNew(real, family)
        const stopOlder = fresh && (await this.#stopOlderSetting())
        // A new generation at the first session there since this supervisor started, and to finish one begun and not
        // finished (an older one is never given back: what was moved out before would be writable again), whatever
        // runs: a command of an earlier generation keeps its generation's entries on the folder (held) until it ends,
        // and every command started from now on has the new one alone. Later sessions keep the folder's.
        const unfinished = this.#find(real)?.pendingProjectSid !== undefined
        // Renewed first where something was moved out of it that no new generation covers yet (or its watch could not
        // tell), or it was not watched for a while: so that what was moved out before this session is never writable by
        // its commands (F-R5-ROTATE-1). Deletes and renames inside it never make it due.
        // Not renewed while another session (or a subagent) of the folder runs a turn there: its turn's state applies to
        // this one too, and the folder is renewed once that turn ends. A folder that cannot be watched is renewed here
        // only with fieldbook.windows.unwatchedFolders at renewBeforeCommands (the default); at renewAfterTurns, once
        // each turn ends instead.
        const othersRunning = state.running.size > 1 || [...this.#unsandboxed.values()].some((session) => keyOf(session.real) === keyOf(real))
        const mode = state.unwatchable === true ? await this.#unwatchedMode() : 'renewBeforeCommands'
        if (state.unwatchable === true) this.#sayUnwatched(state, mode)
        const blindDue = state.blind === true && !(state.unwatchable === true && mode === 'renewAfterTurns')
        const wanted = state.checked && (state.moved !== undefined || blindDue)
        const moved = wanted && !othersRunning
        let due = !state.checked || unfinished || moved
        if (moved && !unfinished) this.#options.log(`windows access: ${real}: renewed before this session's commands run: ${state.moved !== undefined ? state.moved.what : state.unwatchable === true ? 'it cannot be watched' : 'it was not watched for a while'}`)
        else if (wanted && !unfinished && state.checked) this.#options.log(`windows access: ${real}: not renewed now, as another session's turn runs there: renewed once it ends`)
        // The setting: commands of this generation that another session (not in a running turn) left running are made
        // an earlier generation's, to be stopped below; not while another session runs a turn here.
        if (stopOlder && !due && !(await this.#othersRunIn(state, family))) {
          const current = this.#find(real)?.generation
          const running = await this.#runningCommands(real)
          due = running !== 'unknown' && (await this.#anyStoppable(running.filter((command) => command.generation === current), family))
        }
        state.checked = true
        const covering = due ? await this.#beginCovering(state) : undefined
        let done = false
        try {
          done = await this.#prepare(folder, real, { rotate: due, after: 'ready' })
        } finally {
          // Whatever happened (a marker that could not be written too), what this renewal was to cover stays due unless it was given.
          if (covering !== undefined) await this.#endCovering(state, covering, done, 'its renewal at a session\'s start did not finish')
        }
        if (!done && due) this.#scheduleRotation(state, this.#options.retryMs ?? ROTATE_RETRY_MS)
        // Seen only once its start went through: one that failed is still new at its next turn.
        if (done) await this.#rememberSeen(real, family)
        if (done && stopOlder) await this.#stopOlder(state, (command) => this.#stoppable(command, family), { told: true })
        this.#watchHeld(state)
      })
    })
  }

  /**
   * A session in Full access began to run in a folder: nothing to prepare (its commands are not sandboxed), but its
   * turn runs, so the setting stops none of its commands and renews no folder of its from under it.
   */
  unsandboxedStarted(folder: string, sessionId: string, { root }: { readonly root?: string | undefined } = {}): Promise<void> {
    return this.#real(folder).then(async (real) => {
      this.#unsandboxed.set(sessionId, { real, root: root ?? sessionId })
      await this.#rememberRoot(sessionId, root ?? sessionId)
    })
  }

  /**
   * A session stopped there. The last one gone, the folder goes stale, and a new generation is due for it once it has
   * been idle long enough (#rotateIdle).
   */
  stopped(folder: string, sessionId: string): Promise<void> {
    this.#unsandboxed.delete(sessionId)
    return this.#real(folder).then(async (real) => {
      const state = this.#state(real)
      // A Full access session's end: what waited for its turn to end may come now.
      if (!state.running.delete(sessionId)) {
        if (state.running.size === 0) this.#scheduleRotation(state)
        return state.work
      }
      await this.#queue(state, async () => {
        // A link made at a protected name in place, with no name changed, as the session ends (review H2).
        state.denying = (state.denying ?? Promise.resolve()).then(() => this.#lookTopNames(state)).then(() => undefined, () => undefined)
        await state.denying
        if (state.running.size > 0) return
        await this.#mark(real, 'stale')
        // Idle from now: renewed soon where something was moved out during the session; watched for an hour more.
        state.idleSince = this.#now()
        state.idleRenewals = 0
        await this.#drain(state)
        // A folder that cannot be watched, at renewAfterTurns: renewed now that the turn has ended, in the background.
        if (state.unwatchable === true && state.moved === undefined && (await this.#unwatchedMode()) === 'renewAfterTurns') {
          const now = this.#now()
          state.moved = { since: now, last: now, what: 'it cannot be watched, and is renewed after each turn (fieldbook.windows.unwatchedFolders)' }
        }
        if (this.#find(real) !== undefined) this.#options.log(`windows access: ${real}: no session runs there now${state.moved !== undefined ? `: renewed soon (${state.moved.what})` : ''}`)
        this.#closeWatchLater(state)
        this.#scheduleRotation(state)
      })
    })
  }

  /**
   * Give every idle folder that is due a new generation now (#rotateIdle), as its timer would: for tests, and doctor.
   * @returns once each has had its turn.
   */
  async rotateIdle(): Promise<void> {
    await Promise.all([...this.#folders.values()].map((state) => this.#queue(state, () => this.#rotateIdle(state))))
  }

  /** Look at every folder's held generations now (#checkHeld), as their timer would: for tests. */
  async checkHeld(): Promise<void> {
    await Promise.all([...this.#folders.values()].map((state) => this.#queue(state, () => this.#checkHeld(state))))
  }

  /**
   * End a folder's commands of earlier generations (the panel's Stop): each runner, by its process ID and creation
   * time, whose job ends what the command started. `ids`: the run files the note showed (only those are ended: one
   * that started since is not); all of them without. Those of the folder's present generation are left. Waits outside
   * the folders' queue for them to be gone, then says the note again.
   * @returns what was stopped, and what could not be.
   */
  async stopOlder(folder: string, ids?: readonly string[]): Promise<StopOutcome> {
    const real = await this.#real(folder)
    const state = this.#state(real)
    const wanted = ids === undefined ? undefined : new Set(ids)
    let outcome: StopOutcome = { stopped: [], failed: [] }
    await this.#queue(state, async () => {
      outcome = await this.#stopOlder(state, (command) => wanted === undefined || wanted.has(command.file), { told: false })
    })
    for (let wait = 0; wait < 20 && outcome.stopped.length > 0; wait += 1) {
      const now = await this.#runningCommands(real)
      if (now !== 'unknown' && !now.some((command) => outcome.stopped.some((each) => each.id === command.file))) break
      await sleep(250)
    }
    await this.#queue(state, async () => this.#noteOlder(real, this.#find(real), await this.#runningCommands(real)))
    return outcome
  }

  /** The supervisor stops: no new generation is begun from now on (its timers go). */
  close(): void {
    this.#closed = true
    for (const state of this.#folders.values()) {
      if (state.timer !== undefined) clearTimeout(state.timer)
      if (state.heldTimer !== undefined) clearTimeout(state.heldTimer)
      if (state.recheckTimer !== undefined) clearTimeout(state.recheckTimer)
      state.timer = undefined
      state.heldTimer = undefined
      state.recheckTimer = undefined
      this.#unwatch(state)
    }
  }

  /** Whether a folder is watched now (its idle watch): for tests. */
  watching(folder: string): boolean {
    return this.#folders.get(keyOf(folder))?.watch !== undefined
  }

  /**
   * When an idle folder's next new generation is due, if one is: where something was moved out of it that no new
   * generation covers (or its watch could not tell), MOVE_SETTLE_MS after the last of it (MOVE_SETTLE_MOST_MS after the
   * first at most), once its session has ended; the second and later of an idle spell no sooner than ROTATE_EVERY_MS
   * after the one before, doubling (IDLE_BACKOFF_MOST). Nothing where nothing was moved out: an idle folder keeps its
   * generation (its watch says when it must not).
   */
  #idleDueAt(state: FolderState): number | undefined {
    if (state.running.size > 0 || state.idleSince === undefined) return undefined
    // Nothing moved out: only the backstop, once the generation is BACKSTOP_MS old and the folder idle a while.
    // Not where it is not watched (closed after an hour, or failed): its next session renews it first anyway.
    if (state.moved === undefined) return Number.isFinite(state.rotatedAt) && state.blind !== true ? Math.max(state.idleSince + BACKSTOP_IDLE_MS, state.rotatedAt + BACKSTOP_MS) : undefined
    const settle = this.#options.moveSettleMs ?? MOVE_SETTLE_MS
    const renewals = state.idleRenewals ?? 0
    const settled = Math.min(state.moved.last + settle, state.moved.since + Math.max(settle, MOVE_SETTLE_MOST_MS))
    const gap = renewals === 0 ? 0 : (this.#options.rotateEveryMs ?? ROTATE_EVERY_MS) * Math.min(IDLE_BACKOFF_MOST, 2 ** (renewals - 1))
    return Math.max(state.idleSince, settled, state.rotatedAt + gap)
  }

  /** When the folder's next new generation is tried: when it is due (#idleDueAt), or `delayMs` from now. */
  #scheduleRotation(state: FolderState, delayMs?: number): void {
    if (this.#closed) return
    const at = delayMs === undefined ? this.#idleDueAt(state) : this.#now() + delayMs
    if (at === undefined) return
    // One timer: a sooner one (a move out while the backstop's waits) takes the place of a later one.
    if (state.timer !== undefined) {
      if ((state.timerAt ?? Number.NEGATIVE_INFINITY) <= at) return
      clearTimeout(state.timer)
    }
    const delay = Math.max(0, at - this.#now())
    state.timerAt = at
    state.timer = setTimeout(() => {
      state.timer = undefined
      state.timerAt = undefined
      void this.#queue(state, () => this.#rotateIdle(state))
    }, delay)
    state.timer.unref?.()
  }

  /**
   * A new generation for an idle folder (F-R3-SEC3-1, F-R5-ROTATE-1): no session runs there, and something was moved
   * out of it that no new generation covers, its moves settled (#idleDueAt). Marked pending first, so that a command
   * that starts meanwhile waits (and one whose run file came first is seen, and its generation held); stale again
   * after. A command of the folder that still runs does not keep it from being given: its generation's entries stay on
   * the folder (held) until it ends, and no command started from now on has its SID. Not due: its held generations are
   * looked at (#checkHeld). Only a folder still recorded: one another process took out meanwhile (Forget, uninstall) is
   * not granted anew with no session asking.
   */
  async #rotateIdle(state: FolderState): Promise<void> {
    if (this.#closed || this.#options.stopped?.() === true || state.running.size > 0) return
    // Nor during a turn in Full access there (its end schedules it again: stopped).
    if ([...this.#unsandboxed.values()].some((session) => keyOf(session.real) === keyOf(state.real))) return
    // What its watch has told so far, taken first.
    await this.#drain(state)
    const at = this.#idleDueAt(state)
    if (at === undefined || this.#now() < at) {
      await this.#checkHeld(state)
      this.#scheduleRotation(state)
      return
    }
    const record = this.#find(state.real)
    if (record === undefined) {
      this.#unwatch(state)
      return
    }
    const covering = await this.#beginCovering(state)
    let done = false
    try {
      await this.#mark(state.real, 'pending')
      // A new generation that fails (a write refused, the lock not had) is tried again, and the folder is not ready
      // meanwhile: its record says it was begun (pendingProjectSid), which the next session finishes first.
      done = await this.#prepare(record.folder, state.real, { rotate: true, after: 'stale', recorded: true })
    } finally {
      // A marker that could not be written, or anything thrown: what was due stays due, and is tried again.
      await this.#endCovering(state, covering, done, 'its renewal did not finish')
      if (!done) this.#scheduleRotation(state, this.#options.retryMs ?? ROTATE_RETRY_MS)
    }
    if (done) {
      state.idleRenewals = (state.idleRenewals ?? 0) + 1
      this.#scheduleRotation(state)
    }
    this.#watchHeld(state)
  }

  /**
   * A new generation begins: what its watch has told so far is taken, and what is due for it (moves out until now) is
   * what this one covers; from now the watch looks at what leaves again (what leaves while Windows carries the new SID
   * down may have the new one: the next renewal's).
   */
  async #beginCovering(state: FolderState): Promise<{ readonly covering: FolderState['moved']; readonly failures: number; readonly watched: boolean }> {
    // What waits to be looked for again left before this renewal begins: covered by it (and due again if it is not
    // given: #endCovering), so not waited for again.
    await this.#drain(state, 'covered')
    const token = { covering: state.moved, failures: state.failures ?? 0, watched: state.watch !== undefined }
    state.moved = undefined
    return token
  }

  /**
   * The new generation begun with `token` ended: given, what it covered is done (and, where the folder was watched all
   * along, what went unseen before); not given, it is due again. Moves out told of since stay due either way.
   */
  async #endCovering(state: FolderState, token: { readonly covering: FolderState['moved']; readonly failures: number; readonly watched: boolean }, done: boolean, why: string): Promise<void> {
    // What left during the renewal and waits to be looked for again is decided by the watch's timer (the next one's).
    await this.#drain(state, 'leave').catch(() => undefined)
    if (!done) {
      if (state.moved === undefined) {
        const now = this.#now()
        state.moved = token.covering ?? { since: now, last: now, what: why }
      }
      return
    }
    if (token.watched && state.watch !== undefined && (state.failures ?? 0) === token.failures) state.blind = false
    // What came in with permissions of its own before it: looked at again, now that the renewal had its go at it.
    if (state.flagged !== undefined) {
      const run = (state.denying ?? Promise.resolve()).then(() => this.#recheckFlagged(state))
      state.denying = run.catch(() => undefined)
    }
  }

  /**
   * Watch a recorded folder (or one about to be granted) for what is moved out of it, from its first session in this
   * supervisor on (at most one watch for it). Where it cannot be watched, its next session renews it first (blind),
   * and doctor says why.
   * @returns whether it is watched now.
   */
  #watch(state: FolderState): boolean {
    if (state.watch !== undefined) return true
    if (this.#closed) return false
    state.blind = true
    const open = this.#options.watchMoves
    if (open === undefined) return false
    // The sandbox accounts read now, not only at the folder's next grant: until then, arrivals cannot be told.
    if (this.#accountSids === undefined) {
      this.#ids ??= this.#options.ids()
      this.#ids.then((ids) => (this.#accountSids ??= ids.accountSids ?? []), () => undefined)
    }
    try {
      state.watch = open(state.real, {
        moved: (path, why) => this.#moved(state, path, `${path.slice(0, 200)} was moved out of it${why === undefined ? '' : ` (${why.slice(0, 300)})`}`),
        arrived: (path, protectedHere) => {
          this.#moved(state, path, `${path.slice(0, 200)} came into it with permissions of its own (moved in from elsewhere)`)
          // Into a recorded project inside this one: that one is due too (what Windows carries down from here stops at
          // its folder where its permissions were rewritten, so only its own renewal puts the thing right).
          const inner = this.#innermost(win32.join(state.real, path), state.real)
          if (inner !== undefined) this.#moved(this.#state(inner.real), path, `${path.slice(0, 200)} came into it from the folder around it with permissions of its own`)
          state.flagged ??= new Set()
          if (state.flagged.size < FLAGGED_MOST) state.flagged.add(path)
          // Under a protected name (an editor's save by rename of .envrc, a file moved into .git\hooks): its deny now.
          if (protectedHere === true) this.#protectNow(state, path)
        },
        unknown: (why) => {
          this.#moved(state, undefined, why)
          // What came under a protected name may have gone unseen: those paths looked through again now.
          this.#recheckProtected(state)
        },
        // What left and could not be decided when looked for again: moved out; nothing came in unseen, so the
        // protected paths are not looked through again for it.
        undecided: (why) => this.#moved(state, undefined, why),
        failed: (why) => this.#watchFailed(state, why),
        // Only what comes under a protected name looked at while a renewal is due and none runs (one begun takes what
        // is due: #beginCovering): its deny is given at once all the same.
        wanted: () => state.moved === undefined,
        // What a thing in it may inherit now: the folder's generation's SID, the one being given (while Windows carries
        // it down, what is made meanwhile may have either), those held for older commands, and, where the folder's own
        // permissions were not rewritten (it inherits from the folder around it), those of the recorded project it is
        // in; the sandbox accounts (an entry for one lets its commands write) and the person; and each recorded project
        // inside this one, with what a thing in it may inherit there. Not known yet (the accounts not read since the
        // supervisor started, the folder not recorded): undefined, which the watch takes as "cannot tell".
        expected: () => {
          const record = this.#find(state.real)
          if (record === undefined || this.#accountSids === undefined) return undefined
          const nested = this.#record.projects.filter((project) => keyOf(project.real) !== keyOf(state.real) && insideFolder(state.real, project.real)).map((project) => ({ root: project.real, projectSids: this.#inheritable(project) }))
          return { projectSids: this.#inheritable(record), groupSid: record.ids.groupSid, accountSids: this.#accountSids, personSid: record.ids.personSid, nested }
        },
        protectedName: protectedInProject,
      })
      state.unwatchedSaid = false
      state.unwatchable = false
      if (this.#problems.delete(`${keyOf(state.real)}:watch`)) this.#options.onFindings?.(this.findings())
      return true
    } catch (error) {
      if (state.unwatchedSaid !== true) this.#options.log(`windows access: ${state.real}: could not be watched for what is moved out of it (${messageOf(error)}): fieldbook.windows.unwatchedFolders says when it is renewed`)
      state.unwatchedSaid = true
      state.unwatchable = true
      state.unwatchedWhy = messageOf(error)
      return false
    }
  }

  /**
   * All the folder's watch has been told, decided (MoveWatch.drain: in slices), errors said by the watch itself; what
   * waits to be looked for again as `mode` says (move-watch.ts DrainRelooks). Waited for (the default: RELOOK_MS at
   * most), anything still undecided after (an object that left, not yet looked for again) counts as moved out: no
   * session's commands start on what left before the drain and is not decided.
   */
  async #drain(state: FolderState, mode: DrainRelooks = 'wait'): Promise<void> {
    const watch = state.watch
    if (watch === undefined) return
    try {
      if (watch.drain !== undefined) await watch.drain(mode)
      else watch.check()
    } catch {
      // The watch says itself when it fails.
    }
    const undecided = mode === 'wait' && state.watch === watch ? (watch.undecided ?? 0) : 0
    if (undecided > 0) this.#moved(state, undefined, `${String(undecided)} ${undecided === 1 ? 'file or folder' : 'files or folders'} that left it or came into it could not be looked at again in time`)
  }

  /** The person's choice for folders that cannot be watched; the default where it cannot be read. */
  async #unwatchedMode(): Promise<UnwatchedFolders> {
    try {
      return (await this.#options.unwatchedFolders?.()) ?? 'renewBeforeCommands'
    } catch {
      return 'renewBeforeCommands'
    }
  }

  /** Doctor's finding for a folder that cannot be watched, saying the mode in force (said again when it changes). */
  #sayUnwatched(state: FolderState, mode: UnwatchedFolders): void {
    if (state.unwatchedSaidMode === mode && this.#problems.has(`${keyOf(state.real)}:watch`)) return
    state.unwatchedSaidMode = mode
    this.#problems.set(`${keyOf(state.real)}:watch`, { code: WINDOWS_ACCESS_CODES.unwatched, message: windowsAccessMessage(mode === 'renewAfterTurns' ? 'unwatchedAfterTurns' : 'unwatched', { folder: state.real, detail: state.unwatchedWhy ?? 'not NTFS' }), warning: true })
    this.#options.onFindings?.(this.findings())
  }

  /**
   * The SIDs what is in a recorded project may inherit there: its generation's, the one being given, those held; and,
   * where Fieldbook did not rewrite its folder's permissions (rootBefore: rewritten folders inherit nothing), what the
   * recorded project around it gives (a project inside another inherits that one's entries as well as its own).
   */
  #inheritable(project: ProjectRecord, depth = 0): string[] {
    const own = [project.ids.projectSid, ...(project.pendingProjectSid === undefined ? [] : [project.pendingProjectSid]), ...(project.held ?? []).map((entry) => entry.sid)]
    if (project.rootBefore !== undefined || depth > 16) return own
    const outer = this.#innermost(project.real, undefined, project.real)
    return outer === undefined ? own : [...own, ...this.#inheritable(outer, depth + 1)]
  }

  /** The deepest recorded project that holds `path`, other than `except` (and, given `within`, inside it but not it). */
  #innermost(path: string, within: string | undefined, except?: string): ProjectRecord | undefined {
    return this.#record.projects
      .filter((project) => (except === undefined || keyOf(project.real) !== keyOf(except)) && (within === undefined || (keyOf(project.real) !== keyOf(within) && insideFolder(within, project.real))) && insideFolder(project.real, path))
      .sort((a, b) => b.real.length - a.real.length)[0]
  }

  /**
   * An object came under a protected name with permissions other than the folder gives, or could not be looked at
   * there: its deny now. Not behind the lock all folders share (#everything, which another folder's renewal may hold
   * for minutes): the deny is one path's entry added (addToPath reads and writes that path alone, never through a
   * link, and carries no allow anywhere), and its record is saved through #commit, which has a lock of its own and
   * changes the record as kept then. Against the same folder's renewal it is safe: a renewal's settleObjects writes an
   * object only while its own entries are still as it read them (so it leaves one that got the deny meanwhile for the
   * next), and what Windows carries down from the folder leaves an explicit entry as it is. But what a renewal saves of
   * the record may be what it read before this deny was recorded, and Forget may run meanwhile: so the same is done
   * once more in the folder's turn of the lock (#protectArrival `again`), which records it again, or takes the deny
   * back where the folder is no longer recorded.
   */
  #protectNow(state: FolderState, relative: string): void {
    const now = (state.denying ?? Promise.resolve()).then(() => this.#protectArrival(state, relative, false))
    state.denying = now.catch(() => undefined)
    void now.catch(() => undefined).then(() => this.#queue(state, () => this.#protectArrival(state, relative, true)))
  }

  /**
   * That path's deny given to it (a project file moved into .git\hooks, .envrc saved by an editor's rename), recorded
   * first (taken back at Forget), through the folder (never through a link); a folder's contents too (#denyInside). The
   * renewal it made due follows too. `again`: in the folder's turn of the lock, after #protectNow.
   */
  async #protectArrival(state: FolderState, relative: string, again: boolean): Promise<void> {
    const path = win32.join(state.real, relative)
    const record = this.#find(state.real)
    if (record === undefined) {
      // Forgotten meanwhile: a deny given at once is taken back (nothing records it any more).
      const group = this.#groupSidSeen
      if (again && group !== undefined) {
        const given = [...protectedAces({ path, kind: 'git', directory: true }, group), ...protectedAces({ path, kind: 'git', directory: false }, group)]
        await removeFromPath(this.#options.backend, path, given.map((entry) => entry.raw), [], undefined, { root: state.real }).catch(() => 0)
      }
      return
    }
    this.#groupSidSeen = record.ids.groupSid
    // A link at that name (F-R7-ARRIVAL-1) is taken off it; anything else gets the deny.
    const named = await this.#offProtectedName(state, path, 'arrived')
    if (named === 'gone' || (named !== undefined && named.look.link)) return
    const kind = named !== undefined ? (named.look.directory ? 'directory' : 'file') : await (this.#options.kindOf ?? defaultKindOf)(path).catch(() => undefined)
    if (kind === undefined || kind === 'link') return
    try {
      await this.#denyPath(state, path, kind === 'directory')
      // A folder a command made there may be made a junction in place later, through a handle it keeps (review H2).
      if (kind === 'directory' && !again) this.#relookLater(state, path)
      const inside = kind === 'directory' ? await this.#denyInside(state, path) : { denied: 0, more: false }
      if (!again) this.#options.log(`windows access: ${state.real}: ${relative.slice(0, 200)} came under a protected name: denied to the sandbox now${inside.denied > 0 ? ` (and ${String(inside.denied)} things in it with permissions of their own)` : ''}${inside.more ? `; more than ${String(DENY_INSIDE_MOST)} things in it, the rest left to the renewal` : ''}`)
    } catch (error) {
      this.#options.log(`windows access: ${state.real}: ${relative.slice(0, 200)} came under a protected name and could not be denied ${again ? 'on a second try' : 'now'} (${messageOf(error)}): commands may write it until the folder is renewed`)
    }
  }

  /** A protected path's deny written to one path (recorded first, through #commit), never through a link. */
  async #denyPath(state: FolderState, path: string, directory: boolean): Promise<void> {
    const record = this.#find(state.real)
    if (record === undefined) return
    const aces = protectedAces({ path, kind: 'git', directory }, record.ids.groupSid)
    const planned = aces.map((entry) => entry.raw)
    await this.#commit((latest) => {
      const now = latest.projects.find((project) => keyOf(project.real) === keyOf(state.real))
      if (now === undefined) return latest
      const kept = now.protected.find((entry) => entry.path.toLowerCase() === path.toLowerCase())
      if (kept !== undefined && planned.every((text) => kept.added.includes(text))) return latest
      const protectedNow = [...now.protected.filter((entry) => entry !== kept), { path, added: [...new Set([...(kept?.added ?? []), ...planned])] }]
      return withProject(latest, { ...now, protected: protectedNow })
    })
    await addToPath(this.#options.backend, path, aces, undefined, { root: state.real })
  }

  /**
   * A link (a junction, a symbolic link: a name-surrogate reparse point) at a protected name, or in a protected folder
   * (F-R7-ARRIVAL-1). A deny on the link does not stop a command going through it to what it leads to (Windows checks
   * no right of the link on the way), and what it leads to has none of the protected name's deny: so the link must not
   * stay at that name. Looked at by AclBackend.linkAt (the folders on the way held, the name itself opened, never
   * followed), and, through the same handle:
   * - one a command made (owned by a sandbox account, a logon session, Everyone, a project's SID, a restricted SID, or
   *   an owner that cannot be read) is removed: the link itself, never what it leads to;
   * - one anyone else owns (the person, or another account) is kept only where it is the very link kept before (its
   *   identity recorded at an earlier session start), or where this is the folder's first grant (it was there before
   *   Fieldbook, and before any command of the folder ran), or where it is inside a `.git` (whose deny it has: no
   *   command can make anything there), on arrival; anywhere else it is renamed aside in the same folder
   *   (`<name>.fieldbook-quarantine-<time>-<random>`, as the guard against planted repositories does): a command can
   *   rename a link of the person's (a pnpm junction, say) to that name, and its owner says nothing of who put it there
   *   (review F-R7-LINK-1). One kept has the deny on the link itself (so that no command can change where it leads,
   *   rename it or remove it), and doctor names it: what it leads to is not protected.
   * Each said in the log and in doctor. One that cannot be removed or renamed (a command holds it open without sharing
   * its removal, or keeps Fieldbook out of it), or not even looked at, is #linkStuck's.
   * @returns what was there (and done); `gone`; or undefined where the backend cannot look (a test's stand-in), or what
   * is there could not be looked at and is no link (the caller gives it its deny as before).
   */
  async #offProtectedName(state: FolderState, path: string, how: LinkFound): Promise<{ readonly look: NameLook; readonly done: 'removed' | 'aside' | 'kept' | 'failed' } | 'gone' | undefined> {
    const backend = this.#options.backend
    if (backend.linkAt === undefined) return undefined
    const record = this.#find(state.real)
    if (record === undefined) return 'gone'
    const relative = path.slice(state.real.replace(/[\\/]+$/, '').length + 1)
    let target: string | undefined
    let decided: 'remove' | 'aside' | 'keep' = 'keep'
    let looked = false
    let aside = ''
    const decide = async (found: NameLook): Promise<'remove' | 'keep' | { readonly aside: string }> => {
      looked = true
      // Where it leads, for the log and doctor only (read by its path: what it says is never acted on; the command chose
      // it, so it is shown cut short, without control or direction characters).
      target = await (this.#options.readLink ?? readlink)(path).then(shownTarget, () => undefined)
      if (madeByCommand(found.owner, this.#accountSids ?? [])) return (decided = 'remove')
      const kept = record.protected.find((entry) => entry.link === true && entry.path.toLowerCase() === path.toLowerCase())
      if (kept !== undefined && kept.identity !== undefined && kept.identity === found.identity) return (decided = 'keep')
      if (how === 'firstGrant' || (how === 'arrived' && insideGit(relative))) return (decided = 'keep')
      decided = 'aside'
      aside = quarantineName(new Date(this.#now()), win32.basename(path))
      return { aside }
    }
    const attempt = async (): Promise<{ readonly look: NameLook; readonly done: 'removed' | 'aside' | 'kept' } | 'gone'> => {
      const outcome = await backend.linkAt?.(path, state.real, decide)
      // Gone, no link, or taken off: not stuck (any more).
      state.stuckLinks?.delete(path.toLowerCase())
      if (outcome === undefined || outcome === 'gone') return 'gone'
      if (!outcome.found.link) return { look: outcome.found, done: outcome.done }
      this.#problems.delete(`${keyOf(state.real)}:link:${path.toLowerCase()}`)
      const leads = target === undefined ? '' : ` (to ${target})`
      if (outcome.done === 'removed') this.#saidLink(state, `${relative}${leads}: a link a command made, removed`, `the agent's commands made ${relative} a link${leads}; Fieldbook removed the link (not what it led to): what a link at a protected name leads to is not protected from the agent's commands. What a command wrote through it before then is where the link led`)
      else if (outcome.done === 'aside') this.#saidLink(state, `${relative}${leads}: a link not made by a command, not the one kept before, moved aside to ${aside}`, `${relative}${leads} became a link the agent's commands did not make while they could run there (a command can rename a link of yours to that name), so Fieldbook moved it aside to ${aside}: what a link at a protected name leads to is not protected from the agent's commands. Fieldbook keeps a link at a protected name only where it was there when Fieldbook first prepared the folder: to keep one of yours, Forget the folder and put it back before the agent next works there`)
      return { look: outcome.found, done: outcome.done }
    }
    // Once one of the folder's links is stuck (its commands stopped, its marker failed), the rest are tried once each:
    // a folder of links held open keeps the folder's denies waiting no longer than that (review, low 10).
    const tries = (state.stuckLinks?.size ?? 0) > 0 ? 1 : LINK_TRIES
    let lastError: unknown
    for (let each = 0; each < tries; each += 1) {
      try {
        return await attempt()
      } catch (error) {
        lastError = error
        if (looked && decided === 'keep') break
        if (each + 1 < tries) await sleep(LINK_RETRY_MS)
      }
    }
    if (looked && decided === 'keep') return 'gone'
    if (!looked) {
      // Not even looked at (the folders on the way, or the name, could not be opened). What Node says it is decides:
      // no link, the caller goes on as before; a link, or what cannot be told, is stuck (fail safe: review M3).
      const kind = await (this.#options.kindOf ?? defaultKindOf)(path).then((found) => found ?? 'gone', (error: unknown) => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown'))
      if (kind === 'gone') return 'gone'
      if (kind === 'file' || kind === 'directory') {
        this.#options.log(`windows access: ${state.real}: ${relative.slice(0, 200)} under a protected name could not be looked at for a link (${messageOf(lastError)}); Node says it is a ${kind}`)
        return undefined
      }
    }
    const again = await this.#linkStuck(state, path, relative, messageOf(lastError), async () => {
      try {
        return await attempt()
      } catch {
        return undefined
      }
    })
    return again ?? { look: { link: true, directory: false }, done: 'failed' }
  }

  /**
   * A link at a protected name that could not be taken off it (or looked at): the folder's marker says failed (no new
   * command runs there), every command of the folder (every generation's: they share the folder) is stopped, and the
   * link is tried once more, as a command holding it open no longer does (review M4). Where the folder's running
   * commands cannot be told, none can be stopped: the folder stays failed, said so, and the link is tried again on a
   * timer. The folder stays failed until a session's start takes the link off (#linksAtGrant); a renewal that ends
   * meanwhile does not mark it ready (stuckLinks).
   * @returns what the try after stopping did, or undefined where it failed too.
   */
  async #linkStuck(state: FolderState, path: string, relative: string, why: string, again: () => Promise<{ readonly look: NameLook; readonly done: 'removed' | 'aside' | 'kept' } | 'gone' | undefined>): Promise<{ readonly look: NameLook; readonly done: 'removed' | 'aside' | 'kept' } | 'gone' | undefined> {
    state.stuckLinks ??= new Set()
    const first = state.stuckLinks.size === 0
    state.stuckLinks.add(path.toLowerCase())
    const message = windowsAccessMessage('incomplete', { folder: state.real, detail: `${relative} is a link at a protected name (what it leads to has none of that name's protection), and Fieldbook could not take it off that name (${why}). Fieldbook stopped the agent's commands in the folder, and none runs there until it can; a program may be holding the link open (Task Manager, or restarting Windows, ends it)` })
    this.#problems.set(`${keyOf(state.real)}:link:${path.toLowerCase()}`, { code: WINDOWS_ACCESS_CODES.link, message, warning: true })
    this.#options.onFindings?.(this.findings())
    this.#options.log(`windows access: ${state.real}: ${relative.slice(0, 200)} is a link at a protected name that could not be taken off it (${why}): the folder's commands stopped, and none runs there until it can be`)
    await this.#mark(state.real, { failed: message }).catch(() => undefined)
    if (first) {
      let running = await this.#runningCommands(state.real)
      for (let wait = 0; running === 'unknown' && wait < 3; wait += 1) {
        await sleep(500)
        running = await this.#runningCommands(state.real)
      }
      if (running === 'unknown') {
        this.#options.log(`windows access: ${state.real}: the folder's running commands could not be told, so none was stopped: the folder stays failed, and the link is tried again in ${String(LINK_STUCK_RETRY_MS / 1000)} s`)
        const timer = setTimeout(() => {
          if (this.#closed) return
          state.denying = (state.denying ?? Promise.resolve()).then(() => this.#offProtectedName(state, path, 'arrived')).then(() => undefined, () => undefined)
        }, LINK_STUCK_RETRY_MS)
        timer.unref?.()
        return undefined
      }
      for (const command of running) await (this.#options.stopCommand ?? stopRunner)(command).catch(() => 'refused' as const)
    }
    const outcome = await again()
    if (outcome !== undefined && outcome !== 'gone') this.#options.log(`windows access: ${state.real}: ${relative.slice(0, 200)} taken off its protected name once the folder's commands were stopped`)
    if (outcome === 'gone') state.stuckLinks.delete(path.toLowerCase())
    return outcome
  }

  /** A link taken off a protected name: said in the log, and in doctor (the last few of the folder's). */
  #saidLink(state: FolderState, line: string, finding: string): void {
    this.#options.log(`windows access: ${state.real}: ${line.slice(0, 400)}`)
    const key = `${keyOf(state.real)}:links`
    const said = [...(this.#linksSaid.get(key) ?? []), finding].slice(-LINKS_SAID_MOST)
    this.#linksSaid.set(key, said)
    this.#problems.set(key, { code: WINDOWS_ACCESS_CODES.link, message: `In ${state.real}: ${said.join('. ')}.`, warning: true })
    this.#options.onFindings?.(this.findings())
  }

  /**
   * As a session starts (and at a renewal or a held generation's release, which look through the folder the same way),
   * the links the folder's look found at protected names (ProjectScan.links): each taken off its name or kept
   * (#offProtectedName: `firstGrant` at the folder's first grant, `grant` after); those kept given the deny on the link
   * itself, as protected paths of their own (ProtectedPath.link), and said in doctor. One that could not be taken off
   * (or looked at) is in `stuck`: the folder's commands do not run.
   */
  async #linksAtGrant(state: FolderState, found: ProjectScan, stuck: string[], how: LinkFound): Promise<ProjectScan> {
    const kept: ProtectedPath[] = []
    // And those stuck before that the look did not find as links (now gone, or no link): looked at again, to be let go.
    const listed = new Set((found.links ?? []).map((link) => link.path.toLowerCase()))
    const before = [...(state.stuckLinks ?? [])].filter((path) => !listed.has(path)).map((path) => ({ path: win32.join(state.real, path.slice(state.real.length + 1)), kind: 'top' as const, directory: false }))
    for (const link of [...(found.links ?? []), ...before]) {
      const named = await this.#offProtectedName(state, link.path, how)
      if (named === undefined || named === 'gone') continue
      if (named.done === 'failed') stuck.push(`${link.path}: a link at a protected name that could not be taken off it`)
      else if (named.look.link && named.done === 'kept') kept.push({ path: link.path, kind: link.kind, directory: false, link: true, ...(named.look.identity === undefined ? {} : { identity: named.look.identity }) })
    }
    const key = `${keyOf(state.real)}:keptLinks`
    if (kept.length === 0) this.#problems.delete(key)
    else {
      const one = kept.length === 1
      const names = kept.slice(0, 5).map((entry) => entry.path.slice(state.real.length + 1)).join(', ') + (kept.length > 5 ? `, and ${String(kept.length - 5)} more` : '')
      this.#problems.set(key, { code: WINDOWS_ACCESS_CODES.link, message: `In ${state.real}, ${names} ${one ? 'is a link' : 'are links'} at a protected name that ${one ? 'was' : 'were'} there when Fieldbook first prepared the folder, before any of the agent's commands ran there. Fieldbook keeps the agent's commands from changing, renaming or removing ${one ? 'it' : 'them'}, but not what ${one ? 'it leads' : 'they lead'} to: where that is in the project, or anywhere else the agent's commands may write, they can change what your tools read there (a git hook, an editor's settings). Make ${one ? 'it a real folder or file' : 'them real folders or files'} if that matters.`, warning: true })
    }
    this.#options.onFindings?.(this.findings())
    return kept.length === 0 ? found : { ...found, paths: [...found.paths, ...kept] }
  }

  /**
   * A protected name looked at again for a link, later (PROTECTED_RELOOK_MS after its deny): a folder a command made
   * there and still holds open can be made a junction in place, with no name changed, so no arrival is told; the watch's
   * attribute notes tell most such changes, and this, and each session's start and end (#lookTopNames), the rest (review
   * H2). At most LINK_RELOOKS_MOST waiting for each folder.
   */
  #relookLater(state: FolderState, path: string): void {
    if ((state.linkRelooks ?? 0) >= LINK_RELOOKS_MOST) return
    for (const ms of PROTECTED_RELOOK_MS) {
      state.linkRelooks = (state.linkRelooks ?? 0) + 1
      const timer = setTimeout(() => {
        state.linkRelooks = Math.max(0, (state.linkRelooks ?? 1) - 1)
        if (this.#closed) return
        state.denying = (state.denying ?? Promise.resolve()).then(() => this.#offProtectedName(state, path, 'arrived')).then(() => undefined, () => undefined)
      }, ms)
      timer.unref?.()
    }
  }

  /**
   * The protected names at the top of the folder, and its recorded `.git`s, looked at for a link (as a session ends:
   * one made in place, with no name changed, review H2): a handful of names, each opened once.
   */
  async #lookTopNames(state: FolderState): Promise<void> {
    const record = this.#find(state.real)
    if (record === undefined || this.#options.backend.linkAt === undefined) return
    const list = this.#options.listFolder ?? defaultListFolder
    const paths = new Map<string, string>()
    for (const entry of await list(state.real).catch(() => [])) if (isProtectedAtTop(entry.name)) paths.set(win32.join(state.real, entry.name).toLowerCase(), win32.join(state.real, entry.name))
    for (const entry of record.protected) if (win32.basename(entry.path).toUpperCase() === '.GIT') paths.set(entry.path.toLowerCase(), entry.path)
    for (const path of paths.values()) await this.#offProtectedName(state, path, 'arrived').catch(() => undefined)
  }

  /**
   * What is in a folder under a protected name that its deny, carried down, does not hold off: a thing with entries of
   * its own that let a command write before the inherited deny, or a protected DACL that inherits nothing
   * (deniedBeforeWrites). Each given the deny of its own; links are neither followed nor changed. At most
   * DENY_INSIDE_MOST things looked at (`more`: the rest left to the renewal, and said).
   */
  async #denyInside(state: FolderState, folder: string, budget = { left: DENY_INSIDE_MOST }, how: LinkFound = 'arrived'): Promise<{ denied: number; more: boolean }> {
    const record = this.#find(state.real)
    if (record === undefined) return { denied: 0, more: false }
    let denied = 0
    let more = false
    let stuckHere = 0
    const list = this.#options.listFolder ?? defaultListFolder
    const walk = async (dir: string): Promise<void> => {
      const entries = await list(dir).catch(() => [])
      for (const entry of entries) {
        if (budget.left <= 0) {
          more = true
          return
        }
        budget.left -= 1
        const path = win32.join(dir, entry.name)
        let kind = entry.kind
        if (kind === 'link') {
          // A link in what came under a protected name: taken off its name (never followed). Node calls every reparse
          // point a link: one that leads nowhere else (a cloud file's placeholder) is denied as what it is. Past
          // STUCK_IN_WALK links that could not be taken off, the rest are left to the next session's start (the folder
          // is failed until then anyway).
          if (stuckHere >= STUCK_IN_WALK) continue
          const named = await this.#offProtectedName(state, path, how)
          if (named !== undefined && named !== 'gone' && named.done === 'failed') stuckHere += 1
          if (named === undefined || named === 'gone' || named.look.link) continue
          kind = named.look.directory ? 'directory' : 'file'
        }
        try {
          const { security, owner } = await readSecurityOf(this.#options.backend, path, state.real)
          if (!deniedBeforeWrites(security, { groupSid: record.ids.groupSid, personSid: record.ids.personSid, owner, accountSids: this.#accountSids ?? [] })) {
            await this.#denyPath(state, path, kind === 'directory')
            denied += 1
          }
        } catch {
          // Gone, or not to be read: the renewal due covers what inherits; what does not is said after it.
        }
        if (kind === 'directory') await walk(path)
      }
    }
    await walk(folder)
    return { denied, more }
  }

  /**
   * Its watch could not tell what came (Windows' notes overflowed, a budget spent): what came under a protected name
   * may have gone unseen, without its deny. So the folder's protected paths are looked through again now (at most once
   * every PROTECTED_RECHECK_MS), apart from the lock all folders share as #protectNow is: each protected name at the
   * top of the folder, whole; and in each .git (the top one, and those recorded) the folder itself, what is directly in
   * it, and its hooks and info folders whole (what git runs, or reads settings from; not its objects, refs or logs);
   * what lacks its deny gets it. At most DENY_INSIDE_MOST things in all.
   */
  #recheckProtected(state: FolderState): void {
    const started = this.#now()
    const cooldown = this.#options.protectedRecheckMs ?? PROTECTED_RECHECK_MS
    if (state.protectedCheckedAt !== undefined && started - state.protectedCheckedAt < cooldown) {
      // Asked again within the cooldown (a second flood): one look waits for its end, never dropped (review M6,
      // F-R7-LINK-2), whatever more is asked meanwhile.
      if (state.recheckTimer === undefined && !this.#closed) {
        state.recheckTimer = setTimeout(() => {
          state.recheckTimer = undefined
          if (!this.#closed && this.#find(state.real) !== undefined) this.#recheckProtected(state)
        }, Math.max(0, state.protectedCheckedAt + cooldown - started))
        state.recheckTimer.unref?.()
      }
      return
    }
    state.protectedCheckedAt = started
    const run = (state.denying ?? Promise.resolve()).then(async () => {
      const record = this.#find(state.real)
      if (record === undefined) return
      const list = this.#options.listFolder ?? defaultListFolder
      const budget = { left: DENY_INSIDE_MOST }
      let denied = 0
      let more = false
      const look = async (path: string, kind: 'file' | 'directory', whole: boolean): Promise<void> => {
        if (budget.left <= 0) {
          more = true
          return
        }
        budget.left -= 1
        try {
          const { security, owner } = await readSecurityOf(this.#options.backend, path, state.real)
          if (!deniedBeforeWrites(security, { groupSid: record.ids.groupSid, personSid: record.ids.personSid, owner, accountSids: this.#accountSids ?? [] })) {
            await this.#denyPath(state, path, kind === 'directory')
            denied += 1
          }
        } catch {
          return
        }
        if (kind !== 'directory') return
        if (whole) {
          const inside = await this.#denyInside(state, path, budget)
          denied += inside.denied
          more ||= inside.more
          return
        }
        // A .git: what is directly in it, and its hooks and info folders whole. A link in it that a command made is
        // removed; one the person made there (a hooks folder kept elsewhere) has the .git's deny already.
        for (const entry of await list(path).catch(() => [])) {
          const upper = entry.name.toUpperCase()
          if (entry.kind === 'link') {
            const named = await this.#offProtectedName(state, win32.join(path, entry.name), 'arrived')
            if (named === undefined || named === 'gone' || named.look.link) continue
            await look(win32.join(path, entry.name), named.look.directory ? 'directory' : 'file', true)
            continue
          }
          if (entry.kind === 'directory' && upper !== 'HOOKS' && upper !== 'INFO') continue
          await look(win32.join(path, entry.name), entry.kind, true)
        }
      }
      /** A protected name that is (or Node takes for) a link: taken off its name, or looked at as what it is. */
      const linkAt = async (path: string, whole: boolean): Promise<void> => {
        const named = await this.#offProtectedName(state, path, 'arrived')
        if (named === undefined || named === 'gone' || named.look.link) return
        await look(path, named.look.directory ? 'directory' : 'file', whole)
      }
      for (const entry of await list(state.real).catch(() => [])) {
        if (!isProtectedAtTop(entry.name) || entry.name.toUpperCase() === '.GIT') continue
        if (entry.kind === 'link') await linkAt(win32.join(state.real, entry.name), true)
        else await look(win32.join(state.real, entry.name), entry.kind, true)
      }
      const gits = new Map<string, string>()
      for (const path of [win32.join(state.real, '.git'), ...record.protected.map((entry) => entry.path).filter((path) => win32.basename(path).toUpperCase() === '.GIT')]) gits.set(path.toLowerCase(), path)
      for (const git of gits.values()) {
        const kind = await (this.#options.kindOf ?? defaultKindOf)(git).catch(() => undefined)
        if (kind === 'directory' || kind === 'file') await look(git, kind, false)
        else if (kind === 'link') await linkAt(git, false)
      }
      if (denied > 0 || more) this.#options.log(`windows access: ${state.real}: its watch could not tell what came into it, so its protected paths were looked through again: ${String(denied)} denied to the sandbox now${more ? `; more than ${String(DENY_INSIDE_MOST)} things, the rest left to the renewal` : ''}`)
    })
    state.denying = run.catch(() => undefined)
  }

  /**
   * Once a folder has been renewed: what came into it with permissions of its own since the renewal before, looked at
   * again. A renewal puts right what inherits, what a command made, and others' entries that let any command write
   * (settleObjects); not, say, an entry for a project's SID the person gave a file, or a protected DACL with entries
   * marked inherited. What is still not as the folder gives is said (and in doctor), not renewed again and again: the
   * person can change its permissions, or remove it.
   */
  async #recheckFlagged(state: FolderState): Promise<void> {
    const flagged = [...(state.flagged ?? [])]
    state.flagged = undefined
    const record = this.#find(state.real)
    const accountSids = this.#accountSids
    if (flagged.length === 0 || record === undefined || accountSids === undefined) return
    const still: string[] = []
    for (const relative of flagged) {
      const path = win32.join(state.real, relative)
      try {
        const kind = await (this.#options.kindOf ?? defaultKindOf)(path).catch(() => undefined)
        if (kind === undefined || kind === 'link') continue
        const inner = this.#innermost(path, state.real) ?? record
        const { security, owner } = await readSecurityOf(this.#options.backend, path, state.real)
        if (!inheritsHere(security, { projectSids: this.#inheritable(inner), groupSid: record.ids.groupSid, accountSids, personSid: record.ids.personSid, owner, protectedHere: protectedInProject(relative) })) still.push(relative)
      } catch {
        // Gone, or not to be read now.
      }
    }
    const key = `${keyOf(state.real)}:arrivals`
    if (still.length === 0) {
      if (this.#problems.delete(key)) this.#options.onFindings?.(this.findings())
      return
    }
    const named = still.slice(0, 5).join(', ') + (still.length > 5 ? `, and ${String(still.length - 5)} more` : '')
    this.#options.log(`windows access: ${state.real}: renewed, but these keep permissions of their own that a renewal does not change, so the agent's commands may still write them: ${named}`)
    this.#problems.set(key, { code: WINDOWS_ACCESS_CODES.incomplete, message: windowsAccessMessage('incomplete', { folder: state.real, detail: `these came into it with permissions of their own that renewing the folder does not change, so the agent's commands may still write them: ${named}. Remove them, or give them the folder's permissions (in their Properties, Security, Advanced: remove their own entries and let them inherit)` }), warning: true })
    this.#options.onFindings?.(this.findings())
  }

  /** The watch's close once the folder has been idle WATCH_IDLE_MS: then its next session renews it first. */
  #closeWatchLater(state: FolderState): void {
    if (state.watchTimer !== undefined) clearTimeout(state.watchTimer)
    if (this.#closed || state.watch === undefined) return
    state.watchTimer = setTimeout(() => {
      state.watchTimer = undefined
      if (state.running.size > 0) return
      this.#unwatch(state)
      this.#options.log(`windows access: ${state.real}: idle for ${String(Math.round((this.#options.watchIdleMs ?? WATCH_IDLE_MS) / 60_000))} min, so no longer watched (the folders above it can be renamed again); its next session renews its permissions first`)
    }, this.#options.watchIdleMs ?? WATCH_IDLE_MS)
    state.watchTimer.unref?.()
  }

  /** The folder's watch, closed (what it told until now taken first): not watched from now on (blind). */
  #unwatch(state: FolderState): void {
    if (state.watchTimer !== undefined) clearTimeout(state.watchTimer)
    state.watchTimer = undefined
    const watch = state.watch
    if (watch === undefined) return
    try {
      watch.check()
    } catch {
      // Taken as unread: blind below.
    }
    state.watch = undefined
    state.blind = true
    state.failures = (state.failures ?? 0) + 1
    try {
      watch.close()
    } catch {
      // Closed as far as it goes.
    }
  }

  /**
   * Its watch told of something moved out of the folder (`path`, relative to it), or that it could not tell
   * (`path` undefined): a new generation is due, soon once no session runs there, and before the next session's
   * commands at the latest. Out of a `.git` too: the note's name is not to be trusted for it (a command can make a
   * name of its own for the object in the same batch), and what is moved out is looked at by what it is now.
   */
  #moved(state: FolderState, path: string | undefined, what: string): void {
    const now = this.#now()
    if (state.moved !== undefined) {
      state.moved.last = now
      return
    }
    state.moved = { since: now, last: now, what: path === undefined ? `what left it could not be told: ${what}` : what }
    this.#options.log(`windows access: ${state.real}: ${state.moved.what}${state.running.size > 0 ? ', so its permissions are renewed once the session there ends' : ', so its permissions are renewed again (before its next session\'s commands run, at the latest)'}`)
    this.#scheduleRotation(state)
  }

  /** Its watch failed: closed; what happens until it is watched again is not known, so its next session renews first. */
  #watchFailed(state: FolderState, why: string): void {
    state.watch = undefined
    state.blind = true
    state.failures = (state.failures ?? 0) + 1
    if (state.watchTimer !== undefined) clearTimeout(state.watchTimer)
    state.watchTimer = undefined
    this.#options.log(`windows access: ${state.real}: its watch stopped (${why}), so its next session renews its permissions first`)
  }

  /**
   * The next look at a folder's held generations, where it has some: HELD_CHECK_MS, or `delayMs`; after taking one off
   * failed, longer each time (doubling, up to HELD_BACKOFF_MOST_MS).
   */
  #watchHeld(state: FolderState, delayMs?: number): void {
    if (this.#closed || state.heldTimer !== undefined || (this.#find(state.real)?.held ?? []).length === 0) return
    const base = this.#options.heldCheckMs ?? HELD_CHECK_MS
    const backoff = heldBackoffMs(base, state.releaseFailures ?? 0)
    state.heldTimer = setTimeout(() => {
      state.heldTimer = undefined
      void this.#queue(state, () => this.#checkHeld(state)).then(() => this.#watchHeld(state))
    }, delayMs ?? backoff)
    state.heldTimer.unref?.()
  }

  /**
   * A folder's held generations, looked at: what the panel says of their commands now; and, where the folder is idle
   * (no session there: one that runs takes them off at its next start) and no command of one of them runs any more,
   * that one's entries taken off the folder (#prepare, keeping its generation, the folder still recorded). One that
   * fails is said on its own (not the folder failed: its commands still run) and tried again later.
   */
  async #checkHeld(state: FolderState): Promise<void> {
    const record = this.#find(state.real)
    const running = await this.#runningCommands(state.real)
    this.#noteOlder(state.real, record, running)
    if (record === undefined || (record.held ?? []).length === 0 || running === 'unknown') return
    if (this.#closed || this.#options.stopped?.() === true || state.running.size > 0 || record.pendingProjectSid !== undefined) return
    if (!(record.held ?? []).some((entry) => !running.some((command) => command.generation === entry.generation))) return
    const released = await this.#prepare(record.folder, state.real, { rotate: false, after: 'stale', recorded: true, release: true })
    state.releaseFailures = released ? 0 : (state.releaseFailures ?? 0) + 1
  }

  /** The commands of a folder that run now (runningCommands, its run files); `unknown` where that cannot be told. */
  async #runningCommands(real: string): Promise<readonly RunningCommand[] | 'unknown'> {
    try {
      return await (this.#options.runningCommands ?? ((folder) => runningCommands(accessMarkersDir(this.#options.stateDir), folder)))(real)
    } catch {
      return 'unknown'
    }
  }

  /**
   * What the panel says of a folder's commands of earlier generations: those whose run file names another than its
   * own, with how many earlier generations the folder holds.
   */
  #noteOlder(real: string, record: ProjectRecord | undefined, running: readonly RunningCommand[] | 'unknown'): void {
    if (running === 'unknown') return
    const current = record?.generation
    const older = record === undefined ? [] : running.filter((command) => command.generation !== undefined && command.generation !== current)
    this.#options.notes?.setOlder(real, older.map(olderCommandOf), (record?.held ?? []).length)
  }

  /** Whether a session other than `family`'s runs a turn in the folder now (sandboxed or in Full access). */
  async #othersRunIn(state: FolderState, family: string): Promise<boolean> {
    for (const id of state.running) if ((await this.#rootOf(id)) !== family) return true
    for (const [id, session] of this.#unsandboxed) if (keyOf(session.real) === keyOf(state.real) && (await this.#rootOf(id)) !== family) return true
    return false
  }

  /** Whether any of these the setting may stop (#stoppable). */
  async #anyStoppable(commands: readonly RunningCommand[], family: string): Promise<boolean> {
    for (const command of commands) if (await this.#stoppable(command, family)) return true
    return false
  }

  /**
   * Whether the setting may stop a command when a session of `family` begins: not one of a session in a running turn
   * (another session's work under way, sandboxed or in Full access), nor one whose session dsh did not say (it could
   * be one), nor one of the beginning session's own (its subagents' too, by the roots recorded across supervisors).
   */
  async #stoppable(command: RunningCommand, family: string): Promise<boolean> {
    if (command.session === undefined) return false
    const owner = await this.#rootOf(command.session)
    if (owner === family || command.session === family) return false
    const running = [...[...this.#folders.values()].flatMap((state) => [...state.running]), ...this.#unsandboxed.keys()]
    for (const id of running) if (id === command.session || id === owner || (await this.#rootOf(id)) === owner) return false
    return true
  }

  /**
   * End a folder's commands of earlier generations that `pick` picks: each runner (stopCommand, which never waits), then
   * the note again (and once more soon, by which time they have gone). `told`: the setting did it, so the panel says
   * what was stopped, and why. One already gone is not said to have been stopped.
   */
  async #stopOlder(state: FolderState, pick: (command: RunningCommand) => boolean | Promise<boolean>, { told }: { readonly told: boolean }): Promise<StopOutcome> {
    const record = this.#find(state.real)
    const running = await this.#runningCommands(state.real)
    if (record === undefined || running === 'unknown') return { stopped: [], failed: running === 'unknown' ? [`the commands running in ${state.real} could not be told`] : [] }
    const stopped: OlderCommand[] = []
    const failed: string[] = []
    for (const command of running) {
      if (command.generation === undefined || command.generation === record.generation || !(await pick(command))) continue
      const outcome = await (this.#options.stopCommand ?? stopRunner)(command).catch(() => 'refused' as const)
      if (outcome === 'refused') failed.push(`${commandLabel(command.command ?? command.file)}: it could not be ended (Task Manager ends it${command.pid === undefined ? '' : `: process ${String(command.pid)}`})`)
      else if (outcome === 'stopped') stopped.push(olderCommandOf(command))
    }
    if (stopped.length > 0) {
      this.#options.log(`windows access: ${state.real}: ${told ? 'a new session began, so ' : ''}${String(stopped.length)} command${stopped.length === 1 ? '' : 's'} from before the folder's permissions were renewed stopped (${stopped.slice(0, 5).map((command) => commandLabel(command.command ?? command.id, 60)).join('; ')})`)
      if (told) this.#options.notes?.addStopped(state.real, stopped)
    }
    for (const line of failed) this.#options.log(`windows access: ${state.real}: ${line}`)
    this.#noteOlder(state.real, record, await this.#runningCommands(state.real))
    if (stopped.length > 0) this.#watchHeld(state, 1000)
    return { stopped, failed }
  }

  /** The setting, as the person last chose it: off where it cannot be read. */
  async #stopOlderSetting(): Promise<boolean> {
    try {
      return (await this.#options.stopOlderOnNewSession?.()) === true
    } catch {
      return false
    }
  }

  /** The record of sessions seen and of their roots (SESSIONS_SEEN_NAME), read once; empty where it cannot be. */
  #seenRecord(): Promise<{ readonly folders: Map<string, string[]>; readonly roots: Map<string, string> }> {
    this.#seen ??= readFile(join(this.#options.stateDir, SESSIONS_SEEN_NAME), 'utf8').then(
      (text) => {
        const value = JSON.parse(text) as { readonly v?: unknown; readonly folders?: unknown; readonly roots?: unknown }
        const object = (field: unknown): Record<string, unknown> => (value.v === 1 && typeof field === 'object' && field !== null ? (field as Record<string, unknown>) : {})
        const folders = new Map(Object.entries(object(value.folders)).map(([key, ids]) => [key, Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []]))
        const roots = new Map(Object.entries(object(value.roots)).flatMap(([id, root]) => (typeof root === 'string' ? [[id, root] as [string, string]] : [])))
        return { folders, roots }
      },
      () => ({ folders: new Map<string, string[]>(), roots: new Map<string, string>() }),
    )
    return this.#seen
  }

  /** Keep the record of sessions seen (capped: the last folders, sessions and roots seen). */
  async #saveSeen(): Promise<void> {
    // Never once the supervisor stops (uninstall empties the state folder after it has stopped the agent).
    if (this.#closed || this.#options.stopped?.() === true) return
    const seen = await this.#seenRecord()
    while (seen.folders.size > SESSION_FOLDERS_KEPT) seen.folders.delete(seen.folders.keys().next().value as string)
    while (seen.roots.size > ROOTS_KEPT) seen.roots.delete(seen.roots.keys().next().value as string)
    await writeFileAtomic(join(this.#options.stateDir, SESSIONS_SEEN_NAME), `${JSON.stringify({ v: 1, folders: Object.fromEntries(seen.folders), roots: Object.fromEntries(seen.roots) })}\n`, { mode: 0o600, dirMode: 0o700 }).catch((error: unknown) => this.#options.log(`windows access: the record of sessions seen could not be written: ${messageOf(error)}`))
  }

  /** A session's root (a subagent's parent's), as recorded; the session itself where none is. */
  async #rootOf(sessionId: string): Promise<string> {
    return (await this.#seenRecord()).roots.get(sessionId) ?? sessionId
  }

  /** Record a session's root (where it is not itself), across supervisors. */
  async #rememberRoot(sessionId: string, root: string): Promise<void> {
    const seen = await this.#seenRecord()
    if (root === sessionId || seen.roots.get(sessionId) === root) return
    seen.roots.delete(sessionId)
    seen.roots.set(sessionId, root)
    await this.#saveSeen()
  }

  /**
   * Whether a session (by its root) begins in a folder for the first time. A record that cannot be read is taken as
   * empty: every session is then new.
   */
  async #isNew(real: string, family: string): Promise<boolean> {
    return !((await this.#seenRecord()).folders.get(projectMarkerName(real)) ?? []).includes(family)
  }

  /** Record that a session (by its root) began in a folder: whatever the setting says, so that turning it on later does not take every earlier session for a new one. */
  async #rememberSeen(real: string, family: string): Promise<void> {
    const seen = await this.#seenRecord()
    const key = projectMarkerName(real)
    const ids = seen.folders.get(key) ?? []
    if (ids.includes(family)) return
    seen.folders.delete(key)
    seen.folders.set(key, [...ids, family].slice(-SESSIONS_KEPT))
    await this.#saveSeen()
  }

  /** A forgotten folder's sessions go from the record of those seen. */
  async #forgetSeen(real: string): Promise<void> {
    const seen = await this.#seenRecord()
    if (seen.folders.delete(projectMarkerName(real))) await this.#saveSeen()
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  /**
   * The person forgets a folder: what Fieldbook added there is taken back, under whatever folder it was granted (one
   * the folder named before, through another link, too). A folder that is gone has nothing left to take back.
   * @returns what could not be.
   */
  async forget(folder: string): Promise<readonly string[]> {
    const outcome = await this.#forget(folder, false)
    return outcome === 'busy' ? [] : outcome.failed
  }

  /**
   * A window's "Forget this folder": what was given in every recorded folder that holds this one or is inside it (a
   * grant to a folder above covers this one too), each in its own queue, after whatever was under way for it. Not while
   * a session runs in any of them (its commands would find the folder closed to them): `busy`, and nothing is taken
   * back. A session that starts in one meanwhile keeps it: it is named in `failed`.
   * @returns the recorded folders it was about, and what could not be taken back; or `busy`.
   */
  forgetUnlessRunning(folder: string): Promise<ForgetResult | 'busy'> {
    return this.#forget(folder, true)
  }

  async #forget(folder: string, unlessRunning: boolean): Promise<ForgetResult | 'busy'> {
    const real = await this.#real(folder)
    // The window's: every recorded folder that holds this one or is inside it. Otherwise this folder alone.
    const keys = new Set([keyOf(folder), keyOf(real)])
    const matches = (project: ProjectRecord): boolean =>
      unlessRunning ? [project.folder, project.real].some((each) => related(each, folder) || related(each, real)) : keys.has(keyOf(project.folder)) || keys.has(keyOf(project.real))
    const projects = this.#record.projects.filter(matches)
    if (unlessRunning && [...this.#folders.values()].some((state) => state.running.size > 0 && (related(state.real, real) || projects.some((project) => related(state.real, project.real))))) return 'busy'
    // The folder's own queue too, where it has no record of its own: what was under way for it is done first.
    const queues = projects.length === 0 ? [this.#state(real)] : [...new Map(projects.map((project) => [keyOf(project.real), this.#state(project.real)])).values()]
    const failed: string[] = []
    const folders: string[] = []
    await Promise.all(
      queues.map((state) =>
        this.#queue(state, async () => {
          try {
            await this.#catchUp()
          } catch (error) {
            failed.push(`${state.real}: ${messageOf(error)}`)
            return
          }
          const here = this.#record.projects.filter((project) => matches(project) && keyOf(project.real) === keyOf(state.real))
          if (here.length === 0) return
          if (unlessRunning && state.running.size > 0) {
            failed.push(`a session began in ${state.real} meanwhile, so its permissions stay`)
            return
          }
          try {
            this.#ids ??= this.#options.ids()
            const owners = await this.#ids.then((ids) => ids.accountSids ?? [], () => [])
            const left: ProjectRecord[] = []
            for (const [at, project] of here.entries()) {
              folders.push(project.real)
              // Others' records, those of this folder still to come, and those of it kept (not finished): a file any of
              // them links stays protected.
              const { keep } = linkedLookups([...this.#record.projects.filter((each) => !here.includes(each)), ...here.slice(at + 1), ...left])
              const removal = await removeProjectAccess(this.#options.backend, project, recordedGroupSids(this.#record), owners, { keep, knownOriginal: this.#knownOriginal(project.real), projectRoots: this.#projectRoots(project.real), linked: this.#options.linked })
              // Kept with what is still protected of it, as it now is (links found since recorded too).
              if (removal.failed.length > 0) left.push({ ...project, linked: removal.linked })
              failed.push(...removal.failed)
              for (const note of removal.notes ?? []) this.#options.log(`windows access: forget: ${note}`)
              await rm(this.#markerFile(project.real), { force: true })
              await this.#forgetSeen(project.real)
            }
            // Those taken back go from the record as kept then (another writer's changes since kept), those not finished stay.
            const gone = (each: ProjectRecord): boolean => matches(each) && keyOf(each.real) === keyOf(state.real)
            await this.#commit((latest) => ({ ...latest, projects: [...latest.projects.filter((each) => !gone(each)), ...left] }))
            // Forgotten: no longer watched (one not wholly taken back stays recorded, and watched).
            if (this.#find(state.real) === undefined) this.#unwatch(state)
          } catch (error) {
            // Said, never taken for done: the request answers with it.
            failed.push(`${state.real}: ${messageOf(error)}`)
          }
        }),
      ),
    )
    return { folders, failed }
  }

  /**
   * The runner's notes of its failures (fieldbook-sandbox.mjs noteFailure: a command that did not run, and why), moved
   * to the log, oldest first: at most RUNNER_NOTES_PER_CHECK said each time, with how many more there were; every one
   * removed once looked at. A note that cannot be read is left for the next time.
   * @returns how many were said.
   */
  async collectRunnerNotes(): Promise<number> {
    const folder = join(accessMarkersDir(this.#options.stateDir), WINDOWS_RUNNER_NOTES_NAME)
    const names = (await readdir(folder).catch(() => [] as string[]))
      .filter((each) => /^\d+-[0-9a-f]+\.txt$/.test(each))
      .sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]) || a.localeCompare(b))
    let said = 0
    let more = 0
    for (const name of names) {
      const file = join(folder, name)
      const text = await readFile(file, 'utf8').catch(() => undefined)
      if (text === undefined) continue
      if (said < RUNNER_NOTES_PER_CHECK) {
        const when = new Date(Number(name.split('-')[0]))
        this.#options.log(`windows runner: a command did not run (${Number.isNaN(when.getTime()) ? 'at an unknown time' : when.toISOString()}): ${text.replace(/[\r\n]+/g, ' ').trim().slice(0, 2000)}`)
        said += 1
      } else more += 1
      await rm(file, { force: true }).catch(() => undefined)
    }
    if (more > 0) this.#options.log(`windows runner: and ${String(more)} more commands did not run, not said one by one`)
    return said
  }

  /** What another recorded project says a hard-linked file was before it was protected. */
  #knownOriginal(real: string): (identity: string) => string | undefined {
    return linkedLookups(this.#record.projects.filter((project) => keyOf(project.real) !== keyOf(real))).knownOriginal
  }

  /** Whether another recorded project's record has a hard-linked file (by identity). */
  #keep(real: string): (identity: string) => boolean {
    return linkedLookups(this.#record.projects.filter((project) => keyOf(project.real) !== keyOf(real))).keep
  }

  /** Every recorded project's folder, and this one: a linked file is put back only through a name in none of them. */
  #projectRoots(real: string): string[] {
    return [...new Set([real, ...this.#record.projects.map((project) => project.real)])]
  }

  /** What doctor should say: folders whose permissions could not all be set, or not all looked through. */
  findings(): CheckFinding[] {
    return [...this.#problems.values()]
  }

  /** The record, as kept now: for tests and doctor. */
  get record(): AccessRecord {
    return this.#record
  }

  /** Every queued piece of work done. */
  async settled(): Promise<void> {
    await Promise.all([...this.#reals.values()].map((real) => real.catch(() => undefined)))
    // Denies given at once queue their second pass in the lock once done: both waited for, until nothing is left.
    for (let pass = 0; pass < 4; pass += 1) {
      await Promise.all([...this.#folders.values()].map((state) => state.denying))
      await Promise.all([...this.#folders.values()].map((state) => state.work))
    }
    await this.#saving
  }

  #real(folder: string): Promise<string> {
    const key = keyOf(folder)
    let real = this.#reals.get(key)
    if (real === undefined) {
      // A folder Windows cannot name is kept as dsh gave it: its grant then fails, and says why.
      real = (this.#options.realFolder ?? defaultRealFolder)(folder).catch(() => folder)
      this.#reals.set(key, real)
      // Looked up again next time: a link may lead elsewhere by then.
      void real.then(() => setTimeout(() => this.#reals.get(key) === real && this.#reals.delete(key), 1000).unref?.())
    }
    return real
  }

  #state(real: string): FolderState {
    const key = keyOf(real)
    let state = this.#folders.get(key)
    if (state === undefined) {
      state = { real, running: new Set(), ready: false, checked: false, rotatedAt: Number.NEGATIVE_INFINITY, timer: undefined, work: Promise.resolve() }
      this.#folders.set(key, state)
    }
    return state
  }

  #queue(state: FolderState, work: () => Promise<void>): Promise<void> {
    const next = state.work.then(() => this.#locked(work)).catch((error: unknown) => {
      this.#options.log(`windows access: ${state.real}: ${messageOf(error)}`)
    })
    state.work = next
    return next
  }

  /**
   * Work on one folder's permissions, one at a time across all folders (SEC3): a folder's hard-linked files may be
   * another's too, so one folder's grant (protecting a file, then writing what is carried down) must never interleave
   * with another's Forget or refresh (putting that file back from a record read before the grant was saved). What
   * another project's record says (keep, knownOriginal) is read inside, from the record as it is then.
   */
  #locked(work: () => Promise<void>): Promise<void> {
    const next = this.#everything.then(work)
    this.#everything = next.catch(() => undefined)
    return next
  }

  #find(real: string): ProjectRecord | undefined {
    const key = keyOf(real)
    return this.#record.projects.find((project) => keyOf(project.real) === key)
  }

  /**
   * Grant a folder, or look it through again, before its session's commands run. `fresh`: no command of the folder's
   * runs (its marker was not ready), so it gets a new generation (a new project SID, the old one's entries taken off);
   * otherwise (a second session there) it keeps its own. A record with no generation, or one cut short in giving a new
   * one, gets a new one either way.
   */
  async #prepare(folder: string, real: string, { rotate, after, recorded = false, release = false }: { readonly rotate: boolean; readonly after: 'ready' | 'stale'; readonly recorded?: boolean; readonly release?: boolean }): Promise<boolean> {
    const now = this.#options.now?.() ?? Date.now()
    let group: { readonly groupSid: string; readonly personSid: string; readonly accountSids?: readonly string[] }
    try {
      this.#ids ??= this.#options.ids()
      group = await this.#ids
      this.#accountSids = group.accountSids ?? []
    } catch (error) {
      this.#ids = undefined
      await this.#failed(real, `the sandbox's group could not be found (${messageOf(error)})`)
      return false
    }
    const started = Date.now()
    try {
      // The record as kept now (SEC4): another process may have changed it since this one read it.
      await this.#catchUp()
      // Granted under another real folder before (the folder dsh names now leads elsewhere): that record stays, apart,
      // until the folder is forgotten or Fieldbook uninstalled.
      const earlier = this.#find(real)
      // A timer's work (`recorded`) is for a folder still recorded: one another process took out meanwhile (Forget,
      // uninstall) is not granted anew with no session asking.
      if (recorded && earlier === undefined) {
        this.#options.log(`windows access: ${real}: no longer recorded (forgotten, or Fieldbook uninstalled, by another process), so nothing was done`)
        return false
      }
      // A new generation begun and not finished is never given up for the one before it (what was moved out meanwhile
      // would be writable again): it is begun anew, or nothing is done.
      if (earlier?.pendingProjectSid !== undefined && !rotate) throw new Error('a new generation of its permissions was begun and not finished: Fieldbook finishes it at the next session there, or on its timer')
      // Kept, unless a new one is asked for, or the record has none (from before generations).
      const kept = earlier !== undefined && !rotate && isGeneration(earlier.generation) && projectWriteSid(real, earlier.generation) === earlier.ids.projectSid ? earlier.generation : undefined
      const generation = kept ?? newGeneration()
      // The SID the runner gives the command's token is worked out from the folder dsh lets it write in, which is the
      // folder as Windows names it, and the generation its marker names.
      const ids: AccessIds = { groupSid: group.groupSid, personSid: group.personSid, projectSid: projectWriteSid(real, generation) }
      // The folder's generations a command of which still runs (its run files, looked for once the folder is marked
      // pending, so that none starts unseen): those but the one it is to have are held, their entries kept on the
      // folder for those commands; held ones none of whose commands runs any more go. Any doubt holds them all.
      const running = await this.#runningCommands(real)
      const live = (entry: HeldGeneration): boolean => running === 'unknown' || running.some((command) => command.generation === entry.generation)
      const known: HeldGeneration[] = [...(earlier !== undefined && isGeneration(earlier.generation) && projectWriteSid(real, earlier.generation) === earlier.ids.projectSid ? [{ generation: earlier.generation, sid: earlier.ids.projectSid, since: now }] : []), ...(earlier?.held ?? [])]
      const liveHeld = [...new Map(known.filter((entry) => entry.sid !== ids.projectSid && live(entry)).map((entry) => [entry.sid, earlier?.held?.find((each) => each.sid === entry.sid) ?? entry])).values()]
      // At most MAX_HELD, the newest (the list is newest first): an older one past it loses its entry (said).
      const held = liveHeld.slice(0, MAX_HELD)
      for (const dropped of liveHeld.slice(MAX_HELD)) this.#options.log(`windows access: ${real}: more than ${String(MAX_HELD)} earlier generations held, so the oldest one's entry (held since ${new Date(dropped.since).toISOString()}) goes: its commands still running can no longer write in the folder`)
      const released = (earlier?.held ?? []).filter((entry) => !held.some((each) => each.sid === entry.sid)).map((entry) => entry.sid)
      const first = earlier === undefined || earlier.pendingProjectSid !== undefined || earlier.ids.groupSid !== ids.groupSid || earlier.ids.personSid !== ids.personSid || earlier.ids.projectSid !== ids.projectSid
      const accountSids = group.accountSids ?? []
      // What the grant is about to add (the new SID's entry among it), and what the folder's DACL was where it is to be
      // rewritten (something from above passes in), recorded before anything is written: a grant cut short is still
      // taken back, and the folder put back as it was.
      const planned = await plannedGrant(this.#options.backend, real, ids, { earlier, accountSids })
      const rootBefore = earlier?.rootBefore ?? planned.rootBefore
      // What this start works from, as last recorded: the save at its end checks the record still says so.
      let basis = earlier
      if (first) {
        const provisional: ProjectRecord =
          earlier === undefined
            ? { folder, real, ids, generation, root: planned.root, label: planned.label, protected: [], grantedAt: now, refreshedAt: 0, rootBefore }
            : { ...earlier, root: [...new Set([...earlier.root, ...planned.root])], label: earlier.label ?? planned.label, pendingGroupSid: ids.groupSid, pendingProjectSid: ids.projectSid === earlier.ids.projectSid ? earlier.pendingProjectSid : ids.projectSid, rootBefore, held: withHeld(earlier.held, held) }
        await this.#commit((latest) => withProject(latest, provisional))
        basis = provisional
      } else if (earlier.rootBefore === undefined && rootBefore !== undefined) {
        await this.#commit((latest) => withProject(latest, { ...earlier, rootBefore }))
      }
      // One walk through the folder for its hard-linked files and its protected paths both (oneLook), where no test
      // gives its own; Windows' own walk, carrying the folder's entries down, is apart.
      const looked = this.#options.scan === undefined && this.#options.linked === undefined ? oneLook(real) : { scan: this.#options.scan, linked: this.#options.linked, relook: this.#options.relook, objects: this.#options.objects }
      // The links its look finds at protected names, taken off them (or kept, the person's) before the protected paths
      // are denied (F-R7-ARRIVAL-1); one that cannot be taken off keeps the folder's commands from running.
      const stuck: string[] = []
      const scanned = looked.scan ?? ((path: string) => scanProject(path))
      const look = { ...looked, scan: async (path: string): Promise<ProjectScan> => {
        const found = await scanned(path)
        return keyOf(path) === keyOf(real) ? this.#linksAtGrant(this.#state(real), found, stuck, earlier === undefined ? 'firstGrant' : 'grant') : found
      } }
      const outcome =
        first || earlier === undefined
          ? await grantProject(this.#options.backend, { folder, real, ids, generation, earlier, now, scan: look.scan, linked: look.linked, knownOriginal: this.#knownOriginal(real), keep: this.#keep(real), projectRoots: this.#projectRoots(real), accountSids, rootBefore, relook: look.relook, objects: look.objects, held, recordInner: (inner) => this.#commit((latest) => { const now = latest.projects.find((project) => keyOf(project.real) === keyOf(real)); return now === undefined ? latest : withProject(latest, { ...now, inner }) }) })
          : await refreshProject(this.#options.backend, { ...earlier, rootBefore }, { now, scan: look.scan, linked: look.linked, knownOriginal: this.#knownOriginal(real), keep: this.#keep(real), projectRoots: this.#projectRoots(real), accountSids, relook: look.relook, release: released })
      // Never over another generation's record (a second writer's): what it wrote stays, and this start fails.
      await this.#commit((latest) => {
        const there = latest.projects.find((project) => keyOf(project.real) === keyOf(real))
        if (there !== undefined && basis !== undefined && (there.ids.projectSid !== basis.ids.projectSid || there.pendingProjectSid !== basis.pendingProjectSid)) throw new Error(`the record of ${real} was given another generation by another process meanwhile, so this one was not written over it`)
        return withProject(latest, outcome.record)
      })
      const way = await this.#grantWay(real, ids.groupSid)
      const renewed = outcome.record.ids.projectSid === ids.projectSid && ids.projectSid !== earlier?.ids.projectSid
      if (renewed) this.#state(real).rotatedAt = now
      const keptFor = outcome.record.held ?? []
      const what = earlier === undefined ? 'granted to the sandbox' : renewed ? `granted under a new generation${keptFor.length === 0 ? '' : ` (${String(keptFor.length)} earlier generation${keptFor.length === 1 ? "'s" : "s'"} entries kept while a command of ${keptFor.length === 1 ? 'it' : 'them'} still runs)`}` : first ? 'granted again' : 'looked through again'
      this.#noteOlder(real, outcome.record, running)
      for (const note of outcome.notes ?? []) this.#options.log(`windows access: ${real}: ${note}`)
      // Taking held entries off alone (the folder idle): how that went is said on its own; the folder's marker (stale)
      // and its other findings are the next session's to set.
      if (release) {
        const left = released.filter((sid) => (outcome.record.held ?? []).some((entry) => entry.sid === sid))
        if (left.length === 0) {
          this.#problems.delete(`${keyOf(real)}:release`)
          this.#options.onFindings?.(this.findings())
          return true
        }
        this.#releaseFailed(real, outcome.failed.slice(0, 3).join('; ') || 'the folder could not be written')
        return false
      }
      this.#options.log(`windows access: ${real}: ${what} in ${String(Date.now() - started)} ms (${String(outcome.scan.folders)} folders looked through, ${String(outcome.record.protected.length)} protected paths, ${String(outcome.record.linked?.length ?? 0)} hard-linked files kept from being changed)`)
      // Too many of others' things to rewrite (settleObjects, at a new generation): said until a later generation finds
      // fewer, and no reason to keep the folder's commands from running.
      const tooMany = outcome.failed.filter(isTooManyInner)
      const failedHere = outcome.failed.filter((line) => !isTooManyInner(line))
      if (tooMany.length > 0) {
        this.#problems.set(`${keyOf(real)}:inner`, { code: WINDOWS_ACCESS_CODES.incomplete, message: `${tooMany[0] ?? ''}.`, warning: true })
        this.#options.log(`windows access: ${real}: ${tooMany[0] ?? ''}`)
      } else if (renewed) this.#problems.delete(`${keyOf(real)}:inner`)
      if (failedHere.length > 0) {
        this.#problems.set(keyOf(real), { code: WINDOWS_ACCESS_CODES.incomplete, message: windowsAccessMessage('incomplete', { folder: real, detail: failedHere.slice(0, 5).join('; ') }), warning: true })
        this.#options.log(`windows access: ${real}: ${failedHere.length} problems: ${failedHere.slice(0, 5).join('; ')}`)
      } else this.#problems.delete(keyOf(real))
      this.#options.onFindings?.(this.findings())
      // Not reaching it, where the folders on the way could not be given, the runner says itself (its folder check).
      if (way.failed.length > 0) {
        this.#problems.set(keyOf(real), { code: WINDOWS_ACCESS_CODES.incomplete, message: windowsAccessMessage('incomplete', { folder: real, detail: way.failed.slice(0, 5).join('; ') }), warning: true })
        this.#options.log(`windows access: ${real}: the folders on the way to it: ${way.failed.slice(0, 5).join('; ')}`)
        this.#options.onFindings?.(this.findings())
      }
      // A protected path that could not be denied leaves a way out: no command runs there until it can be. Nor where the
      // folder could not be looked through whole (a .git past what was looked at would have no deny entry).
      // A link stuck at a protected name since (an arrival while this ran, #linkStuck) keeps it failed too.
      const stuckNow = [...(this.#state(real).stuckLinks ?? [])].map((path) => `${path}: a link at a protected name that could not be taken off it`)
      const unprotected = [...failedHere.filter((line) => !line.startsWith('could not look in')), ...new Set([...stuck, ...stuckNow])]
      const whole = unprotected.length === 0 && outcome.record.ids.projectSid === ids.projectSid && outcome.record.pendingProjectSid === undefined
      await this.#mark(real, whole ? (after === 'ready' ? { ready: generation } : 'stale') : { failed: windowsAccessMessage('incomplete', { folder: real, detail: (unprotected.length > 0 ? unprotected : failedHere).slice(0, 3).join('; ') }) })
      return whole
    } catch (error) {
      if (release) this.#releaseFailed(real, messageOf(error))
      else await this.#failed(real, messageOf(error))
      return false
    }
  }

  /**
   * Taking a held generation's entry off failed: said (doctor, the panel's warnings), tried again later (#watchHeld,
   * waiting longer each time). Not the folder failed: its commands still run, and the entry only helps commands that
   * already carry its SID.
   */
  #releaseFailed(real: string, why: string): void {
    this.#problems.set(`${keyOf(real)}:release`, { code: WINDOWS_ACCESS_CODES.incomplete, message: `Fieldbook could not take an earlier generation of ${real}'s permissions off the folder once its commands had ended (${why}). It tries again later; meanwhile only commands that were already running before the folder's last new permissions could use it, and none of them still runs.`, warning: true })
    this.#options.log(`windows access: ${real}: an earlier generation's entry could not be taken off: ${why}`)
    this.#options.onFindings?.(this.findings())
  }

  /**
   * The folders on the way to a folder, each time a session starts there (projectWayPlan: only those the sandbox cannot
   * reach yet), recorded with the reads before they are written: uninstall takes them back; Forget leaves them, as
   * another project or Fieldbook's own reads may need the same entry, and they give nothing to read.
   */
  async #grantWay(real: string, groupSid: string): Promise<{ readonly failed: readonly string[] }> {
    const plan = await projectWayPlan(this.#options.backend, real, groupSid, this.#record.projects.map((project) => project.real))
    if (plan.steps.length === 0) return { failed: plan.failed }
    const planned = withPlannedReads(this.#record.reads, plan.steps)
    if (!sameReads(planned, this.#record.reads)) await this.#commit((latest) => ({ ...latest, reads: withPlannedReads(latest.reads, plan.steps) }))
    const granted = await grantReads(this.#options.backend, this.#record.reads, plan.steps)
    if (!sameReads(granted.reads, this.#record.reads)) await this.#commit((latest) => ({ ...latest, reads: withReadsOf(latest.reads, granted.reads, plan.steps) }))
    return { failed: [...plan.failed, ...granted.failed] }
  }

  async #failed(folder: string, why: string): Promise<void> {
    const message = windowsAccessMessage('failed', { folder, detail: why })
    this.#problems.set(keyOf(folder), { code: WINDOWS_ACCESS_CODES.failed, message, warning: true })
    this.#options.onFindings?.(this.findings())
    this.#options.log(`windows access: ${folder}: ${why}`)
    await this.#mark(folder, { failed: message })
  }

  /**
   * Hold the access lock for `work`, waiting while another process holds it (setup, update or uninstall changing the
   * permissions; the folder's commands wait meanwhile), said once in the log, for at most LOCK_WAIT_MS (less than the
   * runner waits for a folder, so that the folder is said failed, with what to do, before its command gives up); given
   * up at once when the supervisor stops. Once held, nothing is done if the supervisor is stopping (uninstall may just
   * have emptied the state folder).
   * @throws LockTimeoutError when the wait is over or the supervisor stops, saying which file and what to do.
   */
  async #underLock<T>(work: () => Promise<T>): Promise<T> {
    const deadline = this.#now() + (this.#options.lockWaitMs ?? LOCK_WAIT_MS)
    let said = false
    for (;;) {
      try {
        return await withAccessLock(this.#options.stateDir, async () => {
          if (this.#options.stopped?.() === true) throw new LockTimeoutError('the agent is stopping, so the sandbox\'s record of permissions was not written')
          return work()
        }, { waitMs: Math.max(0, Math.min(this.#options.lockStepMs ?? 1000, deadline - this.#now())) })
      } catch (error) {
        if (!(error instanceof LockTimeoutError) || this.#options.stopped?.() === true) throw error
        if (this.#now() >= deadline) {
          throw new LockTimeoutError(`${accessLockFile(this.#options.stateDir)} has been held by another process for ${String(Math.round((this.#options.lockWaitMs ?? LOCK_WAIT_MS) / 1000))} s, so Fieldbook could not record the sandbox's permissions. If no fieldbook setup, update or uninstall is running, delete that file`)
        }
        if (!said) this.#options.log(`windows access: waiting for ${accessLockFile(this.#options.stateDir)} (fieldbook setup, update or uninstall is changing the sandbox's permissions)`)
        said = true
      }
    }
  }

  /** The record as kept now, read again where another process wrote it since this one read or wrote it (its revision). */
  async #latest(): Promise<AccessRecord> {
    const file = accessRecordFile(this.#options.stateDir)
    const kept = await readAccessRevision(file)
    if (kept === (this.#record.revision ?? 0)) return this.#record
    this.#options.log(`windows access: the record was changed by another process (revision ${String(kept)}, this one had ${String(this.#record.revision ?? 0)}): read again, and only what this one changes is changed in it`)
    return readAccessRecord(file)
  }

  /**
   * Catch up with the record as kept, under the lock (SEC4): what another process wrote since (setup, uninstall, a
   * second supervisor) is what this one works from next.
   */
  async #catchUp(): Promise<void> {
    await this.#serially(() => this.#underLock(async () => {
      this.#record = await this.#latest()
    }))
  }

  /**
   * Save a change (SEC4): under the lock, `change` is made to the record as kept then (#latest), never to this
   * supervisor's copy of it, which may be older (read without the lock, or another process wrote since): so whatever
   * another writer changed meanwhile stays changed, and only what this supervisor's work did is written over it. Its
   * saves one after another, each waiting for the lock as long as that takes.
   */
  async #commit(change: (latest: AccessRecord) => AccessRecord): Promise<void> {
    await this.#serially(() => this.#underLock(async () => {
      const next = change(await this.#latest())
      const revision = await writeAccessRecord(accessRecordFile(this.#options.stateDir), next)
      this.#record = { ...next, revision }
    }))
  }

  /** One of the record's reads or writes at a time. */
  #serially(work: () => Promise<void>): Promise<void> {
    const next = this.#saving.then(work)
    this.#saving = next.catch(() => undefined)
    return next
  }

  /** The marker of a folder, by its own SID: the runner reads it by the folder dsh lets the command write in. */
  #markerFile(real: string): string {
    return join(accessMarkersDir(this.#options.stateDir), projectMarkerName(real))
  }

  async #mark(real: string, state: MarkerState): Promise<void> {
    const folder = this.#folders.get(keyOf(real))
    // Not ready from the moment anything else is to be written (a write that fails leaves it so).
    if (folder !== undefined) folder.ready = false
    // Tried again for a moment where Windows refuses it (EPERM, EBUSY: another program, an antivirus, has it open).
    for (let attempt = 0; ; attempt += 1) {
      try {
        await writeFileAtomic(this.#markerFile(real), markerText(state), { mode: 0o600, dirMode: 0o700 })
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= MARK_RETRIES || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
        await sleep(MARK_RETRY_MS)
      }
    }
    if (folder !== undefined) folder.ready = typeof state === 'object' && 'ready' in state
  }
}

/** How long the next look at a folder's held generations waits after `failures` failed releases: doubling from `base`, up to HELD_BACKOFF_MOST_MS. */
export function heldBackoffMs(base: number, failures: number): number {
  return Math.min(base * 2 ** failures, Math.max(base, HELD_BACKOFF_MOST_MS))
}

/** Whether a name in a project (relative to it) is, or is in, a path Fieldbook protects: a `.git` at any depth, or a protected name at the top. */
function protectedInProject(path: string): boolean {
  const segments = path.split(/[\\/]+/).filter((segment) => segment !== '')
  return segments.some((segment) => sameNameOnWindows(segment, '.git')) || (segments[0] !== undefined && isProtectedAtTop(segments[0]))
}

/** Held generations recorded before a write: those recorded already, and those this write is to hold. */
function withHeld(earlier: readonly HeldGeneration[] | undefined, held: readonly HeldGeneration[]): readonly HeldGeneration[] | undefined {
  const all = [...new Map([...(earlier ?? []), ...held].map((entry) => [entry.sid, entry])).values()]
  return all.length === 0 ? undefined : all
}

/** A running command as the panel is told of it. */
function olderCommandOf(command: RunningCommand): OlderCommand {
  return { id: command.file, ...(command.command === undefined ? {} : { command: command.command }), ...(command.session === undefined ? {} : { session: command.session }), ...(command.at === undefined ? {} : { since: command.at }), ...(command.pid === undefined ? {} : { pid: command.pid }) }
}

/** A record with this project's record in place of any of the same folder (as Windows names it). */
function withProject(record: AccessRecord, project: ProjectRecord): AccessRecord {
  return { ...record, projects: [...record.projects.filter((each) => keyOf(each.real) !== keyOf(project.real)), project] }
}

/** Reads with the steps' paths as `granted` has them (the others as they are). */
function withReadsOf(reads: readonly PathRecord[], granted: readonly PathRecord[], steps: readonly { readonly path: string }[]): PathRecord[] {
  const paths = new Set(steps.map((step) => step.path.toLowerCase()))
  const byPath = new Map(reads.map((entry) => [entry.path.toLowerCase(), entry]))
  for (const entry of granted) if (paths.has(entry.path.toLowerCase())) byPath.set(entry.path.toLowerCase(), entry)
  return [...byPath.values()]
}

/** Whether two lists of reads say the same (paths and entries, in order). */
function sameReads(a: readonly PathRecord[], b: readonly PathRecord[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Whether a link's owner is one a command's token can own things as: a sandbox account, a logon session's SID,
 * Everyone, a project's SID, RESTRICTED or WRITE RESTRICTED; or one that could not be read. Any other owner (the person,
 * SYSTEM, the Administrators, a service, another account) is not a command's: its link is moved aside, never deleted.
 */
function madeByCommand(owner: string | undefined, accountSids: readonly string[]): boolean {
  if (owner === undefined) return true
  const sid = normalSid(owner)
  return accountSids.some((each) => normalSid(each) === sid) || /^S-1-5-5-/i.test(sid) || sid === 'S-1-1-0' || sid === 'S-1-5-12' || sid === 'S-1-5-33' || isProjectSid(sid)
}

/** Where a link leads as said in the log and doctor: chosen by a command, so cut short, quoted, and without control or format (direction) characters. */
function shownTarget(text: string): string {
  const plain = text.replace(/[\p{Cc}\p{Cf}]/gu, '?')
  return `"${plain.length > 120 ? `${plain.slice(0, 119)}…` : plain}"`
}

/** Whether a path in a project (relative to it) is inside a `.git` (below it, not the `.git` itself). */
function insideGit(relative: string): boolean {
  const segments = relative.split(/[\\/]+/).filter((segment) => segment !== '')
  return segments.slice(0, -1).some((segment) => sameNameOnWindows(segment, '.git'))
}

/** One thing in a folder, as #denyInside reads it. */
export interface FolderEntry {
  readonly name: string
  readonly kind: 'file' | 'directory' | 'link'
}

/** What is in a folder (a junction or a symbolic link is a link, never followed). */
async function defaultListFolder(path: string): Promise<readonly FolderEntry[]> {
  const entries = await readdir(path, { withFileTypes: true })
  return entries.map((entry) => ({ name: entry.name, kind: entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'link' }))
}

async function defaultKindOf(path: string): Promise<'file' | 'directory' | 'link' | undefined> {
  const { lstat } = await import('node:fs/promises')
  const found = await lstat(path)
  return found.isSymbolicLink() ? 'link' : found.isDirectory() ? 'directory' : 'file'
}

async function defaultRealFolder(folder: string): Promise<string> {
  const { realpath } = await import('node:fs/promises')
  return realpath(folder)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
