// What the agent is started with, and the checks of it before a start, in one place: the supervisor starts dsh from
// a plan and checks it before every start (supervisor.ts); setup and `fieldbook doctor` make the same plan and run the
// same checks without starting dsh (checkPlan). So what they check is what the agent would run.
//
// A plan comes from install.json (or the options), config.json and the installed pin files. config.json is the source
// of truth: the patch is generated from it here, whatever the patch file on disk holds. Every step of the checks has a
// deadline (STEPS, deadline.ts), and every file they read is read only as a plain file (plain-file.ts).
import { execFile } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import { loadConfig } from '../config.ts'
import type { FieldbookConfig } from '../config.ts'
import { ACCESS_NOT_CHECKED } from '../file-access.ts'
import { checkGuardCopy, checkGuardPlugin, guardCopyIn, writeGuardCopy } from '../guard.ts'
import { checkDump, checkHomeFiles, checkProfileBundles, PROFILE_FILE_LIMIT } from '../lockdown.ts'
import { checkModuleFolders } from '../modules.ts'
import type { ModuleFolderInput } from '../modules.ts'
import { generatePatch } from '../patch.ts'
import { PROVIDER_ID } from '../rows.ts'
import type { FieldbookPaths } from '../paths.ts'
import { NotPlainFileError, readPlainFile } from '../plain-file.ts'
import { redactedTail, redactSecrets } from '../redact.ts'
import { readServerCa } from '../server-ca.ts'
import type { SandboxRunner } from '../rows.ts'
import { isSeatbeltRunner } from '../seatbelt-runner.ts'
import { isWindowsRunner } from '../windows/runner.ts'
import { windowsSecurityFrom } from '../windows/acl-native.ts'
import { useWindowsSecurity, windowsSecurityReader } from '../file-access.ts'
import { useWindowsProcessesOf } from './windows-processes.ts'
import { koffiFolderOf } from '../held/koffi.ts'
import { DeadlineError, withDeadline } from './deadline.ts'
import { providerBaseUrl, runDump } from './dsh.ts'
import type { CheckResult, DshProgram } from './dsh.ts'
import type { CheckFinding, EnvironmentReport } from './files.ts'
import { checkSocketsFile, extraSocketsOf, readInstall, readPinFiles, resolveDshLauncher, sandboxRunnerFor, writeSocketsFile } from './install.ts'
import type { InstallRecord, PinFiles } from './install.ts'
import { agentConfigHash, agentsHomeFor, dshDumpCommand, dshEnvironment, dshWebCommand } from './launch.ts'
import type { AgentsHome } from './launch.ts'
import { networkFileSystemFindings } from './network-fs.ts'
import { NotSetUp } from './prepare-failure.ts'
import { makeRunFolder, runFolderFindings } from './run-folder.ts'
import { checkStartPatch, writeStartPatch } from './start-patch.ts'

/** Fieldbook is not set up: install.json or config.json is missing. Setup is the remedy (prepare-failure.ts). */
export { NotSetUp as NotSetUpError } from './prepare-failure.ts'

export interface PlanOptions {
  readonly paths: FieldbookPaths
  /** Fieldbook's version: it goes into the patch (the server's Requests page names it). */
  readonly appVersion: string
  /** The environment dsh's is made from: that of whoever starts the agent. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** The folder dsh is installed in, instead of install.json's. */
  readonly dshRoot?: string | undefined
  /** The `node` that runs dsh, instead of install.json's. */
  readonly nodePath?: string | undefined
  /** The folder with the pin files, instead of install.json's. */
  readonly pinDir?: string | undefined
  /** Fieldbook's guard plugin, instead of install.json's. */
  readonly guardPlugin?: string | undefined
}

