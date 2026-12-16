// config.json: the one thing a person (or setup, or the panel) decides. dsh's configuration is generated from it.
// It holds no secrets: the token lives in dsh's credentials file.
import { createHash } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { writeFileAtomic } from './atomic.ts'
import { NotPlainFileError, readPlainFile } from './plain-file.ts'

/** The layout of `config.json` this code reads and writes. */
export const CONFIG_VERSION = 1

/**
 * "Commands and the network": how a command the agent runs reaches the network (PLAN §4.5).
 * - `per-site` ("Ask per site", the default where the sandbox works): commands have no network of their own; the
 *   supervisor offers them an HTTP(S) proxy that asks the person the first time a session reaches each site.
 * - `every-site` ("Every site"): the same proxy, which lets every site on the internet through without asking; a
 *   host on the local network is still asked about by name, and this computer and the cloud's metadata addresses
 *   are never reached.
 * - `ask` ("Off"): commands have no network at all; one that needs it asks to run outside the sandbox.
 * - `allow` ("Allowed"): commands keep the network as dsh ships it, and with it the desktop's abstract sockets. What
 *   is left where the sandbox cannot take the network away; setup replaces it with `every-site` where it can.
 */
export type CommandsNetwork = 'per-site' | 'every-site' | 'ask' | 'allow'

/** A setting of "Commands and the network" a person can choose: "Allowed" is only what is left without a sandbox. */
export type ChosenNetwork = 'per-site' | 'every-site' | 'ask'

/** Every setting of "Commands and the network", in the order they are offered. */
export const COMMANDS_NETWORK_SETTINGS: readonly CommandsNetwork[] = ['per-site', 'every-site', 'ask', 'allow']

/** Whether a setting gives commands the network through Fieldbook's proxy. */
export function throughProxy(network: CommandsNetwork): network is 'per-site' | 'every-site' {
  return network === 'per-site' || network === 'every-site'
}

export interface FieldbookConfig {
  readonly version: 1
  readonly server: {
    /** `http://name:port` or `https://name[:port]`: no trailing slash, no path. */
    readonly url: string
    /**
     * The SHA-256 fingerprint of the server's own certificate authority, kept in `server-ca.pem` beside config.json
     * (server-ca.ts), which Fieldbook and dsh trust for this server alone: upper-case hex pairs separated by colons.
     * Only with an `https:` url; left out where the computer's own trust is enough, or over plain HTTP.
     */
    readonly caSha256?: string
    /**
     * The server's plain HTTP address (`http://name:port`), where an `https:` url was moved to from it: setup fetches
     * the certificate authority there again, to compare with caSha256, when the kept one no longer works.
     */
    readonly httpUrl?: string
  }
  readonly model: {
    /** The model's plain ID on the server, never a preset's. */
    readonly id: string
    /** Its context window in tokens, as the server reports it. */
    readonly contextWindow: number
    /** Whether the model reads images. */
    readonly images: boolean
  }
  readonly options: {
    readonly commandsNetwork: CommandsNetwork
    /**
     * The setting the person chose (fieldbook setup --network, or by hand), kept apart from `commandsNetwork`, which is
     * what this computer's sandbox gives now: setup works the second out from the first at every run, so that a
     * choice is never replaced by what was used meanwhile. `ask` is "Off". Without it, setup's own default.
     */
    readonly commandsNetworkChosen?: ChosenNetwork
    /** Let dsh read skills and instructions from `~/.agents`. */
    readonly useAgentsHome: boolean
    /**
     * Give the agent presets with web search (the `x` ones) Outcrop's web tools, from the server's MCP endpoint. Off,
     * those presets are the same as the ones without, and dsh never connects to that endpoint: it connects once for
     * each such preset when it starts, whether or not a session uses one. The panel turns it on when the person turns
     * web search on for a folder, and off when no folder has it on. Which folders have it is the panel's to say. Left
     * out, it is off: a file without it reads (and hashes) as it did before the option existed.
     */
    readonly webSearch?: boolean
    /**
     * Pairing asks that this computer may switch the server's model too (setup's --allow-switch, the first run's box),
     * kept so that a later pairing asks again. It changes nothing of dsh's (configHash leaves it out). Left out, it is
     * off: a file without it reads as it did before the option existed.
     */
    readonly allowSwitch?: boolean
  }
  /**
   * Undo's snapshots (PLAN §4.6), when the file says anything of them; their defaults otherwise. The supervisor reads
   * them when it takes a snapshot, so they are not part of what dsh is started with (configHash leaves them out).
   */
  readonly checkpoints?: CheckpointOptions
  /**
   * Windows' sandbox (project-access.ts), when the file says anything of it: read by the supervisor when a session
   * starts, so it is not part of what dsh is started with (configHash leaves it out). No effect on Linux or macOS.
   */
  readonly windows?: WindowsOptions
}

