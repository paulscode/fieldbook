// Setup's elevated step on Windows and the person's side of it (windows-sandbox.ts, setup/windows/*.ps1): what is
// decided before Windows is asked anything. What the scripts then do to Windows (accounts, rights, profiles, filters)
// needs Windows itself: test/windows/setup/, run on the Windows VM. Where PowerShell 7 is installed (pwsh: GitHub's
// Ubuntu runners have it), the scripts are parsed with it, their argument checks run, and the bootstrap is run too.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_GROUP, WINDOWS_SANDBOX_NET_ACCOUNT, windowsSandboxAccounts } from '@fieldbook/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DPAPI_ENTROPY } from '../../../shared/windows/fieldbook-sandbox.mjs'
import {
  bootstrapCommand, ELEVATED_EXIT, elevatedArguments, elevatedExitMessage, elevatedLaunch, encodePowerShell, handoffFolder, isPersonSid, isPlainWindowsPath,
  newHandoff, parseReport, parseSandboxCheck, personArguments, personLaunch, quoted, strongSandboxRefusal, WINDOWS_HANDOFF_PREFIX, windowsPowerShellPath,
} from '../src/windows-sandbox.ts'
import { WINDOWS_ELEVATED_SHA256, WINDOWS_ELEVATED_SOURCE, WINDOWS_PERSON_SHA256, WINDOWS_PERSON_SOURCE } from '../src/windows-setup-scripts.ts'

