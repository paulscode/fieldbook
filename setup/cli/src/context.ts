// What every command needs: where Fieldbook's files are, how to start the agent's supervisor, and what to write to.
import { AgentError, fieldbookPaths, STARTED_BY_VARIABLE } from '@fieldbook/shared'
import type { FieldbookPaths, RunnerCheck, RunningCommand, SupervisorCommand, WindowsRunnerOptions } from '@fieldbook/shared'
import type { Asker } from './ask.ts'
import type { Signals } from './signals.ts'
import type { RunProgram, WindowsNative } from './windows-setup.ts'

/** Fieldbook's version, as the patch and the status report it. */
export const VERSION = '0.1.0'

/** The exit codes, as `fieldbook --help` lists them. Setup's say which of its steps failed. */
export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  notSetUp: 3,
  checkFailed: 4,
  alreadyRunning: 5,
  diskFull: 6,
  noPermission: 7,
  setupDamaged: 8,
  /** setup, step 1: this computer cannot run Fieldbook. */
  system: 10,
  /** setup, step 2 (and update): DeepSeek Harness or Fieldbook's core could not be installed. */
  install: 11,
  /** setup, step 3: the server could not be found, or is not Outcrop, or not over HTTPS when that was asked. */
  server: 12,
  /** setup, step 4: no token, or the server refused it. */
  token: 13,
  /** setup, step 5: the configuration could not be written. */
  config: 14,
  /** setup, step 6: the agent did not start, or the server did not answer its question. */
  verify: 15,
  /** setup, step 7 (and update): the fieldbook command could not be installed. */
  command: 16,
  /** setup or update: another setup or update is running in this Fieldbook home. */
  setupRunning: 17,
  /** setup: a session runs in the agent, and the run would change what it runs; nothing was changed. */
  agentBusy: 18,
  cancelled: 130,
} as const

/** Where output goes, and what the command runs in. The real process, or a test's stand-in. */
export interface Io {
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  /** The system: this process's when left out (tests give another). */
  readonly platform?: NodeJS.Platform
  /** macOS's version, such as "15.5": sw_vers's when left out (tests give one). */
  readonly macosVersion?: string
  /** On macOS, the version of the git undo will use: the shared core's findGit's when left out (tests give one). */
  readonly undoGit?: () => Promise<string | undefined>
  /** Both stdin and stderr are a terminal: a question can be asked and answered. */
  readonly interactive: boolean
  /** stdout and stderr are the same terminal, so their lines interleave. */
  readonly sharedTerminal: boolean
  /** The script being run (`process.argv[1]`): how the supervisor is started again. */
  readonly script: string
  /** stdout is a terminal that shows colours (and NO_COLOR is not set). */
  readonly colour?: boolean
  /** How questions are asked, where `interactive`; the terminal's when left out. */
  readonly asker?: Asker
  /** Where Ctrl-C, SIGTERM and SIGHUP come from while setup waits for a pairing's approval: the process's when left out. */
  readonly signals?: Signals
  /** The computer's host name, which setup asks to pair under: the system's when left out. */
  readonly hostName?: string
  /**
   * The first line of stdin, for `setup --token-stdin` (the token, which then never touches the disk but in dsh's
   * credentials file); `undefined` when stdin is not there to read.
   */
  readonly stdinLine?: () => Promise<string>
  /** End the process at once, with this code (a stop signal while setup holds its lock): process.exit when left out. */
  readonly exit?: (code: number) => void
  /** On Windows, how setup runs Windows' own programs (reg.exe, PowerShell): windows-setup.ts's when left out. */
  readonly runProgram?: RunProgram
  /**
   * On Windows, how doctor and setup run one command through the installed runner (shared's checkWindowsRunner when
   * left out; tests give their own).
   */
  readonly windowsRunnerCheck?: (options: Omit<WindowsRunnerOptions, 'network'>) => Promise<RunnerCheck>
  /** Doctor (Windows): the commands of a folder that run now, by their run files (shared's runningCommands unless given). */
  readonly windowsRunningCommands?: (markersDir: string, real: string) => Promise<readonly RunningCommand[] | 'unknown'>
  /** On Windows, the calls through koffi (in the DeepSeek Harness at `koffi`) that update gives permissions with: koffi's when left out. */
  readonly windowsNative?: (koffi: string) => WindowsNative
  /** On Windows, how long setup and update wait for the access lock (withAccessLock): 30 s when left out (tests give less). */
  readonly accessLockWaitMs?: number
}

