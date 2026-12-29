// Fieldbook's sandbox on Windows, as `fieldbook setup`, doctor and uninstall see and make it (WINDOWS-W1 §3; the
// pieces are W1's runner, W2's elevated step in windows-sandbox.ts, W3's project permissions in the shared core):
//
// - Whether it can be had here at all (D7: Secondary Logon, DPAPI in this sign-in, PowerShell's full language), and
//   whether it is set up for someone else on this computer (one person per computer, for now): the person's step's
//   -Check and setup's record in HKLM\SOFTWARE\Fieldbook\Sandbox, which anyone may read.
// - Whether it is set up for this person: the record names their SID, the sandbox accounts' group is there with the
//   SID install.json has, and both accounts' passwords are kept with DPAPI in the configuration folder. If not, the
//   elevated step runs (one UAC prompt), then the person's -Store. All of that right after step 1's checks, before
//   DeepSeek Harness's install (minutes on Windows), so that the prompt comes while the person is still there: it
//   needs nothing of DeepSeek Harness's (the SIDs come from -Check, not from koffi).
// - Every run, after DeepSeek Harness's install: Fieldbook's runner installed from the text built in; the group given
//   read access to Fieldbook's Node, dsh and the runner, and every folder granted to the sandbox granted again under
//   the group's SID now (reapplyAccess, through koffi), the record of it kept in the state folder. The agent is stopped
//   first (StopAgentFirst): its supervisor changes the same permissions and the same record, under a lock of its own
//   process's, so the two never work at once; while a session runs, nothing is given again (setup again does it).
// - Uninstall: the person's grants taken back first (removeAllAccess, with what the accounts made given to the person),
//   then the elevated step's undo (one UAC prompt), its report, and the DPAPI files removed.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join, win32 } from 'node:path'
import {
  ace,
  aceText,
  ACCESS_LOCK_FILE_NAME,
  accessRecordFile,
  currentUserSid,
  localAccountSid,
  localGroupSid,
  LockTimeoutError,
  nativeAclBackend,
  parseAce,
  parseSddl,
  readAccessRecord,
  readsCovered,
  reapplyAccess,
  removeAllAccess,
  removeFromPath,
  RIGHTS,
  sameAce,
  sidResolves,
  withPlannedReads,
  SANDBOX_RECORD_KEY,
  WINDOWS_RUNNER_SOURCE,
  WINDOWS_SANDBOX_ACCOUNT,
  WINDOWS_SANDBOX_GROUP,
  WINDOWS_SANDBOX_NET_ACCOUNT,
  windowsKoffiFolder,
  windowsRunnerPath,
  windowsSandboxAccounts,
  withAccessLock,
  writeAccessRecord,
  writeFileAtomic,
} from '@fieldbook/shared'
import type { AccessRecord, AclBackend, CommandsNetwork, FieldbookPaths, WindowsSandboxRecord } from '@fieldbook/shared'
import {
  elevatedExitMessage,
  elevatedLaunch,
  ELEVATED_EXIT,
  newHandoff,
  parseReport,
  parseSandboxCheck,
  PERSON_EXIT,
  personLaunch,
  quoted,
  strongSandboxRefusal,
  windowsPowerShellPath,
} from './windows-sandbox.ts'
import type { ElevatedRequest, PersonRequest, ReportLine, SandboxCheck, ScriptRun } from './windows-sandbox.ts'
import { WINDOWS_ELEVATED_SHA256, WINDOWS_ELEVATED_SOURCE, WINDOWS_PERSON_SHA256, WINDOWS_PERSON_SOURCE } from './windows-setup-scripts.ts'

/** What setup found of the sandbox on Windows (step 1), and made (step 2). */
export interface WindowsSandboxFinding {
  readonly windowsSandbox: true
  /**
   * `works`: set up for this person, and recorded; `needs-setup`: it can be, with the elevated step; `refused`: it
   * cannot be here (`why` says why); `failed`: setting it up failed (`why`).
   */
  readonly kind: 'works' | 'needs-setup' | 'refused' | 'failed'
  readonly why?: string
  /** `failed` for a reason that can change (the prompt answered no or not in time, a step that failed): setup again may set it up. */
  readonly again?: boolean
  /** What step 1's -Check found (the person's and the sandbox's SIDs among it). */
  readonly check?: SandboxCheck
  /** Its accounts are set up for this person (they were, or the elevated step has just made them): step 2 may grant. */
  readonly accountsReady?: boolean
  /** What install.json records, once it works. */
  readonly record?: WindowsSandboxRecord
  /**
   * `works`, but step 2 gave no permission again (the agent was working, or the access lock was held): `kept` where
   * those given before cover this run's, `stale` where they do not (`why` says so).
   */
  readonly accessSkipped?: 'kept' | 'stale'
  /** No setting is unusable: the sandbox gives each (the shape setup's choice of the network reads). */
  readonly unusable: Readonly<Partial<Record<CommandsNetwork, string>>>
}

/** Whether a finding of setup's is Windows'. */
export function isWindowsFinding(finding: object): finding is WindowsSandboxFinding {
  return 'windowsSandbox' in finding
}

/** What a program said, and how it ended. */
export interface ProgramResult {
  readonly code: number | null
  readonly stdout: string
}

/** How programs are run here: Windows' own, without a window. Tests give a stand-in. */
export type RunProgram = (file: string, args: readonly string[], options?: { readonly timeoutMs?: number }) => Promise<ProgramResult>

export const runProgram: RunProgram = (file, args, options) =>
  new Promise((resolve) => {
    execFile(file, [...args], { windowsHide: true, timeout: options?.timeoutMs ?? 120_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((error as unknown as { code: number }).code) : null
      resolve({ code, stdout: stdout ?? '' })
    })
  })

/** What setup's record in the registry says (sandbox-elevated.ps1 writes it). */
export interface SandboxRegistry {
  readonly personSid: string | undefined
  readonly accountSids: readonly string[]
  readonly proxyPort: number | undefined
}

/** reg.exe's answer to `query HKLM\SOFTWARE\Fieldbook\Sandbox`, read; undefined when it names no value of the record. */
export function parseSandboxRegistry(text: string): SandboxRegistry | undefined {
  const value = (name: string): { type: string; data: string } | undefined => {
    const match = new RegExp(`^\\s*${name}\\s+(REG_[A-Z_]+)\\s*(.*)$`, 'mi').exec(text)
    return match === null ? undefined : { type: match[1] ?? '', data: (match[2] ?? '').trim() }
  }
  const person = value('PersonSid')
  const accounts = value('AccountSids')
  const port = value('ProxyPort')
  if (person === undefined && accounts === undefined && port === undefined) return undefined
  const personSid = person !== undefined && /^S-1-(5-21|12-1)(-[0-9]{1,10}){4}$/.test(person.data) ? person.data : undefined
  const accountSids = accounts === undefined ? [] : accounts.data.split('\\0').filter((sid) => /^S-1-5-21(-[0-9]{1,10}){4}$/.test(sid))
  const portNumber = port !== undefined && /^0x[0-9a-f]+$/i.test(port.data) ? Number.parseInt(port.data.slice(2), 16) : undefined
  return { personSid, accountSids, proxyPort: portNumber }
}

