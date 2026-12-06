// A window's side of the planted-`.git` notices (nested-git-guard.ts): it follows them with a long poll on the
// supervisor's control socket, as it follows the network questions, and dismisses one the person has read.
import type { FieldbookPaths } from '../paths.ts'
import { askControl } from './control.ts'
import type { NestedGitKind, NestedGitNotice } from './nested-git-guard.ts'

const KINDS: readonly NestedGitKind[] = ['folder', 'file', 'link', 'other', 'gitdir', 'repo-file', 'unreadable']
import { locateAgent } from './where.ts'

/** How long each long poll waits for a change. */
export const NESTED_GIT_WAIT_MS = 25_000

/** Parse a notice the supervisor sent; `undefined` when it is not one. */
export function parseNestedGitNotice(value: unknown): NestedGitNotice | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  const text = (key: string): string | undefined => (typeof v[key] === 'string' && v[key] !== '' ? v[key] : undefined)
  const id = text('id')
  const folder = text('folder')
  const path = text('path')
  const at = text('at')
  const kind = v['kind']
  const outcome = v['outcome']
  if (id === undefined || folder === undefined || path === undefined || at === undefined) return undefined
  if (typeof kind !== 'string' || !KINDS.includes(kind as NestedGitKind)) return undefined
  if (outcome !== 'moved' && outcome !== 'left' && outcome !== 'opened') return undefined
  const movedTo = text('movedTo')
  const why = text('why')
  if (outcome === 'moved' && movedTo === undefined) return undefined
  return { id, folder, path, kind: kind as NestedGitKind, outcome, at, ...(movedTo === undefined ? {} : { movedTo }), ...(why === undefined ? {} : { why }) }
}

/**
 * The notices, once they differ from version `after`, or after `waitMs`. A supervisor from before the watch has none,
 * at version -1.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function nestedGitNotices(
  paths: FieldbookPaths,
  after: { readonly version: number; readonly instance: string } | undefined,
  waitMs = NESTED_GIT_WAIT_MS,
  signal?: AbortSignal,
): Promise<{ readonly version: number; readonly instance: string; readonly notices: readonly NestedGitNotice[] }> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'nested-git-notices', ...(after === undefined ? {} : { after: after.version, instance: after.instance }), waitMs }, { timeoutMs: waitMs + 10_000, signal })
  if (answer['ok'] !== true) return { version: -1, instance: '', notices: [] }
  const version = typeof answer['version'] === 'number' ? answer['version'] : 0
  const instance = typeof answer['instance'] === 'string' ? answer['instance'] : ''
  const notices = Array.isArray(answer['notices']) ? answer['notices'].flatMap((notice) => parseNestedGitNotice(notice) ?? []) : []
  return { version, instance, notices }
}

/**
 * The person has read a notice: it goes, in every window.
 * @returns `dismissed`, or `gone` when it was no longer there.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function dismissNestedGitNotice(paths: FieldbookPaths, id: string): Promise<'dismissed' | 'gone'> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'nested-git-dismiss', noticeId: id }, { timeoutMs: 10_000 })
  return answer['ok'] === true && answer['outcome'] === 'dismissed' ? 'dismissed' : 'gone'
}

export interface NestedGitWatchOptions {
  /** The notices, each time they change (and once at the start, when there are some). */
  readonly onNotices: (notices: readonly NestedGitNotice[]) => void
  /** How long to wait before asking again after the supervisor could not be asked. */
  readonly retryMs?: number
  readonly ask?: typeof nestedGitNotices
}

/**
 * Follow the notices until stopped: a long poll after another. When the supervisor cannot be asked, it is asked again
 * after `retryMs`; the notices it had stay shown meanwhile (they say what was done to the person's files).
 * @returns a function that stops following.
 */
export function watchNestedGitNotices(paths: FieldbookPaths, options: NestedGitWatchOptions): () => void {
  const stop = new AbortController()
  const ask = options.ask ?? nestedGitNotices
  const retryMs = options.retryMs ?? 15_000
  void (async () => {
    let version: { version: number; instance: string } | undefined
    let last = ''
    while (!stop.signal.aborted) {
      let waitAfter = 0
      try {
        const found = await ask(paths, version, NESTED_GIT_WAIT_MS, stop.signal)
        if (stop.signal.aborted) return
        const key = JSON.stringify(found.notices.map((notice) => notice.id))
        if (key !== last) {
          last = key
          options.onNotices(found.notices)
        }
        // A supervisor started again is another instance: its version 3 is not this one's.
        version = { version: found.version, instance: found.instance }
        // A supervisor from before the watch: asked again later, not at once.
        if (found.version < 0) waitAfter = retryMs
      } catch {
        if (stop.signal.aborted) return
        version = undefined
        waitAfter = retryMs
      }
      if (waitAfter > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitAfter)
          stop.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true },
          )
        })
      }
    }
  })()
  return () => stop.abort()
}
