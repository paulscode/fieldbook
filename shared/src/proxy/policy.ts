// Which sites a session's commands may reach through the proxy, and the questions that decide it (PLAN §4.5).
//
// "Ask per site": the first time a session's command reaches a site (a host and a port), the person is asked
// "Allow registry.npmjs.org for this session?", and nothing goes through until they answer; the answer lasts as long
// as the session does in this supervisor. "Every site": every site on the internet goes through without a question.
// In both, a host on the person's own network goes through only when they allow it by name (a question that says it
// is on their network, with the addresses), and an address the proxy never reaches (addresses.ts) never does,
// whatever was allowed. A session's subagents share its answers: their commands work for its turns.
//
// Each connection resolves the name once, here, judges every address, and connects only to one it judged: a site
// allowed as one on the internet that now leads to the local network is refused (no DNS rebinding), and one allowed
// on the local network goes only to the addresses the person was shown, or is asked about again.
//
// The questions go to whoever asks for them on the supervisor's control socket (`network-questions`, a long poll):
// the windows and `fieldbook run`. One with nobody asking for them is refused after NO_CLIENT_MS, and one nobody
// answers after ANSWER_WAIT_MS; neither is kept as an answer, so the next connection asks again.
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { classifyAddress, sameAddress } from './addresses.ts'
import type { AddressVerdict } from './addresses.ts'
import { isLocalName, siteKey, siteLabel } from './sites.ts'
import type { Site } from './sites.ts'

export type ProxyMode = 'per-site' | 'every-site'

/** A question for the person, as the control socket hands it out. */
export interface NetworkQuestion {
  readonly id: string
  /** The session whose answers it decides: the session itself, or the one a subagent works for. */
  readonly sessionId: string
  /** The session whose command asked (a subagent's, perhaps). */
  readonly askingSessionId: string
  /** That session's folder, as dsh lists it, when known: a window shows the card where the folder is open. */
  readonly folder: string | undefined
  readonly host: string
  readonly port: number
  /** `host`, or `host:port` when the port is not 443. */
  readonly label: string
  /** The host is on the person's own network: the card says so, with its addresses. */
  readonly lan: boolean
  /** The addresses the host has now: those the answer allows, for a host on the local network. */
  readonly addresses: readonly string[]
  readonly askedAt: string
}

/** An answer kept for a session and a site. */
export interface SiteAnswer {
  readonly site: Site
  readonly label: string
  readonly allowed: boolean
  /** Allowed as a host on the local network, at these addresses only. */
  readonly lan: boolean
  readonly addresses: readonly string[]
  readonly at: string
}

/** What a connection may do: connect to one of `addresses`, or not, with a status and a reason for the command. */
export type Verdict =
  | { readonly ok: true; readonly addresses: readonly string[] }
  | { readonly ok: false; readonly status: 403 | 502 | 503 | 504; readonly reason: string; readonly code: VerdictCode }

export type VerdictCode = 'never' | 'lan-address' | 'denied' | 'rebound' | 'nobody' | 'unanswered' | 'busy' | 'not-found' | 'gone'

export interface SessionInfo {
  /** The session whose answers count: the session itself, or the root of its subagents' tree. */
  readonly root: string
  readonly folder: string | undefined
}

export interface PolicyOptions {
  readonly mode: ProxyMode
  /** Every address a name has now (Node's dns.lookup with `all`, in the supervisor). */
  readonly resolve: (host: string, signal: AbortSignal) => Promise<readonly string[]>
  /** What an address is (addresses.ts): tests stand in for it, to have loopback test servers count as sites. */
  readonly classify?: (address: string) => AddressVerdict
  /** The Outcrop server: no port of it but this one is reached through the proxy. */
  readonly server?: { readonly host: string; readonly port: number } | undefined
  /** The session a session's answers belong to, and its folder. */
  readonly sessionInfo: (sessionId: string) => Promise<SessionInfo>
  readonly log?: (line: string) => void
  /** How long a question waits when nobody asks for questions: refused then. 30 s when left out. */
  readonly noClientMs?: number
  /** How long a question waits for an answer at most. Ten minutes when left out. */
  readonly answerWaitMs?: number
}

