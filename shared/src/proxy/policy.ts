// Which sites a session's commands may reach through the proxy, and the questions that decide it (PLAN §4.5).
//
// "Ask per site": the first time a session's command reaches a site (a host and a port), the person is asked
// "Allow registry.npmjs.org for this session?", by name, and nothing goes through until they answer. No name is looked
// up before the person allows it: a lookup is itself a message to whoever runs the name's DNS, so a name a command
// makes up must not leave this computer unless the person let it. A site denied is refused without a lookup, and every
// refusal after a lookup says no more than that the site was not reached, whatever the lookup found. Once allowed, the
// name is looked up, once per connection, and every address judged: one on the internet is reached; one on the local
// network only after a question that shows it; this computer and the addresses never reached (addresses.ts) never.
// "Every site": names are looked up first, and every site on the internet goes through without a question; a host on
// the local network is asked about with its addresses. A session's subagents share its answers.
//
// What an answer allows: a site allowed by name, or as a site on the internet, is reached at its addresses on the
// internet only; one allowed on the local network at the addresses the question showed only. When a name later leads
// elsewhere (DNS changes), it is asked about again with the new addresses, or refused; it never goes there silently.
// Answers last until the person forgets one (forgetSite), the session is deleted, the setting changes, or the
// supervisor stops (network.ts). A site forgotten is as if never answered: with "Ask per site" it is asked about again,
// by name, the next time a command reaches it; with "Every site" one on the internet goes through without a question
// (only a host on the local network is asked about again). The questions waiting about it are ended, and a connection
// that was being decided by the answer forgotten starts over, from the question by name.
//
// Lookups (getaddrinfo, on libuv's thread pool) are capped: LOOKUPS_PER_SESSION at once for a session, LOOKUPS_IN_ALL
// in all, each counted until the resolver has really answered; connections that want the same name share one lookup,
// and one with no slot free waits for one, up to RESOLVE_MS, then is refused (503). So names that never answer take
// at most LOOKUPS_IN_ALL of the pool's threads (the supervisor starts with 16, launch.ts), and cannot hold up the
// supervisor's own lookups and files, nor the many connections a tool opens to one site at once.
//
// The questions go to whoever asks for them on the supervisor's control socket (`network-questions`, a long poll):
// the windows and `fieldbook run`. One with nobody asking for them is refused after NO_CLIENT_MS, and one nobody
// answers after ANSWER_WAIT_MS; neither is kept as an answer, so the next connection asks again.
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { canonicalAddress, classifyAddress, sameAddress } from './addresses.ts'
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
  /** The addresses the question is about: those the answer allows, for a host on the local network. */
  readonly addresses: readonly string[]
  /**
   * The name has been looked up (`addresses` are its own). A question of "Ask per site" is first asked by name alone,
   * before any lookup: the card says the name is checked once allowed.
   */
  readonly lookedUp: boolean
  /**
   * A question about the local network for a site the person allowed as one on the internet (by name, or with its
   * addresses there), whose name now leads into the local network: the card says so.
   */
  readonly allowedAsInternet: boolean
  readonly askedAt: string
}

/** What is kept for a session and a site. */
export interface SiteAnswer {
  readonly site: Site
  readonly label: string
  /** Something of it is allowed: its addresses on the internet, or some on the local network. */
  readonly allowed: boolean
  /** The person said no: refused from then on, without a lookup. */
  readonly denied: boolean
  /** Its addresses on the internet are allowed. */
  readonly internet: boolean
  /** Allowed on the local network, at `addresses` only. */
  readonly lan: boolean
  readonly addresses: readonly string[]
  readonly at: string
}

/** What a connection may do: connect to one of `addresses`, or not, with a status and a reason for the command. */
export type Verdict =
  | { readonly ok: true; readonly addresses: readonly string[] }
  | { readonly ok: false; readonly status: 403 | 502 | 503 | 504; readonly reason: string; readonly code: VerdictCode }

export type VerdictCode = 'never' | 'lan-address' | 'denied' | 'not-reached' | 'nobody' | 'unanswered' | 'busy' | 'too-many-sites' | 'gone' | 'server-unknown'

export interface SessionInfo {
  /** The session whose answers count: the session itself, or the root of its subagents' tree. */
  readonly root: string
  readonly folder: string | undefined
}

