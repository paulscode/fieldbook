// The client side of the shared agent: find it, or start its supervisor and wait until dsh is ready; sign in through
// the control socket; hold a lease while in use; ask for its status; stop it. The agent is looked for where
// agent.where says it runs, which may be another runtime folder than this process's own (where.ts).
import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { isOwnRunDir } from '../paths.ts'
import type { FieldbookPaths } from '../paths.ts'
import { AgentUnreachableError, askControl, probeSocket } from './control.ts'
import { agentFiles, isPid, parseEnvironmentReport, parseFindings } from './files.ts'
import type { AgentFailure, AgentFiles, AgentState, CheckFinding, ProcessIdentity } from './files.ts'
import { supervisorEnvironment } from './launch.ts'
import { readStoppedOnPurpose } from './stopped.ts'
import { takeLease, takeTimedLease } from './leases.ts'
import { identityOf, processStartTime, waitForExit } from './processes.ts'
import type { AgentStatus } from './supervisor.ts'
import { makeRunFolder, RunFolderError, socketPathProblem } from './run-folder.ts'
import { isLive, locateAgent, readWhere, thisMachine } from './where.ts'
import { openOwnFile } from '../own-folders.ts'
import { readInstall } from './install.ts'
import { koffiFolderOf } from '../held/koffi.ts'
import { keepStdioFromChildren } from '../windows/acl-native.ts'

/**
 * Windows: keep this process's handles from the supervisor it starts (keepStdioFromChildren), with koffi from the dsh
 * install.json names; where that cannot be done, the supervisor gets them, and a reader of this process's output waits
 * for the agent to stop.
 */
async function keepOwnStdio(paths: Pick<FieldbookPaths, 'installJson'>): Promise<string | undefined> {
  try {
    const install = await readInstall(paths.installJson)
    if (install === undefined) return `${paths.installJson} is not there`
    keepStdioFromChildren(koffiFolderOf(install.dsh.root))
    return undefined
  } catch (error) {
    // As said above.
    return error instanceof Error ? error.message.split('\n')[0] : String(error)
  }
}

export type AgentErrorCode =
  /** The agent is not running because a check failed or Fieldbook is not set up; `findings` says what. */
  | 'failed'
  /** The supervisor stopped while starting; its log says why. */
  | 'start-failed'
  | 'timeout'
  /** A stop without force found sessions still running. */
  | 'busy'
  | 'aborted'
  /** The supervisor refused a request for another reason. */
  | 'refused'
  /** Nothing answered: no agent is running. */
  | 'not-running'
  /** The supervisor that answered serves another Fieldbook home. */
  | 'other-home'
  /** No agent runs, and it was stopped on purpose (`fieldbook agent stop`, update, uninstall): asked not to be started by itself. */
  | 'stopped'

export class AgentError extends Error {
  override name = 'AgentError'
  readonly code: AgentErrorCode
  readonly findings: readonly CheckFinding[]

  constructor(code: AgentErrorCode, message: string, findings: readonly CheckFinding[] = []) {
    super(message)
    this.code = code
    this.findings = findings
  }
}

/** How to start a supervisor: a program that runs serveAgent for this Fieldbook home (`fieldbook agent serve`). */
export interface SupervisorCommand {
  readonly command: string
  readonly args: readonly string[]
  /**
   * The environment the supervisor's is made from (supervisorEnvironment: less the variables launch.ts leaves out of
   * dsh's, the families known to change what dsh or Node does at the pin, and less Fieldbook's own but those the
   * supervisor reads; every other variable is kept). dsh's is made from it in turn, so every command the agent runs
   * gets it, whichever client asks for the command. This process's when left out.
   */
  readonly env?: NodeJS.ProcessEnv
  /**
   * `command` is a launcher (`fieldbook agent launch`), not the supervisor: it starts the supervisor itself, detached,
   * writes the supervisor's process ID on its standard output, and ends. For a process whose handles must be left as
   * they are (on Windows, a VS Code window's extension host: keepStdioFromChildren would clear the inherit flag of
   * every handle in it, other extensions' too): the launcher, started with pipes of its own, clears its own, so that
   * the supervisor gets none of this process's.
   */
  readonly launcher?: boolean
}

