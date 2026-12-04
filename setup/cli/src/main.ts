// The fieldbook command: read the command line, run the command, return the exit code.
import { UsageError } from './args.ts'
import { agentCommand } from './commands/agent.ts'
import { doctorCommand } from './commands/doctor.ts'
import { runCommand } from './commands/run.ts'
import { setupCommand } from './commands/setup.ts'
import { uninstallCommand } from './commands/uninstall.ts'
import { updateCommand } from './commands/update.ts'
import { statusCommand } from './commands/status.ts'
import { webCommand } from './commands/web.ts'
import { EXIT, VERSION } from './context.ts'
import type { Io } from './context.ts'

export const HELP = `fieldbook ${VERSION}: a coding agent answered by your own Outcrop server

Usage:
  fieldbook setup [--server NAME] [--token-file FILE] [--https | --http] [--fix-sandbox] [--yes] [--dry-run]
      Install Fieldbook on this computer and connect it to your Outcrop server; run again, it changes
      only what is not as it should be. fieldbook setup --help says more.
  fieldbook doctor [--report] [--json] [--question]
      Check everything Fieldbook needs, one line each, with what to do about what is not right.
      --report  also write it, secrets taken out, to a file in Fieldbook's state folder
  fieldbook update [--dry-run]
      Check that what is installed is what this Fieldbook's pin says, and repair what is missing or damaged.
  fieldbook uninstall [--purge] [--revoke-token | --keep-token] [--yes] [--dry-run]
      Remove Fieldbook from this computer. Sessions are kept unless --purge; on a server that can, it offers to
      revoke this computer's token first.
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
      keeps the sign-in address in its history, and a sign-in cookie for one day: while the agent
      runs, whoever uses that browser can use the agent as you.
      --print   print its sign-in address instead. Anyone who has that address can use the agent as you.
  fieldbook agent start | stop [--force] | status [--json] | serve
      The shared agent: one for this computer, used by every VS Code window and by fieldbook run.
      It starts when something needs it and stops by itself after ten minutes with nothing to do.
      stop waits up to a minute for running sessions; --force stops them too.
      serve runs it in the foreground (what start runs in the background).

Exit codes:
  0    done
  1    something failed (the message says what), the turn ended in an error, or doctor found something
       that matters not working
  2    the command line was not understood, or a question needed --yes where there is no terminal
  3    Fieldbook is not set up on this computer
  4    a privacy check failed, so the agent was not started
  5    agent serve: the agent is already running
  6    the disk is full (or your disk quota is used up), so the agent was not started
  7    Fieldbook may not read or write one of its own files or folders, so the agent was not started
  8    Fieldbook's setup files (config.json, install.json, what it installed) are damaged: run fieldbook setup again
  10   setup: this computer cannot run Fieldbook (system, architecture, glibc, free space, Node)
  11   setup or update: DeepSeek Harness or Fieldbook's core could not be installed, or Node is damaged
  12   setup: the server could not be found, is not Outcrop, or not over HTTPS when that was asked
  13   setup: there is no token, or the server refused it
  14   setup: the configuration could not be written
  15   setup: the agent did not start, or the server did not answer its first question
  16   setup or update: the fieldbook command could not be installed
  17   setup or update: another setup or update is running (in another window, or a terminal)
  18   setup: a session is running in the agent, and setup would change what it runs; nothing was changed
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
      case 'setup':
        return await setupCommand(rest, io)
      case 'doctor':
        return await doctorCommand(rest, io)
      case 'update':
        return await updateCommand(rest, io)
      case 'uninstall':
        return await uninstallCommand(rest, io)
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
