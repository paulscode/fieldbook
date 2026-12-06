// A window's "Forget this folder" on Windows: the request to the running agent's supervisor, which keeps the record of
// the folders' permissions and their queue (project-access.ts), so that the window itself never changes a folder's
// permissions, nor loads koffi to do it.
import { win32 } from 'node:path'
import { askControl, AgentUnreachableError, ControlRefusal } from '../agent/control.ts'
import type { ControlAnswer, ControlHandler } from '../agent/control.ts'
import { locateAgent } from '../agent/where.ts'
import type { FieldbookPaths } from '../paths.ts'
import { WINDOWS_FORGET_REQUEST } from './project-access.ts'
import type { WindowsProjectAccess } from './project-access.ts'

/** How a forget went: taken back; partly (what was not, in the agent's words); nothing given there to take back. */
export type ForgetOutcome =
  /** `folders`: the recorded folders it was about (this one, one that holds it, or ones inside it). */
  | { readonly kind: 'forgotten'; readonly folders: readonly string[] }
  | { readonly kind: 'incomplete'; readonly folders: readonly string[]; readonly problems: readonly string[] }
  /** Nothing recorded for this folder, one that holds it, or one inside it: nothing was given there. */
  | { readonly kind: 'none' }

/** Why a forget was not done: no agent answered, a session runs there, or the agent refused for another reason. */
export class ForgetError extends Error {
  override name = 'ForgetError'
  readonly code: 'not-running' | 'busy' | 'not-ready' | 'refused'
  constructor(code: ForgetError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** Ask the running agent to take back what its Windows sandbox was given in `folder`. */
export async function forgetWindowsFolder(paths: FieldbookPaths, folder: string): Promise<ForgetOutcome> {
  const files = await locateAgent(paths)
  let answer
  try {
    // A big folder takes a while to go through.
    answer = await askControl(files.socket, { type: WINDOWS_FORGET_REQUEST, folder }, { timeoutMs: 10 * 60_000 })
  } catch (error) {
    if (error instanceof AgentUnreachableError) throw new ForgetError('not-running', "Fieldbook's agent is not running here.")
    throw error
  }
  if (answer['ok'] !== true) {
    const refusal = answer['error'] as { code?: unknown; message?: unknown } | undefined
    throw new ForgetError(refusal?.code === 'busy' ? 'busy' : refusal?.code === 'not-ready' ? 'not-ready' : 'refused', typeof refusal?.message === 'string' ? refusal.message : 'The agent refused.')
  }
  if (answer['outcome'] === 'none') return { kind: 'none' }
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : [])
  const problems = strings(answer['problems'])
  const folders = strings(answer['folders'])
  return answer['outcome'] === 'forgotten' && problems.length === 0 ? { kind: 'forgotten', folders } : { kind: 'incomplete', folders, problems }
}

/**
 * The supervisor's answer to `windows-forget {folder}`: take back the sandbox's permissions in a folder and the recorded
 * folders that hold it or are inside it (WindowsProjectAccess.forgetUnlessRunning), not while a session runs in one
 * (`busy`). `none` only where this install has no Windows sandbox; where it has one and the record of the folders'
 * permissions is not read yet (or could not be), refused (`not-ready`): nothing is said to be gone that was not taken
 * back.
 */
export function windowsForgetHandler(supervisor: { readonly access: () => Pick<WindowsProjectAccess, 'forgetUnlessRunning'> | undefined; readonly hasWindowsSandbox: () => Promise<boolean> }): ControlHandler {
  return async (request): Promise<ControlAnswer> => {
    const folder = request['folder']
    // A folder on a drive, as sessions run in (session-folder.ts refuses the others).
    if (typeof folder !== 'string' || folder.length === 0 || folder.length > 32_767 || !/^[A-Za-z]:\\/.test(folder) || !win32.isAbsolute(folder) || folder.includes('\0')) {
      throw new ControlRefusal('bad-request', 'The folder to forget is named by its full path, on a drive.')
    }
    const access = supervisor.access()
    if (access === undefined) {
      if (!(await supervisor.hasWindowsSandbox())) return { outcome: 'none', folders: [], problems: [] }
      throw new ControlRefusal('not-ready', "The agent has not read its record of the folders' permissions yet (it does when a session first starts), or could not: try again once a session has started; fieldbook doctor says more.")
    }
    const outcome = await access.forgetUnlessRunning(folder)
    if (outcome === 'busy') throw new ControlRefusal('busy', 'A session is running in this folder (or one that holds it, or is inside it): stop it, then forget the folder.')
    return { outcome: outcome.folders.length === 0 ? 'none' : outcome.failed.length === 0 ? 'forgotten' : 'incomplete', folders: outcome.folders.slice(0, 50), problems: outcome.failed.slice(0, 20) }
  }
}