/** Setup's record in the registry, by Windows' reg.exe; undefined when there is none. */
export async function readSandboxRegistry(run: RunProgram, systemRoot: string): Promise<SandboxRegistry | undefined> {
  const result = await run(win32.join(systemRoot, 'System32', 'reg.exe'), ['query', SANDBOX_RECORD_KEY])
  return result.code === 0 ? parseSandboxRegistry(result.stdout) : undefined
}

/** Where setup writes its two PowerShell scripts, which it runs from there (checked by their SHA-256 as they run). */
export function setupScriptsFolder(paths: Pick<FieldbookPaths, 'dataDir'>): string {
  return win32.join(paths.dataDir, 'windows')
}

/** The two scripts as written by setup: how to run each. */
export interface SetupScripts {
  readonly person: ScriptRun
  readonly elevated: ScriptRun
}

/**
 * Write the two scripts from their text built into this Fieldbook (where they are not already that), beside the
 * runner, and say how to run each.
 */
export async function writeSetupScripts(paths: Pick<FieldbookPaths, 'dataDir'>, systemRoot: string): Promise<SetupScripts> {
  const folder = setupScriptsFolder(paths)
  const powershell = windowsPowerShellPath(systemRoot)
  const write = async (name: string, text: string, sha256: string): Promise<ScriptRun> => {
    const file = win32.join(folder, name)
    if ((await readFile(file, 'utf8').catch(() => undefined)) !== text) await writeFileAtomic(file, text, { mode: 0o600, dirMode: 0o700 })
    return { powershell, scriptPath: file, sha256 }
  }
  return {
    person: await write('sandbox-person.ps1', WINDOWS_PERSON_SOURCE, WINDOWS_PERSON_SHA256),
    elevated: await write('sandbox-elevated.ps1', WINDOWS_ELEVATED_SOURCE, WINDOWS_ELEVATED_SHA256),
  }
}

/**
 * Install Fieldbook's runner from its text built in, where it is not that already.
 * @returns its path, and whether it was written.
 */
export async function installRunner(paths: Pick<FieldbookPaths, 'dataDir'>, { dryRun }: { dryRun: boolean }): Promise<{ readonly path: string; readonly changed: boolean }> {
  const path = windowsRunnerPath(paths.dataDir)
  const same = (await readFile(path, 'utf8').catch(() => undefined)) === WINDOWS_RUNNER_SOURCE
  if (!same && !dryRun) await writeFileAtomic(path, WINDOWS_RUNNER_SOURCE, { mode: 0o600, dirMode: 0o700 })
  return { path, changed: !same }
}

/** The person's step: its exit code and its report's lines. */
async function personStep(run: RunProgram, script: ScriptRun, request: PersonRequest): Promise<{ readonly code: number | null; readonly stdout: string; readonly lines: readonly ReportLine[] }> {
  const [file, ...args] = personLaunch(script, request)
  const result = await run(file ?? '', args)
  return { code: result.code, stdout: result.stdout, lines: parseReport(result.stdout) }
}

/** D7: sandbox-person.ps1 -Check, as the person. */
export async function checkThisSignIn(run: RunProgram, script: ScriptRun): Promise<SandboxCheck | undefined> {
  const result = await personStep(run, script, { mode: 'check' })
  return result.code === PERSON_EXIT.ok ? parseSandboxCheck(result.stdout) : undefined
}

/** The elevated step: its exit code (the UAC prompt is Windows'). */
async function elevatedStep(run: RunProgram, script: ScriptRun, request: ElevatedRequest): Promise<number | null> {
  const [file, ...args] = elevatedLaunch(script, request)
  // As long as the person takes to answer the prompt, and the step itself (profiles, filters) takes.
  return (await run(file ?? '', args, { timeoutMs: 30 * 60_000 })).code
}

/** Whether the elevated step may have run, by its exit code: not where the prompt was answered no, or not shown. */
function elevatedRan(code: number | null): boolean {
  return code !== ELEVATED_EXIT.cancelled && code !== ELEVATED_EXIT.launchFailed
}

/** How setup says what it does here: its report's marks, and asking before the administrator's prompt. */
export interface WindowsSay {
  ok(text: string): void
  warn(text: string, ...lines: string[]): void
  note(text: string): void
  detail(text: string): void
  /** Before the elevated step: for a program that runs setup, an event that Windows is about to ask. */
  asking?(): void
  /** After it, once the accounts are made and their passwords kept: an event that they are (they stay, whatever follows). */
  made?(): void
}

/** What step 1 needs to tell (it changes nothing): what setup will find in step 2, and what it says now. */
export interface WindowsSandboxContext {
  readonly paths: FieldbookPaths
  readonly env: NodeJS.ProcessEnv
  readonly run: RunProgram
  readonly systemRoot: string
}

/**
 * Step 1: whether the sandbox can be had in this sign-in (D7), and whether it is set up for someone else on this
 * computer. Runs the person's -Check (setup's scripts written for it, unless a dry run, which writes nothing).
 */
export async function windowsSandboxBefore(context: WindowsSandboxContext, { dryRun }: { dryRun: boolean }): Promise<WindowsSandboxFinding> {
  const none = { windowsSandbox: true as const, unusable: {} }
  if (dryRun) return { ...none, kind: 'needs-setup' }
  let check: SandboxCheck | undefined
  try {
    const scripts = await writeSetupScripts(context.paths, context.systemRoot)
    check = await checkThisSignIn(context.run, scripts.person)
  } catch (error) {
    return { ...none, kind: 'refused', why: `setup's check of this sign-in could not run (${messageOf(error)})` }
  }
  if (check === undefined) return { ...none, kind: 'refused', why: "setup's check of this sign-in (Windows PowerShell) gave no answer" }
  const refusal = strongSandboxRefusal(check)
  if (refusal !== undefined) return { ...none, kind: 'refused', why: refusal }
  return { ...none, kind: 'needs-setup', check }
}

/** Everything the elevated step, right after step 1, needs. */
export interface WindowsSandboxAsk extends WindowsSandboxContext {
  /** install.json's record from before, if any: the group's SID it was granted under. */
  readonly previous: WindowsSandboxRecord | undefined
  readonly say: WindowsSay
  /** Ask before the elevated step (the person may say no); `false` stops there. */
  readonly confirm: (question: string) => Promise<boolean>
  readonly dryRun: boolean
}