/** Everything a start of dsh is made from. */
export interface StartPlan {
  readonly appVersion: string
  readonly config: FieldbookConfig
  readonly pin: PinFiles
  /** The patch generated from config.json, exactly as dsh is to read it. */
  readonly patch: string
  /**
   * dsh's copy of Fieldbook's guard plugin for a start, in the runtime folder, which the patch names: written from the
   * module built in (writePlanCopies), and checked with the copy of the patch (guard.ts).
   */
  readonly guardPlugin: string
  /** The guard plugin as installed with the core (install.json's core.guard): checked against the digest built in. */
  readonly guardSource: string
  /** The sockets the sandbox script hides besides its own (install.json's), from the file it reads (socketsFileOf). */
  readonly sockets: readonly string[]
  /** What the sandbox script the patch carries is made for; `undefined` where dsh's own sandbox is used. */
  readonly sandbox: SandboxRunner | undefined
  /** Where the running dsh must send prompts: the patch's address for Outcrop. */
  readonly providerBaseUrl: string
  /** Where Node would look for a module dsh's install leaves out: checkModuleFolders. */
  readonly modules: ModuleFolderInput
  /** The agents' home dsh is given (DSH_AGENTS_HOME): Fieldbook's own, or the person's ~/.agents (useAgentsHome). */
  readonly agentsHome: AgentsHome
  /**
   * The server's own certificate authority dsh is given, where config.json names one: its file, and the fingerprint
   * config.json names, which the checks hold the file to (checkPlanCopy), and the guard again inside dsh, which the
   * patch gives both (rows.ts, serverCaFile).
   */
  readonly serverCa: { readonly file: string; readonly sha256: string } | undefined
  readonly dshVersion: string
  readonly nodeVersion: string
  /** The fingerprint of all of it (agentConfigHash): a running agent with another one runs something older. */
  readonly configHash: string
  /** What dsh's environment left out of the starter's, and the proxies it kept. */
  readonly environment: EnvironmentReport
  /** install.json, where there is one. */
  readonly install: InstallRecord | undefined
  readonly nodePath: string
  /** dsh's launcher, in its install. */
  readonly launcher: string
  /** The folder dsh starts in (the runtime folder), and its environment. */
  readonly cwd: string
  readonly dshEnv: Readonly<Record<string, string>>
}

/**
 * The steps of the checks that have no deadline of their own, and theirs: a step that does not finish in time is a
 * failed check that names it (DeadlineError). Each takes milliseconds at most; the dump, which runs dsh, has DUMP_MS.
 */
export const STEPS = {
  prepare: { step: "reading Fieldbook's configuration and what is installed (config.json, install.json, the pin files)", ms: 30_000 },
  fingerprint: { step: "looking at what is in dsh's home", ms: 10_000 },
  files: { step: "the check of the files in dsh's home, its profile and the module folders", ms: 10_000 },
  copy: { step: "the check of dsh's copy of the patch and of Fieldbook's guard", ms: 10_000 },
} as const

/** How long dsh's configuration dump may take. */
export const DUMP_MS = 60_000

/**
 * Work out a start: what is installed, config.json, the pin files (checked against the digest built into Fieldbook),
 * the guard plugin, the sandbox script's options with config.json's setting of the network, the patch, dsh's
 * environment and the agents' home it is given. Nothing is written.
 * @throws NotSetUpError when Fieldbook is not set up; PinFilesError when the pin files are not the ones built in;
 * InstallError or ConfigError when a file cannot be used.
 */
export async function planStart(options: PlanOptions): Promise<StartPlan> {
  const { paths, appVersion, env } = options
  const install = await readInstall(paths.installJson)
  const dshRoot = options.dshRoot ?? install?.dsh.root
  const nodePath = options.nodePath ?? install?.node.path
  const pinDir = options.pinDir ?? install?.core.pin
  const guardSource = options.guardPlugin ?? install?.core.guard
  if (dshRoot === undefined || nodePath === undefined || pinDir === undefined || guardSource === undefined) {
    throw new NotSetUp('DeepSeek Harness is not installed for Fieldbook yet. Run fieldbook setup.')
  }
  // Windows: who may reach Fieldbook's files is read through koffi in this dsh, from now on (file-access.ts).
  if (process.platform === 'win32') {
    useWindowsSecurityOf(dshRoot)
    useWindowsProcessesOf(dshRoot)
  }
  const { launcher, version } = await resolveDshLauncher(dshRoot)
  const nodeVersion = nodePath === process.execPath ? process.versions.node : (install?.node.version ?? (await nodeVersionOf(nodePath)))
  const config = await loadConfig(paths.configJson)
  if (config === undefined) throw new NotSetUp(`Fieldbook is not set up: ${paths.configJson} does not exist. Run fieldbook setup.`)
  const pin = await readPinFiles(pinDir)
  // The home folder, for the sockets Docker Desktop keeps there: as this environment has it.
  const homeVariable = process.platform === 'win32' ? env['USERPROFILE'] : env['HOME']
  const home = homeVariable !== undefined && isAbsolute(homeVariable) ? homeVariable : undefined
  const sandbox = sandboxRunnerFor(paths, install?.sandbox ?? null, config.options.commandsNetwork, home, nodePath)
  // dsh loads the guard from a copy of its own in the data folder, never from where it is installed.
  const guardPlugin = guardCopyIn(paths.dataDir)
  const serverCa = config.server.caSha256 === undefined ? undefined : { file: paths.serverCa(config.server.caSha256), sha256: config.server.caSha256 }
  // The guard's row names the authority, and the guard gives it to dsh's process alone: nothing in its environment.
  const patchOptions = { appVersion, sandboxRunner: sandbox, guardPlugin, serverCaFile: serverCa?.file }
  const patch = generatePatch(config, patchOptions)
  const homes = { dshHome: paths.dshHome, agentsHome: paths.agentsHome, useAgentsHome: config.options.useAgentsHome }
  // The fingerprint the file has now, for the plan's own: a file that is not the one config.json names fails the checks.
  // (A file whose access could not be checked, on Windows, is warned of by the checks too: serverCaFindings.)
  const caNow = serverCa === undefined ? undefined : await readServerCa(serverCa.file, serverCa.sha256)
  const serverCaSha256 = caNow === undefined ? undefined : caNow.ok ? caNow.ca.sha256 : `not-as-named:${caNow.problem.code}`
  const { env: dshEnv, removed, proxies } = dshEnvironment(env, { ...homes, serverUrl: config.server.url })
  return {
    appVersion,
    config,
    pin,
    patch,
    guardPlugin,
    guardSource,
    sockets: extraSocketsOf(install?.sandbox ?? null),
    sandbox,
    providerBaseUrl: providerBaseUrl(config, patchOptions),
    modules: { dshRoot, nodePath, home, optionalModules: pin.optionalModules },
    agentsHome: agentsHomeFor(env, homes),
    serverCa,
    dshVersion: version,
    nodeVersion,
    configHash: agentConfigHash({ config, dshVersion: version, nodeVersion, patch, serverCaSha256 }),
    environment: { removed, proxies },
    install,
    nodePath,
    launcher,
    cwd: paths.runDir,
    dshEnv,
  }
}

