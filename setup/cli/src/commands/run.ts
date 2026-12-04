// fieldbook run "task": one session in a folder, through the shared agent, printed to the terminal.
//
// The answer's text goes to stdout as it is written; each tool call is one line on stderr; each approval is a y/N
// question on the terminal, with the call in full and never cut (denied, with a note, when there is no terminal to ask
// on). Whatever is printed that came from the agent (the model's text, tool calls and their arguments, reasons, error
// messages) has its control characters and the marks that change the direction of text written out, as `\x1b` or
// `\u202e`: nothing printed can move the cursor, clear the screen, set the window's title or reorder what is shown.
//
// The run follows the session until it is idle with nothing running. A background command the agent started, or a
// subagent, goes on after the turn that started it, and wakes the session with a new turn when it finishes: that turn
// is printed too, and its approvals, and the subagent's, are asked. Ctrl-C, SIGTERM and SIGHUP (the terminal closed)
// stop the turn that is running, and the run ends once it has stopped; a second one ends the run at once, and so does
// the first when no turn is running (what the session started keeps running in the agent). The exit code says how the
// last turn ended.
//
// With "Ask per site", the first time a command of the session (or of a subagent of it) reaches a site through
// Fieldbook's proxy, the supervisor asks; the question comes here as another y/N, "Allow registry.npmjs.org for this
// session?", in the same queue as approvals. Without a terminal it is denied, with a note. Following the questions is
// also what tells the supervisor someone is there to ask.
import { existsSync, realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import {
  cancelTurn,
  CHAT_PRESET_ID,
  checkSessionFolder,
  createSession,
  DEFAULT_PRESET_ID,
  findOrStartAgent,
  followSession,
  GatewayClient,
  GatewayError,
  listJobs,
  listSessions,
  answerNetworkQuestion,
  loadConfig,
  rebindingWords,
  promptSession,
  watchNetworkQuestions,
  selectModel,
  sessionEvents,
  toolCallOf,
  turnEndOf,
} from '@fieldbook/shared'
import type {
  AgentConnection,
  ApprovalInteraction,
  EventChannel,
  FollowFrame,
  GatewayStream,
  Interaction,
  NetworkQuestion,
  SessionAddress,
  SessionEvent,
  SessionSummary,
  ToolCall,
  TurnEnd,
} from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { describeAgentError, EXIT, exitCodeFor, pathsOf, supervisorCommand } from '../context.ts'
import type { Io } from '../context.ts'
import { processSignals } from '../signals.ts'
import type { Signals, StopSignal } from '../signals.ts'

export interface RunOptions {
  readonly task: string
  readonly cwd: string
  readonly think: boolean
  readonly chat: boolean
}

/** What a run uses besides its Io: the process's own, unless a test stands in for them. */
export interface RunDeps {
  /** Where Ctrl-C, SIGTERM and SIGHUP come from. */
  readonly signals?: Signals
  /** Where an approval is asked and answered: process.stderr and process.stdin. */
  readonly terminal?: Terminal
  readonly timing?: Partial<RunTiming>
  /** The network proxy's questions: followed and answered through the supervisor's control socket, by default. */
  readonly sites?: SiteQuestions
}

/** How a run follows the proxy's questions and answers them. */
export interface SiteQuestions {
  /** Follow the questions waiting, each time they change. @returns a function that stops following. */
  watch(onQuestions: (questions: readonly NetworkQuestion[]) => void, counts: boolean): () => void
  /** With `once`, a no refuses only the connections waiting, and keeps nothing: the site is asked about next time. */
  answer(id: string, allow: boolean, once?: boolean): Promise<unknown>
}

export interface Terminal {
  readonly input: NodeJS.ReadableStream
  readonly output: NodeJS.WritableStream
}

export interface RunTiming {
  /** How often the session, its subagents and their background commands are looked at, once a turn has ended. */
  readonly pollMs: number
  /**
   * How long everything must stay idle before the run ends, once something the session started has run past a turn:
   * the turn that a finished command or subagent starts comes a moment after it finishes.
   */
  readonly quietMs: number
  /** How long SIGTERM and SIGHUP wait for the turn they stop to end, before the run ends anyway. */
  readonly stopWaitMs: number
}

const TIMING: RunTiming = { pollMs: 1000, quietMs: 3000, stopWaitMs: 15_000 }

export async function runCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['think', 'chat'], ['cwd'])
  const task = args.words.join(' ').trim()
  if (task === '') throw new UsageError('Say what to do: fieldbook run "add a test for parse()".')
  return run({ task, cwd: resolve(io.cwd, args.values.get('cwd') ?? '.'), think: args.flags.has('think'), chat: args.flags.has('chat') }, io)
}