/** config.json's `windows`: each key optional. */
export interface WindowsOptions {
  /**
   * A session new to a folder stops the folder's commands that started before its permissions were last renewed (and
   * renews them first where needed), but those of a session in a running turn: such a command could still write what
   * the person moved out of the folder. Off by default. The VS Code setting
   * fieldbook.windows.stopOlderCommandsOnNewSession writes it.
   */
  readonly stopOlderCommandsOnNewSession?: boolean
}

/** config.json's `checkpoints`: each key optional. */
export interface CheckpointOptions {
  /** Take snapshots at all. On by default. */
  readonly enabled?: boolean
  /** Files larger than this many megabytes (MiB) are left out of snapshots. 5 by default. */
  readonly maxFileMB?: number
  /** Checkpoints older than this many days are pruned. 30 by default. */
  readonly keepDays?: number
}

export const DEFAULT_MODEL: FieldbookConfig['model'] = { id: 'qwen3.8-flash-next', contextWindow: 262144, images: true }

export const DEFAULT_OPTIONS: FieldbookConfig['options'] = { commandsNetwork: 'per-site', useAgentsHome: false }

/** The port Outcrop listens on when an address given without `https://` names none. */
export const DEFAULT_SERVER_PORT = 8080

/**
 * A new configuration for one server, with every default.
 * @param server - the server's address in any form {@link normalizeServer} accepts.
 */
export function defaultConfig(server: string): FieldbookConfig {
  return {
    version: CONFIG_VERSION,
    server: { url: normalizeServer(server) },
    model: { ...DEFAULT_MODEL },
    options: { ...DEFAULT_OPTIONS },
  }
}

// --- The server's address ---

/** An address that {@link normalizeServer} does not accept. Its message never repeats what was typed. */
export class ServerAddressError extends Error {
  override name = 'ServerAddressError'
}

/**
 * Turn what a person types for the server into the one form the configuration stores.
 *
 * Accepted: `name`, `name:port`, `http://name[:port]`, `https://name[:port]`, each with or without a trailing `/`
 * or `/v1`. Without a scheme the address is `http`. An `http` address without a port gets 8080; an `https` address
 * keeps its port, or has none. The name is kept as typed.
 *
 * Refused: any other scheme, a user name or password, a query, a fragment, any other path.
 *
 * The messages describe the problem without quoting the input, because the wrong thing pasted into an address
 * field is sometimes a token.
 * @returns `http://name:port`, `https://name` or `https://name:port`.
 * @throws ServerAddressError
 */
export function normalizeServer(input: string): string {
  const typed = input.trim()
  if (typed === '') throw new ServerAddressError("Give the server's name or address, for example YOUR-SERVER.local.")
  if (/[\s\p{Cc}]/u.test(typed)) throw new ServerAddressError('A server address has no spaces in it.')

  let scheme = 'http'
  let rest = typed
  const withScheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(typed)
  if (withScheme !== null) {
    scheme = (withScheme[1] ?? '').toLowerCase()
    rest = withScheme[2] ?? ''
    if (scheme !== 'http' && scheme !== 'https') {
      throw new ServerAddressError('A server address starts with http:// or https://, or with the name itself.')
    }
  }
  if (rest.includes('?')) throw new ServerAddressError('A server address must not contain "?" or what follows it.')
  if (rest.includes('#')) throw new ServerAddressError('A server address must not contain "#" or what follows it.')

  const slash = rest.indexOf('/')
  const authority = slash === -1 ? rest : rest.slice(0, slash)
  const path = slash === -1 ? '' : rest.slice(slash)
  if (authority.includes('@')) {
    throw new ServerAddressError('A server address must not contain a user name or a password (nothing before an "@").')
  }
  if (path !== '' && path !== '/' && path !== '/v1' && path !== '/v1/') {
    throw new ServerAddressError(
      'A server address must not contain a path: give only the name and the port, for example http://YOUR-SERVER.local:8080.',
    )
  }

  const { host, port } = splitAuthority(authority)
  if (looksLikeToken(host)) {
    throw new ServerAddressError(
      'That looks like a token, not a server: give the name or address of the server, for example YOUR-SERVER.local. The token is asked for on its own.',
    )
  }
  if (!isHostName(host)) {
    throw new ServerAddressError('That is not a server name or address. Use a name such as YOUR-SERVER.local, or an IP address.')
  }
  if (port !== undefined && !isPort(port)) throw new ServerAddressError('The port must be a number from 1 to 65535.')

  if (scheme === 'https') return port === undefined ? `https://${host}` : `https://${host}:${Number(port)}`
  return `http://${host}:${port === undefined ? DEFAULT_SERVER_PORT : Number(port)}`
}

