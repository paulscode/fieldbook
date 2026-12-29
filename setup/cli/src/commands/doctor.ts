// fieldbook doctor: every check of Fieldbook on this computer, one line each, green or not, with what to do about
// each that is not (PLAN §4.12): the install, config.json, the token, the server, the privacy check, the sandbox, the
// agent, a proxy, free space, a data folder on a network file system, and git. With --report the same goes to a file in the state folder, secrets taken out.
//
// It changes nothing but one thing: the sockets the sandbox hides, which it looks for again and keeps in install.json
// (setup found them first). It starts nothing, unless --question asks it to put a question to the server.
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  agentStatus,
  checkGuardPlugin,
  checkPlan,
  checkToken,
  ConfigError,
  CredentialsError,
  findAgent,
  findOrStartAgent,
  GatewayClient,
  getHealth,
  getStatus,
  loadConfig,
  fileSystemOf,
  networkFileSystemFindings,
  makeRunFolder,
  OutcropError,
  planStart,
  readInstall,
  isLimitedTo,
  isSeatbeltRecord,
  isWindowsSandboxRecord,
  unusableOf,
  accessMarkersDir,
  projectMarkerName,
  accessRecordFile,
  currentUserSid,
  localAccountSid,
  localGroupSid,
  profileToolFolders,
  MAX_INNER_RECORDS,
  readAccessRecord,
  safeText,
  runningCommands,
  windowsOlderCommandsMessage,
  toolFoldersMessage,
  WINDOWS_RUNNER_SOURCE,
  checkWindowsRunner,
  windowsRunnerCheckOptions,
  WINDOWS_SANDBOX_ACCOUNT,
  WINDOWS_SANDBOX_GROUP,
  WINDOWS_SANDBOX_NET_ACCOUNT,
  windowsSandboxAccounts,
  koffiFolderOf,
  koffiProblem,
  readServerCa,
  readStoppedOnPurpose,
  readToken,
  verifyRunningDsh,
  writeFileAtomic,
  writeInstall,
  writePlanCopies,
  writeSocketsFile,
  throughProxy,
} from '@fieldbook/shared'
import type { AccessRecord, AgentStatus, CommandsNetwork, FieldbookConfig, FieldbookPaths, FileSystemKind, InstallRecord, OutcropHealth, OutcropStatus, ServerCa, ServerTrust, SeatbeltRecord, StartPlan } from '@fieldbook/shared'
import { parseArgs } from '../args.ts'
import { EXIT, overrides, pathsOf, VERSION } from '../context.ts'
import type { Io } from '../context.ts'
import { coreSource, nodeFilesSha256, readOwnPin } from '../core.ts'
import type { PinJson } from '../core.ts'
import { checkDshInstall } from '../install-dsh.ts'
import { checkNodeFiles, nodeDirOf } from '../node-files.ts'
import { askFirstQuestion } from '../question.ts'
import { redacted, Report, tilde } from '../report.ts'
import type { Mark } from '../report.ts'
import { checkSandbox, commandsNetworkWords, describeSandbox, LONG_SOCKET_SEARCH_MS, socketsToKeep } from '../sandbox.ts'
import { checkSeatbelt, describeSeatbelt } from '../seatbelt.ts'
import { changedCaFix, trustNote, UNLIMITED_NOTE } from '../server.ts'
import { tokenIsFor } from '../token-host.ts'
import { readSandboxRegistry, runProgram } from '../windows-setup.ts'
import { architectureName, freeSpace, gitWords, undoGitVersion, glibcVersion, installCommand, osRelease, proxyVariables, sizeText, SPACE_LOW, systemName } from '../system.ts'


/** The bootstrap a person runs from the release bundle: setup.cmd on Windows, setup.sh elsewhere. */
const BOOTSTRAP = process.platform === 'win32' ? 'setup.cmd' : 'setup.sh'

export const DOCTOR_HELP = `fieldbook doctor: check everything Fieldbook needs, one line each, with what to do about what is not right

Usage: fieldbook doctor [--report] [--json] [--question] [--deep]

  --report    also write it, with the token and other secrets taken out, to a file in Fieldbook's state folder
              (to attach to an issue), and print where
  --json      print the checks as JSON instead
  --question  also put a short question to the server through the agent, as setup does, and say how long the
              answer took; never while a session of this computer is running
  --deep      read every file of DeepSeek Harness again against its list (minutes on Windows), not only what the
              file system says of each

Whether Node and DeepSeek Harness are whole is told by the lists of their files made when they were installed: they
find damage, not a change made by a program running as you, which could change a list too. Without --deep, a file of
DeepSeek Harness is read again only where its size, its times or its file ID are not as they were.

Exit code 0 when everything that matters works (lines marked ! are worth a look, but do not count); 1 when
something does not; 3 when Fieldbook is not set up on this computer.
`

/** One check: what it found, marked, and the lines that say what it means and what to do. */
export interface DoctorCheck {
  readonly id: string
  readonly mark: Mark
  readonly headline: string
  readonly lines: readonly string[]
}

export async function doctorCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['report', 'json', 'question', 'deep', 'help'])
  if (args.flags.has('help')) {
    io.out(DOCTOR_HELP)
    return EXIT.ok
  }
  const paths = pathsOf(io)
  const found = await runChecks(io, paths, { question: args.flags.has('question'), deep: args.flags.has('deep') })
  const notSetUp = found.checks.some((check) => check.id === 'not-set-up')
  const failed = found.checks.some((check) => check.mark === 'fail')
  if (args.flags.has('json')) {
    io.out(`${redacted(JSON.stringify({ ok: !failed, checks: found.checks }, null, 2), found.secrets)}\n`)
  } else {
    const report = new Report(io)
    report.say(`Fieldbook doctor ${VERSION}\n`)
    for (const check of found.checks) report.mark(check.mark, redacted(check.headline, found.secrets), ...check.lines.map((line) => redacted(line, found.secrets)))
    report.say(failed ? '\nSomething that matters is not working: the lines marked ✗ say what to do.' : '\nEverything that matters works.')
  }
  if (args.flags.has('report')) {
    const file = await writeReport(paths, io, found)
    io.err(`The report is in ${file}. It has no token in it; look it over before you share it.\n`)
  }
  return notSetUp ? EXIT.notSetUp : failed ? EXIT.failed : EXIT.ok
}

interface Found {
  readonly checks: DoctorCheck[]
  /** Values never to show: the token. */
  readonly secrets: string[]
}

function check(id: string, mark: Mark, headline: string, ...lines: readonly string[]): DoctorCheck {
  return { id, mark, headline, lines }
}