/**
 * Node's variables that change what it trusts over HTTPS, or load code into it: none of the person's environment is
 * to decide whether the token goes to a server whose certificate is not checked (NODE_TLS_REJECT_UNAUTHORIZED=0), or
 * which authorities vouch for one (NODE_EXTRA_CA_CERTS), or what runs in Fieldbook (NODE_OPTIONS). Node reads the last
 * two when it starts, so the launcher and setup.sh unset them before they start it; the first it reads at each
 * connection, so the command takes it out at its start too (withoutNodeTrust), and nothing it starts inherits any.
 */
export const NODE_TRUST_VARIABLES = ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS'] as const

/** Take Node's trust variables (NODE_TRUST_VARIABLES) out of an environment, in place: the process's own, at its start. */
export function withoutNodeTrust(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const name of NODE_TRUST_VARIABLES) delete env[name]
  return env
}

export function pathsOf(io: Io): FieldbookPaths {
  return fieldbookPaths(io.env, io.platform === undefined ? {} : { platform: io.platform })
}

/**
 * `true` in the fieldbook command as built: build.mjs defines it. Not defined when Fieldbook runs from source, as the
 * tests do.
 */
declare const __FIELDBOOK_BUILT__: boolean | undefined

/**
 * The dsh and Node to run, when the environment names them instead of install.json: FIELDBOOK_DSH_ROOT and
 * FIELDBOOK_NODE; with only the first, the Node running this. And where to look for sockets (FIELDBOOK_SOCKET_ROOTS,
 * folders separated by ":"), instead of every file system. Only when Fieldbook runs from source (the tests, and
 * development): the built command takes dsh and Node from install.json alone, and looks for sockets everywhere, so that
 * no variable in a person's environment can swap the dsh or the Node the agent runs, or narrow the search.
 */
export function overrides(env: NodeJS.ProcessEnv): { dshRoot: string | undefined; nodePath: string | undefined; socketRoots: string[] | undefined } {
  if (typeof __FIELDBOOK_BUILT__ !== 'undefined' && __FIELDBOOK_BUILT__) return { dshRoot: undefined, nodePath: undefined, socketRoots: undefined }
  const dshRoot = nonEmpty(env['FIELDBOOK_DSH_ROOT'])
  const nodePath = nonEmpty(env['FIELDBOOK_NODE']) ?? (dshRoot === undefined ? undefined : process.execPath)
  // The folders the search for sockets looks in besides the home folder, instead of every file system: tests.
  const roots = nonEmpty(env['FIELDBOOK_SOCKET_ROOTS'])?.split(':').filter((root) => root.startsWith('/'))
  return { dshRoot, nodePath, socketRoots: roots }
}

/** `fieldbook agent serve`, as this same program, with this environment. */
export function supervisorCommand(io: Io): SupervisorCommand {
  const env = { ...io.env }
  // Whoever starts it says who they are; an inherited note is not theirs.
  delete env[STARTED_BY_VARIABLE]
  return { command: process.execPath, args: [io.script, 'agent', 'serve'], env }
}

/** The exit code for a failure to get the agent running. */
export function exitCodeFor(error: unknown): number {
  if (!(error instanceof AgentError)) return EXIT.failed
  if (error.code !== 'failed') return EXIT.failed
  // The supervisor could not prepare the start: each kind of failure has its own code (prepare-failure.ts).
  if (error.findings.some((finding) => finding.code === 'not-set-up')) return EXIT.notSetUp
  if (error.findings.some((finding) => finding.code === 'disk-full')) return EXIT.diskFull
  if (error.findings.some((finding) => finding.code === 'no-permission')) return EXIT.noPermission
  if (error.findings.some((finding) => finding.code === 'setup-damaged')) return EXIT.setupDamaged
  if (error.findings.some((finding) => finding.code === 'prepare-failed')) return EXIT.failed
  if (error.findings.some((finding) => finding.code === 'keeps-stopping')) return EXIT.failed
  return EXIT.checkFailed
}

/** An agent failure in plain words, with what the checks found. */
export function describeAgentError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (!(error instanceof AgentError) || error.findings.length === 0) return error.message
  const found = error.findings.filter((finding) => finding.message !== error.message)
  return [error.message, ...found.map((finding) => `  - ${finding.message}`)].join('\n')
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}
