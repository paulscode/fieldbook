import { execFileSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseAgentStatus } from '../../src/agent/client.ts'
import { isCurrentRecord, parseAgentRecord, readAgentRecord, writeAgentRecord } from '../../src/agent/files.ts'
import type { AgentRecord } from '../../src/agent/files.ts'
import { checkSocketsFile, extraSocketsOf, InstallError, isSeatbeltRecord, parseInstall, PinFilesError, readInstall, readPinFiles, resolveDshLauncher, sandboxRunnerFor, writeInstall, writeSocketsFile } from '../../src/agent/install.ts'
import { PIN_DIGEST } from '../../src/agent/pin-digest.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import { PIN_FILES, pinDigest } from '../../src/pin.ts'
import { sandboxFolders } from '../../src/sandbox-runner.ts'
import { seatbeltFolders } from '../../src/seatbelt-runner.ts'
import { liveLeases, removeTimedLeases, takeLease, takeTimedLease } from '../../src/agent/leases.ts'
import { AgentLog } from '../../src/agent/log.ts'
import { DEFAULT_RESTART_POLICY, restartDecision } from '../../src/agent/restart.ts'

let folder = ''
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'fieldbook-agent-'))
})
afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

const RECORD: AgentRecord = {
  version: 1,
  state: 'ready',
  host: 'your-computer',
  bootId: '0b5e6a4c-5a3e-4f7e-9d3a-0123456789ab',
  dataDir: '/home/you/.local/share/fieldbook',
  supervisor: { pid: 4242, startTime: '1234567' },
  dsh: { pid: 4243, startTime: '1234580' },
  startedBy: 'vscode',
  environment: { removed: ['NODE_OPTIONS'], proxies: ['HTTPS_PROXY'] },
  dshVersion: '0.2.2-rc.5',
  nodeVersion: '24.22.3',
  configHash: 'a'.repeat(64),
  startedAt: '2026-12-02T14:00:00.000Z',
  readyAt: '2026-12-02T14:00:03.000Z',
  failure: null,
  warnings: [{ code: 'ancestor-node-modules', warning: true, message: 'A node_modules folder above the install.' }],
}

describe('agent.json', () => {
  it('is written readable by the person alone, and read back as it was', async () => {
    const file = join(folder, 'run', 'agent.json')
    await writeAgentRecord(file, RECORD)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(join(folder, 'run'))).mode & 0o777).toBe(0o700)
    await expect(readAgentRecord(file)).resolves.toEqual(RECORD)
  })

  it('has no field for the sign-in URL: one in an old file is not read', () => {
    const record = parseAgentRecord({ ...RECORD, launchUrl: 'http://127.0.0.1:1/?token=TESTTEST' })
    expect(record).toEqual(RECORD)
    expect(Object.keys(record ?? {})).not.toContain('launchUrl')
  })

  it('is current only on the same computer and the same boot', () => {
    expect(isCurrentRecord(RECORD, { host: 'your-computer', bootId: RECORD.bootId })).toBe(true)
    expect(isCurrentRecord(RECORD, { host: 'other-computer', bootId: RECORD.bootId })).toBe(false)
    expect(isCurrentRecord(RECORD, { host: 'your-computer', bootId: '11111111-2222-3333-4444-555555555555' })).toBe(false)
    expect(isCurrentRecord(RECORD, { host: 'your-computer', bootId: null })).toBe(false)
  })

  it('is absent when there is no file, or one that is not a record', async () => {
    const file = join(folder, 'agent.json')
    await expect(readAgentRecord(file)).resolves.toBeUndefined()
    await writeFile(file, '{"version": 1, "state": "re')
    await expect(readAgentRecord(file)).resolves.toBeUndefined()
  })

  it.each([
    [{ ...RECORD, version: 2 }],
    [{ ...RECORD, state: 'dancing' }],
    [{ ...RECORD, supervisor: { pid: 1, startTime: '5' } }],
    [{ ...RECORD, supervisor: 4242 }],
    [{ ...RECORD, host: undefined }],
    [{ ...RECORD, startedAt: 5 }],
  ])('refuses %j', (value) => {
    expect(parseAgentRecord(value)).toBeUndefined()
  })

  it('reads a failure with its findings, a process that cannot be one as none, and a start time that is not one as unknown', () => {
    const record = parseAgentRecord({
      ...RECORD,
      state: 'failed',
      supervisor: { pid: 4242, startTime: 'yesterday' },
      dsh: { pid: 0, startTime: '1' },
      failure: { message: 'a check failed', findings: [{ code: 'x', message: 'y' }, { code: 1 }], at: '2026-12-02T14:00:00.000Z' },
    })
    expect(record?.supervisor).toEqual({ pid: 4242, startTime: null })
    expect(record?.dsh).toBeNull()
    expect(record?.failure).toEqual({ message: 'a check failed', findings: [{ code: 'x', message: 'y' }], at: '2026-12-02T14:00:00.000Z' })
  })
})

