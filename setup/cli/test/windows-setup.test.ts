// Setup's Windows parts that need no Windows to decide: setup's record in the registry as reg.exe shows it, the
// fieldbook.cmd launcher, the user's PATH script, the person's processes, Windows' version line, npm beside node.exe,
// the setup lock in the bootstrap's name, and the sandbox's step 2 with Windows' programs and calls stood in for. CI's
// windows job runs them there too; what needs Windows itself is test/windows/run.ps1.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessLockFile, accessRecordFile, agentFiles, fieldbookPaths, makeRunFolder, readStoppedOnPurpose, WINDOWS_RUNNER_SOURCE, windowsRunnerPath, windowsSandboxAccounts } from '@fieldbook/shared'
import { ControlServer } from '../../../shared/src/agent/control.ts'
import type { AccessRecord, AclBackend } from '@fieldbook/shared'
import pin from '../../../pin/pin.json' with { type: 'json' }
import { isOurLauncher, launcherText, PIN_COPY, windowsLauncherText } from '../src/core.ts'
import type * as InstallDsh from '../src/install-dsh.ts'
import { DshInstallError, installDsh, npmCliOf } from '../src/install-dsh.ts'
import { main } from '../src/main.ts'
import { parseWindowsProcesses } from '../src/processes.ts'
import { bootstrapHolder, LOCK_HOLDER_VARIABLE } from '../src/setup-lock.ts'
import { windowsBuild, windowsVersionLine, isOnPath } from '../src/system.ts'
import { userPathScript } from '../src/windows-path.ts'
import { ACCESS_KEPT_WHY, ACCESS_SKIPPED_BUSY, ACCESS_STALE, ACCESS_STALE_WHY, accessStale, askForWindowsSandbox, dshReadAce, grantDshReadAhead, grantWindowsReadsAgain, groupsGone, inOwnInstall, parseSandboxRegistry, readAheadProblem, readAheadScript, recordReadAhead, removeWindowsSandbox, setUpForPerson, setUpWindowsSandbox } from '../src/windows-setup.ts'
import type { ProgramResult, WindowsSandboxAsk, WindowsSandboxFinding, WindowsSandboxSetup } from '../src/windows-setup.ts'

// npm's install of DeepSeek Harness: the real one, but where a test stands in for it (the order of setup's steps).
vi.mock('../src/install-dsh.ts', async (importOriginal) => {
  const real = await importOriginal<typeof InstallDsh>()
  return { ...real, installDsh: vi.fn(real.installDsh) }
})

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
    // Taking it off keeps every other part, empty ones too, and removes the value only where setup made it.
    const remove = userPathScript('C:\\x', 'remove')
    expect(remove).toContain("$left = @($raw -split ';' | Where-Object { $_ -eq '' -or -not (& $same $_) })")
    expect(remove).toContain('-and $false) { $key.DeleteValue')
    expect(userPathScript('C:\\x', 'remove-value')).toContain('-and $true) { $key.DeleteValue')
    expect(userPathScript('C:\\x', 'add')).toContain("if ($made) { 'created' } else { 'changed' }")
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

describe('whether the sandbox is set up for this person, from -Check, the record, the passwords and install.json', () => {
  const ACCOUNTS = ['S-1-5-21-1-2-3-1005', 'S-1-5-21-1-2-3-1006']
  const seen = { personSid: PERSON, groupSid: GROUP, accountSids: ACCOUNTS }
  const record = { personSid: PERSON, accountSids: ACCOUNTS, proxyPort: 31337 }
  it('is, where all of them agree', () => {
    expect(setUpForPerson(seen, record, true, undefined)).toBe(true)
    expect(setUpForPerson(seen, { ...record, accountSids: [] }, true, { windowsRunner: '', koffi: '', groupSid: GROUP })).toBe(true)
  })
  it('is not, where any of them is missing or another', () => {
    expect(setUpForPerson(seen, undefined, true, undefined)).toBe(false)
    expect(setUpForPerson(seen, { ...record, personSid: 'S-1-5-21-1111111111-2222222222-3333333333-1077' }, true, undefined)).toBe(false)
    expect(setUpForPerson({ ...seen, personSid: undefined }, record, true, undefined)).toBe(false)
    expect(setUpForPerson({ ...seen, groupSid: undefined }, record, true, undefined)).toBe(false)
    expect(setUpForPerson(seen, record, false, undefined)).toBe(false)
    // An account removed by hand, or made anew (another SID); the group made anew since install.json.
    expect(setUpForPerson({ ...seen, accountSids: [ACCOUNTS[0]!] }, record, true, undefined)).toBe(false)
    expect(setUpForPerson({ ...seen, accountSids: [ACCOUNTS[0]!, 'S-1-5-21-1-2-3-1099'] }, record, true, undefined)).toBe(false)
    expect(setUpForPerson(seen, record, true, { windowsRunner: '', koffi: '', groupSid: 'S-1-5-21-9-9-9-9' })).toBe(false)
  })
})