/** `dsh web` for a plan, given its copy of the patch. */
export function webProgram(plan: StartPlan, patchFile: string): DshProgram {
  return { ...dshWebCommand(commandOf(plan, patchFile)), cwd: plan.cwd, env: plan.dshEnv }
}

/** `dsh web --dump-config` for a plan, given its copy of the patch: it starts nothing. */
export function dumpProgram(plan: StartPlan, patchFile: string): DshProgram {
  return { ...dshDumpCommand(commandOf(plan, patchFile)), cwd: plan.cwd, env: plan.dshEnv }
}

function commandOf(plan: StartPlan, patchFile: string): Parameters<typeof dshWebCommand>[0] {
  return { nodePath: plan.nodePath, launcher: plan.launcher, patchFile, serverUrl: plan.config.server.url }
}

/** What the checks of files take besides the plan. */
export interface PlanCheckOptions {
  /** Which network file system a folder is on (networkFileSystemOf, by default): tests stand in for a network one. */
  readonly fileSystemOf?: ((folder: string) => Promise<string | undefined>) | undefined
}

/**
 * The checks of files before a start: in dsh's home, those that would change dsh without showing in its dump; the
 * bundles and packages its profile names (once dsh has made its profile); the folders Node would look in for a module
 * dsh's install leaves out; and, a warning only, a data folder on a network file system (network-fs.ts). Within a
 * deadline; a check that could not be made is a check that failed. A warning does not fail it: a check that passes
 * hands its warnings on, and a failure's findings keep them.
 */
export async function checkPlanFiles(paths: FieldbookPaths, plan: StartPlan, options: PlanCheckOptions = {}): Promise<CheckResult> {
  try {
    return await withDeadline(STEPS.files.step, STEPS.files.ms, async () => {
      const findings: CheckFinding[] = [...(await checkHomeFiles(paths, plan.agentsHome, { provider: PROVIDER_ID, model: plan.config.model.id })).findings]
      findings.push(...(await profileBundleFindings(paths.profilePackageJson)))
      findings.push(...(await checkModuleFolders(plan.modules)).findings)
      findings.push(...(await networkFileSystemFindings(paths.dataDir, options.fileSystemOf)))
      return { ok: findings.every((finding) => finding.warning === true), findings }
    })
  } catch (error) {
    return { ok: false, findings: [stepFinding(error, "The privacy check could not read Fieldbook's files")] }
  }
}

/**
 * Write dsh's copies for a start of this plan: the patch, at `patchFile` in the runtime folder, and the guard plugin,
 * where the patch names it (plan.guardPlugin, in a folder of the person's alone), from the module built in. Mode 0600.
 */
