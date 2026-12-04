// The window's connection to Fieldbook's shared agent (PLAN §3.3): find it, or have the core start it; sign in for
// this window's own cookie; hold a lease while the window is open; open dsh's `$events` stream; and when the
// connection is lost (dsh was restarted by its supervisor, or the socket dropped), do it all again, with a growing
// delay. Closing the window gives the lease up and leaves the agent running: it stops by itself once nothing uses it.
import { AgentError, findOrStartAgent, GatewayClient, isGatewayError } from '@fieldbook/shared'
import type { AgentStatus, CheckFinding, EventChannel, EventHandlers, FieldbookPaths, SupervisorCommand } from '@fieldbook/shared'

/** A running agent, signed in to, with the lease this connection holds. */
export interface OpenedAgent {
  readonly client: GatewayClient
  readonly status: AgentStatus
  /** Give the lease up. The agent keeps running. */
  release(): Promise<void>
}

/**
 * Find the agent or start it (`fieldbook agent serve`), take this process's lease, and sign in. An agent stopped on
 * purpose (`fieldbook agent stop`) is not started: AgentError `stopped`, until the person says to start it.
 */
export async function openAgent(paths: FieldbookPaths, supervisor: SupervisorCommand, signal?: AbortSignal): Promise<OpenedAgent> {
  const agent = await findOrStartAgent(paths, { supervisor, client: 'vscode', lease: 'process', respectStop: true, ...(signal === undefined ? {} : { signal }) })
  try {
    const client = await GatewayClient.signIn(agent.launchUrl, { signal })
    return { client, status: agent.status, release: () => agent.dispose() }
  } catch (error) {
    await agent.dispose()
    throw error
  }
}

export type ConnectionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'connecting' }
  | {
      readonly kind: 'ready'
      readonly dshVersion: string | undefined
      /** dsh was started again since this window last saw it: a turn that was running was cut off. */
      readonly restarted: boolean
    }
  | { readonly kind: 'reconnecting'; readonly attempt: number; readonly message: string; readonly retryAt: number }
  /** The agent will not start until something is fixed (a check failed); retried only when asked. */
  | { readonly kind: 'failed'; readonly message: string; readonly findings: readonly CheckFinding[]; readonly code: string }
  | { readonly kind: 'closed' }

/** What a ready connection has. */
export interface LiveConnection {
  readonly client: GatewayClient
  readonly events: EventChannel
  readonly status: AgentStatus
}

export interface ConnectionOptions {
  /** How to open the agent; `openAgent` with this window's paths and supervisor command. */
  readonly open: (signal: AbortSignal) => Promise<OpenedAgent>
  /** The `$events` stream's handlers, for every connection this one makes. */
  readonly events: EventHandlers
  /** Called once a connection is ready: the first, and each one made after a loss (`again`). */
  readonly onReady?: (live: LiveConnection, again: boolean) => void
  readonly log?: (line: string) => void
  /** The waits between attempts, in ms; the last one repeats. */
  readonly delays?: readonly number[]
}

const DELAYS = [1000, 2000, 5000, 10_000, 30_000]

export class AgentConnection {
  readonly #options: ConnectionOptions
  #state: ConnectionState = { kind: 'idle' }
  #live: (LiveConnection & { readonly release: () => Promise<void> }) | undefined
  readonly #listeners = new Set<(state: ConnectionState) => void>()
  #running: Promise<void> | undefined
  #abort = new AbortController()
  #wake: (() => void) | undefined
  #lastStatus: AgentStatus | undefined

  constructor(options: ConnectionOptions) {
    this.#options = options
  }

  get state(): ConnectionState {
    return this.#state
  }