describe("the sandbox's administrator step (before the install) and step 2, with Windows' programs and calls stood in for", () => {
  let root = ''
  /** Puts back the working folder a test changed (the runner's Windows path is written in it off Windows). */
  let cleanupCwd: (() => void) | undefined
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-windows-setup-')))
  })
  afterEach(() => {
    cleanupCwd?.()
    cleanupCwd = undefined
    rmSync(root, { recursive: true, force: true })
  })

  const ACCOUNTS = ['S-1-5-21-1-2-3-1005', 'S-1-5-21-1-2-3-1006']
  const SET_UP = `    PersonSid    REG_SZ    ${PERSON}\r\n    AccountSids    REG_MULTI_SZ    S-1-5-21-1-2-3-1005\\0S-1-5-21-1-2-3-1006\r\n`

  /** A computer as the stand-ins have it: setup's record, the group, and what each program was asked. */
  function computer({ record, group = GROUP, elevatedCode = 0, storeCode = 0, kept = false, agent = 'not-running' }: { record?: string; group?: string | undefined; elevatedCode?: number; storeCode?: number; kept?: boolean; agent?: 'stopped' | 'not-running' | 'busy' }) {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root, USERPROFILE: homedir() }, { platform: process.platform })
    const ran: string[] = []
    // The agent's stop and the permissions' reads and writes, in the order they came.
    const access: string[] = []
    const backend: AclBackend = {
      read: (path) => {
        access.push(`read ${path}`)
        return Promise.resolve('D:(A;;FA;;;SY)')
      },
      write: (path) => {
        access.push(`write ${path}`)
        return Promise.resolve()
      },
    }
    let groupNow = group
    let accountsNow = group === undefined ? [] : ACCOUNTS
    const accounts = windowsSandboxAccounts(paths.configDir)
    if (kept) {
      mkdirSync(paths.configDir, { recursive: true })
      writeFileSync(accounts.offline.passwordFile, 'x')
      writeFileSync(accounts.online.passwordFile, 'x')
    }
    const run = (file: string, args: readonly string[]): Promise<ProgramResult> => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1]
      const decoded = encoded === undefined || args.indexOf('-EncodedCommand') === -1 ? '' : Buffer.from(encoded, 'base64').toString('utf16le')
      if (file.endsWith('reg.exe')) {
        ran.push('reg query')
        return Promise.resolve(record === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: record })
      }
      if (decoded.includes("$si.Verb = 'runas'")) {
        ran.push('elevated -Install')
        if (elevatedCode === 0) {
          groupNow = GROUP
          accountsNow = ACCOUNTS
          record = SET_UP
        }
        return Promise.resolve({ code: elevatedCode, stdout: '' })
      }
      if (decoded.includes("'-Store'") || decoded.includes(' -Store ')) {
        ran.push('person -Store')
        if (elevatedCode === 0 && storeCode === 0) {
          mkdirSync(paths.configDir, { recursive: true })
          writeFileSync(accounts.offline.passwordFile, 'x')
          writeFileSync(accounts.online.passwordFile, 'x')
        }
        return Promise.resolve({ code: storeCode, stdout: 'made: the password of fieldbook-sandbox, kept with DPAPI\r\n' })
      }
      ran.push(`other ${file}`)
      return Promise.resolve({ code: 0, stdout: '' })
    }
    const said: string[] = []
    const say = { ok: (text: string) => said.push(`ok ${text}`), warn: (text: string) => said.push(`warn ${text}`), note: (text: string) => said.push(`note ${text}`), detail: (text: string) => said.push(`detail ${text}`), asking: () => said.push('asking'), made: () => said.push('made') }
    const ask: WindowsSandboxAsk = { paths, env: { USERPROFILE: 'C:\\Users\\you' }, run, systemRoot: 'C:\\Windows', previous: undefined, dryRun: false, confirm: () => Promise.resolve(true), say }
    const setup: WindowsSandboxSetup = {
      paths,
      env: { USERPROFILE: 'C:\\Users\\you' },
      run,
      systemRoot: 'C:\\Windows',
      nodeDir: 'C:\\fb\\data\\node\\24.22.3',
      dshDir: 'C:\\fb\\data\\dsh\\0.2.2-rc.5',
      dryRun: false,
      say,
      native: { personSid: () => PERSON, groupSid: () => groupNow, accountSids: () => accountsNow, backend: () => backend },
      stopAgent: () => {
        access.push(`agent ${agent}`)
        return Promise.resolve(agent)
      },
    }
    // What step 1's -Check saw: the SIDs of the group and accounts there now.
    const before: WindowsSandboxFinding = { windowsSandbox: true, kind: 'needs-setup', unusable: {}, check: { dpapi: true, dpapiError: '', seclogon: 'Manual', languageMode: 'FullLanguage', personSid: PERSON, groupSid: group, accountSids: accountsNow, lookupError: '' } }
    return { paths, ran, said, ask, setup, before, access }
  }

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('runs the elevated step where the sandbox is not set up, keeps the passwords; then step 2 installs the runner and grants, with no prompt', async () => {
    const { paths, ran, said, ask, setup, before } = computer({ group: undefined })
    const asked = await askForWindowsSandbox(ask, before)
    expect(asked.finding).toMatchObject({ kind: 'needs-setup', accountsReady: true })
    expect(asked.changes).toEqual(['set up the sandbox'])
    expect(ran).toEqual(['reg query', 'elevated -Install', 'person -Store'])
    expect(said.indexOf('asking')).toBeLessThan(said.findIndex((line) => line.startsWith('detail made')))
    expect(said.at(-1)).toBe('made')
    // Step 2, after the install: no reg query, no prompt, only koffi's calls (stood in for).
    const { finding, changes } = await setUpWindowsSandbox(setup, asked.finding)
    expect(finding.kind).toBe('works')
    expect(finding.record).toEqual({ windowsRunner: windowsRunnerPath(paths.dataDir), koffi: 'C:\\fb\\data\\dsh\\0.2.2-rc.5\\node_modules\\koffi', groupSid: GROUP })
    expect(ran).toEqual(['reg query', 'elevated -Install', 'person -Store'])
    expect(readFileSync(windowsRunnerPath(paths.dataDir), 'utf8')).toBe(WINDOWS_RUNNER_SOURCE)
    expect(existsSync(accessRecordFile(paths.stateDir))).toBe(true)
    expect(changes).toEqual(["installed Fieldbook's sandbox runner"])
    expect(said).toContain('detail made: the password of fieldbook-sandbox, kept with DPAPI')
  })

  // The passwords' files are found by Windows paths: on Windows only (CI's windows job); setUpForPerson, above, everywhere.
  it.runIf(process.platform === 'win32')('asks no administrator where it is set up for this person, with the group install.json has, and writes nothing', async () => {
    const { ran, said, ask, before } = computer({ record: SET_UP, kept: true })
    const { finding, changes } = await askForWindowsSandbox({ ...ask, previous: { windowsRunner: '', koffi: '', groupSid: GROUP } }, before)
    expect(finding).toMatchObject({ kind: 'needs-setup', accountsReady: true })
    expect(ran).toEqual(['reg query'])
    expect(changes).toEqual([])
    expect(said).not.toContain('asking')
    expect(said[0]).toMatch(/^ok The sandbox is set up for you/)
  })

  it.runIf(process.platform === 'win32')('sets it up again where an account was removed by hand, or the group made anew since install.json', async () => {
    const removed = computer({ record: SET_UP, kept: true })
    const check = removed.before.check!
    await askForWindowsSandbox(removed.ask, { ...removed.before, check: { ...check, accountSids: [ACCOUNTS[0]!] } })
    expect(removed.ran).toContain('elevated -Install')
    const anew = computer({ record: SET_UP, kept: true })
    await askForWindowsSandbox({ ...anew.ask, previous: { windowsRunner: '', koffi: '', groupSid: 'S-1-5-21-9-9-9-9' } }, anew.before)
    expect(anew.ran).toContain('elevated -Install')
  })

  it('refuses, without a prompt and without writing anything, where it is set up for another person on this computer', async () => {
    const { ran, said, ask, before, paths } = computer({ record: '    PersonSid    REG_SZ    S-1-5-21-1111111111-2222222222-3333333333-1077\r\n    AccountSids    REG_MULTI_SZ    S-1-5-21-1-2-3-1005\r\n' })
    const { finding } = await askForWindowsSandbox(ask, before)
    expect(finding.kind).toBe('refused')
    expect(finding.again).toBeUndefined()
    expect(finding.why).toMatch(/another person/)
    expect(ran).toEqual(['reg query'])
    expect(said).not.toContain('asking')
    expect(existsSync(paths.dataDir)).toBe(false)
  })

  it('says nothing can be told without the SID -Check gives, and does nothing in a dry run', async () => {
    const { ran, ask, before } = computer({})
    const blind = await askForWindowsSandbox(ask, { ...before, check: { ...before.check!, personSid: undefined } })
    expect(blind.finding).toMatchObject({ kind: 'failed' })
    expect(blind.finding.again).toBeUndefined()
    const dry = await askForWindowsSandbox({ ...ask, dryRun: true }, before)
    expect(dry.finding).toBe(before)
    expect(ran).toEqual([])
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('says why when the administrator step did not set it up, may be tried again, and keeps nothing', async () => {
    const { ran, said, ask, before } = computer({ group: undefined, elevatedCode: 1223 })
    const { finding } = await askForWindowsSandbox(ask, before)
    expect(finding).toMatchObject({ kind: 'failed', again: true, why: 'the administrator step did not set it up: the administrator prompt was answered no, or not answered in time, so nothing was changed' })
    // The prompt answered no: the step never ran, so there is no handoff folder to collect, and no "there is no ..." line.
    expect(ran).toEqual(['reg query', 'elevated -Install'])
    expect(said.filter((line) => line.startsWith('detail'))).toEqual([])
    const unseen = computer({ group: undefined, elevatedCode: 10 })
    expect((await askForWindowsSandbox(unseen.ask, unseen.before)).finding).toMatchObject({ again: true, why: expect.stringMatching(/Windows could not start the administrator step/) })
    expect(unseen.ran).toEqual(['reg query', 'elevated -Install'])
    // A step that ran and failed, or started and whose end could not be told: its handoff is collected.
    for (const elevatedCode of [5, 11]) {
      const failed = computer({ group: undefined, elevatedCode })
      await askForWindowsSandbox(failed.ask, failed.before)
      expect(failed.ran).toEqual(['reg query', 'elevated -Install', 'person -Store'])
    }
    // A profile in use: after a restart, setup again may go through.
    const inUse = computer({ group: undefined, elevatedCode: 6 })
    expect((await askForWindowsSandbox(inUse.ask, inUse.before)).finding).toMatchObject({ again: true })
    // An account of another's with the sandbox's name, a changed script, a bug, Secondary Logon off: not as they are.
    for (const elevatedCode of [7, 9, 2, 4]) {
      const fixed = computer({ group: undefined, elevatedCode })
      const finding = (await askForWindowsSandbox(fixed.ask, fixed.before)).finding
      expect(finding.kind).toBe('failed')
      expect(finding.again, String(elevatedCode)).toBeUndefined()
    }
    // A lookup that failed for a reason of its own is said before the prompt.
    const unread = computer({ group: undefined })
    await askForWindowsSandbox(unread.ask, { ...unread.before, check: { ...unread.before.check!, lookupError: 'the module could not be loaded' } })
    expect(unread.said).toContain("note Setup could not read the sandbox's accounts and group on this computer (the module could not be loaded), so it sets them up again.")
    // Another person's, found by the step itself; passwords DPAPI cannot keep in this sign-in: not to be tried again as is.
    const other = computer({ group: undefined, elevatedCode: 8 })
    expect((await askForWindowsSandbox(other.ask, other.before)).finding).toMatchObject({ kind: 'refused' })
    const noDpapi = computer({ group: undefined, storeCode: 4 })
    const stored = (await askForWindowsSandbox(noDpapi.ask, noDpapi.before)).finding
    expect(stored).toMatchObject({ kind: 'failed', why: expect.stringMatching(/DPAPI/) })
    expect(stored.again).toBeUndefined()
  })

  it('step 2 does nothing where the administrator step refused or failed, and never prompts', async () => {
    const { ran, setup } = computer({})
    for (const kind of ['refused', 'failed'] as const) {
      const found: WindowsSandboxFinding = { windowsSandbox: true, kind, why: 'no', unusable: {} }
      expect((await setUpWindowsSandbox(setup, found)).finding).toBe(found)
    }
    expect(ran).toEqual([])
  })

  // SEC4: the running agent's supervisor changes the same permissions and record, under a lock of its own process's.
  it('step 2 gives the permissions again only once the agent is stopped (or found not running), never while a session runs', async () => {
    // The runner's path is a Windows one (windowsRunnerPath): off Windows, a file of that name in the working folder,
    // which is a folder of the test's own meanwhile.
    const cwd = process.cwd()
    const working = mkdtempSync(join(tmpdir(), 'fieldbook-windows-cwd-'))
    process.chdir(working)
    try {
      await stepTwoStopsTheAgent()
    } finally {
      process.chdir(cwd)
      rmSync(working, { recursive: true, force: true })
    }
  })

  async function stepTwoStopsTheAgent(): Promise<void> {
    const project = { folder: 'C:\\p', real: 'C:\\p', ids: { groupSid: GROUP, personSid: PERSON, projectSid: 'S-1-4-1-2-2' }, root: [`(A;OICI;0x1301bf;;;${GROUP})`], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
    const recorded = `${JSON.stringify({ v: 1, projects: [project], reads: [] })}\n`
    for (const agent of ['stopped', 'not-running'] as const) {
      const { paths, setup, before, access, said } = computer({ agent })
      mkdirSync(paths.stateDir, { recursive: true })
      writeFileSync(accessRecordFile(paths.stateDir), recorded)
      const { finding } = await setUpWindowsSandbox(setup, { ...before, accountsReady: true })
      expect(finding.kind, agent).toBe('works')
      // The agent first; then the reads of Node, DeepSeek Harness and the runner given again, and the record written.
      expect(access[0], agent).toBe(`agent ${agent}`)
      expect(access.filter((line) => line.startsWith('agent'))).toHaveLength(1)
      expect(access.some((line) => line === `write ${setup.dshDir}`), agent).toBe(true)
      expect(readFileSync(accessRecordFile(paths.stateDir), 'utf8'), agent).not.toBe(recorded)
      // (The folder C:\p is not there to go through: a warning of its own, not that a session runs.)
      expect(said, agent).not.toContain(`warn ${ACCESS_SKIPPED_BUSY}`)
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root)
    }
    // A session runs: nothing read or written, the record as it was, and a warning that says what to do.
    const { paths, setup, before, access, said } = computer({ agent: 'busy' })
    mkdirSync(paths.stateDir, { recursive: true })
    writeFileSync(accessRecordFile(paths.stateDir), recorded)
    const { finding } = await setUpWindowsSandbox(setup, { ...before, accountsReady: true })
    // Set up, but not as it should be: no read of this DeepSeek Harness, Node or runner is recorded under the group.
    expect(finding).toMatchObject({ kind: 'works', record: { groupSid: GROUP }, accessSkipped: 'stale', why: ACCESS_STALE_WHY })
    expect(access).toEqual(['agent busy'])
    expect(readFileSync(accessRecordFile(paths.stateDir), 'utf8')).toBe(recorded)
    expect(said).toContain(`warn ${ACCESS_SKIPPED_BUSY}`)
    // Where those given before cover them, under this group: they stand, and it says so.
    const runnerDir = dirname(windowsRunnerPath(paths.dataDir))
    const covered: AccessRecord = { v: 1, projects: [project], reads: [setup.nodeDir, setup.dshDir, runnerDir].map((path) => ({ path, added: [`(A;OICI;0x1200a9;;;${GROUP})`] })) }
    expect(accessStale(covered, GROUP, [setup.nodeDir, `${setup.dshDir}\\`, runnerDir], 'C:\\Users\\you')).toBe(false)
    expect(accessStale(covered, 'S-1-5-21-9-9-9-9', [setup.nodeDir], 'C:\\Users\\you')).toBe(true)
    expect(accessStale({ ...covered, projects: [{ ...project, ids: { ...project.ids, groupSid: 'S-1-5-21-9-9-9-9' } }] }, GROUP, [setup.nodeDir], 'C:\\Users\\you')).toBe(true)
    // Node in the profile: each folder on the way needs FILE_READ_ATTRIBUTES with SYNCHRONIZE recorded; the attributes
    // alone, as a setup before that gave them, do not let Node start on Windows before 11 24H2, so they are stale.
    const inProfile = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node'
    const way = ['C:\\Users\\you\\AppData', 'C:\\Users\\you\\AppData\\Local', 'C:\\Users\\you\\AppData\\Local\\Fieldbook', 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data']
    const withWay = (rights: string): AccessRecord => ({ v: 1, projects: [project], reads: [{ path: inProfile, added: [`(A;OICI;0x1200a9;;;${GROUP})`] }, ...way.map((path) => ({ path, added: [`(A;;${rights};;;${GROUP})`] }))] })
    expect(accessStale(withWay('0x100080'), GROUP, [inProfile], 'C:\\Users\\you')).toBe(false)
    expect(accessStale(withWay('0x80'), GROUP, [inProfile], 'C:\\Users\\you')).toBe(true)
    expect(accessStale({ ...withWay('0x100080'), reads: withWay('0x100080').reads.slice(0, -1) }, GROUP, [inProfile], 'C:\\Users\\you')).toBe(true)
    writeFileSync(accessRecordFile(paths.stateDir), JSON.stringify(covered))
    const kept = await setUpWindowsSandbox(setup, { ...before, accountsReady: true })
    expect(kept.finding).toMatchObject({ kind: 'works', accessSkipped: 'kept', why: ACCESS_KEPT_WHY })
  }

  it('takes off a read entry given ahead for another SID than the group\'s first, even where step 2 then stops short; leaves the group\'s', async () => {
    const STRAY = 'S-1-5-21-9-9-9-9'
    // The runner's path is a Windows one (windowsRunnerPath): off Windows, a file of that name in the working folder,
    // which is the test's own meanwhile.
    // (On Windows a folder that is the working folder cannot be removed: there it stays where it is.)
    const cwd = process.cwd()
    const enter = (): void => {
      if (process.platform !== 'win32') process.chdir(root)
    }
    enter()
    cleanupCwd = () => process.chdir(cwd)
    for (const sid of [STRAY, GROUP]) {
      const { setup, before } = computer({ agent: 'not-running' })
      const written: string[] = []
      const backend: AclBackend = {
        read: async (path) => (path === setup.dshDir ? `D:AI${dshReadAce(sid)}(A;OICIID;FA;;;SY)` : 'D:(A;;FA;;;SY)'),
        write: async (path, change) => void written.push(`${path} ${change.dacl ?? ''}`),
      }
      const { finding } = await setUpWindowsSandbox({ ...setup, env: {}, native: { ...setup.native!, backend: () => backend }, readAheadSid: sid }, { ...before, accountsReady: true })
      expect(finding).toMatchObject({ kind: 'failed', why: 'USERPROFILE does not say where your profile folder is' })
      expect(written, sid).toEqual(sid === STRAY ? [`${setup.dshDir} D:AI(A;OICIID;FA;;;SY)`] : [])
      process.chdir(cwd)
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root)
      enter()
    }
    process.chdir(cwd)
    cleanupCwd = undefined
  })

  it('gives the folders on the way to Node by the real path of the profile, however USERPROFILE spells it (8.3, a junction)', async () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root, USERPROFILE: homedir() }, { platform: process.platform })
    const written = new Map<string, string>()
    const backend: AclBackend = { read: async (path) => written.get(path) ?? 'D:(A;;FA;;;SY)', write: async (path, change) => void (change.dacl !== undefined && written.set(path, change.dacl)) }
    const nodeDir = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3'
    const native = {
      personSid: () => PERSON, groupSid: () => GROUP, accountSids: () => ACCOUNTS, backend: () => backend,
      realPath: async (path: string) => path.replace(/^C:\\Users\\YOU~1(?=\\|$)/, 'C:\\Users\\you'),
    }
    const done = await grantWindowsReadsAgain(paths, { USERPROFILE: 'C:\\Users\\YOU~1' }, { nodeDir, dshDir: 'C:\\fb\\dsh' }, { stopAgent: async () => 'not-running', native })
    expect(done).toBe('done')
    for (const path of ['C:\\Users\\you\\AppData', 'C:\\Users\\you\\AppData\\Local', 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node']) expect(written.get(path)).toContain(`;;;${GROUP})`)
  })

  // Step 2 installs the runner by its Windows path: on Windows only (CI's windows job), as the tests above.
  it.runIf(process.platform === 'win32')("step 2 gives the folders on the way to Node by the profile's real path too (USERPROFILE as an 8.3 name)", async () => {
    const { setup, before, access } = computer({})
    const nodeDir = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3'
    const realPath = async (path: string) => path.replace(/^C:\\Users\\YOU~1(?=\\|$)/, 'C:\\Users\\you')
    const { finding } = await setUpWindowsSandbox({ ...setup, env: { USERPROFILE: 'C:\\Users\\YOU~1' }, nodeDir, native: { ...setup.native!, realPath } }, { ...before, accountsReady: true })
    expect(finding.kind).toBe('works')
    for (const path of ['C:\\Users\\you\\AppData', 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data', nodeDir]) expect(access).toContain(`write ${path}`)
  })

  it("step 2's own failures (koffi, the group, the grants) are not offered again: no administrator prompt would fix them", async () => {
    const { ran, setup, before } = computer({})
    const ready: WindowsSandboxFinding = { ...before, accountsReady: true }
    const noKoffi = await setUpWindowsSandbox({ ...setup, native: { ...setup.native!, personSid: () => { throw new Error('no koffi') } } }, ready)
    expect(noKoffi.finding).toMatchObject({ kind: 'failed', why: expect.stringMatching(/koffi/) })
    expect(noKoffi.finding.again).toBeUndefined()
    expect(ran).toEqual([])
  })
})

describe("setup's order on Windows, with Windows' programs and npm stood in for", () => {
  let root = ''
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-windows-order-')))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * `fieldbook setup --install-only --yes --events` in a home of its own, from a release bundle of the test's: what was
   * run, in order (-Check, reg.exe, the elevated step, -Store, npm), and the events.
   */
  async function installOnly({ elevatedCode = 0 }: { elevatedCode?: number } = {}) {
    const bundle = join(root, 'bundle')
    mkdirSync(join(bundle, 'pin'), { recursive: true })
    mkdirSync(join(bundle, 'dsh-plugins'))
    writeFileSync(join(bundle, 'fieldbook.js'), '// the core\n')
    const repoPin = fileURLToPath(new URL('../../../pin', import.meta.url))
    for (const name of PIN_COPY) writeFileSync(join(bundle, 'pin', name), readFileSync(join(repoPin, name)))
    writeFileSync(join(bundle, 'dsh-plugins', 'fieldbook-guard.mjs'), readFileSync(fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))))
    // A home in the profile folder, as setup takes one on Windows.
    mkdirSync(join(root, 'profile'))
    const env = { FIELDBOOK_HOME: join(root, 'profile', 'fieldbook'), USERPROFILE: join(root, 'profile'), SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows', PATH: process.env['PATH'] }
    const paths = fieldbookPaths(env, { platform: 'win32' })
    // Fieldbook's own Node, as setup.ps1 leaves it before it runs the core.
    mkdirSync(paths.nodeDir(pin.node.version), { recursive: true })
    writeFileSync(join(paths.nodeDir(pin.node.version), 'node.exe'), '')
    // setup.ps1's note that the data folder is Fieldbook's (it made it, for Node).
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
    const ran: string[] = []
    let stdout = ''
    let stderr = ''
    let offered = false
    vi.mocked(installDsh).mockImplementationOnce((options) => {
      ran.push('npm')
      offered = options.prepareFolder !== undefined
      options.onProgress?.(10)
      return Promise.reject(new DshInstallError('stood in for: the test stops here'))
    })
    const run = (file: string, args: readonly string[]): Promise<ProgramResult> => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1]
      const decoded = encoded === undefined || args.indexOf('-EncodedCommand') === -1 ? '' : Buffer.from(encoded, 'base64').toString('utf16le')
      if (file.endsWith('reg.exe')) {
        ran.push('reg query')
        return Promise.resolve({ code: 1, stdout: '' })
      }
      if (decoded.includes("$si.Verb = 'runas'")) {
        ran.push('elevated -Install')
        return Promise.resolve({ code: elevatedCode, stdout: '' })
      }
      if (decoded.includes(' -Check')) {
        ran.push('person -Check')
        return Promise.resolve({ code: 0, stdout: `{"dpapi":true,"dpapiError":"","seclogon":"Manual","languageMode":"FullLanguage","personSid":"${PERSON}","groupSid":null,"accountSids":[]}\r\n` })
      }
      if (decoded.includes(' -Store ')) {
        ran.push('person -Store')
        return Promise.resolve({ code: 0, stdout: '' })
      }
      ran.push('other')
      return Promise.resolve({ code: 0, stdout: '' })
    }
    const code = await main(['setup', '--install-only', '--yes', '--events'], {
      out: (text) => (stdout += text),
      err: (text) => (stderr += text),
      env,
      cwd: root,
      interactive: false,
      sharedTerminal: false,
      script: join(bundle, 'fieldbook.js'),
      platform: 'win32',
      undoGit: () => Promise.resolve('2.50.0'),
      signals: { on: () => () => undefined },
      runProgram: run,
    })
    const events = stdout.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>)
    return { code, ran, events, said: stderr, offered }
  }

  // Windows' paths and its scripts' folder: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')("asks for the administrator's permission right after step 1's checks, before npm installs DeepSeek Harness", async () => {
    const { ran, events, said, offered } = await installOnly()
    expect(ran, said).toEqual(['person -Check', 'reg query', 'elevated -Install', 'person -Store', 'npm'])
    // The accounts (and their group) are there now: DeepSeek Harness's folder is to get the group's read ahead of npm.
    expect(offered).toBe(true)
    const at = (match: (event: Record<string, unknown>) => boolean): number => events.findIndex(match)
    const asking = at((event) => event['type'] === 'administrator')
    expect(asking).toBeGreaterThan(at((event) => event['type'] === 'step' && event['step'] === 1))
    expect(asking).toBeLessThan(at((event) => event['type'] === 'step' && event['step'] === 2))
    expect(asking).toBeLessThan(at((event) => event['type'] === 'installing'))
  })

  it.runIf(process.platform === 'win32')('where the prompt is answered no (or not in time), says so before the install, which goes on, and that setup again may set it up', async () => {
    const { ran, events, said, offered } = await installOnly({ elevatedCode: 1223 })
    expect(ran, said).toEqual(['person -Check', 'reg query', 'elevated -Install', 'npm'])
    // No group to give it to: nothing given ahead.
    expect(offered).toBe(false)
    const sandbox = events.findIndex((event) => event['type'] === 'sandbox')
    expect(events[sandbox]).toEqual({ type: 'sandbox', ok: false, again: true, headline: "Fieldbook's sandbox is not set up: the administrator step did not set it up: the administrator prompt was answered no, or not answered in time, so nothing was changed" })
    expect(sandbox).toBeLessThan(events.findIndex((event) => event['type'] === 'step' && event['step'] === 2))
  })
})

