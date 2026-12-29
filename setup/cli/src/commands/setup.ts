// fieldbook setup: install Fieldbook on this computer and connect it to an Outcrop server (PLAN §3.6), in seven steps:
// this computer, DeepSeek Harness, the server, the token, the configuration, the check, the command.
//
// Run again, it changes only what is not already as it should be, and says what it found: every step looks at what
// is there before it writes, and dsh's patch is generated from config.json, never edited. With --dry-run it says what
// it would do, and writes and starts nothing. Every step that fails ends the run with its own exit code.
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import {
  agentStatus,
  askToPair,
  canonicalJson,
  canPair,
  canSwitch,
  checkPlan,
  clearStoppedOnPurpose,
  checkToken,
  CredentialsError,
  DEFAULT_OPTIONS,
  defaultConfig,
  fetchServerCa,
  findOrStartAgent,
  generatePatch,
  getStatus,
  guardCopyIn,
  HOW_TO_OPEN,
  howToApprove,
  isLimitedTo,
  isPairingName,
  loadConfig,
  makeRunFolder,
  markStoppedOnPurpose,
  normalizeFingerprint,
  normalizeServer,
  OutcropError,
  PairingError,
  PairingLostError,
  pairingConnection,
  pairingName,
  planStart,
  readInstall,
  readServerCa,
  readToken,
  sandboxRunnerFor,
  extraSocketsOf,
  saveConfig,
  ServerAddressError,
  stopAgent,
  stopAgentIfIdle,
  supervisorAlive,
  waitForApproval,
  windowsKoffiFolder,
  writeFileAtomic,
  writeInstall,
  writePlanCopies,
  writeServerCa,
  writeSocketsFile,
  writeToken,
} from '@fieldbook/shared'
import type { AgentConnection, ChosenNetwork, CommandsNetwork, FieldbookConfig, FieldbookPaths, InstallRecord, OutcropStatus, PairedToken, PairRequest, PairWants, ServerCa, ServerTrust } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { Cancelled, terminalAsker } from '../ask.ts'
import type { Asker } from '../ask.ts'
import { describeAgentError, EXIT, exitCodeFor, overrides, pathsOf, VERSION } from '../context.ts'
import type { Io } from '../context.ts'
import { coreSource, installCore, isOurLauncher, launcherText, readLauncher, readOwnPin } from '../core.ts'
import type { CoreSource, InstalledCore, PinJson } from '../core.ts'
import { bootstrapMade, homeProblem, missingFolders, onlyOuter, readMadeFolders, readUserPathNote, recordMadeFolders } from '../folders.ts'
import { dshDownload, DshInstallError, inspectDshInstall, installDsh, removeLeftovers, writeDshStats } from '../install-dsh.ts'
import type { DshInstaller, InstallDshOptions } from '../install-dsh.ts'
import { FileLog } from '../log.ts'
import { askFirstQuestion } from '../question.ts'
import { originOf, readTokenCa, readTokenHost, tokenIsFor, writeTokenCa, writeTokenHost } from '../token-host.ts'
import { NO_LOG, Report, tilde } from '../report.ts'
import { jsonLines, NO_EVENTS } from '../events.ts'
import type { EventSink } from '../events.ts'
import { apparmorCommands, apparmorProfile, APPARMOR_COST, canAsk, checkSandbox, commandsNetworkWords, describeSandbox, fixApparmor, LONG_SOCKET_SEARCH_MS, realBwrap, sandboxRecordOf, searchSockets, socketsToKeep } from '../sandbox.ts'
import type { SandboxFinding } from '../sandbox.ts'
import { checkSeatbelt, describeSeatbelt, isSeatbeltFinding, seatbeltRecordOf } from '../seatbelt.ts'
import type { SeatbeltFinding } from '../seatbelt.ts'
import { changedCaFix, describeFound, FINGERPRINT_FROM, findServer, outcropHealth, ServerProblem, trustNote, UNLIMITED_NOTE } from '../server.ts'
import type { SchemeChoice, ServerFound } from '../server.ts'
import { processSignals } from '../signals.ts'
import { LockPathError, setupRunningMessage, takeSetupLock } from '../setup-lock.ts'
import type { SetupLock } from '../setup-lock.ts'
import type { Signals } from '../signals.ts'
import { architectureName, freeSpace, gitWords, undoGitVersion, GLIBC_NEEDED, glibcVersion, installCommand, isOnPath, MACOS_NEEDED, macosVersion, osRelease, proxyVariables, sizeText, SPACE_LOW, SPACE_NEEDED, versionAtLeast } from '../system.ts'
import { checkWindowsRunner, isSeatbeltRecord, isWindowsSandboxRecord, windowsRunnerCheckOptions } from '@fieldbook/shared'
import { askForWindowsSandbox, grantDshReadAhead, isWindowsFinding, recordReadAhead, runProgram, setUpWindowsSandbox, windowsSandboxBefore } from '../windows-setup.ts'
import type { RunProgram, WindowsSandboxFinding, WindowsSay } from '../windows-setup.ts'
import { changeUserPath } from '../windows-path.ts'
import { WINDOWS_NEEDED, windowsBuild, windowsVersionLine } from '../system.ts'
import { makeOwnFolder } from '@fieldbook/shared'

export const SETUP_HELP = `fieldbook setup: install Fieldbook on this computer and connect it to your Outcrop server

Usage: fieldbook setup [--server NAME] [--pair | --token-file FILE] [--ca-sha256 FINGERPRINT] [--https | --http]
                       [--network SETTING] [--web-search on|off] [--allow-switch on|off] [--fix-sandbox] [--yes] [--dry-run]
       fieldbook setup --install-only [--fix-sandbox] [--yes] [--dry-run]

Run from Fieldbook's release bundle as ./setup.sh with the same options; it installs Node first.

  --server NAME      the server's name or address, as in its Outcrop console's address (YOUR-SERVER.local).
                     Asked for when it is not given and setup has none yet.
  --pair             get this computer's token by pairing: setup shows a code, and you approve it in the Outcrop
                     console (Connect → Pair a device → Approve…) or with outcrop pair approve CODE on the
                     server. Offered first where there is a terminal and the server can pair; without a terminal,
                     only with this.
  --token-file FILE  a file holding this computer's token for the server, alone on one line. Without it, setup
                     keeps the token it has, or pairs, or asks for one (what you type is not shown).
  --ca-sha256 FINGERPRINT
                     the SHA-256 fingerprint of the server's certificate authority, as the console's Connect page
                     (HTTPS for apps) or outcrop console ca on the server shows it: needed to move to HTTPS without
                     a terminal to compare it on, unless pairing gives it for an authority limited to the server.
  --https, --http    reach the server over HTTPS, or over plain HTTP. Without either: HTTPS where the server offers
                     it, with its own certificate authority once its fingerprint is confirmed (Fieldbook's requests
                     trust it for this server alone; the agent, for whatever it may sign), or one this computer
                     already trusts; otherwise HTTP.
  --network SETTING  how the agent's commands reach the network, kept from then on: per-site (ask for each
                     site, the default), every-site, or off (no network; a command asks to leave the sandbox).
                     Where the sandbox cannot give it, setup says so and uses what it can.
  --web-search on|off
                     whether Fieldbook's agent offers your Outcrop server's web tools (web search is then turned on
                     folder by folder in VS Code), kept from then on; off unless you say. With on, pairing asks the
                     server for the web scope too, and a token that lacks it is paired again with --pair.
  --allow-switch on|off
                     whether pairing asks the server to let this computer switch its model (for everyone using it,
                     from the server menu in VS Code), kept from then on; off unless you say. The approver sees it and
                     can leave it out. With on, a token that lacks it is paired again with --pair. Only on servers
                     that offer it.
  --install-only     steps 1, 2 and 7 alone: this computer, DeepSeek Harness and Fieldbook's core, and the fieldbook
                     command, and install.json, which says what was installed (uninstall reads it). No server, no
                     token, no configuration: run setup again for those.
  --fix-sandbox      on Ubuntu 24.04 and later, add the AppArmor profile that lets the sandbox start, with sudo,
                     after showing it and what it costs. Not on macOS, whose sandbox needs nothing added.
  --yes              answer yes to every question (needed when there is no terminal to ask on).
  --dry-run          say what setup would do; write nothing and start nothing.
  --events           for a program that runs setup (Fieldbook's VS Code extension): what setup says goes to stderr,
                     and stdout has one JSON object a line saying where it is (the pairing code among them; never the
                     token). With --token-stdin the token is the first line of stdin; and the end of stdin stops
                     setup as Ctrl-C would, while it waits for a pairing's approval or installs DeepSeek Harness.

Steps, each with its exit code when it fails:
  10  1. this computer: Linux on x86-64 or arm64 with glibc ${GLIBC_NEEDED} or newer, or macOS ${MACOS_NEEDED} or newer,
         1.5 GB free, the sandbox (on Windows, its one administrator prompt, here, before the install); and a
         FIELDBOOK_HOME of Fieldbook's own, where one is given
  11  2. DeepSeek Harness, installed with npm from Fieldbook's lockfile, and Fieldbook's core
  12  3. the server: it answers as Outcrop, over HTTPS where it offers it
  13  4. the token: pairing, or the token given; the server accepts it
  14  5. the configuration: config.json, install.json and DeepSeek Harness's patch
  15  6. the check: the agent starts and answers a first question (4 when the privacy check fails)
  16  7. the fieldbook command, in ~/.local/bin
  17  another setup is running in this Fieldbook home (in another window, or a terminal)
  18  a session is running in the agent, and setup would change what it runs: it changed nothing
Exit code 0 means done; 2, the command line was not understood, or setup had a question and no terminal
to ask on (use --yes); 130, stopped with Ctrl-C.
`

export interface SetupOptions {
  readonly server: string | undefined
  readonly tokenFile: string | undefined
  /** --pair: get the token by pairing, also where there is no terminal. */
  readonly pair: boolean
  /** --ca-sha256: the fingerprint of the server's certificate authority, as config.json keeps one. */
  readonly caSha256: string | undefined
  readonly scheme: SchemeChoice
  readonly fixSandbox: boolean
  readonly yes: boolean
  readonly dryRun: boolean
  /** --network: the person's own choice of "Commands and the network". */
  readonly network?: ChosenNetwork | undefined
  /** --web-search: the person's choice of the agent's web tools; kept as it is when left out. */
  readonly webSearch?: boolean | undefined
  /** --allow-switch: pairing asks for the `switch` scope too, where the server offers it; kept as it is when left out. */
  readonly allowSwitch?: boolean | undefined
  /** --install-only: steps 1, 2 and 7. */
  readonly installOnly?: boolean
  /** --token-stdin: the token is the first line of stdin (with --events). */
  readonly tokenStdin?: boolean
}

/** What Fieldbook does on Windows without its sandbox, said with why it cannot be had. */
const WINDOWS_WITHOUT_SANDBOX =
  "Fieldbook works without it: DeepSeek Harness falls back to its own, weaker sandbox, in which commands the agent runs write only in the project folder, but run as you: they can read your files, Fieldbook's token among them, and use the network."

/** Where the Windows sandbox was not set up for a reason that can change: how to try again. */
const SANDBOX_AGAIN = 'Run fieldbook setup again to set it up: Windows asks an administrator once, at its start.'

/** --network's words, and the settings they name. */
const NETWORK_WORDS: Readonly<Record<string, ChosenNetwork>> = { 'per-site': 'per-site', 'every-site': 'every-site', off: 'ask' }

export async function setupCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['https', 'http', 'pair', 'fix-sandbox', 'yes', 'dry-run', 'help', 'install-only', 'events', 'token-stdin'], ['server', 'token-file', 'ca-sha256', 'network', 'web-search', 'allow-switch'])
  if (args.flags.has('help')) {
    io.out(SETUP_HELP)
    return EXIT.ok
  }
  // --events: the words to stderr, the events to stdout, and nothing asked (there is no terminal).
  const events = args.flags.has('events') ? jsonLines(io.out) : NO_EVENTS
  const said: Io = args.flags.has('events') ? { ...io, out: io.err, interactive: false, colour: false } : io
  try {
    const code = await runSetup(args, said, events)
    events({ type: 'done', code })
    return code
  } catch (error) {
    if (error instanceof UsageError) {
      events({ type: 'failed', code: EXIT.usage, message: error.message, fix: [] })
      events({ type: 'done', code: EXIT.usage })
    } else events({ type: 'done', code: EXIT.failed })
    throw error
  }
}

async function runSetup(args: ReturnType<typeof parseArgs>, io: Io, events: EventSink): Promise<number> {
  if (args.words.length > 0) throw new UsageError(`fieldbook setup takes options only, not "${(args.words[0] ?? '').slice(0, 40)}".`)
  if (args.flags.has('https') && args.flags.has('http')) throw new UsageError('Give --https or --http, not both.')
  const tokenFile = args.values.get('token-file')
  const networkWord = args.values.get('network')
  const network = networkWord === undefined ? undefined : NETWORK_WORDS[networkWord]
  if (networkWord !== undefined && network === undefined) throw new UsageError('--network is per-site, every-site or off.')
  if (tokenFile !== undefined && args.flags.has('pair')) throw new UsageError('Give --pair or --token-file, not both.')
  const givenFingerprint = args.values.get('ca-sha256')
  const caSha256 = givenFingerprint === undefined ? undefined : normalizeFingerprint(givenFingerprint)
  if (givenFingerprint !== undefined && caSha256 === undefined) throw new UsageError('--ca-sha256 takes a SHA-256 fingerprint: 64 hex digits, in pairs separated by colons, as the console shows it.')
  if (caSha256 !== undefined && args.flags.has('http')) throw new UsageError('--ca-sha256 is for HTTPS, and --http asks for plain HTTP: give one of them.')
  const webWord = args.values.get('web-search')
  if (webWord !== undefined && webWord !== 'on' && webWord !== 'off') throw new UsageError('--web-search is on or off.')
  const switchWord = args.values.get('allow-switch')
  if (switchWord !== undefined && switchWord !== 'on' && switchWord !== 'off') throw new UsageError('--allow-switch is on or off.')
  const installOnly = args.flags.has('install-only')
  const tokenStdin = args.flags.has('token-stdin')
  if (installOnly) {
    const other = ['server', 'token-file', 'ca-sha256', 'network', 'web-search', 'allow-switch'].find((name) => args.values.has(name)) ?? ['pair', 'https', 'http', 'token-stdin'].find((name) => args.flags.has(name))
    if (other !== undefined) throw new UsageError(`--install-only installs and connects to no server: give --${other} in the run of setup after it.`)
  }
  if (tokenStdin && (tokenFile !== undefined || args.flags.has('pair'))) throw new UsageError('Give one of --token-stdin, --token-file and --pair.')
  if (tokenStdin && (!args.flags.has('events') || io.stdinLine === undefined)) throw new UsageError('--token-stdin is for a program that runs setup with --events, and gives the token on stdin.')
  return new Setup(io, {
    network,
    webSearch: webWord === undefined ? undefined : webWord === 'on',
    allowSwitch: switchWord === undefined ? undefined : switchWord === 'on',
    installOnly,
    tokenStdin,
    server: args.values.get('server'),
    tokenFile: tokenFile === undefined ? undefined : resolve(io.cwd, tokenFile),
    pair: args.flags.has('pair'),
    caSha256,
    scheme: args.flags.has('https') ? 'https' : args.flags.has('http') ? 'http' : 'auto',
    fixSandbox: args.flags.has('fix-sandbox'),
    yes: args.flags.has('yes'),
    dryRun: args.flags.has('dry-run'),
  }, events).run()
}