const ELEVATED = new URL('../../windows/sandbox-elevated.ps1', import.meta.url)
const PERSON = new URL('../../windows/sandbox-person.ps1', import.meta.url)
const SID = 'S-1-5-21-4075944786-3062019446-399701093-1001'
const HANDOFF = '0123456789abcdef0123456789abcdef'
const CONFIG = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\config'
const RUN = { powershell: windowsPowerShellPath('C:\\Windows'), scriptPath: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\windows\\sandbox-elevated.ps1', sha256: 'a'.repeat(64) }

const decode = (base64: string): string => Buffer.from(base64, 'base64').toString('utf16le')
const pwsh = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', 'exit 0']).status === 0
// CI's checks job sets FIELDBOOK_REQUIRE_PWSH: there, a skip would hide that the scripts were never run.
if (process.env['FIELDBOOK_REQUIRE_PWSH'] === '1' && !pwsh) throw new Error('FIELDBOOK_REQUIRE_PWSH is set, and there is no pwsh here to run the scripts with')

describe('the scripts built in', () => {
  it('are the files in setup/windows (scripts/windows-setup-digest.mjs keeps them together)', () => {
    for (const [file, source, sha256] of [[ELEVATED, WINDOWS_ELEVATED_SOURCE, WINDOWS_ELEVATED_SHA256], [PERSON, WINDOWS_PERSON_SOURCE, WINDOWS_PERSON_SHA256]] as const) {
      const bytes = readFileSync(file)
      expect(source).toBe(bytes.toString('utf8'))
      expect(sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    }
  })

  it('are ASCII, so that Windows PowerShell 5.1 reads them the same whichever way they are run', () => {
    for (const source of [WINDOWS_ELEVATED_SOURCE, WINDOWS_PERSON_SOURCE]) {
      // eslint-disable-next-line no-control-regex
      expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(source)).toBe(true)
    }
  })

  it("name the accounts, the group, the handoff folder and the DPAPI entropy as the runner and this module do", () => {
    expect(WINDOWS_ELEVATED_SOURCE).toContain(`$Accounts = @('${WINDOWS_SANDBOX_ACCOUNT}', '${WINDOWS_SANDBOX_NET_ACCOUNT}')`)
    expect(WINDOWS_ELEVATED_SOURCE).toContain(`$Offline = '${WINDOWS_SANDBOX_ACCOUNT}'`)
    expect(WINDOWS_ELEVATED_SOURCE).toContain(`$Group = '${WINDOWS_SANDBOX_GROUP}'`)
    expect(WINDOWS_PERSON_SOURCE).toContain(`$Accounts = @('${WINDOWS_SANDBOX_ACCOUNT}', '${WINDOWS_SANDBOX_NET_ACCOUNT}')`)
    expect(WINDOWS_PERSON_SOURCE).toContain(`$Entropy = '${DPAPI_ENTROPY}'`)
    for (const source of [WINDOWS_ELEVATED_SOURCE, WINDOWS_PERSON_SOURCE]) expect(source).toContain(`$HandoffPrefix = '${WINDOWS_HANDOFF_PREFIX}'`)
    // Where -Store keeps them is where the runner reads them.
    expect(windowsSandboxAccounts(CONFIG).offline.passwordFile).toBe(`${CONFIG}\\${WINDOWS_SANDBOX_ACCOUNT}.dpapi`)
    expect(WINDOWS_PERSON_SOURCE).toContain('Join-Path $ConfigDir "$name.dpapi"')
  })

  it('ends with the exit codes this module knows, each where the script says why', () => {
    const lines = WINDOWS_ELEVATED_SOURCE.split('\n')
    for (const [name, code, why] of [
      ['usage', 2, '-PersonSid must be'],
      ['notAdministrator', 3, 'must run as an administrator'],
      ['noSecondaryLogon', 4, 'Secondary Logon (the seclogon service) is turned off'],
      ['failed', 5, 'could not be compiled'],
      ['profileInUse', 6, 'is in use by Windows'],
      ['notOurs', 7, 'an account named $name is on this computer'],
    ] as const) {
      expect(ELEVATED_EXIT[name]).toBe(code)
      const line = lines.findIndex((each) => each.includes(why))
      expect(line, why).toBeGreaterThan(-1)
      // The exit on the same line as the message, or on one of the two after it.
      expect(lines.slice(line, line + 3).join('\n')).toMatch(new RegExp(`(exit|return|\\$code =) ${String(code)}\\b`))
    }
  })
})

describe('the arguments', () => {
  it('of the elevated step: the person and the handoff number, checked', () => {
    expect(elevatedArguments({ mode: 'install', personSid: SID, handoff: HANDOFF })).toEqual(['-Install', '-PersonSid', SID, '-Handoff', HANDOFF])
    expect(elevatedArguments({ mode: 'install', personSid: SID })).toEqual(['-Install', '-PersonSid', SID])
    expect(elevatedArguments({ mode: 'uninstall' })).toEqual(['-Uninstall'])
    expect(elevatedArguments({ mode: 'uninstall', personSid: SID, handoff: HANDOFF })).toEqual(['-Uninstall', '-PersonSid', SID, '-Handoff', HANDOFF])
    expect(() => elevatedArguments({ mode: 'install', personSid: 'S-1-5-18' })).toThrow(/SID/)
    expect(() => elevatedArguments({ mode: 'install', personSid: `${SID}' ; evil` })).toThrow(/SID/)
    expect(() => elevatedArguments({ mode: 'install', personSid: SID, handoff: HANDOFF.toUpperCase() })).toThrow(/handoff/)
    expect(() => elevatedArguments({ mode: 'uninstall', handoff: HANDOFF })).toThrow(/SID/)
    expect(() => elevatedArguments({ mode: 'uninstall', personSid: SID })).toThrow(/only with a handoff/)
  })

  it('of the person\'s step', () => {
    expect(personArguments({ mode: 'check' })).toEqual(['-Check'])
    expect(personArguments({ mode: 'store', handoff: HANDOFF, configDir: CONFIG })).toEqual(['-Store', '-Handoff', HANDOFF, '-ConfigDir', CONFIG])
    expect(personArguments({ mode: 'report', handoff: HANDOFF })).toEqual(['-Report', '-Handoff', HANDOFF])
    expect(personArguments({ mode: 'forget', configDir: CONFIG })).toEqual(['-Forget', '-ConfigDir', CONFIG])
    expect(() => personArguments({ mode: 'store', handoff: 'x', configDir: CONFIG })).toThrow(/handoff/)
    expect(() => personArguments({ mode: 'forget', configDir: 'config' })).toThrow(/plain/)
    expect(() => personArguments({ mode: 'forget', configDir: 'C:\\Users\\..\\x' })).toThrow(/plain/)
  })

  it('takes SIDs of people, handoff numbers and plain paths only', () => {
    expect(isPersonSid(SID)).toBe(true)
    expect(isPersonSid('S-1-12-1-1234567890-1234567890-1234567890-123456789')).toBe(true)
    for (const bad of ['S-1-5-18', 'S-1-5-32-544', `${SID}-5`, 's-1-5-21-1-2-3-4', '']) expect(isPersonSid(bad)).toBe(false)
    expect(newHandoff()).toMatch(/^[0-9a-f]{32}$/)
    expect(newHandoff()).not.toBe(newHandoff())
    expect(handoffFolder('C:\\ProgramData', HANDOFF)).toBe(`C:\\ProgramData\\Fieldbook-handoff-${HANDOFF}`)
    expect(isPlainWindowsPath('C:\\Users\\José O\'Neil (work)\\x')).toBe(true)
    for (const bad of ['\\\\server\\share', 'C:relative', 'C:\\a\\..\\b', 'C:\\a\\.\\b', 'C:\\a:stream', 'C:/a', 'C:\\a\nb', 'C:\\a\\\\b']) expect(isPlainWindowsPath(bad)).toBe(false)
  })
})

describe('the bootstrap', () => {
  it('reads the script once, runs it only with the SHA-256 built in, and passes the arguments in single quotes', () => {
    const command = bootstrapCommand(RUN.scriptPath, RUN.sha256, ['-Install', '-PersonSid', SID, '-Handoff', HANDOFF])
    expect(command).toContain(`[IO.File]::ReadAllBytes('${RUN.scriptPath}')`)
    expect(command).toContain(`if ($digest -ne '${'a'.repeat(64)}')`)
    expect(command).toContain(`exit ${String(ELEVATED_EXIT.changedScript)}`)
    expect(command).toContain("$env:PSModulePath = Join-Path $PSHOME 'Modules'")
    // Only plain options go bare; anything else is quoted.
    expect(bootstrapCommand(RUN.scriptPath, RUN.sha256, ['-Install', '-x;y', '--'])).toContain("-Install '-x;y' '--'")
    expect(command).toContain(`[scriptblock]::Create([Text.Encoding]::UTF8.GetString($bytes))) -Install -PersonSid '${SID}' -Handoff '${HANDOFF}'`)
    expect(() => bootstrapCommand('script.ps1', RUN.sha256, [])).toThrow(/plain/)
    expect(() => bootstrapCommand(RUN.scriptPath, 'abc', [])).toThrow(/SHA-256/)
    expect(() => bootstrapCommand(RUN.scriptPath, RUN.sha256, ['a\nb'])).toThrow(/control/)
  })

  it("doubles every kind of single quote PowerShell knows", () => {
    expect(quoted("it's")).toBe("'it''s'")
    expect(quoted('a\u2019b\u2018c')).toBe("'a\u2019\u2019b\u2018\u2018c'")
  })

  it('is started elevated by an unelevated Windows PowerShell, which ends with its exit code, 1223 when refused', () => {
    const argv = elevatedLaunch(RUN, { mode: 'install', personSid: SID, handoff: HANDOFF })
    expect(argv.slice(0, -1)).toEqual([RUN.powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand'])
    const outer = decode(argv.at(-1) ?? '')
    // .NET's Process.Start through the shell, not Start-Process (whose error in Windows PowerShell 5.1 keeps no code).
    expect(outer).not.toContain('Start-Process')
    expect(outer).toContain(`$si.FileName = '${RUN.powershell}'`)
    expect(outer).toContain("$si.Verb = 'runas'")
    expect(outer).toContain('$si.UseShellExecute = $true')
    expect(outer).toContain('$si.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden')
    expect(outer).toContain('$p = [System.Diagnostics.Process]::Start($si)')
    expect(outer).toContain('$p.WaitForExit()')
    expect(outer).toContain('exit $p.ExitCode')
    expect(outer).toContain('if ($e -and $e.NativeErrorCode -eq 1223) { exit 1223 }')
    expect(outer).toContain('exit 10')
    const inner = /\$si\.Arguments = '.*-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(outer)?.[1] ?? ''
    expect(decode(inner)).toBe(bootstrapCommand(RUN.scriptPath, RUN.sha256, ['-Install', '-PersonSid', SID, '-Handoff', HANDOFF]))
    expect(encodePowerShell('ab')).toBe(Buffer.from('a\0b\0', 'latin1').toString('base64'))
  })

  it("runs the person's step as the person, with the same bootstrap", () => {
    const argv = personLaunch({ ...RUN, scriptPath: 'C:\\fb\\sandbox-person.ps1' }, { mode: 'check' })
    expect(argv[0]).toBe(RUN.powershell)
    expect(decode(argv.at(-1) ?? '')).toBe(bootstrapCommand('C:\\fb\\sandbox-person.ps1', RUN.sha256, ['-Check']))
  })
})

describe('D7: where the strong sandbox cannot run', () => {
  it('reads the check, and says why it refuses', () => {
    const fine = parseSandboxCheck('#< CLIXML\r\n{"dpapi":true,"dpapiError":"","seclogon":"Manual","languageMode":"FullLanguage"}\r\n<Objs Version="1.1.0.1"></Objs>')
    expect(fine).toEqual({ dpapi: true, dpapiError: '', seclogon: 'Manual', languageMode: 'FullLanguage', personSid: undefined, groupSid: undefined, accountSids: [], lookupError: '' })
    // The SIDs it reads, where they are SIDs: the person's (an Entra ID one too), the group's, the accounts' (Windows
    // PowerShell 5.1 may write an array of one as that one).
    const group = 'S-1-5-21-1-2-3-1009'
    expect(parseSandboxCheck(`{"dpapi":true,"dpapiError":"","seclogon":"Manual","languageMode":"FullLanguage","personSid":"${SID}","groupSid":"${group}","accountSids":["S-1-5-21-1-2-3-1005","S-1-5-21-1-2-3-1006"]}`)).toMatchObject({ personSid: SID, groupSid: group, accountSids: ['S-1-5-21-1-2-3-1005', 'S-1-5-21-1-2-3-1006'] })
    expect(parseSandboxCheck('{"dpapi":true,"seclogon":"Manual","languageMode":"FullLanguage","personSid":"S-1-12-1-1-2-3-4","groupSid":null,"accountSids":"S-1-5-21-1-2-3-1005"}')).toMatchObject({ personSid: 'S-1-12-1-1-2-3-4', groupSid: undefined, accountSids: ['S-1-5-21-1-2-3-1005'] })
    expect(parseSandboxCheck('{"dpapi":true,"seclogon":"Manual","languageMode":"FullLanguage","personSid":"S-1-5-18","groupSid":"x","accountSids":["S-1-5-32-544"]}')).toMatchObject({ personSid: undefined, groupSid: undefined, accountSids: [] })
    // Why a lookup failed, other than the account's absence: said, so that setup can say why it asks again.
    expect(parseSandboxCheck('{"dpapi":true,"seclogon":"Manual","languageMode":"FullLanguage","lookupError":"The module could not be loaded."}')?.lookupError).toBe('The module could not be loaded.')
    expect(strongSandboxRefusal(fine!)).toBeUndefined()
    const ok = fine!
    expect(strongSandboxRefusal({ ...ok, seclogon: 'Disabled' })).toMatch(/Secondary Logon service is turned off.*set Secondary Logon back to Manual/)
    expect(strongSandboxRefusal({ ...ok, seclogon: 'Missing' })).toMatch(/Secondary Logon/)
    expect(strongSandboxRefusal({ ...ok, dpapi: false, dpapiError: 'Access is denied.' })).toMatch(/DPAPI \(Access is denied\.\).*SSH key/)
    expect(strongSandboxRefusal({ ...ok, languageMode: 'ConstrainedLanguage' })).toMatch(/ConstrainedLanguage.*application control/)
    for (const bad of ['', 'not json', '{"dpapi":"yes","seclogon":"Manual","languageMode":"FullLanguage"}', '{"dpapi":true,"seclogon":"Manual"}', 'null']) expect(parseSandboxCheck(bad)).toBeUndefined()
  })
})

describe('the report', () => {
  it('is the lines it knows', () => {
    expect(parseReport('made: the account fieldbook-sandbox\r\nnoise\nfailed: x: y\n')).toEqual([
      { what: 'made', text: 'the account fieldbook-sandbox' },
      { what: 'failed', text: 'x: y' },
    ])
    expect(elevatedExitMessage(1223)).toBe('the administrator prompt was answered no, or not answered in time, so nothing was changed')
    expect(elevatedExitMessage(6)).toMatch(/restart/)
    expect(elevatedExitMessage(10)).toMatch(/could not start/)
    expect(elevatedExitMessage(11)).toMatch(/started, and how it ended could not be told/)
    expect(elevatedExitMessage(5)).toMatch(/report says what/)
    expect(elevatedExitMessage(42)).toMatch(/exit code 42.*not known/)
    expect(elevatedExitMessage(42)).not.toMatch(/report/)
  })
})

describe("CI's Windows run (test/windows/run.ps1)", () => {
  // Under Set-StrictMode, a property of what a lookup did not find ($null) stops the script: an account or group that
  // is not there is read through the pipeline, which passes nothing on.
  it('reads no property straight off a Get-LocalUser or Get-LocalGroup that may find nothing', () => {
    const script = readFileSync(new URL('../../../test/windows/run.ps1', import.meta.url), 'utf8')
    expect(script).toMatch(/Set-StrictMode -Version 2/)
    expect(script.match(/\(Get-Local(User|Group)\b[^()]*\)\.\w/g) ?? []).toEqual([])
  })

  // The sandbox account runs the escape suite's probes from this copy of the repository, and cannot read the person's
  // profile (found on Server 2019: the whole run went by before the suite said its probe did not exist).
  it('refuses, before setup, a copy of the repository in the profile, where the sandbox cannot read the probes', () => {
    const script = readFileSync(new URL('../../../test/windows/run.ps1', import.meta.url), 'utf8')
    const refusal = script.search(/if \("\$\(& \$real \$PSScriptRoot\)\\"\.ToLowerInvariant\(\)\.StartsWith\(\$profileKey\)\) \{ throw /)
    expect(refusal).toBeGreaterThan(0)
    // Both compared by their real paths (a junction, an 8.3 name), through Node's realpath.native.
    expect(script).toContain(`$profileKey = "$((& $real $env:USERPROFILE).TrimEnd('\\'))\\".ToLowerInvariant()`)
    expect(script).toContain('realpathSync.native(process.argv[1])')
    expect(refusal).toBeLessThan(script.indexOf("Step 'setup'"))
  })
})

// Each PowerShell start takes a second or more on CI's runners.
// On Linux (CI's checks job): Windows itself runs the scripts end to end in CI's windows job (test/windows/run.ps1).
describe.skipIf(!pwsh || process.platform === 'win32')('with PowerShell 7', { timeout: 120000 }, () => {
  let folder = ''
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'fieldbook-windows-setup-'))
  })
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true })
  })
  const run = (...args: string[]): { status: number | null; stdout: string } => {
    const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', ...args], { encoding: 'utf8', timeout: 60000 })
    return { status: result.status, stdout: result.stdout }
  }

  it('parses both scripts', () => {
    for (const file of [ELEVATED, PERSON]) {
      const result = run('-Command', `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile(${quoted(file.pathname)}, [ref]$null, [ref]$e); $e.Count`)
      expect(result.stdout.trim()).toBe('0')
    }
  })

  it('refuses arguments it does not take before anything else', () => {
    const elevated = (...args: string[]) => run('-File', ELEVATED.pathname, ...args)
    expect(elevated().status).toBe(2)
    expect(elevated('-Install', '-Uninstall').status).toBe(2)
    expect(elevated('-Install', '-PersonSid', 'S-1-5-18').status).toBe(2)
    expect(elevated('-Install', '-PersonSid', SID, '-Handoff', 'ABC').status).toBe(2)
    expect(elevated('-Uninstall', '-PersonSid', SID).status).toBe(2)
    expect(elevated('-Install', '-PersonSid', 'S-1-5-18').stdout).toMatch(/^failed: -PersonSid/)
    const person = (...args: string[]) => run('-File', PERSON.pathname, ...args)
    expect(person().status).toBe(2)
    expect(person('-Check', '-Forget').status).toBe(2)
    expect(person('-Store', '-Handoff', HANDOFF, '-ConfigDir', 'relative').status).toBe(2)
    expect(person('-Report', '-Handoff', 'x').status).toBe(2)
    // A line break at the end is not the end of the value (PowerShell's $ would let it through).
    expect(elevated('-Install', '-PersonSid', `${SID}\n`).status).toBe(2)
    expect(elevated('-Install', '-PersonSid', SID, '-Handoff', `${HANDOFF}\n`).status).toBe(2)
    expect(person('-Report', '-Handoff', `${HANDOFF}\n`).status).toBe(2)
  })

  it('tells the person saying no (1223) from Windows not starting the elevated step (10), by the error code', () => {
    const outer = decode(elevatedLaunch(RUN, { mode: 'uninstall' }).at(-1) ?? '')
    const START = '[System.Diagnostics.Process]::Start($si)'
    expect(outer).toContain(START)
    // The start stood in for: what Process.Start does as Windows answers.
    const startingWith = (standIn: string): string => outer.replace(START, standIn)
    // As if Windows had shown the prompt and the person said no: Process.Start's Win32Exception, which PowerShell
    // wraps in a MethodInvocationException, its message in the language of Windows.
    const no = "throw (New-Object System.Management.Automation.MethodInvocationException 'Exception calling \"Start\" with \"1\" argument(s): \"Der Vorgang wurde durch den Benutzer abgebrochen\"', (New-Object ComponentModel.Win32Exception 1223))"
    const refused = run('-Command', startingWith(`$(${no})`))
    // exit 1223 (Unix keeps the low 8 bits of an exit status).
    expect(refused).toEqual({ status: process.platform === 'win32' ? 1223 : 1223 % 256, stdout: '' })
    // Any other error code: Windows did not start it. A real Process.Start's error, here (a program that is not
    // there, without the shell, which this system lacks): wrapped as Windows PowerShell wraps it.
    const failed = run('-Command', startingWith("[System.Diagnostics.Process]::Start((New-Object System.Diagnostics.ProcessStartInfo -Property @{ FileName = '/nonexistent/program'; UseShellExecute = $false }))"))
    expect(failed.status).toBe(10)
    expect(failed.stdout).toMatch(/^failed: Windows could not start the elevated step: (?!Exception calling)\S.*\n$/)
    // Windows PowerShell 5.1's Start-Process error as it is: no Win32Exception in it, so taken for a failed start.
    const plain = run('-Command', startingWith("throw (New-Object InvalidOperationException 'This command cannot be run due to the error: The operation was canceled by the user.')"))
    expect(plain.status).toBe(10)
    const none = run('-Command', startingWith('$null'))
    expect(none).toEqual({ status: 10, stdout: 'failed: Windows could not start the elevated step: it gave no process to wait for\n' })
    // Started: its exit code, once it has ended.
    const done = run('-Command', startingWith("([pscustomobject]@{ ExitCode = 6 } | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { } -PassThru)"))
    expect(done.status).toBe(6)
    // Started, and the wait for it failed: not 10 (it may have run, and its handoff is to be collected), but 11.
    const lost = run('-Command', startingWith("([pscustomobject]@{ ExitCode = 0 } | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { throw (New-Object ComponentModel.Win32Exception 5) } -PassThru)"))
    expect(lost.status).toBe(11)
    expect(lost.stdout).toMatch(/^failed: the elevated step started, and its end could not be told: /)
    // The ProcessStartInfo as Windows gets it, with the elevated bootstrap as its arguments.
    const info = run('-Command', startingWith("$([Console]::Out.WriteLine(('{0}|{1}|{2}|{3}' -f $si.FileName, $si.Verb, $si.UseShellExecute, $si.WindowStyle)); [Console]::Out.WriteLine($si.Arguments); exit 0)"))
    const [line, args] = info.stdout.split('\n')
    expect(line).toBe(`${RUN.powershell}|runas|True|Hidden`)
    expect(args).toMatch(/^-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand [A-Za-z0-9+/=]+$/)
  })

  it('runs a script through the bootstrap only when its SHA-256 is the one given, with the arguments', () => {
    const script = join(folder, 'probe.ps1')
    writeFileSync(script, 'param([switch]$Install, [string]$PersonSid, [string]$Handoff)\n[Console]::Out.WriteLine("got $Install $PersonSid $Handoff")\nexit 3\n')
    const sha256 = createHash('sha256').update(readFileSync(script)).digest('hex')
    // Built for a Windows path, then pointed at this one.
    const command = (digest: string) => bootstrapCommand('C:\\probe.ps1', digest, ['-Install', '-PersonSid', SID, '-Handoff', HANDOFF]).replace("'C:\\probe.ps1'", quoted(script))
    const good = run('-EncodedCommand', encodePowerShell(command(sha256)))
    expect(good).toEqual({ status: 3, stdout: `got True ${SID} ${HANDOFF}\n` })
    const changed = run('-EncodedCommand', encodePowerShell(command('b'.repeat(64))))
    expect(changed.status).toBe(9)
    expect(changed.stdout).toMatch(/^failed: the script is not the one/)
  })
})