describe("setup's step 2 on Windows and the running agent (SEC4), with Windows' programs, koffi's calls and npm stood in for", () => {
  let root = ''
  let cwd = ''
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-windows-agent-')))
    // Windows' paths (C:\fb\...): off Windows, files of those names in the working folder, which is the test's own.
    cwd = process.cwd()
    process.chdir(root)
  })
  afterEach(() => {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true })
  })

  const ACCOUNTS = ['S-1-5-21-1-2-3-1005', 'S-1-5-21-1-2-3-1006']
  // A process ID no process has (above Linux's pid_max, and odd, which Windows' never are).
  const GONE_PID = 4_194_305

  /**
   * `fieldbook setup --install-only --yes` where the sandbox is set up for this person already, DeepSeek Harness is to
   * be installed (npm stood in for), and a stand-in agent runs that stays after its first stop (as one started again
   * would), and goes at its second (`goes`) or not at all (a supervisor still there once stopped: another, or one
   * that did not go). What was asked, in order: the agent's stops (with the word left then) among the permissions'
   * reads and writes (with the word left then, and whether the access lock was held).
   */
  async function setUp({ goes }: { goes: boolean }) {
    const bundle = join(root, 'bundle')
    mkdirSync(join(bundle, 'pin'), { recursive: true })
    mkdirSync(join(bundle, 'dsh-plugins'))
    writeFileSync(join(bundle, 'fieldbook.js'), '// the core\n')
    const repoPin = fileURLToPath(new URL('../../../pin', import.meta.url))
    for (const name of PIN_COPY) writeFileSync(join(bundle, 'pin', name), readFileSync(join(repoPin, name)))
    writeFileSync(join(bundle, 'dsh-plugins', 'fieldbook-guard.mjs'), readFileSync(fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))))
    // On Windows, a profile folder of the test's own; elsewhere, Windows' paths taken as names in the working folder.
    const profile = process.platform === 'win32' ? join(root, 'profile') : 'C:\\Users\\you'
    if (process.platform === 'win32') mkdirSync(profile)
    const env = { FIELDBOOK_HOME: `${profile}\\fb`, USERPROFILE: profile, SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows', PATH: process.env['PATH'] }
    const paths = fieldbookPaths(env, { platform: 'win32' })
    mkdirSync(paths.nodeDir(pin.node.version), { recursive: true })
    writeFileSync(join(paths.nodeDir(pin.node.version), 'node.exe'), '')
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
    // Set up for this person: the passwords kept.
    const accounts = windowsSandboxAccounts(paths.configDir)
    mkdirSync(paths.configDir, { recursive: true })
    writeFileSync(accounts.offline.passwordFile, 'x')
    writeFileSync(accounts.online.passwordFile, 'x')
    mkdirSync(paths.stateDir, { recursive: true })
    const record = `${JSON.stringify({ v: 1, projects: [], reads: [] })}\n`
    writeFileSync(accessRecordFile(paths.stateDir), record)
    const asked: string[] = []
    const word = async (): Promise<string> => (await readStoppedOnPurpose(paths))?.by ?? 'no word'
    let listening: ControlServer | undefined
    await makeRunFolder(paths.runDir)
    {
      const files = agentFiles(paths)
      const server = await ControlServer.listen(files.socket, files.socketLock, {
        ping: () => ({ supervisorPid: GONE_PID }),
        status: () => ({ state: 'ready', supervisorPid: GONE_PID, startedAt: '2026-12-03T10:00:00.000Z', dataDir: paths.dataDir, sessionsRunning: 0, jobsRunning: 0 }),
        stop: async (request) => {
          asked.push(`agent stop${request['ifIdle'] === true ? ' if idle' : ''} (${await word()})`)
          // Gone at its second stop: the one before the permissions.
          if (goes && asked.filter((line) => line.startsWith('agent stop')).length === 2) setImmediate(() => void listening?.close())
          return { stopping: true }
        },
      })
      if (!(server instanceof ControlServer)) throw new Error('a supervisor already listens')
      listening = server
    }
    const backend: AclBackend = {
      read: async (path) => {
        asked.push(`read ${path} (${await word()}, ${existsSync(accessLockFile(paths.stateDir)) ? 'locked' : 'unlocked'})`)
        return 'D:(A;;FA;;;SY)'
      },
      write: async (path) => {
        asked.push(`write ${path} (${await word()}, ${existsSync(accessLockFile(paths.stateDir)) ? 'locked' : 'unlocked'})`)
      },
    }
    vi.mocked(installDsh).mockImplementationOnce(() => Promise.resolve(''))
    const run = (file: string, args: readonly string[]): Promise<ProgramResult> => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1]
      const decoded = encoded === undefined || args.indexOf('-EncodedCommand') === -1 ? '' : Buffer.from(encoded, 'base64').toString('utf16le')
      if (file.endsWith('reg.exe')) return Promise.resolve({ code: 0, stdout: `    PersonSid    REG_SZ    ${PERSON}\r\n    AccountSids    REG_MULTI_SZ    ${ACCOUNTS.join('\\0')}\r\n` })
      if (decoded.includes(' -Check')) return Promise.resolve({ code: 0, stdout: `{"dpapi":true,"dpapiError":"","seclogon":"Manual","languageMode":"FullLanguage","personSid":"${PERSON}","groupSid":"${GROUP}","accountSids":${JSON.stringify(ACCOUNTS)}}\r\n` })
      return Promise.resolve({ code: 0, stdout: '' })
    }
    let stdout = ''
    let stderr = ''
    let code: number
    try {
      code = await main(['setup', '--install-only', '--yes'], {
        out: (text) => (stdout += text),
        err: (text) => (stderr += text),
        env,
        cwd: root,
        interactive: false,
        sharedTerminal: false,
        script: join(bundle, 'fieldbook.js'),
        platform: 'win32',
        undoGit: () => Promise.resolve('2.50.0'),
        signals: { on: () => () => undefined },
        runProgram: run,
        windowsNative: () => ({ personSid: () => PERSON, groupSid: () => GROUP, accountSids: () => ACCOUNTS, backend: () => backend }),
        windowsRunnerCheck: () => Promise.resolve({ ok: true, ms: 1 } as never),
        accessLockWaitMs: 300,
      })
    } finally {
      await listening?.close().catch(() => undefined)
    }
    return { code, asked, said: stdout + stderr, record, recordNow: readFileSync(accessRecordFile(paths.stateDir), 'utf8'), wordAfter: await readStoppedOnPurpose(paths) }
  }

  it("stops an idle agent before the permissions (word left that setup stopped it, the access lock held), and takes the word back at the end", async () => {
    const { asked, said, record, recordNow, wordAfter } = await setUp({ goes: true })
    const writes = asked.filter((line) => line.startsWith('write '))
    // Its stop before DeepSeek Harness's install, then the one as the supervisor decides (if idle), then the permissions.
    expect(asked.slice(0, 2), said).toEqual(['agent stop (fieldbook setup)', 'agent stop if idle (fieldbook setup)'])
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((line) => line.endsWith('(fieldbook setup, locked)'))).toBe(true)
    expect(recordNow).not.toBe(record)
    expect(said).toContain("Stopped the agent, which nothing used, while setup gives the sandbox's permissions again")
    expect(wordAfter).toBeUndefined()
  })

  // (A supervisor that does not answer at all is taken for alive by supervisorAlive the same way: its own test, in
  // shared's; agent.where's runtime folder cannot be told this home's here, with Windows' paths off Windows.)
  it('gives no permission, and leaves the record as it was, where a supervisor is still there once stopped', async () => {
    const { asked, said, record, recordNow, wordAfter } = await setUp({ goes: false })
    expect(asked, said).toEqual(['agent stop (fieldbook setup)', 'agent stop if idle (fieldbook setup)'])
    expect(recordNow).toBe(record)
    expect(said).toContain(ACCESS_SKIPPED_BUSY)
    expect(said).toContain(ACCESS_STALE)
    expect(wordAfter).toBeUndefined()
  })
})