describe('install.json', () => {
  const INSTALL = {
    version: 1,
    node: { path: '/opt/node/bin/node', version: '24.22.3' },
    dsh: { root: '/opt/dsh/0.2.2-rc.5', version: '0.2.2-rc.5' },
    core: { pin: '/opt/fieldbook/core/pin', guard: '/opt/fieldbook/core/dsh-plugins/fieldbook-guard.mjs' },
    sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [] },
  } as const

  it('round-trips, readable by the person alone', async () => {
    const file = join(folder, 'install.json')
    await expect(readInstall(file)).resolves.toBeUndefined()
    await writeInstall(file, INSTALL)
    await expect(readInstall(file)).resolves.toEqual(INSTALL)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    // Where bwrap does not work, there is no sandbox script, and install.json says so.
    await writeInstall(file, { ...INSTALL, sandbox: null })
    await expect(readInstall(file)).resolves.toMatchObject({ sandbox: null })
    // The sockets setup found for the script to hide.
    const found = { ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: ['/var/lib/x/socket', '/home/you/.tor/control'] } }
    await writeInstall(file, found)
    await expect(readInstall(file)).resolves.toEqual(found)
    // None, when install.json leaves them out.
    expect(parseInstall({ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap' } }).sandbox).toEqual({ bwrap: '/usr/bin/bwrap', extraSockets: [] })
  })

  it("keeps what setup adds: the command's file and version, the settings the script failed with, why there is no sandbox, and the folders it made", async () => {
    const file = join(folder, 'install.json')
    const full = {
      ...INSTALL,
      core: { pin: '/opt/fieldbook/core/0.1.0/pin', guard: '/opt/fieldbook/core/0.1.0/dsh-plugins/fieldbook-guard.mjs', file: '/opt/fieldbook/core/0.1.0/fieldbook.js', version: '0.1.0' },
      sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: { allow: 'bwrap: Can\'t bind mount /dev/null on /run/x.sock' } },
      madeFolders: ['/home/you/.local/bin'],
    }
    await writeInstall(file, full)
    await expect(readInstall(file)).resolves.toEqual(full)
    const none = { ...INSTALL, sandbox: null, sandboxProblem: { kind: 'apparmor', message: 'AppArmor refuses bwrap a namespace.' } } as const
    await writeInstall(file, none)
    await expect(readInstall(file)).resolves.toEqual(none)
    // An empty list of failed settings is none.
    expect(parseInstall({ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: {} } }).sandbox).toEqual({ bwrap: '/usr/bin/bwrap', extraSockets: [] })
  })

  it.each([
    [{ ...INSTALL, version: 2 }],
    [{ ...INSTALL, node: { path: 'node', version: '24' } }],
    [{ ...INSTALL, dsh: { root: '/opt/dsh' } }],
    [{ ...INSTALL, core: undefined }],
    [{ ...INSTALL, core: { pin: 'pin', guard: INSTALL.core.guard } }],
    [{ ...INSTALL, core: { pin: INSTALL.core.pin } }],
    [{ ...INSTALL, core: { pin: INSTALL.core.pin, guard: 'dsh-plugins/fieldbook-guard.mjs' } }],
    [{ ...INSTALL, core: { pin: INSTALL.core.pin, guard: '/opt/a\nb.mjs' } }],
    [{ ...INSTALL, core: { pin: '/opt/pin', guard: INSTALL.core.guard, file: 'fieldbook.js' } }],
    [{ ...INSTALL, core: { pin: '/opt/pin', guard: INSTALL.core.guard, version: 1 } }],
    [{ ...INSTALL, sandbox: undefined }],
    [{ ...INSTALL, sandbox: { bwrap: 'bwrap' } }],
    [{ ...INSTALL, sandbox: true }],
    [{ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: '/var/lib/x/socket' } }],
    [{ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: ['x/socket'] } }],
    [{ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: ['/a\nb'] } }],
    [{ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: { never: 'x' } } }],
    [{ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: { allow: 1 } } }],
    [{ ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: ['allow'] } }],
    [{ ...INSTALL, sandbox: null, sandboxProblem: { kind: 'gremlins', message: 'x' } }],
    [{ ...INSTALL, sandbox: null, sandboxProblem: 'apparmor' }],
    [{ ...INSTALL, sandbox: { seatbelt: 'sandbox-exec' } }],
    [{ ...INSTALL, sandbox: { seatbelt: '/usr/bin/sandbox-exec', bwrap: '/usr/bin/bwrap', extraSockets: [] } }],
    [{ ...INSTALL, sandbox: { seatbelt: '/usr/bin/sandbox-exec', extraSockets: [] } }],
    [{ ...INSTALL, sandbox: { seatbelt: '/usr/bin/sandbox-exec', unusable: { never: 'x' } } }],
    [{ ...INSTALL, madeFolders: ['relative'] }],
    [{ ...INSTALL, madeFolders: '/home/you/.local' }],
    ['not an object'],
  ])('refuses %j, saying to run setup again', (value) => {
    expect(() => parseInstall(value)).toThrow(InstallError)
    expect(() => parseInstall(value)).toThrow(/Run fieldbook setup again/)
  })

  it("reads the pin files the lockdown check compares dsh's dump with, and says so when they are not there", async () => {
    const pinDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'pin')
    const pin = await readPinFiles(pinDir)
    expect(pin.pinnedRows.length).toBeGreaterThan(100)
    expect(pin.pinnedDefaults.length).toBeGreaterThan(100)
    expect(pin.optionalModules).toContain('bufferutil')
    await expect(readPinFiles(folder)).rejects.toThrow(PinFilesError)
    await expect(readPinFiles(folder)).rejects.toThrow(new RegExp(`pin files in ${folder} are not complete: ${join(folder, 'pin.json')} is missing\\. Run fieldbook setup again\\.$`))
  })

  it("reads them only when they have the pin's digest this Fieldbook was built with", async () => {
    const repoPin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'pin')
    // The digest built in is the repository pin's: scripts/pin-digest.mjs writes it again when the pin moves.
    expect(PIN_DIGEST).toBe(await pinDigest(repoPin))
    await cp(repoPin, join(folder, 'pin'), { recursive: true })
    await expect(readPinFiles(join(folder, 'pin'))).resolves.toMatchObject({ pinnedRows: expect.any(Array) })
    // One byte more in any file it covers: what the check reads, and what setup installs from.
    for (const name of PIN_FILES) {
      await cp(repoPin, join(folder, name), { recursive: true })
      await writeFile(join(folder, name, name), `${await readFile(join(repoPin, name), 'utf8')} `)
      await expect(readPinFiles(join(folder, name)), name).rejects.toThrow(/are not the ones this Fieldbook was built with: one of pin\.json, package-lock\.json, rows-web\.json, dump-default-web\.yml, optional-modules\.json differs\. They decide/)
    }
    await rm(join(folder, 'pin', 'optional-modules.json'))
    await expect(readPinFiles(join(folder, 'pin'))).rejects.toThrow(/optional-modules\.json is missing/)
  })

  it('gives the sandbox script for a setting of the network only where bwrap works and the script did with it', () => {
    const NODE = '/home/you/fb/data/node/24.22.3/bin/node'
    const paths = fieldbookPaths({ FIELDBOOK_HOME: '/home/you/fb' })
    const record = { bwrap: '/usr/bin/bwrap', extraSockets: ['/var/lib/x/socket'] }
    // The sockets found are not in the script, but in the file it reads at each command's start.
    expect(sandboxRunnerFor(paths, record, 'ask', '/home/you', NODE)).toEqual({ bwrapPath: '/usr/bin/bwrap', ...sandboxFolders(paths), home: '/home/you', socketsFile: join(paths.dataDir, 'hidden-sockets'), linkedFile: join(paths.dataDir, 'linked-files') })
    expect(sandboxRunnerFor(paths, record, 'allow', undefined, NODE)).toMatchObject({ bwrapPath: '/usr/bin/bwrap', home: undefined })
    expect(sandboxRunnerFor(paths, null, 'ask', '/home/you', NODE)).toBeUndefined()
    // bubblewrap 0.4 cannot run "allow": dsh's own sandbox for that setting, the script for the other.
    const old = { ...record, unusable: { allow: 'bwrap: Can\'t create file at /run/x.sock' } }
    expect(sandboxRunnerFor(paths, old, 'allow', '/home/you', NODE)).toBeUndefined()
    expect(sandboxRunnerFor(paths, old, 'ask', '/home/you', NODE)).toBeDefined()
    // "Ask per site" and "Every site": the proxy's folder in the data folder, and the Node its forwarder runs with.
    for (const network of ['per-site', 'every-site'] as const) {
      expect(sandboxRunnerFor(paths, record, network, '/home/you', NODE)).toEqual({
        bwrapPath: '/usr/bin/bwrap',
        ...sandboxFolders(paths),
        home: '/home/you',
        socketsFile: join(paths.dataDir, 'hidden-sockets'),
        linkedFile: join(paths.dataDir, 'linked-files'),
        proxy: { socketsDir: join(paths.dataDir, 'proxy'), nodePath: NODE },
      })
    }
    // Where the proxy does not work in the sandbox: the script without it, which takes the network away, never none.
    expect(sandboxRunnerFor(paths, { ...record, unusable: { 'per-site': 'no Node in the sandbox' } }, 'per-site', '/home/you', NODE)).toEqual({ bwrapPath: '/usr/bin/bwrap', ...sandboxFolders(paths), home: '/home/you', socketsFile: join(paths.dataDir, 'hidden-sockets'), linkedFile: join(paths.dataDir, 'linked-files') })
    expect(sandboxRunnerFor(paths, { ...record, unusable: { 'every-site': 'x', ask: 'y' } }, 'every-site', '/home/you', NODE)).toBeUndefined()
  })

  it("reads macOS's sandbox from install.json, and gives its script for a setting where it worked with it", () => {
    const record = { seatbelt: '/usr/bin/sandbox-exec', unusable: { allow: 'no' } }
    expect(parseInstall({ ...INSTALL, sandbox: record }).sandbox).toEqual(record)
    expect(isSeatbeltRecord(record)).toBe(true)
    expect(extraSocketsOf(record)).toEqual([])
    expect(extraSocketsOf(null)).toEqual([])
    expect(extraSocketsOf({ bwrap: '/usr/bin/bwrap', extraSockets: ['/a'] })).toEqual(['/a'])
    const paths = fieldbookPaths({ FIELDBOOK_HOME: '/Users/you/fb' })
    const base = { kind: 'seatbelt', sandboxExecPath: '/usr/bin/sandbox-exec', ...seatbeltFolders(paths), home: '/Users/you', linkedFile: join(paths.dataDir, 'linked-files') }
    expect(sandboxRunnerFor(paths, record, 'ask', '/Users/you', '/n')).toEqual(base)
    expect(sandboxRunnerFor(paths, record, 'allow', '/Users/you', '/n')).toBeUndefined()
    for (const network of ['per-site', 'every-site'] as const) {
      expect(sandboxRunnerFor(paths, record, network, '/Users/you', '/n')).toEqual({ ...base, proxy: { portsDir: join(paths.dataDir, 'proxy') } })
      // Where the proxy did not work: the script without it, which takes the network away, never none.
      expect(sandboxRunnerFor(paths, { ...record, unusable: { [network]: 'x' } }, network, '/Users/you', '/n')).toEqual(base)
      expect(sandboxRunnerFor(paths, { ...record, unusable: { [network]: 'x', ask: 'y' } }, network, '/Users/you', '/n')).toBeUndefined()
    }
  })

  it("checks the list of sockets the sandbox script reads: the person's plain file, mode 0600, as install.json has it", async () => {
    const home = { dataDir: join(folder, 'sockets-home') }
    expect(await checkSocketsFile(home, ['/srv/a.sock'])).toEqual([{ code: 'sockets-file', message: expect.stringContaining('is missing') }])
    await writeSocketsFile(home, ['/srv/a.sock'])
    expect(await checkSocketsFile(home, ['/srv/a.sock'])).toEqual([])
    expect(await checkSocketsFile(home, ['/srv/a.sock', '/srv/b.sock'])).toEqual([{ code: 'sockets-file', message: expect.stringContaining('is not the list install.json has') }])
    await writeFile(join(home.dataDir, 'hidden-sockets'), '')
    expect(await checkSocketsFile(home, ['/srv/a.sock'])).toEqual([{ code: 'sockets-file', message: expect.stringContaining('is not the list install.json has') }])
    // A path that is not an absolute path on one line is left out, and said: it would be read as two, or another.
    expect(await writeSocketsFile(home, ['/srv/a.sock', '/srv/b\n/etc/x.sock', '/srv/c\r.sock', '/srv/d\0.sock', 'relative.sock'])).toEqual(['/srv/b\n/etc/x.sock', '/srv/c\r.sock', '/srv/d\0.sock', 'relative.sock'])
    expect(await readFile(join(home.dataDir, 'hidden-sockets'), 'utf8')).toBe('/srv/a.sock\n')
  })

  it('checks who may reach the list of sockets through the seam: the owner and mode where they mean something, a warning on Windows', async () => {
    const home = { dataDir: join(folder, 'sockets-seam') }
    await writeSocketsFile(home, ['/srv/a.sock'])
    const file = join(home.dataDir, 'hidden-sockets')
    expect(await checkSocketsFile(home, ['/srv/a.sock'], { uid: (process.getuid?.() ?? 0) + 1 })).toEqual([{ code: 'sockets-file', message: expect.stringContaining('belongs to another user') }])
    await chmod(file, 0o644)
    expect(await checkSocketsFile(home, ['/srv/a.sock'])).toEqual([{ code: 'sockets-file', message: expect.stringContaining('has mode 0644, not 0600') }])
    expect(await checkSocketsFile(home, ['/srv/a.sock'], { platform: 'win32' })).toEqual([{ code: 'access-not-checked', message: expect.stringContaining('was not checked for who else may read or change it'), warning: true }])
    expect(await checkSocketsFile(home, ['/srv/b.sock'], { platform: 'win32' })).toEqual([{ code: 'sockets-file', message: expect.stringContaining('is not the list install.json has') }])
  })

  it("finds dsh's launcher from its package's bin, and only inside its package", async () => {
    const packageDir = join(folder, 'node_modules', '@deepseek-ai', 'dsh')
    await mkdir(packageDir, { recursive: true })
    const manifest = (bin: unknown): Promise<void> => writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5', bin }))
    await manifest({ dsh: 'lib/bin.js' })
    await expect(resolveDshLauncher(folder)).resolves.toEqual({ launcher: join(packageDir, 'lib', 'bin.js'), version: '0.2.2-rc.5' })
    await manifest('lib/other.js')
    await expect(resolveDshLauncher(folder)).resolves.toMatchObject({ launcher: join(packageDir, 'lib', 'other.js') })
    await manifest({ dsh: '../../../evil.js' })
    await expect(resolveDshLauncher(folder)).rejects.toThrow(/outside dsh's package/)
    await manifest({ other: 'x.js' })
    await expect(resolveDshLauncher(folder)).rejects.toThrow(InstallError)
    await expect(resolveDshLauncher(join(folder, 'nowhere'))).rejects.toThrow(/not installed/)
  })

  // Read only as plain files, so that a named pipe in place of one does not hold the start up.
  it('reads install.json, the pin files and dsh\'s package.json only as plain files, and says what is there instead', async () => {
    const file = join(folder, 'install.json')
    execFileSync('mkfifo', ['-m', '600', file])
    await expect(readInstall(file)).rejects.toThrow(new InstallError(`${file} is a named pipe, not a plain file. Run fieldbook setup again.`))
    await rm(file)
    // A link to one is followed: a person may keep their files elsewhere.
    await writeInstall(join(folder, 'elsewhere.json'), INSTALL)
    await symlink(join(folder, 'elsewhere.json'), file)
    await expect(readInstall(file)).resolves.toEqual(INSTALL)

    const repoPin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'pin')
    const pin = join(folder, 'pin')
    await cp(repoPin, pin, { recursive: true })
    await rm(join(pin, 'rows-web.json'))
    execFileSync('mkfifo', ['-m', '600', join(pin, 'rows-web.json')])
    await expect(readPinFiles(pin)).rejects.toThrow(PinFilesError)
    await expect(readPinFiles(pin)).rejects.toThrow(`Fieldbook's pin files in ${pin} are not as setup installs them: ${join(pin, 'rows-web.json')} is a named pipe, not a plain file. Run fieldbook setup again.`)

    const packageDir = join(folder, 'node_modules', '@deepseek-ai', 'dsh')
    await mkdir(packageDir, { recursive: true })
    execFileSync('mkfifo', ['-m', '600', join(packageDir, 'package.json')])
    await expect(resolveDshLauncher(folder)).rejects.toThrow(new InstallError(`DeepSeek Harness is not installed in ${folder} as setup installs it: ${join(packageDir, 'package.json')} is a named pipe, not a plain file. Run fieldbook setup.`))
  }, 5000)
})