/** The calls through koffi that the sandbox's permissions need: the SIDs, and the permissions' backend. */
export interface WindowsNative {
  readonly personSid: () => string
  readonly groupSid: () => string | undefined
  readonly accountSids: () => string[]
  readonly backend: () => AclBackend
  /**
   * A folder's real path (links and 8.3 names followed), where it can be told: the profile and Fieldbook's folders are
   * compared as Windows names them (readPlan), not as USERPROFILE spells them. Left out (tests): as given.
   */
  readonly realPath?: ((path: string) => Promise<string>) | undefined
  /** Whether a SID still names an account or group here (sidResolves); left out (tests): taken to, always. */
  readonly sidResolves?: ((sid: string) => boolean) | undefined
}

/** A folder's real path where it can be told (WindowsNative.realPath), else as given. */
async function realFolder(native: WindowsNative, path: string): Promise<string> {
  try {
    return (await native.realPath?.(path)) ?? path
  } catch {
    return path
  }
}

/** The profile and the folders to read, each by its real path where it can be told (WindowsNative.realPath). */
async function realReads(native: WindowsNative, home: string, readFolders: readonly string[]): Promise<{ readonly home: string; readonly readFolders: readonly string[] }> {
  const real = async (path: string): Promise<string> => {
    try {
      return (await native.realPath?.(path)) ?? path
    } catch {
      return path
    }
  }
  return { home: await real(home), readFolders: await Promise.all(readFolders.map(real)) }
}

/**
 * Stop the agent, if it runs, before the sandbox's permissions are given again (reapplyAccess). Its supervisor changes
 * the same folders' permissions and writes the same record (WindowsProjectAccess), one change at a time under a lock
 * of its own process's: with setup's or update's at the same moment, a store file's own permissions put back by one
 * could meet a folder's grant carried down to it by the other (the file left writable to the sandbox), and one's
 * record could overwrite the other's. Left as word that it was stopped on purpose, so that no VS Code window starts it
 * again meanwhile.
 * @returns `busy` where a session runs, or the agent would not stop, or a supervisor is alive that did not answer:
 * nothing is given then.
 */
export type StopAgentFirst = () => Promise<'stopped' | 'not-running' | 'busy'>

/** Said where a session runs (or the agent is there and would not stop), and the permissions were not given again. */
export const ACCESS_SKIPPED_BUSY = "The agent is working (a session is running in it, or it did not answer), and it gives folders the sandbox's permissions too, so they were not given again now."
/** Said where another process held the access lock for longer than setup or update waits. */
export const ACCESS_SKIPPED_LOCKED = `Another Fieldbook process (an agent starting, or another setup, update or uninstall) held ${ACCESS_LOCK_FILE_NAME} in the state folder, so the sandbox's permissions were not given again now.`
/** Said, after either, where the grants made before are not for this Node, DeepSeek Harness, runner and group. */
export const ACCESS_STALE = "The grants made before are not for this DeepSeek Harness, Node or sandbox group, so the agent's commands may fail until they are given again."
/** The finding's `why` then: the sandbox is set up, but not yet usable as it is. */
export const ACCESS_STALE_WHY = "its permissions were not given again this run (the agent was working, or another process held their lock), and those given before are not for this DeepSeek Harness, Node or group: the agent's commands may fail until setup runs again"
/** The finding's `why` where those given before still cover everything. */
export const ACCESS_KEPT_WHY = 'its permissions were not given again this run (the agent was working, or another process held their lock); those given before stand'
/** What to do then. */
export const ACCESS_SKIPPED_FIX = 'Run fieldbook setup again once no session is running (fieldbook agent status says): it gives them then.'

/**
 * Whether the grants a record holds miss something this run would give: a read of Node, DeepSeek Harness or the runner's
 * folder, or an entry on a folder on the way to them, under the group's SID now and with the rights it gives now
 * (readsCovered), or a folder granted under another group's SID.
 */
export function accessStale(record: AccessRecord, groupSid: string, readFolders: readonly string[], home: string): boolean {
  return !readsCovered(record, { groupSid, home, readFolders }) || record.projects.some((project) => project.ids.groupSid !== groupSid)
}

/** Everything step 2 needs. */
export interface WindowsSandboxSetup extends WindowsSandboxContext {
  readonly nodeDir: string
  readonly dshDir: string
  readonly say: WindowsSay
  readonly dryRun: boolean
  /** Stop the agent before the permissions are given again (StopAgentFirst). */
  readonly stopAgent: StopAgentFirst
  /** How long to wait for the access lock: 30 s when left out. */
  readonly lockWaitMs?: number | undefined
  /** For tests: the SIDs and the permissions' backend (koffi's when left out). */
  readonly native?: WindowsNative
  /** The SID DeepSeek Harness's folder was given its read entry for before npm wrote into it (grantDshReadAhead). */
  readonly readAheadSid?: string | undefined
}

/** The elevated step's ends after which running setup again may set the sandbox up, as things are. */
const AGAIN_CODES = [ELEVATED_EXIT.cancelled, ELEVATED_EXIT.launchFailed, ELEVATED_EXIT.failed, ELEVATED_EXIT.endUnknown, ELEVATED_EXIT.profileInUse] as const

/** The words for passwords that could not be kept with DPAPI in this sign-in: a sign-in of another kind is needed. */
const NO_DPAPI_STORE = "Windows cannot keep the sandbox accounts' passwords for you (DPAPI) in this sign-in: sign in to Windows with your password, PIN or face, then run setup again"

/**
 * Whether the sandbox is set up for this person, from step 1's -Check (the SIDs), setup's record in the registry, the
 * passwords kept, and install.json's record: the record names them, both accounts and the group are there as the record
 * and install.json have them, and both passwords are kept.
 */
export function setUpForPerson(check: Pick<SandboxCheck, 'personSid' | 'groupSid' | 'accountSids'>, registry: SandboxRegistry | undefined, passwordsKept: boolean, previous: WindowsSandboxRecord | undefined): boolean {
  if (check.personSid === undefined || registry?.personSid !== check.personSid || check.groupSid === undefined || !passwordsKept) return false
  // Both accounts there, as the record has them (one removed by hand, or made anew, has another SID or none).
  const accountsThere = check.accountSids.length === 2 && (registry.accountSids.length === 0 || check.accountSids.every((sid) => registry.accountSids.includes(sid)))
  return accountsThere && (previous === undefined || previous.groupSid === check.groupSid)
}