describe("uninstall's taking away of the sandbox, with Windows' programs and calls stood in for", () => {
  let root = ''
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-windows-remove-')))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** A home with a folder granted to the sandbox, setup's record naming `owner`, and what each program was asked. */
  async function home({ owner = PERSON, readFails = false, elevatedCode = 0 }: { owner?: string; readFails?: boolean; elevatedCode?: number } = {}) {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root, USERPROFILE: homedir() }, { platform: process.platform })
    const ids = { groupSid: GROUP, personSid: PERSON, projectSid: 'S-1-4-1-2-2' }
    const project = { folder: 'C:\\p', real: 'C:\\p', ids, root: [`(A;OICI;0x1301bf;;;${GROUP})`], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
    mkdirSync(paths.stateDir, { recursive: true })
    writeFileSync(accessRecordFile(paths.stateDir), JSON.stringify({ v: 1, projects: [project], reads: [] }))
    const ran: string[] = []
    const run = (file: string, args: readonly string[]): Promise<ProgramResult> => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1]
      const decoded = encoded === undefined || args.indexOf('-EncodedCommand') === -1 ? '' : Buffer.from(encoded, 'base64').toString('utf16le')
      if (file.endsWith('reg.exe')) {
        ran.push('reg query')
        return Promise.resolve({ code: 0, stdout: `    PersonSid    REG_SZ    ${owner}\r\n    AccountSids    REG_MULTI_SZ    S-1-5-21-1-2-3-1005\r\n` })
      }
      if (decoded.includes('WindowsIdentity]::GetCurrent()')) {
        ran.push('whoami')
        return Promise.resolve({ code: 0, stdout: `${PERSON}\r\n` })
      }
      if (decoded.includes("$si.Verb = 'runas'")) {
        // The elevated PowerShell's own command, encoded again inside this one.
        const inner = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(decoded)?.[1]
        const innerText = inner === undefined ? '' : Buffer.from(inner, 'base64').toString('utf16le')
        ran.push(`elevated ${innerText.includes(`-PersonSid '${PERSON}'`) ? 'with' : 'without'} -PersonSid`)
        return Promise.resolve({ code: elevatedCode, stdout: '' })
      }
      ran.push('person')
      return Promise.resolve({ code: 0, stdout: '' })
    }
    const backend: AclBackend = {
      read: () => (readFails ? Promise.reject(new Error('access denied')) : Promise.resolve(`D:(A;OICI;0x1301bf;;;${GROUP})(A;;FA;;;SY)`)),
      write: () => Promise.resolve(),
    }
    const native = { personSid: () => PERSON, groupSid: () => GROUP, accountSids: () => [], backend: () => backend }
    const say = { ok: () => undefined, warn: () => undefined, note: () => undefined, detail: () => undefined }
    return { paths, ran, context: { paths, env: {}, run, systemRoot: 'C:\\Windows', dshDir: 'C:\\fb\\dsh' as string | undefined, say, native } }
  }

  it('leaves the accounts where the grants could not even be tried (no DeepSeek Harness, so no koffi): a problem', async () => {
    const { ran, context } = await home()
    const removed = await removeWindowsSandbox({ ...context, dshDir: undefined })
    expect(removed.problems.join(' ')).toMatch(/could not be taken back.*not installed/)
    expect(removed.problems.join(' ')).toMatch(/accounts were left/)
    expect(ran).toEqual(['reg query'])
  })

  // SEC4: never beside a supervisor reading or writing the record (one starting while uninstall runs, say).
  it('takes the grants back under the access lock, and gives up, taking nothing back, while another process holds it', async () => {
    const { paths, context } = await home()
    const seen: string[] = []
    const backend: AclBackend = {
      read: () => {
        seen.push(`read ${existsSync(accessLockFile(paths.stateDir)) ? 'locked' : 'unlocked'}`)
        return Promise.resolve(`D:(A;OICI;0x1301bf;;;${GROUP})(A;;FA;;;SY)`)
      },
      write: () => {
        seen.push(`write ${existsSync(accessLockFile(paths.stateDir)) ? 'locked' : 'unlocked'}`)
        // Refused: the accounts are then left, and no elevated step runs (which needs Windows).
        return Promise.reject(new Error('access denied'))
      },
    }
    const native = { ...context.native, backend: () => backend }
    await removeWindowsSandbox({ ...context, native })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((line) => line.endsWith(' locked'))).toBe(true)
    expect(existsSync(accessLockFile(paths.stateDir))).toBe(false)
    // Held by another live process (this one stands for it) for longer than the wait.
    seen.length = 0
    writeFileSync(accessLockFile(paths.stateDir), `${process.pid}\n`)
    const removed = await removeWindowsSandbox({ ...context, native, lockWaitMs: 200 })
    expect(seen).toEqual([])
    expect(removed.problems.join(' ')).toMatch(/not taken back: Another process holds/)
  })

  it('leaves the accounts where a grant could not be taken back, and keeps the passwords', async () => {
    const { ran, context } = await home({ readFails: true })
    const removed = await removeWindowsSandbox(context)
    expect(removed.problems.join(' ')).toMatch(/could not be taken back \(C:\\p: access denied\)/)
    expect(ran).toEqual(['reg query'])
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')("takes the grants back, then runs the elevated undo told whose the accounts are", async () => {
    const { ran, context } = await home()
    const removed = await removeWindowsSandbox(context)
    expect(removed.problems).toEqual([])
    expect(ran).toEqual(['reg query', 'whoami', 'elevated with -PersonSid', 'person', 'person'])
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('where the prompt is answered no, says so, collects no report, and keeps the passwords', async () => {
    const { ran, context } = await home({ elevatedCode: 1223 })
    const removed = await removeWindowsSandbox(context)
    expect(removed.problems).toEqual(["the sandbox's accounts were not removed: the administrator prompt was answered no, or not answered in time, so nothing was changed"])
    expect(ran).toEqual(['reg query', 'whoami', 'elevated with -PersonSid'])
  })

  it.runIf(process.platform === 'win32')("leaves another person's accounts, and runs no elevated step", async () => {
    const { ran, context } = await home({ owner: 'S-1-5-21-1111111111-2222222222-3333333333-1077' })
    const removed = await removeWindowsSandbox(context)
    expect(removed.done.join(' ')).toMatch(/another person/)
    expect(ran).not.toContain('elevated with -PersonSid')
  })
})