export interface PolicyOptions {
  readonly mode: ProxyMode
  /** Every address a name has now (Node's dns.lookup with `all`, in the supervisor). */
  readonly resolve: (host: string, signal: AbortSignal) => Promise<readonly string[]>
  /** What an address is (addresses.ts): tests stand in for it. */
  readonly classify?: (address: string) => AddressVerdict
  /** This computer's own addresses, read at each check: its interfaces' by default. */
  readonly localAddresses?: () => readonly string[]
  /** The Outcrop server's port: no address of the server is reached on another. */
  readonly server?: { readonly port: number } | undefined
  /**
   * The Outcrop server's addresses, as last found (network.ts looks them up apart from the commands' lookups);
   * `undefined` while none is known, when every connection to another port than the server's is refused.
   */
  readonly serverAddresses?: () => readonly string[] | undefined
  /** The session a session's answers belong to, and its folder. */
  readonly sessionInfo: (sessionId: string) => Promise<SessionInfo>
  readonly log?: (line: string) => void
  /** How long a question waits when nobody asks for questions: refused then. 30 s when left out. */
  readonly noClientMs?: number
  /** How long a question waits for an answer at most. Ten minutes when left out. */
  readonly answerWaitMs?: number
  /** How long a connection waits for a lookup, its slot included. RESOLVE_MS when left out: tests shorten it. */
  readonly lookupWaitMs?: number
}

/** The most questions one session may have waiting at once; a connection to another site is refused. */
export const MAX_WAITING_PER_SESSION = 8

/** The most sites kept per session: past that, a new site is refused until the session is over. */
export const MAX_ANSWERS_PER_SESSION = 256

/** The most lookups under way at once for one session's commands. */
export const LOOKUPS_PER_SESSION = 2

/** The most lookups under way at once for all the commands together. */
export const LOOKUPS_IN_ALL = 3

/** How long looking up a name may take. */
const RESOLVE_MS = 10_000

/** A client that asked for questions this recently counts as there, between two of its long polls. */
const CLIENT_GRACE_MS = 15_000

type Kind = 'name' | 'internet' | 'lan'
type Outcome = 'answered' | 'refused-once' | 'nobody' | 'unanswered' | 'gone'

interface Waiting {
  readonly question: NetworkQuestion
  readonly kind: Kind
  readonly key: string
  readonly settle: (outcome: Outcome) => void
  readonly done: Promise<Outcome>
  readonly timer: NodeJS.Timeout
}

/** Too many lookups under way, for longer than a connection waits. */
class LookupsBusy extends Error {}

/** What a check returns when the answer it was decided by was forgotten meanwhile: it is decided again. */
const START_OVER = Symbol('start over')

/** A signal that never aborts: for a lookup, which is let finish whoever stops waiting for it. */
const NEVER = new AbortController().signal

/** A promise, or the signal's abort, whichever comes first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error as Error)
      },
    )
  })
}

/** Every address of this computer's interfaces, as it has them now. */
export function interfaceAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address.replace(/%.*$/, '')))
}

/** What is kept of a site, as it is changed. */
interface Kept {
  readonly site: Site
  readonly label: string
  denied: boolean
  internet: boolean
  lanAddresses: string[]
  at: string
}