/**
 * Right after step 1 (before DeepSeek Harness's install, which takes minutes on Windows): where the sandbox is not set
 * up for this person, the elevated step (its one UAC prompt, while the person is still there), then -Store. Nothing of
 * it needs DeepSeek Harness: the SIDs are step 1's -Check's. Where it is set up for another person: refused, with no
 * prompt and nothing written.
 * @returns what was found and made (`accountsReady` once its accounts are there for this person), and what changed.
 */
export async function askForWindowsSandbox(setup: WindowsSandboxAsk, before: WindowsSandboxFinding): Promise<{ readonly finding: WindowsSandboxFinding; readonly changes: readonly string[] }> {
  const { paths, say } = setup
  const changes: string[] = []
  const none = { windowsSandbox: true as const, unusable: {} }
  if (before.kind !== 'needs-setup') return { finding: before, changes }
  if (setup.dryRun) {
    say.note('Would check the sandbox, and set it up where it is not yet (one administrator prompt), before DeepSeek Harness is installed.')
    return { finding: before, changes }
  }
  const check = before.check
  const personSid = check?.personSid
  if (check === undefined || personSid === undefined) return { finding: { ...none, kind: 'failed', why: "your Windows account's SID could not be told (setup's check of this sign-in did not say it)" }, changes }
  // Set up for another person: nothing of the sandbox is written.
  const registry = await readSandboxRegistry(setup.run, setup.systemRoot)
  if (registry?.personSid !== undefined && registry.personSid !== personSid && registry.accountSids.length > 0) {
    return { finding: { ...none, kind: 'refused', why: elevatedExitMessage(ELEVATED_EXIT.otherPerson) }, changes }
  }
  const accounts = windowsSandboxAccounts(paths.configDir)
  const kept = existsSync(accounts.offline.passwordFile) && existsSync(accounts.online.passwordFile)
  if (setUpForPerson(check, registry, kept, setup.previous)) {
    say.ok(`The sandbox is set up for you: its accounts (${WINDOWS_SANDBOX_ACCOUNT}, ${WINDOWS_SANDBOX_NET_ACCOUNT}), their group and the network filters`)
    return { finding: { ...before, accountsReady: true }, changes }
  }
  const scripts = await writeSetupScripts(paths, setup.systemRoot)
  if (check.lookupError !== '') say.note(`Setup could not read the sandbox's accounts and group on this computer (${check.lookupError}), so it sets them up again.`)
  say.note(
    "Fieldbook's sandbox runs each of the agent's commands as an account of its own, which only the project folder lets write and Windows' filters keep off the network but for Fieldbook's proxy. Making those accounts and filters needs an administrator, once: Windows asks for that permission now, before DeepSeek Harness is installed.",
  )
  if (!(await setup.confirm('Set up the sandbox now (Windows asks an administrator once)?'))) {
    return { finding: { ...none, kind: 'failed', again: true, why: 'you said no to setting up the sandbox now' }, changes }
  }
  setup.say.asking?.()
  const handoff = newHandoff()
  const code = await elevatedStep(setup.run, scripts.elevated, { mode: 'install', personSid, handoff })
  // The report and the passwords come back through the handoff folder, whatever the step's end; where it never ran
  // (the prompt answered no or not in time, or not shown), there is none to look for.
  const stored = elevatedRan(code) ? await personStep(setup.run, scripts.person, { mode: 'store', handoff, configDir: paths.configDir }) : undefined
  for (const line of stored?.lines ?? []) say.detail(`${line.what}: ${line.text}`)
  if (code !== ELEVATED_EXIT.ok || stored === undefined) {
    if (code === ELEVATED_EXIT.otherPerson) return { finding: { ...none, kind: 'refused', why: elevatedExitMessage(code) }, changes }
    // Again only where the same step may go through next time as it is: the prompt answered no or not in time, Windows
    // not showing it, a step that failed part way or whose end is not known, a profile in use (after a restart). Not an
    // account of another's with the sandbox's name, a changed script, a bug, or Secondary Logon off (its words say what
    // to change first).
    const again = code !== null && (AGAIN_CODES as readonly number[]).includes(code)
    return { finding: { ...none, kind: 'failed', ...(again ? { again: true } : {}), why: `the administrator step did not set it up: ${elevatedExitMessage(code)}` }, changes }
  }
  if (stored.code !== PERSON_EXIT.ok) {
    return { finding: stored.code === PERSON_EXIT.noDpapi ? { ...none, kind: 'failed', why: NO_DPAPI_STORE } : { ...none, kind: 'failed', again: true, why: "the sandbox accounts' passwords could not be kept for you (its report above says why)" }, changes }
  }
  say.ok("Set up the sandbox: its two accounts, their group, and Windows' network filters for them")
  say.made?.()
  changes.push('set up the sandbox')
  return { finding: { ...before, accountsReady: true }, changes }
}

/**
 * The entry reapplyAccess gives the sandbox's group on DeepSeek Harness's folder (readPlan): read and execute,
 * inherited by everything in it.
 */
export function dshReadAce(groupSid: string): string {
  return aceText('A', ['OI', 'CI'], RIGHTS.readExecute, groupSid)
}

/**
 * The command that gives a new, empty folder the sandbox group's read entry (dshReadAce), as the person, through
 * Windows PowerShell: koffi, through which every other grant is made, is in DeepSeek Harness, which is not installed
 * yet on a first setup. It prints the group's SID (Get-LocalGroup, as sandbox-person.ps1 -Check finds it) and the
 * folder's DACL before and after, for grantDshReadAhead to check. .NET's SetAccessControl writes the DACL through
 * SetNamedSecurityInfo, as koffi's write does: what the folder inherits is worked out again from its parent, and
 * nothing is in it yet to carry anything down to.
 */
export function readAheadScript(folder: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `$sid = (Get-LocalGroup -Name ${quoted(WINDOWS_SANDBOX_GROUP)}).SID`,
    `$folder = [System.IO.DirectoryInfo]::new(${quoted(folder)})`,
    "$before = $folder.GetAccessControl('Access').GetSecurityDescriptorSddlForm('Access')",
    "$acl = $folder.GetAccessControl('Access')",
    // ReadAndExecute; .NET adds SYNCHRONIZE to an allow entry: 0x1200a9, RIGHTS.readExecute.
    "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::ReadAndExecute, [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow))",
    '$folder.SetAccessControl($acl)',
    "'sid ' + $sid.Value",
    "'before ' + $before",
    "'after ' + [System.IO.DirectoryInfo]::new($folder.FullName).GetAccessControl('Access').GetSecurityDescriptorSddlForm('Access')",
    // What went wrong, on its own line of stdout (the only stream setup reads), and an exit code that says so.
    "} catch { 'error ' + ($_.Exception.Message -replace '\\s+', ' '); exit 1 }",
  ].join('\n')
}

