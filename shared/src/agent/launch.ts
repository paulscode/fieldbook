// How dsh is started: its environment, its command line, and the line it prints when it is ready. All pure.
import { createHash } from 'node:crypto'
import { configHash } from '../config.ts'
import type { FieldbookConfig } from '../config.ts'
import { TOKEN_REF } from '../credentials.ts'

/**
 * Variables that could reconfigure dsh, by the start of their name, in any letter case.
 * - `DSH_` is dsh's own (`DSH_PERMISSION_MODE` set to `danger-full-access` removes the sandbox from new sessions as
 *   dsh ships).
 * - `DEEPSEEK_` is every DeepSeek variable dsh reads at the pin: `DEEPSEEK_API_KEY` (dsh-llm-deepseek-api-key,
 *   dsh-web-deepseek-api, dsh-web-search-deepseek), `DEEPSEEK_BASE_URL` (dsh-llm-deepseek),
 *   `DEEPSEEK_SEARCH_BASE_URL` (dsh-web-search-deepseek) and `DEEPSEEK_FILES_API_TIMEOUT` (dsh-llm-deepseek). The
 *   DeepSeek account provider reads none of its own.
 * - `NODE_` is Node's own: `NODE_OPTIONS` can load any code into dsh, and `NODE_TLS_REJECT_UNAUTHORIZED`,
 *   `NODE_EXTRA_CA_CERTS` and `NODE_PATH` change what it trusts and loads. What Fieldbook decides for Node goes on
 *   the command line instead (`--use-system-ca`). The agent's commands lose them too, `NODE_ENV` among them.
 */
export const REMOVED_PREFIXES: readonly string[] = ['DSH_', 'DEEPSEEK_', 'NODE_']

/** Proxy variables, passed on for the agent's commands; the server itself is never reached through them. */
const PROXY_NAMES: readonly string[] = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']

/**
 * Tells a supervisor which kind of client started it (`cli`, `vscode`, `web`). Set by findOrStartAgent; read by
 * `fieldbook agent serve`.
 */
export const STARTED_BY_VARIABLE = 'FIELDBOOK_AGENT_STARTED_BY'

/**
 * Variables removed by name. The Outcrop token's name is one: dsh looks a credential up in its credentials file
 * first and in the environment after, so a stray variable of that name would become the token whenever the file
 * has none, and the commands the agent runs would see it. The supervisor's own note of who started it is the other.
 */
export const REMOVED_NAMES: readonly string[] = [TOKEN_REF, STARTED_BY_VARIABLE]

export interface DshEnvironmentOptions {
  readonly dshHome: string
  readonly agentsHome: string
  /** The server's address; its host name is added to `no_proxy` and `NO_PROXY`. */
  readonly serverUrl: string
}

/** dsh's environment, and what was done to the person's to make it. */
export interface DshEnvironment {
  readonly env: Record<string, string>
  /** The names of the person's variables left out, in their order (never their values). */
  readonly removed: readonly string[]
  /** The names of the proxy variables passed on, for the agent's commands. */
  readonly proxies: readonly string[]
}

/**
 * dsh's environment: the person's own, because the agent's commands need it (PATH, language, their tools), minus
 * anything that could reconfigure dsh; then Fieldbook's own settings. Proxy variables are kept, for the agent's
 * commands; the server's host is added to `no_proxy` and `NO_PROXY` last, so that nothing inherited can take it out
 * and the server is never reached through a proxy.
 */
export function dshEnvironment(base: Readonly<Record<string, string | undefined>>, options: DshEnvironmentOptions): DshEnvironment {
  const env: Record<string, string> = {}
  const removed: string[] = []
  const proxies: string[] = []
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue
    const upper = name.toUpperCase()
    if (REMOVED_PREFIXES.some((prefix) => upper.startsWith(prefix)) || REMOVED_NAMES.includes(upper)) {
      // The supervisor's own note is not the person's to be told about.
      if (upper !== STARTED_BY_VARIABLE) removed.push(name)
      continue
    }
    if (PROXY_NAMES.includes(upper) && value !== '') proxies.push(name)
    env[name] = value
  }
  env['DSH_HOME'] = options.dshHome
  env['DSH_AGENTS_HOME'] = options.agentsHome
  env['DSH_TELEMETRY_MODE'] = 'DISABLED'
  env['DSH_TELEMETRY_DISABLED'] = '1'
  // dsh reads the lower-case one first; each keeps what it had, starting from the other when it had nothing.
  const host = serverHostName(options.serverUrl)
  const lower = base['no_proxy']
  const upper = base['NO_PROXY']
  env['no_proxy'] = withHost(lower ?? upper ?? '', host)
  env['NO_PROXY'] = withHost(upper ?? lower ?? '', host)
  return { env, removed, proxies }
}

/**
 * The host name of a server address, as no_proxy lists it: in lower case, as URL parsing gives it (host names are
 * the same in any case), and an IPv6 address without its brackets.
 */
export function serverHostName(serverUrl: string): string {
  const host = new URL(serverUrl).hostname
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function withHost(list: string, host: string): string {
  const entries = list
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.some((entry) => entry.toLowerCase() === host.toLowerCase())) return entries.join(',')
  return [...entries, host].join(',')
}

export interface DshCommandOptions {
  readonly nodePath: string
  readonly launcher: string
  /** The generated patch, as an absolute path: dsh resolves a relative one from its own working directory. */
  readonly patchFile: string
  readonly serverUrl: string
}

/** The program and arguments that start `dsh web`. The launcher's flags (`--patch`) come before the app's. */
export function dshWebCommand(options: DshCommandOptions): { command: string; args: string[] } {
  return { command: options.nodePath, args: [...nodeFlags(options.serverUrl), options.launcher, 'web', '--patch', options.patchFile, '--no-open', '--port', '0'] }
}

/** The same start, asked only to print the configuration it would run with. Nothing is started; no app flags. */
export function dshDumpCommand(options: DshCommandOptions): { command: string; args: string[] } {
  return { command: options.nodePath, args: [...nodeFlags(options.serverUrl), options.launcher, 'web', '--patch', options.patchFile, '--dump-config'] }
}

/** Node trusts the system's certificates when the server is reached over HTTPS, as a browser would. */
function nodeFlags(serverUrl: string): string[] {
  return new URL(serverUrl).protocol === 'https:' ? ['--use-system-ca'] : []
}

/**
 * The sign-in URL in dsh's ready line, `dsh web: http://127.0.0.1:<port>/?token=<token>`. Only an address on this
 * computer is accepted.
 * @returns the URL, or `undefined` when the text holds no such line.
 */
export function readyUrlIn(output: string): string | undefined {
  const match = /^dsh web: (http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/\?token=[A-Za-z0-9_-]+)\s*$/m.exec(output)
  return match?.[1]
}

/** What decides how the agent runs, beyond config.json. */
export interface AgentConfigFacts {
  readonly config: FieldbookConfig
  readonly dshVersion: string
  readonly nodeVersion: string
  /** The patch file's text, exactly as dsh reads it. */
  readonly patch: string
}

/**
 * A fingerprint of everything the agent was started with. A client that computes a different one from what is on
 * disk now knows the agent has to be restarted to match.
 */
export function agentConfigHash(facts: AgentConfigFacts): string {
  const patchSha256 = createHash('sha256').update(facts.patch).digest('hex')
  return configHash(facts.config, { dshVersion: facts.dshVersion, nodeVersion: facts.nodeVersion, patchSha256 })
}