export class NetworkPolicy {
  readonly #options: PolicyOptions
  readonly #classify: (address: string) => AddressVerdict
  /** What is kept, by session (root), then by siteKey. */
  readonly #answers = new Map<string, Map<string, Kept>>()
  readonly #waiting = new Map<string, Waiting>()
  #version = 0
  readonly #listeners = new Set<() => void>()
  /** Long polls under way, and when the last one ended. */
  #polling = 0
  #lastPollAt = 0
  /** Lookups under way, by session (root), and in all. */
  readonly #lookups = new Map<string, number>()
  #lookupsInAll = 0
  /** The lookups under way, by name: connections that want the same name share one. */
  readonly #inflight = new Map<string, Promise<readonly string[]>>()
  /** Connections waiting for a lookup's slot to be given back. */
  readonly #slotWaiters: (() => void)[] = []
  /** How many times each session's answer for each site was forgotten (by root, then siteKey): a check started before
   * a forget starts over. */
  readonly #forgets = new Map<string, number>()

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
   * @param decided - told, when the connection may go, the session whose answers it was decided under (the session,
   *   or its subagents' tree's root): the connection is that session's to close when an answer is forgotten.
   */
  async check(sessionId: string, site: Site, signal: AbortSignal, decided?: (root: string) => void): Promise<Verdict> {
    // The answer it was decided by was forgotten meanwhile: decided again, from the start (twice at most).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const under = { root: sessionId }
      const verdict = await this.#checkOnce(sessionId, site, signal, under)
      if (verdict === START_OVER) continue
      if (verdict.ok) decided?.(under.root)
      return verdict
    }
    return { ok: false, status: 503, code: 'busy', reason: `The person kept forgetting the answer for ${siteLabel(site)} while this connection was decided, so it was refused. Try again.` }
  }

  async #checkOnce(sessionId: string, site: Site, signal: AbortSignal, under: { root: string }): Promise<Verdict | typeof START_OVER> {
    const label = siteLabel(site)
    const refuse = (status: 403 | 502 | 503 | 504, code: VerdictCode, reason: string): Verdict => ({ ok: false, status, code, reason })
    const denied = (): Verdict => refuse(403, 'denied', `The person did not allow ${label} for this session.`)
    // Said the same whatever a lookup found: the command learns nothing of a name's DNS from it.
    const notReached = (why: string): Verdict => {
      this.#options.log?.(`network: ${label} not reached: ${why}`)
      return refuse(403, 'not-reached', `Fieldbook's proxy did not connect to ${label}.`)
    }
    if (isLocalName(site.host)) return refuse(403, 'never', `${label} is this computer, which commands never reach through Fieldbook's proxy.`)
    const serverPort = this.#options.server?.port
    if (serverPort !== undefined && site.port !== serverPort && this.#options.serverAddresses !== undefined && this.#options.serverAddresses() === undefined) {
      return refuse(503, 'server-unknown', `Fieldbook's proxy does not know your Outcrop server's addresses yet, so it reaches nothing on port ${site.port} for now. Try again in a minute.`)
    }
    const info = await this.#options.sessionInfo(sessionId)
    under.root = info.root
    const key = siteKey(site)
    const literal = isIP(site.host) !== 0
    const kept = (): Kept | undefined => this.#answers.get(info.root)?.get(key)
    const forgets = (): number => this.#forgets.get(`${info.root}\0${key}`) ?? 0
    const started = forgets()
    /** The answer this was decided by was forgotten since it started. */
    const forgotten = (): boolean => forgets() !== started
    if (kept()?.denied === true) return denied()

    // An address written as one: judged as it is, with no lookup.
    if (literal) {
      const verdict = this.#judge(site.host, site.port)
      if (verdict.kind === 'never') return refuse(403, 'never', `${label} is ${verdict.why ?? 'an address commands never reach'}, which commands never reach through Fieldbook's proxy, whatever is allowed.`)
      if (verdict.kind === 'lan') return refuse(403, 'lan-address', `${label} is an address on your local network. A command reaches a host there only by a name the person allows.`)
    }

    // "Ask per site": nothing is looked up before the person allows the name.
    let byName = false
    if (this.mode === 'per-site' && kept() === undefined) {
      byName = !literal
      const outcome = await this.#ask(info, sessionId, site, literal ? 'internet' : 'name', literal ? [site.host] : [], signal)
      if (forgotten()) return START_OVER
      const refused = this.#refusal(outcome, label)
      if (refused !== undefined) return refused
      if (kept() === undefined || kept()?.denied === true) return denied()
    }
    if (literal) {
      if (this.mode === 'every-site' || kept()?.internet === true) return { ok: true, addresses: [site.host] }
      return denied()
    }

    for (let round = 0; round < 3; round += 1) {
      let addresses: readonly string[]
      try {
        addresses = await this.#lookup(info.root, site.host, signal)
      } catch (error) {
        if (forgotten()) return START_OVER
        if (error instanceof LookupsBusy) return refuse(503, 'busy', `Fieldbook's proxy is looking up as many names as it allows at once, so ${label} was refused. Try again in a moment.`)
        return notReached('its name could not be looked up')
      }
      if (forgotten()) return START_OVER
      const judged = addresses.map((address) => ({ address, kind: this.#judge(address, site.port).kind }))
      const publicOnes = judged.filter((entry) => entry.kind === 'public').map((entry) => entry.address)
      const lanOnes = judged.filter((entry) => entry.kind === 'lan').map((entry) => entry.address)
      const now = kept()
      if (now?.denied === true) return denied()
      // A name just allowed by name that turns out to lead to the local network alone was not allowed as a site on
      // the internet: the person is asked with the addresses, and the internet, should it lead there later, is
      // asked about again.
      // Whether the person allowed it as a site on the internet: a question about the local network then says so.
      const allowedAsInternet = this.mode === 'per-site' && (byName || now?.internet === true)
      if (byName && round === 0 && publicOnes.length === 0 && now !== undefined) now.internet = false
      const internet = this.mode === 'every-site' || now?.internet === true
      const shownLan = lanOnes.filter((address) => now?.lanAddresses.some((shown) => sameAddress(shown, address)) === true)
      const allowed = [...(internet ? publicOnes : []), ...shownLan]
      if (allowed.length > 0) return { ok: true, addresses: allowed }
      // Something new to ask about: addresses on the local network not shown before, or on the internet when only
      // some on the local network were allowed.
      const next: { kind: Kind; addresses: string[] } | undefined =
        lanOnes.length > 0 ? { kind: 'lan', addresses: lanOnes } : publicOnes.length > 0 && !internet ? { kind: 'internet', addresses: publicOnes } : undefined
      if (next === undefined) return notReached(addresses.length === 0 ? 'its name has no address' : `its name leads only to addresses never reached (${addresses.join(', ')})`)
      const outcome = await this.#ask(info, sessionId, site, next.kind, next.addresses, signal, next.kind === 'lan' && allowedAsInternet)
      if (forgotten()) return START_OVER
      const refused = this.#refusal(outcome, label)
      if (refused !== undefined) return refused
      if (kept()?.denied === true) return denied()
    }
    return notReached('it was asked about three times in one connection')
  }

  /** The refusal for an outcome of a question, or `undefined` when it was answered (as kept: allowed or denied). */
  #refusal(outcome: Outcome | 'busy' | 'too-many-sites' | 'aborted', label: string): Verdict | undefined {
    const refuse = (status: 403 | 503 | 504, code: VerdictCode, reason: string): Verdict => ({ ok: false, status, code, reason })
    switch (outcome) {
      case 'answered':
        return undefined
      case 'refused-once':
        return refuse(403, 'denied', `${label} was not allowed this time: there was no terminal to ask on. It is asked again next time.`)
      case 'busy':
        return refuse(503, 'busy', `This session already has ${MAX_WAITING_PER_SESSION} sites waiting for the person's answer, so ${label} was refused. Try again once they are answered.`)
      case 'too-many-sites':
        return refuse(403, 'too-many-sites', `This session has asked about ${MAX_ANSWERS_PER_SESSION} sites, as many as Fieldbook's proxy keeps for one session, so ${label} was refused. A new session can reach others.`)
      case 'nobody':
        return refuse(403, 'nobody', `Nobody was there to ask whether ${label} may be reached (no Fieldbook window and no fieldbook run is open), so it was refused. It is asked again next time.`)
      case 'unanswered':
        return refuse(504, 'unanswered', `The person did not answer whether ${label} may be reached, so it was refused. It is asked again next time.`)
      case 'gone':
        return refuse(503, 'gone', `The session ended before the person answered whether ${label} may be reached.`)
      case 'aborted':
        return refuse(503, 'gone', 'The connection closed before the person answered.')
    }
  }

  /** What an address is for a site's port: this computer's own addresses never; the Outcrop server's only on its port. */
  #judge(address: string, port: number): AddressVerdict {
    const verdict = this.#classify(address)
    if (verdict.kind === 'never') return verdict
    const canonical = canonicalAddress(address)
    const local = (this.#options.localAddresses ?? interfaceAddresses)()
    if (local.some((own) => canonicalAddress(own) === canonical)) return { kind: 'never', why: 'this computer' }
    const serverPort = this.#options.server?.port
    const server = this.#options.serverAddresses?.() ?? []
    if (serverPort !== undefined && port !== serverPort && server.some((own) => canonicalAddress(own) === canonical)) {
      return { kind: 'never', why: 'your Outcrop server, on a port other than the one the agent uses' }
    }
    return verdict
  }

  /**
   * Look a name up, within the caps. Connections that want the same name at once share one lookup. A lookup holds its
   * slot until the system's resolver has really answered (or given up), not until the connection stops waiting for
   * it: so the caps bound the threads the lookups take. A connection with no slot free waits for one, until
   * RESOLVE_MS has passed. @throws LookupsBusy when none came free in time; the lookup's own error, or an abort.
   */
  async #lookup(root: string, host: string, signal: AbortSignal): Promise<readonly string[]> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.#options.lookupWaitMs ?? RESOLVE_MS)])
    for (;;) {
      const shared = this.#inflight.get(host)
      if (shared !== undefined) return untilAborted(shared, deadline)
      if ((this.#lookups.get(root) ?? 0) < LOOKUPS_PER_SESSION && this.#lookupsInAll < LOOKUPS_IN_ALL) break
      if (!(await this.#slotFreed(deadline))) {
        signal.throwIfAborted()
        throw new LookupsBusy()
      }
    }
    this.#lookups.set(root, (this.#lookups.get(root) ?? 0) + 1)
    this.#lookupsInAll += 1
    // Never aborted from here: its slot is given back only once the resolver is done with it.
    const lookup = Promise.resolve()
      .then(() => this.#options.resolve(host, NEVER))
      .finally(() => {
        this.#inflight.delete(host)
        this.#lookupsInAll -= 1
        const left = (this.#lookups.get(root) ?? 1) - 1
        if (left === 0) this.#lookups.delete(root)
        else this.#lookups.set(root, left)
        for (const wake of this.#slotWaiters.splice(0)) wake()
      })
    lookup.catch(() => undefined)
    this.#inflight.set(host, lookup)
    return untilAborted(lookup, deadline)
  }

  /** Wait until a lookup's slot is given back: `true`; or until `deadline` aborts: `false`. */
  #slotFreed(deadline: AbortSignal): Promise<boolean> {
    if (deadline.aborted) return Promise.resolve(false)
    return new Promise((resolve) => {
      const wake = (): void => {
        deadline.removeEventListener('abort', give)
        resolve(true)
      }
      const give = (): void => {
        const at = this.#slotWaiters.indexOf(wake)
        if (at !== -1) this.#slotWaiters.splice(at, 1)
        resolve(false)
      }
      this.#slotWaiters.push(wake)
      deadline.addEventListener('abort', give, { once: true })
    })
  }

  async #ask(info: SessionInfo, askingSessionId: string, site: Site, kind: Kind, addresses: readonly string[], signal: AbortSignal, allowedAsInternet = false): Promise<Outcome | 'busy' | 'too-many-sites' | 'aborted'> {
    const key = `${info.root}\0${siteKey(site)}\0${kind}`
    let waiting = this.#waiting.get(key)
    if (waiting === undefined) {
      const ofSession = [...this.#waiting.values()].filter((entry) => entry.question.sessionId === info.root).length
      if (ofSession >= MAX_WAITING_PER_SESSION) return 'busy'
      const sites = this.#answers.get(info.root)
      if ((sites?.size ?? 0) >= MAX_ANSWERS_PER_SESSION && sites?.has(siteKey(site)) !== true) return 'too-many-sites'
      waiting = this.#newQuestion(key, kind, {
        id: randomUUID(),
        sessionId: info.root,
        askingSessionId,
        folder: info.folder,
        host: site.host,
        port: site.port,
        label: siteLabel(site),
        lan: kind === 'lan',
        addresses: [...addresses],
        lookedUp: kind !== 'name',
        allowedAsInternet,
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

  #newQuestion(key: string, kind: Kind, question: NetworkQuestion): Waiting {
    let settle: Waiting['settle'] = () => undefined
    const done = new Promise<Outcome>((resolve) => {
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
    const waiting: Waiting = { question, kind, key, settle, done, timer }
    this.#waiting.set(key, waiting)
    this.#options.log?.(`network: session ${question.sessionId} asks for ${question.label}${kind === 'lan' ? ` (on the local network: ${question.addresses.join(', ')})` : kind === 'name' ? ' (by name, not looked up yet)' : ''}`)
    this.#changed()
    return waiting
  }

  #end(key: string, outcome: Outcome): void {
    const waiting = this.#waiting.get(key)
    if (waiting === undefined) return
    clearInterval(waiting.timer)
    this.#waiting.delete(key)
    if (outcome === 'nobody' || outcome === 'unanswered' || outcome === 'gone') {
      this.#options.log?.(`network: ${waiting.question.label} for session ${waiting.question.sessionId}: ${outcome === 'nobody' ? 'nobody was there to ask' : outcome === 'unanswered' ? 'not answered in time' : 'the session ended'}`)
    }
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
  async waitQuestions(after: number | undefined, waitMs: number, signal?: AbortSignal, { counts = true }: { counts?: boolean } = {}): Promise<{ readonly version: number; readonly questions: NetworkQuestion[] }> {
    // A client that cannot answer (fieldbook run with no terminal) follows without counting as one there to ask.
    if (counts) this.#polling += 1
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
      if (counts) {
        this.#polling -= 1
        this.#lastPollAt = Date.now()
      }
    }
  }

  /**
   * The person's answer to a question. Kept for its session and site: an allowance adds to what is allowed of the site
   * (by name or on the internet: its addresses there; on the local network: the addresses shown), a denial refuses the
   * site from then on. With `remember: false`, a no refuses the connections waiting and keeps nothing (a `fieldbook
   * run` with no terminal to ask on), unless a client that can answer follows the questions: then it is left to that.
   * @returns `allowed` or `denied`; `waiting` when left to another client; `gone` when the question no longer waits.
   */
  answer(id: string, allow: boolean, { remember = true }: { remember?: boolean } = {}): 'allowed' | 'denied' | 'gone' | 'waiting' {
    const waiting = [...this.#waiting.values()].find((entry) => entry.question.id === id)
    if (waiting === undefined) return 'gone'
    const { question } = waiting
    // A no for this once comes from a client that cannot ask: while a window follows the questions, it is left to it.
    if (!allow && !remember && this.#clientThere()) return 'waiting'
    if (!allow && !remember) {
      this.#options.log?.(`network: ${question.label} refused this once for session ${question.sessionId}`)
      this.#end(waiting.key, 'refused-once')
      return 'denied'
    }
    const site = { host: question.host, port: question.port }
    let sites = this.#answers.get(question.sessionId)
    if (sites === undefined) {
      sites = new Map()
      this.#answers.set(question.sessionId, sites)
    }
    const key = siteKey(site)
    const kept = sites.get(key) ?? { site, label: question.label, denied: false, internet: false, lanAddresses: [], at: '' }
    kept.at = new Date().toISOString()
    if (!allow) kept.denied = true
    else if (waiting.kind === 'lan') kept.lanAddresses = [...new Set([...kept.lanAddresses, ...question.addresses])]
    else kept.internet = true
    sites.set(key, kept)
    this.#options.log?.(`network: ${question.label} ${allow ? 'allowed' : 'denied'}${waiting.kind === 'lan' ? ` on the local network at ${question.addresses.join(', ')}` : ''} for session ${question.sessionId}`)
    this.#end(waiting.key, 'answered')
    return allow ? 'allowed' : 'denied'
  }

  /** What is kept for a session. */
  answers(sessionId: string): SiteAnswer[] {
    return [...(this.#answers.get(sessionId)?.values() ?? [])].map((kept) => ({
      site: kept.site,
      label: kept.label,
      allowed: !kept.denied && (kept.internet || kept.lanAddresses.length > 0),
      denied: kept.denied,
      internet: kept.internet,
      lan: kept.lanAddresses.length > 0,
      addresses: [...kept.lanAddresses],
      at: kept.at,
    }))
  }

  /**
   * The person takes back what they answered for a session's site: the answer goes, as if never given. With "Ask per
   * site" the next connection asks again, by name, as the first did; with "Every site" one on the internet goes
   * through (a host on the local network is asked about again). The questions waiting about the site are ended, and a
   * connection being decided by the answer starts over, from the question by name. Every client following the
   * questions hears of it (the version changes). Connections open to the site are the caller's to close (network.ts).
   * @returns whether there was an answer to forget.
   */
  forgetSite(sessionId: string, site: Site): boolean {
    const sites = this.#answers.get(sessionId)
    const key = siteKey(site)
    const kept = sites?.get(key)
    if (sites === undefined || kept === undefined) return false
    sites.delete(key)
    if (sites.size === 0) this.#answers.delete(sessionId)
    const counted = `${sessionId}\0${key}`
    this.#forgets.set(counted, (this.#forgets.get(counted) ?? 0) + 1)
    this.#options.log?.(`network: ${kept.label} forgotten for session ${sessionId} (it was ${kept.denied ? 'denied' : 'allowed'})`)
    for (const waiting of [...this.#waiting.values()]) {
      if (waiting.question.sessionId === sessionId && siteKey(waiting.question) === key) this.#end(waiting.key, 'gone')
    }
    this.#changed()
    return true
  }

  /** A session was deleted: its answers go, and its questions are refused. */
  forget(sessionId: string): void {
    this.#answers.delete(sessionId)
    for (const counted of [...this.#forgets.keys()]) if (counted.startsWith(`${sessionId}\0`)) this.#forgets.delete(counted)
    for (const waiting of [...this.#waiting.values()]) if (waiting.question.sessionId === sessionId) this.#end(waiting.key, 'gone')
  }

  /** Everything goes: every question is refused. */
  close(): void {
    for (const key of [...this.#waiting.keys()]) this.#end(key, 'gone')
    this.#answers.clear()
    this.#forgets.clear()
  }
}