/**
 * Whether a folder's DACL after readAheadScript is the one before with the group's read entry added, and nothing else
 * changed: the same entries, explicit and inherited, the same flags (but AI, which Windows sets as it writes).
 * @returns what is not; `undefined` where it is exactly that.
 */
export function readAheadProblem(before: string, after: string, groupSid: string): string | undefined {
  let was
  let now
  try {
    was = parseSddl(before).dacl
    now = parseSddl(after).dacl
  } catch {
    return 'its permissions could not be read'
  }
  if (was === null || now === null) return 'it has no access control list'
  const wanted = ace('A', ['OI', 'CI'], RIGHTS.readExecute, groupSid)
  if (was.aces.some((entry) => sameAce(entry, wanted))) return 'it had the entry already'
  const added = now.aces.filter((entry) => !was.aces.some((other) => other.raw === entry.raw))
  const one = added[0]
  // The entries before, in their order, with that one put among the explicit ones (Windows' order: those before what
  // is inherited): nothing lost, added or moved.
  const rest = now.aces.filter((entry) => entry !== one).map((entry) => entry.raw)
  const firstInherited = now.aces.findIndex((entry) => entry.flags.includes('ID'))
  const inOrder = rest.length === was.aces.length && rest.every((raw, index) => raw === was.aces[index]?.raw) && (firstInherited === -1 || one === undefined || now.aces.indexOf(one) < firstInherited)
  if (added.length !== 1 || one === undefined || !sameAce(one, wanted) || one.flags.includes('ID') || !inOrder) return `its permissions are not the ones before with the entry added (before ${before}, after ${after})`
  // Protected (P) or not, as before. AI (auto-inherited) may be set now where it was not: Windows sets it on every DACL
  // written through SetSecurityInfo with what it inherits worked out again, as koffi's writes set it on this folder
  // when the entry was given after the install (seen on CI 52408686666: a new folder's D: became D:AI). It says how the
  // inherited entries came, not who may do what.
  const plain = (flags: string): string => flags.replace('AI', '').replace('AR', '')
  if (plain(now.flags) !== plain(was.flags) || (was.flags.includes('AI') && !now.flags.includes('AI'))) return `its permissions' flags changed (before ${before}, after ${after})`
  return undefined
}

/**
 * Give DeepSeek Harness's install folder, new and empty, the read entry the sandbox's group has on DeepSeek Harness
 * (dshReadAce) before npm writes into it, so that every file inherits it as npm makes it: given after the install, as
 * before, Windows wrote the entry again into each of some 95,000 files, 32 to 64 s on CI (runs 49866448078,
 * 52403867563, 52408686666); given ahead, 0.3 s, and the grants after the install 0.2 to 0.4 s (52412816218). The folder
 * is then renamed to dsh/<version>, beside it in the same folder: a rename within a volume keeps the folder's own
 * entries, and every entry it inherits comes from that same parent, so nothing it or its files hold changes.
 * reapplyAccess then finds the entry there and writes nothing (grantReads records it as Fieldbook's).
 * @returns the group's SID; or why not, and the folder is then to be made again (nothing of this kept).
 */
export async function grantDshReadAhead(run: RunProgram, systemRoot: string, folder: string, { record }: { readonly record?: (sid: string) => Promise<void> } = {}): Promise<{ readonly sid: string } | { readonly failed: string }> {
  const script = readAheadScript(folder)
  // runProgram's timeout ends the PowerShell (execFile kills the process it started; this one starts none of its own),
  // and the folder is then made again under a new name (installDsh), so nothing late reaches the new one.
  const result = await run(windowsPowerShellPath(systemRoot), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeoutMs: 60_000 })
  const line = (key: string): string | undefined => result.stdout.split(/\r?\n/).find((each) => each.startsWith(`${key} `))?.slice(key.length + 1).trim()
  const sid = line('sid')
  const before = line('before')
  const after = line('after')
  const error = line('error')
  if (result.code !== 0 || sid === undefined || !/^S-1-5-21(-[0-9]{1,10}){4}$/.test(sid) || before === undefined || after === undefined) return { failed: `Windows PowerShell did not give it (exit code ${String(result.code)}${error === undefined ? '' : `: ${error}`})` }
  const problem = readAheadProblem(before, after, sid)
  if (problem !== undefined) return { failed: problem }
  // Recorded before npm writes a file into the folder (the entry is on the empty folder alone until then): where the
  // grants after the install are not reached (the agent busy, the lock held, setup stopped), the record still names it,
  // so doctor, update's words and uninstall know of it. Where it cannot be recorded, the folder is made again.
  if (record !== undefined) {
    try {
      await record(sid)
    } catch (error) {
      return { failed: `its entry could not be recorded: ${messageOf(error)}` }
    }
  }
  return { sid }
}

/**
 * Record the read entry given ahead to DeepSeek Harness's folder (grantDshReadAhead) as setup records a planned grant
 * (withPlannedReads), under the access lock: by the folder's final name, dsh/<version>, as reapplyAccess names it
 * (its real path, so that its own record of the folder is the same entry).
 */
export async function recordReadAhead(paths: Pick<FieldbookPaths, 'stateDir'>, target: string, sid: string, { lockWaitMs = 30_000 }: { readonly lockWaitMs?: number | undefined } = {}): Promise<void> {
  const real = await realpath(dirname(target)).then((parent) => join(parent, basename(target)), () => target)
  const recordFile = accessRecordFile(paths.stateDir)
  await withAccessLock(paths.stateDir, async () => {
    const now = await readAccessRecord(recordFile)
    await writeAccessRecord(recordFile, { ...now, reads: withPlannedReads(now.reads, [{ path: real, aces: [ace('A', ['OI', 'CI'], RIGHTS.readExecute, sid)] }]) })
  }, { waitMs: lockWaitMs })
}

/** Take off a read entry given ahead (grantDshReadAhead) for another SID than the group's. @returns why it could not be. */
async function dropStrayReadAhead(native: WindowsNative, dshDir: string, readAheadSid: string | undefined, groupSid: string): Promise<string | undefined> {
  if (readAheadSid === undefined || readAheadSid === groupSid) return undefined
  try {
    await removeFromPath(native.backend(), dshDir, [dshReadAce(readAheadSid)])
    return undefined
  } catch (error) {
    return `the read entry given to DeepSeek Harness's folder before its install, for ${readAheadSid}, could not be taken off: ${messageOf(error)}`
  }
}

