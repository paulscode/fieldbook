// fieldbook run "task": one session in a folder, through the shared agent, printed to the terminal.
//
// The answer's text goes to stdout as it is written; each tool call is one line on stderr; each approval is a y/N
// question on the terminal (denied, with a note, when there is no terminal to ask on). Ctrl-C cancels the turn. The
// exit code says how the turn ended.
import { existsSync, realpathSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { resolve } from 'node:path'
import {
  cancelTurn,
  CHAT_PRESET_ID,
  createSession,
  DEFAULT_PRESET_ID,
  findOrStartAgent,
  followSession,
  GatewayClient,
  loadConfig,
  promptSession,
  selectModel,
  toolCallOf,
  turnEndOf,
} from '@fieldbook/shared'
import type { AgentConnection, EventChannel, FollowFrame, GatewayError, GatewayStream, Interaction, ToolCall, TurnEnd } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { describeAgentError, EXIT, exitCodeFor, pathsOf, supervisorCommand } from '../context.ts'
import type { Io } from '../context.ts'
import { checkSessionFolder } from '../session-folder.ts'

export interface RunOptions {
  readonly task: string
  readonly cwd: string
  readonly think: boolean
  readonly chat: boolean
}

export async function runCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['think', 'chat'], ['cwd'])
  const task = args.words.join(' ').trim()
  if (task === '') throw new UsageError('Say what to do: fieldbook run "add a test for parse()".')
  return run({ task, cwd: resolve(io.cwd, args.values.get('cwd') ?? '.'), think: args.flags.has('think'), chat: args.flags.has('chat') }, io)
}

/** How a run ends, before it is an exit code. */
type Ending = { readonly kind: 'turn'; readonly end: TurnEnd } | { readonly kind: 'lost'; readonly error: GatewayError } | { readonly kind: 'left' }

export async function run(options: RunOptions, io: Io): Promise<number> {
  const paths = pathsOf(io)
  const config = await loadConfig(paths.configJson)
  if (config === undefined) {
    io.err('Fieldbook is not set up on this computer yet: run fieldbook setup.\n')
    return EXIT.notSetUp
  }
  if (!existsSync(options.cwd) || !statSync(options.cwd).isDirectory()) {
    io.err(`${options.cwd} is not a folder.\n`)
    return EXIT.usage
  }
  // The folder as the sandbox will see it, links resolved: that is the folder commands may write in.
  const folder = realpathSync(options.cwd)
  const verdict = checkSessionFolder(folder, paths, io.env)
  if (!verdict.ok) {
    io.err(`${verdict.message}\n`)
    return EXIT.failed
  }

  let agent: AgentConnection
  try {
    agent = await findOrStartAgent(paths, { supervisor: supervisorCommand(io), client: 'cli' })
  } catch (error) {
    io.err(`${describeAgentError(error)}\n`)
    return exitCodeFor(error)
  }
  const session = new RunSession(io)
  try {
    return await session.run(agent, { ...options, cwd: folder }, config.model.id)
  } finally {
    session.close()
    await agent.dispose()
  }
}

class RunSession {
  readonly #io: Io
  #gw: GatewayClient | undefined
  #events: EventChannel | undefined
  #follow: GatewayStream | undefined
  #sessionId: string | undefined
  #settle: (ending: Ending) => void = () => undefined
  readonly #ending: Promise<Ending>
  /** The prompt has gone out: Ctrl-C now stops the turn. */
  #prompted = false
  #cancelling = false
  /** Ctrl-C asked to leave. */
  #leaving = false
  /** Whether the last text written to stdout ended a line. */
  #atLineStart = true
  /** Approvals waiting to be asked, one at a time. */
  readonly #questions: (() => Promise<void>)[] = []
  #asking = false
  /** The approval being asked now, and how to stop asking (another client answered it). */
  #current: { eventId: string; stop: AbortController } | undefined
  readonly #onSigint = (): void => this.#interrupt()