describe('the agent log', () => {
  const token = 'TESTTEST_abcdefghijklmnopqrstuvwxyz0123456789'

  it("redacts dsh's ready line however its output is cut, and keeps a tail for the checks", async () => {
    const file = join(folder, 'agent.log')
    const log = new AgentLog(file)
    const line = `dsh web: http://127.0.0.1:41234/?token=${token}\n`
    log.dshOutput(line.slice(0, 50))
    log.dshOutput(line.slice(50))
    log.dshOutput('dsh: warning: 1 entry did not activate')
    log.flushDsh()
    log.note(`signed in at http://127.0.0.1:41234/?token=${token}`)
    const text = await readFile(file, 'utf8')
    expect(text).not.toContain(token)
    expect(text).toMatch(/dsh: dsh web: http:\/\/127\.0\.0\.1:41234\/\?token=<hidden>\n/)
    expect(text).toMatch(/supervisor: signed in at http:\/\/127\.0\.0\.1:41234\/\?token=<hidden>\n/)
    expect(log.tail).toContain('did not activate')
    expect(log.tail).not.toContain(token)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    log.clearTail()
    expect(log.tail).toBe('')
  })

  it('never writes a value it was told to hide: in dsh\'s output however it is cut, in a note, in the tail or the echo', async () => {
    const file = join(folder, 'agent.log')
    const echoed: string[] = []
    const log = new AgentLog(file, { echo: (line) => echoed.push(line) })
    // Before it is known, a value is written as it is; nothing written earlier is rewritten.
    const secret = 'TESTTEST-cookie-secret-0123456789abcdefghijkl'
    log.note(`before: ${secret}`)
    log.hide(secret)
    // As the yaml library prints a file's tokens with LOG_TOKENS: one line each.
    const output = `| "secret"\n| "${secret}"\nsecret: ${secret}, again ${secret}\n`
    for (let at = 0; at < output.length; at += 7) log.dshOutput(output.slice(at, at + 7))
    log.dshOutput(`and an unfinished line ${secret.slice(0, 20)}`)
    log.dshOutput(`${secret.slice(20)}`)
    log.flushDsh()
    log.note(`a note that quotes it: ${secret}`)
    const text = await readFile(file, 'utf8')
    expect(text.split(secret).length - 1).toBe(1)
    expect(text).toContain(`supervisor: before: ${secret}\n`)
    expect(text).toMatch(/dsh: \| "<hidden>"\n.* dsh: secret: <hidden>, again <hidden>\n.* dsh: and an unfinished line <hidden>\n.* supervisor: a note that quotes it: <hidden>\n$/)
    expect(log.tail).not.toContain(secret)
    expect(log.tail).toContain('| "<hidden>"')
    expect(echoed.slice(1).join('\n')).not.toContain(secret)
  })

  it('does not take a value too short to be a secret, or one with a line break', async () => {
    const file = join(folder, 'agent.log')
    const log = new AgentLog(file)
    log.hide('fifteen-letters')
    log.hide('TESTTEST-a-secret-of-a\nline-and-a-half')
    log.note('fifteen-letters; TESTTEST-a-secret-of-a')
    expect(await readFile(file, 'utf8')).toMatch(/supervisor: fifteen-letters; TESTTEST-a-secret-of-a\n$/)
  })

  it('moves itself aside at its size limit, keeping one old file', async () => {
    const file = join(folder, 'agent.log')
    const log = new AgentLog(file, { maxBytes: 200 })
    for (let index = 0; index < 12; index += 1) log.note(`note number ${index}`)
    const current = await readFile(file, 'utf8')
    const old = await readFile(`${file}.1`, 'utf8')
    expect(Buffer.byteLength(current)).toBeLessThanOrEqual(200)
    expect(Buffer.byteLength(old)).toBeLessThanOrEqual(200)
    expect(current).toContain('note number 11')
    expect(old).not.toContain('note number 0\n')
  })

  it('hands each line to echo as well', () => {
    const lines: string[] = []
    const log = new AgentLog(join(folder, 'agent.log'), { echo: (line) => lines.push(line) })
    log.dshOutput('one\ntwo\n')
    expect(lines.map((line) => line.replace(/^\S+ /, ''))).toEqual(['dsh: one', 'dsh: two'])
  })

  it('does not stop the agent when it cannot write', async () => {
    await chmod(folder, 0o500)
    try {
      const log = new AgentLog(join(folder, 'agent.log'))
      expect(() => log.note('nowhere to go')).not.toThrow()
    } finally {
      await chmod(folder, 0o700)
    }
  })
})