/** The calls through koffi in Fieldbook's copy of dsh. */
function nativeOf(koffi: string): WindowsNative {
  return {
    personSid: () => currentUserSid(koffi),
    groupSid: () => {
      try {
        return localGroupSid(koffi, WINDOWS_SANDBOX_GROUP)
      } catch {
        return undefined
      }
    },
    accountSids: () => [WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_NET_ACCOUNT].map((name) => localAccountSid(koffi, name)).filter((sid): sid is string => sid !== undefined),
    backend: () => nativeAclBackend(koffi),
    realPath: (path) => realpath(path),
    sidResolves: (sid) => sidResolves(koffi, sid),
  }
}

/**
 * Step 2, after DeepSeek Harness is installed (its koffi is what the calls go through), where the accounts are set up
 * for this person (askForWindowsSandbox, before the install): the runner installed, then every grant made again under
 * the group's SID. Never an administrator's prompt: that came before the install, or not at all.
 * @returns what was found and made, and what changed, in a few words each.
 */
export async function setUpWindowsSandbox(setup: WindowsSandboxSetup, before: WindowsSandboxFinding): Promise<{ readonly finding: WindowsSandboxFinding; readonly changes: readonly string[] }> {
  const { paths, say } = setup
  const changes: string[] = []
  const none = { windowsSandbox: true as const, unusable: {} }
  if (before.kind === 'refused' || before.kind === 'failed') return { finding: before, changes }
  const koffi = windowsKoffiFolder(setup.dshDir)
  if (setup.dryRun) {
    const runner = await installRunner(paths, { dryRun: true })
    if (runner.changed) say.note(`Would install Fieldbook's sandbox runner (${runner.path}), and give the sandbox read access to Fieldbook's Node, DeepSeek Harness and the runner.`)
    return { finding: { ...none, kind: 'needs-setup' }, changes }
  }
  if (before.accountsReady !== true) return { finding: { ...none, kind: 'failed', why: "the sandbox's accounts were not set up before DeepSeek Harness's install (a bug in Fieldbook)" }, changes }
  let native: WindowsNative
  let personSid: string
  try {
    native = setup.native ?? nativeOf(koffi)
    personSid = native.personSid()
  } catch (error) {
    const why = `Windows' calls (koffi, in Fieldbook's copy of DeepSeek Harness) could not be made: ${messageOf(error)}`
    return { finding: { ...none, kind: 'failed', why }, changes }
  }
  const runner = await installRunner(paths, { dryRun: false })
  if (runner.changed) {
    say.ok(`Installed Fieldbook's sandbox runner (${runner.path})`)
    changes.push("installed Fieldbook's sandbox runner")
  }
  // Every run: the reads, and every folder granted again under the group's SID now.
  const group = native.groupSid()
  if (group === undefined) return { finding: { ...none, kind: 'failed', why: `the group ${WINDOWS_SANDBOX_GROUP} is not there` }, changes }
  // The read entry given ahead of npm (grantDshReadAhead) names the group Windows PowerShell found by its name, and koffi
  // finds the same group by the same name. Were it another SID, that entry is taken off first, before anything else
  // here may stop short of the grants (carried down from the folder, it is written out of every file).
  const strayAhead = await dropStrayReadAhead(native, await realFolder(native, setup.dshDir), setup.readAheadSid, group)
  if (strayAhead !== undefined) return { finding: { ...none, kind: 'failed', why: strayAhead }, changes }
  const spelled = setup.env['USERPROFILE']
  if (spelled === undefined || !win32.isAbsolute(spelled)) return { finding: { ...none, kind: 'failed', why: 'USERPROFILE does not say where your profile folder is' }, changes }
  const record = { windowsRunner: runner.path, koffi, groupSid: group }
  const { home, readFolders } = await realReads(native, spelled, [setup.nodeDir, setup.dshDir, dirname(runner.path)])
  const recordFile = accessRecordFile(paths.stateDir)
  // Under the access lock, from the agent's stop to the record's write: never while the agent's supervisor may be
  // changing the same permissions, or reading or writing the same record (a supervisor that starts meanwhile waits).
  let outcome: Awaited<ReturnType<typeof reapplyAccess>> | 'busy' | 'locked' | { readonly error: unknown }
  try {
    outcome = await withAccessLock(paths.stateDir, async () => {
      if ((await setup.stopAgent()) === 'busy') return 'busy'
      let applied: Awaited<ReturnType<typeof reapplyAccess>>
      const started = Date.now()
      try {
        applied = await reapplyAccess(native.backend(), await readAccessRecord(recordFile), { groupSid: group, personSid, home, readFolders, accountSids: native.accountSids(), save: (planned) => writeAccessRecord(recordFile, planned) })
      } catch (error) {
        return { error }
      }
      // For the log (setup.log): how long the grants took, the read of DeepSeek Harness's folder among them.
      say.detail(`the sandbox's permissions given: ${((Date.now() - started) / 1000).toFixed(1)} s`)
      await writeAccessRecord(recordFile, applied.record)
      return applied
    }, { waitMs: setup.lockWaitMs ?? 30_000 })
  } catch (error) {
    if (!(error instanceof LockTimeoutError)) throw error
    outcome = 'locked'
  }
  if (outcome === 'busy' || outcome === 'locked') {
    // The grants made before stand; where they are not for this DeepSeek Harness, Node and group, commands fail
    // until setup runs again.
    const stale = accessStale(await readAccessRecord(recordFile), group, readFolders, home)
    say.warn(outcome === 'busy' ? ACCESS_SKIPPED_BUSY : ACCESS_SKIPPED_LOCKED, ...(stale ? [ACCESS_STALE] : []), ACCESS_SKIPPED_FIX)
    return { finding: { ...none, kind: 'works', record, why: stale ? ACCESS_STALE_WHY : ACCESS_KEPT_WHY, accessSkipped: stale ? 'stale' : 'kept' }, changes }
  }
  if ('error' in outcome) return { finding: { ...none, kind: 'failed', why: `the sandbox's permissions could not be given: ${messageOf(outcome.error)}` }, changes }
  const applied = outcome
  for (const problem of applied.failed.slice(0, 10)) say.detail(`not done: ${problem}`)
  const projects = applied.record.projects.length
  if (applied.failed.length > 0) say.warn(`Some of the sandbox's permissions could not be given (${applied.failed.length}): the folders concerned wait, or refuse commands, until they can.`)
  else say.ok(`The sandbox may read Fieldbook's Node, DeepSeek Harness and its runner${projects === 0 ? '' : `, and write in the ${projects === 1 ? 'folder' : `${projects} folders`} sessions ran in`}`)
  return { finding: { ...none, kind: 'works', record }, changes }
}

/**
 * update, after it installed DeepSeek Harness again: the sandbox's permissions given again as setup gives them each run
 * (reapplyAccess: the reads of Node, DeepSeek Harness and the runner, and every recorded folder), through koffi in the
 * DeepSeek Harness just installed, once the agent is stopped (StopAgentFirst).
 * @returns `done`; `busy` where a session runs, and nothing was given; `locked` where another process held the access
 * lock too long (nothing given); what went wrong otherwise.
 */
