// The person's processes that run Fieldbook's own programs from one Fieldbook home: its Node, dsh or core. uninstall
// stops what is left of them after it has stopped the agent (a dsh whose supervisor was killed keeps running), so that
// nothing of Fieldbook's runs from files it removes. Linux only: it reads /proc.
import { readdir, readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Processes of this user whose program or first arguments are in one of the folders (the program, and the script it
 * runs: `node <core>`, `node <dsh's launcher>`), but this one.
 */
export async function processesIn(folders: readonly string[]): Promise<{ readonly pid: number; readonly command: string }[]> {
  const inside = (path: string): boolean => folders.some((folder) => path === folder || path.startsWith(`${folder}/`))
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
      if (argv.slice(0, 3).some(inside)) found.push({ pid: Number(entry), command: argv.join(' ').slice(0, 300) })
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
