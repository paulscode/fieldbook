// The Windows sandbox runner (shared/windows/fieldbook-sandbox.mjs) and dsh's command for it (src/windows/runner.ts):
// everything it decides before Windows is asked anything, on any system. What Windows then does with it (the account,
// the private desktop, the restricted token) needs Windows itself: test/windows/runner/, run on the Windows VM.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  choosePowerShell, commandEnvironment, commandLine, decodeOptions, environmentBlock, FAILURE_STATUS, isPlainWindowsPath, isSid,
  cacheVariables, encodePayload, handlesLine, NAME, noteFailure, PAYLOAD_VARIABLE, parseDshArguments, pipeQuota, profileVariables, projectWriteSid as runnerProjectSid,
  holdFolders, quoteArgument, runFileCommand, runFileText, readPayload, runFilePrefix, readProxy, readAccess, runner, outcomeNote, RUNNER_NOTES_LIMIT, RUNNER_NOTES_NAME, RunnerError, SECOND_STAGE_START_MS, STATUS_DLL_INIT_FAILED, stage2Environment,
  checkCommandFolder, unreachableFolder, waitForAccess, watchSecondStage, windowsPowerShell,
  configPolicy, effectivePolicy, groupPolicyScope, personPolicies, policyName, POLICY_VARIABLE, pshomeOf, sandboxPolicy, SANDBOX_POLICIES, shellOf, UNREADABLE, windowsPowerShellDefault,
} from '../windows/fieldbook-sandbox.mjs'
import {
  isGeneration, isProjectSid, isWindowsRunner, newGeneration, projectMarkerName, projectWriteSid, WINDOWS_FAILURE_SIGNATURES, WINDOWS_RUNNER_NAME, WINDOWS_RUNNER_NOTES_NAME, windowsKoffiFolder, windowsRunnerArgument,
  windowsRunnerCommand, windowsRunnerPath, windowsSandboxAccounts,
} from '../src/windows/runner.ts'
import type { WindowsRunnerOptions } from '../src/windows/runner.ts'
import { WINDOWS_RUNNER_SHA256, WINDOWS_RUNNER_SOURCE } from '../src/windows/runner-digest.ts'

const RUNNER = new URL('../windows/fieldbook-sandbox.mjs', import.meta.url)
const DATA = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data'
const OPTIONS: WindowsRunnerOptions = {
  kind: 'windows',
  nodePath: `${DATA}\\node\\node.exe`,
  scriptPath: windowsRunnerPath(DATA),
  koffiFolder: windowsKoffiFolder(`${DATA}\\dsh\\0.2.2-rc.5`),
  accounts: windowsSandboxAccounts('C:\\Users\\you\\AppData\\Local\\Fieldbook\\config'),
  network: 'ask',
}
/** dsh 0.2.2-rc.5's arguments (sandbox-local's bwrapProfileArgs) for workspace-write, then a command. */
const FIXED = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
const PROJECT = 'C:\\Users\\you\\src\\project'
const PWSH = ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'echo "hi"']
const WRITE = [...FIXED, '--tmpfs', '/tmp', '--bind', PROJECT, PROJECT, '--', ...PWSH]

/** The message of the RunnerError a call throws. */
function refusal(call: () => unknown): string {
  try {
    call()
  } catch (error) {
    expect(error).toBeInstanceOf(RunnerError)
    return (error as Error).message
  }
  throw new Error('it did not refuse')
}

describe("dsh's command for the runner", () => {
  it('is Fieldbook\'s Node, the installed runner, and its options as one base64url argument', () => {
    const command = windowsRunnerCommand(OPTIONS)
    expect(command.slice(0, 2)).toEqual([`${DATA}\\node\\node.exe`, `${DATA}\\windows\\${WINDOWS_RUNNER_NAME}`])
    expect(command[2]).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeOptions(command[2])).toEqual({
      account: 'fieldbook-sandbox',
      group: 'fieldbook-sandboxes',
      passwordFile: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\config\\fieldbook-sandbox.dpapi',
      node: `${DATA}\\node\\node.exe`,
      koffi: `${DATA}\\dsh\\0.2.2-rc.5\\node_modules\\koffi`,
      network: 'ask',
    })
    expect(isWindowsRunner(OPTIONS)).toBe(true)
    expect(isWindowsRunner({ bwrapPath: '/usr/bin/bwrap' })).toBe(false)
    expect(WINDOWS_FAILURE_SIGNATURES).toEqual([`${NAME}: `])
  })

  it('runs commands as the account with the network only for "allow", and gives the proxy folder for the proxied settings', () => {
    expect(decodeOptions(windowsRunnerArgument({ ...OPTIONS, network: 'allow' })).account).toBe('fieldbook-sandboxnet')
    // Windows' own limit on a local account's name.
    for (const name of [OPTIONS.accounts.offline.name, OPTIONS.accounts.online.name]) expect(name.length).toBeLessThanOrEqual(20)
    for (const network of ['per-site', 'every-site'] as const) {
      const options = decodeOptions(windowsRunnerArgument({ ...OPTIONS, network, proxy: { portsDir: `${DATA}\\proxy` } }))
      expect(options).toMatchObject({ account: 'fieldbook-sandbox', network, proxy: { portsDir: `${DATA}\\proxy` } })
      expect(() => windowsRunnerArgument({ ...OPTIONS, network })).toThrow(/proxy ports/)
    }
  })

  it('refuses a path that is not a plain absolute one, and an account name that is not plain', () => {
    for (const bad of ['node.exe', '\\\\server\\share\\node.exe', '\\\\?\\C:\\node.exe', 'C:/x/node.exe', 'C:\\x\\..\\node.exe', 'C:\\x\\.\\y', 'C:\\a"b', 'C:\\a\nb', 'C:\\x:stream']) {
      expect(() => windowsRunnerCommand({ ...OPTIONS, nodePath: bad })).toThrow(/plain absolute path/)
    }
    expect(() => windowsRunnerCommand({ ...OPTIONS, accounts: { ...OPTIONS.accounts, offline: { name: 'a b', passwordFile: 'C:\\p' } } })).toThrow(/plain name/)
    expect(() => windowsRunnerCommand({ ...OPTIONS, network: 'open' as never })).toThrow(/network must be/)
  })

  it("is the runner's options as the runner reads them, and nothing else", () => {
    for (const bad of [undefined, '', 'not base64!', Buffer.from('{"v":2}').toString('base64url'), Buffer.from('[]').toString('base64url')]) {
      expect(refusal(() => decodeOptions(bad))).toMatch(/options/)
    }
    const good = JSON.parse(Buffer.from(windowsRunnerArgument(OPTIONS), 'base64url').toString('utf8')) as Record<string, unknown>
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    expect(refusal(() => decodeOptions(encode({ ...good, account: '..\\x' })))).toMatch(/account/)
    expect(refusal(() => decodeOptions(encode({ ...good, group: 'a\\b' })))).toMatch(/group/)
    expect(refusal(() => decodeOptions(encode({ ...good, node: 'node' })))).toMatch(/node in its options/)
    expect(refusal(() => decodeOptions(encode({ ...good, network: 'per-site' })))).toMatch(/proxy ports/)
    expect(refusal(() => decodeOptions(encode({ ...good, network: 'everything' })))).toMatch(/network/)
  })
})

describe('the installed runner', () => {
  it('is the file this Fieldbook was built with (scripts/windows-runner-digest.mjs keeps the two together)', () => {
    const bytes = readFileSync(RUNNER)
    expect(WINDOWS_RUNNER_SOURCE).toBe(bytes.toString('utf8'))
    expect(WINDOWS_RUNNER_SHA256).toBe(createHash('sha256').update(bytes).digest('hex'))
  })
})