export async function grantWindowsReadsAgain(
  paths: FieldbookPaths,
  env: NodeJS.ProcessEnv,
  { nodeDir, dshDir }: { nodeDir: string; dshDir: string },
  { stopAgent, native: given, lockWaitMs = 30_000, readAheadSid }: { readonly stopAgent: StopAgentFirst; readonly native?: WindowsNative | undefined; readonly lockWaitMs?: number | undefined; readonly readAheadSid?: string | undefined },
): Promise<'done' | 'busy' | 'locked' | { readonly failed: string }> {
  const home = env['USERPROFILE']
  try {
    const native = given ?? nativeOf(windowsKoffiFolder(dshDir))
    const groupSid = native.groupSid()
    if (groupSid === undefined) return { failed: `the group ${WINDOWS_SANDBOX_GROUP} is not there` }
    // A read entry given ahead for another SID, taken off first (as setup's step 2 does).
    const strayAhead = await dropStrayReadAhead(native, await realFolder(native, dshDir), readAheadSid, groupSid)
    if (strayAhead !== undefined) return { failed: strayAhead }
    if (home === undefined || !win32.isAbsolute(home)) return { failed: 'USERPROFILE does not say where your profile folder is' }
    const personSid = native.personSid()
    const recordFile = accessRecordFile(paths.stateDir)
    const real = await realReads(native, home, [nodeDir, dshDir, dirname(windowsRunnerPath(paths.dataDir))])
    // Under the access lock, from the agent's stop to the record's write (as setup's step 2).
    return await withAccessLock(paths.stateDir, async () => {
      if ((await stopAgent()) === 'busy') return 'busy'
      const applied = await reapplyAccess(native.backend(), await readAccessRecord(recordFile), { groupSid, personSid, home: real.home, readFolders: real.readFolders, accountSids: native.accountSids(), save: (planned) => writeAccessRecord(recordFile, planned) })
      await writeAccessRecord(recordFile, applied.record)
      return applied.failed.length === 0 ? 'done' : { failed: applied.failed.slice(0, 3).join('; ') }
    }, { waitMs: lockWaitMs })
  } catch (error) {
    if (error instanceof LockTimeoutError) return 'locked'
    return { failed: messageOf(error) }
  }
}

/** What uninstall did of the sandbox: lines for its report, and whether everything went. */
export interface WindowsSandboxRemoval {
  readonly done: readonly string[]
  readonly problems: readonly string[]
}