/** The most questions one session may have waiting at once; a connection to another site is refused. */
export const MAX_WAITING_PER_SESSION = 8

/** The most answers kept per session: past that, a new site is refused, as if denied, until the session is over. */
export const MAX_ANSWERS_PER_SESSION = 256

/** How long looking up a name may take. */
const RESOLVE_MS = 10_000

/** A client that asked for questions this recently counts as there, between two of its long polls. */
const CLIENT_GRACE_MS = 15_000

interface Waiting {
  readonly question: NetworkQuestion
  readonly key: string
  readonly settle: (outcome: 'answered' | 'nobody' | 'unanswered' | 'gone') => void
  readonly done: Promise<'answered' | 'nobody' | 'unanswered' | 'gone'>
  readonly timer: NodeJS.Timeout
}

export class NetworkPolicy {
  readonly #options: PolicyOptions
  readonly #classify: (address: string) => AddressVerdict
  /** Answers by session (root), then by siteKey. */
  readonly #answers = new Map<string, Map<string, SiteAnswer>>()
  readonly #waiting = new Map<string, Waiting>()
  #version = 0
  readonly #listeners = new Set<() => void>()
  /** Long polls under way, and when the last one ended. */
  #polling = 0
  #lastPollAt = 0

  constructor(options: PolicyOptions) {
    this.#options = options
    this.#classify = options.classify ?? classifyAddress
  }

  get mode(): ProxyMode {
    return this.#options.mode
  }

  /**
   * Whether a session's command may reach a site now, and where: asks the person when that is theirs to decide, and
   * waits for the answer (or until `signal` aborts: the connection closed; the question stays).
   */
  async check(sessionId: string, site: Site, signal: AbortSignal): Promise<Verdict> {
    const label = siteLabel(site)
    const refuse = (status: 403 | 502 | 503 | 504, code: VerdictCode, reason: string): Verdict => ({ ok: false, status, code, reason })
    if (isLocalName(site.host)) return refuse(403, 'never', `${label} is this computer, which commands never reach through Fieldbook's proxy.`)
    let addresses: readonly string[]
    try {
      addresses = isIP(site.host) !== 0 ? [site.host] : await this.#resolve(site.host, signal)
    } catch {
      return refuse(502, 'not-found', `Fieldbook's proxy could not find the address of ${site.host}.`)
    }
    if (addresses.length === 0) return refuse(502, 'not-found', `Fieldbook's proxy could not find the address of ${site.host}.`)
    const server = await this.#serverAddresses(signal)
    const judged = addresses.map((address) => ({ address, verdict: this.#judge(address, site.port, server) }))
    const publicOnes = judged.filter((entry) => entry.verdict.kind === 'public').map((entry) => entry.address)
    const lanOnes = judged.filter((entry) => entry.verdict.kind === 'lan').map((entry) => entry.address)
    if (publicOnes.length === 0 && lanOnes.length === 0) {
      const why = judged[0]?.verdict.why ?? 'an address commands never reach'
      return refuse(403, 'never', `${label} is ${why} (${addresses.join(', ')}), which commands never reach through Fieldbook's proxy, whatever is allowed.`)
    }
    if (publicOnes.length === 0 && isIP(site.host) !== 0) {
      return refuse(403, 'lan-address', `${label} is an address on your local network. A command reaches a host there only by a name the person allows.`)
    }
    const info = await this.#options.sessionInfo(sessionId)
    const key = siteKey(site)
    for (let round = 0; round < 3; round += 1) {
      const answer = this.#answers.get(info.root)?.get(key)
      if (answer !== undefined) {
        if (!answer.allowed) return refuse(403, 'denied', `The person did not allow ${label} for this session.`)
        if (publicOnes.length > 0) return { ok: true, addresses: publicOnes }
        if (!answer.lan) {
          return refuse(403, 'rebound', `${label} was allowed as a site on the internet, but its name now leads to your local network (${lanOnes.join(', ')}), so Fieldbook's proxy refused it.`)
        }
        const shown = lanOnes.filter((address) => answer.addresses.some((allowed) => sameAddress(allowed, address)))
        if (shown.length > 0) return { ok: true, addresses: shown }
        // Allowed on the local network, but at other addresses than those the person was shown: asked again.
      } else if (publicOnes.length > 0 && this.mode === 'every-site') {
        return { ok: true, addresses: publicOnes }
      }
      const lan = publicOnes.length === 0
      const outcome = await this.#ask(info, sessionId, site, lan, lan ? lanOnes : publicOnes, signal)
      if (outcome === 'busy') return refuse(503, 'busy', `This session already has ${MAX_WAITING_PER_SESSION} sites waiting for the person's answer, so ${label} was refused. Try again once they are answered.`)
      if (outcome === 'nobody') return refuse(403, 'nobody', `Nobody was there to ask whether ${label} may be reached (no Fieldbook window and no fieldbook run is open), so it was refused. It is asked again next time.`)
      if (outcome === 'unanswered') return refuse(504, 'unanswered', `The person did not answer whether ${label} may be reached, so it was refused. It is asked again next time.`)
      if (outcome === 'gone') return refuse(503, 'gone', `The session ended before the person answered whether ${label} may be reached.`)
      if (outcome === 'aborted') return refuse(503, 'gone', 'The connection closed before the person answered.')
    }
    return refuse(403, 'denied', `${label} could not be allowed for this session.`)
  }

  /** What an address is for a site's port: the Outcrop server's addresses are never reached on another port. */
  #judge(address: string, port: number, server: readonly string[]): AddressVerdict {
    const verdict = this.#classify(address)
    if (verdict.kind === 'never') return verdict
    const serverPort = this.#options.server?.port
    if (serverPort !== undefined && port !== serverPort && server.some((serverAddress) => sameAddress(serverAddress, address))) {
      return { kind: 'never', why: "your Outcrop server, on a port other than the one the agent uses" }
    }
    return verdict
  }

  async #serverAddresses(signal: AbortSignal): Promise<readonly string[]> {
    const host = this.#options.server?.host
    if (host === undefined) return []
    if (isIP(host) !== 0) return [host]
    try {
      return await this.#resolve(host, signal)
    } catch {
      return []
    }
  }

  async #resolve(host: string, signal: AbortSignal): Promise<readonly string[]> {
    const timeout = AbortSignal.timeout(RESOLVE_MS)
    return this.#options.resolve(host, AbortSignal.any([signal, timeout]))
  }