describe('leases', () => {
  it('is one file per process, shared by its holders, gone with the last', async () => {
    const clients = join(folder, 'clients')
    const first = await takeLease(clients, 'cli')
    const second = await takeLease(clients, 'vscode')
    const file = join(clients, `${process.pid}.json`)
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ pid: process.pid })
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    await expect(liveLeases(clients)).resolves.toBe(1)
    await first()
    await first()
    await expect(liveLeases(clients)).resolves.toBe(1)
    await second()
    await expect(liveLeases(clients)).resolves.toBe(0)
  })

  it('counts a timed lease until its time, whatever became of its process, and drops it when the agent stops', async () => {
    const clients = join(folder, 'clients')
    await takeTimedLease(clients, 'web', 60_000)
    await expect(liveLeases(clients)).resolves.toBe(1)
    await expect(liveLeases(clients, Date.now() + 120_000)).resolves.toBe(0)
    await takeTimedLease(clients, 'web', 60_000)
    await removeTimedLeases(clients)
    await expect(liveLeases(clients)).resolves.toBe(0)
    await writeFile(join(clients, 'until-00000000-0000-0000-0000-000000000000.json'), 'not json')
    await expect(liveLeases(clients)).resolves.toBe(0)
  })

  it("counts only live processes' leases, and removes the others", async () => {
    const clients = join(folder, 'clients')
    await mkdir(clients)
    await writeFile(join(clients, '2147483646.json'), '{}')
    await writeFile(join(clients, 'notes.txt'), 'not a lease')
    await writeFile(join(clients, `${process.pid}.json`), '{}')
    await expect(liveLeases(clients)).resolves.toBe(1)
    await expect(stat(join(clients, '2147483646.json'))).rejects.toThrow()
    await expect(stat(join(clients, 'notes.txt'))).resolves.toBeDefined()
    await expect(liveLeases(join(folder, 'none'))).resolves.toBe(0)
  })
})