  /** The connection, while it is ready. */
  get live(): LiveConnection | undefined {
    return this.#state.kind === 'ready' ? this.#live : undefined
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Connect, unless connected or connecting already. Resolves once ready, or once it has given up for now. */
  start(): Promise<void> {
    if (this.#state.kind === 'closed') return Promise.resolve()
    if (this.#state.kind === 'ready') return Promise.resolve()
    this.#running ??= this.#run(false).finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  /** Try now instead of at the end of the wait, or again after a failure. */
  retryNow(): void {
    if (this.#wake !== undefined) {
      this.#wake()
      return
    }
    if (this.#state.kind === 'failed' || this.#state.kind === 'idle') void this.start()
  }

  /**
   * A call failed. If the failure means the connection is gone (dsh no longer knows this sign-in, or nothing answers),
   * connect again.
   */
  report(error: unknown): void {
    if (isGatewayError(error, 'client/unauthorized') || isGatewayError(error, 'client/unreachable') || isGatewayError(error, 'client/disconnected')) {
      this.#lost(this.#live, error instanceof Error ? error.message : String(error))
    }
  }

  /** Close the connection and give the lease up. The agent keeps running. */
  async dispose(): Promise<void> {
    this.#abort.abort()
    this.#wake?.()
    const live = this.#live
    this.#live = undefined
    this.#set({ kind: 'closed' })
    if (live !== undefined) {
      live.events.close()
      live.client.close()
      await live.release().catch(() => undefined)
    }
  }

  async #run(again: boolean): Promise<void> {
    this.#set(again ? { kind: 'reconnecting', attempt: 0, message: 'Connecting to the agent again…', retryAt: Date.now() } : { kind: 'connecting' })
    const delays = this.#options.delays ?? DELAYS
    for (let attempt = 1; !this.#abort.signal.aborted; attempt += 1) {
      try {
        const opened = await this.#options.open(this.#abort.signal)
        let events: EventChannel
        try {
          events = await opened.client.openEvents(this.#options.events)
        } catch (error) {
          opened.client.close()
          await opened.release().catch(() => undefined)
          throw error
        }
        if (this.#abort.signal.aborted) {
          events.close()
          opened.client.close()
          await opened.release().catch(() => undefined)
          return
        }
        const previous = this.#live
        const live = { client: opened.client, events, status: opened.status, release: () => opened.release() }
        this.#live = live
        // The lease of the connection before is given up only now, so that the agent never sees none.
        if (previous !== undefined) await previous.release().catch(() => undefined)
        const restarted = this.#lastStatus !== undefined && (opened.status.dshPid !== this.#lastStatus.dshPid || opened.status.restarts > this.#lastStatus.restarts)
        this.#lastStatus = opened.status
        opened.client.onDisconnect((error) => this.#lost(live, error.message))
        void events.done.then((end) => {
          if (end.kind === 'error') this.#lost(live, end.error.message)
        })
        this.#options.log?.(`Connected to the agent (DeepSeek Harness ${opened.status.versions.dsh ?? 'of unknown version'})${again ? ', again' : ''}.`)
        this.#set({ kind: 'ready', dshVersion: opened.status.versions.dsh ?? undefined, restarted })
        this.#options.onReady?.(live, again)
        return
      } catch (error) {
        if (this.#abort.signal.aborted) return
        // What waits for the person: a failed check, or an agent stopped on purpose. Not tried again until asked.
        if (error instanceof AgentError && (error.code === 'failed' || error.code === 'stopped')) {
          this.#options.log?.(`The agent ${error.code === 'stopped' ? 'is stopped' : 'cannot start'}: ${error.message}`)
          this.#set({ kind: 'failed', message: error.message, findings: error.findings, code: error.code })
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        const delay = delays[Math.min(attempt - 1, delays.length - 1)] ?? 30_000
        this.#options.log?.(`Could not connect to the agent (${message}); trying again in ${Math.round(delay / 1000)} s.`)
        this.#set({ kind: 'reconnecting', attempt, message, retryAt: Date.now() + delay })
        await this.#sleep(delay)
      }
    }
  }

  #lost(live: LiveConnection | undefined, why: string): void {
    if (live === undefined || live !== this.#live || this.#abort.signal.aborted) return
    this.#options.log?.(`The connection to the agent was lost: ${why}`)
    live.events.close()
    live.client.close()
    this.#running ??= this.#run(true).finally(() => {
      this.#running = undefined
    })
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        if (this.#wake === finish) this.#wake = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      this.#wake = finish
    })
  }

  #set(state: ConnectionState): void {
    this.#state = state
    for (const listener of [...this.#listeners]) {
      try {
        listener(state)
      } catch {
        // A listener's failure is its own.
      }
    }
  }
}
