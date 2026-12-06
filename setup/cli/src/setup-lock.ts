// One setup at a time in a Fieldbook home. Two runs at once (two VS Code windows' first runs, or a window and a
// terminal) would undo each other: one's sweep of what an install that stopped left would remove the other's install
// as it is made, and both would write Node, DeepSeek Harness and the configuration. So `fieldbook setup` and
// `fieldbook update` hold `setup.lock` in the data folder for the whole run, and setup.sh takes it before it touches
// Node (and hands it to the core it runs, which keeps its process ID and start time).
//
// The lock is a plain file created exclusively, never through a link (O_NOFOLLOW; a lock path that is a link, or not a
// plain file, is refused), holding the holder's process ID and its start time on its first line: field 22 of
// /proc/PID/stat, or without /proc (macOS) the start ps gives in UTC, as YYYYMMDDHHMMSS (startFromPs; setup.sh writes
// it the same way), so that a process ID given since to another process is not taken for the holder. A holder counts
// as there when its process exists, whoever's it is (setup.sh judges so too), and started when the lock says. A lock whose
// holder is gone is taken over under a claim file of its own (`setup.lock.claim`, created the same way), so that two
// runs that both find a dead lock do not both take it. The holder lets go of it at its end, and on a stop signal.
import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, lstatSync, openSync, readFileSync, rmSync } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { FieldbookPaths } from '@fieldbook/shared'

/** The lock's file, in the data folder (setup.sh names the same one). */
export function setupLockFile(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return join(paths.dataDir, 'setup.lock')
}

/** A process as a lock names it: its ID, and when it started (`undefined` where that cannot be told). */
export interface LockHolder {
  readonly pid: number
  readonly start: string | undefined
}

/** How processes are looked at: whether one exists, and when it started. /proc or ps, or a test's stand-in. */
export interface ProcessProbe {
  exists(pid: number): boolean
  startOf(pid: number): string | undefined
}

/**
 * This computer's processes, by /proc; where there is none (macOS), by a signal 0 (another user's counts as there) and
 * ps for the start time.
 */
export const PROC: ProcessProbe = {
  exists(pid) {
    if (process.platform === 'win32') return windowsProcessExists(pid)
    try {
      lstatSync(`/proc/${pid}`)
      return true
    } catch {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    }
  },
  startOf(pid) {
    if (process.platform === 'win32') return windowsStartOf(pid)
    if (!existsSync('/proc')) return startFromPsOf(pid)
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[22 - 3]
      return start !== undefined && /^\d+$/.test(start) ? start : undefined
    } catch {
      return undefined
    }
  },
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * When a process started, from what `ps -o lstart=` says in the C locale ("Sat Dec  5 21:27:18 2026"), as
 * YYYYMMDDHHMMSS: what setup.sh's start_of writes where there is no /proc, the same way. `undefined` for anything else.
 */
export function startFromPs(said: string | undefined): string | undefined {
  const fields = (said ?? '').trim().split(/\s+/)
  if (fields.length !== 5) return undefined
  const [, name = '', day = '', clock = '', year = ''] = fields
  const month = MONTHS.indexOf(name) + 1
  const digits = `${year}${String(month).padStart(2, '0')}${day.padStart(2, '0')}${clock.replace(/:/g, '')}`
  return month > 0 && /^\d{4}$/.test(year) && /^\d{1,2}$/.test(day) && /^\d{6}$/.test(clock.replace(/:/g, '')) && /^\d{14}$/.test(digits) ? digits : undefined
}

/**
 * When a process started by `ps -o lstart= -p PID` in the C locale and UTC (setup.sh runs with the person's TZ, and
 * sets it so too), with the system's ps (startFromPs).
 */
export function startFromPsOf(pid: number): string | undefined {
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', TZ: 'UTC0' } })
  return result.status === 0 ? startFromPs(result.stdout) : undefined
}

/** Windows: whether a process exists (a signal 0 there opens it: another account's counts, as access denied). */
function windowsProcessExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Windows: when a process started, in UTC as YYYYMMDDHHMMSS, as setup.ps1 says it (Get-Process's StartTime, through
 * Windows PowerShell); `undefined` where it cannot be told (another account's process, which only an administrator may
 * look into).
 */
export function windowsStartOf(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows'
  const script = `try { (Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('yyyyMMddHHmmss') } catch { '' }`
  const result = spawnSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
  const said = result.status === 0 ? result.stdout.trim() : ''
  return /^\d{14}$/.test(said) ? said : undefined
}

/**
 * The variable setup.ps1 names its lock's holder in (its own process ID and start time) for the core it starts: on
 * Windows no process can become another (no exec), so the core holds the lock in the bootstrap's name, and only while
 * the bootstrap is its parent.
 */
export const LOCK_HOLDER_VARIABLE = 'FIELDBOOK_SETUP_LOCK_HOLDER'

/** The bootstrap's holder the core may take as its own (LOCK_HOLDER_VARIABLE, from its parent), or undefined. */
export function bootstrapHolder(env: NodeJS.ProcessEnv, parent: number = process.ppid): LockHolder | undefined {
  const said = env[LOCK_HOLDER_VARIABLE]
  if (said === undefined) return undefined
  const holder = parseHolder(said)
  return holder.pid !== 0 && holder.pid === parent ? holder : undefined
}

