// The network for the agent's commands, in the supervisor (PLAN §4.5): with "Ask per site" or "Every site", one proxy
// socket per dsh session in the proxy folder of the data folder (which commands never see), the policy that decides
// what each may reach, and the control socket's requests that bring its questions to the person:
//
//   network-questions {after?, waitMs?, counts?} → {mode, version, questions}   (a long poll; counts false: a
//                                        client that cannot answer, which does not count as one there to ask)
//   network-answer    {questionId, allow, once?} → {outcome: allowed | denied | gone | waiting}
//                                        (once: a no not kept, and left to a window that follows the questions)
//   network-sites     {sessionId}        → {sites: SiteAnswer[]}
//   network-forget    {sessionId, host, port} → {outcome: forgotten | gone, closed}
//                                        (the person takes back an answer: the site is asked about again next time,
//                                        and the connections let through to it are closed; gone when there was none)
//
// A session's socket is opened as soon as the supervisor hears of the session (dsh's `api-session/added`, a status or
// an activity of it, or its list when dsh is ready): before its first turn, and so before its first command. The
// sandbox script mounts it, when it is there, into each command of that session (DSH_SESSION_ID, which dsh sets for
// the command and the model cannot). A session dsh unloads (`api-session/removed`) loses its socket and its connections,
// and keeps its answers for when it runs again; its answers go only when a window deletes it (forgetSessions, through
// the checkpoints' forget request), when the setting changes, or when the supervisor stops. When dsh stops, every socket
// closes with every connection (the commands have gone with dsh), and the answers stay for when it is ready again.
//
// The Outcrop server's name is looked up at each attach and every minute after, on the supervisor's own path (not
// counted with the commands' lookups); the last addresses found are kept, and while none is known the proxy reaches
// nothing on another port than the server's.
import { randomBytes } from 'node:crypto'
import { readdir, readFile, lstat, rm } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { join } from 'node:path'
import { isIP } from 'node:net'
import type { Socket } from 'node:net'
import { writeFileAtomic } from '../atomic.ts'
import type { AddressVerdict } from './addresses.ts'
import type { ControlAnswer, ControlHandler } from '../agent/control.ts'
import { ControlRefusal } from '../agent/control.ts'
import { listSessions } from '../gateway/api.ts'
import type { EventChannel, GatewayClient } from '../gateway/client.ts'
import type { SessionSummary } from '../gateway/wire.ts'
import type { FieldbookPaths } from '../paths.ts'
import { proxySocketsDir } from '../agent/install.ts'
import { NetworkPolicy } from './policy.ts'
import type { ProxyMode, SessionInfo } from './policy.ts'
import { SessionProxy } from './server.ts'
import type { SessionProxyOptions } from './server.ts'
import { SharedProxyPort } from './shared-port.ts'
import { normalHost, siteKey } from './sites.ts'
import type { Site } from './sites.ts'
import { makeOwnFolder } from '../own-folders.ts'

/** A session ID the sandbox script takes as the name of a socket: letters, digits, `-` and `_`, at most 64. */
export const SESSION_SOCKET_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** The most sessions with a socket open at once; past it, the one heard of longest ago is closed. */
const MAX_SOCKETS = 512

/** The longest a long poll for questions may wait. */
const MAX_WAIT_MS = 60_000

