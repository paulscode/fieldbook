// Processes by ID on Windows (W5c): a command line split as Windows' C runtime splits it (everywhere), and, on Windows
// with koffi (FIELDBOOK_TEST_KOFFI; FIELDBOOK_REQUIRE_KOFFI makes a missing one a failure), a process's start time,
// command line and this boot through Windows' own calls, as processes.ts and where.ts use them.
import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { loadKoffi } from '../src/held/koffi.ts'
import { bootId, commandLineOf, identityOf, isOurDshCommandLine, isSameProcess, processStartTime, sameWindowsPath, waitForExit } from '../src/agent/processes.ts'
import { parseWindowsCommandLine, useWindowsProcesses, windowsProcessCalls } from '../src/agent/windows-processes.ts'
import { isLive } from '../src/agent/where.ts'

const KOFFI = process.env['FIELDBOOK_TEST_KOFFI']
const REQUIRED = process.env['FIELDBOOK_REQUIRE_KOFFI'] === '1'
const WINDOWS = process.platform === 'win32'

describe('a Windows command line, split', () => {
  it('takes the program as it is, then each argument by the C runtime rules', () => {
    expect(parseWindowsCommandLine('"C:\\Program Files\\nodejs\\node.exe" C:\\a\\dsh.js web --patch "C:\\Users\\x y\\run\\patch.json"')).toEqual([
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\a\\dsh.js',
      'web',
      '--patch',
      'C:\\Users\\x y\\run\\patch.json',
    ])
    expect(parseWindowsCommandLine('node.exe  a\tb   ')).toEqual(['node.exe', 'a', 'b'])
    expect(parseWindowsCommandLine('C:\\a\\b.exe')).toEqual(['C:\\a\\b.exe'])
    // Backslashes: before a quote they escape in pairs; elsewhere they are themselves.
    expect(parseWindowsCommandLine('p a\\\\b "a\\\\" "a\\"b" a\\\\\\"b ""')).toEqual(['p', 'a\\\\b', 'a\\', 'a"b', 'a\\"b', ''])
    // A quote doubled within quotes is a quote; quotes may open and close within an argument.
    expect(parseWindowsCommandLine('p "a""b" x"y z"w')).toEqual(['p', 'a"b', 'xy zw'])
    // The program's name takes no escapes.
    expect(parseWindowsCommandLine('"C:\\dir\\"x')).toEqual(['C:\\dir\\', 'x'])
  })

  it('splits back what Node quotes when it starts a program on Windows', () => {
    // libuv's quote_cmd_arg, for the arguments a supervisor gives dsh: spaces, quotes, trailing backslashes.
    const quote = (arg: string): string => {
      if (arg === '') return '""'
      if (!/[\s"]/.test(arg)) return arg
      return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
    }
    const args = ['C:\\Users\\a b\\dsh.js', 'web', '--patch', 'C:\\x\\', 'say "hi"', '', 'tail\\\\']
    expect(parseWindowsCommandLine(['C:\\node.exe', ...args].map(quote).join(' '))).toEqual(['C:\\node.exe', ...args])
  })
})

it.runIf(WINDOWS && REQUIRED)('has koffi to test with on Windows (FIELDBOOK_TEST_KOFFI)', () => {
  expect(KOFFI).toBeDefined()
})

describe.skipIf(!WINDOWS || KOFFI === undefined)("a process's identity, through Windows' calls", () => {
  const children: { kill: () => boolean }[] = []
  afterEach(() => {
    for (const child of children.splice(0)) child.kill()
    useWindowsProcesses(undefined)
  })

  function use(): void {
    useWindowsProcesses(windowsProcessCalls(loadKoffi(KOFFI as string)))
  }

  it("tells a process's start time, the same each time, another's from it, and none once it has ended", async () => {
    use()
    const self = await processStartTime(process.pid)
    expect(self).toMatch(/^\d{17,}$/)
    expect(await processStartTime(process.pid)).toBe(self)
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
    children.push(child)
    const pid = child.pid ?? 0
    const started = await processStartTime(pid)
    expect(started).toMatch(/^\d{17,}$/)
    expect(started).not.toBe(self)
    // Started after this one, and within the last minute (FILETIME: 100 ns since 1601).
    const now = BigInt(Date.now()) * 10_000n + 116444736000000000n
    expect(BigInt(started ?? '0')).toBeGreaterThan(BigInt(self ?? '0'))
    expect(now - BigInt(started ?? '0')).toBeLessThan(60n * 10_000_000n)
    const identity = await identityOf(pid)
    expect(await isSameProcess(identity)).toBe(true)
    expect(await isSameProcess({ pid, startTime: `${BigInt(started ?? '0') + 1n}` })).toBe(false)
    const exited = new Promise((resolve) => child.once('exit', resolve))
    child.kill()
    expect(await waitForExit(pid, 10_000)).toBe(true)
    // TerminateProcess sets the exit code at once, which is what isAlive (process.kill(pid, 0)) reads, but Windows
    // sets the exit time only when the process has ended, which its handle being signalled says: Node's 'exit' (CI
    // run 47741403530 read the start time in between).
    await exited
    expect(await processStartTime(pid)).toBeUndefined()
    expect(await isSameProcess(identity)).toBe(false)
  })

  it('reads a command line back as the arguments it was started with', async () => {
    use()
    const args = ['-e', 'setTimeout(() => {}, 60000)', 'web', '--patch', 'C:\\some folder\\patch.json', 'say "hi"', 'C:\\trailing\\']
    const child = spawn(process.execPath, args, { stdio: 'ignore' })
    children.push(child)
    expect(await commandLineOf(child.pid ?? 0)).toEqual([process.execPath, ...args])
    expect(await commandLineOf(4_294_967_292)).toBeUndefined()
  })

  it('tells this boot, the same each time, and a supervisor recorded in it as live', async () => {
    use()
    const boot = await bootId()
    expect(boot).toMatch(/^[0-9a-f-]{8,64}$/)
    expect(await bootId()).toBe(boot)
    const machine = { host: hostname(), bootId: boot ?? null }
    const record = { version: 1 as const, runDir: 'C:\\run', host: machine.host, bootId: machine.bootId, supervisor: await identityOf(process.pid) }
    expect(await isLive(record, machine)).toBe(true)
    expect(await isLive({ ...record, bootId: 'ffffffff-other' }, machine)).toBe(false)
  })

  it('says it cannot tell without the calls, as on a system without /proc', async () => {
    useWindowsProcesses(undefined)
    // With no Fieldbook install for this process's paths, nothing is found to load.
    if ((await processStartTime(process.pid)) !== undefined) return
    expect(await bootId()).toBeUndefined()
    expect(await isSameProcess({ pid: process.pid, startTime: '1' })).toBe(false)
  })
})

describe("the dsh a supervisor left, by its command line", () => {
  it('compares paths on Windows by their long names, in any case, and exactly elsewhere', () => {
    const longNames = (path: string): string => path.replace(/RUNNER~1/i, 'runneradmin')
    expect(sameWindowsPath('C:\\Users\\RUNNER~1\\dsh.js', 'c:\\users\\runneradmin\\DSH.js', longNames)).toBe(true)
    expect(sameWindowsPath('C:\\a\\dsh.js', 'C:\\b\\dsh.js', longNames)).toBe(false)
    const launcher = 'C:\\Users\\runneradmin\\dsh.js'
    const patch = 'C:\\Users\\runneradmin\\run\\patch.json'
    const argv = ['node.exe', 'C:\\Users\\RUNNER~1\\dsh.js', 'web', '--patch', 'c:\\users\\runneradmin\\run\\PATCH.json']
    expect(isOurDshCommandLine(argv, launcher, patch)).toBe(false)
    expect(isOurDshCommandLine(argv, launcher, patch, (a, b) => sameWindowsPath(a, b, longNames))).toBe(true)
    expect(isOurDshCommandLine([...argv.slice(0, 2), 'other', ...argv.slice(3)], launcher, patch, (a, b) => sameWindowsPath(a, b, longNames))).toBe(false)
  })
})
