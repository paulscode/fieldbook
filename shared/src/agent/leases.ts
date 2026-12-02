// Leases: while one is held, the agent does not stop by itself. Two kinds, in the clients folder:
//   <pid>.json        held by a process while it is open (a VS Code window, a `fieldbook run`); it counts while that
//                     process lives
//   until-<id>.json   held until a time, by a client that does not stay running (`fieldbook web`: the browser keeps
//                     using the agent after the command has ended); it counts until then, or until the agent is
//                     stopped
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { isAlive } from './processes.ts'

const PROCESS_LEASE = /^([1-9][0-9]{0,9})\.json$/
const TIMED_LEASE = /^until-[0-9a-f-]{36}\.json$/

/** How many holders each lease file has in this process: two clients in one process share one file. */
const holders = new Map<string, number>()

/**
 * Take a lease for this process.
 * @param kind - what the client is, for whoever reads the folder (`cli`, `vscode`).
 * @returns a function that gives the lease up. The file goes when the last holder in this process gives it up.
 */
export async function takeLease(clientsDir: string, kind: string): Promise<() => Promise<void>> {
  const file = join(clientsDir, `${process.pid}.json`)
  holders.set(file, (holders.get(file) ?? 0) + 1)
  try {
    await mkdir(clientsDir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(file, `${JSON.stringify({ pid: process.pid, kind, since: new Date().toISOString() })}\n`, { mode: 0o600, dirMode: 0o700 })
  } catch (error) {
    release(file)
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    if (release(file)) await rm(file, { force: true })
  }
}

/** @returns whether this was the last holder. */
function release(file: string): boolean {
  const left = (holders.get(file) ?? 1) - 1
  if (left > 0) {
    holders.set(file, left)
    return false
  }
  holders.delete(file)
  return true
}

/** Take a lease that lasts until a time, whatever becomes of this process. */
export async function takeTimedLease(clientsDir: string, kind: string, durationMs: number): Promise<void> {
  const expiresAt = Date.now() + durationMs
  await mkdir(clientsDir, { recursive: true, mode: 0o700 })
  const lease = { kind, expiresAt: new Date(expiresAt).toISOString(), expiresAtMs: expiresAt }
  await writeFileAtomic(join(clientsDir, `until-${randomUUID()}.json`), `${JSON.stringify(lease)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/**
 * Count the leases that hold: those of live processes, and timed ones not yet over. The files of the others are
 * removed.
 */
export async function liveLeases(clientsDir: string, now = Date.now()): Promise<number> {
  let names: string[]
  try {
    names = await readdir(clientsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  let live = 0
  for (const name of names) {
    const file = join(clientsDir, name)
    const owner = PROCESS_LEASE.exec(name)
    if (owner !== null) {
      if (isAlive(Number(owner[1]))) live += 1
      else await rm(file, { force: true })
    } else if (TIMED_LEASE.test(name)) {
      if ((await expiryOf(file)) > now) live += 1
      else await rm(file, { force: true })
    }
  }
  return live
}

/** The end of a timed lease; 0 for one that cannot be read, which therefore no longer holds. */
async function expiryOf(file: string): Promise<number> {
  try {
    const lease = JSON.parse(await readFile(file, 'utf8')) as { expiresAtMs?: unknown }
    return typeof lease.expiresAtMs === 'number' && Number.isFinite(lease.expiresAtMs) ? lease.expiresAtMs : 0
  } catch {
    return 0
  }
}

/** Remove every timed lease: they last until their time, or until the agent is stopped. */
export async function removeTimedLeases(clientsDir: string): Promise<void> {
  let names: string[]
  try {
    names = await readdir(clientsDir)
  } catch {
    return
  }
  for (const name of names) if (TIMED_LEASE.test(name)) await rm(join(clientsDir, name), { force: true })
}
