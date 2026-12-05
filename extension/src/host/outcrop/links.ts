// Where the server's Outcrop console is, and on StartOS where the box's dashboard is: as the server's `/health` says
// (`console`, `startos`), for "Fieldbook: Open Outcrop Console" and the "Open StartOS" button. /health travels over
// plain HTTP, where anything on the network could change it: an address is opened only when it is http: or https:, on
// the configured server's own host, with no user or password in it; any other is ignored (and said once in the log).
// What was last seen is kept for each server (VS Code's global storage), with the server it came from: when Outcrop
// isn't answering, /health may not answer either, and the kept address is used. Each is checked again before use.
// Opening is the host's (VS Code's openExternal, which asks before a site the person has not trusted): never the page's.
import type { OutcropHealth } from '@fieldbook/shared'
import { showControls } from '../../shared/text.ts'

/** Where the addresses are kept, in VS Code's global storage. */
export const LINKS_KEY = 'fieldbook.serverLinks'

/** The most servers kept: one is in use at a time; a few more cover moving back and forth. */
const MAX_SERVERS = 8

/** The longest address taken. */
const MAX_LENGTH = 2048

export interface ServerLinks {
  /** The Outcrop console's address, as the server said it. */
  readonly console: string | undefined
  /** On StartOS: the box's dashboard. */
  readonly startos: string | undefined
}

/** What became of an address /health gave. */
export type LinkVerdict = { readonly url: string } | { readonly refused: string }

/**
 * Whether an address the server gave may be opened for this server: an absolute http: or https: address, on the
 * server's own host (any port), with no user or password.
 * @param server - the configured server's address (config.json's `server.url`).
 */
export function checkLink(value: string, server: string): LinkVerdict {
  if (value.length > MAX_LENGTH) return { refused: 'it is too long' }
  let url: URL
  let own: URL
  try {
    url = new URL(value)
    own = new URL(server)
  } catch {
    return { refused: 'it is not an absolute address' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { refused: `it is not a web address (${url.protocol})` }
  if (url.username !== '' || url.password !== '') return { refused: 'it carries a user or a password' }
  if (url.hostname === '' || url.hostname !== own.hostname) return { refused: `it is on another host than the server (${url.hostname})` }
  return { url: url.href }
}

/** The server a kept address belongs to: its origin (scheme, name and port), as config.json names it. */
function serverKey(server: string): string | undefined {
  try {
    return new URL(server).origin
  } catch {
    return undefined
  }
}

interface Kept {
  readonly console?: string
  readonly startos?: string
}

/** The addresses /health gave, per server, and what is kept of them. */
export class ServerLinkStore {
  readonly #store: { recall(key: string): string | undefined; remember(key: string, value: string | undefined): Promise<void> }
  readonly #log: (line: string) => void
  /** The refusals said already: each once. */
  readonly #said = new Set<string>()

  constructor(store: { recall(key: string): string | undefined; remember(key: string, value: string | undefined): Promise<void> }, log: (line: string) => void) {
    this.#store = store
    this.#log = log
  }

  /**
   * /health answered for this server: what it says now replaces what was kept for it. A field it no longer sends, or
   * one refused, is no longer kept.
   */
  async seen(server: string, health: Pick<OutcropHealth, 'console' | 'startos'>): Promise<void> {
    const key = serverKey(server)
    if (key === undefined) return
    const consoleUrl = this.#take('console', health.console, server)
    const startos = this.#take('startos', health.startos, server)
    const next: Kept = { ...(consoleUrl === undefined ? {} : { console: consoleUrl }), ...(startos === undefined ? {} : { startos }) }
    const all = this.#all()
    const before = all[key]
    if (before?.console === next.console && before?.startos === next.startos) return
    delete all[key]
    if (next.console !== undefined || next.startos !== undefined) all[key] = next
    // The newest last; the oldest go past the cap.
    const entries = Object.entries(all).slice(-MAX_SERVERS)
    await this.#store.remember(LINKS_KEY, entries.length === 0 ? undefined : JSON.stringify(Object.fromEntries(entries)))
  }

  /** What is kept for this server, each address checked again against it. */
  known(server: string): ServerLinks {
    const key = serverKey(server)
    const kept = key === undefined ? undefined : this.#all()[key]
    const again = (value: string | undefined): string | undefined => {
      if (value === undefined) return undefined
      const verdict = checkLink(value, server)
      return 'url' in verdict ? verdict.url : undefined
    }
    return { console: again(kept?.console), startos: again(kept?.startos) }
  }

  #take(field: 'console' | 'startos', value: string | null, server: string): string | undefined {
    if (value === null || value === '') return undefined
    const verdict = checkLink(value, server)
    if ('url' in verdict) return verdict.url
    const said = `${field}\u0000${server}\u0000${value}`
    if (!this.#said.has(said)) {
      this.#said.add(said)
      const what = field === 'console' ? "the console's address" : "StartOS's address"
      this.#log(`The server's /health gives ${what} as ${showControls(value.slice(0, 200))}, which Fieldbook does not open: ${verdict.refused}.`)
    }
    return undefined
  }

  /** Everything kept, as stored; anything unreadable counts as nothing. */
  #all(): Record<string, Kept> {
    const raw = this.#store.recall(LINKS_KEY)
    if (raw === undefined) return {}
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
      const all: Record<string, Kept> = {}
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (typeof entry !== 'object' || entry === null) continue
        const { console: consoleUrl, startos } = entry as Record<string, unknown>
        all[key] = { ...(typeof consoleUrl === 'string' ? { console: consoleUrl } : {}), ...(typeof startos === 'string' ? { startos } : {}) }
      }
      return all
    } catch {
      return {}
    }
  }
}

/**
 * The server's own page, a guess at where its console is when the server does not say: the server's name on its
 * usual port, in the scheme it was named or saved with. The first run's "Open the server's page" too.
 */
export function serverPageGuess(server: string): string | undefined {
  try {
    const url = new URL(server)
    return `${url.protocol}//${url.hostname}/`
  } catch {
    return undefined
  }
}