/** Why the Windows sandbox is not set up, in the closing line's few words: what the person needs, said once. */
export function sandboxLeftWhy(why: string): string {
  return why.replace(/^the administrator step did not set it up: /, '').replace(/,? so nothing was changed$/, '')
}

/** Setup's closing line: what this run changed, and the sandbox it tried to set up and did not (Windows). */
export function closingLine({ dryRun, changes, socketsAdded, sandboxLeft }: { readonly dryRun: boolean; readonly changes: readonly string[]; readonly socketsAdded: number; readonly sandboxLeft: string | undefined }): string {
  if (dryRun) return '\nA dry run: nothing was written or started.'
  const sandbox = sandboxLeft === undefined ? '' : ` Fieldbook's sandbox is not set up: ${sandboxLeft}.`
  if (changes.length === 0 && sandboxLeft !== undefined) return `\nNothing changed.${sandbox}`
  if (changes.length === 0 && socketsAdded > 0) return `\nNothing changed: Fieldbook was already set up like this, but for ${socketsAdded === 1 ? 'a socket' : `${socketsAdded} sockets`} more that the sandbox hides from the next command on.`
  if (changes.length === 0) return '\nNothing changed: Fieldbook was already set up like this.'
  return `\nDone. This run ${changes.join(', ')}.${sandbox}`
}

/** A step failed: the run ends, with the step's exit code. The message says what happened; `fix`, what to do. */
class StepFailed extends Error {
  override name = 'StepFailed'
  readonly code: number
  readonly fix: readonly string[]
  /** For a program that runs setup (--events): which of the pairing's ends it was, where it was one. */
  readonly reason: PairingEnd | undefined

  constructor(code: number, message: string, fix: readonly string[] = [], reason?: PairingEnd) {
    super(message)
    this.code = code
    this.fix = fix
    this.reason = reason
  }
}

/**
 * For a program that runs setup: how a pairing ended without a token (not open on the server, rejected in the
 * console, or the request ended), or that another setup runs.
 */
type PairingEnd = 'pairing-closed' | 'pairing-rejected' | 'pairing-ended' | 'setup-running' | 'agent-busy'

/** What step 1 found, for the steps after it. */
interface Computer {
  readonly nodePath: string
  /** bwrap's, on Linux; macOS's own (Seatbelt) on a Mac; Fieldbook's accounts and runner on Windows (windows-setup.ts). */
  readonly sandbox: SandboxFinding | SeatbeltFinding | WindowsSandboxFinding
  /** dsh/<version> is a whole install of the pin. */
  readonly dshIntact: boolean
  /**
   * Where it is whole and its files' stats are not kept for the routine check (an install of an older Fieldbook), or
   * no longer fit: the stats to keep, which step 2 writes (step 1 changes nothing).
   */
  readonly dshStats?: string | undefined
}

class Setup {
  readonly #io: Io
  readonly #options: SetupOptions
  readonly #paths: FieldbookPaths
  /** setup.log, once setup knows it may write in Fieldbook's folders; never in a dry run. */
  #log: FileLog | undefined
  readonly #report: Report
  /** What this run changed, in a few words each, for the last line. */
  readonly #changes: string[] = []
  /** Sockets this run added to those the sandbox hides, and nothing else in install.json. */
  #socketsAdded = 0
  /** Windows: why the sandbox is still not set up, where this run tried to and did not (said again at the end). */
  #sandboxLeft: string | undefined
  /** This run wrote the AppArmor profile for bwrap (--fix-sandbox): install.json says so, for uninstall. */
  #wroteApparmor = false
  /** The folders on the way to Fieldbook's own that were not there when this run began. */
  readonly #missingAtStart: string[]
  /** Step 3 left the move to the server's HTTPS for pairing, which gives the fingerprint of its authority. */
  #httpsAfterPairing = false
  /** config.json already names this server, over plain HTTP. */
  #existingHttp = false
  /** The exit code of a step that stops now: the server's (3) or the token's (4). */
  #stepCode: number = EXIT.server
  /** --pair, with a stored token that fits, pairs again to have the server give its authority's fingerprint. */
  #pairAgain = false
  /** This run stored a token pairing gave, so a step that stops after it says so. */
  #pairedStored = false
  /** Where setup says where it is, for a program that runs it (--events). */
  readonly #events: EventSink
  /** The setup lock, while this run holds it. */
  #lock: Extract<SetupLock, { held: true }> | undefined
  /** How many steps listen for stop signals and stop themselves (pairing's wait, npm's install). */
  #stopsItself = 0
  /** Windows: the SID DeepSeek Harness's new folder was given its read entry for, before npm wrote into it. */
  #readAheadSid: string | undefined
  /** Stops listening for the stop signals the run lets go of its lock on. */
  #unlistenStops: (() => void) | undefined

  constructor(io: Io, options: SetupOptions, events: EventSink = NO_EVENTS) {
    this.#io = io
    this.#options = options
    this.#events = events
    this.#paths = pathsOf(io)
    this.#missingAtStart = missingFolders(this.#paths, io.env)
    this.#report = new Report(io, { line: (text) => (this.#log ?? NO_LOG).line(text) }, events)
  }

