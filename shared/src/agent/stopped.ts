// "Stopped on purpose": the person stopped the agent (`fieldbook agent stop`, which leaves this word before it stops
// it), and no VS Code window is to start it again by itself until the person says so ("Start the agent", or any
// command that starts it). fieldbook setup, update and uninstall leave it too, when they stop the agent. A small
// file in the runtime folder: it goes at log-out with the agent's other files where that folder is $XDG_RUNTIME_DIR's.
//
// Whatever starts a supervisor clears it (the supervisor itself, once it serves: supervisor.ts; and `fieldbook agent
// start`); a window that finds it, and no agent running, says the agent is stopped instead of starting it.
import { readFile, rm, rename } from 'node:fs/promises'
import { writeOwnFile } from '../own-folders.ts'
import { join } from 'node:path'
import type { FieldbookPaths } from '../paths.ts'
import { makeRunFolder } from './run-folder.ts'

/** Who stopped the agent, and when. */
export interface StoppedOnPurpose {
  /** When, in ms since 1970. */
  readonly at: number
  /** What stopped it, in the person's words: `fieldbook agent stop`. */
  readonly by: string
}

/** The marker's file, in the runtime folder of a Fieldbook home. */
export function stoppedOnPurposePath(paths: FieldbookPaths): string {
  return join(paths.runDir, 'stopped-on-purpose.json')
}

/**
 * Leave the marker: windows do not start the agent again by themselves. The runtime folder is made, or checked, as
 * the supervisor makes it (makeRunFolder): never written through a link, nor into a folder of another user's.
 * @throws RunFolderError when the runtime folder is not one Fieldbook uses.
 */
export async function markStoppedOnPurpose(paths: FieldbookPaths, by: string, now: number = Date.now()): Promise<void> {
  await makeRunFolder(paths.runDir)
  const file = stoppedOnPurposePath(paths)
  const temporary = `${file}.${process.pid}.tmp`
  await writeOwnFile(temporary, `${JSON.stringify({ at: now, by } satisfies StoppedOnPurpose)}\n`)
  await rename(temporary, file)
}

/** The marker, when the agent was stopped on purpose; `undefined` otherwise (or when it cannot be read). */
export async function readStoppedOnPurpose(paths: FieldbookPaths): Promise<StoppedOnPurpose | undefined> {
  let text: string
  try {
    text = await readFile(stoppedOnPurposePath(paths), 'utf8')
  } catch {
    return undefined
  }
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null) return undefined
    const { at, by } = value as { at?: unknown; by?: unknown }
    return { at: typeof at === 'number' && Number.isFinite(at) ? at : 0, by: typeof by === 'string' && by.length <= 200 ? by : 'Fieldbook' }
  } catch {
    // A marker that cannot be read still says the agent was stopped on purpose.
    return { at: 0, by: 'Fieldbook' }
  }
}

/** Take the marker away: the agent may be started again by anything that needs it. */
export async function clearStoppedOnPurpose(paths: FieldbookPaths): Promise<void> {
  await rm(stoppedOnPurposePath(paths), { force: true })
}
