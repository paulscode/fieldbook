// Privacy made visible (PLAN §4.10): a short panel that reports what this computer is configured to do, read from
// disk (config.json, install.json) and from the lockdown check (§3.4), run here as the agent runs it before a start
// and as `fieldbook doctor` does, without starting dsh. Not a promise: each line says what the files and the check say
// now, and a line the check vouches for says so only after a check that passed. A check that failed, or could not
// run, says so in each line it covers, and lists what it found: no "off" is left standing from an earlier check.
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { rm, stat } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { unusableOf, checkPlan, classifyAddress, ConfigError, InstallError, isSeatbeltRunner, isWindowsRunner, loadConfig, makeRunFolder, planStart, readInstall, sandboxRunnerFor, throughProxy, WINDOWS_PRIVACY_PROJECTS, WINDOWS_SANDBOX_ACCOUNT, writePlanCopies } from '@fieldbook/shared'
import type { AccessRecord, CheckFinding, FieldbookConfig, FieldbookPaths, InstallRecord, SandboxRunner } from '@fieldbook/shared'
import root from '../../../package.json' with { type: 'json' }
import type { PrivacyLine, PrivacyView } from '../shared/model.ts'
import { showControls } from '../shared/text.ts'

/** Fieldbook's version, as its core has it: the patch the check reads is generated with it, as the agent's is. */
export const APP_VERSION: string = root.version

/** What the lockdown check found: passed, failed (with what it found), or could not run (and why). */
export type PrivacyCheck =
  | { readonly state: 'passed'; readonly findings: readonly CheckFinding[] }
  | { readonly state: 'failed'; readonly findings: readonly CheckFinding[] }
  | { readonly state: 'not-run'; readonly why: string }

/** Where the server's address leads, as far as this computer can tell. */
export type AddressReach =
  | { readonly kind: 'private'; readonly why: string }
  | { readonly kind: 'this-computer' }
  | { readonly kind: 'public'; readonly addresses: readonly string[] }
  /** Not known here, or an address that is neither this computer nor a network of the person's (said in amber). */
  | { readonly kind: 'unknown'; readonly why: string }

/** Everything the lines are made from: each read from disk, or found by the check, when the panel last looked. */
export interface PrivacyFacts {
  readonly config: FieldbookConfig | undefined
  /** Why config.json could not be read; `undefined` when it was, or is not there. */
  readonly configProblem: string | undefined
  readonly install: InstallRecord | undefined
  /** When setup last wrote install.json (what it found of the sandbox then), in ms since 1970. */
  readonly installedAt?: number | undefined
  /** Fieldbook's folders: the sandbox's own are worked out as the agent works them out (sandboxRunnerFor). */
  readonly paths?: FieldbookPaths | undefined
  readonly address: AddressReach | undefined
  readonly check: PrivacyCheck
  /** Web search: the folders it is on for (VS Code's global storage), and whether this one is among them. */
  readonly webFolders: number
  readonly webHere: boolean
  /** The person's settings offer Full access. */
  readonly fullAccessOffered: boolean
  /** VS Code's own proxy setting (without user and password), which Fieldbook does not use for the server. */
  readonly vscodeProxy: string | undefined
  /** The system: this process's when left out (the sandbox's line is worded for it). */
  readonly platform?: NodeJS.Platform | undefined
}

/** dsh's rows that would report to DeepSeek (rows.ts), and that would upload sessions: what lines 5 and 6 vouch for. */
const REPORT_ROWS = new Set(['desktop-product-telemetry', 'product-analytics', 'plugin-package-inventory-deepseek'])
const UPLOAD_ROWS = new Set(['session-telemetry-otel', 'session-log-deepseek'])
/** Findings about the model provider: another one, or Outcrop at another address, or another default model. */
const PROVIDER_CODES = new Set(['provider-not-only-outcrop', 'provider-base-url', 'provider-missing', 'default-model'])

/**
 * Run the lockdown check as the agent runs it before a start (and as doctor does): the plan from config.json and
 * install.json, a private copy of the patch in the run folder, then the check of the files and of dsh's own dump.
 * Nothing is started. Within `timeoutMs`, after which it is "could not run".
 */
