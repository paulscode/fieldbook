// fieldbook status: the server's health, its status when it offers one, and the agent's state, in plain words.
//
// For a server reached over HTTPS, the command's own requests trust the certificates dsh does: dsh is started with
// Node's --use-system-ca, so it trusts Node's own list and the system's store. The command then says what dsh would
// find.
import tls from 'node:tls'
import { agentStatus, getHealth, getStatus, loadConfig, OutcropError, readToken, serverTrustOf } from '@fieldbook/shared'
import type { OutcropHealth, OutcropStatus, ServerTrust } from '@fieldbook/shared'
import { parseArgs } from '../args.ts'
import { EXIT, pathsOf } from '../context.ts'
import type { Io } from '../context.ts'
import { describeAgent } from './agent.ts'

export interface StatusOptions {
  /** The certificates of the system's store: `tls.getCACertificates('system')`. A test gives its own. */
  readonly systemCertificates?: () => readonly string[]
}

export async function statusCommand(argv: readonly string[], io: Io, options: StatusOptions = {}): Promise<number> {
  const args = parseArgs(argv, ['json'])
  const paths = pathsOf(io)
  const config = await loadConfig(paths.configJson)
  if (config === undefined) {
    io.err('Fieldbook is not set up on this computer yet: run fieldbook setup.\n')
    return EXIT.notSetUp
  }
  const server = config.server.url
  if (new URL(server).protocol === 'https:') trustSystemCertificates(options.systemCertificates)
  let health: OutcropHealth | undefined
  let healthError: string | undefined
  let trust: ServerTrust | undefined
  try {
    // The server's own certificate authority, for its origin alone, where config.json names one.
    trust = await serverTrustOf(paths.serverCa, config)
    health = await getHealth(server, { timeoutMs: 5000, trust })
  } catch (error) {
    healthError = error instanceof OutcropError ? error.message : String(error)
  }
  let status: OutcropStatus | null | undefined
  let statusError: string | undefined
  if (health !== undefined) {
    try {
      const token = await readToken(paths.credentialsFile)
      if (token === undefined) statusError = "This computer has no token for the server: run fieldbook setup."
      else status = await getStatus(server, token, { health, timeoutMs: 5000, trust })
    } catch (error) {
      statusError = error instanceof Error ? error.message : String(error)
    }
  }
  const agent = await agentStatus(paths)

  if (args.flags.has('json')) {
    io.out(`${JSON.stringify({ server: { url: server, health: health ?? null, error: healthError ?? null }, status: status ?? null, statusError: statusError ?? null, agent: agent ?? { state: 'stopped' } }, null, 2)}\n`)
  } else {
    io.out(`${describeServer(server, health, healthError)}\n`)
    if (health !== undefined) io.out(`${describeStatus(status, statusError)}\n`)
    io.out(`${describeAgent(agent)}\n`)
  }
  return health === undefined || statusError !== undefined || agent?.state === 'failed' ? EXIT.failed : EXIT.ok
}

export function describeServer(server: string, health: OutcropHealth | undefined, error: string | undefined): string {
  if (health === undefined) return `Server: ${server} is not answering. ${error ?? ''} Is it on, and is this computer on the same network?`.replace(/\s+/g, ' ').trim()
  const parts = [health.gateway === null ? null : `Outcrop gateway ${health.gateway}`, health.model === null ? null : `model ${health.model}`].filter((part) => part !== null)
  const state =
    health.status === 'ok' && health.loaded !== false
      ? 'answering'
      : health.status === 'loading'
        ? 'on, and loading its model'
        : health.status === 'switching'
          ? 'on, and switching presets; requests wait until it is done'
          : `on, but not ready (${health.status ?? 'no status'})`
  return `Server: ${server} is ${state}${parts.length === 0 ? '' : ` (${parts.join(', ')})`}.`
}

export function describeStatus(status: OutcropStatus | null | undefined, error: string | undefined): string {
  if (error !== undefined) return `  Its status for this computer: ${error}`
  if (status === null || status === undefined) return '  Its status for this computer: not offered (this server is older than that).'
  const facts = [
    status.engine.preset === null ? null : `preset ${status.engine.preset}`,
    status.conversations.atOnce === null ? null : `answers ${status.conversations.atOnce === 1 ? 'one conversation' : `${status.conversations.atOnce} conversations`} at a time`,
    status.conversations.keptReady === null ? null : `keeps ${status.conversations.keptReady} ready`,
    status.queue.running === null ? null : `${status.queue.running} running, ${status.queue.waiting ?? 0} waiting`,
  ].filter((fact) => fact !== null)
  return `  Its status: ${facts.length === 0 ? 'nothing it could tell' : facts.join('; ')}.`
}

/**
 * Make every TLS connection this process makes from now on (fetch's among them) trust what Node trusts with
 * --use-system-ca, as dsh does: Node's own certificates and those of the system's store. Node cannot turn that flag on
 * once it runs, so the same list is made the default (tls.setDefaultCACertificates). What NODE_EXTRA_CA_CERTS would
 * add is left out, as it is for dsh, which is started without that variable. A store that cannot be read adds nothing;
 * a list Node refuses leaves its defaults as they were.
 * @param system - the system store's certificates; `tls.getCACertificates('system')` when left out.
 */
export function trustSystemCertificates(system: () => readonly string[] = () => tls.getCACertificates('system')): void {
  let certificates: readonly string[]
  try {
    certificates = system()
  } catch {
    certificates = []
  }
  try {
    tls.setDefaultCACertificates([...tls.getCACertificates('bundled'), ...certificates])
  } catch {
    // Node keeps the list it had.
  }
}