describe("dsh's arguments", () => {
  it('takes exactly what dsh 0.2.2-rc.5 gives: the folders commands may write in, and the command', () => {
    expect(parseDshArguments(WRITE)).toEqual({ writable: [PROJECT], command: PWSH })
    // read-only: no --tmpfs, no --bind.
    expect(parseDshArguments([...FIXED, '--', ...PWSH])).toEqual({ writable: [], command: PWSH })
    // More than one folder, a backslash at the end dropped, the same folder in another case once.
    const other = 'D:\\extra\\'
    expect(parseDshArguments([...FIXED, '--tmpfs', '/tmp', '--bind', PROJECT, PROJECT, '--bind', other, other, '--bind', PROJECT.toUpperCase(), PROJECT.toUpperCase(), '--', 'cmd.exe']).writable).toEqual([PROJECT, 'D:\\extra'])
  })

  it('refuses anything else, so that no command runs with less than it was meant to', () => {
    const cases: string[][] = [
      [],
      ['--', ...PWSH],
      [...FIXED.slice(0, -1), '--', ...PWSH],
      [...FIXED, '--share-net', '--', ...PWSH],
      [...FIXED, '--tmpfs', '/var/tmp', '--bind', PROJECT, PROJECT, '--', ...PWSH],
      [...FIXED, '--tmpfs', '/tmp', '--', ...PWSH],
      [...FIXED, '--tmpfs', '/tmp', '--bind', PROJECT, 'C:\\other', '--', ...PWSH],
      [...FIXED, '--tmpfs', '/tmp', '--bind', PROJECT, PROJECT, '--ro-bind', 'C:\\x', 'C:\\x', '--', ...PWSH],
      [...FIXED, '--tmpfs', '/tmp', '--bind', PROJECT, PROJECT],
      [...FIXED, '--tmpfs', '/tmp', '--bind', PROJECT, PROJECT, '--'],
      [...FIXED, '--bind', PROJECT, PROJECT, '--', ...PWSH],
    ]
    for (const args of cases) expect(refusal(() => parseDshArguments(args))).toBe("dsh's arguments are not the ones it knows, so the command was not run")
    for (const folder of ['/home/you/project', 'project', 'C:\\x\\..\\y', '\\\\server\\share', 'C:/x']) {
      expect(refusal(() => parseDshArguments([...FIXED, '--tmpfs', '/tmp', '--bind', folder, folder, '--', 'cmd.exe']))).toMatch(/not a plain absolute path/)
    }
    for (const folder of ['C:\\', 'd:\\']) expect(refusal(() => parseDshArguments([...FIXED, '--tmpfs', '/tmp', '--bind', folder, folder, '--', 'cmd.exe']))).toMatch(/top of a drive/)
  })

  it('accepts plain drive paths only', () => {
    expect(isPlainWindowsPath('C:\\')).toBe(true)
    expect(isPlainWindowsPath('C:\\Users\\you\\My Project (2)\\x.txt')).toBe(true)
    expect(isPlainWindowsPath('C:\\a\\')).toBe(true)
    for (const bad of ['C:', 'C:x', 'C:\\a\\\\b', 'C:\\a|b', 'C:\\a*', 'C:\\a?', 'C:\\<a>', 'C:\\a\u0001', 'CC:\\a', 42]) expect(isPlainWindowsPath(bad)).toBe(false)
  })
})

describe('the SIDs', () => {
  it("gives each folder one SID of its own, whatever its case and closing backslash, the same in the runner and Fieldbook's core", () => {
    const sid = projectWriteSid(PROJECT)
    expect(sid).toMatch(/^S-1-4-\d+-\d+-2$/)
    expect(isSid(sid)).toBe(true)
    for (const same of [PROJECT.toUpperCase(), `${PROJECT}\\`, PROJECT]) {
      expect(projectWriteSid(same)).toBe(sid)
      expect(runnerProjectSid(same)).toBe(sid)
    }
    expect(projectWriteSid('C:\\Users\\you\\src\\other')).not.toBe(sid)
    expect(runnerProjectSid('C:\\')).toBe(projectWriteSid('C:\\'))
  })

  it("gives each generation of a folder an SID of its own, the same in the runner and Fieldbook's core, and refuses a generation it does not know", () => {
    const one = newGeneration()
    const two = newGeneration()
    expect(isGeneration(one)).toBe(true)
    expect(one).not.toBe(two)
    const sid = projectWriteSid(PROJECT, one)
    expect(sid).toMatch(/^S-1-4-\d+-\d+-2$/)
    expect(isProjectSid(sid)).toBe(true)
    for (const same of [PROJECT.toUpperCase(), `${PROJECT}\\`, PROJECT]) {
      expect(projectWriteSid(same, one)).toBe(sid)
      expect(runnerProjectSid(same, one)).toBe(sid)
    }
    // Another generation, another SID; and none, the folder's own (its marker's name), which is neither.
    expect(projectWriteSid(PROJECT, two)).not.toBe(sid)
    expect(projectWriteSid(PROJECT)).not.toBe(sid)
    expect(projectMarkerName(PROJECT)).toBe(projectWriteSid(PROJECT))
    expect(projectWriteSid('C:\\Users\\you\\src\\other', one)).not.toBe(sid)
    for (const bad of ['', 'ABCDEF0123456789ABCDEF0123456789', `${one}0`, one.slice(1), `${one.slice(0, 31)}g`]) {
      expect(() => projectWriteSid(PROJECT, bad)).toThrow(/generation/)
      expect(refusal(() => runnerProjectSid(PROJECT, bad))).toMatch(/generation/)
    }
    for (const notOurs of ['S-1-4-1-2', 'S-1-4-1-2-1', 'S-1-5-21-1-2-3-1001', 'S-1-4-1-2-3-2']) expect(isProjectSid(notOurs)).toBe(false)
  })

  it('knows a SID in its usual form', () => {
    for (const bad of ['S-1', 'S-1-4', 'S-1-4-x', 'S-1-1-0; D:', '']) expect(isSid(bad)).toBe(false)
    expect(isSid('S-1-5-21-1-2-3-1001')).toBe(true)
  })
})

describe('command lines', () => {
  it('quotes each argument as the C runtime, Node and PowerShell split them back', () => {
    expect(quoteArgument('plain')).toBe('plain')
    expect(quoteArgument('')).toBe('""')
    expect(quoteArgument('two words')).toBe('"two words"')
    expect(quoteArgument('say "hi"')).toBe('"say \\"hi\\""')
    expect(quoteArgument('C:\\path with space\\')).toBe('"C:\\path with space\\\\"')
    expect(quoteArgument('a\\\\"b')).toBe('"a\\\\\\\\\\"b"')
    expect(quoteArgument('back\\slash')).toBe('back\\slash')
  })

  it("names the program by its own rules, and refuses one with a quote, or a line longer than Windows' limit", () => {
    expect(commandLine(PWSH)).toBe('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -NonInteractive -Command "echo \\"hi\\""')
    expect(commandLine(['C:\\x\\node.exe', 'a b'])).toBe('C:\\x\\node.exe "a b"')
    expect(refusal(() => commandLine(['C:\\a"b.exe']))).toMatch(/double quote/)
    expect(refusal(() => commandLine([]))).toMatch(/no program/)
    expect(refusal(() => commandLine(['cmd.exe', 'x'.repeat(32767)]))).toMatch(/longer than Windows allows/)
    expect(refusal(() => commandLine(['C:\\n\\node.exe', 'x'.repeat(1100)], 1024))).toMatch(/longer/)
  })

  it('writes an environment block: sorted without regard to case, UTF-16, each ended by a NUL, then one more', () => {
    const block = environmentBlock({ b: '2', A: '1', 'C=D': 'x', '=C:': 'C:\\', E: 'a\0b', Path: 'C:\\x;C:\\é', PATH: 'C:\\other', a: 'lower' })
    expect(block.toString('utf16le')).toBe('A=1\0b=2\0Path=C:\\x;C:\\é\0\0')
    expect(environmentBlock({}).toString('utf16le')).toBe('\0')
  })
})

