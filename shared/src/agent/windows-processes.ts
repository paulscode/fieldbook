// Processes by ID on Windows (W5c): when one started, its command line, and this boot of the computer, as processes.ts
// has them from /proc on Linux. Windows has no /proc: they come from Windows' own calls, reached with koffi from
// Fieldbook's copy of dsh (held/koffi.ts), as the handle-relative calls do.
//
// - A process's start time: GetProcessTimes' creation time (a FILETIME, 100 ns since 1601, the same for the life of
//   the process and never adjusted afterwards), as a decimal string. With its ID it names one process: an ID given
//   again later goes with another time.
// - Its command line: NtQueryInformationProcess(ProcessCommandLineInformation), which needs no more than
//   PROCESS_QUERY_LIMITED_INFORMATION (Windows 8.1 and later), split as Windows' C runtime splits it (the rules
//   Node's own quoting follows).
// - This boot: the BootId Windows counts up at each start (HKLM\...\Memory Management\PrefetchParameters), as 8 hex
//   digits; where it cannot be read, the time Windows booted, to the minute, as `0-<hex>`.
//
// Without koffi (no dsh installed yet: then there is no supervisor and no dsh to judge either) each says it cannot
// tell, as on a system without /proc: a recorded process then never counts as alive or as the same, and nothing is
// stopped on that ground.
import type { Koffi, NativeFunction } from '../held/koffi.ts'
import { koffiFolderOf, loadKoffi } from '../held/koffi.ts'
import { fieldbookPaths } from '../paths.ts'
import { readInstall } from './install.ts'