/** The person's SID, from Windows PowerShell (no koffi needed: uninstall may run without DeepSeek Harness). */
export async function personSidOf(run: RunProgram, systemRoot: string): Promise<string | undefined> {
  const script = '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'
  const result = await run(windowsPowerShellPath(systemRoot), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
  const sid = result.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? ''
  return result.code === 0 && /^S-1-(5-21|12-1)(-[0-9]{1,10}){4}$/.test(sid) ? sid : undefined
}

/**
 * Whether a read grant's folder is in Fieldbook's own install, which uninstall removes whole: a version of its Node or
 * of DeepSeek Harness (node/<version>, dsh/<version>), or the runner's folder (data/windows). Not node/ or dsh/
 * themselves, nor anything above them: those are on the way, and their entries (each on that folder alone) cost
 * nothing to take back. Compared as Windows compares names; a path that is spelled otherwise (through a link) is not
 * taken for one, and its grant is taken back first, as any other.
 */
export function inOwnInstall(paths: Pick<FieldbookPaths, 'dataDir' | 'nodeFolder' | 'dshFolder'>, path: string): boolean {
  const spelled = (text: string): string => text.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  const at = spelled(path)
  const runner = spelled(setupScriptsFolder(paths))
  return [paths.nodeFolder, paths.dshFolder].some((folder) => at.startsWith(`${spelled(folder)}\\`)) || at === runner || at.startsWith(`${runner}\\`)
}

/**
 * Whether every SID the entries name no longer names anything here (sidResolves): koffi's look, after the elevated
 * step's report. Without the call (tests that give none), never.
 */
export function groupsGone(native: WindowsNative, reads: readonly { readonly added: readonly string[] }[]): boolean {
  const lookup = native.sidResolves
  if (lookup === undefined) return false
  const sids = [...new Set(reads.flatMap((entry) => entry.added.map((text) => parseAce(text).sid)))]
  try {
    return sids.every((sid) => !lookup(sid))
  } catch {
    return false
  }
}

/** Seconds, for the log's and the report's timings. */
function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

/**
 * Uninstall: what Fieldbook gave the sandbox taken back, as the person (with what the accounts made in each folder
 * given to the person), then the elevated step's undo (one UAC prompt), its report, and the passwords kept with DPAPI
 * removed. The accounts and the group are removed only once every grant is taken back: a grant left to a group that is
 * then gone (its SID unresolvable) could never be found and taken back by name again. So where a grant could not be
 * taken back, or could not even be tried (no koffi: DeepSeek Harness gone), the accounts stay, and that is a problem
 * the caller stops on; and the elevated step is always told whose they are, and leaves another person's (exit 8).
 *
 * But for the reads on Fieldbook's own install (inOwnInstall: its Node, DeepSeek Harness and the runner's folder), which
 * uninstall removes right after this: those are left until the elevated step has removed the group, and then never
 * taken back. Taking back the entry on DeepSeek Harness's folder makes Windows write it out of each of its 95,000
 * files, only for the files to be deleted next: on CI 52403867563 that was 27.0 s of the 31.2 s the take-back took
 * (a 20,000-file project's 3.3 s, Node's 0.2 s, the rest nothing), and 39.8 of 40.2 s; it was 42 to 47 s on the VMs. Once the group is
 * gone, its entries let no one do anything: Windows does not give a removed group's SID to another (a local group's
 * relative ID is never used again), so whatever of those folders is not removed (a file held open, the removal after
 * this command ends stopped) is left with entries for no one, not granted to the sandbox. Gone means both: the elevated
 * step's report says it removed the group (its exit 0 alone does not: it keeps a group of that name whose description
 * is not Fieldbook's), and koffi finds that no SID the entries name names anything now (groupsGone). Where the group
 * stays (the elevated step failed, was not run, or kept it, or the accounts are another person's on this computer),
 * those reads are taken back after all, after the elevated step and before this returns, as every other.
 */
export async function removeWindowsSandbox(context: WindowsSandboxContext & { readonly dshDir: string | undefined; readonly say: WindowsSay; readonly native?: WindowsSandboxSetup['native']; readonly lockWaitMs?: number }): Promise<WindowsSandboxRemoval> {
  const done: string[] = []
  const problems: string[] = []
  const { paths } = context
  const recordFile = accessRecordFile(paths.stateDir)
  const record = await readAccessRecord(recordFile)
  const granted = record.projects.length > 0 || record.reads.length > 0
  const own = (path: string): boolean => inOwnInstall(paths, path)
  let native: NonNullable<WindowsSandboxSetup['native']> | undefined
  // Whether the grants were gone through (each taken back or not), not given up on before (the access lock, koffi).
  let tookBack = false
  if (granted) {
    if (context.dshDir === undefined) problems.push("the sandbox's permissions on your folders could not be taken back: DeepSeek Harness, whose koffi takes them back, is not installed (run setup.cmd again, then uninstall)")
    else {
      try {
        native = context.native ?? nativeOf(windowsKoffiFolder(context.dshDir))
        const calls = native
        const times: string[] = []
        const started = Date.now()
        // Under the access lock, the record read again inside it: never beside a supervisor reading or writing it.
        const removed = await withAccessLock(paths.stateDir, async () => {
          const result = await removeAllAccess(calls.backend(), await readAccessRecord(recordFile), { owners: calls.accountSids(), keepReads: own, timed: (path, ms) => times.push(`${path} ${seconds(ms)}`) })
          await writeAccessRecord(recordFile, result.record)
          return result
        }, { waitMs: context.lockWaitMs ?? 30_000 })
        for (const note of removed.notes) context.say.detail(note)
        // For the log: how long each folder took (uninstall's own timings, as setup.log has setup's).
        context.say.detail(`the sandbox's permissions taken back: ${seconds(Date.now() - started)} (${times.join('; ')})`)
        tookBack = true
        const which = record.projects.length === 0 ? "the folders on the way to Fieldbook's own" : record.projects.length === 1 ? 'one folder' : `${record.projects.length} folders`
        if (removed.failed.length === 0) done.push(`Took back the sandbox's permissions on ${which} (${seconds(Date.now() - started)})`)
        else problems.push(`some of the sandbox's permissions could not be taken back (${removed.failed.slice(0, 3).join('; ')})`)
      } catch (error) {
        if (error instanceof LockTimeoutError) problems.push(`the sandbox's permissions on your folders were not taken back: ${error.message}`)
        else problems.push(`Windows' calls (koffi) could not be made, so the sandbox's permissions on your folders were not taken back: ${messageOf(error)}`)
      }
    }
  }
  let reportedGroupRemoved = false
  const registry = await readSandboxRegistry(context.run, context.systemRoot)
  if (registry !== undefined && problems.length > 0) {
    problems.push("so the sandbox's accounts were left, until those permissions are taken back")
  } else if (registry !== undefined) {
    const personSid = await personSidOf(context.run, context.systemRoot)
    if (personSid === undefined) problems.push("your account's SID could not be told, so the sandbox's accounts were left")
    else if (registry.personSid !== undefined && registry.personSid !== personSid) {
      done.push("Left the sandbox's accounts as they are: they are set up for another person on this computer")
    } else {
      const scripts = await writeSetupScripts(paths, context.systemRoot)
      context.say.asking?.()
      const handoff = newHandoff()
      const code = await elevatedStep(context.run, scripts.elevated, { mode: 'uninstall', personSid, handoff })
      const report = elevatedRan(code) ? await personStep(context.run, scripts.person, { mode: 'report', handoff }) : undefined
      for (const line of report?.lines ?? []) context.say.detail(`${line.what}: ${line.text}`)
      if (code === ELEVATED_EXIT.ok) {
        // Gone only where its report says it removed the group, and none of the SIDs the entries left name is still
        // there: exit 0 also means the step kept a group of that name that Fieldbook did not make (its description).
        reportedGroupRemoved = (report?.lines ?? []).some((line) => line.what === 'removed' && line.text === `the group ${WINDOWS_SANDBOX_GROUP}`)
        done.push(reportedGroupRemoved ? "Removed the sandbox's accounts, their group and Windows' network filters for them" : "Removed the sandbox's accounts and Windows' network filters for them")
      } else if (code === ELEVATED_EXIT.otherPerson) done.push("Left the sandbox's accounts as they are: they are set up for another person on this computer")
      else problems.push(`the sandbox's accounts were not removed: ${elevatedExitMessage(code)}`)
    }
  }
  // The reads on Fieldbook's own install, left above: with the group gone they name no one, and the folders go next;
  // where it stays, they are taken back now.
  const left = tookBack ? (await readAccessRecord(recordFile)).reads.filter((entry) => own(entry.path)) : []
  const groupRemoved = reportedGroupRemoved && native !== undefined && groupsGone(native, left)
  if (left.length > 0 && groupRemoved) {
    done.push("Left the entries on Fieldbook's own Node, DeepSeek Harness and runner, which are removed next: the group they named is gone")
  } else if (left.length > 0 && native !== undefined) {
    const calls = native
    const started = Date.now()
    try {
      const removed = await withAccessLock(paths.stateDir, async () => {
        const now = await readAccessRecord(recordFile)
        const result = await removeAllAccess(calls.backend(), { v: 1, projects: [], reads: now.reads.filter((entry) => own(entry.path)) })
        await writeAccessRecord(recordFile, { ...now, reads: [...now.reads.filter((entry) => !own(entry.path)), ...result.record.reads] })
        return result
      }, { waitMs: context.lockWaitMs ?? 30_000 })
      context.say.detail(`the sandbox's permissions on Fieldbook's own install taken back: ${seconds(Date.now() - started)}`)
      if (removed.failed.length === 0) done.push(`Took back the sandbox's permissions on Fieldbook's own Node, DeepSeek Harness and runner (${seconds(Date.now() - started)})`)
      else problems.push(`some of the sandbox's permissions on Fieldbook's own install could not be taken back (${removed.failed.slice(0, 3).join('; ')})`)
    } catch (error) {
      problems.push(`the sandbox's permissions on Fieldbook's own install were not taken back: ${messageOf(error)}`)
    }
  }
  // The passwords kept for the person go once nothing of the sandbox is left to them (they let setup run again).
  if (problems.length === 0) {
    try {
      const scripts = await writeSetupScripts(paths, context.systemRoot)
      const forgot = await personStep(context.run, scripts.person, { mode: 'forget', configDir: paths.configDir })
      if (forgot.lines.some((line) => line.what === 'removed')) done.push("Removed the sandbox accounts' passwords kept for you")
    } catch (error) {
      problems.push(`the sandbox accounts' passwords kept for you could not be removed: ${messageOf(error)}`)
    }
  }
  return { done, problems }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