export async function writePlanCopies(plan: StartPlan, patchFile: string): Promise<void> {
  await writeStartPatch(patchFile, plan.patch)
  await makeRunFolder(dirname(plan.guardPlugin))
  await writeGuardCopy(plan.guardPlugin)
  const socketsFile = socketsFileOfPlan(plan)
  if (socketsFile !== undefined) await writeSocketsFile({ dataDir: dirname(socketsFile) }, plan.sockets)
}

/** The file of sockets the Linux script reads (macOS's sandbox reaches no socket, and has none). */
function socketsFileOfPlan(plan: StartPlan): string | undefined {
  return plan.sandbox === undefined || isSeatbeltRunner(plan.sandbox) || isWindowsRunner(plan.sandbox) ? undefined : plan.sandbox.socketsFile
}

/**
 * The copy of the patch dsh is given, exactly as written for this plan (a plain file of the person's, mode 0600);
 * dsh's copy of Fieldbook's guard plugin, which the patch names, the same way, and exactly as built; the guard as
 * installed with the core, exactly as built (its digest is the one built in); and the server's certificate authority
 * dsh is given, where there is one: a plain file of the person's that only they can read or change, the certificate
 * config.json names by its fingerprint (readServerCa); and, on Windows, the folders of both copies (runFolderFindings).
 * Within a deadline.
 * @returns the findings; none when all are as they should be, and only warnings (onlyWarnings) when what could not
 * be checked on this system yet is all there is: who may reach the files and folders, on Windows (file-access.ts).
 */
export async function checkPlanCopy(plan: StartPlan, patchFile: string): Promise<CheckFinding[]> {
  return withDeadline(STEPS.copy.step, STEPS.copy.ms, async () => [
    ...(await runFolderFindings(dirname(patchFile))),
    ...(await runFolderFindings(dirname(plan.guardPlugin))),
    ...(await checkStartPatch(patchFile, plan.patch)),
    ...(await checkGuardCopy(plan.guardPlugin)),
    ...(await checkGuardPlugin(plan.guardSource)),
    ...(socketsFileOfPlan(plan) === undefined ? [] : await checkSocketsFile({ dataDir: dirname(socketsFileOfPlan(plan) ?? '') }, plan.sockets)),
    ...(await serverCaFindings(plan)),
  ]).catch((error: unknown) => [stepFinding(error, `The privacy check could not read ${patchFile}, ${plan.guardPlugin} or ${plan.guardSource}`)])
}

/** The finding for a server certificate authority that is not the one config.json names; none when it is, or there is none. */
async function serverCaFindings(plan: StartPlan): Promise<CheckFinding[]> {
  if (plan.serverCa === undefined) return []
  const read = await readServerCa(plan.serverCa.file, plan.serverCa.sha256)
  if (!read.ok) return [{ code: read.problem.code, message: read.problem.message }]
  return read.accessNotChecked === undefined ? [] : [{ code: ACCESS_NOT_CHECKED, message: read.accessNotChecked, warning: true }]
}

/** The outcome of the dump and its check. */
export interface DumpCheck {
  readonly result: CheckResult
  /** dsh could not make its dump at all (its findings say how it ended). */
  readonly dumpFailed: boolean
}

/**
 * Run `dsh web --patch FILE --dump-config` (it starts nothing), for at most DUMP_MS, and the lockdown check of what it
 * prints.
 * @param patchFile - a copy of `plan.patch` that only the person can change: the supervisor's for this start.
 */
export async function checkPlanDump(plan: StartPlan, patchFile: string, { signal }: { signal?: AbortSignal } = {}): Promise<DumpCheck> {
  const started = Date.now()
  const dump = await runDump(dumpProgram(plan, patchFile), { timeoutMs: DUMP_MS, ...(signal === undefined ? {} : { signal }) })
  if (dump.exitCode !== 0) {
    // The end of what dsh said, cut before it is redacted (redactSecrets reads at most 1 MiB, from the start).
    const said = redactedTail(dump.stderr.trim(), 2000)
    const ended = dump.exitCode !== null ? `ended with exit code ${dump.exitCode}` : Date.now() - started >= DUMP_MS ? `did not finish within ${DUMP_MS / 1000} s` : 'ended with no exit code (stopped)'
    return { result: { ok: false, findings: [{ code: 'dump-failed', message: `dsh --dump-config ${ended}${said === '' ? '' : `: ${said}`}` }] }, dumpFailed: true }
  }
  try {
    return {
      result: checkDump({
        dump: dump.stdout,
        stderr: dump.stderr,
        config: plan.config,
        pinnedRows: plan.pin.pinnedRows,
        pinnedDefaults: plan.pin.pinnedDefaults,
        appVersion: plan.appVersion,
        sandboxRunner: plan.sandbox,
        guardPlugin: plan.guardPlugin,
        serverCaFile: plan.serverCa?.file,
      }),
      dumpFailed: false,
    }
  } catch (error) {
    return { result: { ok: false, findings: [{ code: 'check-failed', message: `The privacy check could not run: ${messageOf(error)}` }] }, dumpFailed: false }
  }
}

