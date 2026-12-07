// Setup's one elevated step on Windows, and its undo: what the fieldbook command runs and how. The steps themselves are
// PowerShell (setup/windows/sandbox-elevated.ps1 and sandbox-person.ps1, which say what they do): Windows PowerShell 5.1
// is in every Windows 10 and 11, signed by Microsoft, and is what the administrator's UAC prompt names; the accounts,
// logon rights, profiles and filtering platform are reached through C# it compiles. Nothing of the person's runs as
// an administrator (Fieldbook's own Node and koffi live in the person's profile, which the person, or a program of
// theirs, may change; PowerShell's modules are kept to its own folder). That holds where another administrator answers
// the prompt, as for a standard user. Where the person answers their own prompt, UAC is no boundary against what
// already runs as them (their HKCU\Environment can steer any elevated program they start), and nothing more is
// claimed there.
//
// How it runs (W5 puts it into `fieldbook setup` and `fieldbook uninstall`; each piece here is tested alone):
// 1. checkSandbox (D7): sandbox-person.ps1 -Check, as the person. strongSandboxRefusal says why the strong sandbox
//    cannot run here (Secondary Logon turned off; DPAPI unavailable in a sign-in without a password; PowerShell in
//    Constrained Language Mode), before any prompt.
// 2. The elevated step: a new handoff number (newHandoff), then elevatedLaunch: Windows PowerShell, as the person, asks
//    Windows to start Windows PowerShell elevated (UAC), with a short command (elevatedBootstrap) that reads the
//    script's file once, checks its SHA-256 against the one built into this Fieldbook (windows-setup-scripts.ts), and
//    runs what it read with the person's SID and the handoff number: never a file that may have changed between the
//    check and the run.
// 3. sandbox-person.ps1 -Store, as the person: the passwords kept with DPAPI where the runner reads them
//    (windowsSandboxAccounts), the handoff folder removed, the elevated step's report shown.
// Uninstall: the elevated step with -Uninstall (and a handoff number for its report), sandbox-person.ps1 -Report, then
// -Forget.
import { randomBytes } from 'node:crypto'
import { win32 } from 'node:path'
import { WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_GROUP, WINDOWS_SANDBOX_NET_ACCOUNT } from '@fieldbook/shared'

export { WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_GROUP, WINDOWS_SANDBOX_NET_ACCOUNT }

/** The folder in ProgramData the elevated step hands the passwords and its report over in: this, then the number. */
export const WINDOWS_HANDOFF_PREFIX = 'Fieldbook-handoff-'

/** The elevated step's exit codes (sandbox-elevated.ps1), and the bootstrap's own. */
export const ELEVATED_EXIT = {
  ok: 0,
  usage: 2,
  notAdministrator: 3,
  noSecondaryLogon: 4,
  failed: 5,
  profileInUse: 6,
  notOurs: 7,
  /** The sandbox's accounts are set up for another person on this computer (one person per computer, for now). */
  otherPerson: 8,
  changedScript: 9,
  /** Windows could not start the elevated step at all (no prompt could be shown: no desktop, a policy). */
  launchFailed: 10,
  /** The elevated step started, and its end (its exit code) could not be told: it may have run, in part or whole. */
  endUnknown: 11,
  /**
   * The UAC prompt was answered no, or not answered in time (ERROR_CANCELLED: Windows gives the same code for both, and
   * nothing that tells them apart).
   */
  cancelled: 1223,
} as const

/** sandbox-person.ps1's exit codes. */
export const PERSON_EXIT = { ok: 0, usage: 2, noDpapi: 4, failed: 5, changedScript: 9 } as const

