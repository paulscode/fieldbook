// Pairing this computer with an Outcrop server (PAIRING.md; Outcrop's CHAT-API.md, "Pairing a computer, for apps"):
// the computer asks for a token under its name (`POST /v1/outcrop/pair`), shows the code it is given, and collects the
// token (`POST /v1/outcrop/pair/collect`) once someone signed in to the console has approved it by typing the code's
// last four characters. Setup uses it, and the extension's first run will.
//
// The request's secret and the token it collects never go into a message. Everything from the server is data: text
// shown from it passes through safeText (values.ts). Asking and collecting go over one connection to one address
// (pairingConnection): the server hands the token only to the address, and the address family, that asked.
import { lookup as dnsLookup } from 'node:dns'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import type { LookupFunction, Socket } from 'node:net'
import { isIP } from 'node:net'
import type { OutcropHealth } from './health.ts'
import { OutcropError, postJson, serverOrigin } from './http.ts'
import type { Fetcher, RequestOptions } from './http.ts'
import { nodeFetch } from './node-fetch.ts'
import { amount, isObject, record, strings, text, wholeOrNull } from './values.ts'

/** The most of a pairing answer this client reads: Outcrop's are a few hundred bytes. */
const MAX_PAIR_BYTES = 64 * 1024

/** The longest a pairing window lasts (Outcrop's rule): no answer of a server makes the wait longer. */
export const MAX_WINDOW_MS = 10 * 60_000

/** The longest wait between two collections, whatever the server asks (poll_s, Retry-After). */
export const MAX_POLL_MS = 30_000

/** A code as Outcrop makes one: two groups of four characters. Anything else from a server is not shown. */
const CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/

/**
 * What a computer may ask for: the model; `web` also for the web tools; `switch` also to switch the server's model for
 * everyone (only from servers whose /health lists `switch`: older ones refuse the request with it).
 */
export type PairWants = readonly ['inference'] | readonly ['inference', 'web'] | readonly ['inference', 'switch'] | readonly ['inference', 'web', 'switch']

/** Whether a server can pair: its /health lists `pairing`. */
export function canPair(health: OutcropHealth): boolean {
  return health.features?.includes('pairing') === true
}

/**
 * The name a computer asks under, from its host name, as the server's rule for a token's name has it: 1 to 64 letters,
 * digits, spaces or `. _ @ -`, starting with a letter or a digit. Anything else becomes `-`, a run of them one, and
 * what cannot start a name is taken off the front.
 * @returns the name; `fieldbook` when nothing of the host name is left.
 */
export function pairingName(hostName: string): string {
  const name = hostName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 ._@-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64)
    .replace(/[ ._@-]+$/, '')
  return name === '' ? 'fieldbook' : name
}

/** Whether a name is one the server takes for a token: what pairingName gives, and what a person may type instead. */
export function isPairingName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,63}$/.test(name)
}

/** A request the server took: what to show (the code, the name, the time left), and what to collect with. */
export interface PairRequest {
  readonly id: string
  /** The code the person compares with the console's: `WXYZ-4821`. */
  readonly code: string
  /** Only for collecting: never shown, never logged. */
  readonly secret: string
  readonly name: string
  readonly wants: readonly string[]
  /** When the window closes, and the request with it unless approved, in ms since 1970, by this computer's clock. */
  readonly expiresAt: number
  /** How often to collect, in seconds. */
  readonly pollS: number
}

/** Pairing was refused before a request was made: why, in the person's words, and what to do. */
export class PairingError extends OutcropError {
  override name = 'PairingError'
  readonly reason: 'closed' | 'browser' | 'host' | 'name' | 'busy' | 'unavailable' | 'other'
  /** How long the server asks to wait before asking again, in seconds, when it said. */
  readonly retryAfterS: number | undefined

  constructor(reason: PairingError['reason'], message: string, status: number, retryAfterS?: number) {
    super('http', message, status)
    this.reason = reason
    this.retryAfterS = retryAfterS
  }
}