/** Split `name`, `name:port`, `[v6]` or `[v6]:port`. A port that is present but empty comes back as `''`. */
function splitAuthority(authority: string): { host: string; port: string | undefined } {
  if (authority.startsWith('[')) {
    const bracketed = /^(\[[^\]]*\])(?::(.*))?$/.exec(authority)
    if (bracketed === null) return { host: authority, port: undefined }
    return { host: bracketed[1] ?? '', port: bracketed[2] }
  }
  const colon = authority.indexOf(':')
  if (colon === -1) return { host: authority, port: undefined }
  if (authority.indexOf(':', colon + 1) !== -1) {
    throw new ServerAddressError('Write an IPv6 address in square brackets, for example http://[fd00::1]:8080.')
  }
  return { host: authority.slice(0, colon), port: authority.slice(colon + 1) }
}

/**
 * A name that is more likely a token pasted into the address field: Outcrop's tokens start with "lls_", and a name of
 * one word with "_" in it is not one a computer on a network goes by (names with a dot may have one: my_server.lan).
 */
function looksLikeToken(host: string): boolean {
  return /^lls_/i.test(host) || (!host.includes('.') && !host.startsWith('[') && host.includes('_'))
}

/** A DNS name in ASCII, an IPv4 address, or an IPv6 address in brackets. */
function isHostName(host: string): boolean {
  if (host.startsWith('[')) return host.endsWith(']') && !host.includes('%') && isIPv6(host.slice(1, -1))
  // Only digits and dots is an IPv4 address or nothing: "300.1.1.1" is not a name.
  if (/^[0-9.]+$/.test(host)) return isIPv4(host)
  if (host.length > 253) return false
  if (!host.split('.').every((label) => /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/.test(label))) return false
  // Node must read the name as this name. It reads "0x7f.1" as the address 127.0.0.1 and refuses "server.5",
  // so neither is a name a request could be sent to as written.
  try {
    return new URL(`http://${host}/`).hostname.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

function isPort(port: string): boolean {
  return /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535
}

// --- Validation ---

/** One thing wrong with a configuration. */
export interface ConfigProblem {
  /** The field, as a path such as `options.commandsNetwork`; empty for the file as a whole. */
  readonly field: string
  /** What is wrong, in a sentence that names the field. */
  readonly message: string
}

export type ConfigValidation =
  | { readonly ok: true; readonly config: FieldbookConfig }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] }

/** A configuration that is not valid, with every problem found. */
export class ConfigError extends Error {
  override name = 'ConfigError'
  readonly problems: readonly ConfigProblem[]

  /**
   * @param problems - what is wrong; at least one.
   * @param file - the file the configuration came from, to name it in the message.
   */
  constructor(problems: readonly ConfigProblem[], file?: string) {
    const subject = file === undefined ? 'The configuration' : file
    super(`${subject} is not valid:\n${problems.map((problem) => `- ${problem.message}`).join('\n')}`)
    this.problems = problems
  }
}

/**
 * Check a parsed `config.json` and fill in what it leaves out.
 *
 * `version` and `server.url` are required. `model` and `options` and each key in them are optional and get their
 * defaults, so a file written before an option existed stays valid. Anything Fieldbook does not know is a problem,
 * not something to ignore: a misspelt option would otherwise silently do nothing.
 * @returns the complete configuration, or every problem found.
 */