export async function run(options: RunOptions, io: Io, deps: RunDeps = {}): Promise<number> {
  const paths = pathsOf(io)
  const config = await loadConfig(paths.configJson)
  if (config === undefined) {
    io.err('Fieldbook is not set up on this computer yet: run fieldbook setup.\n')
    return EXIT.notSetUp
  }
  if (!existsSync(options.cwd) || !statSync(options.cwd).isDirectory()) {
    io.err(`${visible(options.cwd)} is not a folder.\n`)
    return EXIT.usage
  }
  // The folder as the sandbox will see it, links resolved: that is the folder commands may write in.
  const folder = realpathSync(options.cwd)
  const verdict = checkSessionFolder(folder, paths, io.env)
  if (!verdict.ok) {
    io.err(`${visible(verdict.message)}\n`)
    return EXIT.failed
  }

  let agent: AgentConnection
  try {
    agent = await findOrStartAgent(paths, { supervisor: supervisorCommand(io), client: 'cli' })
  } catch (error) {
    io.err(`${describeAgentError(error)}\n`)
    return exitCodeFor(error)
  }
  try {
    const sites: SiteQuestions = deps.sites ?? {
      watch: (onQuestions, counts) => watchNetworkQuestions(paths, { onQuestions, counts }),
      answer: (id, allow, once) => answerNetworkQuestion(paths, id, allow, { once: once === true }),
    }
    return await followRun(agent.launchUrl, { ...options, cwd: folder }, config.model.id, io, { ...deps, sites })
  } finally {
    await agent.dispose()
  }
}

/** Sign in, start the session, send the task, and follow the session until it is done. @returns the exit code. */
export async function followRun(launchUrl: string, options: RunOptions, model: string, io: Io, deps: RunDeps = {}): Promise<number> {
  const session = new RunSession(io, deps)
  try {
    return await session.run(launchUrl, options, model)
  } finally {
    session.close()
  }
}

/** How a run ends, before it is an exit code. */
type Ending =
  /** The session is idle with nothing running: the last turn's end decides. */
  | { readonly kind: 'done' }
  /** A stop signal stopped the turn, which has ended, or was given up on. */
  | { readonly kind: 'stopped' }
  | { readonly kind: 'lost'; readonly error: GatewayError }
  /** Left at once: before the prompt, at a second signal, or with no turn to stop. */
  | { readonly kind: 'left' }

/** The user messages that wake the session, by where they come from, and the note each gets. */
const WAKE_NOTES: Readonly<Record<string, string>> = {
  'tool-jobs': 'A background command the agent started has finished.',
  'subagent-settled': 'A subagent has finished.',
}

class RunSession {
  readonly #io: Io
  readonly #signals: Signals
  readonly #terminal: Terminal
  readonly #timing: RunTiming
  /** Aborted when the run is over: stops the polling. */
  readonly #over = new AbortController()
  #gw: GatewayClient | undefined
  #events: EventChannel | undefined
  #follow: GatewayStream | undefined
  #sessionId: string | undefined
  /** The session and its subagents' sessions, each with the session it was started from. */
  readonly #tree = new Map<string, string | undefined>()
  /** The session's tool calls, by call ID, for the approvals that name them. */
  readonly #calls = new Map<string, ToolCall>()
  /** The session's background commands that have started and not settled, by job ID. */
  readonly #jobs = new Set<string>()
  #settle: (ending: Ending) => void = () => undefined
  #settled = false
  readonly #ending: Promise<Ending>
  /** The prompt has gone out. */
  #prompted = false
  /** A turn of the session is running: from the prompt or a turn/start to its turn/end. */
  #turnRunning = false
  #lastEnd: TurnEnd | undefined
  /** Something the session started has run past a turn: from then on the run waits `quietMs` for the turn it starts. */
  #wakeable = false
  #quietSince: number | undefined
  #lastActivity = Date.now()
  #checking = false
  #failedChecks = 0
  /** The signal that is stopping the turn. */
  #stopping: StopSignal | undefined
  #leaving = false
  /** The terminal is gone (SIGHUP): nothing more is written to it. */
  #hungUp = false
  /** Whether the last text written to stdout ended a line. */
  #atLineStart = true
  /** Approvals waiting to be asked, one at a time. */
  readonly #questions: (() => Promise<void>)[] = []
  #asking = false
  /** Requests that need no answer from here any more (another client answered, or they ended) before they were asked. */
  readonly #withdrawn = new Set<string>()
  /** The approval being asked now, and how to stop asking it: with `elsewhere` (no longer asked) or `stopping`. */
  #current: { eventId: string; stop: AbortController } | undefined
  #stopListening: () => void = () => undefined
  /** Stops following the proxy's questions. */
  #stopSites: () => void = () => undefined
  /** The proxy's questions already queued or asked, and those still waiting at the supervisor. */
  readonly #sitesSeen = new Set<string>()
  #sitesWaiting = new Set<string>()
  /** The proxy's question being asked now, and how to stop asking it. */
  #currentSite: { id: string; stop: AbortController } | undefined
  readonly #sites: SiteQuestions | undefined

