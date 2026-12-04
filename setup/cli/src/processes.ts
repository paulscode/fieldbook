// The person's processes that run Fieldbook's own programs from one Fieldbook home: its Node, running its core or
// dsh. uninstall stops what is left of them after it has stopped the agent (a dsh whose supervisor was killed keeps
// running), so that nothing of Fieldbook's runs from files it removes. Linux only: it reads /proc.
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

/** Processes of this user that run Fieldbook's own code from this home (isFieldbookCommand), but this one. */
export async function processesIn(paths: Pick<FieldbookPaths, 'dataDir' | 'nodeFolder' | 'dshFolder'>): Promise<{ readonly pid: number; readonly command: string }[]> {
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
