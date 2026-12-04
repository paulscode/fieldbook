// Finding the server (PLAN §3.6 step 3, §10 Q9): the name the person gives (nothing scans the network), confirmed as
// Outcrop by its /health, reached over HTTPS when this computer already trusts the server's certificate, and over HTTP
// otherwise, with a note on what that means.
//
// "Trusts" means what dsh will trust: Node's own certificates and the system's (dsh runs with --use-system-ca), which
// is what this process trusts too (index.ts). A later change, recommended but not decided (PLAN §10 Q9 (d)), would give
// dsh the server's own authority instead; ServerTrust is where that input would go.
import { getHealth, normalizeServer, OutcropError } from '@fieldbook/shared'
import type { OutcropHealth } from '@fieldbook/shared'

/** How the server's HTTPS address is checked: today, against the certificates this computer already trusts. */
export type ServerTrust = { readonly kind: 'system' }

/** `auto`: HTTPS where it works, HTTP otherwise. `https` and `http`: as asked (--https, --http). */
export type SchemeChoice = 'auto' | 'https' | 'http'

/** Outcrop's own HTTPS port beside its HTTP API on 8080, on a server it set up itself (StartOS assigns its own). */
const OUTCROP_HTTPS_PORT = 8443

export interface ServerFound {
  /** The address to use, in config.json's form. */
  readonly url: string
  readonly health: OutcropHealth
  /** Why HTTP is used, when it is, in one line; nothing for HTTPS. */
  readonly httpNote: string | undefined
}

/** The server could not be used: not found, not Outcrop, or not over HTTPS when that was asked. `fix`: what to do. */
export class ServerProblem extends Error {
  override name = 'ServerProblem'
  readonly fix: readonly string[]

  constructor(message: string, fix: readonly string[] = []) {
    super(message)
    this.fix = fix
  }
}

/** What to do when HTTPS does not work: most often, this computer does not trust the server's certificate yet. */
export const HTTPS_FIX = "If this computer does not trust the server's certificate yet, trust it (the Outcrop console's Connect page shows how), then run setup again; or use plain HTTP: --http."


export interface FindServerOptions {
  /** The certificates an HTTPS address is checked against: the system's, today. */
  readonly trust?: ServerTrust
  /** The HTTPS address to try for an HTTP one: httpsTwin, when left out. */
  readonly twin?: (httpUrl: string) => string | undefined
}

/**
 * Find the server from what the person gave.
 * @param given - a name or address in any form normalizeServer accepts.
 * @throws ServerAddressError for an address that cannot be one; ServerProblem when it does not answer as Outcrop, or
 * HTTPS was asked for and does not work.
 */
export async function findServer(given: string, scheme: SchemeChoice, options: FindServerOptions = {}): Promise<ServerFound> {
  const url = normalizeServer(given)
  const host = new URL(url).host
  if (url.startsWith('https://')) {
    if (scheme === 'http') throw new ServerProblem(`--http asks for plain HTTP, but ${url} is an HTTPS address. Give the server's name alone, or its http:// address.`)
    const health = await outcropHealth(url, true)
    return { url, health, httpNote: undefined }
  }
  const health = await outcropHealth(url, false)
  if (scheme === 'http') return { url, health, httpNote: 'Using plain HTTP, as asked (--http): the token and your prompts cross the network unencrypted.' }
  const candidate = (options.twin ?? httpsTwin)(url)
  if (candidate === undefined) {
    if (scheme === 'https') throw new ServerProblem(`Fieldbook does not know an HTTPS address of ${host}.`, ["Give it: fieldbook setup --server https://NAME:PORT (the port the console's Connect page shows); or use plain HTTP: --http."])
    return { url, health, httpNote: `Using plain HTTP: Fieldbook knows no HTTPS address of ${host}. The token and your prompts cross your network unencrypted; to use HTTPS, give its HTTPS address with --server https://NAME:PORT.` }
  }
  try {
    return { url: candidate, health: await outcropHealth(candidate, true), httpNote: undefined }
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    if (scheme === 'https') throw new ServerProblem(`${candidate} does not work over HTTPS from this computer: ${why}`, [HTTPS_FIX])
    return {
      url,
      health,
      httpNote: `Using plain HTTP: ${candidate} did not work over HTTPS (${why}). The token and your prompts cross your network unencrypted; to use HTTPS, trust the server's certificate on this computer (its console shows how), then run fieldbook setup again.`,
    }
  }
}

/** The HTTPS address of an HTTP one, where Outcrop's own pairing of ports says what it is: 8080 and 8443. */
export function httpsTwin(httpUrl: string): string | undefined {
  const url = new URL(httpUrl)
  if (url.protocol !== 'http:' || url.port !== '8080') return undefined
  return `https://${url.hostname}:${OUTCROP_HTTPS_PORT}`
}

/**
 * /health, which must say it is Outcrop: `service: "strata"` and a gateway version.
 * @throws ServerProblem when nothing answers or what answers is not Outcrop.
 */
export async function outcropHealth(url: string, https: boolean): Promise<OutcropHealth> {
  let health: OutcropHealth
  try {
    health = await getHealth(url, { timeoutMs: 10_000 })
  } catch (error) {
    const host = new URL(url).host
    if (error instanceof OutcropError && (error.code === 'unreachable' || error.code === 'timeout' || error.code === 'certificate')) {
      throw new ServerProblem(
        https ? error.message : `${error.message} Is the server on, and is this computer on the same network? Check the name: it is the one in your Outcrop console's address.`,
        https ? [HTTPS_FIX] : [],
      )
    }
    if (error instanceof OutcropError) throw new ServerProblem(`${host} answers, but not as an Outcrop server: ${error.message}`)
    throw error
  }
  if (health.service !== 'strata' || health.gateway === null) {
    throw new ServerProblem(`${new URL(url).host} answers, but it is not an Outcrop server: its /health does not say service "strata" and a gateway version.`)
  }
  return health
}

/** One line on what was found: "an Outcrop server (gateway 0.1.0, model qwen3.8-flash-next, ...)". */
export function describeFound(health: OutcropHealth): string {
  const facts = [
    health.gateway === null ? null : `gateway ${health.gateway}`,
    health.model === null ? null : `model ${health.model}`,
    health.maxContext === null ? null : `${health.maxContext.toLocaleString('en-US')} tokens of context`,
  ].filter((fact) => fact !== null)
  const state =
    health.status === 'ok' && health.loaded !== false ? '' : health.status === 'loading' ? '; it is loading its model' : health.status === 'switching' ? '; it is switching presets' : `; it says "${health.status ?? 'nothing'}"`
  return `an Outcrop server (${facts.join(', ')})${state}`
}