export interface FindOrStartOptions {
  readonly supervisor: SupervisorCommand
  /** What kind of client asks: `cli`, `vscode`, `web`. Recorded as who started the agent, if this starts it. */
  readonly client: string
  /**
   * The lease to hold: `process` (the default) while this process lives; `{expiresInMs}` until then (for a client
   * that does not stay running), or until the agent is stopped; `none` for no lease.
   */
  readonly lease?: 'process' | 'none' | { readonly expiresInMs: number }
  /** How long to wait for the agent to be ready. Two minutes when left out. */
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  /**
   * Do not start the agent when it was stopped on purpose (`fieldbook agent stop`, update, uninstall): throw
   * AgentError `stopped` instead. For a client that starts it without being asked (a VS Code window); one the person
   * runs to use the agent starts it.
   */
  readonly respectStop?: boolean
}

/** A running agent, as a client needs it. */
export interface AgentConnection {
  /** dsh's sign-in URL. A secret: never show it, log it, write it to a file or pass it on. */
  readonly launchUrl: string
  readonly status: AgentStatus
  /** Give up a process lease. The agent keeps running; it stops by itself once nothing uses it. */
  dispose(): Promise<void>
}

/**
 * How many supervisors one findOrStartAgent may start: one, and again when it has gone and nothing answers (the
 * agent it found stopped meanwhile, or the one it started stepped back for one that then stopped).
 */
export const MAX_SUPERVISOR_STARTS = 3

/**
 * Find the running agent, or start it: ask the control socket; if nothing answers, start the supervisor detached
 * and wait until dsh is ready or the agent has failed. A supervisor that has failed is replaced by a new attempt,
 * since what failed may have been fixed since. Then take the lease and ask for the sign-in URL.
 *
 * The agent is looked for again on each round: a supervisor started at the same moment by a client with another
 * runtime folder may be the one that runs, and the one started here then steps back. When nothing answers and no
 * supervisor this call started is alive (the agent found at first stopped, or the one started here stepped back for
 * one that has gone since), a supervisor is started again, up to MAX_SUPERVISOR_STARTS in all. None is started while
 * a supervisor of this home is alive that does not answer in time (the one agent.where names, or one that accepts on
 * the socket and stays silent): a slow answer means busy, or paused, not gone; the wait then ends in `timeout`, which
 * says so.
 * @throws AgentError `failed` (with findings), `start-failed`, `timeout`, `aborted`, `other-home`, or `stopped` (with
 *   `respectStop`, when it would have to start the supervisor).
 */