/**
 * The lockdown check of a plan, as the supervisor runs it before a start, without starting dsh: the files, the copy
 * of the patch and the guard; the dump and its check; then the files, the copy and the guard again (dsh reads a .env
 * and looks for modules only when it starts, which the dump does not do). Its warnings come with a result that passes.
 * @param patchFile - a copy of `plan.patch` that only the person can change (mode 0600), for the dump to read.
 */
export async function checkPlan(paths: FieldbookPaths, plan: StartPlan, patchFile: string, options: PlanCheckOptions & { signal?: AbortSignal } = {}): Promise<DumpCheck> {
  const files = await checkPlanFiles(paths, plan, options)
  if (!files.ok) return { result: files, dumpFailed: false }
  const copy = await checkPlanCopy(plan, patchFile)
  if (!onlyWarnings(copy)) return { result: { ok: false, findings: copy }, dumpFailed: false }
  const dump = await checkPlanDump(plan, patchFile, options.signal === undefined ? {} : { signal: options.signal })
  if (!dump.result.ok) return { result: { ok: false, findings: [...dump.result.findings, ...files.findings] }, dumpFailed: dump.dumpFailed }
  const last = await checkPlanFiles(paths, plan, options)
  const copyAgain = await checkPlanCopy(plan, patchFile)
  if (!last.ok || !onlyWarnings(copyAgain)) return { result: { ok: false, findings: [...last.findings, ...copyAgain] }, dumpFailed: false }
  return { result: { ok: true, findings: [...dump.result.findings, ...last.findings, ...copyAgain] }, dumpFailed: false }
}

/** Whether every finding is a warning (none at all included): what the copy check found does not stop a start. */
export function onlyWarnings(findings: readonly CheckFinding[]): boolean {
  return findings.every((finding) => finding.warning === true)
}

/** The finding for a step of the checks that ran out of time. */
export function timeoutFinding(error: DeadlineError): CheckFinding {
  return {
    code: 'check-timeout',
    message: `${error.message} The privacy check cannot pass without it, so DeepSeek Harness does not run. A file system that does not answer, or a very busy computer, can cause this: start the agent again, and run \`fieldbook doctor\` if it happens again.`,
  }
}

/** The finding for a step of the checks that failed: ran out of time, or could not be made (`what`, and why). */
export function stepFinding(error: unknown, what: string): CheckFinding {
  return error instanceof DeadlineError ? timeoutFinding(error) : { code: 'check-failed', message: `${what}: ${messageOf(error)}` }
}

/**
 * The check of dsh's profile list (checkProfileBundles), read as a plain file of at most PROFILE_FILE_LIMIT bytes,
 * not a link: none when there is none yet (dsh makes it at its first start).
 */
async function profileBundleFindings(file: string): Promise<CheckFinding[]> {
  let manifest: Buffer | undefined
  try {
    manifest = await readPlainFile(file, { maxBytes: PROFILE_FILE_LIMIT })
  } catch (error) {
    if (!(error instanceof NotPlainFileError)) throw error
    return [
      {
        code: 'profile-unreadable',
        message: `${error.message} DeepSeek Harness writes its profile list there as a small plain file, and Fieldbook checks no other kind, so it cannot tell which bundles it would load. Delete it (DeepSeek Harness writes it again, with its own bundles and no packages, at its next start), then run \`fieldbook doctor\`.`,
      },
    ]
  }
  return manifest === undefined ? [] : [...checkProfileBundles(manifest.toString('utf8')).findings]
}

function messageOf(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error))
}

/** The version a `node` prints, without its "v"; `unknown` when it cannot be run. */
function nodeVersionOf(nodePath: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(nodePath, ['--version'], { timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      resolve(error === null ? stdout.trim().replace(/^v/, '') : 'unknown')
    })
  })
}

/**
 * Windows: read who may reach Fieldbook's files through koffi in Fieldbook's copy of dsh (file-access.ts), once a
 * process has it; left as it is (checks then say "not checked") when koffi cannot be loaded.
 */
export function useWindowsSecurityOf(dshRoot: string): void {
  if (windowsSecurityReader() !== undefined) return
  try {
    useWindowsSecurity(windowsSecurityFrom(koffiFolderOf(dshRoot)))
  } catch {
    // Not loaded: the checks say they could not be made.
  }
}
