// agent.where, in the Fieldbook home's data folder: the runtime folder the running agent keeps its files in, and
// which supervisor that is.
//
// The runtime folder follows XDG_RUNTIME_DIR, which not every client of one Fieldbook home has: a terminal of the
// desktop has it, while an SSH session or a job started by cron may not, and its runtime folder is then run/ in the
// Fieldbook home. Two such clients would look for the agent in two places, and could start two, each with a dsh of
// its own on the one dsh home. So the supervisor records here where it is, and every client looks here first; a
// supervisor will not start while the one recorded here is alive.
//
// Alive means: on this computer, in this boot, and the very process (its ID and its start time, from /proc; on Windows
// from Windows' own calls, processes.ts). Where that cannot be told (no /proc, or no koffi on Windows yet), a record
// never counts as alive, and each client uses its own runtime folder.
import { readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { isOwnRunDir } from '../paths.ts'
import type { FieldbookPaths } from '../paths.ts'
import { agentFiles, isPid } from './files.ts'
import type { AgentFiles, ProcessIdentity } from './files.ts'
import { bootId, isSameProcess } from './processes.ts'

export interface WhereRecord {
  readonly version: 1
  /** The runtime folder: the agent's socket, agent.json and leases are there. */
  readonly runDir: string
  readonly host: string
  readonly bootId: string | null
  readonly supervisor: ProcessIdentity
}

/** This computer and this boot. */
export interface Machine {
  readonly host: string
  readonly bootId: string | null
}

export async function thisMachine(): Promise<Machine> {
  return { host: hostname(), bootId: (await bootId()) ?? null }
}

/** @returns the record, or `undefined` when there is none, or it is not one. */
export async function readWhere(file: string): Promise<WhereRecord | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return parseWhere(JSON.parse(text))
  } catch {
    return undefined
  }
}

export function parseWhere(value: unknown): WhereRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const supervisor = record['supervisor'] as Record<string, unknown> | undefined
  const pid = supervisor?.['pid']
  const startTime = supervisor?.['startTime']
  const runDir = record['runDir']
  const boot = record['bootId']
  if (record['version'] !== 1 || typeof runDir !== 'string' || !isAbsolute(runDir) || typeof record['host'] !== 'string') return undefined
  if (!isPid(pid) || (startTime !== null && (typeof startTime !== 'string' || !/^\d+$/.test(startTime)))) return undefined
  if (boot !== null && typeof boot !== 'string') return undefined
  return { version: 1, runDir, host: record['host'], bootId: boot, supervisor: { pid, startTime } }
}

/** Replace the record in one step, readable by the person alone. */
export async function writeWhere(file: string, record: WhereRecord): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** Remove the record, if it is still this supervisor's. */
export async function removeWhere(file: string, self: ProcessIdentity): Promise<void> {
  const record = await readWhere(file).catch(() => undefined)
  if (record !== undefined && record.supervisor.pid === self.pid && record.supervisor.startTime === self.startTime) await rm(file, { force: true })
}

/** Whether the supervisor a record names is alive: on this computer, in this boot, the same process. */
export async function isLive(record: WhereRecord, machine: Machine): Promise<boolean> {
  return record.host === machine.host && record.bootId !== null && record.bootId === machine.bootId && (await isSameProcess(record.supervisor))
}

/**
 * The agent's files, wherever the running agent is: in the runtime folder agent.where names while its supervisor is
 * alive, and in this process's own otherwise (where an agent this process starts will be).
 */
export async function locateAgent(paths: FieldbookPaths): Promise<AgentFiles> {
  const own = agentFiles(paths)
  const elsewhere = await runningElsewhere(paths)
  return elsewhere === undefined ? own : agentFiles(paths, elsewhere.runDir)
}

/**
 * The live record of an agent whose runtime folder is not the one this process works out for itself, but is one of
 * this home's (isOwnRunDir).
 * @returns `undefined` when there is none: no record, a stale one, one for this same folder, or one for a folder that
 * is not this home's.
 */
export async function runningElsewhere(paths: FieldbookPaths): Promise<WhereRecord | undefined> {
  const own = agentFiles(paths)
  const record = await readWhere(own.where).catch(() => undefined)
  // Only a runtime folder of this home: a record that leads anywhere else is not followed.
  if (record === undefined || record.runDir === own.runDir || !isOwnRunDir(paths, record.runDir)) return undefined
  return (await isLive(record, await thisMachine())) ? record : undefined
}
