// A client's side of the network questions (network.ts): a window or `fieldbook run` follows the questions the
// supervisor's proxy asks, with a long poll on the control socket, and answers them. Following them is also what
// tells the supervisor that someone is there to ask: with nobody following, a question is refused after a while.
import { askControl } from '../agent/control.ts'
import { locateAgent } from '../agent/where.ts'
import type { FieldbookPaths } from '../paths.ts'
import type { NetworkQuestion, SiteAnswer } from './policy.ts'

/** What the supervisor says of its proxy: `off` when commands do not go through it. */
export type NetworkMode = 'per-site' | 'every-site' | 'off'

export interface NetworkQuestions {
  readonly mode: NetworkMode
  readonly version: number
  readonly questions: readonly NetworkQuestion[]
}

/** What a question about the local network says when the person had allowed the site as one on the internet. */
export function rebindingWords(question: Pick<NetworkQuestion, 'label' | 'addresses'>): string {
  return `You allowed ${question.label} as a site on the internet; its name now leads into your local network (${question.addresses.join(', ')}). Allow only if ${question.label} is a host of yours.`
}

/** How long each long poll waits for a change. */
export const POLL_WAIT_MS = 25_000

/** Parse a question the supervisor sent; `undefined` when it is not one. */
export function parseNetworkQuestion(value: unknown): NetworkQuestion | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  const text = (key: string): string | undefined => (typeof v[key] === 'string' && v[key] !== '' ? v[key] : undefined)
  const id = text('id')
  const sessionId = text('sessionId')
  const host = text('host')
  const label = text('label')
  const askedAt = text('askedAt')
  const port = v['port']
  const addresses = v['addresses']
  if (id === undefined || sessionId === undefined || host === undefined || label === undefined || askedAt === undefined) return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 || typeof v['lan'] !== 'boolean') return undefined
  if (!Array.isArray(addresses) || !addresses.every((address) => typeof address === 'string')) return undefined
  return {
    id,
    sessionId,
    askingSessionId: text('askingSessionId') ?? sessionId,
    folder: text('folder'),
    host,
    port,
    label,
    lan: v['lan'],
    addresses: addresses as string[],
    // A supervisor from before questions by name looked every name up first.
    lookedUp: v['lookedUp'] !== false,
    allowedAsInternet: v['allowedAsInternet'] === true,
    askedAt,
  }
}

/**
 * The questions waiting, once they differ from version `after`, or after `waitMs`.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function networkQuestions(paths: FieldbookPaths, after: number | undefined, waitMs = POLL_WAIT_MS, signal?: AbortSignal, counts = true): Promise<NetworkQuestions> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'network-questions', ...(after === undefined ? {} : { after }), waitMs, ...(counts ? {} : { counts: false }) }, { timeoutMs: waitMs + 10_000, signal })
  if (answer['ok'] !== true) {
    // A supervisor from before the proxy does not know the request: no proxy there.
    return { mode: 'off', version: 0, questions: [] }
  }
  const mode = answer['mode'] === 'per-site' || answer['mode'] === 'every-site' ? answer['mode'] : 'off'
  const version = typeof answer['version'] === 'number' ? answer['version'] : 0
  const questions = Array.isArray(answer['questions']) ? answer['questions'].flatMap((question) => parseNetworkQuestion(question) ?? []) : []
  return { mode, version, questions }
}

/**
 * Answer a question: allow its site for the session, or not. With `once`, a no refuses the connections waiting and
 * keeps nothing, so the site is asked about again next time.
 * @returns `allowed`, `denied`, or `gone` when it no longer waits (answered elsewhere, or over).
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function answerNetworkQuestion(paths: FieldbookPaths, id: string, allow: boolean, { once = false }: { once?: boolean } = {}): Promise<'allowed' | 'denied' | 'gone' | 'waiting'> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'network-answer', questionId: id, allow, ...(once ? { once: true } : {}) }, { timeoutMs: 10_000 })
  const outcome = answer['outcome']
  return answer['ok'] === true && (outcome === 'allowed' || outcome === 'denied' || outcome === 'waiting') ? outcome : 'gone'
}

/** Parse what the supervisor keeps of a site (`network-sites`); `undefined` when it is not that. */
export function parseSiteAnswer(value: unknown): SiteAnswer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  const site = v['site'] as Record<string, unknown> | null | undefined
  const host = typeof site === 'object' && site !== null ? site['host'] : undefined
  const port = typeof site === 'object' && site !== null ? site['port'] : undefined
  const label = v['label']
  const addresses = v['addresses']
  if (typeof host !== 'string' || host === '' || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (typeof label !== 'string' || label === '' || !Array.isArray(addresses) || !addresses.every((address) => typeof address === 'string')) return undefined
  const flag = (key: string): boolean => v[key] === true
  return { site: { host, port }, label, allowed: flag('allowed'), denied: flag('denied'), internet: flag('internet'), lan: flag('lan'), addresses: addresses as string[], at: typeof v['at'] === 'string' ? v['at'] : '' }
}