/** What runChecks takes besides the command line's choices. */
export interface CheckOptions {
  readonly question: boolean
  /** Read every file of DeepSeek Harness again against its list (checkDshInstall's deep check). */
  readonly deep?: boolean
  /** Which network file system a folder is on (networkFileSystemOf, by default): tests stand in for a network one. */
  readonly fileSystemOf?: (folder: string) => Promise<string | undefined>
}

/** What doctor says where there is no token: not said where Fieldbook was never connected (that line says it). */
const NO_TOKEN = 'This computer has no token for the server.'

/** The warning the data folder's own line gives (network-fs.ts): not repeated in the other checks' warnings. */
const NETWORK_FILE_SYSTEM = 'network-file-system'

/** Every check, in order; those that need what an earlier one could not find say so instead. */
export async function runChecks(io: Io, paths: FieldbookPaths, options: CheckOptions): Promise<Found> {
  const env = io.env
  const checks: DoctorCheck[] = []
  const secrets: string[] = []
  let install: InstallRecord | undefined
  try {
    install = await readInstall(paths.installJson)
  } catch (error) {
    checks.push(check('install', 'fail', messageOf(error).replace(/ Run fieldbook setup again\.$/, ''), 'Run fieldbook setup again: it writes install.json anew.'))
  }
  let config: FieldbookConfig | undefined
  let configError: string | undefined
  try {
    config = await loadConfig(paths.configJson)
  } catch (error) {
    configError = error instanceof ConfigError ? error.message : messageOf(error)
  }
  if (install === undefined && config === undefined && configError === undefined && checks.length === 0) {
    checks.push(check('not-set-up', 'fail', 'Fieldbook is not set up on this computer.', `Run ${BOOTSTRAP} from Fieldbook's release bundle, or fieldbook setup.`))
    return { checks, secrets }
  }

  const pin = await readOwnPin(coreSource(io.script).pinDir).catch(() => undefined)
  if (install !== undefined) checks.push(await installCheck(install, pin, options.deep === true))
  else if (checks.length === 0) {
    checks.push(check('install', 'fail', `Fieldbook is not installed here: ${tilde(paths.installJson, env)} is missing, so the privacy check and the sandbox cannot be checked.`, `Run ${BOOTSTRAP} from Fieldbook's release bundle, or fieldbook setup.`))
  }

  // Installed, and never connected (setup --install-only, the panel's Install): no config.json yet, which is no fault.
  const notConnected = install !== undefined && config === undefined && configError === undefined
  if (configError !== undefined) checks.push(check('config', 'fail', configError, 'Correct it, or run fieldbook setup again to write it anew.'))
  else if (notConnected) checks.push(check('connection', 'fail', 'Fieldbook is installed, and not connected to a server yet.', "Connect it to your Outcrop server: Connect in VS Code's Fieldbook panel, or fieldbook setup --server NAME --pair."))
  else if (config === undefined) checks.push(check('config', 'fail', `${tilde(paths.configJson, env)} is missing.`, 'Run fieldbook setup again.'))
  else {
    const network = config.options.commandsNetwork
    // A proxy setting this computer's sandbox cannot give: the agent uses the script that takes the network away.
    const unusable = unusableOf(install?.sandbox ?? null)
    const fallsBack = throughProxy(network) && unusable[network] !== undefined && unusable.ask === undefined
    checks.push(check('config', 'ok', `config.json is valid: server ${config.server.url}, ${fallsBack ? `"Commands and the network" says ${network}, which this computer's sandbox cannot give, so commands have no network ("Off")` : commandsNetworkWords(network)}`))
  }

  // The token and the server.
  let token: string | undefined
  let tokenProblem: DoctorCheck | undefined
  try {
    token = await readToken(paths.credentialsFile)
    if (token === undefined) tokenProblem = check('token', 'fail', NO_TOKEN, 'Give it one: fieldbook setup --token-file FILE.')
  } catch (error) {
    // A file others can read says how to put that right; any other, setup writes the token into anew.
    tokenProblem =
      error instanceof CredentialsError && error.code === 'readable-by-others'
        ? check('token', 'fail', error.message)
        : check('token', 'fail', messageOf(error), "Give it its token again: fieldbook setup --token-file FILE (setup writes dsh's credentials file anew).")
  }
  if (token !== undefined) secrets.push(token)
  // The token goes only to the server it was stored for (token-host.ts).
  if (token !== undefined && config !== undefined) {
    const fits = await tokenIsFor(paths, config.server.url, config.server.url)
    if (!fits.ok) {
      tokenProblem = check('token', 'fail', `This computer's token was stored for ${fits.storedFor ?? 'another server'}, and config.json names ${config.server.url}: Fieldbook does not send it there.`, `Give it that server's own token: fieldbook setup --server ${config.server.url} --token-file FILE.`)
      token = undefined
    }
  }
  // The server's own certificate authority, where config.json names one: the file, then HTTPS with it.
  let trust: ServerTrust | undefined
  let keptCa: ServerCa | undefined
  let caCheck: DoctorCheck | undefined
  // Who may read or change the authority's file, where it could not be checked on this system yet (Windows): a warning.
  let caAccess: DoctorCheck | undefined
  if (config?.server.caSha256 !== undefined) {
    const read = await readServerCa(paths.serverCa(config.server.caSha256), config.server.caSha256)
    if (read.ok) {
      trust = { origin: new URL(config.server.url).origin, ca: read.ca.pem }
      keptCa = read.ca
      if (read.accessNotChecked !== undefined) caAccess = check('server-ca-access', 'warn', read.accessNotChecked)
    }
    else caCheck = check('https', 'fail', read.problem.message.replace(/ Run fieldbook setup again:.*$/, ''), "Run fieldbook setup again: it fetches the server's certificate authority anew and asks you to compare its fingerprint with the console's.")
  }
  let health: OutcropHealth | undefined
  let status: OutcropStatus | null = null
  if (config !== undefined) {
    const server = await serverChecks(config.server.url, token, tokenProblem, trust, caCheck !== undefined, config.server.httpUrl)
    health = server.health
    status = server.status
    checks.push(...server.checks)
    checks.push(caCheck ?? httpsCheck(config, health, trust, keptCa))
    if (caAccess !== undefined) checks.push(caAccess)
    const web = webScopeCheck(config, status)
    if (web !== undefined) checks.push(web)
  } else if (tokenProblem !== undefined && !(notConnected && token === undefined && tokenProblem.headline === NO_TOKEN)) {
    checks.push(tokenProblem)
  }

  // The privacy check, as the agent would run it before a start.
  let plan: StartPlan | undefined
  if (install !== undefined && config !== undefined) {
    const planned = await lockdownCheck(io, paths)
    plan = planned.plan
    checks.push(planned.check)
  }

  // The sandbox, tried again; the sockets it hides, looked for again.
  if (install !== undefined) checks.push(...(await sandboxChecks(io, paths, install, config)))

  // The agent, and its checks while it runs.
  const agent = await agentStatus(paths).catch(() => undefined)
  checks.push(await agentCheck(paths, agent, plan))

  if (options.question) checks.push(await questionCheck(io, paths, agent, config, token, health, status))

  const proxies = proxyVariables(env)
  checks.push(
    proxies.length === 0
      ? check('proxy', 'ok', 'No proxy is set in your environment')
      : check('proxy', 'warn', `A proxy is set in your environment (${proxies.join(', ')}).`, 'The agent reaches the server directly, not through it; the commands the agent runs use the proxy.'),
  )
  const space = freeSpace(paths.dataDir)
  if (space !== undefined) {
    checks.push(
      space.bytes < SPACE_LOW
        ? check('space', 'warn', `Only ${sizeText(space.bytes)} is free in ${tilde(space.measured, env)}.`, 'Sessions and logs grow there; make room.')
        : check('space', 'ok', `${sizeText(space.bytes)} free in ${tilde(space.measured, env)}`),
    )
  }
  // The supervisor's own detection, as its status warns of it (network-fs.ts); and, where that cannot tell (FUSE, a file
  // system it does not know, one that does not answer), that it cannot.
  const where = tilde(paths.dataDir, env)
  const fileSystem: FileSystemKind = options.fileSystemOf === undefined ? await fileSystemOf(paths.dataDir) : await options.fileSystemOf(paths.dataDir).then((name) => (name === undefined ? { kind: 'local', name: 'a local file system' } : { kind: 'network', name }))
  if (fileSystem.kind === 'network') {
    const [shared] = await networkFileSystemFindings(paths.dataDir, async () => fileSystem.name)
    checks.push(check('data-folder', 'warn', shared?.message ?? `Fieldbook's data folder is on a network file system (${fileSystem.name}).`))
  } else if (fileSystem.kind === 'local') {
    checks.push(check('data-folder', 'ok', `Fieldbook's data folder is not on a network file system: it is on ${fileSystem.name} (${where})`))
  } else {
    checks.push(
      check(
        'data-folder',
        'warn',
        `Whether Fieldbook's data folder (${where}) is on a network file system could not be told: ${fileSystem.why}.`,
        'If it is, use this Fieldbook home from one computer at a time, or give each computer its own (FIELDBOOK_HOME, or XDG_DATA_HOME, on a local disk).',
      ),
    )
  }
  const platform = io.platform ?? process.platform
  const git = gitWords(await undoGitVersion(env, platform, io.undoGit), platform)
  checks.push(check('git', git.mark, git.headline, ...git.lines))
  if (install !== undefined && (platform === 'darwin' || platform === 'win32')) checks.push(reachCheck(install, platform))
  return { checks, secrets }
}

/**
 * Whether undo and attaching a file can reach files without a link on the way (the shared core's no-follow.ts): on
 * macOS and Windows through the system's own handle-relative calls, with koffi from Fieldbook's copy of dsh.
 */
function reachCheck(install: InstallRecord, platform: 'darwin' | 'win32'): DoctorCheck {
  const folder = koffiFolderOf(install.dsh.root)
  const problem = koffiProblem(folder, platform)
  const calls = platform === 'darwin' ? "macOS's folder-relative calls" : "Windows' handle-relative calls"
  if (problem === undefined) return check('undo-writes', 'ok', `Undo and attaching a file reach files through ${calls} (koffi, in Fieldbook's copy of DeepSeek Harness)`)
  return check(
    'undo-writes',
    'warn',
    `Undo and attaching a file are off: they need ${calls}, through koffi, and it cannot be loaded from ${folder} (${problem}).`,
    'Run fieldbook setup again: it installs DeepSeek Harness, and koffi with it, anew.',
  )
}

/** Node and dsh: there, the pinned versions, whole; the pin files the core was built with; and the guard plugin. */
async function installCheck(install: InstallRecord, pin: PinJson | undefined, deep: boolean): Promise<DoctorCheck> {
  const problems: string[] = []
  const fixes = new Set<string>()
  if (pin === undefined) {
    problems.push("The pin files beside this fieldbook command cannot be read, or are not the ones it was built with, so what is installed cannot be checked against them.")
    fixes.add(`Run ${BOOTSTRAP} from Fieldbook's release bundle again: it installs Fieldbook's core and its pin files anew.`)
  }
  if (pin !== undefined && install.node.version !== pin.node.version) {
    problems.push(`Node is ${install.node.version}, and this Fieldbook is pinned to ${pin.node.version}.`)
    fixes.add(`Run ${BOOTSTRAP} from this Fieldbook's release bundle again: it installs the Node it is pinned to.`)
  }
  const nodeDir = nodeDirOf(install.node.path)
  // Against the pin's SHA-256 of the list of Node's files: where the pin cannot be read, said above.
  const nodeProblems = pin === undefined ? [] : await checkNodeFiles(nodeDir, nodeFilesSha256(pin))
  if (nodeProblems !== undefined && nodeProblems.length > 0) {
    problems.push(`Fieldbook's copy of Node is not whole: ${nodeProblems.join(' ')}`)
    fixes.add(`Run ${BOOTSTRAP} from Fieldbook's release bundle again: it installs Node anew.`)
  }
  if (pin !== undefined && install.dsh.version !== pin.dsh.version) {
    problems.push(`DeepSeek Harness is ${install.dsh.version}, and this Fieldbook is pinned to ${pin.dsh.version}.`)
    fixes.add('Run fieldbook update: it installs the DeepSeek Harness this Fieldbook is pinned to.')
  }
  const dshProblems = await checkDshInstall(install.dsh.root, install.core.pin, install.dsh.version, process.platform, { deep }).catch((error: unknown) => [messageOf(error)])
  if (dshProblems.length > 0) {
    problems.push(`DeepSeek Harness is not whole: ${dshProblems.join(' ')}`)
    // update reads every file (as --deep does), so it finds what this found.
    fixes.add('Run fieldbook update: it installs it again.')
  }
  // The guard plugin dsh loads, exactly as built: the agent does not start without it (checkGuardPlugin).
  for (const finding of await checkGuardPlugin(install.core.guard)) {
    problems.push(finding.message.replace(/ Run fieldbook setup again\.$/, ''))
    fixes.add("Run fieldbook update: it installs Fieldbook's core, and its guard, again.")
  }
  if (problems.length > 0) return check('install', 'fail', 'The install is not as Fieldbook put it.', ...problems, ...fixes)
  const installed = `Fieldbook ${install.core.version ?? VERSION}, Node ${install.node.version}, DeepSeek Harness ${install.dsh.version}`
  if (nodeProblems === undefined) {
    return check('install', 'warn', `Installed as pinned: ${installed}. Whether Node is whole cannot be told: ${nodeDir} has no list of its files, which ${BOOTSTRAP} writes when it unpacks Node.`, `Run ${BOOTSTRAP} from Fieldbook's release bundle again: it unpacks Node anew, with the list.`)
  }
  return check('install', 'ok', `Installed as pinned, and whole${deep ? ' (every file of DeepSeek Harness read again)' : ''}: ${installed}`)
}

/**
 * HTTPS: with the server's own certificate authority (its file checked before), and that the server answered with
 * it; or, over plain HTTP, whether the server offers HTTPS to move to.
 */
function httpsCheck(config: FieldbookConfig, health: OutcropHealth | undefined, trust: ServerTrust | undefined, ca: ServerCa | undefined): DoctorCheck {
  const url = config.server.url
  if (trust !== undefined && ca !== undefined) {
    if (health === undefined) return check('https', 'warn', `Fieldbook keeps the server's own certificate authority (SHA-256 ${config.server.caSha256 ?? ''}), and whether the server answers over HTTPS with it could not be told (above).`)
    const limited = isLimitedTo(ca, new URL(url).hostname)
    return limited
      ? check('https', 'ok', `HTTPS with the server's own certificate authority (SHA-256 ${config.server.caSha256 ?? ''}), which Fieldbook's requests trust for ${new URL(url).host} alone`, trustNote(true))
      : check('https', 'warn', `HTTPS with the server's own certificate authority (SHA-256 ${config.server.caSha256 ?? ''}), which Fieldbook's requests trust for ${new URL(url).host} alone. ${UNLIMITED_NOTE}`, trustNote(false))
  }
  if (url.startsWith('https://')) return check('https', 'ok', "HTTPS, with a certificate this computer trusts")
  if (health?.https !== null && health?.https !== undefined) {
    return check('https', 'warn', 'The server offers HTTPS, and Fieldbook uses plain HTTP: the token and your prompts cross the network unencrypted, and a device on it could pose as the server.', `Run fieldbook setup to move to HTTPS (you compare the fingerprint of the server's certificate authority with the console's); fieldbook setup --server NAME --http keeps plain HTTP on purpose.`)
  }
  return check('https', 'warn', 'Plain HTTP: the server offers no HTTPS that Fieldbook knows of, so the token and your prompts cross the network unencrypted.')
}

/** What the panel's NO_SCOPE notice says too: pairing again with web search on asks the server for the web tools. */
export const WEB_SCOPE_FIX = "Pair this computer again with web search on, which asks the server for the web tools too: fieldbook setup --pair --web-search on. Or, in the Outcrop console, open Access, edit this computer's token and give it the web scope."

/** With web search on for the agent: whether the server says this computer's token may use the web tools. */
export function webScopeCheck(config: FieldbookConfig, status: OutcropStatus | null): DoctorCheck | undefined {
  if (config.options.webSearch !== true) return undefined
  const scopes = status?.you.token.scopes
  if (scopes === null || scopes === undefined) return undefined
  if (scopes.includes('web')) return check('web', 'ok', "Web search is on, and the server lets this computer's token use the web tools")
  return check('web', 'warn', "Web search is on, and the server says this computer's token may not use the web tools: sessions get none.", WEB_SCOPE_FIX)
}

/** /health, then the token against /v1/models, then the status for the preset and speeds. */
async function serverChecks(url: string, token: string | undefined, tokenProblem: DoctorCheck | undefined, trust: ServerTrust | undefined, caBroken = false, httpUrl?: string): Promise<{ checks: DoctorCheck[]; health: OutcropHealth | undefined; status: OutcropStatus | null }> {
  let health: OutcropHealth | undefined
  let serverCheck: DoctorCheck
  try {
    health = await getHealth(url, { timeoutMs: 10_000, trust })
    if (health.service !== 'strata') serverCheck = check('server', 'fail', `${url} answers, but not as an Outcrop server.`, 'Check the address in config.json, or run fieldbook setup --server NAME.')
    else serverCheck = check('server', health.status === 'ok' && health.loaded !== false ? 'ok' : 'warn', serverWords(url, health))
  } catch (error) {
    serverCheck =
      error instanceof OutcropError && error.code === 'certificate' && trust !== undefined
        ? check('server', 'fail', `The server's certificate authority changed: its certificate is not signed by the one Fieldbook keeps for it (${messageOf(error)}).`, changedCaFix(new URL(url).hostname, httpUrl))
        : error instanceof OutcropError && error.code === 'certificate' && caBroken
          ? check('server', 'fail', "The server's certificate cannot be checked: the certificate authority Fieldbook keeps for it is not as it should be (below).")
          : check('server', 'fail', `The server does not answer: ${messageOf(error)}`, 'Is it on, and is this computer on the same network? Its console shows whether Outcrop is running.')
  }
  if (health === undefined) return { checks: [tokenProblem ?? check('token', 'warn', "This computer's token could not be checked: the server does not answer."), serverCheck], health, status: null }
  let tokenCheck: DoctorCheck
  let status: OutcropStatus | null = null
  if (token === undefined) {
    tokenCheck = tokenProblem ?? check('token', 'fail', 'This computer has no token for the server.')
  } else {
    try {
      await checkToken(url, token, { timeoutMs: 15_000, trust })
      status = await getStatus(url, token, { health, timeoutMs: 10_000, trust }).catch(() => null)
      const name = status?.you.token.name
      const scopes = status?.you.token.scopes
      tokenCheck = check('token', 'ok', `The server accepts this computer's token${name === null || name === undefined ? '' : ` (it is called "${name}" there${scopes === null || scopes === undefined || scopes.length === 0 ? '' : `, and may use: ${scopes.join(', ')}`})`}`)
    } catch (error) {
      tokenCheck = check('token', 'fail', `The server does not take this computer's token: ${messageOf(error)}`, 'Give it a token that works: fieldbook setup --token-file FILE.')
    }
  }
  if (status !== null && serverCheck.mark !== 'fail') serverCheck = { ...serverCheck, headline: `${serverCheck.headline}${statusWords(status)}` }
  else if (serverCheck.mark !== 'fail' && token !== undefined && tokenCheck.mark === 'ok') serverCheck = { ...serverCheck, lines: [...serverCheck.lines, 'It does not offer its status for this computer, so its preset and speeds are not shown.'] }
  return { checks: [tokenCheck, serverCheck], health, status }
}

function serverWords(url: string, health: OutcropHealth): string {
  const facts = [health.gateway === null ? null : `gateway ${health.gateway}`, health.model === null ? null : `model ${health.model}`].filter((fact) => fact !== null).join(', ')
  const state = health.status === 'ok' && health.loaded !== false ? 'answers' : health.status === 'loading' ? 'is loading its model' : health.status === 'switching' ? 'is switching presets' : `says "${health.status ?? 'nothing'}"`
  return `The server ${state}: ${url}, Outcrop (${facts})${url.startsWith('https://') ? ', over HTTPS' : ', over plain HTTP'}`
}

/** The preset and the speeds the server has measured; a speed it has not measured yet (none, or 0) is left out, not said as 0. */
export function statusWords(status: OutcropStatus): string {
  const measured = (speed: number | null): number | null => (speed === null || Math.round(speed) <= 0 ? null : Math.round(speed))
  const reads = measured(status.speed.readsTokS)
  const writes = measured(status.speed.writesTokS)
  const preset = status.engine.preset === null ? '' : `; preset ${status.engine.preset}`
  const speeds =
    reads !== null && writes !== null ? `; it reads about ${reads} tokens a second and writes about ${writes}`
    : reads !== null ? `; it reads about ${reads} tokens a second (it has not measured how fast it writes yet)`
    : writes !== null ? `; it writes about ${writes} tokens a second (it has not measured how fast it reads yet)`
    : ''
  return `${preset}${speeds}`
}

/** The privacy check, without starting dsh: the plan the agent would start with, and the check of it. */
async function lockdownCheck(io: Io, paths: FieldbookPaths): Promise<{ plan: StartPlan | undefined; check: DoctorCheck }> {
  let plan: StartPlan
  try {
    const { dshRoot, nodePath } = overrides(io.env)
    plan = await planStart({ paths, appVersion: VERSION, env: io.env, dshRoot, nodePath })
  } catch (error) {
    const said = messageOf(error)
    // Most such messages end with what to do; one that does not gets setup's.
    return { plan: undefined, check: check('privacy', 'fail', `The privacy check could not run: ${said}`, ...(/Run fieldbook (setup|update)/.test(said) ? [] : ['Run fieldbook setup again: it writes what the check reads anew.'])) }
  }
  // A real 0700 folder of the person's, as the supervisor's own (run-folder.ts).
  await makeRunFolder(paths.runDir)
  const copy = join(paths.runDir, `dsh.patch.doctor-${process.pid}.yml`)
  try {
    await writePlanCopies(plan, copy)
    const checked = await checkPlan(paths, plan, copy)
    const warnings = checked.result.findings.filter((finding) => finding.warning === true && finding.code !== NETWORK_FILE_SYSTEM).map((finding) => `Worth a look: ${finding.message}`)
    if (checked.result.ok) return { plan, check: check('privacy', 'ok', "Nothing is configured to leave your network: the privacy check of DeepSeek Harness's configuration passed", ...warnings) }
    const failures = checked.result.findings.filter((finding) => finding.warning !== true).map((finding) => `- ${finding.message}`)
    return {
      plan,
      check: check('privacy', 'fail', checked.dumpFailed ? 'DeepSeek Harness could not read its configuration, so the privacy check could not run:' : "The privacy check failed, so Fieldbook would not start the agent:", ...failures, ...warnings),
    }
  } finally {
    await rm(copy, { force: true })
  }
}

/**
 * The sandbox tried again, against what install.json says; and the sockets it hides looked for again, kept in
 * install.json when they changed.
 */
async function sandboxChecks(io: Io, paths: FieldbookPaths, install: InstallRecord, config: FieldbookConfig | undefined): Promise<DoctorCheck[]> {
  // macOS: its own sandbox, tried with Fieldbook's profile and checked to be enforced.
  if (install.sandbox !== null && isSeatbeltRecord(install.sandbox)) return seatbeltChecks(paths, { ...install, sandbox: install.sandbox }, config)
  if (install.sandbox === null && (io.platform ?? process.platform) === 'darwin') return seatbeltChecks(paths, { ...install, sandbox: null }, config)
  // Windows: Fieldbook's accounts and runner, and the permissions and port they need.
  if ((install.sandbox !== null && isWindowsSandboxRecord(install.sandbox)) || (io.platform ?? process.platform) === 'win32') return windowsSandboxChecks(io, paths, install, config)
  // Longer than setup's search: doctor restarts nothing, and its list is what setup keeps when its own runs out of time.
  const found = await checkSandbox({ paths, env: io.env, socketRoots: overrides(io.env).socketRoots, socketTimeMs: LONG_SOCKET_SEARCH_MS })
  const words = describeSandbox(found, installCommand(osRelease(), 'bubblewrap'))
  const checks: DoctorCheck[] = []
  if (install.sandbox === null) {
    if (found.kind === 'works') {
      checks.push(check('sandbox', 'warn', `The sandbox works now, and Fieldbook does not use it yet${found.version === undefined ? '' : ` (bubblewrap ${found.version})`}.`, 'Run fieldbook setup again to use it: commands then reach the network only through Fieldbook\'s proxy, which asks you for each site.'))
    } else {
      const setting = config !== undefined && config.options.commandsNetwork !== 'allow' ? ['config.json says commands reach the network only as "Commands and the network" allows, but without the sandbox nothing keeps them off it.'] : []
      checks.push(check('sandbox', 'warn', words.headline, ...words.lines, ...setting))
    }
    return checks
  }
  // install.json says the script is in use: it must still work, with the setting config.json has.
  const setting = config?.options.commandsNetwork ?? 'per-site'
  const recordedUsable = install.sandbox.unusable?.[setting] === undefined
  const usableNow = found.kind === 'works' && found.unusable[setting] === undefined
  // The proxy's settings fall back to the script that takes the network away (sandboxRunnerFor) where the proxy does
  // not work: commands then run, with no network.
  if (recordedUsable && !usableNow && throughProxy(setting) && found.kind === 'works' && found.unusable.ask === undefined) {
    checks.push(
      check('sandbox', 'warn', `Fieldbook's proxy worked in the sandbox when setup ran, and does not now: ${found.unusable[setting] ?? ''}`, 'Commands still run in the sandbox, with no network at all, from the next start of the agent. Run fieldbook setup again: it says what works here.'),
    )
    return checks
  }
  if (recordedUsable && !usableNow) {
    checks.push(
      check('sandbox', 'fail', `The sandbox worked when setup ran, and does not now: ${found.kind === 'works' ? (found.unusable[setting] ?? '') : words.headline}`, 'Every command the agent runs would fail. Run fieldbook setup again: it uses what works here.'),
    )
    return checks
  }
  checks.push(check('sandbox', words.ok ? 'ok' : 'warn', words.headline, ...words.lines))
  if (found.kind === 'works') {
    const before = [...install.sandbox.extraSockets].sort()
    // A search that ran out of time drops nothing it did not see (socketsToKeep).
    const now = socketsToKeep(before, { sockets: found.extraSockets, complete: found.socketsComplete })
    if (before.join('\n') !== now.join('\n')) {
      const added = now.filter((socket) => !before.includes(socket))
      const gone = before.filter((socket) => !now.includes(socket))
      await writeInstall(paths.installJson, { ...install, sandbox: { ...install.sandbox, extraSockets: now } })
      // The sandbox script reads the list at each command's start: the running agent hides them from its next command.
      const dropped = await writeSocketsFile(paths, now)
      checks.push(
        check(
          'sockets',
          'warn',
          'The sockets the sandbox hides from commands have changed; install.json has the new list.',
          ...added.map((socket) => `Now hidden: ${socket}`),
          ...gone.map((socket) => `No longer there: ${socket}`),
          ...dropped.map((socket) => `Left out, not being a path on one line: ${JSON.stringify(socket)}`),
          "The agent's next command is kept from them already: the sandbox reads the list when each command starts.",
        ),
      )
    }
    if (found.socketsStopped === 'time') checks.push(check('sockets', 'warn', 'The search for sockets that commands could reach ran out of time, so some folders were not looked in.'))
  }
  return checks
}

/**
 * macOS: Fieldbook's profile tried again, with the setting config.json has (and "Off"), and checked to be enforced (a
 * write outside the project, a read of Fieldbook's files and a connection the setting does not allow, each refused:
 * checkSeatbelt), against what install.json says. Nothing to look for: the profile reaches no socket.
 */
async function seatbeltChecks(paths: FieldbookPaths, install: InstallRecord & { readonly sandbox: SeatbeltRecord | null }, config: FieldbookConfig | undefined): Promise<DoctorCheck[]> {
  const setting = config?.options.commandsNetwork ?? 'per-site'
  const found = await checkSeatbelt({ paths, nodePath: install.node.path, settings: [...new Set<CommandsNetwork>([setting, 'ask'])] })
  const words = describeSeatbelt(found)
  if (install.sandbox === null) {
    if (found.kind === 'works') return [check('sandbox', 'warn', "macOS's sandbox works now, and Fieldbook does not use it yet.", 'Run fieldbook setup again to use it: commands then reach the network only through Fieldbook\'s proxy, which asks you for each site.')]
    const network = config !== undefined && config.options.commandsNetwork !== 'allow' ? ['config.json says commands reach the network only as "Commands and the network" allows, but without the sandbox nothing keeps them off it.'] : []
    return [check('sandbox', 'warn', words.headline, ...words.lines, ...network)]
  }
  const recordedUsable = install.sandbox.unusable?.[setting] === undefined
  const usableNow = found.kind === 'works' && found.unusable[setting] === undefined
  if (recordedUsable && !usableNow && throughProxy(setting) && found.kind === 'works' && found.unusable.ask === undefined) {
    return [check('sandbox', 'warn', `Fieldbook's proxy worked in the sandbox when setup ran, and does not now: ${found.unusable[setting] ?? ''}`, 'Commands still run in the sandbox, with no network at all, from the next start of the agent. Run fieldbook setup again: it says what works here.')]
  }
  if (recordedUsable && !usableNow) {
    return [check('sandbox', 'fail', `The sandbox worked when setup ran, and does not now: ${found.kind === 'works' ? (found.unusable[setting] ?? '') : words.headline}`, 'Every command the agent runs would fail, or run with less protection than Fieldbook says. Run fieldbook setup again: it uses what works here.')]
  }
  return [check('sandbox', words.ok ? 'ok' : 'warn', words.headline, ...words.lines)]
}

/**
 * Windows: the sandbox as install.json records it, against the computer now: set up for this person (setup's record in
 * the registry), the accounts' group still the one the folders were granted to, the passwords kept for the person, the
 * runner as built; the folders' permissions as the supervisor last left them (failed or not looked through), the tool
 * folders in the person's profile that commands cannot read (D8), and the proxy's port. Without the sandbox, why.
 */
async function windowsSandboxChecks(io: Io, paths: FieldbookPaths, install: InstallRecord, config: FieldbookConfig | undefined): Promise<DoctorCheck[]> {
  const env = io.env
  const run = io.runProgram ?? runProgram
  const systemRoot = env['SystemRoot'] !== undefined && /^[A-Za-z]:\\/.test(env['SystemRoot']) ? env['SystemRoot'] : 'C:\\Windows'
  const sandbox = install.sandbox !== null && isWindowsSandboxRecord(install.sandbox) ? install.sandbox : undefined
  if (sandbox === undefined) {
    const network = config !== undefined && config.options.commandsNetwork !== 'allow' ? ['Without it, nothing keeps the commands off the network, nor from reading your files.'] : []
    return [check('sandbox', 'warn', `Fieldbook's sandbox is not set up: ${install.sandboxProblem?.message ?? 'setup did not set it up'}.`, 'Run fieldbook setup again: it sets it up, with one administrator prompt, where this computer and sign-in allow it.', ...network)]
  }
  const checks: DoctorCheck[] = []
  const problems: string[] = []
  const registry = await readSandboxRegistry(run, systemRoot)
  let personSid: string | undefined
  let groupSid: string | undefined
  try {
    personSid = currentUserSid(sandbox.koffi)
    groupSid = localGroupSid(sandbox.koffi, WINDOWS_SANDBOX_GROUP)
    // Both accounts, as setup's record has them: one removed by hand, or made anew, is gone or has another SID.
    for (const name of [WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_NET_ACCOUNT]) {
      const sid = localAccountSid(sandbox.koffi, name)
      if (sid === undefined) problems.push(`the account ${name} is gone`)
      else if (registry !== undefined && registry.accountSids.length > 0 && !registry.accountSids.includes(sid)) problems.push(`the account ${name} was made anew since setup`)
    }
  } catch (error) {
    problems.push(`Windows' calls (koffi) could not be made, or the group ${WINDOWS_SANDBOX_GROUP} is gone: ${messageOf(error)}`)
  }
  if (registry === undefined) problems.push("setup's record of the sandbox (HKLM\\SOFTWARE\\Fieldbook\\Sandbox) is gone: the accounts were removed")
  else if (personSid !== undefined && registry.personSid !== undefined && registry.personSid !== personSid) problems.push('the sandbox is set up for another account on this computer now')
  if (groupSid !== undefined && groupSid !== sandbox.groupSid) problems.push(`the group ${WINDOWS_SANDBOX_GROUP} was made anew since setup gave it your folders`)
  const accounts = windowsSandboxAccounts(paths.configDir)
  for (const account of [accounts.offline, accounts.online]) if (!existsSync(account.passwordFile)) problems.push(`the password of ${account.name} kept for you (${tilde(account.passwordFile, env)}) is missing`)
  const runnerText = await readFile(sandbox.windowsRunner, 'utf8').catch(() => undefined)
  if (runnerText !== WINDOWS_RUNNER_SOURCE) problems.push(`Fieldbook's sandbox runner (${tilde(sandbox.windowsRunner, env)}) is ${runnerText === undefined ? 'missing' : 'not the one this Fieldbook was built with'}`)
  if (problems.length > 0) {
    checks.push(check('sandbox', 'fail', `Fieldbook's sandbox is not as setup left it: ${problems.join('; ')}.`, "The agent's commands fail until it is. Run fieldbook setup again: it sets it up anew (one administrator prompt)."))
  } else {
    checks.push(check('sandbox', 'ok', `Fieldbook's sandbox is set up: commands run as ${WINDOWS_SANDBOX_ACCOUNT} (or ${WINDOWS_SANDBOX_NET_ACCOUNT} when they may use the network), write only in their session's folder, and reach the network only through Fieldbook's proxy${registry?.proxyPort === undefined ? '' : ` (127.0.0.1 port ${String(registry.proxyPort)})`}`))
  }
  // One command through the runner, as the agent's run (WINDOWS-W1d: everything above can be right while none can).
  if (problems.length === 0) checks.push(await windowsRunnerRunCheck(io, paths, install, sandbox))
  if (registry !== undefined && registry.proxyPort === undefined) checks.push(check('proxy-port', 'warn', PROXY_PORT_UNKNOWN))
  // The folders' permissions, as the supervisor left them: failed ones refuse commands.
  const record = await readAccessRecord(accessRecordFile(paths.stateDir))
  const failed: string[] = []
  for (const project of record.projects) {
    const marker = await readFile(join(accessMarkersDir(paths.stateDir), projectMarkerName(project.real)), 'utf8').catch(() => '')
    if (marker.startsWith('failed')) failed.push(`${project.real}: ${marker.slice('failed'.length).trim()}`)
  }
  if (failed.length > 0) checks.push(check('windows-access', 'warn', `The sandbox's permissions on ${failed.length === 1 ? 'a folder' : `${failed.length} folders`} could not be set, so commands do not run there:`, ...failed.slice(0, 5)))
  else if (record.projects.length > 0) checks.push(check('windows-access', 'ok', `The sandbox's permissions are set on ${record.projects.length === 1 ? 'the folder' : `the ${record.projects.length} folders`} sessions ran in`))
  // Commands that started before their folder's permissions were last renewed, still running: a note.
  const older = await windowsOlderCommandsCheck(io, paths, record)
  if (older !== undefined) checks.push(older)
  const overCap = windowsTooManyInnerCheck(record)
  if (overCap !== undefined) checks.push(overCap)
  // D8: tools in the person's profile, which the accounts cannot read.
  const home = env['USERPROFILE']
  if (home !== undefined && /^[A-Za-z]:\\/.test(home)) {
    const folders = profileToolFolders(env['PATH'] ?? env['Path'] ?? '', home, [paths.dataDir, dirname(paths.binLink)]).map((entry) => entry.entry)
    if (folders.length > 0) checks.push(check('tool-folders', 'warn', toolFoldersMessage(folders)))
  }
  return checks
}

/**
 * Doctor's note (`info`: nothing wrong) of commands that started before their folder's permissions were last renewed
 * and still run (their generation held on the folder, project-access.ts): which folder, how many, what they are, that
 * what was moved out of the folder can still be written through them (by them, and by later commands that change what
 * they run or reload), and how to stop them. Read as the
 * supervisor reads them (a run file that cannot be deleted runs), so it is said with no agent running too.
 * @returns the check, or `undefined` where none runs.
 */
export async function windowsOlderCommandsCheck(io: Io, paths: FieldbookPaths, record: AccessRecord): Promise<DoctorCheck | undefined> {
  const older: string[] = []
  for (const project of record.projects) {
    const running = await (io.windowsRunningCommands ?? runningCommands)(accessMarkersDir(paths.stateDir), project.real)
    if (running === 'unknown') continue
    const earlier = running.filter((command) => command.generation !== undefined && command.generation !== project.generation)
    if (earlier.length > 0) older.push(windowsOlderCommandsMessage(project.real, earlier, { doctor: true, generations: (project.held ?? []).length }))
  }
  if (older.length === 0) return undefined
  return older.length === 1 ? check('windows-older-commands', 'info', older[0] ?? '') : check('windows-older-commands', 'info', `In ${String(older.length)} folders, commands that started before the folder's permissions were last renewed are still running:`, ...older.slice(0, 5))
}

/**
 * Doctor's warning where, at a folder's last new permissions, more than MAX_INNER_RECORDS of the person's own things
 * had permissions of their own that let others' commands write them (left as they were): from the record, so said with
 * no agent running too.
 */
export function windowsTooManyInnerCheck(record: AccessRecord): DoctorCheck | undefined {
  const tooMany = record.projects.filter((project) => project.tooManyInner === true).map((project) => project.real)
  if (tooMany.length === 0) return undefined
  return check('windows-access-inner', 'warn', `In ${tooMany.length === 1 ? tooMany[0] ?? '' : `${String(tooMany.length)} folders`}, more than ${String(MAX_INNER_RECORDS)} of your files and folders have permissions of their own that let others' commands write them; Fieldbook left them as they are. The agent's commands still run there, and those files can be written by its commands of other folders. Change their permissions (let them inherit from their folder), and Fieldbook looks at them again at the folder's next new permissions.`, ...(tooMany.length === 1 ? [] : tooMany.slice(0, 5)))
}

/**
 * One harmless command through the installed runner (shared's checkWindowsRunner: read-only, in the runner's own
 * folder, as the account without network, at most 75 s): ok with how long it took, or the runner's own words.
 */
export async function windowsRunnerRunCheck(io: Io, paths: FieldbookPaths, install: InstallRecord, sandbox: { windowsRunner: string; koffi: string }): Promise<DoctorCheck> {
  const options = windowsRunnerCheckOptions({ configDir: paths.configDir, nodePath: install.node.path, windowsRunner: sandbox.windowsRunner, koffi: sandbox.koffi })
  const result = await (io.windowsRunnerCheck ?? checkWindowsRunner)(options)
  if (result.ok) return check('sandbox-run', 'ok', `A command ran through the sandbox as ${WINDOWS_SANDBOX_ACCOUNT} (${String(result.ms)} ms)`)
  return check('sandbox-run', 'fail', `A command could not run through Fieldbook's sandbox: ${result.message}`, "The agent's commands fail the same way. If this persists, run fieldbook setup again, and send this message to whoever looks after Fieldbook here.")
}

/** What doctor says where setup's record has no port for the proxy. */
const PROXY_PORT_UNKNOWN = "Setup's record of the sandbox has no port for Fieldbook's network proxy, so commands have no network through it. Run fieldbook setup again."

/** The agent: not running is fine; running, its own checks; failed, why. */
async function agentCheck(paths: FieldbookPaths, status: AgentStatus | undefined, plan: StartPlan | undefined): Promise<DoctorCheck> {
  if (status === undefined) {
    const stopped = await readStoppedOnPurpose(paths)
    if (stopped !== undefined) {
      return check('agent', 'ok', `The agent is stopped (${stopped.by}): VS Code windows do not start it by themselves; Start the agent there, fieldbook agent start or fieldbook run starts it`)
    }
    return check('agent', 'ok', 'The agent is not running; it starts when VS Code or fieldbook run needs it')
  }
  const warnings = status.warnings.filter((warning) => warning.code !== NETWORK_FILE_SYSTEM).map((warning) => `Worth a look: ${warning.message}`)
  switch (status.state) {
    case 'failed':
      return check('agent', 'fail', `The agent is not running: ${status.lastError?.message ?? 'it could not start.'}`, ...(status.lastError?.findings ?? []).map((finding) => `- ${finding.message}`), `Its log is ${paths.agentLog}.`)
    case 'starting':
    case 'restarting':
    case 'stopping':
      return check('agent', 'warn', `The agent is ${status.state}; run fieldbook doctor again in a moment.`, ...warnings)
    case 'ready':
      break
  }
  const lines: string[] = [...warnings]
  if (plan !== undefined && status.configHash !== plan.configHash) {
    lines.push('It runs with the configuration from before the last change; it picks up the new one when it starts again: fieldbook agent stop, when no session is running.')
  }
  const connection = await findAgent(paths, { client: 'doctor', lease: 'none' }).catch(() => undefined)
  if (connection === undefined) return check('agent', 'warn', 'The agent is running, and could not be asked for its checks.', ...lines)
  let gateway: GatewayClient | undefined
  try {
    gateway = await GatewayClient.signIn(connection.launchUrl, { timeoutMs: 15_000 })
    const verdict = await verifyRunningDsh(gateway, () => '', { providerBaseUrl: plan?.providerBaseUrl ?? '' })
    const findings = verdict.findings.filter((finding) => plan !== undefined || finding.code !== 'provider-base-url')
    if (findings.some((finding) => finding.warning !== true)) {
      return check('agent', 'fail', 'The agent is running, and a check of it failed:', ...findings.map((finding) => `- ${finding.message}`), 'Stop it: fieldbook agent stop. Its next start runs every check again.', ...lines)
    }
    const sessions = status.sessionsRunning === null ? '' : status.sessionsRunning === 0 ? '; no session is running' : `; ${status.sessionsRunning === 1 ? '1 session is' : `${status.sessionsRunning} sessions are`} running`
    return check('agent', 'ok', `The agent is running (DeepSeek Harness ${status.versions.dsh ?? '?'})${sessions}, and its checks pass`, ...lines)
  } catch (error) {
    return check('agent', 'warn', `The agent is running, and could not be asked for its checks: ${messageOf(error)}`, ...lines)
  } finally {
    gateway?.close()
    await connection.dispose()
  }
}

/** --question: one question through the agent, never while a session of this computer runs. */
async function questionCheck(
  io: Io,
  paths: FieldbookPaths,
  status: AgentStatus | undefined,
  config: FieldbookConfig | undefined,
  token: string | undefined,
  health: OutcropHealth | undefined,
  serverStatus: OutcropStatus | null,
): Promise<DoctorCheck> {
  if (config === undefined || token === undefined || health === undefined) return check('question', 'warn', 'The test question was not asked: the server or the token is not working (above).')
  if (status?.state === 'ready' && status.sessionsRunning !== 0) {
    return check('question', 'warn', "The test question was not asked: a session is running on this computer, and the question would push its conversation out of the server's memory.")
  }
  try {
    const agent = await findOrStartAgent(paths, { supervisor: { command: process.execPath, args: [io.script, 'agent', 'serve'], env: io.env }, client: 'doctor' })
    try {
      const answered = await askFirstQuestion(agent, paths)
      const preset = serverStatus?.engine.preset
      return check('question', 'ok', `A test question was answered in ${answered.seconds} s${preset === null || preset === undefined ? '' : ` (preset ${preset})`}`)
    } finally {
      await agent.dispose()
    }
  } catch (error) {
    return check('question', 'fail', `The test question was not answered: ${messageOf(error)}`, 'Is the server busy, or switching presets? Its console shows what it is doing.')
  }
}

/** --report: the same checks, and what they ran on, in a file in the state folder, with the token taken out. */
async function writeReport(paths: FieldbookPaths, io: Io, found: Found): Promise<string> {
  const platform = io.platform ?? process.platform
  const lines = [
    `Fieldbook doctor ${VERSION}, ${new Date().toISOString()}`,
    `System: ${systemName(platform, osRelease(), io.macosVersion)} on ${architectureName(process.arch)}${platform === 'darwin' || platform === 'win32' ? '' : `, glibc ${glibcVersion() ?? 'none'}`}; Node ${process.versions.node}`,
    `Folders: data ${paths.dataDir}, config ${paths.configDir}, state ${paths.stateDir}, cache ${paths.cacheDir}, run ${paths.runDir}`,
    '',
    // Each line as the terminal shows it: no character a viewer would act on (a command's words come from the agent).
    ...found.checks.flatMap((entry) => [`${entry.mark === 'ok' ? '✓' : entry.mark === 'warn' ? '!' : entry.mark === 'info' ? 'i' : '✗'} ${safeText(entry.headline)}`, ...entry.lines.map((line) => `    ${safeText(line)}`)]),
    '',
  ]
  const file = join(paths.stateDir, `doctor-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`)
  await writeFileAtomic(file, redacted(lines.join('\n'), found.secrets), { mode: 0o600, dirMode: 0o700 })
  return tilde(file, io.env)
}

function messageOf(error: unknown): string {
  return error instanceof OutcropError || error instanceof Error ? error.message : String(error)
}
