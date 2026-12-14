// The shared core's Windows parts that need no Windows to decide: where Fieldbook's files go, which folders a session
// may open in, who may reach Fieldbook's files and git by their security's text, the control pipe's name, install.json's
// record of the sandbox and the patch's row for its runner, and the presets' command tool. Run on every system; CI's
// windows job runs them there too.
import { describe, expect, it } from 'vitest'
import { connectPath, newPipeName, parsePipeName, usesPipeFile } from '../src/agent/control.ts'
import { agentFiles } from '../src/agent/files.ts'
import { isWindowsSandboxRecord, parseInstall, sandboxRunnerFor, unusableOf } from '../src/agent/install.ts'
import { socketPathProblem } from '../src/agent/run-folder.ts'
import { windowsSecurityTrusted, windowsGitFolders } from '../src/checkpoints/git.ts'
import { defaultConfig } from '../src/config.ts'
import { judgeWindowsSecurity } from '../src/file-access.ts'
import { generatePatch } from '../src/patch.ts'
import { fieldbookPaths, WINDOWS_COMMAND_NAME } from '../src/paths.ts'
import { presetPlugins } from '../src/presets.ts'
import { checkWindowsSessionFolder } from '../src/windows/session-folder.ts'
import type { WindowsFolderFs } from '../src/windows/session-folder.ts'