/**
 * What a session's commands have been allowed or denied, site by site (its subagents' answers are the session's).
 * Empty when the supervisor has no proxy.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function networkSites(paths: FieldbookPaths, sessionId: string): Promise<readonly SiteAnswer[]> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'network-sites', sessionId }, { timeoutMs: 10_000 })
  if (answer['ok'] !== true || !Array.isArray(answer['sites'])) return []
  return answer['sites'].flatMap((site) => parseSiteAnswer(site) ?? [])
}

/**
 * Forget the answer for a session's site: its next connection asks again, and the connections it let through are
 * closed. @returns `forgotten`, or `gone` when there was no such answer (forgotten elsewhere, or the session is over).
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function forgetNetworkSite(paths: FieldbookPaths, sessionId: string, site: { readonly host: string; readonly port: number }): Promise<'forgotten' | 'gone'> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'network-forget', sessionId, host: site.host, port: site.port }, { timeoutMs: 10_000 })
  return answer['ok'] === true && answer['outcome'] === 'forgotten' ? 'forgotten' : 'gone'
}

export interface NetworkWatchOptions {
  /** The questions waiting, each time they change or an answer is forgotten (and once at the start). */
  readonly onQuestions: (questions: readonly NetworkQuestion[], mode: NetworkMode) => void
  /** How long to wait before asking again after the supervisor could not be asked, or has no proxy. */
  readonly retryMs?: number
  readonly ask?: typeof networkQuestions
  /** Count as a client there to answer: false for one that cannot (fieldbook run with no terminal). True by default. */
  readonly counts?: boolean
}

/**
 * Follow the questions until stopped: a long poll after another. When the supervisor cannot be asked, or has no
 * proxy, it is asked again after `retryMs`.
 * @returns a function that stops following.
 */
export function watchNetworkQuestions(paths: FieldbookPaths, options: NetworkWatchOptions): () => void {
  const stop = new AbortController()
  const ask = options.ask ?? networkQuestions
  const retryMs = options.retryMs ?? 15_000
  void (async () => {
    let version: number | undefined
    let last = ''
    while (!stop.signal.aborted) {
      let waitAfter = 0
      try {
        const found = await ask(paths, version, POLL_WAIT_MS, stop.signal, options.counts ?? true)
        if (stop.signal.aborted) return
        // The version too: an answer forgotten changes it with no question coming or going, and a window's list of
        // the sites answered is asked for again then.
        const key = JSON.stringify([found.mode, found.version, found.questions.map((question) => question.id)])
        if (key !== last) {
          last = key
          options.onQuestions(found.questions, found.mode)
        }
        version = found.version
        if (found.mode === 'off') waitAfter = retryMs
      } catch {
        // Not running, or not answering: asked again later. Until then nothing is shown as waiting.
        if (stop.signal.aborted) return
        if (last !== '') {
          last = ''
          options.onQuestions([], 'off')
        }
        version = undefined
        waitAfter = retryMs
      }
      if (waitAfter > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitAfter)
          stop.signal.addEventListener('abort', () => {
            clearTimeout(timer)
            resolve()
          }, { once: true })
        })
      }
    }
  })()
  return () => stop.abort()
}