/** The lock path is a link, or something else than a plain file: refused, and said. */
export class LockPathError extends Error {
  override name = 'LockPathError'
}

/** What taking the lock gave: held (with how to let it go, also at once for a signal), or another run holds it. */
export type SetupLock = { readonly held: true; release(): Promise<void>; releaseNow(): void } | { readonly held: false; readonly holder: number }

function parseHolder(text: string): LockHolder {
  const [pid, start] = (text.split('\n')[0] ?? '').trim().split(/\s+/)
  const number = Number(pid)
  return { pid: Number.isSafeInteger(number) && number > 0 ? number : 0, start: start !== undefined && /^\d+$/.test(start) ? start : undefined }
}

const notPlain = (file: string): LockPathError => new LockPathError(`${file} is not a plain file (a link, or a folder): Fieldbook does not use it as its setup lock. Remove it, then run setup again.`)

/** The holder a lock or claim file names; `undefined` when there is none. */
async function holderOf(file: string): Promise<LockHolder | undefined> {
  const found = await lstat(file).catch(() => undefined)
  if (found === undefined) return undefined
  if (!found.isFile()) throw notPlain(file)
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      return parseHolder(await handle.readFile('utf8'))
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    if (code === 'ELOOP') throw notPlain(file)
    throw error
  }
}

/** Create `file` holding `holder`, only if nothing is there (a link included), never through a link. */
async function create(file: string, holder: LockHolder): Promise<boolean> {
  let handle
  try {
    handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    await handle.writeFile(`${holder.pid}${holder.start === undefined ? '' : ` ${holder.start}`}\n`)
  } finally {
    await handle.close()
  }
  return true
}

/** The same process: the same ID, and the same start time where both say one. */
const same = (a: LockHolder | undefined, b: LockHolder): boolean => a !== undefined && a.pid === b.pid && (a.start === undefined || b.start === undefined || a.start === b.start)

/** Whether the holder a file names is there: its process exists, and started when the file says. */
function there(holder: LockHolder | undefined, probe: ProcessProbe): boolean {
  if (holder === undefined || holder.pid === 0 || !probe.exists(holder.pid)) return false
  const now = probe.startOf(holder.pid)
  return holder.start === undefined || now === undefined || now === holder.start
}

/**
 * This process, as a lock names it; on Windows, where setup.ps1 started it and named itself, the bootstrap (which holds
 * the lock already, and lets it go when this ends).
 */
export function selfHolder(probe: ProcessProbe = PROC, env: NodeJS.ProcessEnv = process.env): LockHolder {
  return (process.platform === 'win32' ? bootstrapHolder(env) : undefined) ?? { pid: process.pid, start: probe.startOf(process.pid) }
}

/**
 * Take the setup lock for this process: it may hold it already (setup.sh took it and ran this core in its place, the
 * same process), or take it, or a dead holder's.
 * @throws LockPathError where the lock's path (or its claim's) is a link, or not a plain file.
 */
export async function takeSetupLock(paths: Pick<FieldbookPaths, 'dataDir'>, self: LockHolder = selfHolder(), probe: ProcessProbe = PROC): Promise<SetupLock> {
  const lock = setupLockFile(paths)
  const claim = `${lock}.claim`
  const held: SetupLock = {
    held: true,
    release: async () => {
      if (same(await holderOf(lock).catch(() => undefined), self)) await rm(lock, { force: true })
    },
    // For a stop signal: at once, and never through a link.
    releaseNow: () => {
      try {
        if (!lstatSync(lock).isFile()) return
        const fd = openSync(lock, constants.O_RDONLY | constants.O_NOFOLLOW)
        let text: string
        try {
          text = readFileSync(fd, 'utf8')
        } finally {
          closeSync(fd)
        }
        if (same(parseHolder(text), self)) rmSync(lock, { force: true })
      } catch {
        // Gone, or not ours: nothing to let go of.
      }
    },
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await create(lock, self)) return held
    const holder = await holderOf(lock)
    if (same(holder, self)) return held
    if (there(holder, probe)) return { held: false, holder: holder?.pid ?? 0 }
    // The holder is gone (or the file names none): taken over under the claim.
    if (!(await create(claim, self))) {
      const claimer = await holderOf(claim)
      if (claimer !== undefined && !same(claimer, self) && there(claimer, probe)) return { held: false, holder: claimer.pid }
      await rm(claim, { force: true })
      continue
    }
    try {
      // Looked at again under the claim: another run may have taken it meanwhile.
      const now = await holderOf(lock)
      if (now !== undefined && there(now, probe) && !same(now, self)) return { held: false, holder: now.pid }
      await rm(lock, { force: true })
      if (await create(lock, self)) return held
    } finally {
      await rm(claim, { force: true })
    }
  }
  return { held: false, holder: (await holderOf(lock))?.pid ?? 0 }
}

/** What a run says when another holds the lock: as setup.sh says it, with the lock's file and how to clear it. */
export function setupRunningMessage(holder: number, paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return `Fieldbook's setup is running already (process ${holder}), in another window or a terminal. Wait for it to end, then run setup again. If no setup is running (one was stopped by force, and another program has its process ID now), remove ${setupLockFile(paths)}, then run setup again.`
}