export async function runPrivacyCheck(paths: FieldbookPaths, env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<PrivacyCheck> {
  let plan
  try {
    plan = await planStart({ paths, appVersion: APP_VERSION, env })
  } catch (error) {
    return { state: 'not-run', why: messageOf(error) }
  }
  const copy = join(paths.runDir, `dsh.patch.privacy-${process.pid}-${Date.now()}.yml`)
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeoutMs)
  try {
    await makeRunFolder(paths.runDir)
    await writePlanCopies(plan, copy)
    const checked = await checkPlan(paths, plan, copy, { signal: stop.signal })
    if (stop.signal.aborted) return { state: 'not-run', why: `it did not finish within ${Math.round(timeoutMs / 1000)} s` }
    return checked.result.ok ? { state: 'passed', findings: checked.result.findings } : { state: 'failed', findings: checked.result.findings }
  } catch (error) {
    return { state: 'not-run', why: messageOf(error) }
  } finally {
    clearTimeout(timer)
    await rm(copy, { force: true }).catch(() => undefined)
  }
}

/** config.json and install.json as they are on disk now. */
export async function readPrivacyFiles(paths: FieldbookPaths): Promise<{ config: FieldbookConfig | undefined; configProblem: string | undefined; install: InstallRecord | undefined; installedAt: number | undefined; paths: FieldbookPaths }> {
  let config: FieldbookConfig | undefined
  let configProblem: string | undefined
  try {
    config = await loadConfig(paths.configJson)
  } catch (error) {
    configProblem = error instanceof ConfigError ? error.message : messageOf(error)
  }
  const install = await readInstall(paths.installJson).catch((error: unknown) => {
    if (!(error instanceof InstallError)) throw error
    return undefined
  })
  const installedAt = install === undefined ? undefined : (await stat(paths.installJson).catch(() => undefined))?.mtimeMs
  return { config, configProblem, install, installedAt, paths }
}

/**
 * Where the server's name leads: an IP address by its range; a name by what it resolves to now (every address
 * private, or one of them on the internet), within a few seconds. A `.local` name that does not resolve here is
 * taken as the local network's (mDNS); any other that does not resolve is said as unknown.
 */
export async function addressReach(host: string, resolve: (host: string) => Promise<readonly string[]> = resolveAll): Promise<AddressReach> {
  const bare = host.replace(/^\[|\]$/g, '')
  const addresses = isIP(bare) !== 0 ? [bare] : await resolve(bare).catch(() => undefined)
  if (addresses === undefined || addresses.length === 0) {
    return /\.local\.?$/i.test(bare) ? { kind: 'private', why: 'a .local name, on your network' } : { kind: 'unknown', why: 'its name could not be looked up here' }
  }
  const verdicts = addresses.map((address) => ({ address, verdict: classifyAddress(address) }))
  const outside = verdicts.filter((each) => each.verdict.kind === 'public').map((each) => each.address)
  if (outside.length > 0) return { kind: 'public', addresses: outside }
  if (verdicts.every((each) => each.verdict.why === 'this computer')) return { kind: 'this-computer' }
  // A link-local, metadata, documentation or reserved address is no network of the person's: said, not vouched for.
  const odd = verdicts.find((each) => each.verdict.kind === 'never' && each.verdict.why !== 'this computer')
  if (odd !== undefined) return { kind: 'unknown', why: `it leads to ${odd.verdict.why ?? 'an address of no network of yours'}: ${odd.address}` }
  return { kind: 'private', why: 'your network' }
}

async function resolveAll(host: string): Promise<readonly string[]> {
  const lookedUp = lookup(host, { all: true, verbatim: true })
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the lookup took too long')), 3000).unref())
  return (await Promise.race([lookedUp, timeout])).map((entry) => entry.address)
}

