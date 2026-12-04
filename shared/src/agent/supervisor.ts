// The supervisor of the shared agent: the one process per Fieldbook home that starts dsh, keeps it running, answers
// on the control socket, and stops it (PLAN §3.3). `fieldbook agent serve` runs it in the foreground;
// `fieldbook agent start` and findOrStartAgent start it detached.
//
// Its life:
// 1. Record in agent.where, in the data folder, that this one runs the agent and in which runtime folder (where.ts);
//    if the supervisor recorded there is alive (in this runtime folder or another), leave it be, however slowly it
//    answers. Then listen on agent.sock in the runtime folder; if another supervisor listens there, answering or not,
//    leave it be too; only a socket nobody listens on is replaced (control.ts).
// 2. Stop the dsh of a supervisor that was killed: only when agent.json is in a runtime folder of this home and of
//    its data folder, from this computer and this boot, the supervisor it names is not alive, the process it names
//    is alive with the recorded start time, and its command line is the pinned dsh's for this home.
// 3. Before each start of dsh, the lockdown check (lockdown.ts): the patch is generated again from config.json, so
//    that it can never drift from it, the sandbox script included, which it carries, and dsh gets its own copy of it
//    for this start, in the runtime folder (start-patch.ts); the patch names Fieldbook's guard plugin, installed with
//    the core, whose digest must be the one built in (guard.ts), checked with the copy; dsh's home is checked for files that would change dsh
//    unseen, its profile for bundles and packages of its own, and the module folders Node would look in for what
//    dsh's install leaves out; then `dsh web --patch COPY --dump-config` and the check of what it prints; and, just
//    before dsh starts, the files, the copy and the guard again (dsh reads a .env and looks for modules only when it starts,
//    which the dump does not do). Any finding, and dsh is not started: the findings go into agent.json and the
//    status answer. Warnings do not stop it: they go into the status answer and the log.
// 4. Start dsh in the runtime folder, with the environment of whoever started the agent less the variables
//    launch.ts leaves out (REMOVED_PREFIXES and REMOVED_NAMES: dsh's own, DeepSeek's, Node's, those of its plugin
//    framework, of its native helper's loader and of the OpenAI library, Fieldbook's own, the token's name, and
//    LOG_TOKENS and LOG_STREAM), each family one known to change what dsh does at the pin; every other variable is
//    passed on, to dsh and to the commands it runs, and could change what they do. Then wait for its ready line; check the running dsh (checkRunning). Its sign-in URL stays in memory: it is
//    handed out on the control socket (`signin`), never written to a file.
// 5. While dsh runs: it reads its home's configuration layers again at every settings write, so its home is watched
//    (home-watch.ts) and checked again (its files and a fresh dump) when what is in it changes, and a settings
//    change Fieldbook makes (the subagent limit, through the control socket) is checked before and after. A failed
//    check stops dsh. Such a check comes after the change it finds: dsh may already have read it and acted on it (a
//    settings write makes it read its layers at once), so stopping dsh ends what the change did, it does not keep
//    it from happening. Only the checks before a start, and the one before a settings change Fieldbook makes, come
//    first.
// 6. If dsh stops unexpectedly, start it again after a growing delay; after too many failures, stop trying.
// 7. Stop when asked, on a signal, or after a while with no lease, no running session and no background job. dsh is
//    always stopped with it; agent.json and the timed leases are removed.
import type { ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeFileAtomic } from '../atomic.ts'
import { loadConfig } from '../config.ts'
import { checkGuardPlugin } from '../guard.ts'
import type { FieldbookConfig } from '../config.ts'
import { readCookieSecret, removeCookieSecret } from '../credentials.ts'
import { listJobs, listSessions, setSubagentLimit } from '../gateway/api.ts'
import { GatewayClient } from '../gateway/client.ts'
import { checkDump, checkHomeFiles, checkProfileBundles, PROFILE_FILE_LIMIT } from '../lockdown.ts'
import { checkModuleFolders } from '../modules.ts'
import type { ModuleFolderInput } from '../modules.ts'
import { generatePatch } from '../patch.ts'
import { isOwnRunDir } from '../paths.ts'
import type { FieldbookPaths } from '../paths.ts'
import { NotPlainFileError, readPlainFile } from '../plain-file.ts'
import { redactedTail, redactSecrets } from '../redact.ts'
import { sandboxFolders } from '../sandbox-runner.ts'
import type { SandboxRunnerOptions } from '../sandbox-runner.ts'
import { ActivityCache, countActivity } from './activity.ts'
import type { Activity } from './activity.ts'
import { ControlRefusal, ControlServer } from './control.ts'
import type { ControlAnswer, ControlHandler } from './control.ts'
import { DeadlineError, withDeadline } from './deadline.ts'
import { providerBaseUrl, runDump, startDsh, verifyRunningDsh } from './dsh.ts'
import type { CheckResult, DshProgram, VerifyRunning } from './dsh.ts'
import { agentFiles, isCurrentRecord, readAgentRecord, writeAgentRecord } from './files.ts'
import { HomeWatch, homeFingerprint, refusedName, SETTLE_MS, watchedFolders } from './home-watch.ts'
import type { AgentFailure, AgentFiles, AgentRecord, AgentState, CheckFinding, EnvironmentReport, ProcessIdentity } from './files.ts'
import { PinFilesError, readInstall, readPinFiles, resolveDshLauncher } from './install.ts'
import type { InstallRecord, PinFiles } from './install.ts'
import { agentConfigHash, agentsHomeFor, dshDumpCommand, dshEnvironment, dshWebCommand } from './launch.ts'
import type { AgentsHome } from './launch.ts'
import { liveLeases, removeTimedLeases } from './leases.ts'
import { withLock } from './lock.ts'
import { AgentLog } from './log.ts'
import { bootId, commandLineOf, identityOf, isAlive, isOurDshCommandLine, isSameProcess, stopChild, stopProcess } from './processes.ts'
import { networkFileSystemFindings } from './network-fs.ts'
import { NotSetUp, prepareFailure } from './prepare-failure.ts'
import { DEFAULT_RESTART_POLICY, restartDecision } from './restart.ts'
import { makeRunFolder, RunFolderError, socketPathProblem } from './run-folder.ts'
import type { RestartPolicy } from './restart.ts'
import { checkStartPatch, startPatchIn, writeStartPatch } from './start-patch.ts'
import { isLive, readWhere, removeWhere, runningElsewhere, writeWhere } from './where.ts'
import type { WhereRecord } from './where.ts'

export interface ServeAgentOptions {
  readonly paths: FieldbookPaths
  /** Fieldbook's version: it goes into the patch (the server's Requests page names it) and the status answer. */
  readonly appVersion: string
  /** The check of dsh once started: the lockdown check's checkRunning, by default. */
  readonly verifyRunning?: VerifyRunning
  /** The folder dsh is installed in, instead of install.json's. */
  readonly dshRoot?: string | undefined
  /** The `node` that runs dsh, instead of install.json's. */
  readonly nodePath?: string | undefined
  /** The folder with the pinned dsh's rows and default composition, instead of install.json's. */
  readonly pinDir?: string | undefined
  /** Fieldbook's guard plugin, instead of install.json's. */
  readonly guardPlugin?: string | undefined
  /** The environment dsh's is made from: that of whoever started the agent. `process.env` when left out. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** The kind of client that started the agent (`cli`, `vscode`, `web`, `terminal`), for agent.json and status. */
  readonly startedBy?: string | undefined
  /** Stop after this long with no lease, no running session and no background job. Ten minutes when left out. */
  readonly idleMs?: number
  /** How often to look. The smaller of 30 s and a quarter of idleMs when left out. */
  readonly idleCheckMs?: number
  /** How long dsh has to stop after SIGTERM before SIGKILL. 10 s when left out. */
  readonly stopTimeoutMs?: number
  /** How long dsh has to print its ready line. 60 s when left out. */
  readonly readyTimeoutMs?: number
  /** The longest a `stop` without force waits for running sessions. Ten minutes when left out. */
  readonly maxStopWaitMs?: number
  /**
   * How soon after a change in dsh's home, while dsh runs, it is checked again; later changes join that check and do
   * not put it off. A quarter of a second when left out (home-watch.ts, CHECK_DELAY_MS).
   */
  readonly homeCheckDelayMs?: number
  readonly restartPolicy?: RestartPolicy
  /** Which network file system a folder is on (networkFileSystemOf, by default): tests stand in for a network one. */
  readonly fileSystemOf?: (folder: string) => Promise<string | undefined>
  /** Also hand each log line to this (a supervisor run in a terminal). */
  readonly echo?: (line: string) => void
  /** Stop the supervisor, as a `stop` request with force does. */
  readonly signal?: AbortSignal
  /** Stop on SIGTERM, SIGINT and SIGHUP. Off unless asked for: a library does not take over signals by itself. */
  readonly handleSignals?: boolean
}