describe('the restart policy', () => {
  const minute = 60_000
  it.each([
    [[0], 0, { action: 'restart', delayMs: 1000, recentFailures: 1 }],
    [[0, 1], 1, { action: 'restart', delayMs: 2000, recentFailures: 2 }],
    [[0, 1, 2], 2, { action: 'restart', delayMs: 4000, recentFailures: 3 }],
    [[0, 1, 2, 3], 3, { action: 'restart', delayMs: 8000, recentFailures: 4 }],
    [[0, 1, 2, 3, 4], 4, { action: 'give-up', recentFailures: 5 }],
    // Failures older than the window no longer count: the delay starts again at a second.
    [[0, 1, 2, 3, 11 * minute], 11 * minute, { action: 'restart', delayMs: 1000, recentFailures: 1 }],
  ])('after failures at %j, at %i: %j', (failures, now, decision) => {
    expect(restartDecision(failures, now)).toEqual(decision)
  })

  it('doubles up to its ceiling', () => {
    const policy = { ...DEFAULT_RESTART_POLICY, maxFailures: 100 }
    expect(restartDecision(Array.from({ length: 9 }, () => 0), 0, policy)).toEqual({ action: 'restart', delayMs: 60_000, recentFailures: 9 })
  })
})

describe('the status answer', () => {
  it('reads what the supervisor sends, and nothing that is not a status', () => {
    const answer = {
      id: 1,
      ok: true,
      state: 'ready',
      supervisorPid: 4242,
      dataDir: '/home/you/.local/share/fieldbook',
      dshPid: 4243,
      startedBy: 'vscode',
      environment: { removed: ['NODE_OPTIONS', 7], proxies: ['HTTPS_PROXY'] },
      versions: { fieldbook: '0.1.0', dsh: '0.2.2-rc.5', node: '24.22.3' },
      configHash: 'abc',
      startedAt: '2026-12-02T14:00:00.000Z',
      readyAt: '2026-12-02T14:00:03.000Z',
      sessionsRunning: 0,
      jobsRunning: 1,
      leases: 1,
      lastError: { message: 'dsh stopped', findings: [], at: '2026-12-02T14:01:00.000Z' },
      warnings: [{ code: 'ancestor-node-modules', warning: true, message: 'A node_modules folder above the install.', extra: 1 }, 'not a finding'],
      restarts: 1,
      idleSince: null,
    }
    expect(parseAgentStatus(answer)).toEqual({
      state: 'ready',
      supervisorPid: 4242,
      dataDir: '/home/you/.local/share/fieldbook',
      dshPid: 4243,
      startedBy: 'vscode',
      environment: { removed: ['NODE_OPTIONS'], proxies: ['HTTPS_PROXY'] },
      versions: { fieldbook: '0.1.0', dsh: '0.2.2-rc.5', node: '24.22.3' },
      configHash: 'abc',
      startedAt: '2026-12-02T14:00:00.000Z',
      readyAt: '2026-12-02T14:00:03.000Z',
      sessionsRunning: 0,
      jobsRunning: 1,
      leases: 1,
      lastError: { message: 'dsh stopped', findings: [], at: '2026-12-02T14:01:00.000Z' },
      warnings: [{ code: 'ancestor-node-modules', warning: true, message: 'A node_modules folder above the install.' }],
      restarts: 1,
      idleSince: null,
    })
    expect(parseAgentStatus({ ...answer, state: 'unknown' })).toBeUndefined()
    expect(parseAgentStatus({ ...answer, supervisorPid: 'x' })).toBeUndefined()
    expect(parseAgentStatus({ ...answer, sessionsRunning: -1, leases: 'x' })).toMatchObject({ sessionsRunning: null, leases: 0 })
  })
})