/** The panel's lines, from what was read and found (PLAN §4.10's list, in its order). */
export function privacyLines(facts: PrivacyFacts): PrivacyLine[] {
  const { config, install, check } = facts
  const lines: PrivacyLine[] = []
  if (config === undefined) {
    const why = facts.configProblem ?? "Fieldbook is not set up on this computer: config.json is not there."
    lines.push({ id: 'model', label: 'The model', value: 'not configured', detail: showControls(why), tone: 'error' })
  } else {
    const url = new URL(config.server.url)
    const host = showControls(url.hostname)
    const https = url.protocol === 'https:'
    const address = facts.address
    const where =
      address === undefined
        ? ''
        : address.kind === 'private'
          ? ` (${address.why})`
          : address.kind === 'this-computer'
            ? ' (this computer)'
            : address.kind === 'public'
              ? ` (not a private address: ${address.addresses.slice(0, 3).join(', ')})`
              : ` (${address.why})`
    const scheme = https ? 'HTTPS' : 'plain HTTP'
    const httpsDetail = https
      ? config.server.caSha256 !== undefined
        ? "Encrypted, with the server's own certificate authority, which Fieldbook's requests trust for this server alone."
        : 'Encrypted, with a certificate this computer trusts.'
      : 'Plain HTTP: your prompts, the code the agent reads and this computer\'s token cross the network unencrypted, and a device on it could pose as the server. To switch to HTTPS, run fieldbook setup in a terminal: where the server offers HTTPS it moves there, once you compare the fingerprint of its certificate authority with the console\'s.'
    const publicDetail = address?.kind === 'public' ? ' The server\'s address is on the internet, not your own network: what you send goes there.' : ''
    lines.push({
      id: 'model',
      label: 'The model',
      value: `${host}${where} · ${scheme}`,
      detail: `${httpsDetail}${publicDetail}`,
      tone: address?.kind === 'public' || address?.kind === 'unknown' || !https ? 'warning' : 'plain',
    })
  }

  // Web search: the agent's switch (config.json) and the folders'.
  const agentWeb = config?.options.webSearch === true
  if (facts.webFolders === 0 && !agentWeb) {
    lines.push({ id: 'web', label: 'Web search', value: 'off', detail: undefined, tone: 'plain' })
  } else {
    const folders = `on for ${facts.webFolders === 1 ? '1 folder' : `${facts.webFolders} folders`} (${facts.webHere ? 'this one among them' : 'not this one'})`
    lines.push({
      id: 'web',
      label: 'Web search',
      value: agentWeb ? `${folders} · through your Outcrop server, to the search engines` : `${folders}, and off in Fieldbook's agent: no session gets the web tools`,
      detail: agentWeb ? "Each search's words leave this computer through your server to public search engines; what a page says goes to the model." : undefined,
      tone: agentWeb && facts.webFolders > 0 ? 'warning' : 'plain',
    })
  }

  lines.push(commandsLine(config, install, facts.paths, facts.installedAt, facts.platform ?? process.platform))
  lines.push({
    id: 'tools',
    label: "The agent's tools",
    value: 'can read any file you can, and change files in this folder',
    detail: facts.fullAccessOffered ? 'Your settings offer Full access: a session in it runs without the sandbox, can change every file you can and use the network, and never asks.' : undefined,
    tone: facts.fullAccessOffered ? 'warning' : 'plain',
  })

  lines.push(checkedLine('reports', 'Reports to DeepSeek', check, (finding) => finding.row !== undefined && REPORT_ROWS.has(finding.row), "DeepSeek Harness's telemetry is turned off, in its settings and in its environment"))
  lines.push(checkedLine('upload', 'Session upload to DeepSeek', check, (finding) => finding.row !== undefined && UPLOAD_ROWS.has(finding.row), "DeepSeek Harness's session upload is turned off"))
  lines.push(checkedLine('providers', 'Other model providers', check, (finding) => PROVIDER_CODES.has(finding.code), 'Outcrop, at the address above, is the only model provider DeepSeek Harness has', 'none'))

  const proxy = facts.vscodeProxy === undefined ? '' : ` VS Code is set to use a proxy (${showControls(facts.vscodeProxy)}); Fieldbook does not use it for your server.`
  lines.push({
    id: 'extension',
    label: 'This extension',
    value: 'talks only to your server and to the agent on this computer',
    detail: `Installing and updating also download from nodejs.org and registry.npmjs.org.${proxy}`,
    tone: 'plain',
  })
  return lines
}