  async #ask(info: SessionInfo, askingSessionId: string, site: Site, lan: boolean, addresses: readonly string[], signal: AbortSignal): Promise<'answered' | 'nobody' | 'unanswered' | 'gone' | 'busy' | 'aborted'> {
    const key = `${info.root}\0${siteKey(site)}\0${lan ? 'lan' : 'public'}`
    let waiting = this.#waiting.get(key)
    if (waiting === undefined) {
      const ofSession = [...this.#waiting.values()].filter((entry) => entry.question.sessionId === info.root).length
      if (ofSession >= MAX_WAITING_PER_SESSION) return 'busy'
      if ((this.#answers.get(info.root)?.size ?? 0) >= MAX_ANSWERS_PER_SESSION) return 'busy'
      waiting = this.#newQuestion(key, {
        id: randomUUID(),
        sessionId: info.root,
        askingSessionId,
        folder: info.folder,
        host: site.host,
        port: site.port,
        label: siteLabel(site),
        lan,
        addresses: [...addresses],
        askedAt: new Date().toISOString(),
      })
    }
    if (signal.aborted) return 'aborted'
    let onAbort: () => void = () => undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([waiting.done, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  #newQuestion(key: string, question: NetworkQuestion): Waiting {
    let settle: Waiting['settle'] = () => undefined
    const done = new Promise<'answered' | 'nobody' | 'unanswered' | 'gone'>((resolve) => {
      settle = resolve
    })
    const askedAt = Date.now()
    const noClientMs = this.#options.noClientMs ?? 30_000
    const answerWaitMs = this.#options.answerWaitMs ?? 10 * 60_000
    let sawClient = this.#clientThere()
    const timer = setInterval(() => {
      sawClient ||= this.#clientThere()
      const waited = Date.now() - askedAt
      if (!sawClient && waited >= noClientMs) this.#end(key, 'nobody')
      else if (waited >= answerWaitMs) this.#end(key, 'unanswered')
    }, Math.max(50, Math.min(1000, Math.floor(noClientMs / 4))))
    timer.unref()
    const waiting: Waiting = { question, key, settle, done, timer }
    this.#waiting.set(key, waiting)
    this.#options.log?.(`network: session ${question.sessionId} asks for ${question.label}${question.lan ? ' (on the local network)' : ''}`)
    this.#changed()
    return waiting
  }

  #end(key: string, outcome: 'answered' | 'nobody' | 'unanswered' | 'gone'): void {
    const waiting = this.#waiting.get(key)
    if (waiting === undefined) return
    clearInterval(waiting.timer)
    this.#waiting.delete(key)
    if (outcome !== 'answered') this.#options.log?.(`network: ${waiting.question.label} for session ${waiting.question.sessionId}: ${outcome === 'nobody' ? 'nobody was there to ask' : outcome === 'unanswered' ? 'not answered in time' : 'the session ended'}`)
    waiting.settle(outcome)
    this.#changed()
  }

  #clientThere(): boolean {
    return this.#polling > 0 || Date.now() - this.#lastPollAt < CLIENT_GRACE_MS
  }

