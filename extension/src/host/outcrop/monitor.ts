// Asking the server how it is (PLAN §4.9, §5.1): `/health` every ten seconds while the panel is visible, and not at
// all while it is hidden; the status endpoint, where `/health` lists it among the server's features, once a second
// and only while one of this window's requests is in flight. The token goes only into the status request's header:
// never into a message, a log line or the panel. Both go straight to the server, never through VS Code's proxy
// (direct.ts says why). While a switch of the server's model asked from here goes on, the status is asked once a
// second too, whatever is in flight, until the switch has ended.
import { getHealth, getStatus, OutcropError, requestSwitch } from '@fieldbook/shared'
import type { OutcropFetcher, OutcropHealth, OutcropStatus, ServerTrust, SwitchAnswer } from '@fieldbook/shared'
import { directFetch } from './direct.ts'
import type { ServerFacts } from './phases.ts'

export const HEALTH_EVERY_MS = 10_000
export const STATUS_EVERY_MS = 1000

/** The longest the status is followed for a switch: the server lets a switch's drain run 10 minutes. */
export const SWITCH_WATCH_MS = 15 * 60_000

/** How long after asking the status is followed even when it shows no switch yet: the console takes it within a second. */
const SWITCH_GRACE_MS = 10_000

export interface MonitorOptions {
  /** The server's address (config.json's `server.url`). */
  readonly serverUrl: string
  /** This computer's token, read when the status endpoint is first asked; `undefined` when there is none. */
  readonly token: () => Promise<string | undefined>
  readonly log?: (line: string) => void
  /** What sends the requests: straight to the server (`directFetch`) when left out. */
  readonly fetch?: OutcropFetcher
  /**
   * The server's own certificate authority, for its origin alone (config.json's caSha256, server-ca.pem), read before
   * each request: setup may have replaced it. It throws when the file is not the one config.json names, and the server
   * then counts as not reached, with the reason in the log.
   */
  readonly trust?: () => Promise<ServerTrust | undefined>
  /** Stand-ins for tests. */
  readonly getHealth?: typeof getHealth
  readonly getStatus?: typeof getStatus
  readonly requestSwitch?: typeof requestSwitch
  readonly now?: () => number
  readonly healthEveryMs?: number
  readonly statusEveryMs?: number
}

export class ServerMonitor {
  readonly #options: MonitorOptions
  readonly host: string
  #health: OutcropHealth | undefined
  #unreachable = false
  #notOutcrop = false
  #status: OutcropStatus | null | undefined
  /** Why the status could not be read: the token refused, say. */
  #statusError: OutcropError | undefined
  #nextHealthAt: number | undefined
  #checkedAt: number | undefined
  #healthTimer: ReturnType<typeof setTimeout> | undefined
  #statusTimer: ReturnType<typeof setTimeout> | undefined
  #visible = false
  /** The sessions of this window with a request in flight. */
  #inFlight: readonly string[] = []
  /** By session: since when the status has shown none of its requests while one was in flight. */
  readonly #missingSince = new Map<string, number>()
  readonly #listeners = new Set<() => void>()
  #disposed = false
  /** While a switch asked from here goes on: until when the status is followed, and until when even without a sign of it. */
  #watch: { until: number; graceUntil: number } | undefined

  constructor(options: MonitorOptions) {
    this.#options = options
    this.host = hostOf(options.serverUrl)
  }

  /** The server's address, as config.json has it. */
  get serverUrl(): string {
    return this.#options.serverUrl
  }