/**
 * "Commands and the network", as config.json and install.json have it now, with the sandbox the agent would be started
 * with worked out as it works it out (sandboxRunnerFor): its fallbacks, and none where it has none.
 */
function commandsLine(config: FieldbookConfig | undefined, install: InstallRecord | undefined, paths: FieldbookPaths | undefined, installedAt: number | undefined, platform: NodeJS.Platform): PrivacyLine {
  const label = 'Agent commands'
  if (config === undefined) return { id: 'commands', label, value: 'not configured', detail: undefined, tone: 'error' }
  if (install === undefined || paths === undefined) return { id: 'commands', label, value: "not known: setup's record of this install is missing", detail: 'Run fieldbook setup: it says what the sandbox can do here.', tone: 'error' }
  const found = installedAt === undefined ? '' : ` As setup found the sandbox on ${new Date(installedAt).toISOString().slice(0, 10)}.`
  const hidden = "cannot read Fieldbook's token or reach your desktop session"
  const setting = config.options.commandsNetwork
  const runner = sandboxRunnerFor(paths, install.sandbox, setting, undefined, install.node.path)
  // macOS: its own sandbox, with Fieldbook's profile (seatbelt-runner.ts), or dsh's, which confines writes only.
  if (platform === 'darwin' || (runner !== undefined && isSeatbeltRunner(runner))) return macCommandsLine(label, setting, install, runner, found)
  // Windows: Fieldbook's runner, as the sandbox's accounts (windows/runner.ts), or dsh's own, which confines writes only.
  if (platform === 'win32' || (runner !== undefined && isWindowsRunner(runner))) return windowsCommandsLine(label, setting, install, runner, found)
  if (runner === undefined) {
    const why = install.sandbox === null ? `This system's sandbox cannot start${install.sandboxProblem === undefined ? '' : ` (${showControls(install.sandboxProblem.message)})`}` : `Fieldbook's sandbox script did not work here with this setting (${showControls(unusableOf(install.sandbox)[setting] ?? setting)})`
    return {
      id: 'commands',
      label,
      value: "can use the network, reach your desktop session and read Fieldbook's token",
      detail: `${why}: DeepSeek Harness's own, weaker sandbox keeps their writes in this folder only. fieldbook doctor says how to change that.${found}`,
      tone: 'warning',
    }
  }
  // A proxy setting the sandbox cannot give: the script without the proxy, which takes the network away.
  const effective = throughProxy(setting) && runner.proxy === undefined ? 'ask' : setting
  switch (effective) {
    case 'per-site':
      return { id: 'commands', label, value: `ask before each new site · ${hidden}`, detail: `They reach the network only through Fieldbook's proxy, which asks you the first time a session reaches a site ("Ask per site").${found}`, tone: 'plain' }
    case 'every-site':
      return { id: 'commands', label, value: `reach every site on the internet without asking · ${hidden}`, detail: `Through Fieldbook's proxy ("Every site"): a command can send what it can read to any site. Hosts on your network are still asked about.${found}`, tone: 'warning' }
    case 'ask':
      return { id: 'commands', label, value: `no network · ${hidden}`, detail: `A command that needs the network asks to run outside the sandbox ("Off").${found}`, tone: 'plain' }
    case 'allow':
      return { id: 'commands', label, value: `can use the network, and reach your desktop session · ${hidden}`, detail: `"Allowed": against a misled model that is as good as no sandbox for what it can send out.${found}`, tone: 'warning' }
  }
}

/**
 * On macOS every command shares this computer's own addresses, so no setting but "Allowed" lets one reach a server on
 * it: not even one another command started (a dev server).
 */
const LOCAL_SERVERS = ' They cannot reach servers on this Mac either, one an earlier command started included: "Allowed" can.'

