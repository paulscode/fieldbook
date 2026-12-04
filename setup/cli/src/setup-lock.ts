// One setup at a time in a Fieldbook home. Two runs at once (two VS Code windows' first runs, or a window and a
// terminal) would undo each other: one's sweep of what an install that stopped left would remove the other's install
// as it is made, and both would write Node, DeepSeek Harness and the configuration. So `fieldbook setup` and
// `fieldbook update` hold `setup.lock` in the data folder for the whole run, and setup.sh takes it before it touches
// Node (and hands it to the core it runs, which keeps its process ID).
//
// The lock is a file created exclusively, holding the holder's process ID on its first line. A lock whose holder is
// gone is taken over under a claim file of its own (`setup.lock.claim`, created exclusively, also naming its holder),
// so that two runs that both find a dead lock do not both take it: only the one that made the claim removes the dead
// lock and makes its own. A claim whose holder is gone is removed by the next run that looks.
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FieldbookPaths } from '@fieldbook/shared'

/** Whether a process of this ID runs (one of another user's counts: it is not ours to take over). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The lock's file, in the data folder (setup.sh names the same one). */
export function setupLockFile(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return join(paths.dataDir, 'setup.lock')
}

/** What taking the lock gave: held (with how to let it go), or another run holds it. */
export type SetupLock = { readonly held: true; release(): Promise<void> } | { readonly held: false; readonly holder: number }

/** The process ID a lock or claim file names, or `undefined` when it names none (or cannot be read). */
async function holderOf(file: string): Promise<number | undefined> {
  const text = await readFile(file, 'utf8').catch(() => undefined)
  const pid = Number((text ?? '').split(/\s/)[0])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/** Create `file` holding `pid`, only if it is not there. */
async function create(file: string, pid: number): Promise<boolean> {
  try {
    await writeFile(file, `${pid}\n`, { flag: 'wx', mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

/**
 * Take the setup lock for this process: it may hold it already (setup.sh took it and ran this core in its place), or
 * take it, or a dead holder's. `alive` tells whether a process runs (a test's stand-in).
 */
export async function takeSetupLock(paths: Pick<FieldbookPaths, 'dataDir'>, pid: number = process.pid, alive: (pid: number) => boolean = isAlive): Promise<SetupLock> {
  const lock = setupLockFile(paths)
  const claim = `${lock}.claim`
  const held: SetupLock = {
    held: true,
    release: async () => {
      if ((await holderOf(lock)) === pid) await rm(lock, { force: true })
    },
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await create(lock, pid)) return held
    const holder = await holderOf(lock)
    if (holder === pid) return held
    if (holder !== undefined && alive(holder)) return { held: false, holder }
    // The holder is gone (or the file names none): taken over under the claim.
    if (!(await create(claim, pid))) {
      const claimer = await holderOf(claim)
      if (claimer !== undefined && claimer !== pid && alive(claimer)) return { held: false, holder: claimer }
      await rm(claim, { force: true })
      continue
    }
    try {
      // Looked at again under the claim: another run may have taken it meanwhile.
      const now = await holderOf(lock)
      if (now !== undefined && now !== holder && alive(now)) return { held: false, holder: now }
      await rm(lock, { force: true })
      if (await create(lock, pid)) return held
    } finally {
      await rm(claim, { force: true })
    }
  }
  const holder = (await holderOf(lock)) ?? 0
  return { held: false, holder }
}

/** What a run says when another holds the lock. */
export function setupRunningMessage(holder: number): string {
  return `Fieldbook's setup is running already (process ${holder}), in another window or a terminal. Wait for it to end, then run setup again.`
}