/** How to open pairing, for a message: on the console, or on the server. */
export const HOW_TO_OPEN = 'In the Outcrop console: Connect → Pair a device (or the Fieldbook tile) → Open pairing. Or run `outcrop pair open` on the server.'

/** Where the person approves, for a message. */
export function howToApprove(code: string): string {
  return `In the Outcrop console, on Connect → Pair a device (or the Fieldbook tile), click Approve…, then type the last four characters. Or run \`outcrop pair approve ${code}\` on the server.`
}

/**
 * Ask the server for a token: `POST /v1/outcrop/pair`.
 * @param now - this computer's clock, in ms since 1970: the request's end is kept by it.
 * @throws PairingError when the server refuses (pairing closed, too many asking, the name), OutcropError when it
 * cannot be reached or answers what no Outcrop server sends.
 */
export async function askToPair(serverUrl: string, ask: { readonly name: string; readonly wants?: PairWants }, options: RequestOptions = {}, now: () => number = Date.now): Promise<PairRequest> {
  const origin = serverOrigin(serverUrl)
  const { status, body, retryAfterS } = await postJson(new URL('/v1/outcrop/pair', origin), { name: ask.name, wants: ask.wants ?? ['inference'] }, options, MAX_PAIR_BYTES)
  if (status !== 201) throw refusal(origin.host, status, body, retryAfterS)
  const answer = record(body)
  const id = typeof answer['id'] === 'string' ? answer['id'] : undefined
  const code = typeof answer['code'] === 'string' && CODE.test(answer['code']) ? answer['code'] : null
  const secret = typeof answer['secret'] === 'string' ? answer['secret'] : undefined
  const expiresIn = amount(answer['expires_in'])
  if (id === undefined || code === null || secret === undefined || expiresIn === null || !/^[\x21-\x7E]{1,512}$/.test(id) || !/^[\x21-\x7E]{1,512}$/.test(secret)) {
    throw new OutcropError('invalid-answer', `${origin.host} did not answer the request to pair with what an Outcrop server sends.`)
  }
  return {
    id,
    code,
    secret,
    // The name shown is the server's only when it is one a token can have; otherwise the one asked under.
    name: typeof answer['name'] === 'string' && isPairingName(answer['name']) ? answer['name'] : ask.name,
    wants: (strings(answer['wants']) ?? [...(ask.wants ?? ['inference'])]).filter((want) => want === 'inference' || want === 'web' || want === 'switch'),
    expiresAt: now() + Math.min(expiresIn * 1000, MAX_WINDOW_MS),
    pollS: pollSeconds(wholeOrNull(answer['poll_s'])),
  }
}

/** What the server gave once it was approved: the token (never shown), and what it may do. */
export interface PairedToken {
  readonly token: string
  readonly tokenId: string | null
  readonly name: string | null
  readonly scopes: readonly string[]
  /** Where the token works from: `192.0.2.0/24`, or this computer's address alone. */
  readonly networks: readonly string[]
  /** When it expires, in seconds since 1970; null when it does not. */
  readonly expiresAt: number | null
  /** The name of the token it replaced (revoked now), if the console chose that. */
  readonly replaced: string | null
  /** Where to reach the server over HTTPS, and the fingerprint of the authority that signs it; null without HTTPS. */
  readonly https: PairedHttps | null
}

export interface PairedHttps {
  readonly port: number
  readonly url: string | null
  /** The CA's route, or null when the server cannot give its CA. */
  readonly ca: string | null
  /** The CA's fingerprint, as config.json keeps one; null when the server cannot give it. */
  readonly caSha256: string | null
}

/** One collection's outcome. */
export type Collected =
  | { readonly state: 'waiting'; readonly expiresAt: number | undefined; readonly pollS: number }
  | { readonly state: 'approved'; readonly paired: PairedToken }
  | { readonly state: 'rejected' }
  | { readonly state: 'expired' }
  /** The request is gone (a 403 or 404): the gateway restarted, or the answer was given already. Start over. */
  | { readonly state: 'gone' }
  /** Ask again later: too soon (429) or the server cannot write (503). */
  | { readonly state: 'later'; readonly retryAfterS: number | undefined }

