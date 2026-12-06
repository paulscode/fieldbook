// Setup's Windows parts that need no Windows to decide: setup's record in the registry as reg.exe shows it, the
// fieldbook.cmd launcher, the user's PATH script, the person's processes, Windows' version line, npm beside node.exe,
// the setup lock in the bootstrap's name, and the sandbox's step 2 with Windows' programs and calls stood in for. CI's
// windows job runs them there too; what needs Windows itself is test/windows/run.ps1.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { accessRecordFile, fieldbookPaths, WINDOWS_RUNNER_SOURCE, windowsRunnerPath, windowsSandboxAccounts } from '@fieldbook/shared'
import type { AclBackend } from '@fieldbook/shared'
import { isOurLauncher, launcherText, windowsLauncherText } from '../src/core.ts'
import { npmCliOf } from '../src/install-dsh.ts'
import { parseWindowsProcesses } from '../src/processes.ts'
import { bootstrapHolder, LOCK_HOLDER_VARIABLE } from '../src/setup-lock.ts'
import { windowsBuild, windowsVersionLine, isOnPath } from '../src/system.ts'
import { userPathScript } from '../src/windows-path.ts'
import { parseSandboxRegistry, setUpWindowsSandbox } from '../src/windows-setup.ts'
import type { ProgramResult, WindowsSandboxFinding, WindowsSandboxSetup } from '../src/windows-setup.ts'

const PERSON = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
const GROUP = 'S-1-5-21-1111111111-2222222222-3333333333-1009'

describe("setup's record in the registry", () => {
  it('reads the person, the accounts and the port as reg.exe shows them', () => {
    const shown = [
      '',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Fieldbook\\Sandbox',
      '    AccountSids    REG_MULTI_SZ    S-1-5-21-1111111111-2222222222-3333333333-1005\\0S-1-5-21-1111111111-2222222222-3333333333-1006',
      '    ProxyPort    REG_DWORD    0x7a69',
      `    PersonSid    REG_SZ    ${PERSON}`,
      '',
    ].join('\r\n')
    expect(parseSandboxRegistry(shown)).toEqual({ personSid: PERSON, accountSids: ['S-1-5-21-1111111111-2222222222-3333333333-1005', 'S-1-5-21-1111111111-2222222222-3333333333-1006'], proxyPort: 31337 })
    expect(parseSandboxRegistry('HKEY_LOCAL_MACHINE\\SOFTWARE\\Fieldbook\\Sandbox\r\n')).toBeUndefined()
    expect(parseSandboxRegistry('    PersonSid    REG_SZ    not-a-sid\r\n')).toEqual({ personSid: undefined, accountSids: [], proxyPort: undefined })
  })
})

describe('the fieldbook command on Windows', () => {
  it("is a .cmd that runs the core with Fieldbook's Node, without Node's trust variables, and passes on its exit code", () => {
    const text = launcherText('C:\\fb\\data\\node\\24.22.3\\node.exe', 'C:\\fb\\data\\core\\0.1.0\\fieldbook.js', undefined, 'win32')
    expect(text).toBe(windowsLauncherText('C:\\fb\\data\\node\\24.22.3\\node.exe', 'C:\\fb\\data\\core\\0.1.0\\fieldbook.js', undefined))
    expect(text.split('\r\n')).toEqual([
      '@echo off',
      "rem Fieldbook's command, written by fieldbook setup.",
      "rem It runs Fieldbook's core with Fieldbook's own copy of Node. fieldbook uninstall removes it.",
      'setlocal',
      'rem Node reads these when it starts: none of them is to change what Fieldbook trusts or runs.',
      'set "NODE_TLS_REJECT_UNAUTHORIZED="',
      'set "NODE_OPTIONS="',
      'set "NODE_EXTRA_CA_CERTS="',
      '"C:\\fb\\data\\node\\24.22.3\\node.exe" "C:\\fb\\data\\core\\0.1.0\\fieldbook.js" %* & call exit /b %%ERRORLEVEL%%',
      '',
    ])
    expect(isOurLauncher(text)).toBe(true)
    expect(isOurLauncher('@echo off\r\nnode something.js\r\n')).toBe(false)
  })

  it('sets FIELDBOOK_HOME where it is moved, a % doubled, and refuses a path cmd cannot hold', () => {
    expect(windowsLauncherText('C:\\n\\node.exe', 'C:\\c\\f.js', 'D:\\100%\\fb')).toContain('set "FIELDBOOK_HOME=D:\\100%%\\fb"')
    expect(() => windowsLauncherText('C:\\n"x\\node.exe', 'C:\\c\\f.js', undefined)).toThrow(/quote/)
  })

  it("adds its folder to the user's PATH by a script that keeps the value's kind and its %VARIABLES%", () => {
    const script = userPathScript('C:\\Users\\you\\AppData\\Local\\Fieldbook\\bin', 'add')
    expect(script).toContain("$folder = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\bin'")
    expect(script).toContain('DoNotExpandEnvironmentNames')
    expect(script).toContain("$key.GetValueKind('Path')")
    expect(script).toContain("[Environment]::SetEnvironmentVariable('FIELDBOOK_PATH_CHANGED', $null, 'User')")
    expect(() => userPathScript('C:\\a;b', 'add')).toThrow()
    expect(userPathScript('C:\\x', 'remove')).toContain('DeleteValue')
  })

  it('is on PATH in any case, with or without a backslash at its end', () => {
    expect(isOnPath('C:\\Users\\you\\AppData\\Local\\Fieldbook\\bin', { Path: 'C:\\Windows;c:\\users\\YOU\\appdata\\local\\fieldbook\\bin\\' }, 'win32')).toBe(true)
    expect(isOnPath('C:\\Users\\you\\AppData\\Local\\Fieldbook\\bin', { PATH: 'C:\\Windows' }, 'win32')).toBe(false)
  })
})