export async function findOrStartAgent(paths: FieldbookPaths, options: FindOrStartOptions): Promise<AgentConnection> {
  let files = await locateAgent(paths)
  const timeoutMs = options.timeoutMs ?? 120_000
  const deadline = Date.now() + timeoutMs
  let status = await askStatus(paths, files, Math.max(1000, Math.min(10_000, timeoutMs)))
  if (status !== undefined && (status.state === 'failed' || status.state === 'stopping')) {
    if (status.state === 'failed') await askControl(files.socket, { type: 'stop', force: true }).catch(() => undefined)
    await waitForExit(status.supervisorPid, 30_000)
  }
  let started: StartedSupervisor | undefined
  let starts = 0
  let goneSince: number | undefined
  /** A supervisor is alive that does not answer the status in time: busy, or paused. */
  let silent: number | 'unknown' | undefined
  for (;;) {
    if (options.signal?.aborted === true) throw new AgentError('aborted', 'Stopped waiting for the agent.')
    files = await locateAgent(paths)
    status = await askStatus(paths, files, Math.max(1000, Math.min(10_000, deadline - Date.now())))
    silent = undefined
    if (status?.state === 'ready') {
      const connection = await signIn(files, status, options)
      if (connection !== undefined) return connection
    }
    if (status?.state === 'failed') throw new AgentError('failed', status.lastError?.message ?? 'The agent could not start.', status.lastError?.findings ?? [])
    if (status !== undefined || (started !== undefined && !(await started.exited()))) {
      goneSince = undefined
    } else if ((silent = await liveSupervisor(paths, files)) !== undefined) {
      // A slow answer means busy, not gone: no second supervisor while this one is alive.
      goneSince = undefined
    } else if (starts < MAX_SUPERVISOR_STARTS) {
      // Before every start, the first and any again: the agent may have been stopped on purpose meanwhile.
      if (options.respectStop === true) {
        const stopped = await readStoppedOnPurpose(paths)
        if (stopped !== undefined) throw new AgentError('stopped', `The agent was stopped (${stopped.by}), and Fieldbook does not start it again by itself.`)
      }
      // A supervisor this process starts uses this process's own runtime folder.
      started = await startSupervisor(agentFiles(paths), options, paths)
      starts += 1
      goneSince = undefined
    } else {
      // The supervisors started here stopped, and nothing answers: the last did not get as far as the socket.
      goneSince ??= Date.now()
      if (Date.now() - goneSince > 3000) throw new AgentError('start-failed', `The agent stopped while it was starting. Its log is ${files.log}.${started?.said === undefined || started.said === '' ? '' : ` Its launcher said: ${started.said}`}`)
    }
    if (Date.now() > deadline) {
      const seconds = Math.round(timeoutMs / 1000)
      throw new AgentError(
        'timeout',
        silent === undefined
          ? `The agent was not ready within ${seconds} s. Its log is ${files.log}.`
          : `The agent is running (supervisor ${silent}) but did not answer within ${seconds} s: it is busy, or stopped by a signal. Fieldbook does not start a second one meanwhile. Try again; if it keeps not answering, stop it (fieldbook agent stop --force, or end process ${silent}). Its log is ${files.log}.`,
      )
    }
    await sleep(200)
  }
}

/**
 * A supervisor of this home that is alive though its status did not come: the one agent.where names, when it is
 * alive, or whatever listens on the socket without answering in time.
 * @returns its process ID (`unknown` when only the socket tells), or `undefined` when there is none.
 */
async function liveSupervisor(paths: FieldbookPaths, files: AgentFiles): Promise<number | 'unknown' | undefined> {
  const record = await readWhere(agentFiles(paths).where).catch(() => undefined)
  if (record !== undefined && isOwnRunDir(paths, record.runDir) && (await isLive(record, await thisMachine()))) return record.supervisor.pid
  return (await probeSocket(files.socket)) === 'none' ? undefined : 'unknown'
}

/**
 * Whether a supervisor of this home is alive, whether or not it answers: one busy (or paused) may let its status time
 * out, which `agentStatus` takes for none. For a step that must not run beside it, not only beside one that answers.
 */
export async function supervisorAlive(paths: FieldbookPaths): Promise<boolean> {
  return (await liveSupervisor(paths, await locateAgent(paths))) !== undefined
}

/**
 * Sign in to the agent if it is running and ready, and never start one: for a check that must not change what runs
 * (`fieldbook doctor`).
 * @returns the connection, or `undefined` when no agent is ready.
 */
export async function findAgent(paths: FieldbookPaths, options: Pick<FindOrStartOptions, 'client' | 'lease'>): Promise<AgentConnection | undefined> {
  const files = await locateAgent(paths)
  // An agent of another Fieldbook home is refused (AgentError `other-home`), as findOrStartAgent refuses it.
  const status = await askStatus(paths, files)
  if (status?.state !== 'ready') return undefined
  return signIn(files, status, options)
}

/** Take the lease, then ask for the sign-in URL; `undefined` when dsh stopped being ready in between. */
async function signIn(files: AgentFiles, status: AgentStatus, options: Pick<FindOrStartOptions, 'client' | 'lease'>): Promise<AgentConnection | undefined> {
  const lease = options.lease ?? 'process'
  // A process lease is taken first, so that the agent cannot find itself unused between the answer and the lease.
  const release = lease === 'process' ? await takeLease(files.clientsDir, options.client) : async (): Promise<void> => undefined
  const answer = await askControl(files.socket, { type: 'signin' }).catch(() => undefined)
  const launchUrl = answer?.['ok'] === true ? answer['launchUrl'] : undefined
  if (typeof launchUrl !== 'string') {
    await release()
    return undefined
  }
  if (typeof lease === 'object') await takeTimedLease(files.clientsDir, options.client, lease.expiresInMs)
  return { launchUrl, status, dispose: release }
}

