// The network for the agent's commands, in the supervisor (PLAN §4.5): with "Ask per site" or "Every site", one proxy
// socket per dsh session in the proxy folder of the data folder (which commands never see), the policy that decides
// what each may reach, and the control socket's requests that bring its questions to the person:
//
//   network-questions {after?, waitMs?}  → {mode, version, questions: NetworkQuestion[]}   (a long poll)
//   network-answer    {id, allow}        → {outcome: allowed | denied | gone}
//   network-sites     {sessionId}        → {sites: SiteAnswer[]}
//
// A session's socket is opened as soon as the supervisor hears of the session (dsh's `api-session/added`, a status or
// an activity of it, or its list when dsh is ready): before its first turn, and so before its first command. The
// sandbox script mounts it, when it is there, into each command of that session (DSH_SESSION_ID, which dsh sets for
// the command and the model cannot). A session dsh removes loses its socket, its connections and its answers; when dsh
// stops, every socket closes with every connection (the commands have gone with dsh), and the answers stay for when it
// is ready again; when the supervisor stops, all of it goes.
import { mkdir, readdir, lstat, rm } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { join } from 'node:path'
import type { Socket } from 'node:net'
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

/** A session ID the sandbox script takes as the name of a socket: letters, digits, `-` and `_`, at most 64. */
export const SESSION_SOCKET_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** The longest path a unix socket can have on Linux, in bytes, its final NUL left out. */
const MAX_SOCKET_PATH = 107

/** The most sessions with a socket open at once; past it, the one heard of longest ago is closed. */
const MAX_SOCKETS = 512

/** The longest a long poll for questions may wait. */
const MAX_WAIT_MS = 60_000

export interface AgentNetworkOptions {
  readonly paths: Pick<FieldbookPaths, 'dataDir'>
  readonly mode: ProxyMode
  /** The Outcrop server: no other port of it is reached through the proxy. */
  readonly server?: { readonly host: string; readonly port: number } | undefined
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
  #sessions = new Map<string, SessionSummary>()
  #gateway: GatewayClient | undefined
  #events: EventChannel | undefined
  #attached = 0
  #listing: Promise<void> | undefined

  constructor(options: AgentNetworkOptions) {
    this.#options = options
    this.#dir = proxySocketsDir(options.paths)
    this.policy = new NetworkPolicy({
      mode: options.mode,
      resolve: options.resolve ?? lookupAll,
      classify: options.classify,
      server: options.server,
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
    await this.#openEvents(gateway, attached)
  }

  async #prepareFolder(): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 })
    // What an earlier supervisor left: its sockets, and nothing else of anyone's.
    for (const name of await readdir(this.#dir).catch(() => [])) {
      if (this.#proxies.has(name)) continue
      const path = join(this.#dir, name)
      if ((await lstat(path).catch(() => undefined))?.isSocket() === true) await rm(path, { force: true }).catch(() => undefined)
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
                this.#sessions.delete(notice.sessionId)
                void this.closeSession(notice.sessionId, { forget: true })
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
    if (!SESSION_SOCKET_NAME.test(sessionId) || Buffer.byteLength(path) > MAX_SOCKET_PATH) {
      this.#options.log(`network: session ${JSON.stringify(sessionId.slice(0, 80))} gets no proxy: its socket would be ${path}, which is not a name or not a path a socket can have; its commands have no network`)
      const none = Promise.resolve(undefined)
      this.#proxies.set(sessionId, none)
      return none
    }
    const opening = SessionProxy.listen({
      socketPath: path,
      sessionId,
      policy: this.policy,
      connect: this.#options.connect,
      limits: this.#options.limits,
      log: this.#options.log,
    }).catch((error: unknown) => {
      this.#options.log(`network: could not open the proxy of session ${sessionId}: ${messageOf(error)}`)
      this.#proxies.delete(sessionId)
      return undefined
    })
    this.#proxies.set(sessionId, opening)
    if (this.#proxies.size > MAX_SOCKETS) {
      const oldest = this.#proxies.keys().next().value
      if (oldest !== undefined && oldest !== sessionId) void this.closeSession(oldest, { forget: false })
    }
    return opening
  }

  /** Close a session's socket and its connections; with `forget`, its answers and questions go too. */
  async closeSession(sessionId: string, { forget }: { forget: boolean }): Promise<void> {
    const proxy = this.#proxies.get(sessionId)
    this.#proxies.delete(sessionId)
    if (forget) this.policy.forget(sessionId)
    await (await proxy)?.close()
  }

  /** dsh went away: every socket closes, with every connection. The answers stay. */
  async detach(): Promise<void> {
    this.#attached += 1
    this.#events?.close()
    this.#events = undefined
    this.#gateway = undefined
    this.#sessions.clear()
    const proxies = [...this.#proxies.values()]
    this.#proxies.clear()
    await Promise.all(proxies.map(async (proxy) => (await proxy)?.close()))
  }

  /** The supervisor stops: all of it goes. */
  async dispose(): Promise<void> {
    await this.detach()
    this.policy.close()
  }

  async #sessionInfo(sessionId: string): Promise<SessionInfo> {
    let session = this.#sessions.get(sessionId)
    if (session === undefined) {
      await this.#refreshSessions(false)
      session = this.#sessions.get(sessionId)
    }
    let root = sessionId
    let at = session
    for (let depth = 0; at?.parentSessionId !== undefined && depth < 8; depth += 1) {
      root = at.parentSessionId
      at = this.#sessions.get(root)
    }
    return { root, folder: session?.cwd ?? at?.cwd }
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
      const { version, questions } = await network.policy.waitQuestions(typeof after === 'number' ? after : undefined, waitMs)
      return { mode: network.policy.mode, version, questions }
    },
    'network-answer': (request): ControlAnswer => {
      const id = request['id']
      const allow = request['allow']
      if (typeof id !== 'string' || id === '' || id.length > 100 || typeof allow !== 'boolean') throw new ControlRefusal('bad-request', 'An answer names a question by its id, and says allow: true or false.')
      if (network === undefined) return { outcome: 'gone' }
      return { outcome: network.policy.answer(id, allow) }
    },
    'network-sites': (request): ControlAnswer => {
      const sessionId = request['sessionId']
      if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200) throw new ControlRefusal('bad-request', 'sessionId is missing.')
      return { mode: network?.policy.mode ?? 'off', sites: network?.policy.answers(sessionId) ?? [] }
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
