// A window's "Forget this folder" on Windows: the request to the running agent's supervisor, which keeps the record of
// the folders' permissions and their queue (project-access.ts), so that the window itself never changes a folder's
// permissions, nor loads koffi to do it.
import { askControl, AgentUnreachableError } from '../agent/control.ts'
import { locateAgent } from '../agent/where.ts'
import type { FieldbookPaths } from '../paths.ts'
import { WINDOWS_FORGET_REQUEST } from './project-access.ts'

/** How a forget went: taken back; partly (what was not, in the agent's words); nothing given there to take back. */
export type ForgetOutcome =
  | { readonly kind: 'forgotten' }
  | { readonly kind: 'incomplete'; readonly problems: readonly string[] }
  | { readonly kind: 'none' }

/** Why a forget was not done: no agent answered, a session runs there, or the agent refused for another reason. */
export class ForgetError extends Error {
  override name = 'ForgetError'
  readonly code: 'not-running' | 'busy' | 'refused'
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
    throw new ForgetError(refusal?.code === 'busy' ? 'busy' : 'refused', typeof refusal?.message === 'string' ? refusal.message : 'The agent refused.')
  }
  if (answer['outcome'] === 'none') return { kind: 'none' }
  const problems = Array.isArray(answer['problems']) ? answer['problems'].filter((each): each is string => typeof each === 'string') : []
  return answer['outcome'] === 'forgotten' && problems.length === 0 ? { kind: 'forgotten' } : { kind: 'incomplete', problems }
}