/** What processes.ts asks of Windows. */
export interface WindowsProcessCalls {
  /** The process's creation time as a decimal FILETIME, or `undefined` (no such process, ended, or not ours to ask). */
  startTime(pid: number): string | undefined
  /** The process's command line as Windows has it, or `undefined`. */
  commandLine(pid: number): string | undefined
  /** This boot, or `undefined`. */
  bootId(): string | undefined
  /**
   * End a process, only if it is the one started at `startTime` (its creation time, as startTime gives it): opened once,
   * its creation time read through that handle and the process ended through it, so that an ID Windows gave another
   * process since is never ended. `gone` where no process has that ID and time (it ended), `refused` where it could not
   * be opened or ended.
   */
  terminate?(pid: number, startTime: string): 'stopped' | 'gone' | 'refused'
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const PROCESS_TERMINATE = 0x1
const SYNCHRONIZE = 0x100000
const ERROR_INVALID_PARAMETER = 87
/** The exit code a stopped command's runner ends with (the runner's own for a failure: 127 is the command's). */
const STOPPED_EXIT_CODE = 1
const ProcessCommandLineInformation = 60
const SystemTimeOfDayInformation = 3
const STATUS_SUCCESS = 0
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004
const STATUS_BUFFER_TOO_SMALL = 0xc0000023
const STATUS_BUFFER_OVERFLOW = 0x80000005
/** HKEY_LOCAL_MACHINE, as a 64-bit handle: the 32-bit constant, sign-extended. */
const HKEY_LOCAL_MACHINE = 0xffffffff80000002n
const RRF_RT_REG_DWORD = 0x10
const PREFETCH_KEY = 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters'
/** FILETIME ticks in a minute. */
const MINUTE = 600_000_000n

/** A string as Windows' wide calls take it: UTF-16LE, ending in a NUL. */
function wide(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf16le')
}

/**
 * Windows' calls through koffi.
 * @throws when they cannot be bound (no koffi, another system).
 */
export function windowsProcessCalls(koffi: Koffi): WindowsProcessCalls {
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error(`no layout for ${process.arch}`)
  const kernel32 = koffi.load('kernel32.dll')
  const ntdll = koffi.load('ntdll.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const fn = (library: typeof kernel32, name: string, result: string, args: string[]): NativeFunction => library.func('__stdcall', name, result, args)
  const P = 'void *'
  const U = 'uint32'
  const OpenProcess = fn(kernel32, 'OpenProcess', P, [U, 'int', U])
  const CloseHandle = fn(kernel32, 'CloseHandle', 'int', [P])
  const GetProcessTimes = fn(kernel32, 'GetProcessTimes', 'int', [P, P, P, P, P])
  const TerminateProcess = fn(kernel32, 'TerminateProcess', 'int', [P, U])
  const WaitForSingleObject = fn(kernel32, 'WaitForSingleObject', U, [P, U])
  const GetLastError = fn(kernel32, 'GetLastError', U, [])
  const NtQueryInformationProcess = fn(ntdll, 'NtQueryInformationProcess', U, [P, U, P, U, P])
  const NtQuerySystemInformation = fn(ntdll, 'NtQuerySystemInformation', U, [U, P, U, P])
  const RegGetValueW = fn(advapi32, 'RegGetValueW', 'int32', [P, P, P, U, P, P, P])

  const withProcess = <T>(pid: number, use: (handle: unknown) => T | undefined): T | undefined => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return undefined
    const handle: unknown = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (handle === null || handle === undefined) return undefined
    try {
      return use(handle)
    } finally {
      CloseHandle(handle)
    }
  }

  /** A process's creation time through a handle of it, or `undefined` (ended, or not to be read). */
  const createdOf = (handle: unknown): string | undefined => {
    const creation = Buffer.alloc(8)
    const exit = Buffer.alloc(8)
    if ((GetProcessTimes(handle, creation, exit, Buffer.alloc(8), Buffer.alloc(8)) as number) === 0) return undefined
    if (exit.readBigUInt64LE(0) !== 0n) return undefined
    const created = creation.readBigUInt64LE(0)
    return created === 0n ? undefined : created.toString()
  }

  return {
    terminate(pid, startTime) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff || !/^\d+$/.test(startTime)) return 'refused'
      const handle: unknown = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid)
      if (handle === null || handle === undefined) return (GetLastError() as number) === ERROR_INVALID_PARAMETER ? 'gone' : 'refused'
      try {
        if (createdOf(handle) !== startTime) return 'gone'
        if ((TerminateProcess(handle, STOPPED_EXIT_CODE) as number) === 0) return 'refused'
        WaitForSingleObject(handle, 5000)
        return 'stopped'
      } finally {
        CloseHandle(handle)
      }
    },
    startTime(pid) {
      return withProcess(pid, (handle) => {
        const creation = Buffer.alloc(8)
        const exit = Buffer.alloc(8)
        if ((GetProcessTimes(handle, creation, exit, Buffer.alloc(8), Buffer.alloc(8)) as number) === 0) return undefined
        // A process that has ended, while some handle to it keeps it known, has its exit time set.
        if (exit.readBigUInt64LE(0) !== 0n) return undefined
        const created = creation.readBigUInt64LE(0)
        return created === 0n ? undefined : created.toString()
      })
    },
    commandLine(pid) {
      return withProcess(pid, (handle) => {
        let size = 4096
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const out = Buffer.alloc(size)
          const needed = Buffer.alloc(4)
          const status = (NtQueryInformationProcess(handle, ProcessCommandLineInformation, out, size, needed) as number) >>> 0
          if (status === STATUS_INFO_LENGTH_MISMATCH || status === STATUS_BUFFER_TOO_SMALL || status === STATUS_BUFFER_OVERFLOW) {
            size = Math.max(needed.readUInt32LE(0), size * 2)
            continue
          }
          if (status !== STATUS_SUCCESS) return undefined
          // A UNICODE_STRING (length in bytes, then a pointer to the text, which Windows put in the same buffer).
          const length = out.readUInt16LE(0)
          const at = Number(out.readBigUInt64LE(8) - koffi.address(out))
          if (at < 16 || at + length > out.length) return undefined
          return out.subarray(at, at + length).toString('utf16le')
        }
        return undefined
      })
    },
    bootId() {
      const data = Buffer.alloc(4)
      const size = Buffer.alloc(4)
      size.writeUInt32LE(4, 0)
      if ((RegGetValueW(HKEY_LOCAL_MACHINE, wide(PREFETCH_KEY), wide('BootId'), RRF_RT_REG_DWORD, null, data, size) as number) === 0) {
        return data.readUInt32LE(0).toString(16).padStart(8, '0')
      }
      // SYSTEM_TIMEOFDAY_INFORMATION: BootTime first, a FILETIME.
      const times = Buffer.alloc(48)
      if (((NtQuerySystemInformation(SystemTimeOfDayInformation, times, times.length, null) as number) >>> 0) !== STATUS_SUCCESS) return undefined
      const boot = times.readBigUInt64LE(0)
      return boot === 0n ? undefined : `0-${(boot / MINUTE).toString(16)}`
    },
  }
}

