// The shared agent's files, and `agent.json`, which says what the agent is.
//
// In the runtime folder (paths.runDir: $XDG_RUNTIME_DIR/fieldbook-<tag>, or run/ in the Fieldbook home), mode 0700:
//   agent.json         mode 0600: the processes, versions, state and last error. Never dsh's sign-in URL: the
//                      agent's own file tools can read any file the person can, and the URL would let the model sign
//                      in to the agent. Clients get the URL from the control socket instead.
//   agent.sock         mode 0600: the supervisor's control socket (on Windows agent.pipe instead, which names the
//                      supervisor's named pipe: control.ts)
//   agent.sock.lock    held for a moment while a stale socket file is replaced
//   clients/           one lease for each client while it is open (leases.ts)
// In the data folder: agent.where, which runtime folder the running agent uses (where.ts), and agent.where.lock,
// held for a moment while a supervisor claims it.
// In the state folder: agent.log, dsh's output and the supervisor's notes, tokens redacted (agent.log.1 before it).
import { readFile } from 'node:fs/promises'
import { join as nativeJoin, win32 } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import type { FieldbookPaths } from '../paths.ts'

export interface AgentFiles {
  readonly runDir: string
  readonly record: string
  readonly socket: string
  readonly socketLock: string
  readonly clientsDir: string
  readonly log: string
  /** Which runtime folder the running agent uses: in the data folder, the same for every client. */
  readonly where: string
  readonly whereLock: string
}

/**
 * The agent's files for a Fieldbook home, in its runtime folder: this process's own (`paths.runDir`), or, for an
 * agent that runs elsewhere (where.ts), that one.
 */
export function agentFiles(paths: FieldbookPaths, runDir: string = paths.runDir, platform: NodeJS.Platform = process.platform): AgentFiles {
  const socket = platform === 'win32' ? 'agent.pipe' : 'agent.sock'
  const join = platform === 'win32' ? win32.join : nativeJoin
  return {
    runDir,
    record: join(runDir, 'agent.json'),
    socket: join(runDir, socket),
    socketLock: join(runDir, `${socket}.lock`),
    clientsDir: join(runDir, 'clients'),
    log: paths.agentLog,
    where: join(paths.dataDir, 'agent.where'),
    whereLock: join(paths.dataDir, 'agent.where.lock'),
  }
}

/** One thing a check found wrong, in the person's words. The lockdown check's findings are of this kind. */
export interface CheckFinding {
  readonly code: string
  /** The row (or the preset or provider) concerned, when there is one. */
  readonly row?: string
  /** The key of the row that is not as the pinned dsh ships it, for a `row-changed`. */
  readonly key?: string
  readonly message: string
  /** Something to look at that did not stop the start. */
  readonly warning?: boolean
}

/** Why the agent is not running, when it failed. */
export interface AgentFailure {
  readonly message: string
  readonly findings: readonly CheckFinding[]
  /** When, as an ISO time. */
  readonly at: string
}

/**
 * - `starting`: checking dsh's configuration, or waiting for dsh to be ready.
 * - `ready`: dsh answers; clients may sign in.
 * - `restarting`: dsh stopped unexpectedly and is started again after a delay.
 * - `failed`: a check failed, or dsh kept stopping; dsh is not running. `failure` says why.
 * - `stopping`: on its way out.
 */
export type AgentState = 'starting' | 'ready' | 'restarting' | 'failed' | 'stopping'

const STATES: readonly AgentState[] = ['starting', 'ready', 'restarting', 'failed', 'stopping']

/**
 * One process, for the life of a boot: its ID, and when it started (clock ticks since boot, from /proc). An ID alone
 * can be given to another process once the first has gone.
 */
export interface ProcessIdentity {
  readonly pid: number
  /** `null` where the start time cannot be read; such a record never leads to stopping a process. */
  readonly startTime: string | null
}

/**
 * What dsh's environment left out of the starter's, and the proxies it kept: names only, never values. Doctor and
 * the panel use it to explain why, say, the person's NODE_OPTIONS does not reach the agent's commands.
 */
export interface EnvironmentReport {
  readonly removed: readonly string[]
  readonly proxies: readonly string[]
}