/** Why serveAgent returned. */
export type ServeOutcome =
  /** Another supervisor already serves this Fieldbook home; this one did nothing. */
  | 'already-running'
  /**
   * Another supervisor already serves this Fieldbook home, with its files in another runtime folder (its
   * XDG_RUNTIME_DIR was not this one's); this one did nothing. `runningElsewhere` says which folder.
   */
  | 'running-elsewhere'
  /** Asked to stop: a `stop` request, or the caller's signal. */
  | 'stopped'
  /** No lease, no running session and no background job for idleMs. */
  | 'idle'
  /** SIGTERM, SIGINT or SIGHUP. */
  | 'signal'

/** The status answer: everything about the agent except its sign-in URL. */
export interface AgentStatus {
  readonly state: AgentState
  readonly supervisorPid: number
  /** The data folder of the Fieldbook home this supervisor serves; clients of another home refuse it. */
  readonly dataDir: string | null
  readonly dshPid: number | null
  /** The kind of client that started the agent; every command the agent runs gets its environment. */
  readonly startedBy: string | null
  /** What dsh's environment left out of the starter's, and the proxies it kept: names only. */
  readonly environment: EnvironmentReport | null
  readonly versions: { readonly fieldbook: string | null; readonly dsh: string | null; readonly node: string | null }
  readonly configHash: string | null
  readonly startedAt: string
  readonly readyAt: string | null
  /** Sessions with a turn running; `null` when dsh is not running or did not say. */
  readonly sessionsRunning: number | null
  /** Background jobs running or stopping; `null` when dsh is not running or did not say. */
  readonly jobsRunning: number | null
  /** Leases that hold: live clients, and timed leases not yet over. */
  readonly leases: number
  /** What went wrong last: a failed check, a failed start, dsh stopping unexpectedly. */
  readonly lastError: AgentFailure | null
  /**
   * What the last check that passed found to look at, which did not stop dsh: findings with `warning`, such as a
   * `node_modules` folder above dsh's install. Also in the log, when they first appear.
   */
  readonly warnings: readonly CheckFinding[]
  /** How many times dsh was started again after it stopped unexpectedly. */
  readonly restarts: number
  /** Since when nothing has used the agent, as an ISO time; `null` while something does. */
  readonly idleSince: string | null
}

/**
 * Run the supervisor until it stops.
 * @returns why it stopped.
 */
export async function serveAgent(options: ServeAgentOptions): Promise<ServeOutcome> {
  return new Supervisor(options).run()
}

interface Prepared {
  readonly web: DshProgram
  readonly dump: DshProgram
  readonly config: FieldbookConfig
  readonly pin: PinFiles
  /** The patch generated for this start, and dsh's copy of it, which the dump and dsh are given. */
  readonly patch: string
  readonly startPatch: string
  /** Fieldbook's guard plugin, which the patch names: its digest is checked with the copy (guard.ts). */
  readonly guardPlugin: string
  /** Where the running dsh must send prompts: the patch's address for Outcrop. */
  readonly providerBaseUrl: string
  /** What the sandbox script the patch carries is made for; `undefined` where dsh's own sandbox is used. */
  readonly sandbox: Omit<SandboxRunnerOptions, 'network'> | undefined
  /** Where Node would look for a module dsh's install leaves out: checkModuleFolders. */
  readonly modules: ModuleFolderInput
  /** The agents' home dsh is given (DSH_AGENTS_HOME): Fieldbook's own, or the person's ~/.agents (useAgentsHome). */
  readonly agentsHome: AgentsHome
  readonly dshVersion: string
  readonly nodeVersion: string
  readonly configHash: string
  readonly environment: EnvironmentReport
}

/** What is installed, from install.json or the options. */
interface Installed {
  /** The folder dsh is installed in. */
  readonly dshRoot: string
  readonly launcher: string
  readonly version: string
  readonly nodePath: string
  readonly nodeVersion: string
  readonly pinDir: string
  readonly guardPlugin: string
  readonly sandbox: InstallRecord['sandbox']
}

/** The headline of a failed check before a start; the findings say what. */
const PRIVACY_CHECK_FAILED = "Fieldbook won't start the agent: a privacy check failed."

/** The headline when dsh could not make its configuration dump. */
const DUMP_FAILED = 'DeepSeek Harness could not read its configuration, so Fieldbook did not start it.'

/** The headline when the watch saw a name the check refuses come into dsh's home while dsh ran or started. */
const NAME_REFUSED = "Fieldbook stopped the agent: something the privacy check refuses was put into dsh's home while it ran."

/** The headline when a check of dsh's home while dsh ran failed. */
const HOME_CHECK_FAILED = "Fieldbook stopped the agent: something changed in dsh's home while it ran, and the privacy check of it then failed."

/**
 * The steps of a start and of the checks that have no deadline of their own, and theirs: a step that does not finish
 * in time is a failed check that names it (DeadlineError). Each takes milliseconds at most; the dump, which runs
 * dsh, has 60 s; dsh's start, its sign-in and the questions to it have theirs (readyTimeoutMs, 15 s each).
 */
const STEPS = {
  prepare: { step: "reading Fieldbook's configuration and what is installed (config.json, install.json, the pin files)", ms: 30_000 },
  fingerprint: { step: "looking at what is in dsh's home", ms: 10_000 },
  files: { step: "the check of the files in dsh's home, its profile and the module folders", ms: 10_000 },
  copy: { step: "the check of dsh's copy of the patch and of Fieldbook's guard", ms: 10_000 },
} as const

/**
 * How long asking dsh what its sessions and jobs are doing may take: well within the 10 s a client waits for the
 * status answer, which asks it, together with the rest of the answer.
 */
const ACTIVITY_DEADLINE_MS = 5000

/** How old the activity in a status answer may be: status answers asked for at once share one question to dsh. */
const STATUS_ACTIVITY_AGE_MS = 2000

/** How long dsh's configuration dump may take. */
const DUMP_MS = 60_000

/** The outcome of the checks of what dsh would compose now. */
interface CheckNow {
  readonly result: CheckResult
  /** What to tell the person first, when the result is a failure. */
  readonly headline: string
  /** The fingerprint of dsh's home the result holds for. */
  readonly print: string
  /** The check could not finish: dsh's home kept changing while it ran (`home-changing`). */
  readonly changing?: boolean
}

/** dsh stopped on purpose, because a check failed while it ran: what to do once it has gone, and why. */
interface Halt {
  /** `restart`: start it again through the full check. `failed`: leave it stopped. */
  readonly then: 'restart' | 'failed'
  readonly message: string
  readonly findings: readonly CheckFinding[]
}