/** "Agent commands" on macOS (DESIGN-platforms §3.5): the same settings, without a desktop session to reach. */
function macCommandsLine(label: string, setting: FieldbookConfig['options']['commandsNetwork'], install: InstallRecord, runner: SandboxRunner | undefined, found: string): PrivacyLine {
  const hidden = "cannot read Fieldbook's token or reach other programs (macOS sandbox)"
  if (runner === undefined) {
    const why = install.sandbox === null ? `macOS's sandbox did not hold Fieldbook's profile here${install.sandboxProblem === undefined ? '' : ` (${showControls(install.sandboxProblem.message)})`}` : `Fieldbook's sandbox profile did not work here with this setting (${showControls(unusableOf(install.sandbox)[setting] ?? setting)})`
    return {
      id: 'commands',
      label,
      value: "can use the network, reach other programs on this Mac and read Fieldbook's token",
      detail: `${why}: DeepSeek Harness's own, weaker sandbox keeps their writes in this folder only. fieldbook doctor says how to change that.${found}`,
      tone: 'warning',
    }
  }
  const effective = throughProxy(setting) && runner.proxy === undefined ? 'ask' : setting
  switch (effective) {
    case 'per-site':
      return { id: 'commands', label, value: `ask before each new site · ${hidden}`, detail: `They reach the network only through Fieldbook's proxy, which asks you the first time a session reaches a site ("Ask per site").${LOCAL_SERVERS}${found}`, tone: 'plain' }
    case 'every-site':
      return { id: 'commands', label, value: `reach every site on the internet without asking · ${hidden}`, detail: `Through Fieldbook's proxy ("Every site"): a command can send what it can read to any site. Hosts on your network are still asked about.${LOCAL_SERVERS}${found}`, tone: 'warning' }
    case 'ask':
      return { id: 'commands', label, value: `ask before using the network · ${hidden}`, detail: `They have no network: a command that needs it asks to run outside the sandbox ("Off").${LOCAL_SERVERS}${found}`, tone: 'plain' }
    case 'allow':
      return { id: 'commands', label, value: `can use the network · ${hidden}`, detail: `"Allowed": against a misled model that is as good as no sandbox for what it can send out. Unix sockets, and so other programs on this Mac, stay out of reach.${found}`, tone: 'warning' }
  }
}

/**
 * "Agent commands" on Windows (DESIGN-platforms §4, option D): each command runs as an account of its own, at Low
 * integrity, which cannot read the person's profile (Fieldbook's token among it), may write only in the session's
 * folder, and which Windows' filters keep off the network but for Fieldbook's proxy. Without it (no administrator's
 * permission, another person's sandbox on this computer), dsh's own runner: writes kept in the folder, nothing else.
 */
function windowsCommandsLine(label: string, setting: FieldbookConfig['options']['commandsNetwork'], install: InstallRecord, runner: SandboxRunner | undefined, found: string): PrivacyLine {
  if (runner === undefined || !isWindowsRunner(runner)) {
    const why = install.sandboxProblem !== undefined ? `Fieldbook's sandbox is not set up on this Windows (${showControls(install.sandboxProblem.message)})` : "Fieldbook's sandbox is not set up on this Windows"
    return {
      id: 'commands',
      label,
      value: "can use the network, and read every file you can, Fieldbook's token among them",
      detail: `${why}: DeepSeek Harness's own, weaker sandbox keeps their writes in this folder only. Run fieldbook setup to set it up (Windows asks an administrator once); fieldbook doctor says more.${found}`,
      tone: 'warning',
    }
  }
  const who = `run as ${WINDOWS_SANDBOX_ACCOUNT}, an account of their own, at Low integrity: they cannot read your profile, Fieldbook's token among it`
  const projects = ` ${WINDOWS_PRIVACY_PROJECTS}`
  const effective = throughProxy(setting) && runner.proxy === undefined ? 'ask' : setting
  switch (effective) {
    case 'per-site':
      return { id: 'commands', label, value: `ask before each new site · ${who}`, detail: `Windows' filters keep that account off the network but for Fieldbook's proxy, which asks you the first time a session reaches a site ("Ask per site").${projects}${found}`, tone: 'plain' }
    case 'every-site':
      return { id: 'commands', label, value: `reach every site on the internet without asking · ${who}`, detail: `Through Fieldbook's proxy, the only address Windows' filters let that account reach ("Every site"): a command can send what it can read to any site. Hosts on your network are still asked about.${projects}${found}`, tone: 'warning' }
    case 'ask':
      return { id: 'commands', label, value: `no network · ${who}`, detail: `Windows' filters keep that account off the network: a command that needs it asks to run outside the sandbox ("Off").${projects}${found}`, tone: 'plain' }
    case 'allow':
      return { id: 'commands', label, value: `can use the network · ${who}`, detail: `"Allowed": against a misled model that is as good as no sandbox for what it can send out.${projects}${found}`, tone: 'warning' }
  }
}