/**
 * Split a Windows command line into its arguments as Windows' C runtime does (and CommandLineToArgvW): the program's
 * name up to the first space, or between quotes, as it is; then each argument, where 2n backslashes and a quote are n
 * backslashes and a quote that opens or closes, 2n+1 backslashes and a quote are n backslashes and a quote, other
 * backslashes are themselves, and `""` within quotes is a quote.
 */
export function parseWindowsCommandLine(line: string): string[] {
  const argv: string[] = []
  let i = 0
  // The program's name.
  if (line.startsWith('"')) {
    const end = line.indexOf('"', 1)
    argv.push(end === -1 ? line.slice(1) : line.slice(1, end))
    i = end === -1 ? line.length : end + 1
  } else {
    while (i < line.length && line[i] !== ' ' && line[i] !== '\t') i += 1
    argv.push(line.slice(0, i))
  }
  for (;;) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
    if (i >= line.length) return argv
    let argument = ''
    let quoted = false
    while (i < line.length) {
      const c = line[i] as string
      if (!quoted && (c === ' ' || c === '\t')) break
      if (c === '\\') {
        let slashes = 0
        while (line[i] === '\\') {
          slashes += 1
          i += 1
        }
        if (line[i] === '"') {
          argument += '\\'.repeat(Math.floor(slashes / 2))
          if (slashes % 2 === 1) {
            argument += '"'
            i += 1
          }
        } else {
          argument += '\\'.repeat(slashes)
        }
        continue
      }
      if (c === '"') {
        if (quoted && line[i + 1] === '"') {
          argument += '"'
          i += 2
          continue
        }
        quoted = !quoted
        i += 1
        continue
      }
      argument += c
      i += 1
    }
    argv.push(argument)
  }
}

/** The calls this process uses: set by useWindowsProcesses, or found from this process's Fieldbook install. */
let calls: WindowsProcessCalls | undefined
/** When finding them last failed: not tried again for a while (setup may install dsh meanwhile). */
let failedAt = 0
const RETRY_MS = 10_000

/** Use these calls (or none) from now on: the supervisor and the client, once dsh is installed; the tests. */
export function useWindowsProcesses(found: WindowsProcessCalls | undefined): void {
  calls = found
  failedAt = 0
}

/** Use koffi from Fieldbook's copy of dsh at `dshRoot`, unless calls are in use already; nothing when it cannot be loaded. */
export function useWindowsProcessesOf(dshRoot: string): void {
  if (calls !== undefined || process.platform !== 'win32') return
  try {
    calls = windowsProcessCalls(loadKoffi(koffiFolderOf(dshRoot)))
  } catch {
    // Not loaded: process identities cannot be told, as before.
  }
}

/**
 * The calls for this process on Windows: those in use, or koffi from the dsh this process's Fieldbook install names
 * (install.json, as FIELDBOOK_HOME and the others make its paths); `undefined` without them.
 */
export async function windowsProcesses(): Promise<WindowsProcessCalls | undefined> {
  if (calls !== undefined || process.platform !== 'win32') return calls
  if (Date.now() - failedAt < RETRY_MS) return undefined
  try {
    const install = await readInstall(fieldbookPaths(process.env).installJson)
    if (install !== undefined) useWindowsProcessesOf(install.dsh.root)
  } catch {
    // No install, or not readable.
  }
  if (calls === undefined) failedAt = Date.now()
  return calls
}