describe("Windows' other parts of setup", () => {
  it('lists the person\'s own processes run by a Node of this home, and no one else\'s', () => {
    const paths = { nodeFolder: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node' }
    const listed = [
      PERSON,
      `100\t${PERSON}\tC:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3\\node.exe\tnode.exe agent serve`,
      `101\tS-1-5-21-1-2-3-1005\tC:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3\\node.exe\tstage 2`,
      `102\t${PERSON}\tC:\\Program Files\\nodejs\\node.exe\tsomething else`,
      `103\t${PERSON}\tc:\\users\\you\\appdata\\local\\fieldbook\\data\\node\\24.22.3\\node.exe\t`,
      `104\t${PERSON}\tC:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3\\node.exe\tthis one`,
    ].join('\r\n')
    expect(parseWindowsProcesses(paths, listed, 104)).toEqual([
      { pid: 100, command: 'node.exe agent serve' },
      { pid: 103, command: 'c:\\users\\you\\appdata\\local\\fieldbook\\data\\node\\24.22.3\\node.exe' },
    ])
  })

  it("names Windows by its build, and finds npm beside node.exe", () => {
    expect(windowsBuild('10.0.26100')).toBe(26100)
    expect(windowsBuild('6.1.7601')).toBeUndefined()
    expect(windowsVersionLine('10.0.26100', 'Windows 10 Home')).toBe('Windows 11 (build 26100)')
    expect(windowsVersionLine('10.0.19045', 'Windows 10 Pro')).toBe('Windows 10 (build 19045)')
    expect(windowsVersionLine('10.0.26100', 'Windows Server 2025 Datacenter')).toBe('Windows Server 2025 Datacenter (build 26100)')
    expect(npmCliOf('C:\\fb\\data\\node\\24.22.3\\node.exe', 'win32')).toBe('C:\\fb\\data\\node\\24.22.3\\node_modules\\npm\\bin\\npm-cli.js')
    if (process.platform !== 'win32') expect(npmCliOf('/fb/node/24.22.3/bin/node', 'linux')).toBe('/fb/node/24.22.3/lib/node_modules/npm/bin/npm-cli.js')
  })

  it("holds the setup lock in setup.ps1's name only where setup.ps1 is this process's parent", () => {
    expect(bootstrapHolder({ [LOCK_HOLDER_VARIABLE]: '4242 20261205211500' }, 4242)).toEqual({ pid: 4242, start: '20261205211500' })
    expect(bootstrapHolder({ [LOCK_HOLDER_VARIABLE]: '4242 20261205211500' }, 4243)).toBeUndefined()
    expect(bootstrapHolder({}, 4242)).toBeUndefined()
  })
})

describe("the sandbox's step 2, with Windows' programs and calls stood in for", () => {
  let root = ''
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-windows-setup-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** A computer as the stand-ins have it: setup's record, the group, and what each program was asked. */
  function computer({ record, group = GROUP, elevatedCode = 0 }: { record?: string; group?: string | undefined; elevatedCode?: number }) {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root }, { platform: process.platform })
    const ran: string[] = []
    const backend: AclBackend = { read: () => Promise.resolve('D:(A;;FA;;;SY)'), write: () => Promise.resolve() }
    let groupNow = group
    const run = (file: string, args: readonly string[]): Promise<ProgramResult> => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1]
      const decoded = encoded === undefined || args.indexOf('-EncodedCommand') === -1 ? '' : Buffer.from(encoded, 'base64').toString('utf16le')
      if (file.endsWith('reg.exe')) {
        ran.push('reg query')
        return Promise.resolve(record === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: record })
      }
      if (decoded.includes('-Verb RunAs')) {
        ran.push('elevated -Install')
        if (elevatedCode === 0) {
          groupNow = GROUP
          record = `    PersonSid    REG_SZ    ${PERSON}\r\n    AccountSids    REG_MULTI_SZ    S-1-5-21-1-2-3-1005\r\n`
        }
        return Promise.resolve({ code: elevatedCode, stdout: '' })
      }
      if (decoded.includes("'-Store'") || decoded.includes(' -Store ')) {
        ran.push('person -Store')
        const accounts = windowsSandboxAccounts(paths.configDir)
        if (elevatedCode === 0) {
          mkdirSync(paths.configDir, { recursive: true })
          writeFileSync(accounts.offline.passwordFile, 'x')
          writeFileSync(accounts.online.passwordFile, 'x')
        }
        return Promise.resolve({ code: 0, stdout: 'made: the password of fieldbook-sandbox, kept with DPAPI\r\n' })
      }
      ran.push(`other ${file}`)
      return Promise.resolve({ code: 0, stdout: '' })
    }
    const said: string[] = []
    const setup: WindowsSandboxSetup = {
      paths,
      env: { USERPROFILE: 'C:\\Users\\you' },
      run,
      systemRoot: 'C:\\Windows',
      nodeDir: 'C:\\fb\\data\\node\\24.22.3',
      dshDir: 'C:\\fb\\data\\dsh\\0.2.2-rc.5',
      previous: undefined,
      dryRun: false,
      confirm: () => Promise.resolve(true),
      say: { ok: (text) => said.push(`ok ${text}`), warn: (text) => said.push(`warn ${text}`), note: (text) => said.push(`note ${text}`), detail: (text) => said.push(`detail ${text}`) },
      native: { personSid: () => PERSON, groupSid: () => groupNow, accountSids: () => ['S-1-5-21-1-2-3-1005'], backend: () => backend },
    }
    return { paths, ran, said, setup }
  }
  const before: WindowsSandboxFinding = { windowsSandbox: true, kind: 'needs-setup', unusable: {} }

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('installs the runner, runs the elevated step where the sandbox is not set up, keeps the passwords, and grants', async () => {
    const { paths, ran, said, setup } = computer({ group: undefined })
    const { finding, changes } = await setUpWindowsSandbox(setup, before)
    expect(finding.kind).toBe('works')
    expect(finding.record).toEqual({ windowsRunner: windowsRunnerPath(paths.dataDir), koffi: 'C:\\fb\\data\\dsh\\0.2.2-rc.5\\node_modules\\koffi', groupSid: GROUP })
    expect(ran).toEqual(['reg query', 'elevated -Install', 'person -Store'])
    expect(readFileSync(windowsRunnerPath(paths.dataDir), 'utf8')).toBe(WINDOWS_RUNNER_SOURCE)
    expect(existsSync(accessRecordFile(paths.stateDir))).toBe(true)
    expect(changes).toEqual(["installed Fieldbook's sandbox runner", 'set up the sandbox'])
    expect(said).toContain('detail made: the password of fieldbook-sandbox, kept with DPAPI')
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('asks no administrator where it is set up for this person, with the group install.json has, and changes nothing', async () => {
    const first = computer({ group: undefined })
    await setUpWindowsSandbox(first.setup, before)
    const again = computer({ record: `    PersonSid    REG_SZ    ${PERSON}\r\n` })
    const { finding, changes } = await setUpWindowsSandbox({ ...again.setup, previous: { windowsRunner: '', koffi: '', groupSid: GROUP } }, before)
    expect(finding.kind).toBe('works')
    expect(again.ran).toEqual(['reg query'])
    expect(changes).toEqual([])
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('sets it up again where the group was made anew since install.json', async () => {
    const first = computer({ group: undefined })
    await setUpWindowsSandbox(first.setup, before)
    const again = computer({ record: `    PersonSid    REG_SZ    ${PERSON}\r\n` })
    await setUpWindowsSandbox({ ...again.setup, previous: { windowsRunner: '', koffi: '', groupSid: 'S-1-5-21-9-9-9-9' } }, before)
    expect(again.ran).toContain('elevated -Install')
  })

  it.runIf(process.platform === 'win32')("refuses, without a prompt, where it is set up for another person on this computer", async () => {
    const { ran, setup } = computer({ record: '    PersonSid    REG_SZ    S-1-5-21-1111111111-2222222222-3333333333-1077\r\n    AccountSids    REG_MULTI_SZ    S-1-5-21-1-2-3-1005\r\n' })
    const { finding } = await setUpWindowsSandbox(setup, before)
    expect(finding.kind).toBe('refused')
    expect(finding.why).toMatch(/another person/)
    expect(ran).toEqual(['reg query'])
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('says why when the administrator step did not set it up, and keeps nothing', async () => {
    const { setup } = computer({ group: undefined, elevatedCode: 1223 })
    const { finding } = await setUpWindowsSandbox(setup, before)
    expect(finding).toMatchObject({ kind: 'failed', why: 'the administrator step did not set it up: the administrator prompt was answered no, so nothing was changed' })
  })

  it('does nothing where step 1 found it cannot be had here', async () => {
    const { ran, setup } = computer({})
    const refused: WindowsSandboxFinding = { windowsSandbox: true, kind: 'refused', why: 'no Secondary Logon', unusable: {} }
    expect((await setUpWindowsSandbox(setup, refused)).finding).toBe(refused)
    expect(ran).toEqual([])
  })
})