const PERSON = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
const OTHER = 'S-1-5-21-1111111111-2222222222-3333333333-1002'
const ENV = { LOCALAPPDATA: 'C:\\Users\\you\\AppData\\Local', USERPROFILE: 'C:\\Users\\you', SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData', TEMP: 'C:\\Users\\you\\AppData\\Local\\Temp', APPDATA: 'C:\\Users\\you\\AppData\\Roaming' }
const paths = fieldbookPaths(ENV, { platform: 'win32' })

describe("Fieldbook's folders on Windows", () => {
  it('puts everything in %LOCALAPPDATA%\\Fieldbook, the runtime folder in the data folder, and the command as a .cmd', () => {
    expect(paths.dataDir).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data')
    expect(paths.configDir).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\config')
    expect(paths.stateDir).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\state')
    expect(paths.cacheDir).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\cache')
    expect(paths.runDir).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\run')
    expect(paths.binLink).toBe(`C:\\Users\\you\\AppData\\Local\\Fieldbook\\bin\\${WINDOWS_COMMAND_NAME}`)
    expect(paths.nodeDir('24.22.3')).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3')
    expect(paths.credentialsFile).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\dsh-home\\.credentials.yaml')
  })

  it('takes FIELDBOOK_HOME on a drive instead, and refuses one that is not a full path on a drive', () => {
    expect(fieldbookPaths({ FIELDBOOK_HOME: 'C:\\Users\\you\\fb\\', USERPROFILE: 'C:\\Users\\you' }, { platform: 'win32' }).dataDir).toBe('C:\\Users\\you\\fb\\data')
    // Outside the profile, it would take a folder's permissions that may let every account in.
    expect(() => fieldbookPaths({ FIELDBOOK_HOME: 'D:\\fb', USERPROFILE: 'C:\\Users\\you' }, { platform: 'win32' })).toThrow(/in your profile folder/)
    expect(() => fieldbookPaths({ FIELDBOOK_HOME: 'C:\\Users\\you', USERPROFILE: 'C:\\Users\\you' }, { platform: 'win32' })).toThrow(/in your profile folder/)
    // LOCALAPPDATA, too, only on a drive: not a rooted or UNC path.
    expect(() => fieldbookPaths({ LOCALAPPDATA: '\\\\server\\share' }, { platform: 'win32' })).toThrow(/LOCALAPPDATA/)
    expect(() => fieldbookPaths({ LOCALAPPDATA: '\\Users\\you' }, { platform: 'win32' })).toThrow(/LOCALAPPDATA/)
    expect(() => fieldbookPaths({ FIELDBOOK_HOME: 'fb' }, { platform: 'win32' })).toThrow(/absolute path on a drive/)
    expect(() => fieldbookPaths({ FIELDBOOK_HOME: '\\\\server\\share\\fb' }, { platform: 'win32' })).toThrow(/absolute path on a drive/)
    expect(() => fieldbookPaths({}, { platform: 'win32' })).toThrow(/LOCALAPPDATA/)
  })

  it('names the control pipe in agent.pipe, with no limit on its path', () => {
    expect(agentFiles(paths, paths.runDir, 'win32').socket).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\run\\agent.pipe')
    expect(agentFiles(paths, paths.runDir, 'win32').socketLock).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\run\\agent.pipe.lock')
    expect(socketPathProblem(`C:\\${'x'.repeat(300)}\\agent.pipe`, 104, 'win32')).toBeUndefined()
  })
})

describe("the supervisor's named pipe", () => {
  it('is new and random each time, and only a name of its form is taken from the file', async () => {
    const one = newPipeName()
    expect(one).toMatch(/^\\\\\.\\pipe\\fieldbook-[0-9a-f]{32}$/)
    expect(newPipeName()).not.toBe(one)
    expect(parsePipeName(`${one}\r\n`)).toBe(one)
    for (const other of ['\\\\.\\pipe\\something-else', '\\\\server\\pipe\\fieldbook-00000000000000000000000000000000', '/tmp/agent.sock', '']) expect(parsePipeName(other)).toBeUndefined()
    expect(usesPipeFile('win32')).toBe(true)
    expect(usesPipeFile('linux')).toBe(false)
    expect(await connectPath('/run/x/agent.sock', 'linux')).toBe('/run/x/agent.sock')
    await expect(connectPath('/nonexistent/agent.pipe', 'win32')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('which folders a session may open in, on Windows', () => {
  const fs = (existing: readonly string[] = [], links: Readonly<Record<string, string>> = {}): WindowsFolderFs => ({
    realpath: (path) => {
      const link = Object.keys(links).find((from) => path.toLowerCase() === from.toLowerCase() || path.toLowerCase().startsWith(`${from.toLowerCase()}\\`))
      if (link !== undefined) return `${links[link] ?? ''}${path.slice(link.length)}`
      if (existing.some((each) => each.toLowerCase() === path.toLowerCase() || each.toLowerCase().startsWith(`${path.toLowerCase()}\\`)) || /^[A-Za-z]:\\?$/.test(path)) return path
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
    },
    exists: (path) => existing.some((each) => each.toLowerCase() === path.toLowerCase()),
  })
  const check = (folder: string, disk = fs()): string => {
    const found = checkWindowsSessionFolder(folder, paths, ENV, disk)
    return found.ok ? 'ok' : found.problem
  }

  it('takes a project folder, in the profile or on another drive', () => {
    expect(check('C:\\Users\\you\\projects\\app')).toBe('ok')
    expect(check('D:\\work\\app\\')).toBe('ok')
    expect(check('c:\\users\\YOU\\projects\\app')).toBe('ok')
  })

  it('refuses what is not a full path on a drive, a drive, the profile and what holds it, in any case', () => {
    expect(check('projects\\app')).toBe('not-absolute')
    expect(check('\\\\server\\share\\app')).toBe('not-absolute')
    expect(check('C:\\')).toBe('system-folder')
    expect(check('D:')).toBe('not-absolute')
    expect(check('C:\\Users\\you')).toBe('home-folder')
    expect(check('c:\\USERS')).toBe('home-folder')
  })

  it("refuses Windows' and programs' folders, the temporary ones, Fieldbook's and the protected ones", () => {
    expect(check('C:\\Windows\\System32')).toBe('system-folder')
    expect(check('C:\\Program Files\\Git')).toBe('system-folder')
    expect(check('C:\\ProgramData\\x')).toBe('system-folder')
    expect(check('C:\\Users\\you\\AppData\\Local\\Temp\\proj')).toBe('temporary-folder')
    expect(check('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\x')).toBe('fieldbook-folder')
    expect(check('C:\\Users\\you\\AppData\\Local')).toBe('fieldbook-folder')
    expect(check('C:\\Users\\you\\AppData')).toBe('fieldbook-folder')
    expect(check('C:\\Users\\you\\.ssh')).toBe('protected-folder')
    expect(check('C:\\Users\\you\\Documents\\WindowsPowerShell\\Scripts')).toBe('protected-folder')
    expect(check('C:\\Users\\you\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup')).toBe('protected-folder')
  })

  it('follows a link (junction) to where it leads, and refuses a folder whose nearest .git is the profile', () => {
    expect(check('D:\\link\\x', fs([], { 'D:\\link': 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data' }))).toBe('fieldbook-folder')
    expect(check('D:\\link\\x', fs([], { 'D:\\link': 'C:\\Windows' }))).toBe('system-folder')
    expect(check('C:\\Users\\you\\projects\\app', fs(['C:\\Users\\you\\.git', 'C:\\Users\\you\\projects\\app']))).toBe('home-repository')
    expect(check('C:\\Users\\you\\projects\\app', fs(['C:\\Users\\you\\.git', 'C:\\Users\\you\\projects\\app\\.git']))).toBe('ok')
  })
})

describe("who may reach Fieldbook's files, by their security", () => {
  it("passes a file of the person's that only they, SYSTEM and the Administrators may reach", () => {
    expect(judgeWindowsSecurity(`O:${PERSON}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${PERSON})`, PERSON)).toEqual({ kind: 'ok' })
    // Owned by the Administrators (an administrator's files can be), inherited entries, an inherit-only one for others.
    expect(judgeWindowsSecurity(`O:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${PERSON})(A;OICIIO;FA;;;CO)`, PERSON)).toEqual({ kind: 'ok' })
    // A deny entry, and an entry that reads attributes alone, with SYNCHRONIZE or without (the sandbox's group, on the
    // folders on the way).
    expect(judgeWindowsSecurity(`O:${PERSON}D:(D;;FA;;;WD)(A;;FA;;;${PERSON})(A;;0x80;;;${OTHER})`, PERSON)).toEqual({ kind: 'ok' })
    expect(judgeWindowsSecurity(`O:${PERSON}D:(A;;FA;;;${PERSON})(A;;0x100080;;;${OTHER})`, PERSON)).toEqual({ kind: 'ok' })
    // The computer's built-in Administrator account, as GitHub's runners list it on the profile's folders.
    expect(judgeWindowsSecurity(`O:${PERSON}D:AI(A;OICIID;FA;;;LA)(A;OICIID;FA;;;S-1-5-21-1-2-3-500)(A;OICIID;FA;;;${PERSON})`, PERSON, 'S-1-5-21-1-2-3')).toEqual({ kind: 'ok' })
    // Another computer's or a domain's -500 is not this computer's Administrator.
    expect(judgeWindowsSecurity(`O:${PERSON}D:(A;;FA;;;S-1-5-21-9-9-9-500)(A;;FA;;;${PERSON})`, PERSON, 'S-1-5-21-1-2-3').kind).toBe('refused')
  })

  it('refuses one another account owns, may read or change, or that has no list at all', () => {
    expect(judgeWindowsSecurity(`O:${OTHER}D:(A;;FA;;;${PERSON})`, PERSON).kind).toBe('refused')
    expect(judgeWindowsSecurity(`O:${PERSON}D:(A;;FA;;;${PERSON})(A;;FR;;;BU)`, PERSON)).toEqual({ kind: 'refused', what: 'may be read or changed by another account (S-1-5-32-545), as its permissions say' })
    expect(judgeWindowsSecurity(`O:${PERSON}D:(A;;0x1301bf;;;${OTHER})`, PERSON).kind).toBe('refused')
    expect(judgeWindowsSecurity(`O:${PERSON}D:NO_ACCESS_CONTROL`, PERSON).kind).toBe('refused')
    expect(judgeWindowsSecurity('not sddl', PERSON).kind).toBe('not-checked')
    // No owner, or an allow entry of another kind (an object or a callback one), fails closed.
    expect(judgeWindowsSecurity(`D:(A;;FA;;;${PERSON})`, PERSON).kind).toBe('refused')
    expect(judgeWindowsSecurity(`O:${PERSON}D:(A;;FA;;;${PERSON})(XA;;FA;;;WD;(Member_of {SID(BA)}))`, PERSON).kind).toBe('refused')
    expect(judgeWindowsSecurity(`O:${PERSON}D:(OD;;FA;;;WD)(A;;FA;;;${PERSON})`, PERSON)).toEqual({ kind: 'ok' })
  })
})

describe('the git undo takes on Windows', () => {
  it("is Git for Windows' installer's, for the computer or the person", () => {
    expect(windowsGitFolders(ENV)).toEqual(['C:\\Program Files\\Git\\cmd', 'C:\\Program Files (x86)\\Git\\cmd', 'C:\\Users\\you\\AppData\\Local\\Programs\\Git\\cmd'])
  })

  it('is trusted only where its owner and every entry that applies are the trusted ones, or change nothing', () => {
    const programFiles = 'O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464D:PAI(A;;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)(A;OICIIO;GA;;;CO)(A;;0x1301bf;;;SY)(A;;0x1301bf;;;BA)(A;;0x1200a9;;;BU)(A;;0x1200a9;;;AC)'
    expect(windowsSecurityTrusted(programFiles, PERSON, 0x2 | 0x10000)).toBe(true)
    // C:\ lets Authenticated Users add folders: not a change of what is there.
    expect(windowsSecurityTrusted('O:SYD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)', PERSON, 0x40 | 0x10000 | 0x40000 | 0x80000)).toBe(true)
    // The person's own install.
    expect(windowsSecurityTrusted(`O:${PERSON}D:(A;OICI;FA;;;${PERSON})(A;OICI;FA;;;SY)`, PERSON, 0x2)).toBe(true)
    // Users may write: not trusted; nor another owner.
    expect(windowsSecurityTrusted(`O:BAD:(A;;0x1301bf;;;BU)`, PERSON, 0x2)).toBe(false)
    expect(windowsSecurityTrusted(`O:${OTHER}D:(A;;FA;;;SY)`, PERSON, 0x2)).toBe(false)
    expect(windowsSecurityTrusted(`O:BAD:(A;;FA;;;SY)(OA;;FA;;;WD)`, PERSON, 0x2)).toBe(false)
    expect(windowsSecurityTrusted(`D:(A;;FA;;;SY)`, PERSON, 0x2)).toBe(false)
  })
})

describe("install.json's record of the Windows sandbox, and the patch it makes", () => {
  const base = { version: 1, node: { path: 'C:\\fb\\data\\node\\24.22.3\\node.exe', version: '24.22.3' }, dsh: { root: 'C:\\fb\\data\\dsh\\0.2.2-rc.5', version: '0.2.2-rc.5' }, core: { pin: 'C:\\fb\\data\\core\\0.1.0\\pin', guard: 'C:\\fb\\data\\core\\0.1.0\\dsh-plugins\\fieldbook-guard.mjs' } }
  const sandbox = { windowsRunner: 'C:\\fb\\data\\windows\\fieldbook-sandbox.mjs', koffi: 'C:\\fb\\data\\dsh\\0.2.2-rc.5\\node_modules\\koffi', groupSid: 'S-1-5-21-1111111111-2222222222-3333333333-1009' }

  // install.json's paths are this system's: Windows paths are absolute only on Windows.
  it.runIf(process.platform === 'win32')('reads it, and nothing else in its place', () => {
    const record = parseInstall({ ...base, sandbox })
    expect(record.sandbox).toEqual(sandbox)
    expect(record.sandbox !== null && isWindowsSandboxRecord(record.sandbox)).toBe(true)
    expect(unusableOf(record.sandbox)).toEqual({})
    expect(() => parseInstall({ ...base, sandbox: { ...sandbox, groupSid: 'S-1-1-0' } })).toThrow(/SID/)
    expect(() => parseInstall({ ...base, sandbox: { ...sandbox, extra: 1 } })).toThrow(/runner/)
  })

  it("gives the runner the accounts' password files, the markers, and the proxy's folder with a proxy setting", () => {
    const runner = sandboxRunnerFor(paths, sandbox, 'per-site', 'C:\\Users\\you', base.node.path)
    expect(runner).toMatchObject({ kind: 'windows', nodePath: base.node.path, scriptPath: sandbox.windowsRunner, koffiFolder: sandbox.koffi, access: { dir: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\state\\windows-access' }, proxy: { portsDir: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\proxy' } })
    expect(sandboxRunnerFor(paths, sandbox, 'allow', undefined, base.node.path)).not.toHaveProperty('proxy')
  })

  it("writes the runner into the sandbox row, and PowerShell's tool into the presets", () => {
    const config = defaultConfig('http://outcrop.local:18080')
    const patch = generatePatch(config, { appVersion: '0.1.0', guardPlugin: base.core.guard, sandboxRunner: sandboxRunnerFor(paths, sandbox, config.options.commandsNetwork, undefined, base.node.path), platform: 'win32' })
    expect(patch).toContain('runnerCommand:')
    expect(patch).toContain('fieldbook-sandbox.mjs')
    expect(patch).toContain('- "fieldbook-sandbox: "')
    expect(patch).toContain('@deepseek-ai/dsh-tool-pwsh')
    expect(patch).not.toContain('@deepseek-ai/dsh-tool-bash')
  })

  it("keeps bash's tool everywhere else", () => {
    const settings = { commandsAskForNetwork: false, gitReadOnly: true, webServer: undefined }
    expect(presetPlugins('fieldbook', settings).map((row) => row.id)).toContain('tool-bash')
    expect(presetPlugins('fieldbook', { ...settings, shell: 'pwsh' }).map((row) => row.id)).toContain('tool-pwsh')
    expect(presetPlugins('fieldbook', { ...settings, shell: 'pwsh' }).map((row) => row.id)).not.toContain('tool-bash')
  })
})

describe.runIf(process.platform === 'win32')("the supervisor's control pipe, on Windows itself", () => {
  it('listens on a new pipe named in agent.pipe, answers there, leaves a second supervisor out, and takes the name away', async () => {
    const { mkdtempSync, existsSync, readFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { askControl, ControlServer, probeSocket } = await import('../src/agent/control.ts')
    const folder = mkdtempSync(join(tmpdir(), 'fieldbook-pipe-'))
    try {
      const file = join(folder, 'agent.pipe')
      const server = await ControlServer.listen(file, join(folder, 'agent.pipe.lock'), { ping: () => ({ pong: true }) })
      expect(server).not.toBe('already-running')
      expect(parsePipeName(readFileSync(file, 'utf8'))).toBeDefined()
      expect(await askControl(file, { type: 'ping' })).toMatchObject({ ok: true, pong: true })
      expect(await probeSocket(file)).toBe('answers')
      expect(await ControlServer.listen(file, join(folder, 'agent.pipe.lock'), { ping: () => ({}) })).toBe('already-running')
      if (server !== 'already-running') await server.close()
      expect(existsSync(file)).toBe(false)
      expect(await probeSocket(file)).toBe('none')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