class Supervisor {
  readonly #options: ServeAgentOptions
  readonly #files: AgentFiles
  readonly #log: AgentLog
  readonly #stopping = new AbortController()
  readonly #startedAt = new Date().toISOString()
  readonly #idleMs: number
  readonly #policy: RestartPolicy
  #stopReason: ServeOutcome = 'stopped'
  #state: AgentState = 'starting'
  #control: ControlServer | undefined
  #machine: { host: string; bootId: string | null } = { host: hostname(), bootId: null }
  #self: ProcessIdentity = { pid: process.pid, startTime: null }
  #dsh: ChildProcess | undefined
  #dshIdentity: ProcessIdentity | null = null
  #gateway: GatewayClient | undefined
  /** dsh's sign-in URL while it is ready. In memory only. */
  #launchUrl: string | null = null
  #readyAt: string | null = null
  #dshVersion: string | null = null
  #nodeVersion: string | null = null
  #configHash: string | null = null
  #environment: EnvironmentReport | null = null
  #lastError: AgentFailure | null = null
  #failures: number[] = []
  #restarts = 0
  #idleSince: number | undefined
  #checkingIdle = false
  /** Writes of agent.json, one after the other, so that an older one never lands after a newer one. */
  #recordWrites: Promise<void> = Promise.resolve()
  /** What the running dsh was started with. */
  #prepared: Prepared | undefined
  /** The fingerprint of dsh's home as last checked and passed. */
  #checkedPrint: string | undefined
  #homeWatch: HomeWatch | undefined
  /** A check of dsh's home is waiting its turn among the checks: another change joins it. */
  #homeCheckWaiting = false
  /** What the watch has reported since this start began that the check refuses by its name alone, gone or not. */
  #nameFindings: CheckFinding[] = []
  /** Set while dsh is being stopped because a check failed. */
  #halt: Halt | undefined
  /** The checks while dsh runs, one at a time. */
  #checks: Promise<unknown> = Promise.resolve()
  /** What sessions and jobs are doing in the running dsh, asked for a few at a time and kept for a moment. */
  readonly #activityCache = new ActivityCache(async () => {
    const gateway = this.#gateway
    if (gateway === undefined) return null
    return countActivity(
      { listSessions: () => listSessions(gateway, { timeoutMs: 5000 }), listJobs: (sessionId) => listJobs(gateway, sessionId, { timeoutMs: 5000 }) },
      { deadlineMs: ACTIVITY_DEADLINE_MS },
    )
  })
  /** The warnings of the last checks that passed: of dsh's home and its dump, and of the running dsh. */
  #warnings: { readonly home: readonly CheckFinding[]; readonly running: readonly CheckFinding[] } = { home: [], running: [] }

  constructor(options: ServeAgentOptions) {
    this.#options = options
    this.#files = agentFiles(options.paths)
    this.#log = new AgentLog(this.#files.log, { echo: options.echo })
    this.#idleMs = options.idleMs ?? 10 * 60_000
    this.#policy = options.restartPolicy ?? DEFAULT_RESTART_POLICY
  }

  async run(): Promise<ServeOutcome> {
    this.#machine = { host: hostname(), bootId: (await bootId()) ?? null }
    this.#self = await identityOf(process.pid)
    // Before anything is made or listened on here: the agent may already run with its files in another folder.
    const before = await runningElsewhere(this.#options.paths)
    if (before !== undefined) return this.#leaveTo(before)
    // Before anything is made in it: a socket path that is too long, or a runtime folder that is a link or not the
    // person's alone, is refused with a plain message.
    const tooLong = socketPathProblem(this.#files.socket)
    if (tooLong !== undefined) throw new RunFolderError(tooLong)
    await makeRunFolder(this.#files.runDir)
    await mkdir(this.#files.clientsDir, { recursive: true, mode: 0o700 })
    await mkdir(dirname(this.#files.log), { recursive: true, mode: 0o700 })
    // agent.where first: while the supervisor recorded there is alive, in this runtime folder or another, this one
    // leaves it be, however slowly it answers (busy, or paused); and a socket is replaced only by the supervisor that
    // holds the claim, so never while a live one is known.
    let claim: { refused?: WhereRecord; stale?: WhereRecord }
    try {
      claim = await this.#claimWhere()
    } catch (error) {
      this.#log.note(`supervisor ${process.pid} could not record where the agent runs, in ${this.#files.where}: ${messageOf(error)}`)
      throw error
    }
    if (claim.refused !== undefined) return this.#leaveTo(claim.refused)
    let control: ControlServer | 'already-running'
    try {
      control = await ControlServer.listen(this.#files.socket, this.#files.socketLock, this.#handlers())
    } catch (error) {
      await this.#releaseWhere()
      throw error
    }
    if (control === 'already-running') {
      // A supervisor agent.where did not know of (one where /proc cannot tell it is alive) listens here: it stays.
      await this.#releaseWhere()
      this.#log.note(`supervisor ${process.pid} did not start: another supervisor listens on ${this.#files.socket}`)
      return 'already-running'
    }
    this.#control = control
    this.#log.note(`supervisor ${process.pid} started${this.#options.startedBy === undefined ? '' : ` by ${this.#options.startedBy}`}, with its files in ${this.#files.runDir}`)

    const onSignal = (): void => this.#stop('signal')
    const signals: NodeJS.Signals[] = this.#options.handleSignals === true ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : []
    for (const signal of signals) process.on(signal, onSignal)
    const onAbort = (): void => this.#stop('stopped')
    if (this.#options.signal?.aborted === true) onAbort()
    else this.#options.signal?.addEventListener('abort', onAbort, { once: true })
    // Never leave dsh running without its supervisor: whatever ends this process, dsh is told to stop too.
    const onExit = (): void => {
      if (this.#dsh !== undefined && this.#dsh.exitCode === null && this.#dsh.signalCode === null) this.#dsh.kill('SIGTERM')
    }
    process.on('exit', onExit)
    const checkMs = this.#options.idleCheckMs ?? Math.min(30_000, Math.max(100, Math.floor(this.#idleMs / 4)))
    const idleTimer = setInterval(() => void this.#checkIdle(), checkMs)

    try {
      // A supervisor that was killed in another runtime folder may have left its dsh, on this same dsh home.
      const stale = claim.stale
      if (stale !== undefined && stale.runDir !== this.#files.runDir) {
        // Only a folder paths.ts gives for this home: a record could name any folder, another home's among them.
        if (isOwnRunDir(this.#options.paths, stale.runDir)) await this.#stopOrphan(join(stale.runDir, 'agent.json'), { remove: false })
        else this.#log.note(`agent.where named ${stale.runDir}, which is not a runtime folder of this Fieldbook home; nothing there is stopped`)
      }
      await this.#stopOrphan(this.#files.record, { remove: true })
      await this.#keepRunning()
      // In a failed state the supervisor stays, to say why, until it is stopped or nothing has used it for a while.
      await untilAborted(this.#stopping.signal)
    } catch (error) {
      this.#log.note(`the supervisor failed: ${messageOf(error)}`)
    } finally {
      clearInterval(idleTimer)
      for (const signal of signals) process.off(signal, onSignal)
      this.#options.signal?.removeEventListener('abort', onAbort)
      await this.#shutdown()
      process.off('exit', onExit)
    }
    return this.#stopReason
  }

  /**
   * Record in agent.where that this supervisor runs the agent, with its files in this runtime folder, unless the
   * supervisor recorded there is alive.
   * @returns `refused` with that live record; or `stale` with the record this one replaced.
   */
  async #claimWhere(): Promise<{ refused?: WhereRecord; stale?: WhereRecord }> {
    const files = this.#files
    await mkdir(dirname(files.where), { recursive: true, mode: 0o700 })
    return withLock(files.whereLock, async () => {
      const recorded = await readWhere(files.where)
      const mine = recorded !== undefined && recorded.supervisor.pid === this.#self.pid && recorded.supervisor.startTime === this.#self.startTime
      // A record of a folder that is not this home's is no supervisor of this home, alive or not.
      if (recorded !== undefined && !mine && isOwnRunDir(this.#options.paths, recorded.runDir) && (await isLive(recorded, this.#machine))) return { refused: recorded }
      await writeWhere(files.where, { version: 1, runDir: files.runDir, host: this.#machine.host, bootId: this.#machine.bootId, supervisor: this.#self })
      return recorded === undefined || mine ? {} : { stale: recorded }
    })
  }

  /** Give up this supervisor's claim of agent.where, if it is still this one's. */
  async #releaseWhere(): Promise<void> {
    await withLock(this.#files.whereLock, () => removeWhere(this.#files.where, this.#self)).catch((error: unknown) => this.#log.note(`could not remove ${this.#files.where}: ${messageOf(error)}`))
  }

  /** Leave the agent to the live supervisor agent.where names. */
  #leaveTo(record: WhereRecord): ServeOutcome {
    this.#log.note(`supervisor ${process.pid} did not start: supervisor ${record.supervisor.pid} already runs the agent of this Fieldbook home, with its files in ${record.runDir}`)
    return record.runDir === this.#files.runDir ? 'already-running' : 'running-elsewhere'
  }

  #stop(reason: ServeOutcome): void {
    if (this.#stopping.signal.aborted) return
    this.#stopReason = reason
    this.#stopping.abort()
  }

  get #stopped(): boolean {
    return this.#stopping.signal.aborted
  }

  // --- Starting dsh, and starting it again ---

  async #keepRunning(): Promise<void> {
    while (!this.#stopped) {
      const outcome = await this.#startOnce()
      if (outcome === 'not-started' || this.#stopped) return
      if (outcome === 'ready') {
        const child = this.#dsh
        const exited =
          child === undefined
            ? undefined
            : new Promise<string>((resolve) => {
                if (child.exitCode !== null || child.signalCode !== null) resolve(exitText(child.exitCode, child.signalCode))
                else child.once('exit', (code, signal) => resolve(exitText(code, signal)))
              })
        const how = await Promise.race([exited, untilAborted(this.#stopping.signal).then(() => undefined)])
        if (this.#stopped) return
        // At once, before anything is awaited: nobody may be told "ready" about a dsh that has gone. The record
        // follows below, with the decision.
        this.#state = 'restarting'
        this.#dropDsh()
        const halt = this.#halt
        this.#halt = undefined
        if (halt !== undefined) {
          // Stopped on purpose: a check failed while it ran.
          if (halt.then === 'failed') {
            await this.#fail(halt.message, halt.findings)
            return
          }
          this.#lastError = { message: halt.message, findings: halt.findings, at: new Date().toISOString() }
          continue
        }
        this.#lastError = failure(`DeepSeek Harness stopped unexpectedly (${how ?? 'unknown'}).`)
        this.#log.note(this.#lastError.message)
      }
      this.#failures.push(Date.now())
      const decision = restartDecision(this.#failures, Date.now(), this.#policy)
      if (decision.action === 'give-up') {
        await this.#fail(
          `DeepSeek Harness stopped unexpectedly ${decision.recentFailures} times in ${Math.round(this.#policy.windowMs / 60_000)} minutes, so Fieldbook stopped trying. Its output is in ${this.#files.log}.`,
          [{ code: 'keeps-stopping', message: this.#lastError?.message ?? 'DeepSeek Harness keeps stopping.' }],
        )
        return
      }
      await this.#setState('restarting')
      this.#log.note(`starting DeepSeek Harness again in ${Math.round(decision.delayMs / 1000)} s`)
      try {
        await sleep(decision.delayMs, undefined, { signal: this.#stopping.signal })
      } catch {
        return
      }
      this.#restarts += 1
    }
  }

  /**
   * One start of dsh, checks included.
   * @returns `ready`; `not-started` when a check failed or Fieldbook is not set up (no point in trying again); or
   * `start-failed` when dsh itself did not start or did not answer (worth trying again).
   */
  async #startOnce(): Promise<'ready' | 'not-started' | 'start-failed'> {
    await this.#setState('starting')
    let prepared: Prepared
    try {
      prepared = await withDeadline(STEPS.prepare.step, STEPS.prepare.ms, () => this.#prepare())
    } catch (error) {
      // Pin files that are not the ones built in are a failed check, not a setup that is missing.
      if (error instanceof PinFilesError) await this.#fail(PRIVACY_CHECK_FAILED, [{ code: 'pin-files', message: messageOf(error) }])
      else if (error instanceof DeadlineError) await this.#fail(PRIVACY_CHECK_FAILED, [timeoutFinding(error)])
      else {
        // Not set up, a full disk, no permission, damaged setup files, or else: each says so in its own words.
        const { headline, finding } = prepareFailure(error)
        await this.#fail(headline, [finding])
      }
      return 'not-started'
    }
    this.#dshVersion = prepared.dshVersion
    this.#nodeVersion = prepared.nodeVersion
    this.#configHash = prepared.configHash
    this.#environment = prepared.environment
    const { removed, proxies } = prepared.environment
    if (removed.length > 0) this.#log.note(`left out of dsh's environment: ${removed.join(', ')}`)
    if (proxies.length > 0) this.#log.note(`passed on to the agent's commands: ${proxies.join(', ')}; the server is reached directly`)

    await this.#renewCookieSecret()
    // From before the checks: a name the check refuses, put into dsh's home from here on, counts though it goes again.
    this.#watchHome(prepared)
    const checked = await this.#checkNow(prepared)
    if (this.#stopped) return 'not-started'
    if (!checked.result.ok) {
      await this.#fail(checked.headline, checked.result.findings)
      return 'not-started'
    }
    this.#checkedPrint = checked.print
    this.#takeWarnings('home', checked.result.findings)

    this.#log.clearTail()
    this.#log.note(`starting DeepSeek Harness ${prepared.dshVersion}`)
    let started: Awaited<ReturnType<typeof startDsh>>
    try {
      started = await startDsh(prepared.web, {
        readyTimeoutMs: this.#options.readyTimeoutMs,
        stopTimeoutMs: this.#options.stopTimeoutMs,
        signal: this.#stopping.signal,
        onOutput: (chunk) => this.#log.dshOutput(chunk),
        onSpawn: (child) => {
          this.#dsh = child
          // Recorded at once, so that a supervisor killed from here on leaves a record of the dsh to stop.
          void identityOf(child.pid ?? 0).then((identity) => {
            if (this.#dsh === child) this.#dshIdentity = identity
            return this.#writeRecord()
          })
        },
      })
    } catch (error) {
      this.#dsh = undefined
      this.#dshIdentity = null
      this.#log.flushDsh()
      this.#lastError = failure(messageOf(error))
      this.#log.note(this.#lastError.message)
      return this.#stopped ? 'not-started' : 'start-failed'
    }
    // Ready: dsh has made its cookie secret, if it found none.
    await this.#hideCookieSecret()

    let gateway: GatewayClient | undefined
    let check: CheckResult
    try {
      gateway = await GatewayClient.signIn(started.launchUrl, { timeoutMs: 15_000 })
      check = await (this.#options.verifyRunning ?? verifyRunningDsh)(gateway, () => this.#log.tail, { providerBaseUrl: prepared.providerBaseUrl })
    } catch (error) {
      gateway?.close()
      this.#lastError = failure(`DeepSeek Harness started but did not answer: ${messageOf(error)}`)
      this.#log.note(this.#lastError.message)
      await stopChild(started.child, this.#options.stopTimeoutMs ?? 10_000)
      this.#dsh = undefined
      this.#dshIdentity = null
      return this.#stopped ? 'not-started' : 'start-failed'
    }
    if (!check.ok) {
      gateway.close()
      await stopChild(started.child, this.#options.stopTimeoutMs ?? 10_000)
      this.#dsh = undefined
      this.#dshIdentity = null
      await this.#fail('Fieldbook stopped the agent: a check of the running agent failed.', check.findings)
      return 'not-started'
    }
    this.#takeWarnings('running', check.findings)
    this.#gateway = gateway
    this.#prepared = prepared
    this.#launchUrl = started.launchUrl
    this.#readyAt = new Date().toISOString()
    await this.#setState('ready')
    this.#log.note(`DeepSeek Harness ${prepared.dshVersion} is ready (process ${started.child.pid ?? '?'})`)
    // What dsh's start itself changed, or anything else since the checks, is looked at in a moment; and a name the
    // check refuses that came while dsh started stops it now.
    this.#homeWatch?.startChecks()
    if (this.#nameFindings.length > 0) void this.#haltDsh('failed', NAME_REFUSED, [...this.#nameFindings])
    return 'ready'
  }

  /**
   * Have the log hide the secret dsh signs its sign-in cookies with, as dsh's credentials file holds it now, so that
   * whatever prints it, the log never holds it. Before each start of dsh (the first at the supervisor's start), and
   * once dsh is ready, since dsh makes a new one when it starts and finds none.
   */
  async #hideCookieSecret(): Promise<void> {
    try {
      const secret = await readCookieSecret(this.#options.paths.credentialsFile)
      if (secret !== undefined) this.#log.hide(secret)
    } catch (error) {
      this.#log.note(`could not read the secret dsh signs its sign-in cookies with, to keep it out of this log: ${messageOf(error)}`)
    }
  }

  /**
   * Before each start of dsh, the first at the supervisor's start, with dsh stopped: its record of the secret it signs
   * its sign-in cookies with is removed from its credentials file, under dsh's writer lock, and dsh makes a new one as
   * it starts. No cookie from an earlier dsh signs in to it, whatever address it is sent to. The old secret is hidden
   * from the log first, in case it stays.
   */
  async #renewCookieSecret(): Promise<void> {
    await this.#hideCookieSecret()
    try {
      await removeCookieSecret(this.#options.paths.credentialsFile)
    } catch (error) {
      this.#log.note(`could not remove the secret dsh signs its sign-in cookies with, so cookies from before this start of dsh still sign in: ${messageOf(error)}`)
    }
  }

  // --- The checks of what dsh would compose now: before a start, and while it runs ---

  /**
   * The files in dsh's home and its profile (and the sandbox script, where it is used); dsh's copy of the patch; the
   * dump of its configuration with that copy, and the lockdown check of it; then the files and the copy once more,
   * last, since dsh reads a .env and looks for modules only when it starts, which the dump does not do. All of it
   * again when dsh's home changed while it was checked, so that a result that passes holds for what is there; a
   * failure stands as it is, changed or not, since what it found was there. After three rounds that the home changed
   * in, the check could not finish (`changing`).
   */
  async #checkNow(prepared: Prepared): Promise<CheckNow> {
    const folders = watchedFolders(this.#options.paths, prepared.agentsHome.path)
    try {
      for (let round = 0; round < 3; round += 1) {
        const before = await this.#fingerprint(folders)
        const outcome = await this.#checkOnce(prepared)
        if (this.#stopped || !outcome.result.ok) return { ...outcome, print: before }
        const after = await this.#fingerprint(folders)
        if (after !== before) continue
        // What the watch saw come and go meanwhile, which the files the check read no longer showed.
        if (this.#nameFindings.length > 0) return { result: { ok: false, findings: [...this.#nameFindings, ...outcome.result.findings] }, headline: PRIVACY_CHECK_FAILED, print: after }
        return { ...outcome, print: after }
      }
    } catch (error) {
      // dsh's home could not be looked at, in time or at all: nothing about it holds.
      return { result: { ok: false, findings: [stepFinding(error, "The privacy check could not look at what is in dsh's home")] }, headline: PRIVACY_CHECK_FAILED, print: '' }
    }
    return {
      result: { ok: false, findings: [{ code: 'home-changing', message: "dsh's home kept changing while Fieldbook checked it, so the check could not finish. Something is writing there." }] },
      headline: PRIVACY_CHECK_FAILED,
      print: '',
      changing: true,
    }
  }

  async #checkOnce(prepared: Prepared): Promise<Omit<CheckNow, 'print'>> {
    const failed = (findings: readonly CheckFinding[], headline = PRIVACY_CHECK_FAILED): Omit<CheckNow, 'print'> => ({ result: { ok: false, findings }, headline })
    // The files first: what is in dsh's home could change what even the dump does.
    const files = await this.#checkFiles(prepared)
    if (!files.ok) return failed(files.findings)
    const copy = await this.#checkCopy(prepared)
    if (copy.length > 0) return failed(copy)
    const dumpStarted = Date.now()
    const dump = await runDump(prepared.dump, { timeoutMs: DUMP_MS, signal: this.#stopping.signal })
    if (dump.exitCode !== 0) {
      // The end of what dsh said, cut before it is redacted (redactSecrets reads at most 1 MiB, from the start).
      const said = redactedTail(dump.stderr.trim(), 2000)
      const ended =
        dump.exitCode !== null ? `ended with exit code ${dump.exitCode}` : Date.now() - dumpStarted >= DUMP_MS ? `did not finish within ${DUMP_MS / 1000} s` : 'ended with no exit code (stopped)'
      return failed([{ code: 'dump-failed', message: `dsh --dump-config ${ended}${said === '' ? '' : `: ${said}`}` }], DUMP_FAILED)
    }
    let verdict: CheckResult
    try {
      verdict = checkDump({
        dump: dump.stdout,
        stderr: dump.stderr,
        config: prepared.config,
        pinnedRows: prepared.pin.pinnedRows,
        pinnedDefaults: prepared.pin.pinnedDefaults,
        appVersion: this.#options.appVersion,
        sandboxRunner: prepared.sandbox,
        guardPlugin: prepared.guardPlugin,
      })
    } catch (error) {
      verdict = { ok: false, findings: [{ code: 'check-failed', message: `The privacy check could not run: ${messageOf(error)}` }] }
    }
    if (!verdict.ok) return failed([...verdict.findings, ...files.findings])
    const last = await this.#checkFiles(prepared)
    const copyAgain = await this.#checkCopy(prepared)
    if (!last.ok || copyAgain.length > 0) return failed([...last.findings, ...copyAgain])
    // Passed: what is left are warnings, the dump's and the files' (the last ones found).
    return { result: { ok: true, findings: [...verdict.findings, ...last.findings] }, headline: PRIVACY_CHECK_FAILED }
  }

  /** Every warning the last checks that passed found. */
  get #allWarnings(): readonly CheckFinding[] {
    return [...this.#warnings.home, ...this.#warnings.running]
  }

  /**
   * The warnings of a check that passed, of dsh's home and dump or of the running dsh: kept for the status answer and
   * agent.json, and logged when new.
   */
  #takeWarnings(source: 'home' | 'running', findings: readonly CheckFinding[]): void {
    const key = (finding: CheckFinding): string => `${finding.code}\0${finding.message}`
    const warnings = [...new Map(findings.filter((finding) => finding.warning === true).map((finding) => [key(finding), finding])).values()]
    const known = new Set(this.#allWarnings.map(key))
    for (const warning of warnings) if (!known.has(key(warning))) this.#log.note(`warning: ${warning.code}: ${warning.message}`)
    this.#warnings = { ...this.#warnings, [source]: warnings }
  }

  /**
   * dsh's copy of the patch for this start, as written; and Fieldbook's guard plugin, which the patch names, as built
   * (its digest is the one built in). Both before the dump, and again after it, just before dsh starts.
   */
  async #checkCopy(prepared: Prepared): Promise<CheckFinding[]> {
    return withDeadline(STEPS.copy.step, STEPS.copy.ms, async () => [...(await checkStartPatch(prepared.startPatch, prepared.patch)), ...(await checkGuardPlugin(prepared.guardPlugin))]).catch(
      (error: unknown) => [stepFinding(error, `The privacy check could not read ${prepared.startPatch} or ${prepared.guardPlugin}`)],
    )
  }

  /** The fingerprint of dsh's home, in time. @throws DeadlineError, or what the file system said. */
  #fingerprint(folders: readonly string[]): Promise<string> {
    return withDeadline(STEPS.fingerprint.step, STEPS.fingerprint.ms, () => homeFingerprint(folders))
  }

  /** Run the checks while dsh runs one at a time. */
  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#checks.then(task, task)
    this.#checks = run.catch(() => undefined)
    return run
  }

  /**
   * dsh's home may have changed while dsh runs (the watch calls this soon after a change, and every 30 s): when its
   * fingerprint is not the one last checked, check it again, and stop dsh if that fails. A check that falls in the
   * middle of dsh's own settings write finds its lock file and temporary file in the profile (`profile-file`): a
   * failure with such a finding is made again a second later, any other stops dsh at once. A check that could not
   * finish because the home kept changing is made again soon; the watch stops dsh when the changes do not stop
   * (#onHomeUnsettled). One check waits its turn at a time: changes meanwhile join it.
   */
  #onHomeChange(): void {
    if (this.#homeCheckWaiting) return
    this.#homeCheckWaiting = true
    this.#serial(async () => {
      this.#homeCheckWaiting = false
      const prepared = this.#prepared
      const watch = this.#homeWatch
      if (this.#state !== 'ready' || prepared === undefined || watch === undefined || this.#halt !== undefined) return
      let checked: CheckNow
      try {
        const print = await this.#fingerprint(watchedFolders(this.#options.paths, prepared.agentsHome.path))
        if (print === this.#checkedPrint) return
        checked = await this.#checkNow(prepared)
        if (!checked.result.ok && checked.result.findings.some((finding) => finding.code === 'profile-file') && !this.#stopped) {
          await sleep(1000)
          checked = await this.#checkNow(prepared)
        }
      } catch (error) {
        // A check that could not be made is a check that failed: dsh does not go on unchecked.
        checked = { result: { ok: false, findings: [stepFinding(error, "The privacy check could not look at what is in dsh's home")] }, headline: PRIVACY_CHECK_FAILED, print: '' }
      }
      watch.renew()
      if (this.#stopped || this.#state !== 'ready' || this.#prepared !== prepared) return
      if (checked.result.ok) {
        this.#checkedPrint = checked.print
        this.#takeWarnings('home', checked.result.findings)
        this.#log.note("dsh's home changed while it ran; checked again, and the check passed")
        return
      }
      if (checked.changing === true) {
        watch.nudge()
        return
      }
      await this.#haltDsh('failed', HOME_CHECK_FAILED, checked.result.findings)
    }).catch((error: unknown) => this.#log.note(`could not check dsh's home again: ${messageOf(error)}`))
  }

  /**
   * Watch dsh's home for this start: names at once (#onHomeName), and, once dsh is ready, changes (#onHomeChange,
   * #onHomeUnsettled).
   */
  #watchHome(prepared: Prepared): void {
    this.#homeWatch?.close()
    this.#nameFindings = []
    this.#homeWatch = new HomeWatch(
      watchedFolders(this.#options.paths, prepared.agentsHome.path),
      {
        check: () => this.#onHomeChange(),
        unsettled: (seen) => this.#onHomeUnsettled(seen),
        name: (folder, name) => this.#onHomeName(folder, name, prepared.agentsHome),
      },
      { delayMs: this.#options.homeCheckDelayMs },
    )
  }

  /**
   * A name the watch reported: when the check refuses it, it is kept (the checks of this start fail with it), and dsh,
   * when it runs, is stopped at once, whether or not the name is still there.
   */
  #onHomeName(folder: string, name: string, agentsHome: AgentsHome): void {
    const finding = refusedName(this.#options.paths, folder, name, agentsHome)
    if (finding === undefined) return
    if (!this.#nameFindings.some((kept) => kept.message === finding.message) && this.#nameFindings.length < 20) this.#nameFindings.push(finding)
    if (this.#state === 'ready' && this.#halt === undefined) void this.#haltDsh('failed', NAME_REFUSED, [finding])
  }

  /**
   * dsh's home kept changing while dsh ran, with no pause in which a check of it could finish. dsh reads its
   * configuration files again at every settings change, so it is stopped.
   */
  #onHomeUnsettled(seen: readonly string[]): void {
    if (this.#state !== 'ready' || this.#halt !== undefined) return
    const seconds = Math.round(SETTLE_MS / 1000)
    void this.#haltDsh('failed', `Fieldbook stopped the agent: dsh's home kept changing while it ran, so the privacy check of it could not finish.`, [
      {
        code: 'home-changing',
        message: `dsh's home kept changing for more than ${seconds} s while dsh ran${seen.length === 0 ? '' : ` (the last changes: ${seen.join(', ')})`}, with no pause in which a check of it could finish. dsh reads its configuration files there again at every settings change, so Fieldbook does not let it run unchecked. Stop what keeps writing there, then start the agent again.`,
      },
    ])
  }

  /**
   * Stop dsh because a check failed while it ran. #keepRunning, which waits for dsh to exit, then starts it again
   * through the full check (`restart`) or leaves it stopped (`failed`), saying why in the status and the log.
   */
  async #haltDsh(then: Halt['then'], message: string, findings: readonly CheckFinding[]): Promise<void> {
    const child = this.#dsh
    if (child === undefined || this.#halt !== undefined) return
    this.#halt = { then, message, findings }
    // At once: nobody may be told "ready", or given the sign-in URL, from here on.
    this.#state = 'restarting'
    this.#launchUrl = null
    this.#homeWatch?.close()
    this.#homeWatch = undefined
    this.#log.note(`stopping DeepSeek Harness: ${message}`)
    for (const finding of findings) this.#log.note(`  ${finding.code}: ${finding.message}`)
    await stopChild(child, this.#options.stopTimeoutMs ?? 10_000)
  }

  /**
   * What to start: from install.json (or the options), config.json and the pin files. config.json is the source of
   * truth: the patch dsh reads is generated from it again here, whatever the file held, so the two cannot drift.
   */
  async #prepare(): Promise<Prepared> {
    const { paths } = this.#options
    const installed = await this.#install()
    const config = await loadConfig(paths.configJson)
    if (config === undefined) throw new NotSetUp(`Fieldbook is not set up: ${paths.configJson} does not exist. Run fieldbook setup.`)
    const pin = await readPinFiles(installed.pinDir)
    const environment = this.#options.env ?? process.env
    // The home folder, for the sockets Docker Desktop keeps there: as this supervisor's environment has it.
    const home = environment['HOME'] !== undefined && isAbsolute(environment['HOME']) ? environment['HOME'] : undefined
    const sandbox =
      installed.sandbox === null ? undefined : { bwrapPath: installed.sandbox.bwrap, ...sandboxFolders(paths), home, extraSockets: installed.sandbox.extraSockets }
    const patchOptions = { appVersion: this.#options.appVersion, sandboxRunner: sandbox, guardPlugin: installed.guardPlugin }
    const patch = generatePatch(config, patchOptions)
    // The person's copy, to read; and dsh's, for this start, in the runtime folder.
    await writeFileAtomic(paths.patchFile, patch, { mode: 0o600, dirMode: 0o700 })
    const startPatch = startPatchIn(this.#files.runDir)
    await writeStartPatch(startPatch, patch)
    await mkdir(paths.dshHome, { recursive: true, mode: 0o700 })
    await mkdir(paths.agentsHome, { recursive: true, mode: 0o700 })
    const homes = { dshHome: paths.dshHome, agentsHome: paths.agentsHome, useAgentsHome: config.options.useAgentsHome }
    const { env, removed, proxies } = dshEnvironment(environment, { ...homes, serverUrl: config.server.url })
    const command = { nodePath: installed.nodePath, launcher: installed.launcher, patchFile: startPatch, serverUrl: config.server.url }
    return {
      web: { ...dshWebCommand(command), cwd: paths.runDir, env },
      dump: { ...dshDumpCommand(command), cwd: paths.runDir, env },
      config,
      pin,
      patch,
      startPatch,
      guardPlugin: installed.guardPlugin,
      providerBaseUrl: providerBaseUrl(config, patchOptions),
      sandbox,
      modules: { dshRoot: installed.dshRoot, nodePath: installed.nodePath, home, optionalModules: pin.optionalModules },
      agentsHome: agentsHomeFor(environment, homes),
      dshVersion: installed.version,
      nodeVersion: installed.nodeVersion,
      configHash: agentConfigHash({ config, dshVersion: installed.version, nodeVersion: installed.nodeVersion, patch }),
      environment: { removed, proxies },
    }
  }

  /** What is installed: from install.json, where the options do not say otherwise. */
  async #install(): Promise<Installed> {
    const install = await readInstall(this.#options.paths.installJson)
    const dshRoot = this.#options.dshRoot ?? install?.dsh.root
    const nodePath = this.#options.nodePath ?? install?.node.path
    const pinDir = this.#options.pinDir ?? install?.core.pin
    const guardPlugin = this.#options.guardPlugin ?? install?.core.guard
    if (dshRoot === undefined || nodePath === undefined || pinDir === undefined || guardPlugin === undefined) throw new NotSetUp('DeepSeek Harness is not installed for Fieldbook yet. Run fieldbook setup.')
    const { launcher, version } = await resolveDshLauncher(dshRoot)
    const nodeVersion = nodePath === process.execPath ? process.versions.node : (install?.node.version ?? (await nodeVersionOf(nodePath)))
    return { dshRoot, launcher, version, nodePath, nodeVersion, pinDir, guardPlugin, sandbox: install?.sandbox ?? null }
  }

  /**
   * The checks of files before a start: in dsh's home, those that would change dsh without showing in its dump; and
   * the bundles and packages its profile names (once dsh has made its profile).
   */
  async #checkFiles(prepared: Prepared): Promise<CheckResult> {
    const { paths } = this.#options
    try {
      return await withDeadline(STEPS.files.step, STEPS.files.ms, async () => {
        const findings: CheckFinding[] = [...(await checkHomeFiles(paths, prepared.agentsHome)).findings]
        findings.push(...(await profileBundleFindings(paths.profilePackageJson)))
        findings.push(...(await checkModuleFolders(prepared.modules)).findings)
        // A warning only: a data folder on a network file system (network-fs.ts). fieldbook doctor should say so too.
        findings.push(...(await networkFileSystemFindings(paths.dataDir, this.#options.fileSystemOf)))
        // A warning does not stop the start: a check that passes hands its warnings on (#takeWarnings), and a
        // failure's findings keep them.
        return { ok: findings.every((finding) => finding.warning === true), findings }
      })
    } catch (error) {
      return { ok: false, findings: [stepFinding(error, "The privacy check could not read Fieldbook's files")] }
    }
  }

  /**
   * A supervisor that was killed may have left its dsh running. It is stopped only when all of these hold: the
   * record is in a runtime folder of this home (the caller sees to that) and says it is of this home's data folder
   * (a record from before agent.json said so is taken as this home's, being in its folder); it is from this computer
   * and this boot; the supervisor it names is not alive; the process is alive and started when the record says; and
   * its command line is the pinned dsh's, started with the copy of the patch in that runtime folder. Anything less,
   * and it is left alone; the record too, while its supervisor is alive.
   * @param recordFile - that supervisor's agent.json; with `remove`, it is removed afterwards (only this
   * supervisor's own runtime folder is cleared: another one is left as it is).
   */
  async #stopOrphan(recordFile: string, { remove }: { remove: boolean }): Promise<void> {
    const previous = await readAgentRecord(recordFile).catch(() => undefined)
    if (previous === undefined) return
    if (previous.supervisor.pid === process.pid && previous.supervisor.startTime === this.#self.startTime) return
    if (previous.dataDir !== null && previous.dataDir !== this.#options.paths.dataDir) {
      this.#log.note(`${recordFile} is of another Fieldbook home (${previous.dataDir}); left alone`)
      return
    }
    if (isCurrentRecord(previous, this.#machine) && (await isSameProcess(previous.supervisor))) {
      this.#log.note(`supervisor ${previous.supervisor.pid} named in ${recordFile} is alive: its DeepSeek Harness is left alone`)
      return
    }
    if (!isCurrentRecord(previous, this.#machine)) {
      this.#log.note(`agent.json is from another computer or an earlier boot (${previous.host}); ignored`)
    } else if (previous.dsh !== null && isAlive(previous.dsh.pid)) {
      const { pid } = previous.dsh
      const launcher = await this.#install().then(
        (found) => found.launcher,
        () => undefined,
      )
      const argv = await commandLineOf(pid)
      if (!(await isSameProcess(previous.dsh))) {
        this.#log.note(`process ${pid} named in agent.json started at another time: it is not the DeepSeek Harness recorded there; left alone`)
      } else if (launcher === undefined || argv === undefined || !isOurDshCommandLine(argv, launcher, startPatchIn(dirname(recordFile)))) {
        this.#log.note(`process ${pid} named in agent.json is not this Fieldbook's DeepSeek Harness; left alone`)
      } else {
        this.#log.note(`stopping DeepSeek Harness (process ${pid}) left running by supervisor ${previous.supervisor.pid}`)
        const how = await stopProcess(pid, this.#options.stopTimeoutMs ?? 10_000)
        this.#log.note(`process ${pid}: ${how}`)
      }
    }
    if (remove) await rm(recordFile, { force: true })
  }

  #dropDsh(): void {
    this.#homeWatch?.close()
    this.#homeWatch = undefined
    this.#prepared = undefined
    this.#checkedPrint = undefined
    this.#gateway?.close()
    this.#gateway = undefined
    this.#activityCache.clear()
    this.#dsh = undefined
    this.#dshIdentity = null
    this.#launchUrl = null
    this.#readyAt = null
    this.#log.flushDsh()
  }

  async #fail(message: string, findings: readonly CheckFinding[]): Promise<void> {
    // The failure's findings say all there is, warnings included.
    this.#warnings = { home: [], running: [] }
    this.#lastError = { message, findings, at: new Date().toISOString() }
    this.#log.note(`not running: ${message}`)
    for (const finding of findings) this.#log.note(`  ${finding.code}: ${finding.message}`)
    await this.#setState('failed')
  }

  /** Change state. agent.json is written first, so that whoever sees the new state can read the record for it. */
  async #setState(state: AgentState): Promise<void> {
    await this.#writeRecord(state)
    this.#state = state
  }

  #writeRecord(state: AgentState = this.#state): Promise<void> {
    this.#recordWrites = this.#recordWrites.then(() => this.#writeRecordNow(state))
    return this.#recordWrites
  }

  async #writeRecordNow(state: AgentState): Promise<void> {
    const record: AgentRecord = {
      version: 1,
      state,
      host: this.#machine.host,
      bootId: this.#machine.bootId,
      dataDir: this.#options.paths.dataDir,
      supervisor: this.#self,
      dsh: this.#dsh === undefined ? null : this.#dshIdentity,
      startedBy: this.#options.startedBy ?? null,
      environment: this.#environment,
      dshVersion: this.#dshVersion,
      nodeVersion: this.#nodeVersion,
      configHash: this.#configHash,
      startedAt: this.#startedAt,
      readyAt: this.#readyAt,
      failure: state === 'failed' ? this.#lastError : null,
      warnings: this.#allWarnings,
    }
    try {
      await writeAgentRecord(this.#files.record, record)
    } catch (error) {
      this.#log.note(`could not write ${this.#files.record}: ${messageOf(error)}`)
    }
  }

  // --- Idle exit ---

  async #checkIdle(): Promise<void> {
    if (this.#stopped || this.#checkingIdle) return
    this.#checkingIdle = true
    try {
      if (await this.#inUse()) {
        this.#idleSince = undefined
        return
      }
      this.#idleSince ??= Date.now()
      if (Date.now() - this.#idleSince >= this.#idleMs) {
        this.#log.note(`no client, no running session and no background job for ${Math.round(this.#idleMs / 1000)} s; stopping`)
        this.#stop('idle')
      }
    } catch (error) {
      this.#idleSince = undefined
      this.#log.note(`could not check whether the agent is in use: ${messageOf(error)}`)
    } finally {
      this.#checkingIdle = false
    }
  }

  /** In use: a lease holds, dsh is on its way up, or dsh has a running session or background job (or cannot say). */
  async #inUse(): Promise<boolean> {
    if ((await liveLeases(this.#files.clientsDir)) > 0) return true
    if (this.#state === 'starting' || this.#state === 'restarting') return true
    if (this.#state !== 'ready') return false
    const activity = await this.#activity()
    return activity === null || activity.sessionsRunning > 0 || activity.jobsRunning > 0
  }

  /**
   * Running sessions and background jobs (countActivity: the sessions' jobs asked for a few at a time, all within a
   * deadline), no older than `maxAgeMs`.
   * @returns the counts, or `null` when dsh is not running or did not say in time.
   */
  async #activity(maxAgeMs = 0): Promise<Activity | null> {
    return this.#gateway === undefined ? null : this.#activityCache.get(maxAgeMs)
  }

  // --- The control socket ---

  #handlers(): Record<string, ControlHandler> {
    return {
      ping: () => ({ supervisorPid: process.pid, state: this.#state, dataDir: this.#options.paths.dataDir }),
      status: async (): Promise<ControlAnswer> => ({ ...(await this.#status()) }),
      signin: () => this.#signIn(),
      stop: async (request) => this.#stopRequest(request),
      'subagent-limit': async (request) => this.#subagentLimitRequest(request),
    }
  }

  /**
   * `subagent-limit {depth, atOnce}`: change the running dsh's subagent limit (settings/update on its subagent row).
   * dsh reads its home's configuration layers again at every settings write, so the home is checked (its files and a
   * fresh dump) just before; if that fails, the write is not made, and dsh is started again through the full check.
   * After the write, the dump and the running dsh are checked again; if that fails, dsh is stopped.
   */
  async #subagentLimitRequest(request: Readonly<Record<string, unknown>>): Promise<ControlAnswer> {
    const depth = request['depth']
    const atOnce = request['atOnce']
    if ((depth !== 0 && depth !== 1) || typeof atOnce !== 'number' || !Number.isSafeInteger(atOnce) || atOnce < 0) {
      throw new ControlRefusal('bad-request', 'A subagent limit is a depth of 0 or 1 and a whole number of subagents at once, 0 or more.')
    }
    return this.#serial(async () => {
      const prepared = this.#prepared
      const gateway = this.#gateway
      if (this.#state !== 'ready' || prepared === undefined || gateway === undefined || this.#halt !== undefined) {
        throw new ControlRefusal('not-ready', `The agent is not ready (${this.#state}).`, { state: this.#state })
      }
      const before = await this.#checkNow(prepared)
      if (!before.result.ok) {
        const message = 'Fieldbook did not change the subagent limit: dsh reads its home again when its settings change, and a privacy check of it failed. The agent is started again through the full check.'
        await this.#haltDsh('restart', message, before.result.findings)
        throw new ControlRefusal('check-failed', message, { findings: before.result.findings })
      }
      let limit: { maxDepth: number; maxActiveSubagents: number } | undefined
      let writeError: unknown
      try {
        limit = await setSubagentLimit(gateway, { depth, atOnce }, { timeoutMs: 15_000 })
      } catch (error) {
        // dsh may have read its layers again even so: the checks after run all the same.
        writeError = error
      }
      const after = await this.#checkNow(prepared)
      const running = after.result.ok
        ? await (this.#options.verifyRunning ?? verifyRunningDsh)(gateway, () => this.#log.tail, { providerBaseUrl: prepared.providerBaseUrl }).catch(
            (error: unknown): CheckResult => ({ ok: false, findings: [{ code: 'check-failed', message: `The check of the running agent could not run: ${messageOf(error)}` }] }),
          )
        : after.result
      if (!running.ok) {
        const message = 'Fieldbook stopped the agent: a privacy check after a change of its settings failed.'
        await this.#haltDsh('failed', message, running.findings)
        throw new ControlRefusal('check-failed', message, { findings: running.findings })
      }
      this.#checkedPrint = after.print
      this.#takeWarnings('home', after.result.findings)
      this.#takeWarnings('running', running.findings)
      if (limit === undefined) throw new ControlRefusal('failed', `DeepSeek Harness did not change the subagent limit: ${messageOf(writeError)}`)
      this.#log.note(`subagent limit set: depth ${limit.maxDepth}, ${limit.maxActiveSubagents} at once`)
      return { maxDepth: limit.maxDepth, maxActiveSubagents: limit.maxActiveSubagents }
    })
  }

  async #status(): Promise<AgentStatus> {
    const activity = this.#state === 'ready' ? await this.#activity(STATUS_ACTIVITY_AGE_MS) : null
    return {
      state: this.#state,
      supervisorPid: process.pid,
      dataDir: this.#options.paths.dataDir,
      dshPid: this.#dsh?.pid ?? null,
      startedBy: this.#options.startedBy ?? null,
      environment: this.#environment,
      versions: { fieldbook: this.#options.appVersion, dsh: this.#dshVersion, node: this.#nodeVersion },
      configHash: this.#configHash,
      startedAt: this.#startedAt,
      readyAt: this.#readyAt,
      sessionsRunning: activity?.sessionsRunning ?? null,
      jobsRunning: activity === null || activity.sessionsRunning > 0 ? null : activity.jobsRunning,
      leases: await liveLeases(this.#files.clientsDir),
      lastError: this.#lastError,
      warnings: this.#allWarnings,
      restarts: this.#restarts,
      idleSince: this.#idleSince === undefined ? null : new Date(this.#idleSince).toISOString(),
    }
  }

  /** `signin`: dsh's sign-in URL, for a client to sign in with. Only while dsh is ready. */
  #signIn(): ControlAnswer {
    if (this.#state !== 'ready' || this.#launchUrl === null) {
      throw new ControlRefusal('not-ready', `The agent is not ready (${this.#state}).`, { state: this.#state })
    }
    return { launchUrl: this.#launchUrl }
  }

  /**
   * `stop {force?, timeoutMs?}`. Without force, running sessions are waited for, up to `timeoutMs` (a minute when
   * left out); if any is still running then, the agent keeps running and the answer says so (`busy`).
   */
  async #stopRequest(request: Readonly<Record<string, unknown>>): Promise<ControlAnswer> {
    const force = request['force'] === true
    const asked = request['timeoutMs']
    const waitMs = Math.min(typeof asked === 'number' && asked >= 0 ? asked : 60_000, this.#options.maxStopWaitMs ?? 10 * 60_000)
    if (!force && this.#state === 'ready') {
      const deadline = Date.now() + waitMs
      for (;;) {
        const activity = await this.#activity()
        const running = activity?.sessionsRunning ?? null
        if (running === 0 || this.#stopped) break
        if (Date.now() >= deadline) {
          throw new ControlRefusal(
            'busy',
            running === null
              ? 'The agent could not tell whether a session is running, so it was not stopped. Stop it with --force to stop it anyway.'
              : `${running === 1 ? 'A session is' : `${running} sessions are`} still running, so the agent was not stopped. Stop it with --force to stop ${running === 1 ? 'it' : 'them'} too.`,
            { sessionsRunning: running },
          )
        }
        await sleep(Math.min(1000, Math.max(0, deadline - Date.now())))
      }
    }
    // After the answer has gone out.
    setImmediate(() => this.#stop('stopped'))
    return { stopping: true }
  }

  // --- Stopping ---

  async #shutdown(): Promise<void> {
    this.#state = 'stopping'
    this.#launchUrl = null
    this.#homeWatch?.close()
    this.#homeWatch = undefined
    this.#gateway?.close()
    this.#gateway = undefined
    const child = this.#dsh
    if (child !== undefined) {
      this.#log.note('stopping DeepSeek Harness')
      const how = await stopChild(child, this.#options.stopTimeoutMs ?? 10_000)
      if (how === 'killed') this.#log.note('DeepSeek Harness did not stop in time and was killed')
      this.#dsh = undefined
    }
    this.#log.flushDsh()
    // Timed leases last until their time or until the agent stops, whichever comes first.
    await removeTimedLeases(this.#files.clientsDir).catch(() => undefined)
    // The record is this supervisor's to remove, and nobody else's; a write still under way finishes first.
    await this.#recordWrites
    const record = await readAgentRecord(this.#files.record).catch(() => undefined)
    if (record?.supervisor.pid === process.pid) await rm(this.#files.record, { force: true })
    // Before the socket goes: a client that finds no answer here then finds no live record either, and starts anew.
    await this.#releaseWhere()
    await this.#control?.close()
    this.#log.note(`supervisor ${process.pid} stopped (${this.#stopReason})`)
  }
}

function failure(message: string): AgentFailure {
  return { message, findings: [], at: new Date().toISOString() }
}

function exitText(code: number | null, signal: NodeJS.Signals | null): string {
  return signal === null ? `exit code ${code ?? '?'}` : `signal ${signal}`
}

function messageOf(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error))
}

/** The finding for a step of the checks that ran out of time. */
function timeoutFinding(error: DeadlineError): CheckFinding {
  return {
    code: 'check-timeout',
    message: `${error.message} The privacy check cannot pass without it, so dsh does not run. A file system that does not answer, or a very busy computer, can cause this: start the agent again, and run \`fieldbook doctor\` if it happens again.`,
  }
}

/** The finding for a step of the checks that failed: ran out of time, or could not be made (`what`, and why). */
function stepFinding(error: unknown, what: string): CheckFinding {
  return error instanceof DeadlineError ? timeoutFinding(error) : { code: 'check-failed', message: `${what}: ${messageOf(error)}` }
}

/**
 * The check of dsh's profile list (checkProfileBundles), read as a plain file of at most PROFILE_FILE_LIMIT bytes,
 * not a link: none when there is none yet (dsh makes it at its first start).
 */
async function profileBundleFindings(file: string): Promise<CheckFinding[]> {
  let manifest: Buffer | undefined
  try {
    manifest = await readPlainFile(file, { maxBytes: PROFILE_FILE_LIMIT })
  } catch (error) {
    if (!(error instanceof NotPlainFileError)) throw error
    return [
      {
        code: 'profile-unreadable',
        message: `${error.message} dsh writes its profile list there as a small plain file, and Fieldbook checks no other kind, so it cannot tell which bundles dsh would load. Delete it (dsh writes it again, with its own bundles and no packages, at its next start), then run \`fieldbook doctor\`.`,
      },
    ]
  }
  return manifest === undefined ? [] : [...checkProfileBundles(manifest.toString('utf8')).findings]
}

function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

/** The version a `node` prints, without its "v"; `unknown` when it cannot be run. */
function nodeVersionOf(nodePath: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(nodePath, ['--version'], { timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      resolve(error === null ? stdout.trim().replace(/^v/, '') : 'unknown')
    })
  })
}