/** Windows PowerShell 5.1, where every Windows 10 and 11 has it. */
export function windowsPowerShellPath(systemRoot: string): string {
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** A new handoff number: 32 lowercase hex digits (128 random bits), so that nobody else can make the folder first. */
export function newHandoff(): string {
  return randomBytes(16).toString('hex')
}

/** Whether a string is a handoff number. */
export function isHandoff(text: string): boolean {
  return /^[0-9a-f]{32}$/.test(text)
}

/** Whether a string is the SID of a person's account: local, Microsoft or domain (S-1-5-21-…), or Entra ID (S-1-12-1-…). */
export function isPersonSid(text: string): boolean {
  return /^S-1-(5-21|12-1)(-[0-9]{1,10}){4}$/.test(text)
}

/** A plain absolute path of a drive (C:\…), as the scripts take them: no device or UNC form, no `.` or `..`. */
export function isPlainWindowsPath(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (!/^[A-Za-z]:\\/.test(path) || path.length > 1024 || /[\0-\x1f"*?<>|/:]/.test(path.slice(2))) return false
  const parts = path.slice(3).replace(/\\+$/, '').split('\\')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

/** Where the elevated step hands over (sandbox-person.ps1 finds the same folder). */
export function handoffFolder(programData: string, handoff: string): string {
  return win32.join(programData, `${WINDOWS_HANDOFF_PREFIX}${handoff}`)
}

export type ElevatedRequest =
  | { readonly mode: 'install'; readonly personSid: string; readonly handoff?: string | undefined }
  | { readonly mode: 'uninstall'; readonly personSid?: string | undefined; readonly handoff?: string | undefined }

/**
 * The elevated step's arguments, checked here as the script checks them again.
 * @throws when the SID or the handoff number is not one.
 */
export function elevatedArguments(request: ElevatedRequest): string[] {
  const { personSid, handoff } = request
  if ((request.mode === 'install' || handoff !== undefined) && (personSid === undefined || !isPersonSid(personSid))) throw new Error('windows sandbox: the person\'s SID is not one.')
  if (handoff !== undefined && !isHandoff(handoff)) throw new Error('windows sandbox: the handoff number is not 32 hex digits.')
  if (request.mode === 'uninstall' && personSid !== undefined && handoff === undefined) throw new Error('windows sandbox: uninstall takes the person\'s SID only with a handoff number.')
  return [
    request.mode === 'install' ? '-Install' : '-Uninstall',
    ...(personSid !== undefined ? ['-PersonSid', personSid] : []),
    ...(handoff !== undefined ? ['-Handoff', handoff] : []),
  ]
}

export type PersonRequest =
  | { readonly mode: 'check' }
  | { readonly mode: 'store'; readonly handoff: string; readonly configDir: string }
  | { readonly mode: 'report'; readonly handoff: string }
  | { readonly mode: 'forget'; readonly configDir: string }

/**
 * The person's step's arguments, checked.
 * @throws when the handoff number or the configuration folder is not one.
 */
export function personArguments(request: PersonRequest): string[] {
  switch (request.mode) {
    case 'check':
      return ['-Check']
    case 'report':
      if (!isHandoff(request.handoff)) throw new Error('windows sandbox: the handoff number is not 32 hex digits.')
      return ['-Report', '-Handoff', request.handoff]
    case 'store':
    case 'forget': {
      if (!isPlainWindowsPath(request.configDir)) throw new Error('windows sandbox: the configuration folder is not a plain absolute path.')
      if (request.mode === 'forget') return ['-Forget', '-ConfigDir', request.configDir]
      if (!isHandoff(request.handoff)) throw new Error('windows sandbox: the handoff number is not 32 hex digits.')
      return ['-Store', '-Handoff', request.handoff, '-ConfigDir', request.configDir]
    }
  }
}

/** A string in PowerShell's single quotes (which are ' and the typographic ones too: each doubled inside). */
export function quoted(text: string): string {
  return `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, (quote) => quote + quote)}'`
}

/**
 * The command Windows PowerShell runs to run a script of setup's: read the file once, check its SHA-256, run what was
 * read (a script block made from those bytes) with the arguments, and end with its exit code. A file whose SHA-256 is
 * not the one built in is not run: exit 9.
 * @throws when the path is not plain, the SHA-256 not 64 hex digits, or an argument has a character it does not take.
 */
export function bootstrapCommand(scriptPath: string, sha256: string, args: readonly string[]): string {
  if (!isPlainWindowsPath(scriptPath)) throw new Error('windows sandbox: the script\'s path is not a plain absolute path.')
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('windows sandbox: the SHA-256 is not 64 hex digits.')
  // The arguments are the scripts' options and checked values (SIDs, hex, plain paths): no control character.
  // eslint-disable-next-line no-control-regex
  if (!args.every((arg) => arg !== '' && !/[\0-\x1f\x7f]/.test(arg))) throw new Error('windows sandbox: an argument is empty or has a control character.')
  const rendered = args.map((arg) => (/^-[A-Za-z]+$/.test(arg) ? arg : quoted(arg))).join(' ')
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    // Its output, read by the fieldbook command, in UTF-8 (Windows PowerShell 5.1 writes the console's code page, which
    // spoils a name or a path outside it). Only ever run with its output piped, so no console's code page changes.
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    // Modules from PowerShell's own folder only: the person's Documents\WindowsPowerShell\Modules comes first otherwise,
    // and a cmdlet the script calls would load from there.
    "$env:PSModulePath = Join-Path $PSHOME 'Modules'",
    `$bytes = [IO.File]::ReadAllBytes(${quoted(scriptPath)})`,
    '$sha = [Security.Cryptography.SHA256]::Create()',
    "$digest = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })",
    `if ($digest -ne '${sha256}') { [Console]::Out.WriteLine('failed: the script is not the one this Fieldbook was built with, so it was not run'); exit ${String(ELEVATED_EXIT.changedScript)} }`,
    `& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($bytes))) ${rendered}`,
    'exit $LASTEXITCODE',
  ].join('\n')
}

/** A command for PowerShell's -EncodedCommand: UTF-16LE, in base64 (no quoting rules in between). */
export function encodePowerShell(command: string): string {
  return Buffer.from(command, 'utf16le').toString('base64')
}

/** The options every Windows PowerShell of setup's starts with. */
const POWERSHELL_OPTIONS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']

export interface ScriptRun {
  /** Windows PowerShell (windowsPowerShellPath). */
  readonly powershell: string
  /** Where setup wrote the script (its text is the one built in). */
  readonly scriptPath: string
  /** The SHA-256 built in (windows-setup-scripts.ts). */
  readonly sha256: string
}

/** How to run the person's step: Windows PowerShell, as the person, with the bootstrap. @throws as its parts do. */
export function personLaunch(run: ScriptRun, request: PersonRequest): string[] {
  return [run.powershell, ...POWERSHELL_OPTIONS, '-EncodedCommand', encodePowerShell(bootstrapCommand(run.scriptPath, run.sha256, personArguments(request)))]
}

/**
 * How to run the elevated step from the person's unelevated process: Windows PowerShell asks Windows to start Windows
 * PowerShell elevated (.NET's Process.Start with the verb runas, through the shell: the UAC prompt) with the bootstrap,
 * waits for it, and ends with its exit code; 1223 when the prompt was answered no (or not in time), 10 when Windows
 * could not start it at all.
 * Its output is not seen (an elevated process cannot write into an unelevated one's): the report comes through the
 * handoff folder.
 *
 * Not Start-Process -Verb RunAs: Windows PowerShell 5.1's turns the Win32Exception it gets into an
 * InvalidOperationException made from its message alone (no InnerException, no error code), so the person's no could be
 * told only by the words of the message, in the language of Windows. Process.Start's Win32Exception keeps its
 * NativeErrorCode (PowerShell wraps it, as the InnerException of a MethodInvocationException).
 * @throws as its parts do.
 */
export function elevatedLaunch(run: ScriptRun, request: ElevatedRequest): string[] {
  if (!isPlainWindowsPath(run.powershell)) throw new Error('windows sandbox: PowerShell\'s path is not a plain absolute path.')
  const inner = [...POWERSHELL_OPTIONS, '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShell(bootstrapCommand(run.scriptPath, run.sha256, elevatedArguments(request)))].join(' ')
  const outer = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    '$si = New-Object System.Diagnostics.ProcessStartInfo',
    `$si.FileName = ${quoted(run.powershell)}`,
    `$si.Arguments = ${quoted(inner)}`,
    "$si.Verb = 'runas'",
    '$si.UseShellExecute = $true',
    '$si.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden',
    // The start alone: 1223 (ERROR_CANCELLED) is the prompt answered no, or left until it went; anything else is Windows
    // not starting it at all.
    'try {',
    '  $p = [System.Diagnostics.Process]::Start($si)',
    '} catch {',
    '  $e = $_.Exception; while ($e -and -not ($e -is [ComponentModel.Win32Exception])) { $e = $e.InnerException }',
    `  if ($e -and $e.NativeErrorCode -eq 1223) { exit ${String(ELEVATED_EXIT.cancelled)} }`,
    "  $why = if ($e) { $e.Message } else { $_.Exception.Message }",
    "  [Console]::Out.WriteLine('failed: Windows could not start the elevated step: ' + ($why -replace '\\s+', ' '))",
    `  exit ${String(ELEVATED_EXIT.launchFailed)}`,
    '}',
    // None when the shell handed the start to a process already running: not the case for powershell.exe.
    `if ($null -eq $p) { [Console]::Out.WriteLine('failed: Windows could not start the elevated step: it gave no process to wait for'); exit ${String(ELEVATED_EXIT.launchFailed)} }`,
    // Started: whatever goes wrong now, it may have run, and its handoff is to be collected (not 10, nor 1223).
    'try {',
    '  $p.WaitForExit()',
    '  exit $p.ExitCode',
    '} catch {',
    "  [Console]::Out.WriteLine('failed: the elevated step started, and its end could not be told: ' + ($_.Exception.Message -replace '\\s+', ' '))",
    `  exit ${String(ELEVATED_EXIT.endUnknown)}`,
    '}',
  ].join('\n')
  return [run.powershell, ...POWERSHELL_OPTIONS, '-EncodedCommand', encodePowerShell(outer)]
}

/** What sandbox-person.ps1 -Check found. */
export interface SandboxCheck {
  readonly dpapi: boolean
  readonly dpapiError: string
  /** The Secondary Logon service's start type: Manual, Automatic, Disabled, or Missing. */
  readonly seclogon: string
  /** PowerShell's language mode in the person's sign-in: FullLanguage, or ConstrainedLanguage under application control. */
  readonly languageMode: string
  /** The person's SID, where it is one (isPersonSid). */
  readonly personSid: string | undefined
  /** The SID of the sandbox's group on this computer, where it is there. */
  readonly groupSid: string | undefined
  /** The SIDs of the sandbox's accounts on this computer that are there (none, one or both). */
  readonly accountSids: readonly string[]
  /** Why the group's or the accounts' lookup failed, other than their absence; '' where none did. */
  readonly lookupError: string
}

/** sandbox-person.ps1 -Check's line (the first that is a JSON object), or undefined when there is none. */
export function parseSandboxCheck(text: string): SandboxCheck | undefined {
  try {
    const line = text.split(/\r?\n/).find((each) => each.startsWith('{'))
    if (line === undefined) return undefined
    const value: unknown = JSON.parse(line)
    if (value === null || typeof value !== 'object') return undefined
    const { dpapi, dpapiError, seclogon, languageMode, personSid, groupSid, accountSids, lookupError } = value as Record<string, unknown>
    if (typeof dpapi !== 'boolean' || typeof seclogon !== 'string' || typeof languageMode !== 'string') return undefined
    const localSid = (sid: unknown): sid is string => typeof sid === 'string' && /^S-1-5-21(-[0-9]{1,10}){4}$/.test(sid)
    // Windows PowerShell 5.1 may write an array of one as that one.
    const accounts = (Array.isArray(accountSids) ? accountSids : [accountSids]).filter(localSid)
    return {
      dpapi,
      dpapiError: typeof dpapiError === 'string' ? dpapiError : '',
      seclogon,
      languageMode,
      personSid: typeof personSid === 'string' && isPersonSid(personSid) ? personSid : undefined,
      groupSid: localSid(groupSid) ? groupSid : undefined,
      accountSids: accounts,
      lookupError: typeof lookupError === 'string' ? lookupError : '',
    }
  } catch {
    return undefined
  }
}

/**
 * D7: why the strong sandbox cannot run on this computer, in this sign-in; undefined when it can. There is no weaker
 * sandbox shown as protection in its place.
 */
export function strongSandboxRefusal(check: SandboxCheck): string | undefined {
  if (check.seclogon === 'Missing' || check.seclogon === 'Disabled') {
    return "Windows' Secondary Logon service is turned off on this computer (or not there). Fieldbook's sandbox runs each of the agent's commands as an account of its own through that service, so it cannot run here. Whoever manages this computer can set Secondary Logon back to Manual (Services), then run setup again."
  }
  if (check.languageMode !== 'FullLanguage') {
    return `PowerShell runs in ${check.languageMode === '' ? 'a restricted language mode' : check.languageMode} on this computer (an application control policy), which refuses what Fieldbook's setup needs to make its sandbox (compiling the Windows calls it makes), so the sandbox cannot be set up here. Whoever manages this computer would have to allow it.`
  }
  if (!check.dpapi) {
    return `This Windows sign-in cannot keep secrets with DPAPI${check.dpapiError === '' ? '' : ` (${check.dpapiError})`}: that happens when you signed in without a password, as with an SSH key. Fieldbook's sandbox keeps its account's password that way, so it cannot run in this sign-in. Sign in to Windows itself (with your password, PIN or face), then run setup again there.`
  }
  return undefined
}

/** A line of a step's report: made, changed, removed, kept, note or failed, and what. */
export interface ReportLine {
  readonly what: 'made' | 'changed' | 'removed' | 'kept' | 'note' | 'failed'
  readonly text: string
}

/** The lines of a step's report (its output, or report.txt), those it knows; others are left out. */
export function parseReport(text: string): ReportLine[] {
  const lines: ReportLine[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^(made|changed|removed|kept|note|failed): (.+)$/.exec(line)
    if (match !== null) lines.push({ what: match[1] as ReportLine['what'], text: match[2] ?? '' })
  }
  return lines
}

/** What an exit code of the elevated step means, for a person. */
export function elevatedExitMessage(code: number | null): string {
  switch (code) {
    case ELEVATED_EXIT.ok:
      return 'done'
    case ELEVATED_EXIT.cancelled:
      return 'the administrator prompt was answered no, or not answered in time, so nothing was changed'
    case ELEVATED_EXIT.notAdministrator:
      return 'it did not run as an administrator, so nothing was changed'
    case ELEVATED_EXIT.noSecondaryLogon:
      return "Windows' Secondary Logon service is turned off, so the sandbox cannot run here; nothing was changed. Set Secondary Logon to Manual (Services), then run setup again"
    case ELEVATED_EXIT.profileInUse:
      return 'a sandbox account\'s profile is still in use by Windows: restart the computer, then run this again'
    case ELEVATED_EXIT.notOurs:
      return 'an account or group with the sandbox\'s name is on this computer and Fieldbook did not make it, so nothing was changed'
    case ELEVATED_EXIT.otherPerson:
      return "Fieldbook's sandbox on this computer is set up for another person's Windows account, and it serves one person per computer for now, so nothing was changed"
    case ELEVATED_EXIT.changedScript:
      return 'the script on disk is not the one this Fieldbook was built with, so it was not run'
    case ELEVATED_EXIT.launchFailed:
      return 'Windows could not start the administrator step (no prompt could be shown), so nothing was changed'
    case ELEVATED_EXIT.endUnknown:
      return 'it started, and how it ended could not be told: its report says what was done'
    case ELEVATED_EXIT.failed:
      return 'it failed part way: its report says what was done and what failed'
    case ELEVATED_EXIT.usage:
      return 'it was not given what it needs (a bug in Fieldbook)'
    default:
      return `it ended with exit code ${String(code)}, which Fieldbook does not know: what it did, if anything, is not known`
  }
}
