// fieldbook agent start | stop | status | serve: the shared agent itself.
import { agentStatus, clearStoppedOnPurpose, findOrStartAgent, launchSupervisor, markStoppedOnPurpose, runningElsewhere, serveAgent, STARTED_BY_VARIABLE, stopAgent } from '@fieldbook/shared'
import type { AgentStatus, FieldbookPaths } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { describeAgentError, EXIT, exitCodeFor, overrides, pathsOf, supervisorCommand, VERSION } from '../context.ts'
import type { Io } from '../context.ts'

export async function agentCommand(argv: readonly string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv
  switch (sub) {
    case 'start':
      parseArgs(rest)
      return start(io)
    case 'stop': {
      const args = parseArgs(rest, ['force'])
      return stop(io, args.flags.has('force'))
    }
    case 'status': {
      const args = parseArgs(rest, ['json'])
      return status(io, args.flags.has('json'))
    }
    case 'serve':
      parseArgs(rest)
      return serve(io)
    // Not for people: how a VS Code window starts the supervisor (SupervisorCommand.launcher in the shared core).
    case 'launch':
      parseArgs(rest)
      return launch(io)
    default:
      throw new UsageError(sub === undefined ? 'Say what to do with the agent: start, stop, status or serve.' : `"${sub.slice(0, 40)}" is not something the agent does: start, stop, status or serve.`)
  }
}

async function start(io: Io): Promise<number> {
  try {
    // Asked to run: stopped on purpose no longer (the supervisor clears the mark too, once it serves).
    await clearStoppedOnPurpose(pathsOf(io))
    // No lease: the agent stops by itself once nothing uses it.
    const agent = await findOrStartAgent(pathsOf(io), { supervisor: supervisorCommand(io), client: 'cli', lease: 'none' })
    io.out(`The agent is running (DeepSeek Harness ${agent.status.versions.dsh ?? '?'}). It stops by itself after ten minutes with nothing to do.\n`)
    return EXIT.ok
  } catch (error) {
    io.err(`${describeAgentError(error)}\n`)
    return exitCodeFor(error)
  }
}

/**
 * Start the supervisor, detached, with this process's environment as it is (the window that runs this made it), say
 * its process ID and start time (`supervisor PID START`, or `supervisor PID` where the time cannot be read), and end. On Windows the handles cleared of their inherit flag are this process's
 * own, not the window's (keepStdioFromChildren).
 */
