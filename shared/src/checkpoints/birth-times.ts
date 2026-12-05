// Whether a file system reports real birth times: undo removes a folder it emptied only where the file system says
// the folder was born after the turn began (restore.ts, bornAfter).
//
// Node gives a birth time from statx. Where the file system keeps none, it is 0; where statx is not there at all, libuv
// puts the change time in its place. So a birth time equal to the change time may be made up, and is not taken as one,
// unless the file system was seen to keep real ones: a folder made and filled within one tick of its clock
// (`mkdir -p x && echo > x/f`) has the two equal, and is born in the turn all the same.
//
// That is seen once per file system (by device, for the life of the process): a folder is made in one of Fieldbook's
// own folders on that device (never in the project), the clock is let move, a file is made in the folder (which
// changes it), and its times are read again. A real birth time stayed where it was while the change time moved on; a
// made-up one moved with it, and a missing one is 0. Where none of Fieldbook's folders is on that device, or the
// probe fails, nothing is proved, and only a birth time unlike the change time counts, as before.
import { randomBytes } from 'node:crypto'
import { stat, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeOwnFolder } from '../own-folders.ts'

/** How long the probe waits, at most, for the file system's clock to move. */
const PROBE_MS = 3000

/** Between two tries to change the probe's folder. */
const STEP_MS = 15

/** The probe's results, by device. */
const known = new Map<number, Promise<boolean>>()

/** The times the probe compares. */
interface Times {
  readonly birthtimeMs: number
  readonly ctimeMs: number
}

/**
 * What one probe saw: real birth times where the birth time is there, stayed as it was, and the change time moved
 * away from it.
 */
export function provesRealBirthTimes(made: Times, changed: Times): boolean {
  return made.birthtimeMs > 0 && changed.birthtimeMs === made.birthtimeMs && changed.ctimeMs !== made.ctimeMs && changed.ctimeMs !== changed.birthtimeMs
}

/**
 * Whether the file system of a device reports real birth times, probed in the first of `ownFolders` on that device
 * (Fieldbook's own, existing ones; none is made) and remembered for the device.
 * @returns `false` where nothing proved it: no such folder, a probe that failed, or birth times that are 0 or move.
 */
export function realBirthTimes(device: number, ownFolders: readonly string[]): Promise<boolean> {
  let found = known.get(device)
  if (found === undefined) {
    found = probe(device, ownFolders).catch(() => false)
    known.set(device, found)
  }
  return found
}

/** For tests: forget what was probed. */
export function forgetBirthTimes(): void {
  known.clear()
}

async function probe(device: number, ownFolders: readonly string[]): Promise<boolean> {
  for (const folder of ownFolders) {
    const status = await stat(folder).catch(() => undefined)
    if (status?.isDirectory() !== true || status.dev !== device) continue
    return probeIn(folder)
  }
  return false
}

/** Make a folder in `folder`, let the clock move, change it, and compare. The folder goes again whatever happens. */
export async function probeIn(folder: string): Promise<boolean> {
  const probeFolder = join(folder, `.birth-probe-${randomBytes(6).toString('hex')}`)
  await makeOwnFolder(probeFolder)
  try {
    const made = await stat(probeFolder)
    if (made.birthtimeMs <= 0) return false
    const deadline = Date.now() + PROBE_MS
    for (let step = 0; Date.now() < deadline; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, STEP_MS))
      await writeFile(join(probeFolder, String(step)), '')
      const changed = await stat(probeFolder)
      if (changed.ctimeMs !== made.ctimeMs) return provesRealBirthTimes(made, changed)
    }
    // The clock did not move in all that time: nothing is proved.
    return false
  } finally {
    await rm(probeFolder, { recursive: true, force: true }).catch(() => undefined)
  }
}