/**
 * Collect once: `POST /v1/outcrop/pair/collect`.
 * @throws OutcropError when the server cannot be reached, or answers what no Outcrop server sends.
 */
export async function collectPairing(serverUrl: string, request: Pick<PairRequest, 'id' | 'secret'> & { readonly name?: string }, options: RequestOptions = {}, now: () => number = Date.now): Promise<Collected> {
  const origin = serverOrigin(serverUrl)
  const { status, body, retryAfterS } = await postJson(new URL('/v1/outcrop/pair/collect', origin), { id: request.id, secret: request.secret }, options, MAX_PAIR_BYTES, request.secret)
  const answer = record(body)
  if (status === 202) {
    const left = amount(answer['expires_in'])
    return { state: 'waiting', expiresAt: left === null ? undefined : now() + left * 1000, pollS: pollSeconds(wholeOrNull(answer['poll_s'])) }
  }
  if (status === 200) {
    const token = answer['token']
    if (typeof token !== 'string' || !/^[\x21-\x7E]{1,4096}$/.test(token)) {
      const named = typeof answer['name'] === 'string' && isPairingName(answer['name']) ? answer['name'] : request.name
      throw new PairingLostError(`${origin.host} said the pairing was approved, but sent no token Fieldbook can use.`, named)
    }
    return { state: 'approved', paired: pairedOf(answer, token) }
  }
  if (status === 410) return { state: answer['status'] === 'rejected' || errorCode(body) === 'pairing_rejected' ? 'rejected' : 'expired' }
  if (status === 403 || status === 404) return { state: 'gone' }
  if (status === 429 || status === 503) return { state: 'later', retryAfterS }
  throw new OutcropError('http', `${origin.host} answered the collection of the pairing with HTTP ${status}.`, status)
}

/**
 * The server approved the pairing and the token cannot be used, or may not have reached this computer: a token may
 * exist on the server that nobody holds. `tokenName`: the name to revoke it by, where known.
 */
export class PairingLostError extends OutcropError {
  override name = 'PairingLostError'
  readonly tokenName: string | undefined

  constructor(message: string, tokenName: string | undefined) {
    super('invalid-answer', message)
    this.tokenName = tokenName
  }
}

/** A name from a server, used only when it is one a token can have (no control characters, nothing to run). */
function nameOrNull(value: unknown): string | null {
  return typeof value === 'string' && isPairingName(value) ? value : null
}

function pairedOf(answer: Record<string, unknown>, token: string): PairedToken {
  const https = isObject(answer['https']) ? answer['https'] : null
  const port = https === null ? null : wholeOrNull(https['port'])
  const fingerprint = https === null ? null : text(https['ca_sha256'])
  return {
    token,
    tokenId: text(answer['token_id']),
    name: nameOrNull(answer['name']),
    scopes: strings(answer['scopes']) ?? [],
    networks: strings(answer['networks']) ?? [],
    expiresAt: amount(answer['expires_at']),
    replaced: nameOrNull(answer['replaced']),
    https:
      https === null || port === null || port < 1 || port > 65535
        ? null
        : { port, url: text(https['url']), ca: text(https['ca']), caSha256: fingerprint !== null && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint) ? fingerprint : null },
  }
}

