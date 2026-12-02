// A lock file held for a moment, so that only one process at a time replaces the agent's stale socket file.
//
// The lock is a file created exclusively, holding the holder's process ID. A lock whose holder no longer exists is
// taken over with the same care as dsh's own writer lock (see credentials.ts): whoever removes it first creates a
// claim file named after the lock's content and looks at the lock again under that claim. Without the claim, two
// processes could each remove "the dead lock", the second one removing the live lock the first had just made.
import { createHash } from 'node:crypto'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { isAlive } from './processes.ts'

/** Another process held the lock for longer than the wait. */
export class LockTimeoutError extends Error {
  override name = 'LockTimeoutError'
}

/**
 * Run `operation` while holding the lock file `lock`.
 * @throws LockTimeoutError when another live process holds it for longer than `waitMs`.
 */
export async function withLock<T>(lock: string, operation: () => Promise<T>, { waitMs = 10_000 }: { waitMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + waitMs
  let delay = 10
  for (;;) {
    try {
      await writeFile(lock, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (await removeLockOfExitedHolder(lock)) continue
    }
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
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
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

/** A lock without a process ID in it is left by a writer that stopped between creating it and writing it. */
const UNREADABLE_LOCK_STALE_MS = 30_000

/**
 * Whether a lock's holder is gone: the process it names no longer exists, or it names none and has not changed for
 * half a minute. Anything else counts as still held.
 */
async function holderExited(lock: string, content: string): Promise<boolean> {
  if (/^\d+\n$/.test(content)) {
    const pid = Number(content.trim())
    return pid !== process.pid && pid > 1 && !isAlive(pid)
  }
  try {
    return Date.now() - (await stat(lock)).mtimeMs > UNREADABLE_LOCK_STALE_MS
  } catch {
    return false
  }
}
