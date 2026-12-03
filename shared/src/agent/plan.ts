// What the agent is started with, and the checks of it before a start, in one place: the supervisor starts dsh from
// a plan and checks it before every start (supervisor.ts); setup and `fieldbook doctor` make the same plan and run the
// same checks without starting dsh (checkPlan). So what they check is what the agent would run.
//
// A plan comes from install.json (or the options), config.json and the installed pin files. config.json is the source
// of truth: the patch is generated from it here, whatever the patch file on disk holds.
import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { loadConfig } from '../config.ts'
import type { FieldbookConfig } from '../config.ts'
import { checkDump, checkHomeFiles, checkProfileBundles } from '../lockdown.ts'
import { checkModuleFolders } from '../modules.ts'
import type { ModuleFolderInput } from '../modules.ts'
import { generatePatch } from '../patch.ts'
import type { FieldbookPaths } from '../paths.ts'
import { redactSecrets } from '../redact.ts'
import type { SandboxRunnerOptions } from '../sandbox-runner.ts'
import { providerBaseUrl, runDump } from './dsh.ts'
import type { CheckResult, DshProgram } from './dsh.ts'
import type { CheckFinding, EnvironmentReport } from './files.ts'
import { readInstall, readPinFiles, resolveDshLauncher, sandboxRunnerFor } from './install.ts'
import type { InstallRecord, PinFiles } from './install.ts'
import { agentConfigHash, dshDumpCommand, dshEnvironment, dshWebCommand } from './launch.ts'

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
}