export function validateConfig(value: unknown): ConfigValidation {
  const problems: ConfigProblem[] = []
  const report = (field: string, message: string): void => {
    problems.push({ field, message })
  }

  if (!isRecord(value)) {
    return { ok: false, problems: [{ field: '', message: 'The configuration must be a JSON object.' }] }
  }
  reportUnknownKeys(value, ['version', 'server', 'model', 'options', 'checkpoints', 'windows'], '', report)

  if (value['version'] === undefined) {
    report('version', `version is missing. This Fieldbook reads version ${CONFIG_VERSION}.`)
  } else if (value['version'] !== CONFIG_VERSION) {
    report('version', `version is ${shown(value['version'])}, and this Fieldbook reads version ${CONFIG_VERSION}.`)
  }

  let url = ''
  let caSha256: string | undefined
  let httpUrl: string | undefined
  const server = value['server']
  if (!isRecord(server)) {
    report('server', 'server must be an object with the server\'s address in "url".')
  } else {
    reportUnknownKeys(server, ['url', 'caSha256', 'httpUrl'], 'server', report)
    const found = server['url']
    if (typeof found !== 'string') {
      report('server.url', 'server.url must be the server\'s address, for example "http://YOUR-SERVER.local:8080".')
    } else {
      try {
        url = normalizeServer(found)
        if (url !== found) report('server.url', `server.url must be written as "${url}": no trailing slash, no path, and for http the port.`)
      } catch (error) {
        report('server.url', `server.url is not a server address. ${(error as Error).message}`)
      }
    }
    const fingerprint = server['caSha256']
    if (fingerprint !== undefined) {
      if (typeof fingerprint !== 'string' || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) {
        report('server.caSha256', "server.caSha256 must be the SHA-256 fingerprint of the server's certificate authority: 32 upper-case hex pairs separated by colons.")
      } else if (url !== '' && !url.startsWith('https://')) {
        report('server.caSha256', 'server.caSha256 is for a server reached over HTTPS, and server.url is an http:// address.')
      } else {
        caSha256 = fingerprint
      }
    }
    const plain = server['httpUrl']
    if (plain !== undefined) {
      let normalized: string | undefined
      try {
        normalized = typeof plain === 'string' ? normalizeServer(plain) : undefined
      } catch {
        normalized = undefined
      }
      if (normalized === undefined || normalized !== plain || !normalized.startsWith('http://')) {
        report('server.httpUrl', 'server.httpUrl must be the server\'s plain HTTP address, written as "http://name:port".')
      } else if (url !== '' && !url.startsWith('https://')) {
        report('server.httpUrl', 'server.httpUrl is for a server reached over HTTPS, and server.url is an http:// address.')
      } else {
        httpUrl = normalized
      }
    }
  }

  const model = { ...DEFAULT_MODEL }
  const givenModel = value['model']
  if (givenModel !== undefined) {
    if (!isRecord(givenModel)) {
      report('model', 'model must be an object.')
    } else {
      reportUnknownKeys(givenModel, ['id', 'contextWindow', 'images'], 'model', report)
      const { id, contextWindow, images } = givenModel
      if (id !== undefined) {
        // An id that a YAML reader takes for a number when it is written bare, such as "+.5", passes here and reaches
        // dsh as text. dsh's dump (js-yaml) writes it bare, and the dump reader (yaml, YAML 1.2) reads a number there,
        // so the lockdown check finds the model changed and dsh is not started: it fails closed, and no server names
        // a model so.
        if (typeof id === 'string' && /^[\x21-\x7E]{1,200}$/.test(id)) model.id = id
        else report('model.id', "model.id must be the model's name on the server, with no spaces in it.")
      }
      if (contextWindow !== undefined) {
        if (isTokenCount(contextWindow)) model.contextWindow = contextWindow
        else report('model.contextWindow', `model.contextWindow must be a whole number of tokens, 1 or more (found ${shown(contextWindow)}).`)
      }
      if (images !== undefined) {
        if (typeof images === 'boolean') model.images = images
        else report('model.images', `model.images must be true or false (found ${shown(images)}).`)
      }
    }
  }

  const options: { -readonly [K in keyof FieldbookConfig['options']]: FieldbookConfig['options'][K] } = { ...DEFAULT_OPTIONS }
  const givenOptions = value['options']
  if (givenOptions !== undefined) {
    if (!isRecord(givenOptions)) {
      report('options', 'options must be an object.')
    } else {
      reportUnknownKeys(givenOptions, ['commandsNetwork', 'commandsNetworkChosen', 'useAgentsHome', 'webSearch', 'allowSwitch'], 'options', report)
      const { commandsNetwork, commandsNetworkChosen, useAgentsHome, webSearch, allowSwitch } = givenOptions
      if (commandsNetworkChosen !== undefined) {
        if (commandsNetworkChosen === 'per-site' || commandsNetworkChosen === 'every-site' || commandsNetworkChosen === 'ask') options.commandsNetworkChosen = commandsNetworkChosen
        else report('options.commandsNetworkChosen', `options.commandsNetworkChosen must be "per-site", "every-site" or "ask" (found ${shown(commandsNetworkChosen)}).`)
      }
      if (commandsNetwork !== undefined) {
        if (COMMANDS_NETWORK_SETTINGS.includes(commandsNetwork as CommandsNetwork)) options.commandsNetwork = commandsNetwork as CommandsNetwork
        else report('options.commandsNetwork', `options.commandsNetwork must be "per-site", "every-site", "ask" or "allow" (found ${shown(commandsNetwork)}).`)
      }
      if (useAgentsHome !== undefined) {
        if (typeof useAgentsHome === 'boolean') options.useAgentsHome = useAgentsHome
        else report('options.useAgentsHome', `options.useAgentsHome must be true or false (found ${shown(useAgentsHome)}).`)
      }
      if (webSearch !== undefined) {
        if (typeof webSearch === 'boolean') options.webSearch = webSearch
        else report('options.webSearch', `options.webSearch must be true or false (found ${shown(webSearch)}).`)
      }
      if (allowSwitch !== undefined) {
        if (typeof allowSwitch === 'boolean') options.allowSwitch = allowSwitch
        else report('options.allowSwitch', `options.allowSwitch must be true or false (found ${shown(allowSwitch)}).`)
      }
    }
  }

  let checkpoints: CheckpointOptions | undefined
  const givenCheckpoints = value['checkpoints']
  if (givenCheckpoints !== undefined) {
    if (!isRecord(givenCheckpoints)) {
      report('checkpoints', 'checkpoints must be an object.')
    } else {
      reportUnknownKeys(givenCheckpoints, ['enabled', 'maxFileMB', 'keepDays'], 'checkpoints', report)
      const { enabled, maxFileMB, keepDays } = givenCheckpoints
      const found: { enabled?: boolean; maxFileMB?: number; keepDays?: number } = {}
      if (enabled !== undefined) {
        if (typeof enabled === 'boolean') found.enabled = enabled
        else report('checkpoints.enabled', `checkpoints.enabled must be true or false (found ${shown(enabled)}).`)
      }
      if (maxFileMB !== undefined) {
        if (typeof maxFileMB === 'number' && Number.isFinite(maxFileMB) && maxFileMB > 0 && maxFileMB <= 1024) found.maxFileMB = maxFileMB
        else report('checkpoints.maxFileMB', `checkpoints.maxFileMB must be a number of megabytes above 0, at most 1024 (found ${shown(maxFileMB)}).`)
      }
      if (keepDays !== undefined) {
        if (typeof keepDays === 'number' && Number.isSafeInteger(keepDays) && keepDays >= 1 && keepDays <= 3650) found.keepDays = keepDays
        else report('checkpoints.keepDays', `checkpoints.keepDays must be a whole number of days, 1 or more (found ${shown(keepDays)}).`)
      }
      checkpoints = found
    }
  }

  let windows: WindowsOptions | undefined
  const givenWindows = value['windows']
  if (givenWindows !== undefined) {
    if (!isRecord(givenWindows)) {
      report('windows', 'windows must be an object.')
    } else {
      reportUnknownKeys(givenWindows, ['stopOlderCommandsOnNewSession'], 'windows', report)
      const stop = givenWindows['stopOlderCommandsOnNewSession']
      if (stop !== undefined && typeof stop !== 'boolean') report('windows.stopOlderCommandsOnNewSession', `windows.stopOlderCommandsOnNewSession must be true or false (found ${shown(stop)}).`)
      windows = typeof stop === 'boolean' ? { stopOlderCommandsOnNewSession: stop } : {}
    }
  }

  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, config: { version: CONFIG_VERSION, server: { url, ...(caSha256 === undefined ? {} : { caSha256 }), ...(httpUrl === undefined ? {} : { httpUrl }) }, model, options, ...(checkpoints === undefined ? {} : { checkpoints }), ...(windows === undefined ? {} : { windows }) } }
}