  constructor(io: Io, deps: RunDeps) {
    this.#io = io
    this.#signals = deps.signals ?? processSignals
    this.#terminal = deps.terminal ?? { input: process.stdin, output: process.stderr }
    this.#timing = { ...TIMING, ...deps.timing }
    this.#sites = deps.sites
    this.#ending = new Promise((resolve) => {
      this.#settle = resolve
    })
  }

  async run(launchUrl: string, options: RunOptions, model: string): Promise<number> {
    this.#stopListening = this.#signals.on((signal) => this.#interrupt(signal))
    const gw = await GatewayClient.signIn(launchUrl)
    this.#gw = gw
    gw.onDisconnect((error) => this.#finish({ kind: 'lost', error }))
    this.#events = await gw.openEvents({
      onInteraction: (interaction, channel) => this.#interaction(interaction, channel),
      onCancel: (eventId) => {
        if (this.#current?.eventId === eventId) this.#current.stop.abort('elsewhere')
        else this.#withdrawn.add(eventId)
      },
    })
    if (this.#leaving) return EXIT.cancelled
    const { sessionId } = await createSession(gw, { cwd: options.cwd, agentPreset: options.chat ? CHAT_PRESET_ID : DEFAULT_PRESET_ID })
    if (this.#leaving) return EXIT.cancelled
    this.#sessionId = sessionId
    this.#tree.set(sessionId, undefined)
    // Without a terminal, this run cannot answer: it follows the questions without counting as someone there to ask.
    if (this.#sites !== undefined) this.#stopSites = this.#sites.watch((questions) => this.#siteQuestions(questions), this.#io.interactive)
    if (options.think) await selectModel(gw, { sessionId, model, thinking: true })
    let opened: () => void = () => undefined
    const snapshot = new Promise<void>((resolve) => {
      opened = resolve
    })
    this.#follow = await followSession(gw, sessionId, {
      onFrame: (frame) => {
        if (frame.type === 'snapshot') opened()
        this.#frame(frame)
      },
      onError: (error) => this.#finish({ kind: 'lost', error }),
    })
    await Promise.race([snapshot, this.#ending])
    // Left, or lost, before the prompt went out: there is no turn to stop.
    if (this.#settled) return this.#exitCode(await this.#ending)
    this.#prompted = true
    this.#turnRunning = true
    await promptSession(gw, { sessionId, content: options.task })
    void this.#watch()
    const ending = await this.#ending
    this.#endLine()
    return this.#exitCode(ending)
  }

  close(): void {
    this.#stopListening()
    this.#stopSites()
    this.#currentSite?.stop.abort('stopping')
    this.#settled = true
    this.#over.abort()
    this.#current?.stop.abort('stopping')
    this.#follow?.close()
    this.#events?.close()
    this.#gw?.close()
  }

  #finish(ending: Ending): void {
    if (this.#settled) return
    this.#settled = true
    this.#over.abort()
    this.#settle(ending)
  }

  // --- What the session does ---

  #frame(frame: FollowFrame): void {
    this.#lastActivity = Date.now()
    if (frame.type === 'assistant-stream' && frame.frame.type === 'chunk' && frame.frame.chunk.type === 'text-delta') {
      this.#text(frame.frame.chunk.text)
      return
    }
    if (frame.type !== 'event') return
    const event = frame.event
    const call = toolCallOf(event)
    if (call !== undefined) {
      if (call.callId !== undefined) this.#calls.set(call.callId, call)
      this.#note(`→ ${describeToolCall(call)}`)
      return
    }
    const end = turnEndOf(event)
    if (end !== undefined) {
      this.#turnEnded(end)
      return
    }
    switch (event.type) {
      case 'turn/start':
        this.#turnRunning = true
        // Stopped before the turn had started: stop it now that it has.
        if (this.#stopping !== undefined && this.#gw !== undefined && this.#sessionId !== undefined) void cancelTurn(this.#gw, this.#sessionId).catch(() => this.#leave())
        return
      case 'job/registered':
      case 'job/settled': {
        const job = isRecord(event.data) ? event.data['jobId'] : undefined
        if (typeof job !== 'string') return
        if (event.type === 'job/registered') this.#jobs.add(job)
        else this.#jobs.delete(job)
        return
      }
      case 'user/message': {
        const wake = WAKE_NOTES[sourceOf(event) ?? '']
        if (wake !== undefined) this.#note(wake)
        return
      }
    }
  }

  #text(text: string): void {
    if (text === '') return
    const shown = visible(text)
    this.#out(shown)
    this.#atLineStart = shown.endsWith('\n')
  }

  #turnEnded(end: TurnEnd): void {
    this.#turnRunning = false
    this.#lastEnd = end
    this.#endLine()
    // A turn that did not finish says so now; the exit code is the last turn's.
    const said = endNote(end)
    if (said !== undefined && !(this.#stopping !== undefined && end.kind === 'aborted')) this.#note(said)
    if (this.#stopping !== undefined) {
      this.#finish({ kind: 'stopped' })
      return
    }
    // A background command still running wakes the session when it finishes.
    if (this.#jobs.size > 0) this.#wakeable = true
    void this.#check()
  }

  /** Every pollMs, until the run is over: whether the session and what it started are idle. */
  async #watch(): Promise<void> {
    while (!this.#settled) {
      try {
        await delay(this.#timing.pollMs, undefined, { signal: this.#over.signal })
      } catch {
        return
      }
      await this.#check()
    }
  }

  /**
   * Ends the run when no turn of the session runs, its background commands have all finished and its subagents are
   * idle: at once when nothing it started ever ran past a turn, otherwise once that has lasted `quietMs`, so that the
   * turn a finished command or subagent starts is followed too.
   */
  async #check(): Promise<void> {
    if (this.#settled || this.#checking || this.#stopping !== undefined || !this.#prompted) return
    if (this.#turnRunning) {
      this.#quietSince = undefined
      return
    }
    this.#checking = true
    try {
      const busy = await this.#busy()
      this.#failedChecks = 0
      if (this.#settled || this.#stopping !== undefined) return
      if (busy || this.#turnRunning) {
        this.#quietSince = undefined
        return
      }
      if (!this.#wakeable) {
        this.#finish({ kind: 'done' })
        return
      }
      const now = Date.now()
      this.#quietSince ??= now
      if (now - Math.max(this.#quietSince, this.#lastActivity) >= this.#timing.quietMs) this.#finish({ kind: 'done' })
    } catch (error) {
      // dsh did not say: ask again at the next poll, and give up after a few.
      this.#failedChecks += 1
      if (this.#failedChecks >= 5) this.#finish({ kind: 'lost', error: asGatewayError(error) })
    } finally {
      this.#checking = false
    }
  }

  /**
   * Whether anything of the session's is running: a subagent's turn, a background command, or, once something could
   * wake it, the session itself (a turn whose turn/start has not come yet). Without anything that could wake it, the
   * session's own flag can only lag behind its turn/end, and is not waited for.
   */
  async #busy(): Promise<boolean> {
    const gw = this.#gw
    if (gw === undefined) return false
    const sessions = await listSessions(gw, { timeoutMs: 10_000 })
    this.#learn(sessions)
    const ours = sessions.filter((session) => this.#tree.has(session.sessionId))
    const running = new Set<string>()
    for (const session of ours.filter((candidate) => candidate.agentAvailable)) {
      for (const job of await listJobs(gw, session.sessionId, { timeoutMs: 10_000 })) {
        if (job.owner === session.sessionId && (job.status === 'running' || job.status === 'stopping')) running.add(job.id)
      }
    }
    // The log's account of the session's commands, put right by dsh's, unless a turn has started meanwhile (and may have
    // started a command the answer does not show yet).
    if (!this.#turnRunning) for (const job of this.#jobs) if (!running.has(job)) this.#jobs.delete(job)
    const subagents = ours.some((session) => session.running && session.sessionId !== this.#sessionId)
    if (subagents || running.size > 0) this.#wakeable = true
    return subagents || running.size > 0 || (this.#wakeable && ours.some((session) => session.running))
  }

  /** Take in the subagents' sessions: those started from the session, or from one of them. */
  #learn(sessions: readonly SessionSummary[]): void {
    for (let added = true; added; ) {
      added = false
      for (const session of sessions) {
        if (this.#tree.has(session.sessionId) || session.parentSessionId === undefined || !this.#tree.has(session.parentSessionId)) continue
        this.#tree.set(session.sessionId, session.parentSessionId)
        // A subagent wakes the session when it finishes.
        this.#wakeable = true
        added = true
      }
    }
  }

  /**
   * Whether a session is this run's: the session, or a subagent of it. Others are other windows' to answer. A
   * subagent's session that the list does not show yet is looked for once more, a moment later.
   */
  async #isOurs(sessionId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.#tree.has(sessionId)) return true
      if (this.#gw === undefined || this.#settled) return false
      try {
        if (attempt > 0) await delay(500, undefined, { signal: this.#over.signal })
        this.#learn(await listSessions(this.#gw, { timeoutMs: 10_000 }))
      } catch {
        return false
      }
    }
    return this.#tree.has(sessionId)
  }

  // --- Approvals and questions ---

  #interaction(interaction: Interaction, channel: EventChannel): void {
    this.#questions.push(async () => {
      if (this.#withdrawn.delete(interaction.eventId) || this.#settled) return
      if (!(await this.#isOurs(interaction.sessionId))) return
      if (this.#withdrawn.delete(interaction.eventId) || this.#settled) return
      if (interaction.kind !== 'approval') {
        this.#note('The agent asked a question, which fieldbook run cannot answer; it carries on without one.')
        await channel
          .decline(interaction.eventId, 'The person is using fieldbook run, which cannot answer questions. Carry on without the answer, and say what you assumed.')
          .catch(() => undefined)
        return
      }
      await this.#approval(interaction, channel)
    })
    void this.#askNext()
  }

  async #approval(interaction: ApprovalInteraction, channel: EventChannel): Promise<void> {
    const subagent = interaction.sessionId !== this.#sessionId
    if (!this.#io.interactive) {
      this.#note(deniedNote(interaction, subagent))
      await channel.answerApproval(interaction.eventId, 'rejected').catch(() => undefined)
      return
    }
    // The turn is being stopped: dsh withdraws the request with it.
    if (this.#stopping !== undefined) return
    const call = await this.#callOf(interaction)
    if (this.#withdrawn.delete(interaction.eventId) || this.#settled || this.#stopping !== undefined) return
    const stop = new AbortController()
    this.#current = { eventId: interaction.eventId, stop }
    if (this.#io.sharedTerminal) this.#endLine()
    const allowed = await askYesNo(approvalQuestion(interaction, call, subagent), stop.signal, this.#terminal, () => this.#interrupt('SIGINT'))
    this.#current = undefined
    if (allowed === undefined) {
      // Stopped: no longer asked, or the turn is being stopped, which its own note says.
      if (stop.signal.reason === 'elsewhere') this.#note('(answered elsewhere, or withdrawn)')
      return
    }
    await channel.answerApproval(interaction.eventId, allowed ? 'allowed-once' : 'rejected').catch(() => undefined)
  }

  /**
   * The tool call an approval is about: from the session's follow, or else (a subagent's call, or one the follow has
   * not brought yet) from the newest events of the session that asks.
   */
  async #callOf(interaction: ApprovalInteraction): Promise<ToolCall | undefined> {
    const { callId, sessionId } = interaction
    if (callId === undefined) return undefined
    const known = sessionId === this.#sessionId ? this.#calls.get(callId) : undefined
    if (known !== undefined || this.#gw === undefined) return known
    const parent = this.#tree.get(sessionId)
    const address: SessionAddress =
      parent === undefined ? { kind: 'session', sessionId } : { kind: 'subagent', parentSessionId: parent, childSessionId: sessionId, mode: 'unknown' }
    try {
      const page = await sessionEvents(this.#gw, address, { maxMessages: 20 }, { timeoutMs: 10_000 })
      return page.events.map(toolCallOf).findLast((call) => call?.callId === callId)
    } catch {
      return undefined
    }
  }

  // --- The network proxy's questions ---

  /** The questions waiting at the supervisor: those of this session (its subagents' come as its own) are asked here. */
  #siteQuestions(questions: readonly NetworkQuestion[]): void {
    this.#sitesWaiting = new Set(questions.map((question) => question.id))
    // One no longer waiting (answered elsewhere, or over) is no longer asked.
    if (this.#currentSite !== undefined && !this.#sitesWaiting.has(this.#currentSite.id)) this.#currentSite.stop.abort('elsewhere')
    for (const question of questions) {
      if (question.sessionId !== this.#sessionId || this.#sitesSeen.has(question.id)) continue
      this.#sitesSeen.add(question.id)
      this.#questions.push(() => this.#site(question))
    }
    void this.#askNext()
  }

  async #site(question: NetworkQuestion): Promise<void> {
    if (this.#settled || !this.#sitesWaiting.has(question.id) || this.#sites === undefined) return
    const subagent = question.askingSessionId !== question.sessionId
    if (!this.#io.interactive) {
      // Refused this once, not denied for the session; and only when no window follows the questions, which is
      // then left to answer.
      const outcome = await this.#sites.answer(question.id, false, true).catch(() => undefined)
      this.#note(outcome === 'waiting' ? siteLeftNote(question, subagent) : siteDeniedNote(question, subagent))
      return
    }
    const stop = new AbortController()
    this.#currentSite = { id: question.id, stop }
    if (this.#io.sharedTerminal) this.#endLine()
    const allowed = await askYesNo(siteQuestion(question, subagent), stop.signal, this.#terminal, () => this.#interrupt('SIGINT'))
    this.#currentSite = undefined
    if (allowed === undefined) {
      if (stop.signal.reason === 'elsewhere') this.#note('(answered elsewhere, or no longer waiting)')
      return
    }
    await this.#sites.answer(question.id, allowed).catch(() => this.#note('Fieldbook could not give the agent that answer: the command was not let through.'))
  }

  async #askNext(): Promise<void> {
    if (this.#asking) return
    this.#asking = true
    try {
      for (let next = this.#questions.shift(); next !== undefined; next = this.#questions.shift()) await next()
    } finally {
      this.#asking = false
    }
  }

  /** Stop asking the question that is open, if any (readline ends its line): the run is stopping or ending. */
  #stopAsking(): void {
    this.#currentSite?.stop.abort('stopping')
    this.#currentSite = undefined
    if (this.#current === undefined) return
    this.#current.stop.abort('stopping')
    this.#current = undefined
  }

  // --- Stopping ---

  /**
   * Ctrl-C, SIGTERM or SIGHUP. While a turn runs, the first stops it, and the run ends when it has (SIGTERM and SIGHUP
   * wait `stopWaitMs` for that at most). Before the prompt, at a second signal, or when no turn runs, the run ends at
   * once.
   */
  #interrupt(signal: StopSignal): void {
    if (signal === 'SIGHUP') this.#hungUp = true
    if (this.#settled) return
    if (!this.#prompted || this.#gw === undefined || this.#sessionId === undefined || this.#stopping !== undefined) {
      this.#leave()
      return
    }
    if (!this.#turnRunning) {
      this.#stopAsking()
      if (this.#wakeable) {
        this.#note('Fieldbook stops following the session. What it started keeps running in the agent, and the session carries on when it finishes: fieldbook web shows it.')
      }
      this.#leave()
      return
    }
    this.#stopping = signal
    // The question is left unanswered: the turn it belongs to is being stopped, and dsh withdraws it.
    this.#stopAsking()
    this.#note(signal === 'SIGINT' ? 'Stopping the turn… (Ctrl-C again to leave without waiting)' : `Stopping the turn (${signal})…`)
    void cancelTurn(this.#gw, this.#sessionId).catch(() => this.#leave())
    if (signal !== 'SIGINT') setTimeout(() => this.#leave(), this.#timing.stopWaitMs).unref()
  }

  #leave(): void {
    this.#leaving = true
    this.#stopAsking()
    this.#finish({ kind: 'left' })
  }

  #exitCode(ending: Ending): number {
    switch (ending.kind) {
      case 'left':
        return EXIT.cancelled
      case 'lost':
        this.#note(`The connection to the agent was lost (${visible(ending.error.message)}). The turn may still be running: fieldbook web shows it.`)
        return EXIT.failed
      case 'stopped':
        // A turn that ended otherwise before the stop reached it ended as it did.
        return this.#lastEnd === undefined || this.#lastEnd.kind === 'aborted' ? EXIT.cancelled : codeOfEnd(this.#lastEnd)
      case 'done':
        return this.#lastEnd === undefined ? EXIT.failed : codeOfEnd(this.#lastEnd)
    }
  }

  // --- Output ---

  #out(text: string): void {
    if (!this.#hungUp) this.#io.out(text)
  }

  /** Ends the line the answer's text left open on stdout. */
  #endLine(): void {
    if (this.#atLineStart) return
    this.#out('\n')
    this.#atLineStart = true
  }

  /** A line on stderr, starting a new line on the terminal when the answer's text left one open. */
  #note(line: string): void {
    if (this.#hungUp) return
    if (this.#io.sharedTerminal) this.#endLine()
    this.#io.err(`${line}\n`)
  }
}

// --- What is printed ---

/**
 * Control characters but the newline and the tab, and the marks that change the direction of text: a terminal acts on
 * them rather than show them (moving the cursor, clearing the screen, setting the title, reordering the text).
 */
// eslint-disable-next-line no-control-regex -- these are the characters to find
const UNSHOWABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** Text as a terminal can show it: each character a terminal would act on written out, as `\x1b` or `\u202e`. */
export function visible(text: string): string {
  return text.replace(UNSHOWABLE, (char) => {
    const code = char.charCodeAt(0)
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`
  })
}

/** One line for a tool call: the tool, and the argument that says most about it, cut to 120 characters; shown. */
export function describeToolCall(call: ToolCall): string {
  const args = parsed(call.arguments)
  const name = visible(oneLine(call.name, 60))
  if (isRecord(args)) {
    for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']) {
      const value = args[key]
      if (typeof value === 'string' && value !== '') return `${name}: ${visible(oneLine(value, 120))}`
    }
  }
  return call.arguments.trim() === '' || call.arguments.trim() === '{}' ? name : `${name} ${visible(oneLine(call.arguments, 120))}`
}

/** Text on one line, each run of white space one space, cut to `max` characters with "..." at the end. */
function oneLine(text: string, max: number): string {
  const flat = [...text.replace(/\s+/g, ' ').trim()]
  return flat.length <= max ? flat.join('') : `${flat.slice(0, max - 3).join('')}...`
}

/** dsh's reason for the approval of a sandbox escalation: the mode asked for, then the model's justification. */
const ESCALATION = /^escalate sandbox to ([^:\s]+): ([\s\S]*)$/

/**
 * The y/N question for an approval: what asks for what, the call in full (never cut), and the reason it gives,
 * labelled as the agent's words.
 */
export function approvalQuestion(interaction: ApprovalInteraction, call: ToolCall | undefined, subagent = false): string {
  const mode = ESCALATION.exec(interaction.reason ?? '')?.[1]
  const who = subagent ? `A subagent's ${visible(interaction.toolName)}` : visible(interaction.toolName)
  const asks =
    mode === 'danger-full-access'
      ? `${who} asks to run outside the sandbox, where it could change any of your files and use the network:`
      : mode === undefined
        ? `${who} asks for your approval:`
        : `${who} asks for ${visible(mode)} access:`
  return [asks, ...callLines(call).map((line) => `  ${line}`), `The agent says: ${agentSays(interaction)}`, 'Allow this once? [y/N] '].join('\n')
}

/** The question for a site a command reaches through Fieldbook's proxy, as asked on the terminal. */
export function siteQuestion(question: NetworkQuestion, subagent = false): string {
  const label = visible(question.label)
  return [
    `${subagent ? 'A command of a subagent' : 'A command'} wants to reach ${label} through Fieldbook's proxy.`,
    ...(question.lan
      ? [
          question.allowedAsInternet
            ? visible(rebindingWords(question))
            : `It is on your local network (${question.addresses.map(visible).join(', ')}). Allow it only if you know this computer.`,
        ]
      : []),
    ...(question.lookedUp ? [] : ['Fieldbook looks the name up only once you allow it, and checks where it leads then.']),
    "Once a site is allowed, this session's commands can send it anything they can read, your files included, until the session ends.",
    `Allow ${label} for this session? [y/N] `,
  ].join('\n')
}

/** The note for a site left to a Fieldbook window to answer, there being no terminal to ask on here. */
export function siteLeftNote(question: NetworkQuestion, subagent = false): string {
  return `${subagent ? 'A command of a subagent' : 'A command'} asked to reach ${visible(question.label)} through Fieldbook's proxy: a Fieldbook window is open to answer it.`
}

/** The note for a site refused because there is no terminal to ask on. */
export function siteDeniedNote(question: NetworkQuestion, subagent = false): string {
  return `Denied: ${subagent ? 'a command of a subagent' : 'a command'} asked to reach ${visible(question.label)} through Fieldbook's proxy. There is no terminal to ask on, so it was refused this once; run fieldbook run in a terminal to answer such requests.`
}

/** The note for an approval refused because there is no terminal to ask on. */
export function deniedNote(interaction: ApprovalInteraction, subagent = false): string {
  const mode = ESCALATION.exec(interaction.reason ?? '')?.[1]
  const who = subagent ? `a subagent's ${visible(interaction.toolName)}` : visible(interaction.toolName)
  const asked = mode === 'danger-full-access' ? 'asked to run outside the sandbox' : mode === undefined ? 'asked for approval' : `asked for ${visible(mode)} access`
  return `Denied: ${who} ${asked} (the agent says: ${agentSays(interaction)}). There is no terminal to ask on; run fieldbook run in a terminal to answer such requests.`
}

/** The reason an approval gives, as shown: for an escalation, the model's justification alone. */
function agentSays(interaction: ApprovalInteraction): string {
  const reason = ESCALATION.exec(interaction.reason ?? '')?.[2] ?? interaction.displayReason ?? interaction.reason ?? ''
  return reason.trim() === '' ? '(nothing)' : visible(reason).split('\n').join('\n  ')
}

/** What a call would run, in full: a command as written (and where, and whether in the background), or its arguments. */
function callLines(call: ToolCall | undefined): string[] {
  if (call === undefined) return ['(Fieldbook could not find what it would run: say no unless you know.)']
  const args = parsed(call.arguments)
  if (isRecord(args) && typeof args['command'] === 'string') {
    const workdir = args['workdir']
    return [
      ...visible(args['command']).split('\n'),
      ...(typeof workdir === 'string' && workdir !== '' ? [`(in ${visible(workdir)})`] : []),
      ...(args['run_in_background'] === true ? ['(in the background)'] : []),
    ]
  }
  return visible(args === undefined ? call.arguments : JSON.stringify(args, null, 2)).split('\n')
}

/** What a turn's end says, when it did not simply finish. */
function endNote(end: TurnEnd): string | undefined {
  switch (end.kind) {
    case 'completed':
      return undefined
    case 'max-tokens':
      return 'The answer reached its length limit.'
    case 'aborted':
      return 'The turn was stopped.'
    case 'error':
      return `The turn ended in an error: ${visible(end.message ?? 'no message')}${end.code === undefined ? '' : ` (${visible(end.code)})`}`
    default:
      return `The turn ended without finishing (${visible(end.kind)}).`
  }
}

/** The exit code of a turn's end. */
function codeOfEnd(end: TurnEnd): number {
  return end.kind === 'completed' || end.kind === 'max-tokens' ? EXIT.ok : EXIT.failed
}

/**
 * Ask on the terminal: the question's lines are written as they are, and only its last line is readline's prompt,
 * which it draws again as the answer is typed.
 * @returns the answer, or `undefined` when the signal stopped the question.
 */
async function askYesNo(question: string, signal: AbortSignal, terminal: Terminal, onInterrupt: () => void): Promise<boolean | undefined> {
  const cut = question.lastIndexOf('\n') + 1
  terminal.output.write(question.slice(0, cut))
  const prompt = createInterface({ input: terminal.input, output: terminal.output })
  // On a terminal, readline takes Ctrl-C itself: it stops the turn, as anywhere else.
  prompt.on('SIGINT', onInterrupt)
  try {
    const answer = await prompt.question(question.slice(cut), { signal })
    return /^\s*y(es)?\s*$/i.test(answer)
  } catch {
    if (signal.aborted) return undefined
    // The terminal's input ended (Ctrl-D): no.
    terminal.output.write('\n')
    return false
  } finally {
    prompt.close()
  }
}

function sourceOf(event: SessionEvent): string | undefined {
  const data = event.data
  if (!isRecord(data)) return undefined
  const source = data['source']
  return isRecord(source) && typeof source['kind'] === 'string' ? source['kind'] : undefined
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asGatewayError(error: unknown): GatewayError {
  return error instanceof GatewayError ? error : new GatewayError('client/unreachable', error instanceof Error ? error.message : String(error))
}