export interface AgentNetworkOptions {
  readonly paths: Pick<FieldbookPaths, 'dataDir'>
  readonly mode: ProxyMode
  /**
   * How a session's commands reach its proxy: `socket` (Linux, the default), a unix socket in the proxy folder that the
   * sandbox script mounts into each command; `loopback` (macOS), a port of 127.0.0.1 for each session, written into a
   * file named by the session in the proxy folder with a secret of the session's that each request must carry, which the
   * Seatbelt script reads and allows that command alone; `shared-loopback` (Windows), one fixed port of 127.0.0.1 for
   * every session (sharedPort), told apart by each session's secret, in the same file.
   */
  readonly transport?: 'socket' | 'loopback' | 'shared-loopback'
  /**
   * For `shared-loopback` (Windows): the one port of 127.0.0.1 every session's proxy is reached on, which setup's
   * network filters let fieldbook-sandbox reach (shared-port.ts). Each session's file holds that port and the session's
   * secret, as with `loopback`. Read once by the supervisor, for this AgentNetwork's life (setup changes it only when a
   * kept port has since been reserved by Windows: the next start of the agent takes the new one).
   */
  readonly sharedPort?: number | undefined
  /** Told each time the shared port starts or stops being listened on: why not (sharedPortProblem), or undefined. */
  readonly onSharedProblem?: ((problem: Error | undefined) => void) | undefined
  /** The Outcrop server: no other port of it is reached through the proxy. */
  readonly server?: { readonly host: string; readonly port: number } | undefined
  /**
   * Look up the supervisor's own names (the Outcrop server's), apart from the commands' lookups and their caps:
   * dns.lookup by default, on a thread pool the supervisor is started with room in (UV_THREADPOOL_SIZE).
   */
  readonly resolveOwn?: (host: string, signal: AbortSignal) => Promise<readonly string[]>
  /** This computer's own addresses (the policy's default: its interfaces', read at each check). */
  readonly localAddresses?: () => readonly string[]
  /** How often the Outcrop server's addresses are looked up again. A minute when left out. */
  readonly serverRefreshMs?: number
  readonly log: (line: string) => void
  /** Look up a name's addresses: dns.lookup by default. */
  readonly resolve?: (host: string, signal: AbortSignal) => Promise<readonly string[]>
  /** What an address is: addresses.ts by default. */
  readonly classify?: (address: string) => AddressVerdict
  readonly connect?: (address: string, port: number) => Socket
  readonly noClientMs?: number
  readonly answerWaitMs?: number
  readonly limits?: { readonly maxConnections?: number; readonly maxBytes?: number; readonly idleMs?: number }
}

/** dns.lookup, every address, as the system's resolver gives them (its hosts file and mDNS included). */
export async function lookupAll(host: string, signal: AbortSignal): Promise<readonly string[]> {
  signal.throwIfAborted()
  const found = await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })),
  ])
  return found.map((entry) => entry.address)
}

export class AgentNetwork {
  readonly policy: NetworkPolicy
  readonly #options: AgentNetworkOptions
  readonly #dir: string
  readonly #proxies = new Map<string, Promise<SessionProxy | undefined>>()
  /** The sockets open now, once listening: for what is done at once, without waiting (forgetSite). */
  readonly #open = new Map<string, SessionProxy>()
  #sessions = new Map<string, SessionSummary>()
  #gateway: GatewayClient | undefined
  #events: EventChannel | undefined
  #attached = 0
  #listing: Promise<void> | undefined
  /** Closes under way, by session: a socket is opened again only once its last close is over. */
  readonly #closing = new Map<string, Promise<void>>()
  /** The Outcrop server's addresses as last found; `undefined` while none is known. */
  #serverAddresses: readonly string[] | undefined
  #serverTimer: NodeJS.Timeout | undefined
  /** The listener on the shared port (`shared-loopback`), kept from the first attach until dispose. */
  #shared: Promise<SharedProxyPort | undefined> | undefined
  /** Why the shared port could not be listened on, the last time it was tried. */
  #sharedProblem: Error | undefined
  #sharedTriedAt = 0