/** What `agent.json` holds. */
export interface AgentRecord {
  readonly version: 1
  readonly state: AgentState
  /** The computer, and its boot: a record from another computer (a shared home folder) or an earlier boot is stale. */
  readonly host: string
  readonly bootId: string | null
  /**
   * The data folder of the Fieldbook home the supervisor serves, as its paths have it. A client of another home (two
   * homes that once shared a runtime folder, or a record that leads elsewhere) refuses that supervisor.
   */
  readonly dataDir: string | null
  readonly supervisor: ProcessIdentity
  /** dsh, once started: the next supervisor stops it if this one died without doing so. */
  readonly dsh: ProcessIdentity | null
  /**
   * The kind of client that started the agent (`cli`, `vscode`, `web`, `terminal`). Every command the agent runs
   * gets that client's environment, whoever asks for the command.
   */
  readonly startedBy: string | null
  /** Once dsh's environment has been made: what it left out, and the proxies it kept. */
  readonly environment: EnvironmentReport | null
  readonly dshVersion: string | null
  readonly nodeVersion: string | null
  /** The configuration dsh was started with (see agentConfigHash). */
  readonly configHash: string | null
  /** When the supervisor started, as an ISO time. */
  readonly startedAt: string
  /** When dsh last became ready. */
  readonly readyAt: string | null
  readonly failure: AgentFailure | null
  /** What the last check that passed found to look at, without stopping dsh (findings with `warning`). */
  readonly warnings: readonly CheckFinding[]
}

/**
 * Read `agent.json`.
 * @returns the record, or `undefined` when there is none or it cannot be read as one (a half-written file from
 * another version, say): either way there is no agent this file can lead to.
 */
export async function readAgentRecord(file: string): Promise<AgentRecord | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return parseAgentRecord(JSON.parse(text))
  } catch {
    return undefined
  }
}

/** Replace `agent.json` in one step, readable by the person alone. */
export async function writeAgentRecord(file: string, record: AgentRecord): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/**
 * Whether a record was written on this computer during this boot. Where no boot ID can be read, the computer's name
 * has to do.
 */
export function isCurrentRecord(record: AgentRecord, machine: { readonly host: string; readonly bootId: string | null }): boolean {
  return record.host === machine.host && record.bootId === machine.bootId
}

/** @returns the record, or `undefined` when the value is not one. */
export function parseAgentRecord(value: unknown): AgentRecord | undefined {
  if (!isObject(value)) return undefined
  const state = value['state']
  const supervisor = parseIdentity(value['supervisor'])
  if (value['version'] !== 1 || !STATES.includes(state as AgentState) || supervisor === undefined) return undefined
  if (typeof value['startedAt'] !== 'string' || typeof value['host'] !== 'string') return undefined
  return {
    version: 1,
    state: state as AgentState,
    host: value['host'],
    bootId: textOrNull(value['bootId']),
    dataDir: textOrNull(value['dataDir']),
    supervisor,
    dsh: parseIdentity(value['dsh']) ?? null,
    startedBy: textOrNull(value['startedBy']),
    environment: parseEnvironmentReport(value['environment']),
    dshVersion: textOrNull(value['dshVersion']),
    nodeVersion: textOrNull(value['nodeVersion']),
    configHash: textOrNull(value['configHash']),
    startedAt: value['startedAt'],
    readyAt: textOrNull(value['readyAt']),
    failure: parseFailure(value['failure']),
    warnings: parseFindings(value['warnings']),
  }
}

/** @returns the report, or `null` when the value is not one. */
export function parseEnvironmentReport(value: unknown): EnvironmentReport | null {
  if (!isObject(value)) return null
  const names = (list: unknown): string[] => (Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string') : [])
  return { removed: names(value['removed']), proxies: names(value['proxies']) }
}

function parseIdentity(value: unknown): ProcessIdentity | undefined {
  if (!isObject(value) || !isPid(value['pid'])) return undefined
  const startTime = value['startTime']
  return { pid: value['pid'], startTime: typeof startTime === 'string' && /^\d+$/.test(startTime) ? startTime : null }
}

function parseFailure(value: unknown): AgentFailure | null {
  if (!isObject(value) || typeof value['message'] !== 'string') return null
  return { message: value['message'], findings: parseFindings(value['findings']), at: typeof value['at'] === 'string' ? value['at'] : '' }
}

/** @returns the findings in a list, leaving out anything that is not one. */
export function parseFindings(value: unknown): CheckFinding[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((finding): CheckFinding[] => {
    if (!isObject(finding)) return []
    const { code, row, key, message, warning } = finding
    if (typeof code !== 'string' || typeof message !== 'string') return []
    return [{ code, ...(typeof row === 'string' ? { row } : {}), ...(typeof key === 'string' ? { key } : {}), message, ...(warning === true ? { warning } : {}) }]
  })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** A process ID that can name a process other than the whole group or every process. */
export function isPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 1 && value <= 0x7fffffff
}