/** A supervisor this client started: whether it has ended, and what its launcher said, if it had one. */
interface StartedSupervisor {
  readonly exited: () => Promise<boolean>
  readonly said?: string
}

/** Start the supervisor in a session of its own, its output going to the agent's log; or have its launcher start it. */
async function startSupervisor(files: AgentFiles, options: FindOrStartOptions, paths: Pick<FieldbookPaths, 'installJson'>): Promise<StartedSupervisor> {
  // What the supervisor would refuse, refused here first, so that the message is the reason and not "it stopped".
  const tooLong = socketPathProblem(files.socket)
  if (tooLong !== undefined) throw new AgentError('start-failed', tooLong)
  try {
    await makeRunFolder(files.runDir)
  } catch (error) {
    if (error instanceof RunFolderError) throw new AgentError('start-failed', error.message)
    throw error
  }
  const env = supervisorEnvironment(options.supervisor.env ?? process.env, options.client)
  if (options.supervisor.launcher === true) return startThroughLauncher(options.supervisor, env)
  let exited = false
  await spawnSupervisor(files, paths, options.supervisor, env, () => {
    exited = true
  })
  return { exited: () => Promise.resolve(exited) }
}

/**
 * Start the supervisor detached, its output going to the agent's log, with `env` as it is. On Windows none of this
 * process's handles go to it (keepStdioFromChildren, on this process: not for a process whose handles are others'
 * too, which starts it through `fieldbook agent launch` instead).
 * @returns its process ID, where it started.
 */
async function spawnSupervisor(files: AgentFiles, paths: Pick<FieldbookPaths, 'installJson'>, supervisor: Pick<SupervisorCommand, 'command' | 'args'>, env: NodeJS.ProcessEnv, onExit: () => void, { mustKeepStdio = false }: { mustKeepStdio?: boolean } = {}): Promise<number | undefined> {
  // Windows: none of this process's handles are to go to the supervisor too (keepStdioFromChildren). The launcher
  // refuses where it cannot: its output is a pipe its window reads, which the supervisor would hold for as long as it
  // runs; the CLI goes on (a reader of its output then waits for the agent to stop).
  if (process.platform === 'win32') {
    const problem = await keepOwnStdio(paths)
    if (problem !== undefined && mustKeepStdio) throw new Error(`its launcher's handles could not be kept from it (${problem}), and it is not started with them. Run fieldbook doctor, or fieldbook setup.`)
  }
  // Not through a link at its name, nor into a file that is not a plain one of this user's (own-folders.ts).
  const log = await openOwnFile(files.log, 'append')
  try {
    const child = spawn(supervisor.command, [...supervisor.args], {
      cwd: files.runDir,
      detached: true,
      // Windows: no console window of its own (detached gives it one otherwise).
      windowsHide: true,
      stdio: ['ignore', log.fd, log.fd],
      env,
    })
    child.once('exit', onExit)
    child.once('error', onExit)
    child.unref()
    return child.pid
  } finally {
    await log.close()
  }
}

/**
 * `fieldbook agent launch`: start the supervisor for this Fieldbook home, detached, with this process's environment as
 * it is (the client that runs the launcher made it, supervisorEnvironment), and say its process ID and start time.
 * @returns its process ID and start time (read at once, while it is this process's child; `null` where it cannot be
 *   read); `undefined` where it could not be started (the agent's log may say why).
 */
export async function launchSupervisor(paths: FieldbookPaths, supervisor: Pick<SupervisorCommand, 'command' | 'args'>): Promise<ProcessIdentity | undefined> {
  const files = agentFiles(paths)
  await makeRunFolder(files.runDir)
  const pid = await spawnSupervisor(files, paths, supervisor, process.env, () => undefined, { mustKeepStdio: true })
  return pid === undefined ? undefined : identityOf(pid)
}

