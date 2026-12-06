// The person's processes that run Fieldbook's own programs from one Fieldbook home: its Node, running its core or
// dsh. uninstall stops what is left of them after it has stopped the agent (a dsh whose supervisor was killed keeps
// running), so that nothing of Fieldbook's runs from files it removes. On Linux it reads /proc; on macOS, which has
// none, it asks ps, whose command lines are the arguments joined by spaces (isFieldbookCommandLine).
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FieldbookPaths } from '@fieldbook/shared'

/**
 * Whether a command line is Fieldbook's Node running Fieldbook's own code: its program a `node` of the home's copies
 * (node/<version>/bin/node), and the script it runs the core (core/<version>/fieldbook.js) or a file of the home's dsh
 * (dsh/<version>/node_modules/..., its launcher and the workers it starts), after Node's own options if any. Nothing else, however it names Fieldbook's folders: an
 * editor or a `tail` of a file there is the person's own.
 */
export function isFieldbookCommand(paths: Pick<FieldbookPaths, 'dataDir' | 'nodeFolder' | 'dshFolder'>, argv: readonly string[]): boolean {
  // Node's own options (--use-system-ca) may come before the script.
  const [program, ...rest] = argv
  const script = rest.find((arg) => !arg.startsWith('-'))
  if (program === undefined || script === undefined) return false
  const node = new RegExp(`^${escape(paths.nodeFolder)}/[0-9A-Za-z][0-9A-Za-z.+-]*/bin/node$`)
  const core = new RegExp(`^${escape(join(paths.dataDir, 'core'))}/[0-9A-Za-z][0-9A-Za-z.+-]*/fieldbook\\.js$`)
  const dsh = new RegExp(`^${escape(paths.dshFolder)}/[0-9A-Za-z][0-9A-Za-z.+-]*/node_modules/`)
  return node.test(program) && !script.includes('/../') && (core.test(script) || dsh.test(script))
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * isFieldbookCommand for a command line as ps shows it, its arguments joined by spaces (so a folder of Fieldbook's
 * with a space in it is matched whole, from the start): the home's Node, Node's own options if any, then the core or
 * a file of the home's dsh.
 */
export function isFieldbookCommandLine(paths: Pick<FieldbookPaths, 'dataDir' | 'nodeFolder' | 'dshFolder'>, line: string): boolean {
  const version = '[0-9A-Za-z][0-9A-Za-z.+-]*'
  const node = `${escape(paths.nodeFolder)}/${version}/bin/node`
  const core = `${escape(join(paths.dataDir, 'core'))}/${version}/fieldbook\\.js(?: |$)`
  const dsh = `${escape(paths.dshFolder)}/${version}/node_modules/(?:(?!/\\.\\./)[^ ])+(?: |$)`
  return new RegExp(`^${node}(?: -[^ ]+)* (?:${core}|${dsh})`).test(line)
}

/** Processes of this user that run Fieldbook's own code from this home (isFieldbookCommand), but this one. */
export async function processesIn(paths: Pick<FieldbookPaths, 'dataDir' | 'nodeFolder' | 'dshFolder'>, platform: NodeJS.Platform = process.platform): Promise<{ readonly pid: number; readonly command: string }[]> {
  if (platform === 'darwin') return processesByPs(paths)
  if (platform === 'win32') return processesByCim(paths)
  const uid = process.getuid?.()
  let entries: string[]
  try {
    entries = await readdir('/proc')
  } catch {
    return []
  }
  const found: { pid: number; command: string }[] = []
  for (const entry of entries) {
    if (!/^[1-9][0-9]*$/.test(entry) || Number(entry) === process.pid) continue
    try {
      const status = await readFile(`/proc/${entry}/status`, 'utf8')
      const owner = /^Uid:\s+(\d+)/m.exec(status)?.[1]
      if (uid !== undefined && owner !== String(uid)) continue
      const argv = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0').filter((arg) => arg !== '')
      if (isFieldbookCommand(paths, argv)) found.push({ pid: Number(entry), command: argv.join(' ').slice(0, 300) })
    } catch {
      // gone, or not ours to read
    }
  }
  return found
}

/** processesIn on macOS: this user's processes as ps lists them, each whole line (ww: not cut at the terminal's width). */
async function processesByPs(paths: Pick<FieldbookPaths, 'dataDir' | 'nodeFolder' | 'dshFolder'>): Promise<{ readonly pid: number; readonly command: string }[]> {
  const uid = process.getuid?.()
  const listed = await new Promise<string>((resolve) => {
    // One -o a column: ps takes all that follows the first = as that column's header (POSIX, macOS's ps).
    execFile('/bin/ps', ['-axww', '-o', 'pid=', '-o', 'uid=', '-o', 'command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout) => resolve(error === null ? stdout : ''))
  })
  const found: { pid: number; command: string }[] = []
  for (const line of listed.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const command = (match[3] ?? '').trimStart()
    if (pid === process.pid || (uid !== undefined && match[2] !== String(uid))) continue
    if (isFieldbookCommandLine(paths, command)) found.push({ pid, command: command.slice(0, 300) })
  }
  return found
}

/**
 * The PowerShell that lists node.exe processes for processesByCim: the person's SID on the first line, then one line a
 * process, its ID, its owner's SID, its program and its command line, separated by tabs.
 */
export const WINDOWS_PROCESS_LIST = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  // UTF-8 out: a program's path or a command line may hold a name outside the console's code page.
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  "foreach ($p in @(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\")) {",
  "  $owner = (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid",
  "  ($p.ProcessId, $owner, $p.ExecutablePath, ($p.CommandLine -replace '[\\t\\r\\n]', ' ')) -join \"`t\"",
  '}',
].join('\n')

/**
 * processesIn's lines from WINDOWS_PROCESS_LIST: the person's own processes whose program is a Node of this home's
 * (any command: on Windows its programs are Node and what Node runs), but this one.
 */
export function parseWindowsProcesses(paths: Pick<FieldbookPaths, 'nodeFolder'>, text: string, self: number = process.pid): { readonly pid: number; readonly command: string }[] {
  const [person, ...lines] = text.split(/\r?\n/)
  const folder = paths.nodeFolder.toLowerCase().replace(/\\+$/, '')
  const found: { pid: number; command: string }[] = []
  for (const line of lines) {
    const [pid, owner, program, command] = line.split('\t')
    const id = Number(pid)
    if (!Number.isSafeInteger(id) || id <= 0 || id === self || owner === undefined || owner !== person?.trim() || program === undefined) continue
    if (!program.toLowerCase().startsWith(`${folder}\\`)) continue
    found.push({ pid: id, command: (command === undefined || command === '' ? program : command).slice(0, 300) })
  }
  return found
}

/** processesIn on Windows: by CIM, through Windows PowerShell (WINDOWS_PROCESS_LIST). */
async function processesByCim(paths: Pick<FieldbookPaths, 'nodeFolder'>): Promise<{ readonly pid: number; readonly command: string }[]> {
  const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows'
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const listed = await new Promise<string>((resolve) => {
    execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WINDOWS_PROCESS_LIST, 'utf16le').toString('base64')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true }, (error, stdout) => resolve(error === null ? stdout : ''))
  })
  return parseWindowsProcesses(paths, listed)
}

/** Stop processes: SIGTERM, and SIGKILL to those still there after a few seconds. @returns those that would not go. */
export async function stopProcesses(pids: readonly number[], waitMs = 5000): Promise<number[]> {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const signal = (pid: number, name: NodeJS.Signals): void => {
    try {
      process.kill(pid, name)
    } catch {
      // gone already
    }
  }
  for (const pid of pids) signal(pid, 'SIGTERM')
  for (let waited = 0; waited < waitMs && pids.some(alive); waited += 100) await sleep(100)
  for (const pid of pids.filter(alive)) signal(pid, 'SIGKILL')
  await sleep(200)
  return pids.filter(alive)
}