/**
 * The complete configuration for a parsed `config.json`.
 * @throws ConfigError listing every problem.
 */
export function parseConfig(value: unknown): FieldbookConfig {
  const result = validateConfig(value)
  if (!result.ok) throw new ConfigError(result.problems)
  return result.config
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function reportUnknownKeys(
  object: Record<string, unknown>,
  known: readonly string[],
  prefix: string,
  report: (field: string, message: string) => void,
): void {
  for (const key of Object.keys(object)) {
    if (known.includes(key)) continue
    const field = prefix === '' ? key : `${prefix}.${key}`
    report(field, `${shownName(field)} is not a setting Fieldbook knows.`)
  }
}

/** A wrong value, short enough to print. */
function shown(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value)
  return text.length <= 40 ? text : `${text.slice(0, 37)}...`
}

function shownName(field: string): string {
  return field.length <= 60 ? field : `${field.slice(0, 57)}...`
}

// --- The file ---

/**
 * The most config.json may hold for Fieldbook to read it: a few hundred bytes are written there. It is read only as
 * a plain file (a link to one included, for a person who keeps their settings elsewhere), without waiting on
 * anything else at its path (plain-file.ts).
 */
const CONFIG_LIMIT = 1024 * 1024

/**
 * Read and check `config.json`.
 * @returns the configuration, or `undefined` when the file does not exist (setup has not run).
 * @throws ConfigError when the file is not a plain file Fieldbook reads, not JSON or not a valid configuration.
 */