  get #fetch(): OutcropFetcher {
    return this.#options.fetch ?? directFetch
  }

  /** What the phases need. */
  get facts(): ServerFacts {
    const trouble = this.#unreachable || this.#notOutcrop
    return { host: this.host, health: this.#health, unreachable: this.#unreachable, notOutcrop: this.#notOutcrop, nextCheckAt: trouble ? this.#nextHealthAt : undefined, status: this.#status }
  }

  /** When `/health` last answered, in ms since 1970. */
  get checkedAt(): number | undefined {
    return this.#checkedAt
  }

  /** The status endpoint's last answer, when it gave one. */
  get status(): OutcropStatus | null | undefined {
    return this.#status
  }

  /** Why the status endpoint refused this computer's token, if it did: §4.12's 401 and 403. */
  get statusError(): OutcropError | undefined {
    return this.#statusError
  }

  missingSince(sessionId: string): number | undefined {
    return this.#missingSince.get(sessionId)
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** The panel is shown or hidden: `/health` is asked while it is shown, and at once when it appears. */
  setVisible(visible: boolean): void {
    if (this.#visible === visible) return
    this.#visible = visible
    if (visible) void this.checkHealth()
    else {
      clearTimeout(this.#healthTimer)
      this.#healthTimer = undefined
    }
  }

  /** Which of this window's sessions have a request with the server now. */
  setInFlight(sessionIds: readonly string[]): void {
    const before = this.#inFlight
    this.#inFlight = sessionIds
    for (const id of [...this.#missingSince.keys()]) if (!sessionIds.includes(id)) this.#missingSince.delete(id)
    if (sessionIds.length > 0 && before.length === 0 && this.#statusTimer === undefined) void this.#pollStatus()
    if (sessionIds.length === 0 && this.#watch === undefined) {
      clearTimeout(this.#statusTimer)
      this.#statusTimer = undefined
    }
  }

  /**
   * Ask the status endpoint once now, whether or not a request is in flight: for what the token may do (web search),
   * which the panel says when it matters. A server without the endpoint is not asked.
   */
  async refreshStatus(): Promise<void> {
    if (this.#disposed || this.#status === null || this.#unreachable) return
    if (this.#health !== undefined && Array.isArray(this.#health.features) && !this.#health.features.includes('status')) return
    try {
      const token = await this.#options.token()
      if (token === undefined) return
      // With the server's own certificate authority, as every other request to it.
      const trust = await this.#options.trust?.()
      this.#status = await (this.#options.getStatus ?? getStatus)(this.#options.serverUrl, token, { health: this.#health, timeoutMs: 3000, fetch: this.#fetch, trust })
      this.#statusError = undefined
    } catch (error) {
      if (error instanceof OutcropError && (error.code === 'unauthorized' || error.code === 'forbidden')) {
        this.#statusError = error
        this.#watch = undefined
        this.#changed()
      }
      return
    }
    this.#followSwitch()
    // A switch seen going on is followed from now, once a second.
    if (this.#watch !== undefined && this.#statusTimer === undefined) {
      this.#statusTimer = setTimeout(() => void this.#pollStatus(), this.#options.statusEveryMs ?? STATUS_EVERY_MS)
      this.#statusTimer.unref?.()
    }
    this.#changed()
  }

  /**
   * Ask the server to switch its model to `preset`, for everyone; once it has taken the request, the status is followed
   * once a second until the switch has ended.
   * @throws OutcropError when there is no token, the server cannot be reached, or refuses the token.
   */
  async requestSwitch(preset: string): Promise<SwitchAnswer> {
    const token = await this.#options.token()
    if (token === undefined) throw new OutcropError('bad-token', 'This computer has no token for the server: run fieldbook setup.')
    const trust = await this.#options.trust?.()
    let answer: SwitchAnswer
    try {
      answer = await (this.#options.requestSwitch ?? requestSwitch)(this.#options.serverUrl, token, preset, { timeoutMs: 10_000, fetch: this.#fetch, trust })
    } catch (error) {
      // A token the server no longer accepts: said as the status's refusal is.
      if (error instanceof OutcropError && error.code === 'unauthorized') {
        this.#statusError = error
        this.#watch = undefined
        this.#changed()
      }
      throw error
    }
    if (answer.kind === 'started') this.watchSwitch()
    else if (answer.kind === 'refused') void this.refreshStatus()
    return answer
  }

  /** Follow the status once a second while a switch goes on (and for a few seconds before it shows), at most SWITCH_WATCH_MS. */
  watchSwitch(): void {
    if (this.#disposed) return
    const now = this.#now()
    this.#watch = { until: now + SWITCH_WATCH_MS, graceUntil: now + SWITCH_GRACE_MS }
    if (this.#statusTimer === undefined) void this.#pollStatus()
  }

  /** Whether the status is followed for a switch now. */
  get watchingSwitch(): boolean {
    return this.#watch !== undefined
  }

  /** Ask `/health` now ("Try now"), and again in ten seconds while the panel is shown. */
  async checkHealth(): Promise<void> {
    clearTimeout(this.#healthTimer)
    this.#healthTimer = undefined
    if (this.#disposed) return
    const every = this.#options.healthEveryMs ?? HEALTH_EVERY_MS
    try {
      const trust = await this.#options.trust?.()
      const health = await (this.#options.getHealth ?? getHealth)(this.#options.serverUrl, { timeoutMs: 5000, fetch: this.#fetch, trust })
      const features = this.#health?.features
      this.#health = health
      this.#checkedAt = this.#now()
      this.#unreachable = false
      this.#notOutcrop = health.service !== null && health.service !== 'strata'
      // A server that gained or lost the status endpoint (an update) is asked again.
      if (JSON.stringify(features) !== JSON.stringify(health.features)) this.#status = undefined
    } catch (error) {
      if (!this.#unreachable && !this.#notOutcrop) this.#options.log?.(`The server did not answer /health: ${error instanceof Error ? error.message : String(error)}`)
      // An answer that is not Outcrop's (an HTTP error, another program) means the machine is there and Outcrop is not.
      const answered = error instanceof OutcropError && (error.code === 'http' || error.code === 'invalid-answer')
      this.#unreachable = !answered
      this.#notOutcrop = answered
    }
    this.#nextHealthAt = this.#now() + every
    if (this.#visible && !this.#disposed) {
      this.#healthTimer = setTimeout(() => void this.checkHealth(), every)
      this.#healthTimer.unref?.()
    }
    this.#changed()
  }

  dispose(): void {
    this.#disposed = true
    clearTimeout(this.#healthTimer)
    clearTimeout(this.#statusTimer)
    this.#listeners.clear()
  }

  async #pollStatus(): Promise<void> {
    clearTimeout(this.#statusTimer)
    this.#statusTimer = undefined
    if (this.#disposed || (this.#inFlight.length === 0 && this.#watch === undefined)) return
    // Only a server whose /health lists the endpoint is asked (an older one that lists no features is asked once).
    if (this.#status !== null && this.#health !== undefined && Array.isArray(this.#health.features) && !this.#health.features.includes('status')) {
      this.#status = null
    }
    if (this.#status !== null && !this.#unreachable) {
      try {
        const token = await this.#options.token()
        if (token === undefined) {
          this.#status = null
        } else {
          const trust = await this.#options.trust?.()
          this.#status = await (this.#options.getStatus ?? getStatus)(this.#options.serverUrl, token, { health: this.#health, timeoutMs: 3000, fetch: this.#fetch, trust })
          this.#statusError = undefined
        }
      } catch (error) {
        if (error instanceof OutcropError && (error.code === 'unauthorized' || error.code === 'forbidden')) {
          this.#statusError = error
          // A token the server refuses: a switch is no longer followed (the panel says the token was refused).
          this.#watch = undefined
        }
        // Anything else (a slow answer, a 429) is tried again at the next poll; /health says whether the server is there.
      }
    }
    this.#track()
    this.#followSwitch()
    this.#changed()
    if (this.#status !== null && (this.#inFlight.length > 0 || this.#watch !== undefined) && !this.#disposed) {
      this.#statusTimer = setTimeout(() => void this.#pollStatus(), this.#options.statusEveryMs ?? STATUS_EVERY_MS)
      this.#statusTimer.unref?.()
    }
  }

  /**
   * A switch followed until the status shows none going on (after the grace), or past its time; and one the status
   * shows going on, whoever asked for it, followed from then (a window opened, or reloaded, during it).
   */
  #followSwitch(): void {
    const now = this.#now()
    const status = this.#status
    const request = status?.you.switchRequest?.state
    const going = status !== null && status !== undefined && (status.engine.switch !== null || status.engine.state === 'switching' || request === 'waiting' || request === 'taken')
    const watch = this.#watch
    if (watch === undefined) {
      if (going && this.#statusError === undefined && !this.#disposed) {
        this.#watch = { until: now + SWITCH_WATCH_MS, graceUntil: now }
      }
      return
    }
    if (now >= watch.until || status === null || (!going && now >= watch.graceUntil)) this.#watch = undefined
  }

  /** Note, for each session in flight, whether the status shows a request of its own. */
  #track(): void {
    const status = this.#status
    if (status === null || status === undefined) return
    const conversations = new Set((status.you.requests ?? []).map((request) => request.conversation))
    for (const sessionId of this.#inFlight) {
      if (conversations.has(sessionId)) this.#missingSince.delete(sessionId)
      else if (!this.#missingSince.has(sessionId)) this.#missingSince.set(sessionId, this.#now())
    }
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener()
      } catch {
        // A listener's failure is its own.
      }
    }
  }
}

/** The server's name, as the person wrote it (config.json keeps it so): `ai-server.local`, without scheme or port. */
export function hostOf(serverUrl: string): string {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(\[[^\]]*\]|[^:/?#]+)/.exec(serverUrl)
  return match?.[1]?.replace(/^\[|\]$/g, '') ?? serverUrl
}
