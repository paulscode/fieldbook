// Processes by ID: is one alive, is it the dsh we started, and stopping it.
//
// A process's start time, its command line and this boot come from /proc on Linux, and from Windows' own calls there
// (windows-processes.ts, with koffi from Fieldbook's copy of dsh); elsewhere (macOS) they cannot be told.
//
// Windows has no signals: a "SIGTERM" is TerminateProcess of that one process. What a process started is ended with it
// where Node started it (libuv puts a child that is not detached in a job that ends with its parent), and otherwise by
// ending the whole tree (taskkill /T), which is what stopping does there.
import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { isPid } from './files.ts'
import type { ProcessIdentity } from './files.ts'
import { parseWindowsCommandLine, windowsProcesses } from './windows-processes.ts'

/** Whether a process with this ID exists. One that belongs to someone else (EPERM) exists too. */
export function isAlive(pid: number): boolean {
  if (!isPid(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * A process's command line, as the kernel has it (`/proc/<pid>/cmdline`).
 * @returns its arguments, or `undefined` when it cannot be read: no such process, or no /proc on this system.
 */
export async function commandLineOf(pid: number): Promise<string[] | undefined> {
  if (!isPid(pid)) return undefined
  if (process.platform === 'win32') {
    const line = (await windowsProcesses())?.commandLine(pid)
    return line === undefined || line === '' ? undefined : parseWindowsCommandLine(line)
  }
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8')
    if (raw === '') return undefined
    return raw.replace(/\0$/, '').split('\0')
  } catch {
    return undefined
  }
}

/**
 * Whether a command line is the `dsh web` a supervisor of this Fieldbook home starts: the pinned dsh's launcher,
 * then `web`, then `--patch` with this home's own patch file. Another person's dsh, a dsh started by hand, or any
 * other program does not match.
 */
export function isOurDshCommandLine(argv: readonly string[], launcher: string, patchFile: string, same: (a: string, b: string) => boolean = (a, b) => a === b): boolean {
  const at = argv.findIndex((arg) => same(arg, launcher))
  if (at === -1 || argv[at + 1] !== 'web') return false
  const rest = argv.slice(at + 2)
  const patch = rest.indexOf('--patch')
  return patch !== -1 && rest[patch + 1] !== undefined && same(rest[patch + 1] as string, patchFile)
}

/**
 * Whether two paths name the same file on Windows: by their long names (a path may carry 8.3 short names, such as
 * RUNNER~1), in any case. A path that cannot be resolved is taken as it is.
 */
export function sameWindowsPath(a: string, b: string, realpath: (path: string) => string = realpathSync.native): boolean {
  const long = (path: string): string => {
    try {
      return realpath(path)
    } catch {
      return path
    }
  }
  return a.toLowerCase() === b.toLowerCase() || long(a).toLowerCase() === long(b).toLowerCase()
}

/**
 * When a process started, in clock ticks since the computer booted: field 22 of `/proc/<pid>/stat`. With its ID it
 * names one process for the life of the boot, where an ID alone may since have been given to another.
 * @returns the start time, or `undefined` when there is no such process or no /proc.
 */
export async function processStartTime(pid: number): Promise<string | undefined> {
  if (!isPid(pid)) return undefined
  // Windows: its creation time, a FILETIME (windows-processes.ts).
  if (process.platform === 'win32') return (await windowsProcesses())?.startTime(pid)
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    // Field 2, the program's name, is in parentheses and may itself hold spaces and parentheses: count from the last.
    const close = stat.lastIndexOf(')')
    if (close === -1) return undefined
    const start = stat.slice(close + 2).split(' ')[22 - 3]
    return start !== undefined && /^\d+$/.test(start) ? start : undefined
  } catch {
    return undefined
  }
}

/** This boot of this computer, from the kernel (Windows: its BootId); `undefined` where there is no /proc. */
export async function bootId(): Promise<string | undefined> {
  if (process.platform === 'win32') return (await windowsProcesses())?.bootId()
  try {
    const id = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
    return /^[0-9a-f-]{8,64}$/.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/** A process's ID and start time, as agent.json records them. */
export async function identityOf(pid: number): Promise<ProcessIdentity> {
  return { pid, startTime: (await processStartTime(pid)) ?? null }
}

/**
 * Whether the process an identity names is still that process: alive, and started at the recorded time. Without a
 * recorded start time this cannot be told, and the answer is no.
 */
export async function isSameProcess(identity: ProcessIdentity): Promise<boolean> {
  if (identity.startTime === null || !isAlive(identity.pid)) return false
  return (await processStartTime(identity.pid)) === identity.startTime
}

/** Wait until the process is gone. @returns whether it went within the time. */
export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false
    await sleep(50)
  }
  return true
}

/**
 * Stop a process that is not this one's child: SIGTERM, then SIGKILL if it is still there after `timeoutMs`.
 * @returns how it went.
 */
export async function stopProcess(pid: number, timeoutMs: number): Promise<'gone' | 'stopped' | 'killed' | 'survived'> {
  if (!isAlive(pid)) return 'gone'
  if (process.platform === 'win32') {
    await killTree(pid)
    return (await waitForExit(pid, Math.max(timeoutMs, 5000))) ? 'killed' : 'survived'
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return isAlive(pid) ? 'survived' : 'gone'
  }
  if (await waitForExit(pid, timeoutMs)) return 'stopped'
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Gone in the meantime.
  }
  return (await waitForExit(pid, 5000)) ? 'killed' : 'survived'
}

/**
 * Stop a child process: SIGTERM, then SIGKILL if it has not exited after `timeoutMs`. Resolves once it has exited.
 */
export async function stopChild(child: ChildProcess, timeoutMs: number): Promise<'stopped' | 'killed'> {
  if (child.exitCode !== null || child.signalCode !== null) return 'stopped'
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  if (process.platform === 'win32' && child.pid !== undefined) {
    // No signal to ask it to stop with: its whole tree ended at once (taskkill /F is TerminateProcess, immediate). Should
    // taskkill not end it (it could not open the process), the child itself is ended, and waited for a few seconds more.
    await killTree(child.pid)
    if (await settlesWithin(exited, 5000)) return 'killed'
    child.kill()
    await settlesWithin(exited, 5000)
    return 'killed'
  }
  child.kill('SIGTERM')
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  const inTime = await Promise.race([exited.then(() => true), late])
  clearTimeout(timer)
  if (inTime) return 'stopped'
  child.kill('SIGKILL')
  await exited
  return 'killed'
}

/** Whether a promise settles within the time. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  const settled = await Promise.race([promise.then(() => true), late])
  clearTimeout(timer)
  return settled
}

/**
 * Windows: end a process and every process it started (taskkill /T /F, Windows' own, from System32). Resolves once
 * taskkill is done, whatever it said (a process gone already is not an error here).
 */
export function killTree(pid: number, systemRoot: string = process.env['SystemRoot'] ?? 'C:\\Windows'): Promise<void> {
  if (!isPid(pid)) return Promise.resolve()
  return new Promise((resolve) => {
    execFile(join(systemRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 15_000 }, () => resolve())
  })
}