/** A line the lockdown check vouches for: what it says only once the check passed; a failure or no check said as such. */
function checkedLine(id: PrivacyLine['id'], label: string, check: PrivacyCheck, about: (finding: CheckFinding) => boolean, passed: string, value = 'off'): PrivacyLine {
  if (check.state === 'not-run') return { id, label, value: 'not confirmed', detail: `The privacy check could not run: ${showControls(check.why)}`, tone: 'error' }
  const found = check.findings.filter((finding) => finding.warning !== true && about(finding))
  if (found.length > 0) return { id, label, value: 'not as Fieldbook set it', detail: found.map((finding) => showControls(finding.message)).join(' '), tone: 'error' }
  if (check.state === 'failed') return { id, label, value: 'not confirmed', detail: 'The privacy check failed (below), so Fieldbook does not vouch for this line; the agent does not start until it passes.', tone: 'error' }
  return { id, label, value, detail: `Checked: ${passed}.`, tone: 'plain' }
}

/**
 * Whether the panel offers "Forget this folder" (Windows): where install.json has Fieldbook's Windows sandbox, which
 * gives each folder a session runs in a permission entry and a Low label, and a folder is open.
 */
export function offersForget(facts: PrivacyFacts | undefined, folder: string | undefined): boolean {
  const sandbox = facts?.install?.sandbox
  return (facts?.platform ?? process.platform) === 'win32' && folder !== undefined && sandbox !== undefined && sandbox !== null && 'windowsRunner' in sandbox
}

/**
 * What Windows' record of the folders' permissions (the supervisor's windows-access.json, read here as plain JSON)
 * says of the open folder: a recorded folder that is it or holds it (the sandbox may write in it), only folders inside
 * it, or none. Compared by name as Windows compares them, the folder as VS Code names it and as Windows does.
 */
export type WindowsGrant = { readonly kind: 'covers'; readonly through: string } | { readonly kind: 'inside'; readonly count: number } | { readonly kind: 'none' }

export function windowsGrantOf(record: AccessRecord, folders: readonly string[]): WindowsGrant {
  const normal = (path: string): string => win32.normalize(path).replace(/\\+$/, '').toLowerCase()
  const mine = folders.map(normal)
  const recorded = record.projects.flatMap((project) => [project.real, project.folder]).filter((path) => win32.isAbsolute(path))
  const holder = recorded.find((path) => mine.some((folder) => folder === normal(path) || folder.startsWith(`${normal(path)}\\`)))
  if (holder !== undefined) return { kind: 'covers', through: holder }
  const inside = record.projects.filter((project) => [project.real, project.folder].some((path) => mine.some((folder) => normal(path).startsWith(`${folder}\\`))))
  return inside.length > 0 ? { kind: 'inside', count: inside.length } : { kind: 'none' }
}

/** The view the panel draws: the lines, when they were checked, and what the check found. */
export function privacyView(facts: PrivacyFacts | undefined, checkedAt: number | undefined, checking: boolean, forget?: PrivacyView['forget']): PrivacyView {
  if (facts === undefined) return { lines: [], checkedAt, checking, check: 'unknown', findings: [] }
  const check = facts.check
  const findings =
    check.state === 'not-run'
      ? [showControls(check.why)]
      : check.findings.filter((finding) => check.state === 'passed' ? finding.warning === true : finding.warning !== true).map((finding) => showControls(finding.message))
  return { lines: privacyLines(facts), checkedAt, checking, check: check.state, findings: findings.slice(0, 20), ...(forget === undefined ? {} : { forget }) }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