  /** Where stop signals come from: the process's (and stdin's end, with --events), or a test's. */
  #signals(): Signals {
    return this.#io.signals ?? processSignals
  }

  /** Switching the model asked for when pairing, as this run leaves it: as asked (--allow-switch), or as config.json has it. */
  async #allowSwitchChosen(): Promise<boolean> {
    return this.#options.allowSwitch ?? (await this.#currentConfig())?.options.allowSwitch === true
  }

  /** That, on a server that can be asked to switch its model (its /health lists `switch`). */
  async #allowSwitch(server: ServerFound): Promise<boolean> {
    return (await this.#allowSwitchChosen()) && canSwitch(server.health)
  }

  /** Web search for the agent, as this run leaves it: as asked (--web-search), or as config.json has it. */
  async #webSearch(): Promise<boolean> {
    return this.#options.webSearch ?? (await this.#currentConfig())?.options.webSearch === true
  }

  async run(): Promise<number> {
    const report = this.#report
    report.say(`Fieldbook setup ${VERSION}${this.#options.dryRun ? ': a dry run, which writes nothing and starts nothing' : ''}`)
    try {
      // Before anything is written: a FIELDBOOK_HOME Fieldbook may not use is refused as it is.
      const problem = homeProblem(this.#paths, this.#io.env)
      if (problem !== undefined) throw new StepFailed(EXIT.system, problem.message, [problem.fix])
      if (!this.#options.dryRun) {
        // The folders on the way that this run is about to make, noted before it makes any (folders.ts).
        try {
          await recordMadeFolders(this.#paths, this.#io.env, [...this.#missingAtStart, ...bootstrapMade(this.#paths, this.#io.env)])
          this.#log = FileLog.open(join(this.#paths.stateDir, 'setup.log'))
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          const why = code === 'EACCES' || code === 'EPERM' ? 'you may not write there' : code === 'EROFS' ? 'it is on a read-only file system' : code === 'ENOSPC' || code === 'EDQUOT' ? 'the disk is full' : (code ?? String(error))
          throw new StepFailed(EXIT.system, `Fieldbook's folders (${tilde(this.#paths.dataDir, this.#io.env)}, ${tilde(this.#paths.stateDir, this.#io.env)}) cannot be written: ${why}.`, [
            'Run setup where you may write, or put Fieldbook in a new folder of its own elsewhere: FIELDBOOK_HOME=/a/folder/you/own/fieldbook ./setup.sh.',
          ])
        }
        this.#log.line(`--- fieldbook setup ${VERSION}, ${new Date().toISOString()}, options: ${describeOptions(this.#options)}`)
        // One setup at a time in this home, for the whole run (setup-lock.ts).
        let lock: SetupLock
        try {
          lock = await takeSetupLock(this.#paths)
        } catch (error) {
          if (!(error instanceof LockPathError)) throw error
          throw new StepFailed(EXIT.system, error.message)
        }
        if (!lock.held) throw new StepFailed(EXIT.setupRunning, setupRunningMessage(lock.holder, this.#paths), [], 'setup-running')
        this.#lock = lock
        // A stop signal while no step stops by itself (they do while waiting for a pairing, and while npm installs):
        // the lock is let go of at once, and the run ends.
        const held = lock
        this.#unlistenStops = this.#signals().on(() => {
          if (this.#stopsItself > 0) return
          held.releaseNow()
          const exit = this.#io.exit ?? ((code: number) => process.exit(code))
          // The word this run left (or is leaving: its write is waited for), taken back before the run ends.
          if (this.#markedStopped) void this.#takeBackMark().finally(() => exit(EXIT.cancelled))
          else exit(EXIT.cancelled)
        })
      }
      const source = coreSource(this.#io.script)
      const pin = await this.#readPin(source)
      let computer = await this.#checkComputer(pin, source)
      // Windows: the sandbox's accounts, where they are not set up for this person (the administrator's prompt), before
      // DeepSeek Harness's install, which takes minutes there: the prompt comes while the person is still there.
      if (isWindowsFinding(computer.sandbox)) computer = { ...computer, sandbox: await this.#windowsAsk(computer.sandbox) }
      const core = await this.#install(computer, source, pin)
      // Windows: the runner and the grants, made with koffi in the DeepSeek Harness just installed (windows-setup.ts).
      if (isWindowsFinding(computer.sandbox)) computer = { ...computer, sandbox: await this.#windowsSandbox(computer.sandbox, pin) }
      if (this.#options.installOnly === true) {
        // What is installed, recorded now: uninstall needs it, and the setup that connects completes it (step 5).
        await this.#recordInstall(computer, core, pin)
        await this.#installCommand(computer, core)
        this.#finish()
        return EXIT.ok
      }
      const found = await this.#findServer()
      const token = await this.#getToken(found)
      const server = token.server
      const configured = await this.#configure(computer, core, pin, server, token)
      await this.#verify(configured, core, server, token)
      await this.#installCommand(computer, core)
      this.#finish()
      return EXIT.ok
    } catch (error) {
      if (error instanceof StepFailed) {
        report.fail(error.message, ...error.fix)
        this.#events({ type: 'failed', code: error.code, message: error.message, fix: error.fix, ...(error.reason === undefined ? {} : { reason: error.reason }) })
        report.say(`\nSetup stopped${this.#log === undefined ? '' : `. Its log is ${tilde(join(this.#paths.stateDir, 'setup.log'), this.#io.env)}`}.`)
        return error.code
      }
      if (error instanceof Cancelled) {
        report.say(
          error.at === 'waiting'
            ? '\nSetup stopped while it waited for the approval; nothing after that step was done.'
            : error.at === 'install'
              ? `\nSetup stopped while it installed DeepSeek Harness; nothing of that install was kept, and nothing after it was done.${this.#changes.includes('set up the sandbox') ? " Fieldbook's sandbox accounts, made before it, stay: run setup again to finish, and fieldbook uninstall then removes everything." : ''}`
              : '\nSetup stopped at a question; nothing after that step was done.',
        )
        return EXIT.cancelled
      }
      throw error
    } finally {
      // Stopped by this run, and not started again (it ended before step 6, or failed there): VS Code windows may start
      // it again, as they would have.
      if (this.#markedStopped) await this.#takeBackMark()
      this.#unlistenStops?.()
      await this.#lock?.release()
      this.#log?.close()
    }
  }

  // --- The steps ---

  async #readPin(source: CoreSource): Promise<PinJson> {
    try {
      return await readOwnPin(source.pinDir)
    } catch (error) {
      throw new StepFailed(EXIT.install, error instanceof Error ? error.message : String(error))
    }
  }

  /** Step 1: the system, glibc or the macOS version, free space, git, a proxy, and the sandbox, by trying it. */
  async #checkComputer(pin: PinJson, source: CoreSource): Promise<Computer> {
    const report = this.#report
    const env = this.#io.env
    const platform = this.#io.platform ?? process.platform
    report.step(1, 'This computer')
    if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') throw new StepFailed(EXIT.system, `Fieldbook's setup is for Linux, macOS and Windows; this computer runs ${platform}.`)
    if (process.arch !== 'x64' && process.arch !== 'arm64') throw new StepFailed(EXIT.system, `Fieldbook runs on x86-64 and arm64; this computer is ${process.arch}.`)
    const os = osRelease()
    if (platform === 'win32') {
      // setup.ps1 checked it before Node ran; said here as the system's line.
      const build = windowsBuild()
      if (build !== undefined && build < WINDOWS_NEEDED.build) throw new StepFailed(EXIT.system, `This computer runs ${windowsVersionLine()}; Fieldbook needs ${WINDOWS_NEEDED.name} or newer.`)
      report.ok(`${windowsVersionLine()} on ${architectureName(process.arch)}`)
    } else if (platform === 'darwin') {
      // setup.sh checked it before Node ran (Node does not run on an older macOS); said here as the system's line.
      const macos = this.#io.macosVersion ?? macosVersion()
      if (macos !== undefined && !versionAtLeast(macos, MACOS_NEEDED)) throw new StepFailed(EXIT.system, `This Mac has macOS ${macos}; the Node that Fieldbook runs on needs macOS ${MACOS_NEEDED} or newer.`)
      report.ok(`macOS ${macos ?? '(its version could not be told)'} on ${architectureName(process.arch)}`)
    } else {
      const glibc = glibcVersion()
      if (glibc === undefined) throw new StepFailed(EXIT.system, `This system's C library is not glibc (Alpine and other musl systems): the Node that Fieldbook runs on needs glibc ${GLIBC_NEEDED} or newer.`)
      if (!versionAtLeast(glibc, GLIBC_NEEDED)) throw new StepFailed(EXIT.system, `This system has glibc ${glibc}; the Node that Fieldbook runs on needs ${GLIBC_NEEDED} or newer.`, ['Fieldbook needs a newer system: Ubuntu 20.04, Debian 10, Fedora 29 or later.'])
      report.ok(`${os.name ?? 'Linux'} on ${architectureName(process.arch)}, glibc ${glibc}`)
    }

    // Windows' Node has node.exe at the top of its folder; the others, bin/node.
    const nodeDir = this.#paths.nodeDir(pin.node.version)
    const nodePath = platform === 'win32' ? join(nodeDir, 'node.exe') : join(nodeDir, 'bin', 'node')
    const bootstrap = platform === 'win32' ? 'setup.ps1' : 'setup.sh'
    if (existsSync(nodePath)) {
      report.ok(`Node ${pin.node.version}, Fieldbook's own copy, is in ${tilde(nodeDir, env)}`)
    } else if (this.#options.dryRun) {
      report.note(`Node ${pin.node.version} is not in ${tilde(nodeDir, env)} yet: ${bootstrap} puts it there before it runs this.`)
    } else {
      throw new StepFailed(EXIT.system, `Node ${pin.node.version} is not installed in ${tilde(nodeDir, env)}.`, [
        `Run ${bootstrap} from Fieldbook's release bundle: it installs Node there, then runs this.`,
      ])
    }

    // By the files' stats (install-dsh.ts): every file is read only where there are none kept, or at an install.
    const checkStarted = Date.now()
    const dshCheck = await inspectDshInstall(this.#paths.dshDir(pin.dsh.version), source.pinDir, pin.dsh.version)
    // For the log (setup.log): how DeepSeek Harness was told whole, and how long it took.
    const how = dshCheck.how === undefined ? undefined : dshCheck.how.by === 'stats' ? `by its files' stats, ${String(dshCheck.how.readAgain)} of ${String(dshCheck.how.files)} read again` : 'by reading every file'
    if (how !== undefined) report.detail(`DeepSeek Harness checked ${how}${dshCheck.stats === undefined ? '' : ', its stats to be kept anew'}: ${((Date.now() - checkStarted) / 1000).toFixed(1)} s`)
    const dshIntact = dshCheck.problems.length === 0
    const dshStats = dshIntact ? dshCheck.stats : undefined
    const needed = dshIntact ? SPACE_LOW : SPACE_NEEDED
    const space = freeSpace(this.#paths.dataDir)
    if (space !== undefined && space.bytes < needed) {
      throw new StepFailed(EXIT.system, `Only ${sizeText(space.bytes)} is free in ${tilde(space.measured, env)}; DeepSeek Harness needs ${sizeText(needed)}.`, [
        'Make room there, or put Fieldbook in a new folder of its own on a disk with room: FIELDBOOK_HOME=/a/disk/with/room/fieldbook ./setup.sh.',
      ])
    }
    if (space !== undefined) report.ok(`${sizeText(space.bytes)} free in ${tilde(space.measured, env)}${dshIntact ? '' : ` (${sizeText(SPACE_NEEDED)} needed)`}`)

    const git = gitWords(await undoGitVersion(env, platform, this.#io.undoGit), platform, os)
    report.mark(git.mark, git.headline, ...git.lines)

    const proxies = proxyVariables(env)
    if (proxies.length > 0) {
      report.warn(`A proxy is set in your environment (${proxies.join(', ')}).`, "The agent reaches the server directly, not through it: setup puts the server in no_proxy for the agent. The commands the agent runs use the proxy.")
    }

    // Windows: whether the sandbox can be had in this sign-in, and is not someone else's; it is made in step 2.
    if (platform === 'win32') {
      if (this.#options.fixSandbox) report.note("--fix-sandbox is for Linux's AppArmor; Windows' sandbox is set up by setup itself, with one administrator prompt.")
      const found = await windowsSandboxBefore({ paths: this.#paths, env, run: this.#run(), systemRoot: this.#systemRoot() }, { dryRun: this.#options.dryRun })
      if (found.kind === 'refused') {
        report.warn(`Fieldbook's sandbox cannot run here: ${found.why ?? ''}`, WINDOWS_WITHOUT_SANDBOX)
        this.#events({ type: 'sandbox', ok: false, headline: `Fieldbook's sandbox cannot run here: ${found.why ?? ''}` })
      } else if (this.#options.dryRun) report.note("Would check that this sign-in can run Fieldbook's sandbox (Secondary Logon, DPAPI, PowerShell).")
      else report.ok("This sign-in can run Fieldbook's sandbox (Secondary Logon, DPAPI, PowerShell)")
      return { nodePath, sandbox: found, dshIntact, dshStats }
    }
    // macOS: its own sandbox, Fieldbook's profile tried in each setting and checked to be enforced (seatbelt.ts), with
    // Fieldbook's own Node (or, in a dry run before setup.sh has put it there, this one: the same release).
    if (platform === 'darwin') {
      if (this.#options.fixSandbox) report.note("--fix-sandbox is for Linux's AppArmor; macOS's sandbox needs nothing added.")
      const found = await checkSeatbelt({ paths: this.#paths, nodePath: existsSync(nodePath) ? nodePath : process.execPath })
      const words = describeSeatbelt(found)
      report.mark(words.ok ? 'ok' : 'warn', words.headline, ...words.lines)
      this.#events({ type: 'sandbox', ok: words.ok, headline: words.headline })
      return { nodePath, sandbox: found, dshIntact, dshStats }
    }
    // The proxy's forwarder is tried with Fieldbook's own Node, or, before setup.sh has put it there (a dry run), with
    // the Node this runs on, which is the same release.
    let sandbox = await checkSandbox({ paths: this.#paths, env, socketRoots: overrides(env).socketRoots, nodePath: existsSync(nodePath) ? nodePath : process.execPath })
    if (sandbox.kind === 'apparmor' && this.#options.fixSandbox) sandbox = await this.#fixSandbox(sandbox)
    else if (this.#options.fixSandbox && sandbox.kind !== 'works') report.note('--fix-sandbox applies only where AppArmor stops bwrap (Ubuntu 24.04 and later), which is not the case here.')
    const words = describeSandbox(sandbox, installCommand(os, 'bubblewrap'))
    report.mark(words.ok ? 'ok' : 'warn', words.headline, ...words.lines)
    this.#events({ type: 'sandbox', ok: words.ok, headline: words.headline })
    if (sandbox.kind === 'works' && sandbox.socketsStopped === 'time') {
      // A first setup has no list from before to keep: it looks as long as doctor does before the agent starts.
      const previous = await readInstall(this.#paths.installJson).catch(() => undefined)
      if (previous?.sandbox === null || previous?.sandbox === undefined) {
        report.more('Looking further for sockets, up to a minute...')
        const further = await searchSockets(this.#paths, env, LONG_SOCKET_SEARCH_MS, overrides(env).socketRoots)
        sandbox = { ...sandbox, extraSockets: [...new Set([...sandbox.extraSockets, ...further.sockets])].sort(), socketsComplete: further.complete, socketsStopped: further.stopped }
      }
      if (sandbox.socketsStopped === 'time') report.more('The search for sockets of services that commands could reach ran out of time; fieldbook doctor looks again, for longer, and adds what it finds.')
    }
    return { nodePath, sandbox, dshIntact, dshStats }
  }

  /** How programs are run (Windows' reg.exe and PowerShell): the process's, or a test's. */
  #run(): RunProgram {
    return this.#io.runProgram ?? runProgram
  }

  /** Windows' own folder (its programs are run from System32 there, never from PATH). */
  #systemRoot(): string {
    const root = this.#io.env['SystemRoot'] ?? this.#io.env['SYSTEMROOT']
    return root !== undefined && /^[A-Za-z]:\\/.test(root) ? root : 'C:\\Windows'
  }

  /** How the Windows sandbox's steps say what they do. */
  #windowsSay(): WindowsSay {
    const report = this.#report
    return {
      ok: (text) => report.ok(text),
      warn: (text, ...lines) => report.warn(text, ...lines),
      note: (text) => report.note(text),
      detail: (text) => report.detail(text),
      asking: () => this.#events({ type: 'administrator', state: 'asking' }),
      made: () => this.#events({ type: 'administrator', state: 'done' }),
    }
  }

  /**
   * Windows, right after step 1's checks and before DeepSeek Harness's install: the accounts and filters, where they are
   * not set up for this person (the administrator's prompt), and the person's passwords (windows-setup.ts).
   */
  async #windowsAsk(before: WindowsSandboxFinding): Promise<WindowsSandboxFinding> {
    const previous = await readInstall(this.#paths.installJson).catch(() => undefined)
    const recorded = previous?.sandbox !== null && previous?.sandbox !== undefined && isWindowsSandboxRecord(previous.sandbox) ? previous.sandbox : undefined
    const { finding, changes } = await askForWindowsSandbox(
      {
        paths: this.#paths,
        env: this.#io.env,
        run: this.#run(),
        systemRoot: this.#systemRoot(),
        previous: recorded,
        dryRun: this.#options.dryRun,
        confirm: (question) => this.#confirm(question, true),
        say: this.#windowsSay(),
      },
      before,
    )
    this.#changes.push(...changes)
    return this.#windowsSaid(before, finding)
  }

  /**
   * Step 2 on Windows, once DeepSeek Harness is installed: the runner, and every grant made again (windows-setup.ts),
   * where the accounts are set up for this person.
   */
  async #windowsSandbox(before: WindowsSandboxFinding, pin: PinJson): Promise<WindowsSandboxFinding> {
    const { finding, changes } = await setUpWindowsSandbox(
      {
        paths: this.#paths,
        env: this.#io.env,
        run: this.#run(),
        systemRoot: this.#systemRoot(),
        nodeDir: this.#paths.nodeDir(pin.node.version),
        dshDir: this.#paths.dshDir(pin.dsh.version),
        dryRun: this.#options.dryRun,
        say: this.#windowsSay(),
        stopAgent: () => this.#stopAgentForAccess(),
        lockWaitMs: this.#io.accessLockWaitMs,
        readAheadSid: this.#readAheadSid,
        ...(this.#io.windowsNative === undefined ? {} : { native: this.#io.windowsNative(windowsKoffiFolder(this.#paths.dshDir(pin.dsh.version))) }),
      },
      before,
    )
    this.#changes.push(...changes)
    if (finding.kind === 'works' && !this.#options.dryRun && finding.record !== undefined) {
      // One command through it (WINDOWS-W1d): set up is not yet working.
      const options = windowsRunnerCheckOptions({ configDir: this.#paths.configDir, nodePath: win32.join(this.#paths.nodeDir(pin.node.version), 'node.exe'), windowsRunner: finding.record.windowsRunner, koffi: finding.record.koffi })
      const ran = await (this.#io.windowsRunnerCheck ?? checkWindowsRunner)(options)
      if (ran.ok) this.#report.ok(`A command ran through the sandbox (${String(ran.ms)} ms).`)
      else this.#report.warn(`Fieldbook's sandbox is set up, but a command could not run through it: ${ran.message}`, "The agent's commands fail the same way until it can. fieldbook doctor runs it again.")
    }
    // Set up, but its permissions not given again this run: said, and not as working where those before fall short.
    if (finding.kind === 'works') this.#events(finding.why === undefined ? { type: 'sandbox', ok: true, headline: "Fieldbook's sandbox is set up" } : { type: 'sandbox', ok: finding.accessSkipped !== 'stale', headline: `Fieldbook's sandbox is set up, but ${finding.why}`, again: true })
    return finding === before ? finding : this.#windowsSaid(before, finding)
  }

  /**
   * Before step 2 gives the sandbox's permissions again on Windows: the agent stopped where no session runs in it (its
   * supervisor changes the same permissions and record: StopAgentFirst), with word left that it was stopped on purpose.
   * It starts again in step 6; after --install-only, when a VS Code window or command needs it (the word is taken back
   * as the run ends).
   */
  async #stopAgentForAccess(): Promise<'stopped' | 'not-running' | 'busy'> {
    const outcome = await this.#stopAgentIfIdle()
    // A supervisor that did not answer (busy giving a big folder its permissions, say) is not taken for none.
    if (outcome !== 'busy' && (await supervisorAlive(this.#paths).catch(() => true))) return 'busy'
    if (outcome === 'stopped') {
      const again = this.#options.installOnly === true ? 'it starts again when a VS Code window or a fieldbook command needs it' : 'it starts again in step 6'
      this.#report.note(`Stopped the agent, which nothing used, while setup gives the sandbox's permissions again (the agent gives folders them too); ${again}.`)
    }
    return outcome
  }

  /** What became of the Windows sandbox, said where it was not set up now (once: a finding said before is not said again). */
  #windowsSaid(before: WindowsSandboxFinding, finding: WindowsSandboxFinding): WindowsSandboxFinding {
    if (finding.kind !== 'needs-setup' && finding.kind !== 'works' && finding.why !== undefined && finding !== before && before.kind !== 'refused') {
      if (finding.kind === 'failed') this.#sandboxLeft = sandboxLeftWhy(finding.why)
      this.#report.warn(`Fieldbook's sandbox is not set up: ${finding.why}`, WINDOWS_WITHOUT_SANDBOX, ...(finding.again === true ? [SANDBOX_AGAIN] : []))
      this.#events({ type: 'sandbox', ok: false, headline: `Fieldbook's sandbox is not set up: ${finding.why}`, ...(finding.again === true ? { again: true } : {}) })
    }
    return finding
  }

  /** --fix-sandbox where AppArmor stops bwrap: show the profile, the commands and the cost, ask, apply, try again. */
  async #fixSandbox(found: SandboxFinding): Promise<SandboxFinding> {
    const report = this.#report
    const bwrap = found.bwrap
    if (bwrap === undefined) return found
    report.note('The sandbox cannot start: AppArmor stops bwrap from making its namespace. --fix-sandbox adds this profile for bwrap:')
    report.more('', ...apparmorProfile(realBwrap(bwrap)).trimEnd().split('\n').map((line) => `  ${line}`), '', 'with these two commands:', ...apparmorCommands().map((command) => `  ${command}`), APPARMOR_COST)
    if (this.#options.dryRun) {
      report.note('A dry run does not run them.')
      return found
    }
    if (!(await this.#confirm('Run these two commands with sudo now?', false))) {
      report.note('Not applied.')
      return found
    }
    const fixed = fixApparmor(bwrap)
    if (fixed.failed !== undefined) {
      report.warn(`The AppArmor profile was not applied: ${fixed.failed}`)
      return found
    }
    if (fixed.wrote) this.#wroteApparmor = true
    this.#changes.push('added the AppArmor profile for bwrap')
    const again = await checkSandbox({ paths: this.#paths, env: this.#io.env, socketRoots: overrides(this.#io.env).socketRoots })
    report.note(again.kind === 'works' ? 'Applied: bwrap can make its sandbox now.' : 'Applied, but bwrap still cannot make its sandbox; see below.')
    return again
  }

  /** Step 2: the pinned dsh, from the lockfile, and Fieldbook's core beside its pin. */
  async #install(computer: Computer, source: CoreSource, pin: PinJson): Promise<InstalledCore> {
    const report = this.#report
    const env = this.#io.env
    report.step(2, "DeepSeek Harness and Fieldbook's core")
    const root = this.#paths.dshDir(pin.dsh.version)
    const takes = dshDownload(this.#io.platform ?? process.platform)
    let intact = computer.dshIntact
    let stats = computer.dshStats
    if (!this.#options.dryRun) {
      const leftovers = await removeLeftovers(this.#paths)
      for (const leftover of leftovers.removed) report.detail(`removed ${leftover}, left by an install that was stopped`)
      for (const leftover of leftovers.restored) report.detail(`put back ${leftover}, an install a rename back had left set aside`)
      for (const leftover of leftovers.kept) report.detail(`left ${leftover} where it is for now: it could not be removed or put back`)
      // An install put back is checked again: whole, it needs no npm.
      if (leftovers.restored.length > 0 && !intact) {
        const again = await inspectDshInstall(root, source.pinDir, pin.dsh.version)
        intact = again.problems.length === 0
        stats = intact ? again.stats : undefined
      }
    }
    if (intact) {
      if (stats !== undefined && !this.#options.dryRun) await writeDshStats(root, stats)
      report.ok(`DeepSeek Harness ${pin.dsh.version} is installed, and whole, in ${tilde(root, env)}`)
    } else if (this.#options.dryRun) {
      report.note(`Would install DeepSeek Harness ${pin.dsh.version} in ${tilde(root, env)} from Fieldbook's lockfile (${takes}).`)
    } else {
      if (!(await this.#confirm(`Install DeepSeek Harness ${pin.dsh.version} in ${tilde(root, env)} (${takes})?`, true))) {
        throw new StepFailed(EXIT.install, 'DeepSeek Harness was not installed: you said no.', ['Run fieldbook setup again when you are ready.'])
      }
      await this.#stopIdleAgent('to replace DeepSeek Harness')
      report.note(`Installing DeepSeek Harness ${pin.dsh.version} from Fieldbook's lockfile (${takes}): each package from the npm registry, checked against the lockfile's hash; no package's install script runs...`)
      const started = Date.now()
      let installer = { by: 'tarballs' } as DshInstaller
      // A stop (Ctrl-C, SIGTERM, SIGHUP, or with --events the end of stdin) stops npm, and nothing of the install is kept.
      const stop = new AbortController()
      this.#stopsItself += 1
      const listening = this.#signals().on(() => stop.abort())
      const unlisten = (): void => {
        this.#stopsItself -= 1
        listening()
      }
      try {
        await installDsh({
          paths: this.#paths,
          pinDir: source.pinDir,
          version: pin.dsh.version,
          nodePath: computer.nodePath,
          env,
          signal: stop.signal,
          ...(this.#readAhead(computer, pin) ?? {}),
          onInstaller: (how) => (installer = how),
          onOutput: (line) => report.detail(line),
          onProgress: (seconds) => {
            report.note(`still installing (${seconds} s)`)
            this.#events({ type: 'installing', seconds })
          },
        })
      } catch (error) {
        if (stop.signal.aborted) throw new Cancelled('install')
        if (!(error instanceof DshInstallError)) throw error
        const fix = error.inUseFix ?? error.fix
        if (fix !== undefined) throw new StepFailed(EXIT.install, `DeepSeek Harness could not be installed: ${error.message}`, [fix])
        throw new StepFailed(EXIT.install, `DeepSeek Harness could not be installed: ${error.message}`, [
          `What the install said is in ${tilde(join(this.#paths.stateDir, 'setup.log'), env)}. Check the network connection to registry.npmjs.org (and the proxy, if one is set), then run setup again.`,
        ])
      } finally {
        unlisten()
      }
      const seconds = Math.round((Date.now() - started) / 1000)
      report.ok(`Installed DeepSeek Harness ${pin.dsh.version} in ${tilde(root, env)} (${seconds} s, ${installer.by === 'tarballs' ? "by Fieldbook's installer, each package checked against the lockfile's hash" : 'with npm ci'})`)
      if (installer.by === 'npm' && installer.why !== undefined) report.note(`npm ci did the install, as Fieldbook's own installer could not: ${installer.why}.`)
      this.#changes.push(`installed DeepSeek Harness ${pin.dsh.version}`)
    }
    let core
    try {
      core = await installCore(this.#paths, source, VERSION, { dryRun: this.#options.dryRun })
    } catch (error) {
      throw new StepFailed(EXIT.install, `Fieldbook's core could not be installed: ${error instanceof Error ? error.message : String(error)}`, ["Run setup.sh from Fieldbook's release bundle again."])
    }
    if (!core.changed) report.ok(`Fieldbook's core ${VERSION} is installed in ${tilde(dirname(core.file), env)}`)
    else if (this.#options.dryRun) report.note(`Would install Fieldbook's core ${VERSION} in ${tilde(dirname(core.file), env)}.`)
    else {
      report.ok(`Installed Fieldbook's core ${VERSION} in ${tilde(dirname(core.file), env)}`)
      this.#changes.push(`installed Fieldbook's core ${VERSION}`)
    }
    return core
  }

  /**
   * Windows, where the sandbox's accounts are set up for this person (so its group is there): DeepSeek Harness's new
   * folder given the group's read entry before npm writes into it (windows-setup.ts grantDshReadAhead), which step 2's
   * grants then find there.
   */
  #readAhead(computer: Computer, pin: PinJson): Pick<InstallDshOptions, 'prepareFolder'> | undefined {
    if (!isWindowsFinding(computer.sandbox) || computer.sandbox.accountsReady !== true || this.#options.dryRun) return undefined
    const target = this.#paths.dshDir(pin.dsh.version)
    return {
      prepareFolder: async (folder) => {
        const given = await grantDshReadAhead(this.#run(), this.#systemRoot(), folder, { record: (sid) => recordReadAhead(this.#paths, target, sid, { lockWaitMs: this.#io.accessLockWaitMs }) })
        if ('failed' in given) return { remake: `the sandbox's read entry could not be given ahead (${given.failed}); it is given after the install` }
        this.#readAheadSid = given.sid
        return { done: "the sandbox's read entry given to its folder ahead" }
      },
    }
  }

  /**
   * Step 3: the server, by its name, confirmed as Outcrop; over HTTPS where it offers it: with its own certificate
   * authority, once its fingerprint is confirmed (moveToHttps), or with one this computer trusts already. Where the
   * token is to come from pairing, which gives the fingerprint, the move waits for it (step 4).
   */
  async #findServer(): Promise<Server> {
    const report = this.#report
    report.step(3, 'The server')
    this.#stepCode = EXIT.server
    const current = await this.#currentConfig()
    let given = this.#options.server ?? current?.server.url
    if (given === undefined) {
      if (!this.#io.interactive) throw new StepFailed(EXIT.server, 'No server was given.', ["Give its name: --server YOUR-SERVER.local (the name in your Outcrop console's address)."])
      given = await this.#asker().line("Your Outcrop server's name or address (the one in its console's address, such as YOUR-SERVER.local): ")
    }
    // A server set up with HTTPS stays on HTTPS unless asked otherwise: setup never moves it to HTTP silently.
    const sameHost = current !== undefined && sameServerHost(current.server.url, given)
    const scheme = this.#options.scheme === 'auto' && sameHost && current.server.url.startsWith('https://') ? 'https' : this.#options.scheme
    // The authority kept for this server, for its HTTPS address.
    const kept = sameHost ? await this.#keptCa(current) : undefined
    // Where the kept authority no longer works (its file is not as it should be, or the server's certificate is not
    // signed by it), the authority is fetched again from the server's plain HTTP address, which config.json remembers.
    const refetchFrom = sameHost && given === current.server.url && current.server.caSha256 !== undefined ? current.server.httpUrl : undefined
    let found: ServerFound
    try {
      if (kept === undefined && refetchFrom !== undefined) {
        report.note(`Fetching the server's certificate authority again from ${refetchFrom}, to compare it with the one Fieldbook kept.`)
        found = await findServer(refetchFrom, 'https')
      } else {
        try {
          found = await findServer(given, scheme, { trust: kept?.trust })
        } catch (error) {
          if (!(error instanceof ServerProblem && error.certificate && refetchFrom !== undefined)) throw error
          report.warn(error.message)
          report.note(`Fetching the server's certificate authority again from ${refetchFrom}, to compare it with the one Fieldbook kept.`)
          found = await findServer(refetchFrom, 'https')
        }
      }
    } catch (error) {
      const hostName = new URL(normalizeServer(given)).hostname
      const again = kept === undefined && sameHost && current.server.caSha256 !== undefined && given.startsWith('https://')
      if (error instanceof ServerProblem) throw new StepFailed(EXIT.server, error.message, again ? [changedCaFix(hostName, current.server.httpUrl)] : error.fix)
      if (error instanceof ServerAddressError) throw new StepFailed(EXIT.server, error.message)
      throw error
    }
    let server: Server = kept !== undefined && new URL(found.url).origin === kept.trust.origin ? { ...found, ca: kept.ca, httpUrl: current?.server.httpUrl } : found
    report.ok(`${server.url} is ${describeFound(server.health)}${server.ca === undefined ? '' : ", over HTTPS with the server's own certificate authority, which Fieldbook keeps for it"}`)
    this.#existingHttp = sameHost && current.server.url.startsWith('http://')
    if (server.offersCa !== undefined && scheme !== 'http') {
      const expected = await this.#expectedCa(current, sameHost, server.url)
      if (await this.#willPair(server, current, expected)) {
        this.#httpsAfterPairing = true
        report.note('It offers HTTPS with a certificate authority of its own: Fieldbook moves to it once this computer is paired, checking the authority against the fingerprint pairing gives.')
      } else {
        server = await this.#moveToHttps(server, server.offersCa.httpsUrl, expected)
      }
    }
    if (server.httpNote !== undefined) report.warn(server.httpNote)
    if (current !== undefined && current.server.url !== server.url && !this.#httpsAfterPairing) report.note(`Until now Fieldbook used ${current.server.url}.`)
    return server
  }

  /**
   * The fingerprint the server's authority must have, where one came another way: --ca-sha256; the one config.json
   * keeps for this server; or the one pairing gave with the token this computer has for it (token-ca).
   */
  async #expectedCa(current: FieldbookConfig | undefined, sameHost: boolean, serverUrl: string): Promise<Expected | undefined> {
    if (this.#options.caSha256 !== undefined) return { sha256: this.#options.caSha256, from: 'option' }
    if (current?.server.caSha256 !== undefined && sameHost) return { sha256: current.server.caSha256, from: 'kept' }
    // The fingerprint kept with the stored token, for the server that token is for (a run that paired and stopped
    // before config.json was written leaves only the token's own note of its server).
    const paired = await readTokenCa(this.#paths)
    if (paired === undefined || !(await tokenIsFor(this.#paths, serverUrl, current?.server.url)).ok) return undefined
    return { sha256: paired, from: 'pairing' }
  }

  /** The server's certificate authority Fieldbook keeps, where config.json names one and the file is that one. */
  async #keptCa(current: FieldbookConfig): Promise<{ readonly ca: ServerCa; readonly trust: ServerTrust } | undefined> {
    const expected = current.server.caSha256
    if (expected === undefined) return undefined
    const read = await readServerCa(this.#paths.serverCa(expected), expected)
    if (!read.ok) {
      this.#report.warn(read.problem.message.replace(/ Run fieldbook setup again:.*$/, ''))
      return undefined
    }
    if (read.accessNotChecked !== undefined) this.#report.warn(read.accessNotChecked)
    return { ca: read.ca, trust: { origin: new URL(current.server.url).origin, ca: read.ca.pem } }
  }

  /**
   * Whether step 4 will pair: no token file, a server that can pair, someone to approve it with (a terminal, or
   * --pair), and either no stored token for this server, or --pair where no fingerprint of the server's authority came
   * another way: pairing again brings one (the stored token is kept otherwise, and step 4 says so).
   */
  async #willPair(server: Server, current: FieldbookConfig | undefined, expected: Expected | undefined): Promise<boolean> {
    if (this.#options.tokenFile !== undefined || !canPair(server.health)) return false
    if (!this.#io.interactive && !this.#options.pair) return false
    const stored = await readToken(this.#paths.credentialsFile).catch(() => undefined)
    const fits = stored !== undefined && (await tokenIsFor(this.#paths, server.offersCa?.httpsUrl ?? server.url, current?.server.url)).ok
    if (!fits) return expected === undefined
    this.#pairAgain = this.#options.pair && (expected === undefined || expected.from === 'pairing')
    return this.#pairAgain
  }

  /**
   * Move to the server's HTTPS address, trusting the certificate authority it gives (fetched from its CA route): only
   * once its fingerprint matches one that came another way, and only once the server answers over HTTPS with it.
   * The fingerprint pairing gave is enough by itself only for an authority whose name constraints keep it to this
   * server's names (isLimitedTo); any other (a StartOS root) the person must compare at a terminal, or give with
   * --ca-sha256, and setup says it is trusted beyond this server. Nothing is written here: step 5 writes the authority
   * and config.json.
   */
  async #moveToHttps(server: Server, httpsUrl: string, expected: Expected | undefined): Promise<Server> {
    const report = this.#report
    const code = this.#stepCode
    const host = new URL(server.url).hostname
    // What is on disk when this step stops: pairing stored its token already.
    const nothing = this.#pairedStored ? `Fieldbook trusts nothing it sent; it stored only the token pairing gave (in ${tilde(this.#paths.credentialsFile, this.#io.env)}), with the fingerprint pairing gave, which the next run checks the server's authority against.` : 'Fieldbook trusts nothing it sent, and wrote nothing.'
    let ca: ServerCa
    try {
      ca = await fetchServerCa(server.url, { timeoutMs: 10_000 })
    } catch (error) {
      throw new StepFailed(code, `${host} offers HTTPS, but Fieldbook could not fetch the certificate authority that signs it: ${sentence(error)}${this.#pairedStored ? ` ${nothing}` : ''}`, [
        `Run fieldbook setup again in a moment; or keep plain HTTP: --server ${host} --http.`,
      ])
    }
    const limited = isLimitedTo(ca, new URL(httpsUrl).hostname)
    let confirmed = false
    if (expected !== undefined && ca.sha256 === expected.sha256) {
      // Pairing's word is enough only for an authority that can sign for nothing but this server.
      confirmed = expected.from !== 'pairing' || limited
      if (!confirmed) report.warn(`The certificate authority ${host} gives has the fingerprint pairing gave, but it is not limited to this server's names: it can sign for any site. Fieldbook takes it only once you compare it with the console's.`)
    } else if (expected !== undefined && expected.from !== 'kept') {
      const named = expected.from === 'pairing' ? 'the fingerprint pairing gave' : 'the fingerprint given with --ca-sha256'
      throw new StepFailed(code, `The certificate authority ${host} sent is not the one ${named} names: its fingerprint is ${ca.sha256}, and ${expected.sha256} was expected. Something on the network may be between this computer and the server. ${nothing}`, [
        `Compare the fingerprint with the one from ${FINGERPRINT_FROM}, then run fieldbook setup again${expected.from === 'pairing' ? ' with --pair (to pair again)' : ''}; or keep plain HTTP: --server ${host} --http.`,
      ])
    } else if (expected !== undefined) {
      report.warn(`The server's certificate authority has changed: Fieldbook kept one with the fingerprint ${expected.sha256}, and ${host} now gives ${ca.sha256}.`)
    }
    if (!confirmed) {
      const where = `the one from ${FINGERPRINT_FROM}`
      if (!this.#io.interactive) {
        if (this.#existingHttp && expected === undefined && this.#options.scheme === 'auto') {
          return {
            ...server,
            offersCa: undefined,
            httpNote: `${host} offers HTTPS now, with a certificate authority of its own; Fieldbook stays on plain HTTP until its fingerprint is compared with ${where}. Run fieldbook setup in a terminal, or give it: --ca-sha256 FINGERPRINT.`,
          }
        }
        this.#events({ type: 'compare', host, sha256: ca.sha256, limited })
        throw new StepFailed(code, `${host} offers HTTPS with a certificate authority of its own, and Fieldbook trusts it only once its fingerprint is compared with ${where}. There is no terminal to compare it on.${this.#pairedStored ? ` ${nothing}` : ''}`, [
          `Give the fingerprint the console shows: --ca-sha256 FINGERPRINT${limited && !this.#pairedStored && canPair(server.health) ? '; or pair this computer (--pair), which brings it' : ''}; or keep plain HTTP: --server ${host} --http.`,
        ])
      }
      report.note(`${host} offers HTTPS with a certificate authority of its own. Before Fieldbook trusts it, compare its fingerprint with ${where}:`)
      report.more('', `SHA-256  ${ca.sha256}`, '')
      if (!(await this.#asker().yesNo('Is it the same fingerprint?', false))) {
        throw new StepFailed(code, `The fingerprints differ, or were not compared. ${nothing}`, [
          `If they differ, something on the network may be between this computer and the server. Run fieldbook setup again once they match; or keep plain HTTP: --server ${host} --http.`,
        ])
      }
    }
    // It must answer over HTTPS with this authority before anything is written.
    const trust: ServerTrust = { origin: new URL(httpsUrl).origin, ca: ca.pem }
    let health
    try {
      health = await outcropHealth(httpsUrl, true, trust)
    } catch (error) {
      throw new StepFailed(code, `${httpsUrl} does not answer over HTTPS with the server's certificate authority: ${sentence(error)}${this.#pairedStored ? ` ${nothing}` : ''}`, [
        `Run fieldbook setup again in a moment; or keep plain HTTP: --server ${host} --http.`,
      ])
    }
    report.ok(`HTTPS: ${httpsUrl} answers, signed by the server's own certificate authority (SHA-256 ${ca.sha256}), which Fieldbook's own requests trust for this server alone, never in the system's store`)
    if (limited) report.more(trustNote(true))
    else report.warn(UNLIMITED_NOTE, trustNote(false))
    return { url: httpsUrl, health, httpNote: undefined, ca, httpUrl: server.url }
  }

  /** Step 4: this computer's token, which the server must accept: the one it has, one given, or one from pairing. */
  async #getToken(found: Server): Promise<{ readonly token: string; readonly changed: boolean; readonly status: OutcropStatus | null; readonly server: Server }> {
    const report = this.#report
    const env = this.#io.env
    report.step(4, 'The token')
    this.#stepCode = EXIT.token
    let server = found
    let stored: string | undefined
    try {
      stored = await readToken(this.#paths.credentialsFile)
    } catch (error) {
      if (!(error instanceof CredentialsError)) throw error
      throw new StepFailed(EXIT.token, error.message)
    }
    let token: string
    let from: 'file' | 'stored' | 'typed' | 'paired'
    // The stored token goes only to the server it was stored for (token-host.ts).
    const storedFits = stored === undefined ? undefined : await tokenIsFor(this.#paths, server.url, (await this.#currentConfig())?.server.url)
    // --pair with web search on, and a token the server says may not use the web tools: paired again, asking for them.
    // The same with --allow-switch, and a token that may not switch the model.
    let forWeb = false
    let forSwitch = false
    const web = await this.#webSearch()
    const allowSwitch = await this.#allowSwitch(server)
    if (!this.#pairAgain && this.#options.pair && stored !== undefined && storedFits?.ok === true && canPair(server.health) && (web || allowSwitch)) {
      const scopes = (await getStatus(server.url, stored, { health: server.health, timeoutMs: 10_000, trust: trustOf(server) }).catch(() => null))?.you.token.scopes
      const known = scopes !== null && scopes !== undefined
      forWeb = web && known && !scopes.includes('web')
      forSwitch = allowSwitch && known && !scopes.includes('switch') && !scopes.includes('admin')
      this.#pairAgain = forWeb || forSwitch
    }
    if (this.#options.tokenFile !== undefined) {
      token = await readTokenFile(this.#options.tokenFile)
      from = 'file'
    } else if (this.#options.tokenStdin === true) {
      token = await readTokenLine(this.#io)
      from = 'typed'
    } else if (stored !== undefined && storedFits?.ok === true && !this.#pairAgain) {
      token = stored
      from = 'stored'
      if (this.#options.pair) report.note('--pair: this computer has a token for this server already, and the fingerprint of its certificate authority came another way, so the token is kept and no new one is asked for.')
    } else {
      const target = originOf(server.url) ?? server.url
      const other = forWeb
        ? "--pair with web search on: the server says this computer's token may not use the web tools, so Fieldbook pairs again, asking for them too."
        : forSwitch
        ? "--pair, with switching the model allowed: the server says this computer's token may not switch its model, so Fieldbook pairs again, asking for that too."
        : this.#pairAgain
        ? '--pair: Fieldbook knows no fingerprint of the server\'s certificate authority but one pairing gave, so it pairs again to have the server give it with a new token.'
        : stored === undefined
          ? undefined
          : `This computer's token was stored for ${storedFits?.storedFor ?? 'another server'}, so Fieldbook does not send it to ${target}.`
      const got = await this.#newToken(server, other)
      if (got === undefined) return { token: '', changed: false, status: null, server }
      ;({ token, server } = got)
      from = got.from
    }
    this.#log?.addSecret(token)
    // A token given or typed while the move to HTTPS waits for pairing: moved now, with the fingerprint compared, so
    // that it goes to the server over HTTPS.
    if (this.#httpsAfterPairing && server.offersCa !== undefined) server = await this.#moveToHttps(server, server.offersCa.httpsUrl, undefined)
    this.#httpsAfterPairing = false
    for (;;) {
      try {
        await checkToken(server.url, token, { timeoutMs: 15_000, trust: trustOf(server) })
        break
      } catch (error) {
        if (!(error instanceof OutcropError)) throw error
        const refused = error.code === 'unauthorized' || error.code === 'forbidden' || error.code === 'bad-token'
        // At a terminal the person is asked; with --pair, the server can pair, and the token it refused is replaced so.
        if (refused && from === 'stored' && (this.#io.interactive || (this.#options.pair && canPair(server.health)))) {
          const got = await this.#newToken(server, `The server does not accept the token this computer has: ${error.message}`)
          if (got === undefined) return { token: '', changed: false, status: null, server }
          ;({ token, server } = got)
          this.#log?.addSecret(token)
          from = got.from
          continue
        }
        throw new StepFailed(EXIT.token, `${from === 'stored' ? 'The token this computer has' : from === 'paired' ? 'The token pairing gave, which is stored,' : 'The token'} did not work: ${error.message}`, [
          from === 'stored' ? 'Give a new one: --token-file FILE, or pair: --pair.' : from === 'paired' ? 'Run fieldbook setup again with --pair to pair again.' : 'Check that it is the whole token, for this server.',
        ])
      }
    }
    const status = await getStatus(server.url, token, { health: server.health, timeoutMs: 10_000, trust: trustOf(server) }).catch(() => null)
    this.#events({ type: 'token', name: status?.you.token.name ?? null, scopes: status?.you.token.scopes ?? null })
    const name = status?.you.token.name
    const accepted = `The server accepts ${from === 'stored' ? "this computer's token" : 'the token'}${name === null || name === undefined ? '' : ` (it is called "${name}" there)`}`
    const changed = token !== stored
    if (!changed || from === 'paired') {
      // The server accepted it: the note says this server, whatever it said before (another name of the same server,
      // HTTPS now, a note of a host alone, or none). A paired token was stored as it came.
      if (!this.#options.dryRun && (await readTokenHost(this.#paths)) !== originOf(server.url)) await writeTokenHost(this.#paths, server.url)
      report.ok(`${accepted}${server.url.startsWith('https://') ? ' over HTTPS' : ''}; it is stored in ${tilde(this.#paths.credentialsFile, env)}`)
    } else if (this.#options.dryRun) {
      report.ok(`${accepted}. Would store it in ${tilde(this.#paths.credentialsFile, env)}.`)
    } else {
      await this.#stopIdleBeforeWriting()
      try {
        await writeToken(this.#paths.credentialsFile, token)
        await writeTokenHost(this.#paths, server.url)
        // A token given another way came with no fingerprint from pairing.
        await writeTokenCa(this.#paths, undefined)
      } catch (error) {
        if (!(error instanceof CredentialsError)) throw error
        throw new StepFailed(EXIT.token, error.message)
      }
      report.ok(`${accepted}. Stored it in ${tilde(this.#paths.credentialsFile, env)}, which only you can read.`)
      this.#changes.push('stored the token')
    }
    return { token, changed, status, server }
  }

  /**
   * A new token: by pairing, where the server can and someone can approve it (offered first at a terminal; --pair
   * without one), or pasted. `why`: why the one stored will not do.
   * @returns the token and the server, which pairing may have moved to HTTPS; `undefined` in a dry run that would pair.
   */
  async #newToken(found: Server, why: string | undefined): Promise<{ readonly token: string; readonly server: Server; readonly from: 'typed' | 'paired' } | undefined> {
    const report = this.#report
    const pairing = canPair(found.health)
    let server = found
    if (!this.#io.interactive) {
      if (pairing && this.#options.pair) {
        if (why !== undefined) report.note(why)
        return this.#pair(server)
      }
      const target = originOf(server.url) ?? server.url
      throw new StepFailed(EXIT.token, why ?? 'This computer has no token for the server.', [
        why === undefined
          ? `Give one: ${pairing ? '--pair (setup prints a code to approve in the Outcrop console), or ' : ''}--token-file FILE, a file with the token alone on one line. Make one in the Outcrop console (Tokens).`
          : `Give the token for ${target}: ${pairing ? '--pair, or ' : ''}--token-file FILE, a file with the token alone on one line. Make one in its Outcrop console (Tokens).`,
      ])
    }
    if (why !== undefined) report.note(why)
    if (pairing && (this.#options.pair || (await this.#asker().yesNo('Pair this computer with the server? You approve it in the Outcrop console. (No: paste a token made there instead.)', true)))) {
      const paired = await this.#pair(server)
      if (paired === undefined || paired.token !== '') return paired
      // Pairing gave way to pasting (it is not open, and the person chose to paste).
      server = paired.server
    } else if (!pairing) {
      report.note('This server cannot pair computers (it is older than pairing): paste a token made in its Outcrop console, under Tokens.')
    }
    if (this.#httpsAfterPairing && server.offersCa !== undefined) server = await this.#moveToHttps(server, server.offersCa.httpsUrl, undefined)
    this.#httpsAfterPairing = false
    const target = originOf(server.url) ?? server.url
    const token = await this.#asker().hidden(`Paste this computer's token for ${target} (made in its Outcrop console, under Tokens; it is not shown): `)
    return { token, server, from: 'typed' }
  }

  /**
   * Pair: ask under this computer's name, show the code, wait for the approval (Ctrl-C stops), store the token as a
   * pasted one is stored, with the fingerprint pairing gave beside it, then move to HTTPS with that fingerprint.
   * @returns the token and the server; a token of '' when pairing is not open and the person chose to paste instead;
   * `undefined` in a dry run.
   */
  async #pair(found: Server): Promise<{ readonly token: string; readonly server: Server; readonly from: 'paired' } | undefined> {
    const report = this.#report
    let server = found
    const host = new URL(server.url).hostname
    // With web search on, the token is asked for the web tools too; with --allow-switch, to switch the model too. The
    // console's approver can take either away.
    const web = await this.#webSearch()
    const allowSwitch = await this.#allowSwitch(server)
    if ((await this.#allowSwitchChosen()) && !allowSwitch) report.note(`Switching the model: ${host} cannot be asked to switch its model (its Outcrop is older than that), so the token is not asked for it.`)
    const wants: PairWants = web ? (allowSwitch ? ['inference', 'web', 'switch'] : ['inference', 'web']) : allowSwitch ? ['inference', 'switch'] : ['inference']
    if (this.#options.dryRun) {
      const also = allowSwitch ? `, asking that it may switch the server's model too` : ''
      report.note(`Would pair this computer with ${host}: ask for a token under its name${also}, show the code to approve in the Outcrop console, and store the token once approved.`)
      return undefined
    }
    // Pairing ends in a token to store: the agent is stopped first where idle, and pairing refused while a session runs.
    await this.#stopIdleBeforeWriting()
    const name = await this.#pairingName()
    const stop = new AbortController()
    this.#stopsItself += 1
    const listening = this.#signals().on(() => stop.abort())
    const unlisten = (): void => {
      this.#stopsItself -= 1
      listening()
    }
    // One connection to one address for the whole pairing: the server gives the token only to the address that asked.
    const connection = pairingConnection(server.url)
    const options = { fetch: connection.fetch, trust: trustOf(server), timeoutMs: 15_000, signal: stop.signal }
    const revoke = (tokenName: string | undefined): string =>
      `The server may have made a token for this computer that nobody holds: revoke the token named "${tokenName ?? name}" in the Outcrop console (Tokens), then run fieldbook setup again.`
    let paired: PairedToken
    try {
      for (;;) {
        let request: PairRequest
        try {
          request = await askToPair(server.url, { name, wants }, options)
        } catch (error) {
          if (stop.signal.aborted) throw this.#stoppedPairing()
          if (error instanceof PairingError && error.reason === 'closed') {
            if (!this.#io.interactive) throw new StepFailed(EXIT.token, `Pairing is not open on ${host}.`, [`${HOW_TO_OPEN} Then run setup again: pairing stays open for ten minutes.`], 'pairing-closed')
            report.warn(`Pairing is not open on ${host}.`, HOW_TO_OPEN)
            if (await this.#asker().yesNo('Ask again? (No: paste a token made in the console instead.)', true)) continue
            return { token: '', server, from: 'paired' }
          }
          if (error instanceof PairingError) throw new StepFailed(EXIT.token, error.message, ['Run fieldbook setup again; or give a token made in the console: --token-file FILE.'])
          if (error instanceof OutcropError) throw new StepFailed(EXIT.token, `Fieldbook could not ask ${host} to pair: ${error.message}`)
          throw error
        }
        this.#showCode(request, host)
        this.#events({ type: 'pairing', host, code: request.code, name: request.name, wants: request.wants, expiresAt: request.expiresAt })
        let minutesShown = Math.ceil((request.expiresAt - Date.now()) / 60_000)
        let outcome
        try {
          outcome = await waitForApproval(server.url, request, {
            ...options,
            onWaiting: (msLeft) => {
              const minutes = Math.ceil(msLeft / 60_000)
              if (minutes < minutesShown) {
                minutesShown = minutes
                report.note(`Still waiting for the approval (${minutes <= 1 ? 'less than a minute' : `${minutes} min`} left)...`)
              }
            },
            onTrouble: (error) => report.note(`The server did not answer (${error.message}); asking again.`),
          })
        } catch (error) {
          if (stop.signal.aborted) throw this.#stoppedPairing()
          // The server answered what no Outcrop server sends while this computer waited: if it had approved it, a
          // token may be left that nobody holds.
          if (error instanceof PairingLostError) throw new StepFailed(EXIT.token, `${error.message} Nothing was stored.`, [revoke(error.tokenName)])
          if (error instanceof OutcropError) throw new StepFailed(EXIT.token, `Waiting for the approval stopped: ${error.message} Nothing was stored.`, [`If it was approved meanwhile: ${revoke(request.name)}`])
          throw error
        }
        if (outcome.state === 'approved') {
          paired = outcome.paired
          break
        }
        if (outcome.state === 'cancelled') throw this.#stoppedPairing()
        if (outcome.state === 'rejected') {
          throw new StepFailed(EXIT.token, 'The request to pair was rejected in the Outcrop console, so this computer has no token.', ['Run fieldbook setup again to ask again; or give a token made in the console: --token-file FILE.'], 'pairing-rejected')
        }
        const ended = outcome.state === 'expired' ? 'The request to pair ended before it was approved (pairing is open for ten minutes at most, and an approved token waits two to be collected).' : 'The server no longer knows the request to pair (it restarted, or answered it already).'
        if (!this.#io.interactive) throw new StepFailed(EXIT.token, ended, [`Start over: ${HOW_TO_OPEN} Then run setup again.`], 'pairing-ended')
        report.warn(ended)
        if (!(await this.#asker().yesNo('Ask again?', true))) throw new StepFailed(EXIT.token, 'This computer has no token for the server.', ['Run fieldbook setup again; or give a token made in the console: --token-file FILE.'])
      }
    } finally {
      unlisten()
      connection.close()
    }
    // Stored at once, exactly as a pasted token is: the server gives it once. The fingerprint pairing gave goes beside
    // it, for this run's move to HTTPS and, should that stop, the next run's.
    this.#log?.addSecret(paired.token)
    await this.#stopIdleBeforeWriting()
    try {
      await writeToken(this.#paths.credentialsFile, paired.token)
      await writeTokenHost(this.#paths, server.url)
      await writeTokenCa(this.#paths, paired.https?.caSha256 ?? undefined)
    } catch (error) {
      throw new StepFailed(EXIT.token, `The token pairing gave could not be stored: ${error instanceof Error ? error.message : String(error)}`, [revoke(paired.name ?? name)])
    }
    this.#pairedStored = true
    this.#changes.push('paired this computer and stored its token')
    this.#events({ type: 'paired', name: paired.name ?? name, scopes: paired.scopes })
    const scopes = paired.scopes.length === 0 ? '' : `; it may use: ${paired.scopes.map((scope) => (scope === 'inference' ? 'the model' : scope === 'web' ? 'the web tools' : scope === 'switch' ? "switching the server's model" : scope)).join(', ')}`
    const networks = paired.networks.length === 0 ? '' : `; from ${paired.networks.join(', ')}`
    report.ok(`Approved: the server made a token for this computer, called "${paired.name ?? name}"${scopes}${networks}. Stored it in ${tilde(this.#paths.credentialsFile, this.#io.env)}, which only you can read.`)
    if (paired.replaced !== null) report.note(`It replaces the token "${paired.replaced}", which the server has revoked.`)
    if ((wants as readonly string[]).includes('switch') && !paired.scopes.includes('switch') && !paired.scopes.includes('admin')) {
      report.warn(
        "The token may not switch the server's model: the approver left that out.",
        'Give the token "Switch the model" in the Outcrop console (Tokens), or run fieldbook setup --pair again and approve it with that line.',
      )
    }
    // HTTPS, with the authority pairing named.
    if (server.url.startsWith('http://') && this.#options.scheme !== 'http') {
      if (paired.https?.caSha256 !== null && paired.https?.caSha256 !== undefined) {
        server = await this.#moveToHttps(server, `https://${host}:${paired.https.port}`, { sha256: paired.https.caSha256, from: 'pairing' })
      } else if (server.offersCa !== undefined) {
        server = await this.#moveToHttps(server, server.offersCa.httpsUrl, undefined)
      } else if (paired.https !== null) {
        // No authority of its own to give (StartOS without its root): HTTPS where this computer trusts it already.
        const httpsUrl = `https://${host}:${paired.https.port}`
        const health = await outcropHealth(httpsUrl, true).catch(() => undefined)
        if (health !== undefined) {
          server = { url: httpsUrl, health, httpNote: undefined }
          report.ok(`HTTPS: ${httpsUrl} answers, with a certificate this computer trusts`)
        }
      }
    }
    this.#httpsAfterPairing = false
    return { token: paired.token, server, from: 'paired' }
  }

  /** The name to pair under: the computer's host name, as the server's rule has it; changed at a terminal if wished. */
  async #pairingName(): Promise<string> {
    const suggested = pairingName(this.#io.hostName ?? hostname())
    if (!this.#io.interactive) return suggested
    for (;;) {
      const typed = await this.#asker().line(`This computer's name on the server [${suggested}]: `)
      if (typed === '') return suggested
      if (isPairingName(typed)) return typed
      this.#io.err('A name is 1 to 64 letters, digits, spaces or . _ @ -, starting with a letter or a digit.\n')
    }
  }

  /** The code, large, and where to approve it; without a terminal, also alone on a plain line of its own. */
  #showCode(request: PairRequest, host: string): void {
    const report = this.#report
    const minutes = Math.max(1, Math.ceil((request.expiresAt - Date.now()) / 60_000))
    if (!this.#io.interactive) report.say(`Pairing code: ${request.code}`)
    report.note(`Approve this computer in ${host}'s Outcrop console. Its code:`)
    report.say('')
    report.say(`        ${request.code.split('-').map((part) => part.split('').join(' ')).join('  -  ')}`)
    report.say('')
    report.note(`It asks to be called "${request.name}", and to use ${request.wants.includes('web') ? 'the model and the web tools' : 'the model'}. ${howToApprove(request.code)}`)
    report.note(`Waiting for the approval (${minutes} min left${this.#io.interactive ? '; Ctrl-C stops' : ''})...`)
  }

  #stoppedPairing(): Cancelled {
    this.#report.note('Stopped waiting for the approval. Nothing was stored; a token approved now is revoked by the server after two minutes.')
    return new Cancelled('waiting')
  }

  /** Step 5: config.json, install.json and the patch, each written only where it is not already so. */
  async #configure(computer: Computer, core: InstalledCore, pin: PinJson, server: Server, token: { readonly status: OutcropStatus | null }): Promise<{ readonly config: FieldbookConfig; readonly patch: string }> {
    const report = this.#report
    const env = this.#io.env
    report.step(5, 'The configuration')
    const current = await this.#currentConfig()
    const requested = this.#options.network
    // The person's choice, now or from before, kept as it is; what the sandbox gives now is worked out from it.
    const chosen = requested ?? current?.options.commandsNetworkChosen
    const network = commandsNetwork(chosen, current?.options.commandsNetwork, computer.sandbox)
    const base = defaultConfig(server.url)
    const config: FieldbookConfig = {
      ...base,
      server: server.ca === undefined ? base.server : { ...base.server, caSha256: server.ca.sha256, ...(server.httpUrl === undefined ? {} : { httpUrl: server.httpUrl }) },
      model: modelOf(server, token.status, base.model),
      options: optionsFor(current?.options, network, chosen, this.#options.webSearch, this.#options.allowSwitch),
    }
    this.#events({ type: 'server', url: config.server.url, model: config.model.id, context: config.model.contextWindow })
    this.#events({ type: 'network', setting: network, chosen: chosen ?? null })
    this.#events({ type: 'web', on: config.options.webSearch === true })
    const networkWords = commandsNetworkWords(network)
    // The server's certificate authority before config.json, in a file named after its fingerprint: a run stopped
    // between the two leaves config.json naming the file it named before, which is still there.
    const ca = server.ca
    if (ca !== undefined) {
      const file = this.#paths.serverCa(ca.sha256)
      const kept = await readServerCa(file, ca.sha256)
      if (kept.ok && kept.accessNotChecked !== undefined) report.warn(kept.accessNotChecked)
      const scope = isLimitedTo(ca, new URL(server.url).hostname) ? `which its name constraints keep to ${new URL(server.url).hostname}` : 'not limited to the server\'s names'
      await this.#write("the server's certificate authority", kept.ok, `SHA-256 ${ca.sha256}, ${scope}`, () => writeServerCa(file, ca), file)
    }
    await this.#write('config.json', current !== undefined && canonicalJson(current) === canonicalJson(config), `server ${config.server.url}, ${networkWords}`, () => saveConfig(this.#paths.configJson, config), this.#paths.configJson)
    // Then every other authority's file goes: the one config.json named before, or one a stopped run left.
    for (const stale of await staleServerCas(this.#paths.configDir, ca === undefined ? undefined : this.#paths.serverCa(ca.sha256))) {
      if (this.#options.dryRun) report.note(`Would remove ${tilde(stale, env)}: that certificate authority is no longer used.`)
      else {
        await rm(stale, { force: true })
        report.ok(`Removed ${tilde(stale, env)}: that certificate authority is no longer used`)
        this.#changes.push('removed a certificate authority no longer used')
      }
    }
    if (chosen !== undefined && chosen !== network) report.note(`This computer's sandbox cannot give the setting you chose (${chosen === 'ask' ? 'off' : chosen}), which is kept for when it can; until then ${commandsNetworkWords(network)}.`)
    else if (current !== undefined && current.options.commandsNetwork !== network) report.note(networkChangeNote(current.options.commandsNetwork, network, chosen !== network ? undefined : requested === undefined ? 'kept' : 'asked'))

    const record = await this.#recordInstall(computer, core, pin)

    const windows = (this.#io.platform ?? process.platform) === 'win32'
    const home = windows ? env['USERPROFILE'] : env['HOME']
    const homeKnown = home !== undefined && (windows ? /^[A-Za-z]:\\/.test(home) : home.startsWith('/'))
    // dsh loads the guard from a copy of its own in the data folder (guard.ts), as planStart has it.
    const serverCaFile = config.server.caSha256 === undefined ? undefined : this.#paths.serverCa(config.server.caSha256)
    const patch = generatePatch(config, { appVersion: VERSION, guardPlugin: guardCopyIn(this.#paths.dataDir), serverCaFile, sandboxRunner: sandboxRunnerFor(this.#paths, record.sandbox, config.options.commandsNetwork, homeKnown ? home : undefined, computer.nodePath) })
    const currentPatch = await readFile(this.#paths.patchFile, 'utf8').catch(() => undefined)
    await this.#write(
      "DeepSeek Harness's patch",
      currentPatch === patch,
      'generated from config.json',
      async () => {
        await writeFileAtomic(this.#paths.patchFile, patch, { mode: 0o600, dirMode: 0o700 })
        await makeOwnFolder(this.#paths.dshHome)
        await makeOwnFolder(this.#paths.agentsHome)
      },
      this.#paths.patchFile,
    )
    return { config, patch }
  }

  /** Write one file of the configuration where it is not already as it should be, and say which. */
  async #write(name: string, same: boolean, what: string, write: () => Promise<void>, file: string, { stopAgent = true, failCode = EXIT.config }: { readonly stopAgent?: boolean; readonly failCode?: number } = {}): Promise<void> {
    const where = tilde(file, this.#io.env)
    if (same) {
      this.#report.ok(`${name} is as it should be (${where})`)
      return
    }
    if (this.#options.dryRun) {
      this.#report.note(`Would write ${name}: ${what} (${where}).`)
      return
    }
    if (stopAgent) await this.#stopIdleBeforeWriting()
    try {
      await write()
    } catch (error) {
      throw new StepFailed(failCode, `${name} could not be written: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.#report.ok(`Wrote ${name}: ${what} (${where})`)
    this.#changes.push(`wrote ${name}`)
  }

  /**
   * install.json: what is installed, and where (Node, DeepSeek Harness, the core, the sandbox as step 1 and 2 found it,
   * the folders setup made, the Path), written where it is not already so. Step 5 writes it; --install-only too, before
   * step 7, so that uninstall knows what is Fieldbook's (on Windows, the sandbox it set up) without a server, and a
   * later setup that connects reads it and writes it again with what it finds then. Nothing in it names the server.
   */
  async #recordInstall(computer: Computer, core: InstalledCore, pin: PinJson): Promise<InstallRecord> {
    const report = this.#report
    const env = this.#io.env
    const previous = await readInstall(this.#paths.installJson).catch(() => undefined)
    const found = computer.sandbox
    // The sockets kept before stay, with those found now (socketsToKeep). They are not in the patch but in a file the
    // sandbox script reads at each command's start (install.ts, socketsFileOf), so one added changes nothing in the
    // agent's configuration: the agent hides it from its next command, without a restart. macOS's profile reaches no
    // socket: nothing to keep there.
    let sandbox: InstallRecord['sandbox']
    let sandboxProblem: InstallRecord['sandboxProblem']
    if (isWindowsFinding(found)) {
      sandbox = found.kind === 'works' && found.record !== undefined ? found.record : null
      sandboxProblem = sandbox === null ? { kind: 'refused', message: found.why ?? "Fieldbook's sandbox is not set up" } : undefined
    } else if (isSeatbeltFinding(found)) {
      ;({ sandbox, sandboxProblem } = seatbeltRecordOf(found, describeSeatbelt(found).headline))
    } else {
      const recorded = sandboxRecordOf(found, describeSandbox(found, undefined).headline)
      sandboxProblem = recorded.sandboxProblem
      sandbox = recorded.sandbox === null ? null : { ...recorded.sandbox, extraSockets: socketsToKeep(extraSocketsOf(previous?.sandbox ?? null), { sockets: recorded.sandbox.extraSockets, complete: found.socketsComplete }, { keep: true }) }
    }
    // The note of the folders setup made (folders.ts), with install.json's copy of it before: outer folders only.
    const made = onlyOuter(this.#paths, env, [...(previous?.madeFolders ?? []), ...(await readMadeFolders(this.#paths, env)), ...(this.#options.dryRun ? this.#missingAtStart : [])])
    // Windows: what setup did to the person's Path, from install.json, or the note an install of this version before
    // it left (it no longer writes one: install.json is there before the Path is changed).
    const userPath = previous?.userPath ?? (await readUserPathNote(this.#paths))
    const record: InstallRecord = {
      version: 1,
      node: { path: computer.nodePath, version: pin.node.version },
      dsh: { root: this.#paths.dshDir(pin.dsh.version), version: pin.dsh.version },
      core: { pin: core.pinDir, guard: core.guard, file: core.file, version: VERSION },
      sandbox,
      ...(sandboxProblem === undefined ? {} : { sandboxProblem }),
      ...(made.length === 0 ? {} : { madeFolders: made }),
      // Once setup wrote the profile, install.json keeps saying so.
      ...(this.#wroteApparmor || previous?.apparmorProfile === true ? { apparmorProfile: true } : {}),
      // Windows: what setup did to the person's Path, kept (step 7 notes it the first time).
      ...(userPath === undefined ? {} : { userPath }),
    }
    // --install-only has no step 5: install.json is part of what it installs (step 2's exit code).
    const failCode = this.#options.installOnly === true ? EXIT.install : EXIT.config
    const sameRecord = previous !== undefined && canonicalJson(previous) === canonicalJson(record)
    // Only sockets added to the list: written, and said, but no change to how Fieldbook is set up.
    const withoutSockets = (entry: InstallRecord): string => canonicalJson({ ...entry, sandbox: entry.sandbox === null ? null : { ...entry.sandbox, extraSockets: [] } })
    const added = sameRecord || previous === undefined || withoutSockets(previous) !== withoutSockets(record) ? 0 : extraSocketsOf(record.sandbox).length - extraSocketsOf(previous.sandbox).length
    if (added > 0 && !this.#options.dryRun) {
      try {
        await writeInstall(this.#paths.installJson, record)
      } catch (error) {
        throw new StepFailed(failCode, `install.json could not be written: ${error instanceof Error ? error.message : String(error)}`)
      }
      report.ok(`install.json is as it should be, with ${added === 1 ? 'a socket' : `${added} sockets`} more for the sandbox to hide, from the next command on (${tilde(this.#paths.installJson, env)})`)
      this.#socketsAdded = added
    } else if (added > 0) {
      report.note(`Would add ${added === 1 ? 'a socket' : `${added} sockets`} to those the sandbox hides.`)
    } else {
      // --install-only leaves a running agent as it is (it has no step 6 to start it again): nothing it reads of
      // install.json while it runs changes under it (a new DeepSeek Harness stopped it in step 2; the rest is read at
      // its next start, as doctor's own writes of install.json are).
      await this.#write('install.json', sameRecord, 'what is installed, and where', () => writeInstall(this.#paths.installJson, record), this.#paths.installJson, { stopAgent: this.#options.installOnly !== true, failCode })
    }
    // The list the sandbox script reads at each command's start, which refuses to run a command without it: there
    // before anything starts the agent (the supervisor writes it again before each start). Linux's script alone: macOS's
    // reads none.
    if (!this.#options.dryRun && record.sandbox !== null && !isSeatbeltRecord(record.sandbox) && !isWindowsSandboxRecord(record.sandbox)) {
      for (const dropped of await writeSocketsFile(this.#paths, extraSocketsOf(record.sandbox))) this.#log?.line(`   | left out of the list of sockets, not being a path on one line: ${JSON.stringify(dropped)}`)
    }
    return record
  }

  /** Step 6: the lockdown check, then the agent, then a first question through it. */
  async #verify(
    configured: { readonly config: FieldbookConfig; readonly patch: string },
    core: CoreSource,
    server: Server,
    token: { readonly token: string; readonly changed: boolean; readonly status: OutcropStatus | null },
  ): Promise<void> {
    const report = this.#report
    report.step(6, 'The check')
    if (this.#options.dryRun) {
      report.note("Would check DeepSeek Harness's configuration (the privacy check), start the agent, and ask the server a first question through it.")
      return
    }
    // Nothing was written, and a session runs: dsh's dump would rewrite a file of its profile under the agent that
    // watches it. The agent checked this configuration when it started, and watches its home; setup leaves it be.
    if (!this.#stoppedBeforeWriting) {
      const running = await agentStatus(this.#paths).catch(() => undefined)
      if (running?.state === 'ready' && running.sessionsRunning !== 0) {
        report.warn("A session is running on this computer, and setup changed nothing, so it did not check DeepSeek Harness's configuration again under it: the agent checked it when it started, and watches its home. Run fieldbook doctor once the session has finished.")
        this.#events({ type: 'question-skipped', why: 'session-running' })
        return
      }
    }
    const plan = await planStart({ paths: this.#paths, appVersion: VERSION, env: this.#supervisorEnv() })
    if (plan.patch !== configured.patch) throw new StepFailed(EXIT.verify, "The patch the agent would start with is not the one setup wrote. This is Fieldbook's mistake: please report it.")
    // The dump reads a copy of the patch of its own, in the runtime folder, which only this person can enter.
    // A real 0700 folder of the person's, as the supervisor's own (run-folder.ts).
    await makeRunFolder(this.#paths.runDir)
    const copy = join(this.#paths.runDir, `dsh.patch.setup-${process.pid}.yml`)
    await writePlanCopies(plan, copy)
    let checked
    try {
      checked = await checkPlan(this.#paths, plan, copy)
    } finally {
      await rm(copy, { force: true })
    }
    if (!checked.result.ok) {
      throw new StepFailed(
        checked.dumpFailed ? EXIT.verify : EXIT.checkFailed,
        checked.dumpFailed ? 'DeepSeek Harness could not read its configuration, so the privacy check could not run.' : "The privacy check of DeepSeek Harness's configuration failed, so the agent was not started:",
        checked.result.findings.map((finding) => `- ${finding.message}`),
      )
    }
    report.ok("Nothing is configured to leave your network: the privacy check of DeepSeek Harness's configuration passed.")
    this.#events({ type: 'privacy', ok: true })
    for (const warning of checked.result.findings.filter((finding) => finding.warning === true)) report.warn(warning.message)

    // A session of this computer may be running: the question would push its conversation out of the server's memory.
    const status = await agentStatus(this.#paths)
    if (status?.state === 'ready') {
      const restart = status.configHash !== plan.configHash || token.changed
      if (status.sessionsRunning !== 0) {
        report.warn(
          "A session is running on this computer, so setup did not ask the server its first question: it would push that session's conversation out of the server's memory.",
          ...(restart ? ['The agent keeps the configuration it started with until it starts again: fieldbook agent stop, once the session has finished.'] : []),
        )
        this.#events({ type: 'question-skipped', why: 'session-running' })
        return
      }
      if (restart) {
        if ((await this.#stopAgentIfIdle()) === 'busy') {
          report.warn("A session began on this computer, so setup did not restart the agent or ask the server its first question. The agent keeps the configuration it started with until it starts again: fieldbook agent stop, once the session has finished.")
          this.#events({ type: 'question-skipped', why: 'session-running' })
          return
        }
        report.note('Stopped the agent, which ran with the configuration from before; it starts again now.')
      }
    }
    let agent: AgentConnection
    try {
      // The supervisor is the installed core, run by the private Node: what the fieldbook command runs.
      agent = await findOrStartAgent(this.#paths, { supervisor: { command: plan.nodePath, args: [core.file, 'agent', 'serve'], env: this.#supervisorEnv() }, client: 'setup' })
      // The supervisor it started cleared the word that it was stopped on purpose.
      this.#markedStopped = false
    } catch (error) {
      const code = exitCodeFor(error) === EXIT.checkFailed ? EXIT.checkFailed : EXIT.verify
      const said = describeAgentError(error)
      // A timeout or a failed start names the log already; a failed check does not.
      const log = said.includes(this.#paths.agentLog) ? [] : [`Its log is ${tilde(this.#paths.agentLog, this.#io.env)}.`]
      throw new StepFailed(code, `The agent did not start: ${said}`, log)
    }
    try {
      report.ok(`The agent is running (DeepSeek Harness ${agent.status.versions.dsh ?? '?'})`)
      report.note('Asking the server a first question through it, as a new session would (the first one is the slow one)...')
      let answered
      try {
        answered = await askFirstQuestion(agent, this.#paths)
      } catch (error) {
        throw new StepFailed(EXIT.verify, `The server did not answer the first question: ${error instanceof Error ? error.message : String(error)}`, [
          'Is the server busy, or switching presets? Its console shows what it is doing. Then run fieldbook setup again.',
        ])
      }
      report.detail(`The answer: ${answered.text}`)
      const preset = (await getStatus(server.url, token.token, { health: server.health, timeoutMs: 10_000, trust: trustOf(server) }).catch(() => null))?.engine.preset ?? token.status?.engine.preset
      const network = configured.config.options.commandsNetwork
      const commands = network === 'allow' ? ' (The commands the agent runs may use the network: see step 1.)' : network === 'every-site' ? ' (The commands the agent runs reach every site on the internet through Fieldbook\'s proxy.)' : ''
      this.#events({ type: 'answered', seconds: answered.seconds, preset: preset ?? null })
      report.ok(`Your server answered in ${answered.seconds} s (the first question is the slow one).${preset === null || preset === undefined ? '' : ` Preset: ${preset}.`} Nothing is configured to leave your network.${commands}`)
    } finally {
      await agent.dispose()
    }
  }

  /** Step 7: the launcher, in ~/.local/bin (or FIELDBOOK_HOME's bin), and whether that folder is on PATH. */
  async #installCommand(computer: Computer, core: CoreSource): Promise<void> {
    const report = this.#report
    const env = this.#io.env
    report.step(7, 'The fieldbook command')
    const file = this.#paths.binLink
    const platform = this.#io.platform ?? process.platform
    const text = launcherText(computer.nodePath, core.file, env['FIELDBOOK_HOME'] === undefined || env['FIELDBOOK_HOME'] === '' ? undefined : env['FIELDBOOK_HOME'], platform)
    const existing = readLauncher(file)
    if (existing === text) {
      report.ok(`The fieldbook command is installed: ${tilde(file, env)}`)
    } else if (existing !== undefined && !isOurLauncher(existing)) {
      throw new StepFailed(EXIT.command, `${tilde(file, env)} is there already, and it is not Fieldbook's.`, ['Move it elsewhere, then run setup again.'])
    } else if (this.#options.dryRun) {
      report.note(`Would install the fieldbook command: ${tilde(file, env)}.`)
    } else {
      try {
        await writeFileAtomic(file, text, { mode: 0o755 })
      } catch (error) {
        throw new StepFailed(EXIT.command, `The fieldbook command could not be installed in ${tilde(file, env)}: ${error instanceof Error ? error.message : String(error)}`)
      }
      report.ok(`Installed the fieldbook command: ${tilde(file, env)}`)
      this.#changes.push('installed the fieldbook command')
    }
    const folder = dirname(file)
    if (platform === 'win32') {
      await this.#windowsPath(folder)
      return
    }
    if (!isOnPath(folder, env)) {
      // Ubuntu's and Debian's ~/.profile, and Fedora's ~/.bashrc, put ~/.local/bin on PATH; nothing puts FIELDBOOK_HOME's there,
      // and nothing of macOS's puts either there: its shell, zsh, reads ~/.zprofile when a terminal opens.
      const usual = folder === join(env['HOME'] ?? '/nonexistent', '.local', 'bin')
      const mac = (this.#io.platform ?? process.platform) === 'darwin'
      const later = mac
        ? `macOS does not add it by itself. To type just fieldbook, add it to PATH in ~/.zprofile, then open a new terminal: ${zprofileCommand(usual ? undefined : folder)} `
        : usual
          ? this.#options.dryRun && !existsSync(folder)
            ? 'Many systems add it when you log in once it exists, which setup makes it. '
            : 'Many systems add it when you next log in, now that it exists. '
          : `To type just fieldbook, add ${tilde(folder, env)} to PATH. `
      report.warn(`${tilde(folder, env)} is not on your PATH in this terminal.`, `${later}Until then, run it as ${tilde(file, env)}.`)
    }
  }

  /** Windows: the command's folder on the person's own PATH (HKCU\\Environment), which new terminals read. */
  async #windowsPath(folder: string): Promise<void> {
    const report = this.#report
    const where = tilde(folder, this.#io.env)
    if (this.#options.dryRun) {
      const has = await changeUserPath(this.#run(), this.#systemRoot(), folder, 'has')
      if (has === 'there') report.ok(`${where} is on your PATH`)
      else report.note(`Would add ${where} to your PATH (yours alone, for new terminals).`)
      return
    }
    const changed = await changeUserPath(this.#run(), this.#systemRoot(), folder, 'add')
    if (changed === 'failed') {
      report.warn(`${where} could not be added to your PATH.`, `To type just fieldbook, add it in Settings (search for "environment variables", then Path under your user's variables). Until then, run it as ${tilde(this.#paths.binLink, this.#io.env)}.`)
      return
    }
    if (changed === 'changed' || changed === 'created') {
      report.ok(`Added ${where} to your PATH: terminals opened from now on find fieldbook`)
      this.#changes.push('added the fieldbook command to your PATH')
      // Noted in install.json (written before this step, --install-only too), so that uninstall takes off only what
      // setup put there.
      const record = await readInstall(this.#paths.installJson).catch(() => undefined)
      const userPath = changed === 'created' ? 'created' : 'added'
      if (record !== undefined) await writeInstall(this.#paths.installJson, { ...record, userPath }).catch(() => undefined)
    } else report.ok(`${where} is on your PATH`)
    if (!isOnPath(folder, this.#io.env, 'win32')) report.note('This terminal started before that, so it does not find fieldbook by name: open a new one.')
  }

  #finish(): void {
    this.#report.say(closingLine({ dryRun: this.#options.dryRun, changes: this.#changes, socketsAdded: this.#socketsAdded, sandboxLeft: this.#sandboxLeft }))
    this.#report.say('Check it at any time with: fieldbook doctor')
  }

  // --- Helpers ---

  async #currentConfig(): Promise<FieldbookConfig | undefined> {
    try {
      return await loadConfig(this.#paths.configJson)
    } catch (error) {
      // A config.json that cannot be read is replaced: setup writes a whole one.
      this.#report.warn(`${tilde(this.#paths.configJson, this.#io.env)} cannot be read, and is written again: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  #asker(): Asker {
    return this.#io.asker ?? terminalAsker()
  }

  /** A question, where there is a terminal; with --yes, yes; with neither, the step stops and says to use --yes. */
  async #confirm(question: string, defaultAnswer: boolean): Promise<boolean> {
    if (this.#options.yes) return true
    if (!this.#io.interactive) throw new StepFailed(EXIT.usage, `Setup would ask: "${question}", and there is no terminal to ask on.`, ['Run it with --yes to answer yes.'])
    return this.#asker().yesNo(question, defaultAnswer)
  }

  /** The agent was stopped (or found not to need it) before this run's first write: asked once a run. */
  #stoppedBeforeWriting = false

  /**
   * Before the first thing this run writes (the token, the configuration): stop the agent where nothing runs in it, so
   * that its watch of dsh's home does not see what setup writes, nor what dsh's own dump rewrites in step 6, half
   * made. It starts again in step 6. A run that writes nothing leaves it running; with a session running it is left as
   * it is, and step 6 says how it picks up a change.
   */
  async #stopIdleBeforeWriting(): Promise<void> {
    if (this.#options.dryRun || this.#stoppedBeforeWriting) return
    const outcome = await this.#stopAgentIfIdle()
    // A session runs: setup changes nothing under it (its writes, and dsh's dump in step 6, could stop the agent and
    // the session with it). Asked again at the next write, which this refusal ends before.
    if (outcome === 'busy') {
      throw new StepFailed(EXIT.agentBusy, 'Fieldbook is working in a session, so setup changed nothing: what it writes could stop that session. Try again when it finishes.', ['Run setup again once no session is running (fieldbook agent status says).'], 'agent-busy')
    }
    this.#stoppedBeforeWriting = true
    if (outcome === 'stopped') this.#report.note('Stopped the agent, which nothing used, while setup writes its configuration and checks it; it starts again in step 6.')
  }

  /**
   * This run left (or is leaving) word that it stopped the agent on purpose, and has not started it again since. Set
   * before the word is written, and kept until the stop is known not to have happened: a stop signal that comes at any
   * moment in between takes the word back (#takeBackMark), and none is left behind by a run that ends.
   */
  #markedStopped = false
  /** The word being written, while it is. */
  #marking: Promise<void> | undefined

  /** Leave the word that the agent is stopped on purpose; noted first (#markedStopped), so that an end takes it back. */
  async #mark(): Promise<void> {
    this.#markedStopped = true
    await makeRunFolder(this.#paths.runDir)
    this.#marking = markStoppedOnPurpose(this.#paths, 'fieldbook setup')
    try {
      await this.#marking
    } finally {
      this.#marking = undefined
    }
  }

  /** Take back the word this run left, once a write of it under way has ended. */
  async #takeBackMark(): Promise<void> {
    await this.#marking?.catch(() => undefined)
    await clearStoppedOnPurpose(this.#paths).catch(() => undefined)
    this.#markedStopped = false
  }

  /**
   * Stop the agent where no session runs in it, as its supervisor decides (stopAgentIfIdle), with word left first that
   * it was stopped on purpose, so that no VS Code window starts it again meanwhile; taken back where it was not stopped.
   */
  async #stopAgentIfIdle(): Promise<'stopped' | 'not-running' | 'busy'> {
    if ((await agentStatus(this.#paths).catch(() => undefined)) === undefined) return 'not-running'
    // The word goes first, and is counted as this run's from before it is written: the stop can take a while (the
    // supervisor ends dsh), and a stop signal meanwhile must take it back.
    await this.#mark()
    const outcome = await stopAgentIfIdle(this.#paths).catch((): 'busy' => 'busy')
    if (outcome !== 'stopped') await this.#takeBackMark()
    return outcome
  }

  /** Stop the agent if nothing runs in it, before what it runs is replaced. */
  async #stopIdleAgent(why: string): Promise<void> {
    const status = await agentStatus(this.#paths)
    if (status === undefined) return
    if (status.state === 'ready' && status.sessionsRunning !== 0) {
      throw new StepFailed(EXIT.install, `A session is running in the agent, so setup does not stop it ${why}.`, ['Run setup again when the session has finished.'])
    }
    await this.#stopAgent()
    this.#report.note(`Stopped the agent ${why}.`)
  }

  /**
   * Stop the agent, leaving word first that it was stopped on purpose (stopped.ts), so that no VS Code window starts
   * it again while what it runs is replaced; taken back if the stop fails. The supervisor setup starts clears it.
   */
  async #stopAgent(): Promise<void> {
    await this.#mark()
    await stopAgent(this.#paths, { timeoutMs: 0 }).catch(async () => this.#takeBackMark())
  }

  /**
   * The environment of the agent setup starts: setup's own, less the variables that make the agent use another dsh
   * or Node than install.json's (development's), so that what setup checked is what runs.
   */
  #supervisorEnv(): NodeJS.ProcessEnv {
    const env = { ...this.#io.env }
    delete env['FIELDBOOK_DSH_ROOT']
    delete env['FIELDBOOK_NODE']
    return env
  }
}

/**
 * Read a token file: the token alone, on one line (a line break at its end is fine).
 * @throws StepFailed when it cannot be read or holds anything else.
 */
export async function readTokenFile(file: string): Promise<string> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new StepFailed(EXIT.token, `The token file ${file} cannot be read: ${(error as NodeJS.ErrnoException).code ?? 'error'}.`)
  }
  const token = text.trim()
  if (token === '') throw new StepFailed(EXIT.token, `The token file ${file} is empty.`)
  if (/\s/.test(token)) throw new StepFailed(EXIT.token, `The token file ${file} holds more than a token: it must hold the token alone, on one line.`)
  return token
}

/**
 * config.json's options as setup writes them again: the network setting as setup works it out, the person's choice
 * of it kept apart (`chosen`), and what the person (or the panel) chose kept: ~/.agents, web search and switching
 * the model when pairing (each left out while off, as the panel leaves it).
 */
export function optionsFor(
  current: FieldbookConfig['options'] | undefined,
  network: FieldbookConfig['options']['commandsNetwork'],
  chosen?: ChosenNetwork,
  webSearch?: boolean,
  allowSwitch?: boolean,
): FieldbookConfig['options'] {
  return {
    commandsNetwork: network,
    ...(chosen === undefined ? {} : { commandsNetworkChosen: chosen }),
    useAgentsHome: current?.useAgentsHome ?? DEFAULT_OPTIONS.useAgentsHome,
    ...((webSearch ?? current?.webSearch) === true ? { webSearch: true } : {}),
    ...((allowSwitch ?? current?.allowSwitch) === true ? { allowSwitch: true } : {}),
  }
}

/**
 * The token, the first line of stdin (--token-stdin): what readTokenFile takes from a file.
 * @throws StepFailed when there is none, or it is more than a token.
 */
export async function readTokenLine(io: Io): Promise<string> {
  const token = ((await io.stdinLine?.()) ?? '').trim()
  if (token === '') throw new StepFailed(EXIT.token, 'No token came on stdin.')
  if (/\s/.test(token)) throw new StepFailed(EXIT.token, 'What came on stdin holds more than a token: it must be the token alone, on one line.')
  return token
}

/**
 * "Commands and the network" as this computer's sandbox gives it now (PLAN §4.5), worked out at every run from the
 * person's choice, which is kept apart (`commandsNetworkChosen`) and never replaced by what is used meanwhile:
 * - where the sandbox cannot keep commands off the network: "Allowed", which is what then happens, whatever was
 *   chosen (a chosen "Off" is kept as the choice, and is what the next run gives once the sandbox works);
 * - a choice of "Ask per site" or "Every site": that, where the proxy works in the sandbox, "Off" where it does not;
 * - a choice of "Off": "Off";
 * - no choice: setup's default, "Ask per site", for a new install and for an install whose "Off" was setup's earlier
 *   default; "Every site" in place of "Allowed" and for "Every site"; "Off" wherever the proxy does not work.
 * @param chosen - the person's choice (--network now, or config.json's commandsNetworkChosen).
 * @param current - config.json's setting as the last run left it.
 */
export function commandsNetwork(chosen: ChosenNetwork | undefined, current: CommandsNetwork | undefined, sandbox: { readonly kind: string; readonly unusable: Readonly<Partial<Record<CommandsNetwork, string>>> }): CommandsNetwork {
  if (!canAsk(sandbox)) return 'allow'
  const proxy = sandbox.unusable['per-site'] === undefined && sandbox.unusable['every-site'] === undefined
  const wanted: ChosenNetwork = chosen ?? (current === 'allow' || current === 'every-site' ? 'every-site' : 'per-site')
  return wanted === 'ask' || !proxy ? 'ask' : wanted
}

/** A string in single quotes for sh and zsh, whatever it holds: each ' in it written '\''. */
function shellQuoted(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`
}

/**
 * The command that adds the fieldbook command's folder to PATH in ~/.zprofile, safe to paste whatever the folder's name
 * holds: ~/.local/bin as $HOME/.local/bin (`undefined`), or another folder as it is, quoted.
 */
export function zprofileCommand(folder: string | undefined): string {
  const line = folder === undefined ? 'export PATH="$HOME/.local/bin:$PATH"' : `export PATH=${shellQuoted(folder)}:"$PATH"`
  return `printf '%s\\n' ${shellQuoted(line)} >> ~/.zprofile`
}

/**
 * What setup says when it changed the setting, from what it was to what it is now: why, unless it is the person's own
 * choice, asked for now with --network (`asked`) or kept from before in config.json and given now that the sandbox can
 * (`kept`). "Every site" in place of "Allowed" always says what it no longer gives.
 */
export function networkChangeNote(before: CommandsNetwork, now: CommandsNetwork, chosen?: 'asked' | 'kept'): string {
  if (before !== 'allow' || now !== 'every-site') {
    if (chosen === 'asked') return `"Commands and the network" is now: ${commandsNetworkWords(now)}.`
    if (chosen === 'kept') return `"Commands and the network" is now the setting you chose, which this computer's sandbox can give now: ${commandsNetworkWords(now)}.`
  }
  if (now === 'allow') return 'The sandbox cannot keep commands off the network here, so "Commands and the network" is now "Allowed".'
  if (before === 'allow' && now === 'every-site') {
    return '"Commands and the network" was "Allowed", which "Every site" replaces: commands reach sites on the internet through Fieldbook\'s proxy, and no longer your desktop session or this computer\'s own services. A tool that ignores proxy settings (ssh, for one) asks to run outside the sandbox.'
  }
  if (before === 'ask' && now === 'per-site') return '"Commands and the network" is now "Ask per site", the new default: commands reach sites through Fieldbook\'s proxy, which asks you for each one. To keep "Off", run fieldbook setup --network off.'
  if (now === 'ask' && (before === 'per-site' || before === 'every-site')) return 'Fieldbook\'s proxy cannot run in the sandbox here, so "Commands and the network" is now "Off": commands have no network, and ask to run outside the sandbox when they need it.'
  if (now === 'ask') return 'The sandbox works now, so commands have no network again ("Off").'
  return `"Commands and the network" is now: ${commandsNetworkWords(now)}.`
}

/**
 * The model, as the server reports it: its plain ID, its context window and whether it reads images, from /health.
 * Where the status lists the presets, the smallest context among those of this model, so that a switch of preset on
 * the server does not leave a session larger than it can read.
 */
export function modelOf(server: ServerFound, status: OutcropStatus | null, fallback: FieldbookConfig['model']): FieldbookConfig['model'] {
  const id = server.health.model ?? fallback.id
  const contexts = (status?.presets ?? []).filter((preset) => preset.model === null || preset.model === id || preset.model.startsWith(`${id}:`)).flatMap((preset) => (preset.context === null ? [] : [preset.context]))
  const contextWindow = contexts.length > 0 ? Math.min(...contexts) : (server.health.maxContext ?? fallback.contextWindow)
  return { id, contextWindow, images: server.health.images ?? fallback.images }
}

/** The files of server certificate authorities in the config folder (server-ca-*.pem, server-ca.pem) but `keep`. */
export async function staleServerCas(configDir: string, keep: string | undefined): Promise<string[]> {
  const names = await readdir(configDir).catch(() => [] as string[])
  const stale: string[] = []
  for (const name of names) {
    const file = join(configDir, name)
    if (!/^server-ca(-[0-9a-f]{16})?\.pem$/.test(name) || file === keep) continue
    // Only what Fieldbook writes there, a plain file (or a link in its place, removed as a link): never a folder.
    const found = await lstat(file).catch(() => undefined)
    if (found !== undefined && (found.isFile() || found.isSymbolicLink())) stale.push(file)
  }
  return stale
}

/** An error's message as a sentence: with its full stop. */
function sentence(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\.?\s*$/, '.')
}

/** Whether two addresses name the same host, whatever their scheme and port. */
function sameServerHost(configured: string, given: string): boolean {
  try {
    const host = (address: string): string => new URL(address.includes('://') ? address : `http://${address}`).hostname.toLowerCase()
    return host(configured) === host(given)
  } catch {
    return false
  }
}

/**
 * The server as setup has found it: with its own certificate authority, where Fieldbook trusts that for it, and the
 * plain HTTP address it moved to HTTPS from, where it did.
 */
type Server = ServerFound & { readonly ca?: ServerCa | undefined; readonly httpUrl?: string | undefined }

/** A fingerprint the server's authority must have, and where it came from. */
interface Expected {
  readonly sha256: string
  readonly from: 'pairing' | 'option' | 'kept'
}

/** What Fieldbook's requests to the server trust beyond the computer's own: its authority, for its origin alone. */
function trustOf(server: Server): ServerTrust | undefined {
  return server.ca === undefined ? undefined : { origin: new URL(server.url).origin, ca: server.ca.pem }
}

/** The options of a run, for the log: never the token, which no option holds. */
function describeOptions(options: SetupOptions): string {
  const parts = [
    options.server === undefined ? null : `--server ${options.server}`,
    options.tokenFile === undefined ? null : `--token-file ${options.tokenFile}`,
    options.pair ? '--pair' : null,
    options.caSha256 === undefined ? null : `--ca-sha256 ${options.caSha256}`,
    options.scheme === 'auto' ? null : `--${options.scheme}`,
    options.fixSandbox ? '--fix-sandbox' : null,
    options.network === undefined ? null : `--network ${options.network === 'ask' ? 'off' : options.network}`,
    options.webSearch === undefined ? null : `--web-search ${options.webSearch ? 'on' : 'off'}`,
    options.allowSwitch === undefined ? null : `--allow-switch ${options.allowSwitch ? 'on' : 'off'}`,
    options.installOnly === true ? '--install-only' : null,
    options.tokenStdin === true ? '--token-stdin' : null,
    options.yes ? '--yes' : null,
    options.dryRun ? '--dry-run' : null,
  ].filter((part) => part !== null)
  return parts.length === 0 ? '(none)' : parts.join(' ')
}
