// A lock file held for a moment, so that only one process at a time replaces the agent's stale socket file, or
// claims agent.where.
//
// The lock is a file created exclusively, naming its holder: its process ID, its start time and this boot (from /proc,
// where there is one). A lock whose holder no longer exists is taken over with the same care as dsh's own writer lock
// (see credentials.ts): whoever removes it first creates a claim file named after the lock's content and looks at the
// lock again under that claim. Without the claim, two processes could each remove "the dead lock", the second one
// removing the live lock the first had just made.
//
// The holder is judged by all three: a lock left from before a reboot (agent.where.lock is in the data folder, which
// outlives one) names a process ID that may since have been given to another process, even to the one looking, and
// would otherwise never be taken over.
import { createHash } from 'node:crypto'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootId, isAlive, processStartTime } from './processes.ts'

/** Another process held the lock for longer than the wait. */
export class LockTimeoutError extends Error {
  override name = 'LockTimeoutError'
}

/** This process, as a lock names it: `<pid> <start time> <boot id>`, `-` for what cannot be read. */
let selfLine: Promise<string> | undefined

function holderLine(): Promise<string> {
  selfLine ??= Promise.all([processStartTime(process.pid), bootId()]).then(([start, boot]) => `${process.pid} ${start ?? '-'} ${boot ?? '-'}\n`)
  return selfLine
}

/**
 * Run `operation` while holding the lock file `lock`.
 * @throws LockTimeoutError when another live process holds it for longer than `waitMs`.
 */
export async function withLock<T>(lock: string, operation: () => Promise<T>, { waitMs = 10_000 }: { waitMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + waitMs
  const line = await holderLine()
  let delay = 10
  for (;;) {
    let pending: unknown
    try {
      await writeFile(lock, line, { mode: 0o600, flag: 'wx' })
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (deletePending(code)) pending = error
      else if (code !== 'EEXIST') throw error
      else if (await removeLockOfExitedHolder(lock)) continue
    }
    // Still refused after the whole wait: not a release under way but a folder this process cannot write in.
    if (Date.now() >= deadline && pending !== undefined) throw pending
    if (Date.now() >= deadline) throw new LockTimeoutError(`Another process holds ${lock}. If nothing else of Fieldbook is running, delete that file.`)
    await sleep(delay)
    delay = Math.min(delay * 2, 100)
  }
  try {
    return await operation()
  } finally {
    await rm(lock, { force: true })
  }
}

async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || deletePending(code)) return undefined
    throw error
  }
}

/**
 * Whether an error opening the lock can be its holder's release under way: on Windows a file being deleted while
 * another handle is still open on it (an antivirus scan, the holder's own close) is in a "delete pending" state for a
 * moment, in which creating or opening a file of its name fails with EPERM (STATUS_DELETE_PENDING), not EEXIST or
 * ENOENT. Waited out like a held lock.
 */
export function deletePending(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES')
}

/** Remove the lock when the process it names is gone. @returns whether this call removed it. */
async function removeLockOfExitedHolder(lock: string): Promise<boolean> {
  const content = await readIfPresent(lock)
  if (content === undefined || !(await holderExited(lock, content))) return false
  const claim = `${lock}.takeover-${createHash('sha256').update(content).digest('hex').slice(0, 16)}`
  try {
    await writeFile(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    if ((await readIfPresent(lock)) !== content || !(await holderExited(lock, content))) return false
    await rm(lock, { force: true })
    return true
  } finally {
    await rm(claim, { force: true }).catch(() => undefined)
  }
}

/** A lock without a holder in it is left by a writer that stopped between creating it and writing it. */
const UNREADABLE_LOCK_STALE_MS = 30_000

/**
 * Whether a lock's holder is gone: it was taken in an earlier boot; the process it names no longer exists, or started
 * at another time than the lock says (its ID was given to another process); or it names none and has not changed for
 * half a minute. Anything else counts as still held. A lock that names only a process ID (as earlier versions wrote
 * it) is judged by that alone.
 */
async function holderExited(lock: string, content: string): Promise<boolean> {
  const holder = /^(\d+)(?: (\d+|-) ([0-9a-f-]+|-))?\n$/.exec(content)
  if (holder !== null) {
    const pid = Number(holder[1])
    const start = holder[2] ?? '-'
    const boot = holder[3] ?? '-'
    if (boot !== '-') {
      const current = await bootId()
      if (current !== undefined && current !== boot) return true
    }
    if (pid <= 1) return false
    if (start === '-') return pid !== process.pid && !isAlive(pid)
    if (!isAlive(pid)) return true
    const now = await processStartTime(pid)
    // A lock this very process holds is held, whatever the call that took it.
    return now !== undefined && now !== start
  }
  try {
    return Date.now() - (await stat(lock)).mtimeMs > UNREADABLE_LOCK_STALE_MS
  } catch {
    return false
  }
}
