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

  it('has the exit codes this module knows', () => {
    for (const [name, code] of [['usage', 2], ['notAdministrator', 3], ['noSecondaryLogon', 4], ['failed', 5], ['profileInUse', 6], ['notOurs', 7]] as const) {
      expect(ELEVATED_EXIT[name]).toBe(code)
      expect(WINDOWS_ELEVATED_SOURCE).toMatch(new RegExp(`(exit|return|\\$code =) ${String(code)}\\b`))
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
    expect(outer).toContain(`Start-Process -FilePath '${RUN.powershell}'`)
    expect(outer).toContain('-Verb RunAs -WindowStyle Hidden -Wait -PassThru')
    expect(outer).toContain('exit $p.ExitCode')
    expect(outer).toContain('catch { exit 1223 }')
    const inner = /-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(outer)?.[1] ?? ''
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
    const fine = parseSandboxCheck('#< CLIXML\r\n{"dpapi":true,"dpapiError":"","seclogon":"Manual"}\r\n<Objs Version="1.1.0.1"></Objs>')
    expect(fine).toEqual({ dpapi: true, dpapiError: '', seclogon: 'Manual' })
    expect(strongSandboxRefusal(fine!)).toBeUndefined()
    expect(strongSandboxRefusal({ dpapi: true, dpapiError: '', seclogon: 'Disabled' })).toMatch(/Secondary Logon service is turned off/)
    expect(strongSandboxRefusal({ dpapi: true, dpapiError: '', seclogon: 'Missing' })).toMatch(/Secondary Logon/)
    expect(strongSandboxRefusal({ dpapi: false, dpapiError: 'Access is denied.', seclogon: 'Manual' })).toMatch(/DPAPI \(Access is denied\.\).*SSH key/)
    for (const bad of ['', 'not json', '{"dpapi":"yes","seclogon":"Manual"}', 'null']) expect(parseSandboxCheck(bad)).toBeUndefined()
  })
})

describe('the report', () => {
  it('is the lines it knows', () => {
    expect(parseReport('made: the account fieldbook-sandbox\r\nnoise\nfailed: x: y\n')).toEqual([
      { what: 'made', text: 'the account fieldbook-sandbox' },
      { what: 'failed', text: 'x: y' },
    ])
    expect(elevatedExitMessage(1223)).toMatch(/answered no/)
    expect(elevatedExitMessage(6)).toMatch(/restart/)
    expect(elevatedExitMessage(42)).toMatch(/exit code 42/)
  })
})

// Each PowerShell start takes a second or more on CI's runners.
describe.skipIf(!pwsh)('with PowerShell 7', { timeout: 120000 }, () => {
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