  constructor(io: Io) {
    this.#io = io
    this.#ending = new Promise((resolve) => {
      this.#settle = resolve
    })
  }

  async run(agent: AgentConnection, options: RunOptions, model: string): Promise<number> {
    process.on('SIGINT', this.#onSigint)
    const gw = await GatewayClient.signIn(agent.launchUrl)
    this.#gw = gw
    gw.onDisconnect((error) => this.#settle({ kind: 'lost', error }))
    this.#events = await gw.openEvents({
      onInteraction: (interaction, channel) => this.#interaction(interaction, channel),
      onCancel: (eventId) => {
        if (this.#current?.eventId === eventId) this.#current.stop.abort()
      },
    })
    if (this.#leaving) return EXIT.cancelled
    const { sessionId } = await createSession(gw, { cwd: options.cwd, agentPreset: options.chat ? CHAT_PRESET_ID : DEFAULT_PRESET_ID })
    if (this.#leaving) return EXIT.cancelled
    this.#sessionId = sessionId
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
      onError: (error) => this.#settle({ kind: 'lost', error }),
    })
    await Promise.race([snapshot, this.#ending])
    // Ctrl-C before the prompt went out: there is no turn to stop.
    if (this.#leaving) return EXIT.cancelled
    this.#prompted = true
    await promptSession(gw, { sessionId, content: options.task })
    const ending = await this.#ending
    if (!this.#atLineStart) this.#io.out('\n')
    return this.#exitCode(ending)
  }

  close(): void {
    process.off('SIGINT', this.#onSigint)
    this.#current?.stop.abort()
    this.#follow?.close()
    this.#events?.close()
    this.#gw?.close()
  }

  #frame(frame: FollowFrame): void {
    if (frame.type === 'assistant-stream' && frame.frame.type === 'chunk' && frame.frame.chunk.type === 'text-delta') {
      const text = frame.frame.chunk.text
      if (text === '') return
      this.#io.out(text)
      this.#atLineStart = text.endsWith('\n')
      return
    }
    if (frame.type !== 'event') return
    const call = toolCallOf(frame.event)
    if (call !== undefined) {
      this.#note(`→ ${describeToolCall(call)}`)
      return
    }
    const end = turnEndOf(frame.event)
    if (end !== undefined) this.#settle({ kind: 'turn', end })
  }

  /** A line on stderr, starting a new line on the terminal when the answer's text left one open. */
  #note(line: string): void {
    if (!this.#atLineStart && this.#io.sharedTerminal) {
      this.#io.out('\n')
      this.#atLineStart = true
    }
    this.#io.err(`${line}\n`)
  }

  #interaction(interaction: Interaction, channel: EventChannel): void {
    // Requests of other sessions are other windows' to answer.
    if (this.#sessionId === undefined || interaction.sessionId !== this.#sessionId) return
    if (interaction.kind !== 'approval') {
      this.#note('The agent asked a question, which fieldbook run cannot answer; it carries on without one.')
      void channel.decline(interaction.eventId, 'The person is using fieldbook run, which cannot answer questions. Carry on without the answer, and say what you assumed.').catch(() => undefined)
      return
    }
    this.#questions.push(async () => {
      const reason = interaction.displayReason ?? interaction.reason ?? 'no reason given'
      if (!this.#io.interactive) {
        this.#note(`Denied: ${interaction.toolName} asked to run outside the sandbox (${reason}). There is no terminal to ask on; run fieldbook run in a terminal to answer such requests.`)
        await channel.answerApproval(interaction.eventId, 'rejected').catch(() => undefined)
        return
      }
      const stop = new AbortController()
      this.#current = { eventId: interaction.eventId, stop }
      const allowed = await askYesNo(`${interaction.toolName}: ${reason}\nAllow this once? [y/N] `, stop.signal, this.#io)
      this.#current = undefined
      if (allowed === undefined) {
        this.#note('(answered elsewhere)')
        return
      }
      await channel.answerApproval(interaction.eventId, allowed ? 'allowed-once' : 'rejected').catch(() => undefined)
    })
    void this.#askNext()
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

  /** Ctrl-C: the first cancels the turn, the second leaves at once; before the prompt, it just leaves. */
  #interrupt(): void {
    if (!this.#prompted || this.#sessionId === undefined || this.#gw === undefined || this.#cancelling) {
      this.#leaving = true
      this.#settle({ kind: 'left' })
      return
    }
    this.#cancelling = true
    this.#current?.stop.abort()
    this.#note('Stopping the turn… (Ctrl-C again to leave without waiting)')
    void cancelTurn(this.#gw, this.#sessionId).catch(() => this.#settle({ kind: 'left' }))
  }

  #exitCode(ending: Ending): number {
    if (ending.kind === 'left') return EXIT.cancelled
    if (ending.kind === 'lost') {
      this.#io.err(`The connection to the agent was lost (${ending.error.message}). The turn may still be running: fieldbook web shows it.\n`)
      return EXIT.failed
    }
    switch (ending.end.kind) {
      case 'completed':
        return EXIT.ok
      case 'max-tokens':
        this.#io.err('The answer reached its length limit.\n')
        return EXIT.ok
      case 'aborted':
        if (this.#cancelling) return EXIT.cancelled
        this.#io.err('The turn was stopped.\n')
        return EXIT.failed
      case 'error':
        this.#io.err(`The turn ended in an error: ${ending.end.message ?? 'no message'}${ending.end.code === undefined ? '' : ` (${ending.end.code})`}\n`)
        return EXIT.failed
      default:
        this.#io.err(`The turn ended without finishing (${ending.end.kind}).\n`)
        return EXIT.failed
    }
  }
}

/** One line for a tool call: the tool, and the argument that says most about it. */
export function describeToolCall(call: ToolCall): string {
  let args: unknown
  try {
    args = JSON.parse(call.arguments)
  } catch {
    args = undefined
  }
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    const fields = args as Record<string, unknown>
    for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']) {
      const value = fields[key]
      if (typeof value === 'string' && value !== '') return `${call.name}: ${oneLine(value)}`
    }
  }
  return call.arguments.trim() === '' || call.arguments.trim() === '{}' ? call.name : `${call.name} ${oneLine(call.arguments)}`
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= 120 ? flat : `${flat.slice(0, 117)}...`
}

/** Ask on the terminal. @returns the answer, or `undefined` when the signal stopped the question. */
async function askYesNo(question: string, signal: AbortSignal, io: Io): Promise<boolean | undefined> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  // Ctrl-C at the question cancels the turn, as anywhere else.
  prompt.on('SIGINT', () => process.emit('SIGINT', 'SIGINT'))
  try {
    const answer = await prompt.question(question, { signal })
    return /^\s*y(es)?\s*$/i.test(answer)
  } catch {
    if (!signal.aborted) io.err('\n')
    return signal.aborted ? undefined : false
  } finally {
    prompt.close()
  }
}