/** The longest a launcher may take to start the supervisor and end. */
const LAUNCHER_TIMEOUT_MS = 30_000

/**
 * What a launcher says when it has started the supervisor (`fieldbook agent launch`): `supervisor PID START`, START
 * its start time as processStartTime reads it, which pairs the ID with that one process; `supervisor PID` alone from
 * a launcher that could not read it (or one from before the start time was said). A client from before the start time
 * was said reads `supervisor PID START` as no line at all (its pattern ends after the ID) and counts the supervisor
 * gone when the launcher ends: a launcher and a client of different versions must not meet. They do not today: the
 * extension runs the core it installed with itself, and no release has the older form (0.1.0 is the first).
 */
export function parseLauncherLine(output: string): { readonly pid: number; readonly startTime?: string } | undefined {
  const found = /^supervisor (\d+)(?: (\d+))?\r?$/m.exec(output)
  if (found === null || !isPid(Number(found[1]))) return undefined
  return found[2] === undefined ? { pid: Number(found[1]) } : { pid: Number(found[1]), startTime: found[2] }
}

/**
 * Start the supervisor through its launcher (SupervisorCommand.launcher), which has pipes of its own and nothing else
 * of this process's to give it. Gone, as findOrStartAgent counts it, once the launcher ended without naming the
 * supervisor, or the supervisor it named has ended: its ID no longer in use, or in use by a process that started at
 * another time than the one the launcher said (the ID given to another since).
 */