/** Everything a start of dsh is made from. */
export interface StartPlan {
  readonly appVersion: string
  readonly config: FieldbookConfig
  readonly pin: PinFiles
  /** The patch generated from config.json, exactly as dsh is to read it. */
  readonly patch: string
  /** What the sandbox script the patch carries is made for; `undefined` where dsh's own sandbox is used. */
  readonly sandbox: Omit<SandboxRunnerOptions, 'network'> | undefined
  /** Where the running dsh must send prompts: the patch's address for Outcrop. */
  readonly providerBaseUrl: string
  /** Where Node would look for a module dsh's install leaves out: checkModuleFolders. */
  readonly modules: ModuleFolderInput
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

/** Fieldbook is not set up: install.json or config.json is missing. Setup is the remedy. */
export class NotSetUpError extends Error {
  override name = 'NotSetUpError'
}

/**
 * Work out a start: what is installed, config.json, the pin files (checked against the digest built into Fieldbook),
 * the sandbox script's options with config.json's setting of the network, the patch, dsh's environment.
 * Nothing is written.
 * @throws NotSetUpError when Fieldbook is not set up; PinFilesError when the pin files are not the ones built in;
 * InstallError or ConfigError when a file cannot be used.
 */
export async function planStart(options: PlanOptions): Promise<StartPlan> {
  const { paths, appVersion, env } = options
  const install = await readInstall(paths.installJson)
  const dshRoot = options.dshRoot ?? install?.dsh.root
  const nodePath = options.nodePath ?? install?.node.path
  const pinDir = options.pinDir ?? install?.core.pin
  if (dshRoot === undefined || nodePath === undefined || pinDir === undefined) throw new NotSetUpError('DeepSeek Harness is not installed for Fieldbook yet. Run fieldbook setup.')
  const { launcher, version } = await resolveDshLauncher(dshRoot)
  const nodeVersion = nodePath === process.execPath ? process.versions.node : (install?.node.version ?? (await nodeVersionOf(nodePath)))
  const config = await loadConfig(paths.configJson)
  if (config === undefined) throw new NotSetUpError(`Fieldbook is not set up: ${paths.configJson} does not exist. Run fieldbook setup.`)
  const pin = await readPinFiles(pinDir)
  // The home folder, for the sockets Docker Desktop keeps there: as this environment has it.
  const home = env['HOME'] !== undefined && isAbsolute(env['HOME']) ? env['HOME'] : undefined
  const sandbox = sandboxRunnerFor(paths, install?.sandbox ?? null, config.options.commandsNetwork, home)
  const patchOptions = { appVersion, sandboxRunner: sandbox }
  const patch = generatePatch(config, patchOptions)
  const { env: dshEnv, removed, proxies } = dshEnvironment(env, { dshHome: paths.dshHome, agentsHome: paths.agentsHome, serverUrl: config.server.url })
  return {
    appVersion,
    config,
    pin,
    patch,
    sandbox,
    providerBaseUrl: providerBaseUrl(config, patchOptions),
    modules: { dshRoot, nodePath, home, optionalModules: pin.optionalModules },
    dshVersion: version,
    nodeVersion,
    configHash: agentConfigHash({ config, dshVersion: version, nodeVersion, patch }),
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

/**
 * The checks of files before a start: in dsh's home, those that would change dsh without showing in its dump; the
 * bundles and packages its profile names (once dsh has made its profile); and the folders Node would look in for a
 * module dsh's install leaves out. A warning does not fail it.
 */
export async function checkPlanFiles(paths: FieldbookPaths, plan: StartPlan): Promise<CheckResult> {
  try {
    const findings: CheckFinding[] = [...(await checkHomeFiles(paths)).findings]
    if (await exists(paths.profilePackageJson)) findings.push(...checkProfileBundles(await readFile(paths.profilePackageJson, 'utf8')).findings)
    findings.push(...(await checkModuleFolders(plan.modules)).findings)
    return { ok: findings.every((finding) => finding.warning === true), findings }
  } catch (error) {
    return { ok: false, findings: [{ code: 'check-failed', message: `The privacy check could not read Fieldbook's files: ${messageOf(error)}` }] }
  }
}

/** The outcome of the dump and its check. */
export interface DumpCheck {
  readonly result: CheckResult
  /** dsh could not make its dump at all (its findings say how it ended). */
  readonly dumpFailed: boolean
}

/**
 * Run `dsh web --patch FILE --dump-config` (it starts nothing) and the lockdown check of what it prints.
 * @param patchFile - a copy of `plan.patch` that only the person can change: the supervisor's for this start.
 */
export async function checkPlanDump(plan: StartPlan, patchFile: string, { signal }: { signal?: AbortSignal } = {}): Promise<DumpCheck> {
  const dump = await runDump(dumpProgram(plan, patchFile), signal === undefined ? {} : { signal })
  if (dump.exitCode !== 0) {
    const said = redactSecrets(dump.stderr.trim()).slice(-2000)
    const how = dump.exitCode === null ? 'no exit code (stopped)' : `exit code ${dump.exitCode}`
    return { result: { ok: false, findings: [{ code: 'dump-failed', message: `dsh --dump-config ended with ${how}${said === '' ? '' : `: ${said}`}` }] }, dumpFailed: true }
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
      }),
      dumpFailed: false,
    }
  } catch (error) {
    return { result: { ok: false, findings: [{ code: 'check-failed', message: `The privacy check could not run: ${messageOf(error)}` }] }, dumpFailed: false }
  }
}

/**
 * The lockdown check of a plan, as the supervisor runs it before a start, without starting dsh: the files, then the
 * dump and its check, then the files again (dsh reads a .env and looks for modules only when it starts, which the
 * dump does not do). Its warnings come with a result that passes.
 * @param patchFile - a copy of `plan.patch` that only the person can change, for the dump to read.
 */
export async function checkPlan(paths: FieldbookPaths, plan: StartPlan, patchFile: string, options: { signal?: AbortSignal } = {}): Promise<DumpCheck> {
  const files = await checkPlanFiles(paths, plan)
  if (!files.ok) return { result: files, dumpFailed: false }
  const dump = await checkPlanDump(plan, patchFile, options)
  if (!dump.result.ok) return { result: { ok: false, findings: [...dump.result.findings, ...files.findings] }, dumpFailed: dump.dumpFailed }
  const last = await checkPlanFiles(paths, plan)
  if (!last.ok) return { result: last, dumpFailed: false }
  return { result: { ok: true, findings: [...dump.result.findings, ...last.findings] }, dumpFailed: false }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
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