/** How the poll loop waits and tells time: the real clock, or a test's. */
export interface PairingClock {
  now(): number
  /** Wait `ms`; stop early, with the signal's reason, when it is aborted. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

export const REAL_CLOCK: PairingClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('stopped'))
        return
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(signal.reason instanceof Error ? signal.reason : new Error('stopped'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }),
}

/** How waiting for an approval ended. */
export type PairingOutcome =
  | { readonly state: 'approved'; readonly paired: PairedToken }
  | { readonly state: 'rejected' }
  | { readonly state: 'expired' }
  | { readonly state: 'gone' }
  | { readonly state: 'cancelled' }

export interface WaitOptions extends RequestOptions {
  readonly clock?: PairingClock
  /** Each time the server says it still waits: the ms left, by this computer's clock. */
  readonly onWaiting?: (msLeft: number) => void
  /** When the server cannot be reached for a while: what went wrong. It is asked again until the request ends. */
  readonly onTrouble?: (error: OutcropError) => void
}

/** How long past the request's end the loop asks once more: the server judges the end by its own clock. */
const GRACE_MS = 5000

/** How long the server keeps an approved token for its computer to collect. */
const COLLECT_MS = 120_000

/**
 * Collect at the pace the server asks (`poll_s`; `Retry-After` on a 429 or a 503, at most half a minute) until it is
 * approved, rejected or ends (at the request's first end, at most ten minutes away), or `signal` stops it
 * (`cancelled`). A server that cannot be reached is asked again, more slowly, until the
 * request's end: a request approved meanwhile is collected once it answers (within the two minutes the server keeps it).
 * @throws OutcropError when the server answers what no Outcrop server sends.
 */
export async function waitForApproval(serverUrl: string, request: PairRequest, options: WaitOptions = {}): Promise<PairingOutcome> {
  const clock = options.clock ?? REAL_CLOCK
  const signal = options.signal ?? new AbortController().signal
  // The end is the request's first, and at most a window's length away: no answer of the server moves it.
  const end = Math.min(request.expiresAt, clock.now() + MAX_WINDOW_MS)
  let waitMs = request.pollS * 1000
  let failures = 0
  const requestOptions: RequestOptions = { signal, timeoutMs: options.timeoutMs, fetch: options.fetch, trust: options.trust }
  for (;;) {
    if (signal.aborted) return { state: 'cancelled' }
    let collected: Collected
    try {
      collected = await collectPairing(serverUrl, request, requestOptions, () => clock.now())
      failures = 0
    } catch (error) {
      if (signal.aborted || (error instanceof OutcropError && error.code === 'aborted')) return { state: 'cancelled' }
      if (!(error instanceof OutcropError) || (error.code !== 'unreachable' && error.code !== 'timeout')) throw error
      failures += 1
      options.onTrouble?.(error)
      // An approval just before the end may still wait to be collected: the server keeps it two minutes.
      if (clock.now() > end + COLLECT_MS) return { state: 'expired' }
      collected = { state: 'later', retryAfterS: Math.min(2 ** failures, 15) }
    }
    switch (collected.state) {
      case 'approved':
      case 'rejected':
      case 'gone':
        return collected
      case 'expired':
        return { state: 'expired' }
      case 'waiting':
        waitMs = collected.pollS * 1000
        options.onWaiting?.(Math.max(0, end - clock.now()))
        break
      case 'later':
        waitMs = Math.max(request.pollS, collected.retryAfterS ?? request.pollS * 2) * 1000
        break
    }
    // Past its end, the server says so once more (a 410), or forgets it (a 403): ask once after the end, then stop.
    if (clock.now() > end + (failures > 0 ? COLLECT_MS : GRACE_MS)) return { state: 'expired' }
    try {
      await clock.sleep(Math.min(waitMs, MAX_POLL_MS), signal)
    } catch {
      return { state: 'cancelled' }
    }
  }
}

/**
 * One connection to one address, for a whole pairing: the server's name is looked up once, its addresses are tried in
 * turn, both families (as Node tries them for any connection: `localhost` is often ::1 first, with a server listening
 * on 127.0.0.1 alone), and every request after the first connection goes to the address that answered, over the same
 * connection while it stays open (the server gives the token only to the address, and the address family, that
 * asked). With `trust`, the server's certificate authority, for an HTTPS address.
 */
export function pairingConnection(serverUrl: string, options: { readonly lookup?: LookupFunction } = {}): { readonly fetch: Fetcher; close(): void } {
  const secure = new URL(serverUrl).protocol === 'https:'
  const agent = secure ? new HttpsAgent({ keepAlive: true, maxSockets: 1 }) : new HttpAgent({ keepAlive: true, maxSockets: 1 })
  const resolve = options.lookup ?? (dnsLookup as unknown as LookupFunction)
  let found: readonly Address[] | undefined
  let pinned: Address | undefined
  // The address the first connection reached: every later one goes there.
  const connect = agent.createConnection.bind(agent) as (...args: unknown[]) => Socket
  agent.createConnection = ((...args: unknown[]) => {
    const socket = connect(...args)
    socket.once('connect', () => {
      const address = socket.remoteAddress
      if (pinned === undefined && address !== undefined) pinned = { address, family: socket.remoteFamily === 'IPv6' ? 6 : 4 }
    })
    return socket
  }) as typeof agent.createConnection
  const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
    if (isIP(hostname) !== 0) {
      reply(callback, lookupOptions, [{ address: hostname, family: isIP(hostname) }])
      return
    }
    const known = pinned === undefined ? found : [pinned]
    if (known !== undefined) {
      reply(callback, lookupOptions, known)
      return
    }
    resolve(hostname, { ...lookupOptions, all: true }, (error, addresses, family) => {
      if (error !== null) {
        callback(error, '', 0)
        return
      }
      const list = Array.isArray(addresses) ? addresses.map((each) => ({ address: String(each.address), family: Number(each.family) })) : [{ address: String(addresses), family: Number(family ?? 4) }]
      found = list
      reply(callback, lookupOptions, list)
    })
  }
  return {
    fetch: (url, init) => nodeFetch(url, init, { agent, lookup }),
    close: () => agent.destroy(),
  }
}