export async function loadConfig(file: string): Promise<FieldbookConfig | undefined> {
  let text: string
  try {
    const bytes = await readPlainFile(file, { maxBytes: CONFIG_LIMIT, followLink: true })
    if (bytes === undefined) return undefined
    text = bytes.toString('utf8')
  } catch (error) {
    if (error instanceof NotPlainFileError) throw new ConfigError([{ field: '', message: error.tooLarge ? `It is ${error.found}.` : `It is ${error.found}, not a plain file.` }], file)
    throw error
  }
  let value: unknown
  try {
    // A byte-order mark, which some editors put first, is not part of the JSON.
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new ConfigError([{ field: '', message: `It is not JSON (${(error as Error).message}).` }], file)
  }
  const result = validateConfig(value)
  if (!result.ok) throw new ConfigError(result.problems, file)
  return result.config
}

/**
 * Check a configuration and write it as `config.json`, replacing the file in one step.
 * @throws ConfigError when the configuration is not valid; nothing is written then.
 */
export async function saveConfig(file: string, config: FieldbookConfig): Promise<void> {
  const checked = parseConfig(config)
  await writeFileAtomic(file, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

// --- Telling two configurations apart ---

/**
 * JSON with one spelling for each value: object keys in code-point order, no spaces. A key whose value is
 * `undefined` is left out, as `JSON.stringify` does.
 * @throws TypeError for anything JSON cannot hold: a number that is not finite, a function, a class instance.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: a number must be finite')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const object = value as Record<string, unknown>
    const members = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    return `{${members.join(',')}}`
  }
  throw new TypeError(`canonicalJson: cannot write a value of type ${value === undefined ? 'undefined' : typeof value}`)
}

/**
 * A fingerprint of a configuration and of whatever else decides how the agent runs (versions, paths). The agent
 * records the one it was started with; a different one now means it has to be restarted to match.
 * @param config - the configuration.
 * @param extra - the other facts, as JSON. The order of object keys does not matter.
 * @returns a SHA-256 in hexadecimal.
 */
export function configHash(config: FieldbookConfig, extra: unknown = null): string {
  // The checkpoint settings change nothing of dsh's: a change to them does not ask for a restart. Nor do Windows'
  // (the supervisor reads them), nor whether pairing asks to switch the server's model.
  const { checkpoints, windows, ...rest } = config
  void checkpoints
  void windows
  const { allowSwitch, ...options } = rest.options
  void allowSwitch
  return createHash('sha256').update(canonicalJson({ config: { ...rest, options }, extra })).digest('hex')
}
