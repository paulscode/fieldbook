// The fieldbook command: read the command line, run the command, return the exit code.
import { UsageError } from './args.ts'
import { agentCommand } from './commands/agent.ts'
import { runCommand } from './commands/run.ts'
import { statusCommand } from './commands/status.ts'
import { webCommand } from './commands/web.ts'
import { EXIT, VERSION } from './context.ts'
import type { Io } from './context.ts'

export const HELP = `fieldbook ${VERSION}: a coding agent answered by your own Outcrop server

Usage:
  fieldbook run "task" [--cwd DIR] [--think] [--chat]
      Do one task in a folder (this one unless --cwd says otherwise), through the shared agent.
      The answer is printed as it is written; each tool call is a line on stderr. When the agent asks
      to leave its sandbox, you are asked y/N, with the command in full (refused when there is no
      terminal). It ends when the session is idle: a background command or a subagent the agent
      started, and the turn it starts when it finishes, are followed too. Ctrl-C, SIGTERM and SIGHUP
      stop the turn; with no turn running, or a second time, they leave at once.
      --think   think before each step (slower; rarely needed)
      --chat    no tools: only answer from what is in the task
  fieldbook status [--json]
      The server, its status for this computer when it offers one, and the agent.
  fieldbook web [--print]
      Open DeepSeek Harness's own web UI, served by the shared agent, in your browser. The browser
      keeps the sign-in address in its history, and a sign-in cookie for 30 days: while the agent
      runs, whoever uses that browser can use the agent as you.
      --print   print its sign-in address instead. Anyone who has that address can use the agent as you.
  fieldbook agent start | stop [--force] | status [--json] | serve
      The shared agent: one for this computer, used by every VS Code window and by fieldbook run.
      It starts when something needs it and stops by itself after ten minutes with nothing to do.
      stop waits up to a minute for running sessions; --force stops them too.
      serve runs it in the foreground (what start runs in the background).

Exit codes:
  0    done
  1    something failed (the message says what), or the turn ended in an error
  2    the command line was not understood
  3    Fieldbook is not set up on this computer
  4    a privacy check failed, so the agent was not started
  5    agent serve: the agent is already running
  6    the disk is full (or your disk quota is used up), so the agent was not started
  7    Fieldbook may not read or write one of its own files or folders, so the agent was not started
  8    Fieldbook's setup files (config.json, install.json, what it installed) are damaged: run fieldbook setup again
  130  stopped with Ctrl-C, SIGTERM or SIGHUP
`

export async function main(argv: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = argv
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP)
        return command === undefined ? EXIT.usage : EXIT.ok
      case '--version':
        io.out(`${VERSION}\n`)
        return EXIT.ok
      case 'run':
        return await runCommand(rest, io)
      case 'status':
        return await statusCommand(rest, io)
      case 'web':
        return await webCommand(rest, io)
      case 'agent':
        return await agentCommand(rest, io)
      default:
        throw new UsageError(`"${command.slice(0, 40)}" is not a fieldbook command.`)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\nSee fieldbook --help.\n`)
      return EXIT.usage
    }
    io.err(`${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT.failed
  }
}
