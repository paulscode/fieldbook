// A client's side of the network questions (network.ts): a window or `fieldbook run` follows the questions the
// supervisor's proxy asks, with a long poll on the control socket, and answers them. Following them is also what
// tells the supervisor that someone is there to ask: with nobody following, a question is refused after a while.
import { askControl } from '../agent/control.ts'
import { locateAgent } from '../agent/where.ts'
import type { FieldbookPaths } from '../paths.ts'
import type { NetworkQuestion } from './policy.ts'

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

export interface NetworkWatchOptions {
  /** The questions waiting, each time they change (and once at the start). */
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
        const key = JSON.stringify([found.mode, found.questions.map((question) => question.id)])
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