  #changed(): void {
    this.#version += 1
    for (const listener of [...this.#listeners]) listener()
  }

  /** The questions waiting now. */
  questions(): NetworkQuestion[] {
    return [...this.#waiting.values()].map((waiting) => waiting.question)
  }

  /**
   * The questions waiting, once they differ from what `after` (a version this returned) had, or once `waitMs` has
   * passed: a long poll. A client polling is a client there to answer.
   */
  async waitQuestions(after: number | undefined, waitMs: number, signal?: AbortSignal): Promise<{ readonly version: number; readonly questions: NetworkQuestion[] }> {
    this.#polling += 1
    try {
      if (after === this.#version && waitMs > 0 && signal?.aborted !== true) {
        await new Promise<void>((resolve) => {
          const finish = (): void => {
            clearTimeout(timer)
            this.#listeners.delete(finish)
            signal?.removeEventListener('abort', finish)
            resolve()
          }
          const timer = setTimeout(finish, waitMs)
          this.#listeners.add(finish)
          signal?.addEventListener('abort', finish, { once: true })
        })
      }
      return { version: this.#version, questions: this.questions() }
    } finally {
      this.#polling -= 1
      this.#lastPollAt = Date.now()
    }
  }

  /**
   * The person's answer to a question: kept for its session and site, for as long as the session lasts here.
   * @returns `allowed` or `denied`, or `gone` when the question no longer waits (answered elsewhere, or over).
   */
  answer(id: string, allow: boolean): 'allowed' | 'denied' | 'gone' {
    const waiting = [...this.#waiting.values()].find((entry) => entry.question.id === id)
    if (waiting === undefined) return 'gone'
    const { question } = waiting
    const site = { host: question.host, port: question.port }
    let answers = this.#answers.get(question.sessionId)
    if (answers === undefined) {
      answers = new Map()
      this.#answers.set(question.sessionId, answers)
    }
    answers.set(siteKey(site), { site, label: question.label, allowed: allow, lan: question.lan, addresses: question.lan ? question.addresses : [], at: new Date().toISOString() })
    this.#options.log?.(`network: ${question.label} ${allow ? 'allowed' : 'denied'} for session ${question.sessionId}`)
    this.#end(waiting.key, 'answered')
    return allow ? 'allowed' : 'denied'
  }

  /** The answers kept for a session. */
  answers(sessionId: string): SiteAnswer[] {
    return [...(this.#answers.get(sessionId)?.values() ?? [])]
  }

  /** A session is over: its answers go, and its questions are refused. */
  forget(sessionId: string): void {
    this.#answers.delete(sessionId)
    for (const waiting of [...this.#waiting.values()]) if (waiting.question.sessionId === sessionId) this.#end(waiting.key, 'gone')
  }

  /** Everything goes: every question is refused. */
  close(): void {
    for (const key of [...this.#waiting.keys()]) this.#end(key, 'gone')
    this.#answers.clear()
  }
}