async function launch(io: Io): Promise<number> {
  try {
    const supervisor = await launchSupervisor(pathsOf(io), { command: process.execPath, args: [io.script, 'agent', 'serve'] })
    if (supervisor === undefined) {
      io.err('The agent could not be started.\n')
      return EXIT.failed
    }
    // With its start time where it can be read: the client pairs the two, so that the ID given to another process
    // later is not taken for the supervisor (parseLauncherLine).
    io.out(`supervisor ${String(supervisor.pid)}${supervisor.startTime === null ? '' : ` ${supervisor.startTime}`}\n`)
    return EXIT.ok
  } catch (error) {
    io.err(`The agent could not be started: ${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT.failed
  }
}

async function stop(io: Io, force: boolean): Promise<number> {
  try {
    if (!force) io.err('Waiting up to a minute for running sessions to finish…\n')
    // Before the stop, so that no window starts the agent again between the stop and the word: each then says it is
    // stopped, and offers to start it. Taken back if the stop fails.
    await markStoppedOnPurpose(pathsOf(io), 'fieldbook agent stop')
    let outcome: Awaited<ReturnType<typeof stopAgent>>
    try {
      outcome = await stopAgent(pathsOf(io), { force, timeoutMs: 60_000 })
    } catch (error) {
      await clearStoppedOnPurpose(pathsOf(io))
      throw error
    }
    io.out(outcome === 'stopped' ? 'The agent has stopped. VS Code windows will not start it again until you start it.\n' : 'The agent is not running. VS Code windows will not start it until you start it.\n')
    return EXIT.ok
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT.failed
  }
}

async function status(io: Io, json: boolean): Promise<number> {
  const found = await agentStatus(pathsOf(io))
  if (json) {
    io.out(`${JSON.stringify(found ?? { state: 'stopped' }, null, 2)}\n`)
  } else {
    io.out(`${describeAgent(found)}\n`)
  }
  return found?.state === 'failed' ? EXIT.failed : EXIT.ok
}

/** The agent's state, in plain words, on one or a few lines. */
export function describeAgent(found: AgentStatus | undefined): string {
  if (found === undefined) return 'Agent: not running. It starts when VS Code or `fieldbook run` needs it.'
  const version = found.versions.dsh === null ? '' : ` (DeepSeek Harness ${found.versions.dsh})`
  const by = found.startedBy === null ? '' : `, started by ${found.startedBy}: its commands get that environment`
  switch (found.state) {
    case 'ready': {
      const sessions = found.sessionsRunning === null ? 'sessions unknown' : found.sessionsRunning === 1 ? '1 session running' : `${found.sessionsRunning} sessions running`
      const jobs = found.jobsRunning === null || found.jobsRunning === 0 ? '' : `, ${found.jobsRunning} background ${found.jobsRunning === 1 ? 'command' : 'commands'}`
      const clients = found.leases === 1 ? '1 client' : `${found.leases} clients`
      const restarts = found.restarts === 0 ? '' : `\n  It was started again ${found.restarts === 1 ? 'once' : `${found.restarts} times`} after stopping unexpectedly.`
      return `Agent: running since ${clock(found.readyAt ?? found.startedAt)}${version}${by}; ${sessions}${jobs}; ${clients}.${restarts}${describeEnvironment(found)}${describeWarnings(found.warnings)}`
    }
    case 'starting':
      return `Agent: starting${version}.`
    case 'restarting':
      return `Agent: starting again after it stopped unexpectedly${found.lastError === null ? '' : ` (${found.lastError.message})`}.`
    case 'stopping':
      return 'Agent: stopping.'
    case 'failed': {
      const error = found.lastError
      const lines = [`Agent: not running. ${error?.message ?? 'It could not start.'}`]
      for (const finding of error?.findings ?? []) if (finding.message !== error?.message) lines.push(`  - ${finding.warning === true ? 'Warning: ' : ''}${finding.message}`)
      return lines.join('\n')
    }
  }
}

/**
 * What the agent's environment does not have of the starter's, that it has the rest, and the proxies it uses: so that
 * the person knows why their own NODE_OPTIONS, say, does not apply to the agent's commands, that their LD_PRELOAD or
 * GIT_ settings do, and that those commands use their proxy.
 */
function describeEnvironment(found: AgentStatus): string {
  const removed = found.environment?.removed ?? []
  const proxies = found.environment?.proxies ?? []
  const lines: string[] = []
  if (removed.length > 0) {
    lines.push(`  ${list(removed)} from your environment ${removed.length === 1 ? 'is' : 'are'} not passed to the agent.`)
  }
  lines.push('  The rest of your environment applies to the agent as to anything you run, including LD_*, OPENSSL_*, SSL_CERT_* and GIT_* variables.')
  if (proxies.length > 0) {
    lines.push(`  The agent's commands use your proxy (${list(proxies)}); the server is reached directly.`)
  }
  return lines.map((line) => `\n${line}`).join('')
}

/** What the checks found to look at that did not stop the agent: one line each. */
function describeWarnings(warnings: AgentStatus['warnings']): string {
  return warnings.map((warning) => `\n  Warning: ${warning.message}`).join('')
}

function list(names: readonly string[]): string {
  return names.length === 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`
}

/** The supervisor in the foreground: what `agent start` runs, detached. */
async function serve(io: Io): Promise<number> {
  const paths = pathsOf(io)
  const { dshRoot, nodePath } = overrides(io.env)
  const outcome = await serveAgent({
    paths,
    dshRoot,
    nodePath,
    env: withoutNote(io.env),
    startedBy: io.env[STARTED_BY_VARIABLE] ?? 'terminal',
    appVersion: VERSION,
    handleSignals: true,
    ...(io.sharedTerminal ? { echo: (line: string) => io.err(`${line}\n`) } : {}),
  })
  if (outcome === 'already-running') {
    io.err('The agent is already running for this Fieldbook home.\n')
    return EXIT.alreadyRunning
  }
  if (outcome === 'running-elsewhere') {
    io.err(`${await elsewhereMessage(paths)}\n`)
    return EXIT.alreadyRunning
  }
  return EXIT.ok
}

/**
 * Why a supervisor did not start: the agent of this Fieldbook home already runs, with its files in another runtime
 * folder than this command's environment leads to.
 */
export async function elsewhereMessage(paths: FieldbookPaths): Promise<string> {
  const record = await runningElsewhere(paths).catch(() => undefined)
  const where = record === undefined ? 'another runtime folder' : record.runDir
  return (
    `The agent is already running for this Fieldbook home, with its files in ${where}; this command's environment leads to ${paths.runDir} instead ` +
    '(its XDG_RUNTIME_DIR is not the same). Fieldbook\'s commands and VS Code find the running agent there. To run it from here instead, stop it first: fieldbook agent stop.'
  )
}

function withoutNote(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env }
  delete copy[STARTED_BY_VARIABLE]
  return copy
}

function clock(iso: string): string {
  const time = new Date(iso)
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}