describe("the folders' permissions", () => {
  const dir = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\state\\windows-access'
  const OTHER = 'C:\\Users\\you\\other'
  const marker = (folder: string): string => `${dir}\\${runnerProjectSid(folder)}`
  const GENERATION = newGeneration()
  const READY = `ready ${GENERATION}`

  it("are given to the runner as the folder of the supervisor's markers, a plain path, or not at all", () => {
    expect(decodeOptions(windowsRunnerArgument({ ...OPTIONS, access: { dir } }))).toMatchObject({ access: { dir } })
    expect(decodeOptions(windowsRunnerArgument(OPTIONS))).not.toHaveProperty('access')
    expect(() => windowsRunnerArgument({ ...OPTIONS, access: { dir: 'state\\windows-access' } })).toThrow(/access must be a plain absolute path/)
    const good = JSON.parse(Buffer.from(windowsRunnerArgument(OPTIONS), 'base64url').toString('utf8')) as Record<string, unknown>
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    for (const bad of [null, 'C:\\x', { dir: '..\\x' }]) expect(refusal(() => decodeOptions(encode({ ...good, access: bad })))).toMatch(/permissions/)
  })

  it("read each folder's marker by its own SID: ready with its generation, pending, stale, failed with why, or missing; and refuse a ready that names no generation", () => {
    const files: Record<string, string> = { [marker(PROJECT)]: `ready ${GENERATION}\n`, [marker(OTHER)]: 'failed it could not\n' }
    const read = (file: string): string => {
      const text = files[file]
      if (text === undefined) throw new Error('ENOENT')
      return text
    }
    expect(readAccess(dir, PROJECT, read)).toEqual({ ready: GENERATION })
    // The same folder, written in another case or with a final backslash: the same SID, the same marker.
    expect(readAccess(dir, `${PROJECT.toUpperCase()}\\`, read)).toEqual({ ready: GENERATION })
    // An earlier Fieldbook's marker, or one not whole: refused, saying why.
    for (const text of ['ready\n', 'ready \n', `ready ${GENERATION.slice(1)}\n`, `ready ${GENERATION.toUpperCase()}\n`, `ready S-1-4-1-2-2\n`]) {
      files[marker(PROJECT)] = text
      expect(readAccess(dir, PROJECT, read)).toEqual({ failed: expect.stringMatching(/names no generation .* restart the agent/) as unknown as string })
    }
    files[marker(PROJECT)] = `ready ${GENERATION}\n`
    expect(readAccess(dir, OTHER, read)).toEqual({ failed: 'it could not' })
    expect(readAccess(dir, 'C:\\nowhere', read)).toBe('missing')
    files[marker(PROJECT)] = 'pending\n'
    expect(readAccess(dir, PROJECT, read)).toBe('pending')
    files[marker(PROJECT)] = 'something else'
    expect(readAccess(dir, PROJECT, read)).toBe('missing')
  })

  it('run a command at once in ready folders, wait while one is not, and refuse it where one failed or stays unready', () => {
    let clock = 0
    const other = newGeneration()
    const states: string[] = ['missing', 'pending', 'pending', READY]
    const notices: string[] = []
    const read = (file: string): string => {
      if (file === marker(OTHER)) return `ready ${other}\n`
      const next = states.shift() ?? READY
      if (next === 'missing') throw new Error('ENOENT')
      return `${next}\n`
    }
    // Each folder's generation, in the order given.
    expect(waitForAccess(dir, [OTHER, PROJECT], { read, now: () => clock, sleep: (ms) => (clock += ms), notice: (line) => notices.push(line) })).toEqual([other, GENERATION])
    expect(clock).toBe(600)
    expect(refusal(() => waitForAccess(dir, [PROJECT], { read: () => 'ready\n', now: () => 0, sleep: () => undefined, notice: () => undefined }))).toMatch(/names no generation .* So the command was not run$/)
    expect(notices).toEqual([`Fieldbook: waiting while Fieldbook prepares ${PROJECT} for the sandbox (the first time in a big folder takes a while)\n`])
    expect(refusal(() => waitForAccess(dir, [PROJECT], { read: () => 'failed Fieldbook could not give the sandbox what it needs.\n', now: () => 0, sleep: () => undefined, notice: () => undefined }))).toBe("Fieldbook could not give the sandbox what it needs. So the command was not run")
    clock = 0
    expect(refusal(() => waitForAccess(dir, [PROJECT], { read: () => 'stale\n', now: () => clock, sleep: (ms) => (clock += ms), notice: () => undefined, waitMs: 1000 }))).toMatch(/did not finish preparing .* in 1 seconds: no session of the agent began to run there/)
    clock = 0
    expect(refusal(() => waitForAccess(dir, [PROJECT], { read: () => 'pending\n', now: () => clock, sleep: (ms) => (clock += ms), notice: () => undefined, waitMs: 1000 }))).toMatch(/: it is still setting its permissions/)
    // A further folder dsh lets commands write in has no marker: refused after a short wait, saying why.
    clock = 0
    const missing = (file: string): string => {
      if (file === marker(PROJECT)) return `${READY}\n`
      throw new Error('ENOENT')
    }
    expect(refusal(() => waitForAccess(dir, [PROJECT, OTHER], { read: missing, now: () => clock, sleep: (ms) => (clock += ms), notice: () => undefined }))).toMatch(/has not prepared C:\\Users\\you\\other .* session's own folder only/)
    expect(clock).toBe(30_000)
    // Every folder looked at again after a wait: one that went stale meanwhile is waited for too.
    clock = 0
    const sequence: Record<string, string[]> = { [marker(PROJECT)]: [READY, 'stale', READY], [marker(OTHER)]: ['pending', READY, READY] }
    waitForAccess(dir, [PROJECT, OTHER], { read: (file) => `${sequence[file]?.shift() ?? READY}\n`, now: () => clock, sleep: (ms) => (clock += ms), notice: () => undefined })
    expect(clock).toBe(400)
  })
})

describe("the run files (a command of a folder runs)", () => {
  const dir = 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\state\\windows-access'
  const OTHER = 'C:\\Users\\you\\other'
  const marker = (folder: string): string => `${dir}\\${runnerProjectSid(folder)}`

  it('holds a run file per folder, named for it and its generation, and reads the markers again after making them', () => {
    const [one, two] = [newGeneration(), newGeneration()]
    const opened: string[] = []
    const closed: string[] = []
    const files: Record<string, string> = { [marker(PROJECT)]: `ready ${one}\n`, [marker(OTHER)]: `ready ${two}\n` }
    const held = holdFolders(dir, [PROJECT, OTHER], { read: (file) => files[file], open: (path) => (opened.push(path), path), close: (path) => closed.push(path), random: () => 'r'.repeat(16), wait: () => [one, two] })
    expect(held.generations).toEqual([one, two])
    expect(opened).toEqual([`${dir}\\${runFilePrefix(PROJECT)}${one}-${'r'.repeat(16)}`, `${dir}\\${runFilePrefix(OTHER)}${two}-${'r'.repeat(16)}`])
    expect(runFilePrefix(PROJECT)).toBe(`${projectMarkerName(PROJECT)}.run-`)
    expect(held.held).toEqual(opened)
    expect(closed).toEqual([])
  })

  it('lets its run files go and waits again where the supervisor began a new generation between the two reads; closes them on a failure', () => {
    const [one, two] = [newGeneration(), newGeneration()]
    const reads = [`pending\n`, `ready ${two}\n`]
    const waits = [[one], [two]]
    const closed: string[] = []
    let made = 0
    const held = holdFolders(dir, [PROJECT], { read: () => reads.shift(), open: () => `h${String((made += 1))}`, close: (handle) => closed.push(handle), wait: () => waits.shift() ?? [] })
    expect(held).toEqual({ generations: [two], held: ['h2'] })
    expect(closed).toEqual(['h1'])
    const failing: string[] = []
    expect(refusal(() => holdFolders(dir, [PROJECT, OTHER], { read: () => undefined, open: (path) => { if (path.includes(runnerProjectSid(OTHER))) throw new RunnerError('cannot'); return 'first' }, close: (handle) => failing.push(handle), wait: () => [one, two] }))).toBe('cannot')
    expect(failing).toEqual(['first'])
    // A marker that never stays the same: refused, saying why.
    expect(refusal(() => holdFolders(dir, [PROJECT], { read: () => 'pending\n', open: () => 'x', close: () => undefined, wait: () => [one], attempts: 3 }))).toMatch(/kept giving a folder new permissions/)
  })
})

describe('what a run file says of its command', () => {
  it("says the runner's process ID and creation time, the session, the script a shell runs (or the command line), cut short, and when", () => {
    const text = runFileText({ pid: 9, created: '133000', session: 'sess', command: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoLogo', '-NoProfile', '-Command', 'npm run dev'], at: 12 })
    expect(text.endsWith('\n')).toBe(true)
    expect(JSON.parse(text)).toEqual({ v: 1, pid: 9, created: '133000', session: 'sess', command: 'npm run dev', at: 12 })
    expect(runFileCommand(['cmd.exe', '/d', '/c', 'echo', 'hi'])).toBe('echo hi')
    expect(runFileCommand(['C:\\tools\\node.exe', 'server.js', '--port', '3000'])).toBe('C:\\tools\\node.exe server.js --port 3000')
    expect(runFileCommand(['pwsh', '-c', 'a\r\nb'])).toBe('a b')
    expect(runFileCommand(['x', 'y'.repeat(400)])).toHaveLength(300)
    // Without a session or creation time: neither said.
    expect(JSON.parse(runFileText({ pid: 9, command: ['x'], at: 1 }))).toEqual({ v: 1, pid: 9, command: 'x', at: 1 })
  })
})

describe("the session's proxy", () => {
  const files: Record<string, string> = {
    'C:\\fb\\proxy\\s-1': `8123 ${'a'.repeat(64)}\n`,
    'C:\\fb\\proxy\\s-2': `70000 ${'a'.repeat(64)}`,
    'C:\\fb\\proxy\\s-3': `8123 ${'A'.repeat(64)}`,
    'C:\\fb\\proxy\\s-4': `8123 ${'a'.repeat(63)}`,
  }
  const read = (file: string): string => {
    const text = files[file]
    if (text === undefined) throw new Error('ENOENT')
    return text
  }
  it("reads its port and secret by the session's ID, from a plain file in the proxy folder", () => {
    expect(readProxy('C:\\fb\\proxy', 's-1', read)).toEqual({ port: 8123, secret: 'a'.repeat(64) })
  })
  it('has none for a missing or odd file, or an ID that is not a plain name', () => {
    for (const id of ['s-2', 's-3', 's-4', 's-5', undefined, '', '..\\x', 'a/b', 'x'.repeat(65)]) expect(readProxy('C:\\fb\\proxy', id, read)).toBeUndefined()
    expect(readProxy('C:\\fb\\proxy', 's-1', () => undefined)).toBeUndefined()
  })
})

describe("the command's environment", () => {
  const person = {
    Path: 'C:\\Windows\\system32;C:\\Users\\you\\AppData\\Local\\Programs\\x',
    USERPROFILE: 'C:\\Users\\you',
    APPDATA: 'C:\\Users\\you\\AppData\\Roaming',
    LocalAppData: 'C:\\Users\\you\\AppData\\Local',
    TEMP: 'C:\\Users\\you\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\you\\AppData\\Local\\Temp',
    USERNAME: 'you',
    HOME: 'C:\\Users\\you',
    SSH_AUTH_SOCK: '\\\\.\\pipe\\openssh-ssh-agent',
    VSCODE_IPC_HOOK_CLI: '\\\\.\\pipe\\vscode-ipc',
    GIT_ASKPASS: 'C:\\code\\askpass.sh',
    HTTPS_PROXY: 'http://corp:3128',
    DSH_SESSION_ID: 's-1',
    [`${PAYLOAD_VARIABLE}0`]: 'smuggled',
  }

  it("leaves out the person's profile and services, and gives git the folders commands write in as safe", () => {
    const environment = commandEnvironment(person, { writable: [PROJECT], network: 'ask', proxy: undefined })
    expect(environment).toEqual({
      Path: person.Path,
      DSH_SESSION_ID: 's-1',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: 'C:/Users/you/src/project',
      GIT_CONFIG_KEY_1: 'safe.directory',
      GIT_CONFIG_VALUE_1: 'C:/Users/you/src/project/*',
    })
  })

  it("adds to git's configuration from the environment rather than replace it", () => {
    const environment = commandEnvironment({ ...person, git_config_count: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' }, { writable: [PROJECT], network: 'allow', proxy: undefined })
    expect(environment).toMatchObject({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_2: 'C:/Users/you/src/project/*' })
    expect(Object.keys(environment).filter((name) => name.toUpperCase() === 'GIT_CONFIG_COUNT')).toEqual(['GIT_CONFIG_COUNT'])
  })

  it("keeps the person's proxy with the network allowed, and gives the session's own where commands have Fieldbook's", () => {
    expect(commandEnvironment(person, { writable: [], network: 'allow', proxy: undefined }).HTTPS_PROXY).toBe('http://corp:3128')
    expect(commandEnvironment(person, { writable: [], network: 'ask', proxy: undefined }).HTTPS_PROXY).toBeUndefined()
    const proxied = commandEnvironment(person, { writable: [], network: 'per-site', proxy: { port: 8123, secret: 'f'.repeat(64) } })
    expect(proxied.HTTPS_PROXY).toBe(`http://fieldbook:${'f'.repeat(64)}@127.0.0.1:8123`)
    expect(proxied).toMatchObject({ npm_config_https_proxy: proxied.HTTPS_PROXY, NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' })
    // A read-only command: no folder to call safe.
    expect(proxied.GIT_CONFIG_COUNT).toBeUndefined()
  })

  it("sets the account's own profile and the command's temp folder", () => {
    expect(profileVariables({ home: 'C:\\Users\\fieldbook-sandbox', temp: 'C:\\Users\\fieldbook-sandbox\\AppData\\Local\\Temp\\fieldbook-1', user: 'fieldbook-sandbox', domain: 'PC' })).toEqual({
      USERPROFILE: 'C:\\Users\\fieldbook-sandbox',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\fieldbook-sandbox',
      APPDATA: 'C:\\Users\\fieldbook-sandbox\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\fieldbook-sandbox\\AppData\\Local',
      TEMP: 'C:\\Users\\fieldbook-sandbox\\AppData\\Local\\Temp\\fieldbook-1',
      TMP: 'C:\\Users\\fieldbook-sandbox\\AppData\\Local\\Temp\\fieldbook-1',
      USERNAME: 'fieldbook-sandbox',
      USERDOMAIN: 'PC',
    })
  })

  it("puts npm's cache in the command's temp folder: the account's profile is read-only to commands", () => {
    expect(cacheVariables('C:\\Users\\fieldbook-sandbox\\AppData\\Local\\Temp\\fieldbook-1')).toEqual({
      npm_config_cache: 'C:\\Users\\fieldbook-sandbox\\AppData\\Local\\Temp\\fieldbook-1\\npm-cache',
    })
  })
})

describe('the second stage', () => {
  const payload = { v: 1, koffi: 'C:\\fb\\dsh\\node_modules\\koffi', cwd: PROJECT, command: PWSH, environment: { Path: 'C:\\Windows' }, sids: [projectWriteSid(PROJECT), projectWriteSid('D:\\x')], policies: { windowsPowerShell: 'Restricted', pwsh: 'Bypass' } }
  const sent = (instructions: object, stdin: string | null = null, started = '88'): Buffer => Buffer.concat([encodePayload(instructions), handlesLine(stdin, started)])

  it('is given a few system variables, and its instructions through its standard input, then its handles, which it reads back', () => {
    expect(stage2Environment({ SystemRoot: 'C:\\Windows', systemdrive: 'C:', USERPROFILE: 'C:\\Users\\you', SECRET: 'x' })).toEqual({ SystemRoot: 'C:\\Windows', SystemDrive: 'C:' })
    const big = { ...payload, command: ['cmd.exe', '/c', 'echo', 'x\ny'.repeat(70000)] }
    expect(readPayload(sent(big, '1234', '5678'))).toEqual({ koffi: big.koffi, cwd: big.cwd, command: big.command, environment: big.environment, sids: big.sids, policies: big.policies, stdin: '1234', started: '5678' })
    expect(readPayload(sent(payload)).stdin).toBeNull()
    // One line of instructions, whatever the command holds: line breaks in it are JSON's escapes.
    expect(encodePayload(big).subarray(0, -1).includes(0x0a)).toBe(false)
  })

  it("is written whole into a pipe that holds it before the second stage exists: nothing waits on it to read", () => {
    const instructions = encodePayload({ ...payload, environment: { BIG: 'x'.repeat(20000) } })
    const handles = handlesLine('18446744073709551615', '18446744073709551615')
    expect(pipeQuota(instructions)).toBeGreaterThanOrEqual(instructions.length + handles.length)
  })

  it('refuses instructions it cannot read or does not know', () => {
    expect(refusal(() => readPayload(Buffer.alloc(0)))).toMatch(/no instructions/)
    // The instructions alone (a runner that never wrote the handles' line), or a line too many.
    expect(refusal(() => readPayload(encodePayload(payload)))).toMatch(/no instructions/)
    expect(refusal(() => readPayload(Buffer.concat([sent(payload), Buffer.from('more\n')])))).toMatch(/no instructions/)
    expect(refusal(() => readPayload(Buffer.concat([encodePayload(payload), Buffer.from('- 1 2\n')])))).toMatch(/no instructions/)
    for (const bad of [{ ...payload, v: 2 }, { ...payload, sids: ['S-1-1-0', 'D:(A;;GA;;;WD)'] }, { ...payload, command: [] }, { ...payload, cwd: 'project' }, { ...payload, environment: { A: 1 } },
      // The policies: both, and only what sandboxPolicy gives (RemoteSigned never reaches a command).
      { ...payload, policies: undefined }, { ...payload, policies: { pwsh: 'Bypass' } }, { ...payload, policies: { windowsPowerShell: 'RemoteSigned', pwsh: 'Bypass' } },
      { ...payload, policies: { windowsPowerShell: 'Bypass', pwsh: 'Bypass', other: 'Bypass' } }, { ...payload, policies: ['Bypass', 'Bypass'] }]) {
      expect(refusal(() => readPayload(sent(bad)))).toMatch(/does not know/)
    }
    for (const [stdin, started] of [['x', '1'], ['0', '1'], [null, '-'], [null, '0'], ['1', 'x1']] as const) {
      expect(refusal(() => readPayload(sent(payload, stdin, started)))).toMatch(/does not know/)
    }
  })

  it("finds the first folder on the way to the command's folder that cannot be looked at, so that it is not started there", () => {
    const looked: string[] = []
    // A stand-in for Node's lstat and stat: `denied` cannot be looked at, `links` are junctions (followed by stat), and
    // `deadEnds` are links whose target cannot be reached.
    const look = ({ denied = [], links = [], deadEnds = [] }: { denied?: string[]; links?: string[]; deadEnds?: string[] }) => ({
      lstat: (path: string) => {
        looked.push(path)
        if (denied.includes(path)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
        return { isSymbolicLink: () => links.includes(path) || deadEnds.includes(path) }
      },
      stat: (path: string) => {
        looked.push(`stat ${path}`)
        if (deadEnds.includes(path)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return {}
      },
    })
    expect(unreachableFolder('C:\\Users\\you\\fb\\proj\\', look({}))).toBeUndefined()
    expect(looked).toEqual(['C:\\Users', 'C:\\Users\\you', 'C:\\Users\\you\\fb', 'C:\\Users\\you\\fb\\proj'])
    expect(unreachableFolder('C:\\Users\\you\\fb\\proj', look({ denied: ['C:\\Users\\you\\fb', 'C:\\Users\\you\\fb\\proj'] }))).toEqual({ folder: 'C:\\Users\\you\\fb', why: 'EPERM' })
    // A junction on the way (pnpm's node_modules, a mklink /J folder), or as the folder itself: followed, not refused.
    looked.length = 0
    expect(unreachableFolder('D:\\proj\\node_modules\\pkg', look({ links: ['D:\\proj\\node_modules\\pkg'] }))).toBeUndefined()
    expect(looked).toEqual(['D:\\proj', 'D:\\proj\\node_modules', 'D:\\proj\\node_modules\\pkg', 'stat D:\\proj\\node_modules\\pkg'])
    // One whose target cannot be reached is refused.
    expect(unreachableFolder('D:\\proj\\out', look({ deadEnds: ['D:\\proj\\out'] }))).toEqual({ folder: 'D:\\proj\\out', why: 'EACCES' })
    // The top of a drive: nothing to look at.
    expect(unreachableFolder('D:\\', look({ denied: ['D:\\'] }))).toBeUndefined()
  })

  it("checks the command's folder as the command: impersonated around the look, back after it, refused with the folder named", () => {
    const calls: string[] = []
    const native = {
      ImpersonateLoggedOnUser: (token: unknown) => (calls.push(`impersonate ${String(token)}`), 1),
      RevertToSelf: () => (calls.push('revert'), 1),
      GetLastError: () => 5,
    }
    const look = (denied: string[]) => ({
      lstat: (path: string) => {
        calls.push(`lstat ${path}`)
        if (denied.includes(path)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
        return { isSymbolicLink: () => false }
      },
      stat: () => ({}),
    })
    checkCommandFolder(native, 'token', 'C:\\a\\b', look([]))
    expect(calls).toEqual(['impersonate token', 'lstat C:\\a', 'lstat C:\\a\\b', 'revert'])
    calls.length = 0
    expect(() => checkCommandFolder(native, 'token', 'C:\\a\\b', look(['C:\\a']))).toThrow(RunnerError)
    expect(() => checkCommandFolder(native, 'token', 'C:\\a\\b', look(['C:\\a']))).toThrow(/cannot reach its folder C:\\a\\b: the sandbox cannot look at C:\\a \(EPERM\)/)
    expect(calls.slice(0, 3)).toEqual(['impersonate token', 'lstat C:\\a', 'revert'])
    // Not impersonated: refused, nothing looked at.
    calls.length = 0
    expect(() => checkCommandFolder({ ...native, ImpersonateLoggedOnUser: () => 0 }, 'token', 'C:\\a', look([]))).toThrow(/cannot act as the command \(Windows error 5\)/)
    expect(calls).toEqual([])
  })

  it('swaps a pwsh.exe the account cannot read for Windows PowerShell 5.1, keeping its arguments', () => {
    const store = ['C:\\Users\\you\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe', ...PWSH.slice(1)]
    expect(choosePowerShell(store, { systemRoot: 'C:\\Windows', readable: () => false })).toEqual([windowsPowerShell('C:\\Windows'), ...PWSH.slice(1)])
    expect(windowsPowerShell('C:\\Windows')).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(choosePowerShell(PWSH, { systemRoot: 'C:\\Windows', readable: () => true })).toEqual(PWSH)
    // Not PowerShell 7: left as it is, readable or not.
    expect(choosePowerShell(['C:\\x\\cmd.exe', '/c'], { systemRoot: 'C:\\Windows', readable: () => false })).toEqual(['C:\\x\\cmd.exe', '/c'])
  })
})

describe("PowerShell's execution policy, the person's", () => {
  const WINDOWS = 'SOFTWARE\\Policies\\Microsoft\\Windows\\PowerShell'
  const CORE = 'SOFTWARE\\Policies\\Microsoft\\PowerShellCore'
  const SHELL = 'SOFTWARE\\Microsoft\\PowerShell\\1\\ShellIds\\Microsoft.PowerShell'
  const OPTIONS_KEY = 'SYSTEM\\CurrentControlSet\\Control\\ProductOptions'
  const DOCUMENTS = 'C:\\Users\\you\\OneDrive\\Documents'
  const PSHOME = 'C:\\Program Files\\PowerShell\\7'
  /** What the person's registry and files hold: `${hive}\\${key}\\${value}` and paths. */
  const read = (values: Record<string, string | number>, files: Record<string, string> = {}, extra: { documents?: string; pshome?: string } = {}) =>
    personPolicies({
      registry: (hive: string, key: string, value: string) => values[`${hive}\\${key}\\${value}`],
      file: (path: string) => files[path],
      documents: 'documents' in extra ? extra.documents : DOCUMENTS,
      pshome: 'pshome' in extra ? extra.pshome : PSHOME,
    })
  const shipped = { [`${PSHOME}\\powershell.config.json`]: '{"Microsoft.PowerShell:ExecutionPolicy": "RemoteSigned"}' }
  const client = { [`HKLM\\${OPTIONS_KEY}\\ProductType`]: 'WinNT' }
  const server = { [`HKLM\\${OPTIONS_KEY}\\ProductType`]: 'ServerNT' }
  const userConfig = `${DOCUMENTS}\\PowerShell\\powershell.config.json`
  const machineConfig = `${PSHOME}\\powershell.config.json`

  it('names policies as PowerShell does, whatever their case', () => {
    expect(policyName(' remotesigned ')).toBe('RemoteSigned')
    expect(policyName('ALLSIGNED')).toBe('AllSigned')
    for (const bad of ['', 'Signed', 'Remote Signed', 1, undefined]) expect(policyName(bad)).toBeUndefined()
  })

  it("reads a Group Policy scope as PowerShell does: EnableScripts 0 is Restricted, 1 is the key's policy", () => {
    expect(groupPolicyScope({ enableScripts: 0, executionPolicy: 'Bypass' })).toBe('Restricted')
    expect(groupPolicyScope({ enableScripts: 1, executionPolicy: 'AllSigned' })).toBe('AllSigned')
    expect(groupPolicyScope({ enableScripts: '1', executionPolicy: 'RemoteSigned' })).toBe('RemoteSigned')
    // A policy without EnableScripts, or EnableScripts of anything else, or 1 with no policy, is no policy there.
    expect(groupPolicyScope({ enableScripts: undefined, executionPolicy: 'AllSigned' })).toBeUndefined()
    expect(groupPolicyScope({ enableScripts: 2, executionPolicy: 'AllSigned' })).toBeUndefined()
    expect(groupPolicyScope({ enableScripts: 1, executionPolicy: undefined })).toBeUndefined()
    // A policy PowerShell does not know, or one that could not be read: failing closed.
    expect(groupPolicyScope({ enableScripts: 1, executionPolicy: 'Bogus' })).toBe(UNREADABLE)
    expect(groupPolicyScope({ enableScripts: 1, executionPolicy: UNREADABLE })).toBe(UNREADABLE)
  })

  it("takes the first scope that names a policy, in PowerShell's order; none, the shell's default", () => {
    expect(effectivePolicy({ machinePolicy: 'AllSigned', userPolicy: 'Bypass', currentUser: 'Bypass', localMachine: 'Bypass' }, 'Restricted')).toBe('AllSigned')
    expect(effectivePolicy({ userPolicy: 'Restricted', currentUser: 'Bypass' }, 'RemoteSigned')).toBe('Restricted')
    expect(effectivePolicy({ currentUser: 'Undefined', localMachine: 'RemoteSigned' }, 'Restricted')).toBe('RemoteSigned')
    expect(effectivePolicy({ currentUser: ' ', localMachine: 'AllSigned' }, 'Restricted')).toBe('AllSigned')
    expect(effectivePolicy({}, 'Restricted')).toBe('Restricted')
    expect(effectivePolicy({}, 'RemoteSigned')).toBe('RemoteSigned')
  })

  it('counts Default and a value PowerShell does not know as Restricted, there: it fails closed', () => {
    expect(effectivePolicy({ currentUser: 'Default', localMachine: 'Bypass' }, 'RemoteSigned')).toBe('Restricted')
    expect(effectivePolicy({ currentUser: 'nonsense', localMachine: 'Bypass' }, 'RemoteSigned')).toBe('Restricted')
    expect(effectivePolicy({ localMachine: 7 }, 'RemoteSigned')).toBe('Restricted')
  })

  it('lets a command run what the person could, no more', () => {
    for (const policy of ['RemoteSigned', 'Unrestricted', 'Bypass']) expect(sandboxPolicy(policy)).toBe('Bypass')
    expect(sandboxPolicy('AllSigned')).toBe('AllSigned')
    expect(sandboxPolicy('Restricted')).toBe('Restricted')
    expect([...new Set(['Unrestricted', 'RemoteSigned', 'AllSigned', 'Restricted', 'Bypass'].map(sandboxPolicy))].sort()).toEqual([...SANDBOX_POLICIES].sort())
  })

  it("gives PowerShell's default by the edition: Restricted on Windows, RemoteSigned on Server; not known, Restricted", () => {
    expect(windowsPowerShellDefault('WinNT')).toBe('Restricted')
    expect(windowsPowerShellDefault('ServerNT')).toBe('RemoteSigned')
    expect(windowsPowerShellDefault('LanmanNT')).toBe('RemoteSigned')
    expect(windowsPowerShellDefault(undefined)).toBe('Restricted')
    expect(windowsPowerShellDefault('')).toBe('Restricted')
  })

  it('fails closed where nothing can be read: Restricted for both', () => {
    expect(personPolicies({ registry: () => undefined, file: () => undefined, documents: undefined, pshome: PSHOME })).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Restricted' })
    expect(personPolicies({ registry: () => UNREADABLE, file: () => UNREADABLE, documents: DOCUMENTS, pshome: PSHOME })).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Restricted' })
  })

  it('counts a setting that is there but cannot be read, or names no policy it knows, as Restricted (final pass M1, L1)', () => {
    // The person's own PowerShell 7 file, unreadable or misspelt, on a Server where everything else lets scripts run.
    expect(read(server, { ...shipped, [userConfig]: UNREADABLE })).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Restricted' })
    expect(read(server, { ...shipped, [userConfig]: '{"Microsoft.PowerShell:ExecutionPolicy": "AllSinged"}' })).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Restricted' })
    // Group Policy naming a policy PowerShell does not know; a registry value that could not be read.
    expect(read({ ...server, [`HKLM\\${WINDOWS}\\EnableScripts`]: 1, [`HKLM\\${WINDOWS}\\ExecutionPolicy`]: 'Bogus' }, shipped)).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Bypass' })
    expect(read({ ...server, [`HKCU\\${SHELL}\\ExecutionPolicy`]: UNREADABLE }, shipped)).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Bypass' })
  })

  it("reads PowerShell 7's policy from powershell.config.json; a file it cannot read or a policy it does not know fails closed", () => {
    expect(configPolicy('\uFEFF{"Microsoft.PowerShell:ExecutionPolicy": "AllSigned"}')).toBe('AllSigned')
    expect(configPolicy('{"microsoft.powershell:executionpolicy": "Restricted"}')).toBe('Restricted')
    // No file, or no policy in it: not set there.
    expect(configPolicy(undefined)).toBeUndefined()
    expect(configPolicy('{"ExecutionPolicy": "Bypass"}')).toBeUndefined()
    for (const bad of [UNREADABLE, '', 'not json', '// a comment\n{}', '[]', 'null', '{"Microsoft.PowerShell:ExecutionPolicy": 3}', '{"Microsoft.PowerShell:ExecutionPolicy": "AllSinged"}']) {
      expect(configPolicy(bad)).toBe(UNREADABLE)
    }
  })

  it('tells the shell by its program, and finds PowerShell 7 its own folder', () => {
    expect(shellOf(PWSH[0] ?? '')).toBe('pwsh')
    expect(shellOf('pwsh')).toBe('pwsh')
    expect(shellOf(windowsPowerShell('C:\\Windows'))).toBe('windowsPowerShell')
    expect(shellOf('C:\\x\\cmd.exe')).toBe('windowsPowerShell')
    const looked: string[] = []
    const files = (present: string[]) => (path: string) => {
      looked.push(path)
      return present.includes(path)
    }
    expect(pshomeOf(PWSH, files([PWSH[0] ?? '', `${PSHOME}\\pwsh.dll`]))).toBe(PSHOME)
    expect(looked).toEqual([PWSH[0], `${PSHOME}\\pwsh.dll`])
    // A shim or a Store alias: no pwsh.dll beside it, or not a plain file.
    expect(pshomeOf(PWSH, files([PWSH[0] ?? '']))).toBeUndefined()
    expect(pshomeOf(PWSH, files([`${PSHOME}\\pwsh.dll`]))).toBeUndefined()
    looked.length = 0
    expect(pshomeOf(['pwsh', '-Command', 'x'], files(['pwsh']))).toBeUndefined()
    expect(pshomeOf([windowsPowerShell('C:\\Windows')], files([windowsPowerShell('C:\\Windows')]))).toBeUndefined()
    expect(looked).toEqual([])
  })

  it("follows Windows 11's defaults: Windows PowerShell's Restricted, PowerShell 7's RemoteSigned (in the file it ships)", () => {
    expect(read(client, shipped)).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Bypass' })
    expect(read(server, shipped)).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Bypass' })
    // PowerShell 7 with no policy in its file has the edition's default; its folder not known, what it ships with.
    expect(read(client)).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Restricted' })
    expect(read(server)).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Bypass' })
    expect(read(client, {}, { pshome: undefined })).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'Bypass' })
  })

  it("carries the person's own CurrentUser policy, which the sandbox account does not have", () => {
    expect(read({ ...client, [`HKCU\\${SHELL}\\ExecutionPolicy`]: 'RemoteSigned' }, shipped)).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Bypass' })
    expect(read(client, { ...shipped, [userConfig]: '{"Microsoft.PowerShell:ExecutionPolicy": "AllSigned"}' })).toEqual({ windowsPowerShell: 'Restricted', pwsh: 'AllSigned' })
    // CurrentUser comes before LocalMachine.
    expect(read({ ...server, [`HKCU\\${SHELL}\\ExecutionPolicy`]: 'AllSigned', [`HKLM\\${SHELL}\\ExecutionPolicy`]: 'Bypass' })).toEqual({ windowsPowerShell: 'AllSigned', pwsh: 'Bypass' })
    expect(read(server, { [machineConfig]: '{"Microsoft.PowerShell:ExecutionPolicy": "Restricted"}' })).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Restricted' })
    // Neither folder known: those scopes say nothing.
    expect(read(server, { [userConfig]: '{"Microsoft.PowerShell:ExecutionPolicy": "Restricted"}', [machineConfig]: '{"Microsoft.PowerShell:ExecutionPolicy": "Restricted"}' }, { documents: undefined, pshome: undefined })).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Bypass' })
  })

  it("does not take PSExecutionPolicyPreference as the person's: Fieldbook's setup sets it, for the supervisor too", () => {
    expect(POLICY_VARIABLE).toBe('PSExecutionPolicyPreference')
    // personPolicies is given no environment; the runner's is not read (readPersonPolicies passes only the command).
    expect(Object.keys(read(client, shipped))).toEqual(['windowsPowerShell', 'pwsh'])
    expect(readFileSync(RUNNER, 'utf8')).not.toMatch(/lookup\(environment, POLICY_VARIABLE\)/)
  })

  it("follows Group Policy, each shell's own, and Windows PowerShell's where PowerShell 7 is told to", () => {
    expect(read({ ...client, [`HKLM\\${WINDOWS}\\EnableScripts`]: 1, [`HKLM\\${WINDOWS}\\ExecutionPolicy`]: 'AllSigned', [`HKCU\\${SHELL}\\ExecutionPolicy`]: 'Bypass' }, shipped)).toEqual({ windowsPowerShell: 'AllSigned', pwsh: 'Bypass' })
    expect(read({ ...client, [`HKCU\\${WINDOWS}\\EnableScripts`]: 1, [`HKCU\\${WINDOWS}\\ExecutionPolicy`]: 'RemoteSigned' }, shipped)).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Bypass' })
    expect(read({ ...server, [`HKLM\\${CORE}\\EnableScripts`]: 0 })).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Restricted' })
    expect(read({ ...server, [`HKLM\\${CORE}\\UseWindowsPowerShellPolicySetting`]: 1, [`HKLM\\${CORE}\\EnableScripts`]: 1, [`HKLM\\${CORE}\\ExecutionPolicy`]: 'Bypass', [`HKLM\\${WINDOWS}\\EnableScripts`]: 1, [`HKLM\\${WINDOWS}\\ExecutionPolicy`]: 'AllSigned' })).toEqual({ windowsPowerShell: 'AllSigned', pwsh: 'AllSigned' })
    expect(read({ ...server, [`HKCU\\${CORE}\\EnableScripts`]: '1', [`HKCU\\${CORE}\\ExecutionPolicy`]: 'Restricted' })).toEqual({ windowsPowerShell: 'Bypass', pwsh: 'Restricted' })
  })
})

describe('waiting for the second stage', () => {
  /** A second stage as a script of what happens: `at` ms after the start it starts the command, or ends with `code`. */
  function stage({ startsAt, endsAt, code = 0 }: { startsAt?: number; endsAt?: number; code?: number }) {
    let clock = 0
    const calls: string[] = []
    const started = (): boolean => startsAt !== undefined && clock >= startsAt
    const ended = (): boolean => endsAt !== undefined && clock >= endsAt
    const watch = { stopped: false, calls }
    const result = (): { code: number; started: boolean } | string => {
      try {
        return watchSecondStage({
          waitExit: (ms: number) => {
            calls.push(`wait ${ms === 0xffffffff ? 'all' : String(ms)}`)
            if (ms === 0xffffffff) {
              clock = Math.max(clock, endsAt ?? Infinity)
              return true
            }
            const next = clock + ms
            if (endsAt !== undefined && endsAt <= next) {
              clock = Math.max(clock, endsAt)
              return true
            }
            clock = next
            return false
          },
          exitCode: () => (ended() ? code : 259),
          commandStarted: started,
          stop: () => {
            watch.stopped = true
          },
          now: () => clock,
        })
      } catch (error) {
        expect(error).toBeInstanceOf(RunnerError)
        return (error as Error).message
      }
    }
    return { result, watch, time: () => clock }
  }

  it("fails the command at once when the second stage ends before starting it, saying why (here: Windows could not start it)", () => {
    // The VS Code case: the second stage put on a window station it may not use dies in its first moments, 0xC0000142.
    const dead = stage({ endsAt: 30, code: STATUS_DLL_INIT_FAILED | 0 })
    expect(dead.result()).toMatch(/second stage ended before it started the command \(exit code 0xC0000142: Windows could not start it/)
    expect(dead.time()).toBeLessThan(1000)
    expect(dead.watch.stopped).toBe(false)
    expect(stage({ endsAt: 10, code: 1 }).result()).toMatch(/exit code 0x00000001\), so the command was not run/)
  })

  it('passes on 127 from a second stage that failed of its own accord (it said why itself), as not started', () => {
    expect(stage({ endsAt: 400, code: FAILURE_STATUS }).result()).toEqual({ code: FAILURE_STATUS, started: false })
  })

  it("tells a command's own 127 (not found) from the second stage's: the command had started, and nothing is noted", () => {
    const outcome = stage({ startsAt: 300, endsAt: 900, code: FAILURE_STATUS }).result()
    expect(outcome).toEqual({ code: FAILURE_STATUS, started: true })
    expect(outcomeNote(outcome as { code: number; started: boolean })).toBeUndefined()
    expect(outcomeNote({ code: 0, started: true })).toBeUndefined()
    expect(outcomeNote({ code: FAILURE_STATUS, started: false })).toMatch(/second stage failed before the command ran/)
  })

  it('does not end a second stage that started the command at the very last moment', () => {
    // The limit is reached between two looks: the command started just then.
    const late = stage({ startsAt: SECOND_STAGE_START_MS, endsAt: SECOND_STAGE_START_MS + 5000, code: 0 })
    expect(late.result()).toEqual({ code: 0, started: true })
    expect(late.watch.stopped).toBe(false)
  })

  it(`ends a second stage that has not started the command in ${String(SECOND_STAGE_START_MS / 1000)} seconds, and fails the command`, () => {
    const stuck = stage({})
    expect(stuck.result()).toMatch(/did not start the command within 60 seconds, so it was ended/)
    expect(stuck.watch.stopped).toBe(true)
    expect(stuck.time()).toBeGreaterThanOrEqual(SECOND_STAGE_START_MS)
    expect(stuck.time()).toBeLessThan(SECOND_STAGE_START_MS + 1000)
  })

  it("waits as long as the command runs once it has started, and gives the command's exit code", () => {
    const long = stage({ startsAt: 600, endsAt: 10 * 60 * 60_000, code: 3 })
    expect(long.result()).toEqual({ code: 3, started: true })
    expect(long.watch.stopped).toBe(false)
    expect(long.watch.calls.at(-1)).toBe('wait all')
    // A command that ends at once is the command's ending, not the second stage's.
    expect(stage({ startsAt: 100, endsAt: 120, code: -5 }).result()).toEqual({ code: -5, started: true })
  })
})

describe("the runner's notes for the supervisor's log", () => {
  it('are files of one line each, in a folder of the markers\' folder that the core names the same, never written over', () => {
    expect(RUNNER_NOTES_NAME).toBe(WINDOWS_RUNNER_NOTES_NAME)
    const written: [string, string, unknown][] = []
    const made: string[] = []
    noteFailure('C:\\state\\windows-access', 'it failed\r\nbadly', { write: (file: string, text: string, how: unknown) => written.push([file, text, how]), made: (folder: string) => made.push(folder), list: () => [], now: () => 1700000000000 })
    expect(made).toEqual(['C:\\state\\windows-access\\runner-notes'])
    expect(written[0]?.[0]).toMatch(/^C:\\state\\windows-access\\runner-notes\\1700000000000-[0-9a-f]{8}\.txt$/)
    expect(written[0]?.[1]).toBe('it failed badly\n')
    expect(written[0]?.[2]).toEqual({ flag: 'wx' })
    // Best effort: a note that cannot be written is no failure of its own.
    expect(() => noteFailure('C:\\x', 'y', { write: () => { throw new Error('no') }, made: () => undefined, list: () => [] })).not.toThrow()
    // No more than RUNNER_NOTES_LIMIT waiting: beyond them, none is written.
    const full = Array.from({ length: RUNNER_NOTES_LIMIT }, (_, index) => `${String(index)}-00000000.txt`)
    noteFailure('C:\\x', 'one too many', { write: (file: string, text: string, how: unknown) => written.push([file, text, how]), made: () => undefined, list: () => full })
    expect(written).toHaveLength(1)
    expect(RUNNER_NOTES_LIMIT).toBe(100)
  })
})

describe('the runner, before it asks Windows anything', () => {
  it('refuses odd options or arguments, and says that koffi cannot be loaded where there is no Windows', () => {
    expect(refusal(() => runner(['x', ...WRITE], { environment: {}, cwd: PROJECT, script: 'C:\\fb\\r.mjs' }))).toMatch(/options/)
    expect(refusal(() => runner([windowsRunnerArgument(OPTIONS), '--', 'cmd.exe'], { environment: {}, cwd: PROJECT, script: 'C:\\fb\\r.mjs' }))).toMatch(/dsh's arguments/)
    expect(refusal(() => runner([windowsRunnerArgument(OPTIONS), ...WRITE], { environment: {}, cwd: '/home/you', script: 'C:\\fb\\r.mjs' }))).toMatch(/command's folder/)
    expect(refusal(() => runner([windowsRunnerArgument(OPTIONS), ...WRITE], { environment: {}, cwd: PROJECT, script: 'C:\\fb\\r.mjs' }))).toMatch(/koffi cannot be loaded/)
    expect(FAILURE_STATUS).toBe(127)
  })
})