interface Address {
  readonly address: string
  readonly family: number
}

/** Answer a lookup the way it was asked: the first address, or the list (`all`, as Node's own connections ask). */
function reply(callback: Parameters<LookupFunction>[2], options: { all?: boolean }, addresses: readonly Address[]): void {
  const call = callback as unknown as (error: null, address: string | Address[], family?: number) => void
  const [first = { address: '', family: 4 }] = addresses
  if (options.all === true) call(null, [...addresses])
  else call(null, first.address, first.family)
}

/** The pace of collecting: what the server says, at least a second and at most half a minute; 2 s when it says nothing. */
function pollSeconds(value: number | null): number {
  if (value === null) return 2
  return Math.min(Math.max(value, 1), 30)
}

function errorCode(body: unknown): string | undefined {
  const error = record(body)['error']
  return isObject(error) && typeof error['code'] === 'string' ? error['code'] : undefined
}

/** A refusal of a request to pair, in the person's words. */
function refusal(host: string, status: number, body: unknown, retryAfterS: number | undefined): OutcropError {
  const code = errorCode(body)
  if (status === 403 && code === 'pairing_closed') return new PairingError('closed', `Pairing is not open on ${host}. ${HOW_TO_OPEN}`, status)
  if (status === 403 && code === 'browser_refused') return new PairingError('browser', `${host} refused the request to pair as one from a web browser.`, status)
  if (status === 403 && code === 'host_refused') {
    return new PairingError('host', `${host} refused the request to pair: the name this computer used for it is not one of the server's own names. Use the name in its console's address.`, status)
  }
  if (status === 400 && code === 'invalid_name') return new PairingError('name', `${host} refused the computer's name: a name is 1 to 64 letters, digits, spaces or . _ @ -, starting with a letter or a digit.`, status)
  if (status === 429) {
    const why = code === 'pairing_full' ? 'too many computers are already waiting to be approved' : 'this computer asked too often'
    return new PairingError('busy', `${host} cannot take another request to pair now: ${why}.${retryAfterS === undefined ? '' : ` Try again in ${retryAfterS} s.`}`, status, retryAfterS)
  }
  if (status === 503) return new PairingError('unavailable', `${host} cannot take a request to pair now (it cannot write its records). Try again in a moment.`, status, retryAfterS)
  if (status === 404) return new PairingError('other', `${host} cannot pair: it is older than pairing.`, status)
  return new PairingError('other', `${host} answered the request to pair with HTTP ${status}${code === undefined ? '' : ` (${text(code) ?? ''})`}.`, status, retryAfterS)
}