  constructor(options: AgentNetworkOptions) {
    this.#options = options
    this.#dir = proxySocketsDir(options.paths)
    const server = options.server
    // An address needs no lookup; a name is looked up at attach and every minute after (refreshServer).
    if (server !== undefined && isIP(server.host) !== 0) this.#serverAddresses = [server.host]
    this.policy = new NetworkPolicy({
      mode: options.mode,
      resolve: options.resolve ?? lookupAll,
      classify: options.classify,
      localAddresses: options.localAddresses,
      ...(server === undefined ? {} : { server: { port: server.port }, serverAddresses: () => this.#serverAddresses }),
      sessionInfo: (sessionId) => this.#sessionInfo(sessionId),
      log: options.log,
      noClientMs: options.noClientMs,
      answerWaitMs: options.answerWaitMs,
    })
  }

  /** The socket a session's commands are given, whether or not it is open. */
  socketOf(sessionId: string): string {
    return join(this.#dir, sessionId)
  }

  /** dsh is ready: hear of its sessions from now on, and open a socket for each that is loaded or running. */
  async attach(gateway: GatewayClient): Promise<void> {
    await this.detach()
    const attached = ++this.#attached
    this.#gateway = gateway
    await this.#prepareFolder()
    if (this.#options.transport === 'shared-loopback') await this.#sharedListener()
    await this.refreshServer()
    if (this.#serverTimer === undefined && this.#options.server !== undefined && isIP(this.#options.server.host) === 0) {
      this.#serverTimer = setInterval(() => void this.refreshServer(), this.#options.serverRefreshMs ?? 60_000)
      this.#serverTimer.unref()
    }
    await this.#openEvents(gateway, attached)
  }

  /**
   * Look the Outcrop server's name up again, every address family; the last set found is kept when a lookup fails,
   * and while none was ever found the proxy reaches no other port than the server's.
   */
  async refreshServer(): Promise<void> {
    const server = this.#options.server
    if (server === undefined || isIP(server.host) !== 0) return
    try {
      const found = await (this.#options.resolveOwn ?? lookupAll)(server.host, AbortSignal.timeout(10_000))
      if (found.length > 0) this.#serverAddresses = [...found]
    } catch (error) {
      this.#options.log(`network: could not look up the Outcrop server's name${this.#serverAddresses === undefined ? ', and no address of it is known: the proxy reaches nothing on another port than its own until it is' : ', so its addresses as last found are kept'}: ${messageOf(error)}`)
    }
  }

  async #prepareFolder(): Promise<void> {
    await makeOwnFolder(this.#dir)
    // What an earlier supervisor left: its sockets, and nothing else of anyone's.
    for (const name of await readdir(this.#dir).catch(() => [])) {
      if (this.#proxies.has(name)) continue
      const path = join(this.#dir, name)
      const found = await lstat(path).catch(() => undefined)
      // A port file of an earlier supervisor's, whose proxy is gone: a session's name, holding nothing but a number.
      const stalePort = this.#options.transport !== undefined && this.#options.transport !== 'socket' && found?.isFile() === true && SESSION_SOCKET_NAME.test(name) && found.size <= 80
      if (found?.isSocket() === true || stalePort) await rm(path, { force: true }).catch(() => undefined)
    }
  }

  async #openEvents(gateway: GatewayClient, attached: number): Promise<void> {
    try {
      const events = await gateway.openEvents(
        {
          onNotice: (notice) => {
            switch (notice.kind) {
              case 'added':
                this.#sessions.set(notice.session.sessionId, notice.session)
                void this.open(notice.session.sessionId)
                return
              case 'removed':
                // dsh unloads a session it has not used for a while, as well as one deleted: its socket closes, and
                // its answers stay (forgetSessions drops them when a window deletes it).
                this.#sessions.delete(notice.sessionId)
                void this.closeSession(notice.sessionId, { forget: false })
                return
              case 'status':
              case 'activity':
                void this.open(notice.sessionId)
                return
              default:
                return
            }
          },
          // A request for an answer is never answered here.
        },
        { timeoutMs: 15_000 },
      )
      if (attached !== this.#attached) {
        events.close()
        return
      }
      this.#events = events
      void events.done.then(() => {
        if (attached !== this.#attached || this.#events !== events) return
        this.#events = undefined
        setTimeout(() => {
          if (attached === this.#attached) void this.#openEvents(gateway, attached)
        }, 2000).unref()
      })
      await this.#refreshSessions(true)
      for (const session of this.#sessions.values()) if (session.running || session.agentAvailable) void this.open(session.sessionId)
    } catch (error) {
      this.#options.log(`network: could not follow dsh's sessions, so commands of sessions it starts now have no network: ${messageOf(error)}`)
    }
  }

  /** Open a session's socket, if it is not open. @returns it, or `undefined` when it cannot be. */
  open(sessionId: string): Promise<SessionProxy | undefined> {
    const known = this.#proxies.get(sessionId)
    if (known !== undefined) return known
    if (this.#gateway === undefined) return Promise.resolve(undefined)
    const path = this.socketOf(sessionId)
    if (!SESSION_SOCKET_NAME.test(sessionId)) {
      this.#options.log(`network: session ${JSON.stringify(sessionId.slice(0, 80))} gets no proxy: its ID is not a name the sandbox script takes for a socket; its commands have no network`)
      const none = Promise.resolve(undefined)
      this.#proxies.set(sessionId, none)
      return none
    }
    // After the last close of the same session's socket, which removes its file: never over a new one.
    const closing = this.#closing.get(sessionId) ?? Promise.resolve()
    const listening = { sessionId, policy: this.policy, connect: this.#options.connect, limits: this.#options.limits, log: this.#options.log }
    const opening: Promise<SessionProxy | undefined> = closing
      .then(() =>
        this.#options.transport === 'loopback'
          ? this.#listenLoopback(path, listening)
          : this.#options.transport === 'shared-loopback'
            ? this.#listenShared(path, listening)
            : SessionProxy.listen({ socketPath: path, ...listening }),
      )
      .then(
        async (proxy) => {
          // Closed meanwhile (dsh went, or the session was closed): not kept open.
          if (this.#proxies.get(sessionId) === opening) {
            this.#open.set(sessionId, proxy)
            return proxy
          }
          await proxy.close()
          return undefined
        },
        (error: unknown) => {
          this.#options.log(`network: could not open the proxy of session ${sessionId}: ${messageOf(error)}`)
          if (this.#proxies.get(sessionId) === opening) this.#proxies.delete(sessionId)
          return undefined
        },
      )
    this.#proxies.set(sessionId, opening)
    if (this.#proxies.size > MAX_SOCKETS) {
      const oldest = this.#proxies.keys().next().value
      if (oldest !== undefined && oldest !== sessionId) void this.closeSession(oldest, { forget: false })
    }
    return opening
  }

  /**
   * A session's proxy on a loopback port, and the file the Seatbelt script reads the port from (mode 0600, written in
   * one step). Closed again when the file cannot be written: its commands then have no network.
   */
  async #listenLoopback(file: string, listening: Parameters<typeof SessionProxy.listenLoopback>[0]): Promise<SessionProxy> {
    // The session's secret, which its commands' proxy variables carry: no other program on this computer can use the port.
    const secret = randomBytes(32).toString('hex')
    const proxy = await SessionProxy.listenLoopback({ ...listening, secret })
    try {
      await writeFileAtomic(file, `${String(proxy.port)} ${secret}\n`, { mode: 0o600, dirMode: 0o700 })
    } catch (error) {
      await proxy.close()
      throw error
    }
    return proxy
  }

  /**
   * The listener on the shared port, listening from the first time it is asked for until dispose. One that could not
   * listen is tried again when asked for at least ten seconds later; meanwhile there is none.
   */
  async #sharedListener(): Promise<SharedProxyPort | undefined> {
    const port = this.#options.sharedPort
    if (port === undefined) return undefined
    const known = await this.#shared
    if (known !== undefined) return known
    const now = Date.now()
    if (this.#shared !== undefined && now - this.#sharedTriedAt < 10_000) return undefined
    this.#sharedTriedAt = now
    const listening = SharedProxyPort.listen({ port, log: this.#options.log }).then(
      (listener) => {
        if (this.#sharedProblem !== undefined) this.#options.log(`network: the proxy listens on 127.0.0.1 port ${String(port)} now`)
        this.#sharedProblem = undefined
        this.#options.onSharedProblem?.(undefined)
        return listener
      },
      (error: unknown) => {
        this.#sharedProblem = error instanceof Error ? error : new Error(String(error))
        this.#options.log(`network: the proxy could not listen, so commands have no network through it: ${messageOf(error)}`)
        this.#options.onSharedProblem?.(this.#sharedProblem)
        return undefined
      },
    )
    this.#shared = listening
    return listening
  }

  /** Why the shared port is not listened on, where it is not: for doctor (wording.ts's proxyPortTakenMessage). */
  get sharedPortProblem(): Error | undefined {
    return this.#sharedProblem
  }

  /**
   * A session's proxy on the shared port: its secret registered with the listener, and its file written (mode 0600, in
   * one step) for the runner. Taken back when the file cannot be written.
   */
  async #listenShared(file: string, listening: Omit<SessionProxyOptions, 'socketPath' | 'secret'>): Promise<SessionProxy> {
    const listener = await this.#sharedListener()
    if (listener === undefined) throw this.#sharedProblem ?? new Error("the proxy's port is not known")
    const secret = randomBytes(32).toString('hex')
    const proxy = SessionProxy.shared({ ...listening, secret, port: listener.port })
    listener.add(secret, proxy)
    try {
      await writeFileAtomic(file, `${String(listener.port)} ${secret}\n`, { mode: 0o600, dirMode: 0o700 })
    } catch (error) {
      listener.remove(proxy)
      await proxy.close()
      throw error
    }
    return proxy
  }

  /** Remove a loopback proxy's port file, where it still names that proxy's port (not one written since). */
  async #removePortFile(sessionId: string, proxy: SessionProxy | undefined): Promise<void> {
    if (proxy?.port === undefined) return
    const file = this.socketOf(sessionId)
    const text = await readFile(file, 'utf8').catch(() => undefined)
    if (text?.startsWith(`${String(proxy.port)} `) === true) await rm(file, { force: true }).catch(() => undefined)
  }

  /** Close a session's socket and its connections; with `forget`, its answers and questions go too. */
  async closeSession(sessionId: string, { forget }: { forget: boolean }): Promise<void> {
    const proxy = this.#proxies.get(sessionId)
    this.#proxies.delete(sessionId)
    this.#open.delete(sessionId)
    if (forget) this.policy.forget(sessionId)
    const before = this.#closing.get(sessionId) ?? Promise.resolve()
    const closing = before
      .then(async () => {
        const open = await proxy
        // The port file first, so that no command is given a port nobody listens on, or another program will.
        await this.#removePortFile(sessionId, open)
        if (open !== undefined) (await this.#shared)?.remove(open)
        await open?.close()
      })
      .catch(() => undefined)
    this.#closing.set(sessionId, closing)
    await closing
    if (this.#closing.get(sessionId) === closing) this.#closing.delete(sessionId)
  }

  /**
   * The person forgets their answer for a session's site (policy.forgetSite): the next connection to it is decided
   * afresh, and every connection the answer let through is closed at once, through whichever socket it came (the
   * session's own, or a subagent's, listed by dsh or not): each socket knows which session's answers let each of its
   * connections through.
   * @returns whether there was an answer, and how many connections were closed.
   */
  forgetSite(sessionId: string, site: Site): { readonly forgotten: boolean; readonly closed: number } {
    if (!this.policy.forgetSite(sessionId, site)) return { forgotten: false, closed: 0 }
    const key = siteKey(site)
    let closed = 0
    for (const proxy of this.#open.values()) closed += proxy.closeSite(sessionId, key)
    if (closed > 0) this.#options.log(`network: ${closed} connection${closed === 1 ? '' : 's'} to ${key} of session ${sessionId} closed`)
    return { forgotten: true, closed }
  }

  /** Sessions deleted (a window says so): their answers go, with their sockets. */
  async forgetSessions(sessionIds: readonly string[]): Promise<void> {
    await Promise.all(sessionIds.map((sessionId) => this.closeSession(sessionId, { forget: true })))
  }

  /** dsh went away: every socket closes, with every connection. The answers stay. */
  async detach(): Promise<void> {
    this.#attached += 1
    this.#events?.close()
    this.#events = undefined
    this.#gateway = undefined
    this.#sessions.clear()
    await Promise.all([...this.#proxies.keys()].map((sessionId) => this.closeSession(sessionId, { forget: false })))
  }

  /** The supervisor stops: all of it goes. */
  async dispose(): Promise<void> {
    if (this.#serverTimer !== undefined) clearInterval(this.#serverTimer)
    this.#serverTimer = undefined
    await this.detach()
    const shared = await this.#shared
    this.#shared = undefined
    await shared?.close()
    this.policy.close()
  }

  /** The sessions with a socket open now: for tests. */
  get openSessions(): string[] {
    return [...this.#proxies.keys()]
  }

  async #sessionInfo(sessionId: string): Promise<SessionInfo> {
    if (!this.#sessions.has(sessionId)) await this.#refreshSessions(false)
    const session = this.#sessions.get(sessionId)
    const root = this.#rootOf(sessionId)
    return { root, folder: session?.cwd ?? this.#sessions.get(root)?.cwd }
  }

  /** The session whose answers a session's are, as dsh's list last said: itself, or its subagents' tree's root. */
  #rootOf(sessionId: string): string {
    let root = sessionId
    let at = this.#sessions.get(sessionId)
    for (let depth = 0; at?.parentSessionId !== undefined && depth < 8; depth += 1) {
      root = at.parentSessionId
      at = this.#sessions.get(root)
    }
    return root
  }

  async #refreshSessions(force: boolean): Promise<void> {
    const gateway = this.#gateway
    if (gateway === undefined) return
    if (this.#listing !== undefined && !force) return this.#listing
    const listing = (async () => {
      try {
        const sessions = await listSessions(gateway, { timeoutMs: 10_000 })
        this.#sessions = new Map(sessions.map((session) => [session.sessionId, session]))
      } catch (error) {
        this.#options.log(`network: could not list dsh's sessions: ${messageOf(error)}`)
      }
    })()
    this.#listing = listing
    try {
      await listing
    } finally {
      if (this.#listing === listing) this.#listing = undefined
    }
  }

  /** The control socket's requests. */
  handlers(): Record<string, ControlHandler> {
    return networkHandlers(this)
  }
}

/**
 * The control socket's network requests, for a supervisor with the proxy (`network`) or without it, whose answers say
 * so (`mode` is then `off`, and a long poll returns at once).
 */
export function networkHandlers(network: AgentNetwork | undefined): Record<string, ControlHandler> {
  return {
    'network-questions': async (request): Promise<ControlAnswer> => {
      if (network === undefined) return { mode: 'off', version: 0, questions: [] }
      const after = request['after']
      const wait = request['waitMs']
      const waitMs = typeof wait === 'number' && Number.isFinite(wait) ? Math.max(0, Math.min(MAX_WAIT_MS, wait)) : 0
      const { version, questions } = await network.policy.waitQuestions(typeof after === 'number' ? after : undefined, waitMs, undefined, { counts: request['counts'] !== false })
      return { mode: network.policy.mode, version, questions }
    },
    'network-answer': (request): ControlAnswer => {
      // Not `id`: that is the request's own, on the control socket.
      const id = request['questionId']
      const allow = request['allow']
      if (typeof id !== 'string' || id === '' || id.length > 100 || typeof allow !== 'boolean') throw new ControlRefusal('bad-request', 'An answer names a question by its questionId, and says allow: true or false.')
      if (network === undefined) return { outcome: 'gone' }
      return { outcome: network.policy.answer(id, allow, { remember: request['once'] !== true }) }
    },
    'network-sites': (request): ControlAnswer => {
      const sessionId = request['sessionId']
      if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200) throw new ControlRefusal('bad-request', 'sessionId is missing.')
      return { mode: network?.policy.mode ?? 'off', sites: network?.policy.answers(sessionId) ?? [] }
    },
    'network-forget': (request): ControlAnswer => {
      // Taken from the same clients as an answer: whoever may use the control socket (the person's own, 0600).
      const sessionId = request['sessionId']
      const rawHost = request['host']
      const port = request['port']
      const host = typeof rawHost === 'string' && rawHost.length <= 300 ? normalHost(rawHost) : undefined
      if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200 || host === undefined || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ControlRefusal('bad-request', 'A site to forget is named by its session (sessionId), its host and its port.')
      }
      if (network === undefined) return { outcome: 'gone', closed: 0 }
      const { forgotten, closed } = network.forgetSite(sessionId, { host, port })
      return { outcome: forgotten ? 'forgotten' : 'gone', closed }
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