function startThroughLauncher(launcher: SupervisorCommand, env: NodeJS.ProcessEnv): StartedSupervisor {
  let ended = false
  let named: { readonly pid: number; startTime?: string } | undefined
  /** The line being read, until its end comes. */
  let line = ''
  let complaint = ''
  // Its error output too, kept short: what findOrStartAgent says if the agent never comes.
  const child = spawn(launcher.command, [...launcher.args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    if (named !== undefined) return
    // Line by line as they come, each only once whole: a line read half ("supervisor 12" of "supervisor 1234 …")
    // would name another process. A line longer than any the launcher says is let go, not kept growing.
    const lines = (line + chunk).split('\n')
    line = lines.pop() ?? ''
    if (line.length > 1000) line = ''
    let found: ReturnType<typeof parseLauncherLine>
    for (const each of lines) found ??= parseLauncherLine(each)
    if (found === undefined) return
    named = { ...found }
    // A launcher that did not say when the supervisor started: read here, at once, while the supervisor is most
    // likely still the process of that ID.
    if (found.startTime === undefined) {
      const pairing = named
      void processStartTime(found.pid).then(
        (startTime) => {
          pairing.startTime ??= startTime
        },
        () => undefined,
      )
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    if (complaint.length < 1024) complaint = (complaint + chunk).slice(0, 1024)
  })
  const timer = setTimeout(() => child.kill(), LAUNCHER_TIMEOUT_MS)
  timer.unref?.()
  const finish = (): void => {
    clearTimeout(timer)
    ended = true
  }
  child.once('close', finish)
  // Its output's end, not only its own: a supervisor that held the launcher's pipes after all would hold 'close' back
  // for as long as it runs.
  child.once('exit', () => setTimeout(finish, 2000).unref?.())
  child.once('error', (error) => {
    complaint ||= error.message
    finish()
  })
  return {
    // The supervisor by its ID and start time: an ID given to another process within the start's wait is not taken
    // for the supervisor still alive. Where either start time cannot be read (no /proc, no koffi), by its ID alone.
    async exited(): Promise<boolean> {
      if (!ended) return false
      if (named === undefined || !isAlive(named.pid)) return true
      if (named.startTime === undefined) return false
      const now = await processStartTime(named.pid).catch(() => undefined)
      return now !== undefined && now !== named.startTime
    },
    get said(): string {
      return complaint.replace(/\s+/g, ' ').trim()
    },
  }
}

/** Whether a process of this ID is there (whoever's it is: another user's answers EPERM). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Stop the agent. Without force, sessions that are running are waited for, up to `timeoutMs`; if any is still
 * running then, the agent keeps running and this fails with `busy`.
 * @returns `not-running` when there was no agent to stop.
 */
export async function stopAgent(
  paths: FieldbookPaths,
  { force = false, timeoutMs = 60_000 }: { force?: boolean; timeoutMs?: number } = {},
): Promise<'stopped' | 'not-running'> {
  const files = await locateAgent(paths)
  const status = await askStatus(paths, files)
  if (status === undefined) return 'not-running'
  let answer
  try {
    answer = await askControl(files.socket, { type: 'stop', force, timeoutMs }, { timeoutMs: timeoutMs + 15_000 })
  } catch (error) {
    if (error instanceof AgentUnreachableError && (await waitForExit(status.supervisorPid, 1000))) return 'stopped'
    throw error
  }
  if (answer['ok'] !== true) {
    const refusal = answer['error'] as { code?: unknown; message?: unknown } | undefined
    const code = refusal?.code === 'busy' ? 'busy' : 'refused'
    throw new AgentError(code, typeof refusal?.message === 'string' ? refusal.message : 'The agent refused to stop.')
  }
  if (!(await waitForExit(status.supervisorPid, 60_000))) throw new AgentError('timeout', 'The agent said it would stop, and has not.')
  return 'stopped'
}

/**
 * Stop the agent only where no session runs in it, as the supervisor itself decides (`stop {ifIdle}`): a turn that
 * starts between a look and the stop keeps it running. A supervisor from before `ifIdle` takes the request as a stop
 * that waits for no session (`timeoutMs: 0`), which it refuses as busy while one runs.
 * @returns `stopped`, `not-running`, or `busy` (a session runs; the agent goes on).
 */
export async function stopAgentIfIdle(paths: FieldbookPaths): Promise<'stopped' | 'not-running' | 'busy'> {
  const files = await locateAgent(paths)
  const status = await askStatus(paths, files)
  if (status === undefined) return 'not-running'
  let answer
  try {
    answer = await askControl(files.socket, { type: 'stop', ifIdle: true, force: false, timeoutMs: 0 }, { timeoutMs: 15_000 })
  } catch (error) {
    if (error instanceof AgentUnreachableError && (await waitForExit(status.supervisorPid, 1000))) return 'stopped'
    throw error
  }
  if (answer['ok'] !== true) {
    const refusal = answer['error'] as { code?: unknown; message?: unknown } | undefined
    if (refusal?.code === 'busy') return 'busy'
    throw new AgentError('refused', typeof refusal?.message === 'string' ? refusal.message : 'The agent refused to stop.')
  }
  if (!(await waitForExit(status.supervisorPid, 60_000))) throw new AgentError('timeout', 'The agent said it would stop, and has not.')
  return 'stopped'
}

/**
 * Change the subagent limit of the running agent. The supervisor makes the change (settings/update), with a check of
 * dsh before and after it: dsh reads its home's configuration layers again at every settings write.
 * @returns the limit then in effect.
 * @throws AgentError `failed` with findings when a check failed (dsh is then started again or stopped, and the
 * agent's status says why); `not-running`; `refused` for anything else.
 */
export async function setAgentSubagentLimit(
  paths: FieldbookPaths,
  limit: { readonly depth: 0 | 1; readonly atOnce: number },
  { timeoutMs = 120_000 }: { timeoutMs?: number } = {},
): Promise<{ maxDepth: number; maxActiveSubagents: number }> {
  const files = await locateAgent(paths)
  if ((await askStatus(paths, files)) === undefined) throw new AgentError('not-running', 'The agent is not running.')
  let answer
  try {
    answer = await askControl(files.socket, { type: 'subagent-limit', depth: limit.depth, atOnce: limit.atOnce }, { timeoutMs })
  } catch (error) {
    if (error instanceof AgentUnreachableError) throw new AgentError('not-running', error.message)
    throw error
  }
  if (answer['ok'] !== true) {
    const refusal = answer['error'] as { code?: unknown; message?: unknown } | undefined
    const findings = parseFindings(answer['findings'])
    throw new AgentError(refusal?.code === 'check-failed' ? 'failed' : 'refused', typeof refusal?.message === 'string' ? refusal.message : 'The agent refused the change.', findings)
  }
  const { maxDepth, maxActiveSubagents } = answer
  if (typeof maxDepth !== 'number' || typeof maxActiveSubagents !== 'number') throw new AgentError('refused', 'The agent answered something that is not a subagent limit.')
  return { maxDepth, maxActiveSubagents }
}

/** The agent's status, or `undefined` when no supervisor answers. */
export async function agentStatus(paths: FieldbookPaths, { timeoutMs = 10_000 }: { timeoutMs?: number } = {}): Promise<AgentStatus | undefined> {
  return askStatus(paths, await locateAgent(paths), timeoutMs)
}

/**
 * The status of the supervisor that answers in `files`' runtime folder, or `undefined` when none does.
 * @throws AgentError `other-home` when it serves another Fieldbook home than `paths`'.
 */
async function askStatus(paths: FieldbookPaths, files: AgentFiles, timeoutMs = 10_000): Promise<AgentStatus | undefined> {
  let answer
  try {
    answer = await askControl(files.socket, { type: 'status' }, { timeoutMs })
  } catch (error) {
    if (error instanceof AgentUnreachableError) return undefined
    throw error
  }
  const status = answer['ok'] === true ? parseAgentStatus(answer) : undefined
  if (status !== undefined && !(status.dataDir !== null && (await sameFolder(status.dataDir, paths.dataDir)))) {
    throw new AgentError(
      'other-home',
      `The agent that answers in ${files.runDir} (supervisor ${status.supervisorPid}) serves another Fieldbook home, whose data folder is ${status.dataDir ?? 'not said'}; this one's is ${paths.dataDir}. Fieldbook does not use another home's agent. Stop that agent with that home's fieldbook agent stop, then try again.`,
    )
  }
  return status
}

/** Whether two paths name the same folder: as written, or once links are resolved. */
async function sameFolder(one: string, other: string): Promise<boolean> {
  if (one === other) return true
  const [a, b] = await Promise.all([realpath(one).catch(() => undefined), realpath(other).catch(() => undefined)])
  return a !== undefined && a === b
}

const STATES: readonly AgentState[] = ['starting', 'ready', 'restarting', 'failed', 'stopping']

/** Read a status answer; `undefined` when it is not one. */
export function parseAgentStatus(value: Readonly<Record<string, unknown>>): AgentStatus | undefined {
  const state = value['state']
  const supervisorPid = value['supervisorPid']
  const startedAt = value['startedAt']
  if (!STATES.includes(state as AgentState) || !isPid(supervisorPid) || typeof startedAt !== 'string') return undefined
  const versions = (typeof value['versions'] === 'object' && value['versions'] !== null ? value['versions'] : {}) as Record<string, unknown>
  const text = (field: unknown): string | null => (typeof field === 'string' ? field : null)
  const count = (field: unknown): number | null => (typeof field === 'number' && Number.isSafeInteger(field) && field >= 0 ? field : null)
  const lastError = value['lastError'] as AgentFailure | null | undefined
  return {
    state: state as AgentState,
    supervisorPid,
    dataDir: text(value['dataDir']),
    dshPid: isPid(value['dshPid']) ? value['dshPid'] : null,
    startedBy: text(value['startedBy']),
    environment: parseEnvironmentReport(value['environment']),
    versions: { fieldbook: text(versions['fieldbook']), dsh: text(versions['dsh']), node: text(versions['node']) },
    configHash: text(value['configHash']),
    startedAt,
    readyAt: text(value['readyAt']),
    sessionsRunning: count(value['sessionsRunning']),
    jobsRunning: count(value['jobsRunning']),
    leases: count(value['leases']) ?? 0,
    lastError:
      typeof lastError === 'object' && lastError !== null && typeof lastError.message === 'string'
        ? { message: lastError.message, findings: parseFindings(lastError.findings), at: typeof lastError.at === 'string' ? lastError.at : '' }
        : null,
    warnings: parseFindings(value['warnings']),
    restarts: count(value['restarts']) ?? 0,
    idleSince: text(value['idleSince']),
  }
}