describe("DeepSeek Harness's folder given the sandbox's read entry before npm writes into it", () => {
  const INHERITED = '(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;' + PERSON + ')'
  const BEFORE = `D:AI${INHERITED}`
  const AFTER = `D:AI(A;OICI;0x1200a9;;;${GROUP})${INHERITED}`

  it('is the entry reapplyAccess gives there, exactly: read and execute, inherited by everything in it', () => {
    expect(dshReadAce(GROUP)).toBe(`(A;OICI;0x1200a9;;;${GROUP})`)
    // .NET writes it with the same mask under its own name (FRFX in SDDL's letters): the same entry.
    expect(readAheadProblem(BEFORE, `D:AI(A;OICI;FRFX;;;${GROUP})${INHERITED}`, GROUP)).toBeUndefined()
    expect(readAheadProblem(BEFORE, AFTER, GROUP)).toBeUndefined()
    // As CI 52408686666 had it: a new folder's DACL without AI, which Windows sets as it writes the entry.
    expect(readAheadProblem(`D:${INHERITED}`, AFTER, GROUP)).toBeUndefined()
  })

  it('counts nothing but that entry added: another mask, inheritance, SID, an entry lost or added, or flags changed', () => {
    expect(readAheadProblem(BEFORE, `D:AI(A;OICI;0x1301bf;;;${GROUP})${INHERITED}`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(BEFORE, `D:AI(A;CI;0x1200a9;;;${GROUP})${INHERITED}`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(BEFORE, `D:AI(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-4)${INHERITED}`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(BEFORE, `D:AI(A;OICI;0x1200a9;;;${GROUP})(A;OICIID;FA;;;SY)`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(BEFORE, `D:AI(A;OICI;0x1200a9;;;${GROUP})(A;;FA;;;WD)${INHERITED}`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(BEFORE, `D:PAI(A;OICI;0x1200a9;;;${GROUP})${INHERITED}`, GROUP)).toMatch(/flags changed/)
    expect(readAheadProblem(BEFORE, `D:(A;OICI;0x1200a9;;;${GROUP})${INHERITED}`, GROUP)).toMatch(/flags changed/)
    // In Windows' order, the entries before kept in theirs: one moved, or the new one after what is inherited, counts.
    expect(readAheadProblem(BEFORE, `D:AI(A;OICI;0x1200a9;;;${GROUP})(A;OICIID;FA;;;BA)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(BEFORE, `D:AI${INHERITED}(A;OICI;0x1200a9;;;${GROUP})`, GROUP)).toMatch(/not the ones before/)
    expect(readAheadProblem(AFTER, AFTER, GROUP)).toBe('it had the entry already')
    expect(readAheadProblem('D:NO_ACCESS_CONTROL', AFTER, GROUP)).toBe('it has no access control list')
  })

  it("finds the group by its name as -Check does, and reads the folder's permissions before and after", () => {
    const script = readAheadScript("C:\\Users\\o'neil\\fb\\dsh\\.0.2.2.partial-0123456789ab")
    expect(script).toContain("Get-LocalGroup -Name 'fieldbook-sandboxes'")
    expect(script).toContain("[System.IO.DirectoryInfo]::new('C:\\Users\\o''neil\\fb\\dsh\\.0.2.2.partial-0123456789ab')")
    expect(script).toContain("[System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [System.Security.AccessControl.PropagationFlags]::None")
  })

  it('records the entry before npm writes, under the access lock, by the final folder; and where it cannot, says so', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-read-ahead-')))
    try {
      const paths = fieldbookPaths({ FIELDBOOK_HOME: root, USERPROFILE: homedir() }, { platform: process.platform })
      const target = paths.dshDir('0.2.2')
      mkdirSync(paths.dshFolder, { recursive: true })
      mkdirSync(paths.stateDir, { recursive: true })
      writeFileSync(accessRecordFile(paths.stateDir), JSON.stringify({ v: 1, projects: [], reads: [{ path: target, added: ['(A;;0x100080;;;S-1-5-21-1-2-3-4)'] }] }))
      const answer = () => Promise.resolve({ code: 0, stdout: `sid ${GROUP}\r\nbefore ${BEFORE}\r\nafter ${AFTER}\r\n` })
      const locked: boolean[] = []
      const record = async (sid: string): Promise<void> => {
        await recordReadAhead(paths, target, sid)
        locked.push(existsSync(accessLockFile(paths.stateDir)))
      }
      expect(await grantDshReadAhead(answer, 'C:\\Windows', join(paths.dshFolder, '.0.2.2.partial-0123456789ab'), { record })).toEqual({ sid: GROUP })
      expect(locked).toEqual([false])
      expect((JSON.parse(readFileSync(accessRecordFile(paths.stateDir), 'utf8')) as AccessRecord).reads).toEqual([{ path: target, added: ['(A;;0x100080;;;S-1-5-21-1-2-3-4)', dshReadAce(GROUP)] }])
      // Held by another live process for longer than the wait: not given ahead (the folder is made again).
      writeFileSync(accessLockFile(paths.stateDir), `${process.pid}\n`)
      const held = await grantDshReadAhead(answer, 'C:\\Windows', join(paths.dshFolder, '.0.2.2.partial-0123456789ab'), { record: (sid) => recordReadAhead(paths, target, sid, { lockWaitMs: 100 }) })
      expect(held).toEqual({ failed: expect.stringMatching(/^its entry could not be recorded: /) })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('gives the SID where Windows PowerShell did exactly that, and why not otherwise', async () => {
    const answer = (code: number | null, stdout: string) => () => Promise.resolve({ code, stdout })
    expect(await grantDshReadAhead(answer(0, `sid ${GROUP}\r\nbefore ${BEFORE}\r\nafter ${AFTER}\r\n`), 'C:\\Windows', 'C:\\f')).toEqual({ sid: GROUP })
    expect(await grantDshReadAhead(answer(1, ''), 'C:\\Windows', 'C:\\f')).toEqual({ failed: 'Windows PowerShell did not give it (exit code 1)' })
    expect(await grantDshReadAhead(answer(0, `sid ${GROUP}\r\nbefore ${BEFORE}\r\nafter ${BEFORE}\r\n`), 'C:\\Windows', 'C:\\f')).toEqual({ failed: expect.stringMatching(/not the ones before/) })
  })
})

describe("uninstall's reads on Fieldbook's own install, left until the group is gone", () => {
  let root = ''
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-windows-own-')))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("names the versions of Node and DeepSeek Harness and the runner's folder, not the folders on the way", () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: 'C:\\Users\\you\\AppData\\Local\\Fieldbook', USERPROFILE: 'C:\\Users\\you' }, { platform: 'win32' })
    expect(inOwnInstall(paths, `${paths.dshFolder}\\0.2.2`)).toBe(true)
    expect(inOwnInstall(paths, `${paths.nodeFolder.toUpperCase()}\\24.22.3\\`)).toBe(true)
    expect(inOwnInstall(paths, `${paths.dataDir}\\windows`)).toBe(true)
    expect(inOwnInstall(paths, paths.dshFolder)).toBe(false)
    expect(inOwnInstall(paths, paths.dataDir)).toBe(false)
    expect(inOwnInstall(paths, 'C:\\Users\\you')).toBe(false)
    expect(inOwnInstall(paths, `${paths.dataDir}\\dsh-home`)).toBe(false)
  })

  it('takes them back after all where the accounts stay (a folder of the person\'s could not be taken back)', async () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root, USERPROFILE: homedir() }, { platform: process.platform })
    const dsh = join(paths.dshFolder, '0.2.2')
    const project = { folder: 'C:\\p', real: 'C:\\p', ids: { groupSid: GROUP, personSid: PERSON, projectSid: 'S-1-4-1-2-2' }, root: [`(A;OICI;0x1301bf;;;${GROUP})`], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
    mkdirSync(paths.stateDir, { recursive: true })
    writeFileSync(accessRecordFile(paths.stateDir), JSON.stringify({ v: 1, projects: [project], reads: [{ path: dsh, added: [dshReadAce(GROUP)] }] }))
    const order: string[] = []
    const backend: AclBackend = {
      read: (path) => (path === 'C:\\p' ? Promise.reject(new Error('access denied')) : Promise.resolve(`D:AI${dshReadAce(GROUP)}(A;OICIID;FA;;;SY)`)),
      write: (path) => {
        order.push(path)
        return Promise.resolve()
      },
    }
    const run = (file: string): Promise<ProgramResult> => Promise.resolve(file.endsWith('reg.exe') ? { code: 0, stdout: `    PersonSid    REG_SZ    ${PERSON}\r\n` } : { code: 0, stdout: '' })
    const native = { personSid: () => PERSON, groupSid: () => GROUP, accountSids: () => [], backend: () => backend }
    const say = { ok: () => undefined, warn: () => undefined, note: () => undefined, detail: () => undefined }
    const removed = await removeWindowsSandbox({ paths, env: {}, run, systemRoot: 'C:\\Windows', dshDir: 'C:\\fb\\dsh', say, native })
    expect(removed.problems.join(' ')).toMatch(/accounts were left/)
    // Not in the first pass (the person's folders first), but before this returns.
    expect(order).toEqual([dsh])
    expect(removed.done).toContainEqual(expect.stringMatching(/^Took back the sandbox's permissions on Fieldbook's own Node, DeepSeek Harness and runner \(\d+\.\d s\)$/))
    expect((JSON.parse(readFileSync(accessRecordFile(paths.stateDir), 'utf8')) as AccessRecord).reads).toEqual([])
  })

  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  // The scripts are written and run by Windows paths: on Windows only (CI's windows job).
  it.runIf(process.platform === 'win32')('leaves them, not written, only where the elevated step says it removed the group and its SID names nothing now', async () => {
    const cases = [
      { name: 'removed', elevatedCode: 0, report: `removed: the group ${'fieldbook-sandboxes'}`, resolves: false, left: true },
      { name: 'kept', elevatedCode: 0, report: 'kept: the group fieldbook-sandboxes: Fieldbook did not make it', resolves: false, left: false },
      { name: 'still-there', elevatedCode: 0, report: 'removed: the group fieldbook-sandboxes', resolves: true, left: false },
      { name: 'answered-no', elevatedCode: 1223, report: '', resolves: true, left: false },
    ]
    for (const each of cases) {
      const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, each.name), USERPROFILE: homedir() }, { platform: process.platform })
      const dsh = join(paths.dshFolder, '0.2.2')
      const project = { folder: 'C:\\p', real: 'C:\\p', ids: { groupSid: GROUP, personSid: PERSON, projectSid: 'S-1-4-1-2-2' }, root: [`(A;OICI;0x1301bf;;;${GROUP})`], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
      mkdirSync(paths.stateDir, { recursive: true })
      writeFileSync(accessRecordFile(paths.stateDir), JSON.stringify({ v: 1, projects: [project], reads: [{ path: dsh, added: [dshReadAce(GROUP)] }] }))
      const order: string[] = []
      const backend: AclBackend = {
        read: (path) => Promise.resolve(path === 'C:\\p' ? `D:(A;OICI;0x1301bf;;;${GROUP})(A;;FA;;;SY)` : `D:AI${dshReadAce(GROUP)}(A;OICIID;FA;;;SY)`),
        write: (path) => {
          order.push(path)
          return Promise.resolve()
        },
      }
      const run = (file: string, args: readonly string[]): Promise<ProgramResult> => {
        const encoded = args[args.indexOf('-EncodedCommand') + 1]
        const decoded = encoded === undefined || args.indexOf('-EncodedCommand') === -1 ? '' : Buffer.from(encoded, 'base64').toString('utf16le')
        if (file.endsWith('reg.exe')) return Promise.resolve({ code: 0, stdout: `    PersonSid    REG_SZ    ${PERSON}\r\n` })
        if (decoded.includes('WindowsIdentity]::GetCurrent()')) return Promise.resolve({ code: 0, stdout: `${PERSON}\r\n` })
        if (decoded.includes("$si.Verb = 'runas'")) return Promise.resolve({ code: each.elevatedCode, stdout: '' })
        // The person's steps: the elevated step's report (and nothing of note from -Forget).
        return Promise.resolve({ code: 0, stdout: `${each.report}\r\n` })
      }
      const asked: string[] = []
      const native = { personSid: () => PERSON, groupSid: () => GROUP, accountSids: () => [], backend: () => backend, sidResolves: (sid: string) => (asked.push(sid), each.resolves) }
      const say = { ok: () => undefined, warn: () => undefined, note: () => undefined, detail: () => undefined }
      const removed = await removeWindowsSandbox({ paths, env: {}, run, systemRoot: 'C:\\Windows', dshDir: 'C:\\fb\\dsh', say, native })
      if (each.left) {
        expect(order, each.name).toEqual(['C:\\p'])
        expect(asked).toEqual([GROUP])
        expect(removed.done).toContain("Left the entries on Fieldbook's own Node, DeepSeek Harness and runner, which are removed next: the group they named is gone")
      } else {
        expect(order, each.name).toEqual(['C:\\p', dsh])
      }
    }
  })
})

describe('whether the group the reads left name is gone, by its SID', () => {
  it('is gone only where none of the SIDs names anything now, and never on a guess', () => {
    const reads = [{ added: [dshReadAce(GROUP)] }, { added: [`(A;;0x100080;;;${GROUP})`] }]
    const native = (resolves: (sid: string) => boolean) => ({ personSid: () => PERSON, groupSid: () => undefined, accountSids: () => [], backend: () => ({}) as AclBackend, sidResolves: resolves })
    const asked: string[] = []
    expect(groupsGone(native((sid) => (asked.push(sid), false)), reads)).toBe(true)
    expect(asked).toEqual([GROUP])
    expect(groupsGone(native(() => true), reads)).toBe(false)
    expect(groupsGone(native(() => { throw new Error('koffi') }), reads)).toBe(false)
    expect(groupsGone({ ...native(() => false), sidResolves: undefined }, reads)).toBe(false)
  })
})

