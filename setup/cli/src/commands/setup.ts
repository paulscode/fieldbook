// fieldbook setup: install Fieldbook on this computer and connect it to an Outcrop server (PLAN §3.6), in seven steps:
// this computer, DeepSeek Harness, the server, the token, the configuration, the check, the command.
//
// Run again, it changes only what is not already as it should be, and says what it found: every step looks at what
// is there before it writes, and dsh's patch is generated from config.json, never edited. With --dry-run it says what
// it would do, and writes and starts nothing. Every step that fails ends the run with its own exit code.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  agentStatus,
  canonicalJson,
  checkPlan,
  clearStoppedOnPurpose,
  checkToken,
  CredentialsError,
  defaultConfig,
  findOrStartAgent,
  generatePatch,
  getStatus,
  guardCopyIn,
  loadConfig,
  makeRunFolder,
  markStoppedOnPurpose,
  OutcropError,
  planStart,
  readInstall,
  readToken,
  sandboxRunnerFor,
  saveConfig,
  ServerAddressError,
  stopAgent,
  writeFileAtomic,
  writeInstall,
  writePlanCopies,
  writeSocketsFile,
  writeToken,
} from '@fieldbook/shared'
import type { AgentConnection, ChosenNetwork, CommandsNetwork, FieldbookConfig, FieldbookPaths, InstallRecord, OutcropStatus } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { Cancelled, terminalAsker } from '../ask.ts'
import type { Asker } from '../ask.ts'
import { describeAgentError, EXIT, exitCodeFor, overrides, pathsOf, VERSION } from '../context.ts'
import type { Io } from '../context.ts'
import { coreSource, installCore, isOurLauncher, launcherText, readLauncher, readOwnPin } from '../core.ts'
import type { CoreSource, InstalledCore, PinJson } from '../core.ts'
import { bootstrapMade, homeProblem, missingFolders, onlyOuter, readMadeFolders, recordMadeFolders } from '../folders.ts'
import { checkDshInstall, DSH_DOWNLOAD, DshInstallError, installDsh, removeLeftovers } from '../install-dsh.ts'
import { FileLog } from '../log.ts'
import { askFirstQuestion } from '../question.ts'
import { originOf, readTokenHost, tokenIsFor, writeTokenHost } from '../token-host.ts'
import { NO_LOG, Report, tilde } from '../report.ts'
import { apparmorCommands, apparmorProfile, APPARMOR_COST, canAsk, checkSandbox, commandsNetworkWords, describeSandbox, fixApparmor, LONG_SOCKET_SEARCH_MS, realBwrap, sandboxRecordOf, searchSockets, socketsToKeep } from '../sandbox.ts'
import type { SandboxFinding } from '../sandbox.ts'
import { describeFound, findServer, ServerProblem } from '../server.ts'
import type { SchemeChoice, ServerFound } from '../server.ts'
import { architectureName, freeSpace, gitVersion, GLIBC_NEEDED, glibcVersion, installCommand, isOnPath, osRelease, proxyVariables, sizeText, SPACE_LOW, SPACE_NEEDED, versionAtLeast } from '../system.ts'

export const SETUP_HELP = `fieldbook setup: install Fieldbook on this computer and connect it to your Outcrop server

Usage: fieldbook setup [--server NAME] [--token-file FILE] [--https | --http] [--network SETTING] [--fix-sandbox]
                       [--yes] [--dry-run]

Run from Fieldbook's release bundle as ./setup.sh with the same options; it installs Node first.

  --server NAME      the server's name or address, as in its Outcrop console's address (YOUR-SERVER.local).
                     Asked for when it is not given and setup has none yet.
  --token-file FILE  a file holding this computer's token for the server, alone on one line. Without it, setup
                     keeps the token it has, or asks for one (what you type is not shown).
  --https, --http    reach the server over HTTPS, or over plain HTTP. Without either: HTTPS where this computer
                     already trusts the server's certificate, otherwise HTTP.
  --network SETTING  how the agent's commands reach the network, kept from then on: per-site (ask for each
                     site, the default), every-site, or off (no network; a command asks to leave the sandbox).
                     Where the sandbox cannot give it, setup says so and uses what it can.
  --fix-sandbox      on Ubuntu 24.04 and later, add the AppArmor profile that lets the sandbox start, with sudo,
                     after showing it and what it costs.
  --yes              answer yes to every question (needed when there is no terminal to ask on).
  --dry-run          say what setup would do; write nothing and start nothing.

Steps, each with its exit code when it fails:
  10  1. this computer: Linux on x86-64 or arm64, glibc ${GLIBC_NEEDED} or newer, 1.5 GB free, the sandbox;
         and a FIELDBOOK_HOME of Fieldbook's own, where one is given
  11  2. DeepSeek Harness, installed with npm from Fieldbook's lockfile, and Fieldbook's core
  12  3. the server: it answers as Outcrop
  13  4. the token: the server accepts it
  14  5. the configuration: config.json, install.json and DeepSeek Harness's patch
  15  6. the check: the agent starts and answers a first question (4 when the privacy check fails)
  16  7. the fieldbook command, in ~/.local/bin
Exit code 0 means done; 2, the command line was not understood, or setup had a question and no terminal
to ask on (use --yes); 130, stopped with Ctrl-C.
`

export interface SetupOptions {
  readonly server: string | undefined
  readonly tokenFile: string | undefined
  readonly scheme: SchemeChoice
  readonly fixSandbox: boolean
  readonly yes: boolean
  readonly dryRun: boolean
  /** --network: the person's own choice of "Commands and the network". */
  readonly network?: ChosenNetwork | undefined
}

/** --network's words, and the settings they name. */
const NETWORK_WORDS: Readonly<Record<string, ChosenNetwork>> = { 'per-site': 'per-site', 'every-site': 'every-site', off: 'ask' }

export async function setupCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['https', 'http', 'fix-sandbox', 'yes', 'dry-run', 'help'], ['server', 'token-file', 'network'])
  if (args.flags.has('help')) {
    io.out(SETUP_HELP)
    return EXIT.ok
  }
  if (args.words.length > 0) throw new UsageError(`fieldbook setup takes options only, not "${(args.words[0] ?? '').slice(0, 40)}".`)
  if (args.flags.has('https') && args.flags.has('http')) throw new UsageError('Give --https or --http, not both.')
  const tokenFile = args.values.get('token-file')
  const networkWord = args.values.get('network')
  const network = networkWord === undefined ? undefined : NETWORK_WORDS[networkWord]
  if (networkWord !== undefined && network === undefined) throw new UsageError('--network is per-site, every-site or off.')
  return new Setup(io, {
    network,
    server: args.values.get('server'),
    tokenFile: tokenFile === undefined ? undefined : resolve(io.cwd, tokenFile),
    scheme: args.flags.has('https') ? 'https' : args.flags.has('http') ? 'http' : 'auto',
    fixSandbox: args.flags.has('fix-sandbox'),
    yes: args.flags.has('yes'),
    dryRun: args.flags.has('dry-run'),
  }).run()
}

/** A step failed: the run ends, with the step's exit code. The message says what happened; `fix`, what to do. */
class StepFailed extends Error {
  override name = 'StepFailed'
  readonly code: number
  readonly fix: readonly string[]

  constructor(code: number, message: string, fix: readonly string[] = []) {
    super(message)
    this.code = code
    this.fix = fix
  }
}

/** What step 1 found, for the steps after it. */
interface Computer {
  readonly nodePath: string
  readonly sandbox: SandboxFinding
  /** dsh/<version> is a whole install of the pin. */
  readonly dshIntact: boolean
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
  /** This run wrote the AppArmor profile for bwrap (--fix-sandbox): install.json says so, for uninstall. */
  #wroteApparmor = false
  /** The folders on the way to Fieldbook's own that were not there when this run began. */
  readonly #missingAtStart: string[]

  constructor(io: Io, options: SetupOptions) {
    this.#io = io
    this.#options = options
    this.#paths = pathsOf(io)
    this.#missingAtStart = missingFolders(this.#paths, io.env)
    this.#report = new Report(io, { line: (text) => (this.#log ?? NO_LOG).line(text) })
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
      }
      const source = coreSource(this.#io.script)
      const pin = await this.#readPin(source)
      const computer = await this.#checkComputer(pin, source)
      const core = await this.#install(computer, source, pin)
      const server = await this.#findServer()
      const token = await this.#getToken(server)
      const configured = await this.#configure(computer, core, pin, server, token)
      await this.#verify(configured, core, server, token)
      await this.#installCommand(computer, core)
      this.#finish()
      return EXIT.ok
    } catch (error) {
      if (error instanceof StepFailed) {
        report.fail(error.message, ...error.fix)
        report.say(`\nSetup stopped${this.#log === undefined ? '' : `. Its log is ${tilde(join(this.#paths.stateDir, 'setup.log'), this.#io.env)}`}.`)
        return error.code
      }
      if (error instanceof Cancelled) {
        report.say('\nSetup stopped at a question; nothing after that step was done.')
        return EXIT.cancelled
      }
      throw error
    } finally {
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

  /** Step 1: the system, glibc, free space, git, a proxy, and the sandbox, by trying it. */
  async #checkComputer(pin: PinJson, source: CoreSource): Promise<Computer> {
    const report = this.#report
    const env = this.#io.env
    report.step(1, 'This computer')
    if (process.platform !== 'linux') throw new StepFailed(EXIT.system, `Fieldbook's setup is for Linux; this computer runs ${process.platform}.`)
    if (process.arch !== 'x64' && process.arch !== 'arm64') throw new StepFailed(EXIT.system, `Fieldbook runs on x86-64 and arm64; this computer is ${process.arch}.`)
    const os = osRelease()
    const glibc = glibcVersion()
    if (glibc === undefined) throw new StepFailed(EXIT.system, `This system's C library is not glibc (Alpine and other musl systems): the Node that Fieldbook runs on needs glibc ${GLIBC_NEEDED} or newer.`)
    if (!versionAtLeast(glibc, GLIBC_NEEDED)) throw new StepFailed(EXIT.system, `This system has glibc ${glibc}; the Node that Fieldbook runs on needs ${GLIBC_NEEDED} or newer.`, ['Fieldbook needs a newer system: Ubuntu 20.04, Debian 10, Fedora 29 or later.'])
    report.ok(`${os.name ?? 'Linux'} on ${architectureName(process.arch)}, glibc ${glibc}`)

    const nodePath = join(this.#paths.nodeDir(pin.node.version), 'bin', 'node')
    if (existsSync(nodePath)) {
      report.ok(`Node ${pin.node.version}, Fieldbook's own copy, is in ${tilde(dirname(dirname(nodePath)), env)}`)
    } else if (this.#options.dryRun) {
      report.note(`Node ${pin.node.version} is not in ${tilde(dirname(dirname(nodePath)), env)} yet: setup.sh puts it there before it runs this.`)
    } else {
      throw new StepFailed(EXIT.system, `Node ${pin.node.version} is not installed in ${tilde(dirname(dirname(nodePath)), env)}.`, [
        "Run setup.sh from Fieldbook's release bundle: it installs Node there, then runs this.",
      ])
    }

    const dshIntact = (await checkDshInstall(this.#paths.dshDir(pin.dsh.version), source.pinDir, pin.dsh.version)).length === 0
    const needed = dshIntact ? SPACE_LOW : SPACE_NEEDED
    const space = freeSpace(this.#paths.dataDir)
    if (space !== undefined && space.bytes < needed) {
      throw new StepFailed(EXIT.system, `Only ${sizeText(space.bytes)} is free in ${tilde(space.measured, env)}; DeepSeek Harness needs ${sizeText(needed)}.`, [
        'Make room there, or put Fieldbook in a new folder of its own on a disk with room: FIELDBOOK_HOME=/a/disk/with/room/fieldbook ./setup.sh.',
      ])
    }
    if (space !== undefined) report.ok(`${sizeText(space.bytes)} free in ${tilde(space.measured, env)}${dshIntact ? '' : ` (${sizeText(SPACE_NEEDED)} needed)`}`)

    const git = gitVersion(env)
    if (git === undefined) report.warn("git is not installed: Fieldbook's undo needs it.", `Install it: ${installCommand(os, 'git') ?? "install the package git with your system's package manager"}.`)
    else report.ok(`git ${git} (Fieldbook's undo uses it)`)

    const proxies = proxyVariables(env)
    if (proxies.length > 0) {
      report.warn(`A proxy is set in your environment (${proxies.join(', ')}).`, "The agent reaches the server directly, not through it: setup puts the server in no_proxy for the agent. The commands the agent runs use the proxy.")
    }

    let sandbox = await checkSandbox({ paths: this.#paths, env, socketRoots: overrides(env).socketRoots, nodePath })
    if (sandbox.kind === 'apparmor' && this.#options.fixSandbox) sandbox = await this.#fixSandbox(sandbox)
    else if (this.#options.fixSandbox && sandbox.kind !== 'works') report.note('--fix-sandbox applies only where AppArmor stops bwrap (Ubuntu 24.04 and later), which is not the case here.')
    const words = describeSandbox(sandbox, installCommand(os, 'bubblewrap'))
    report.mark(words.ok ? 'ok' : 'warn', words.headline, ...words.lines)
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
    return { nodePath, sandbox, dshIntact }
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
    if (!this.#options.dryRun) for (const leftover of await removeLeftovers(this.#paths)) report.detail(`removed ${leftover}, left by an install that was stopped`)
    if (computer.dshIntact) {
      report.ok(`DeepSeek Harness ${pin.dsh.version} is installed, and whole, in ${tilde(root, env)}`)
    } else if (this.#options.dryRun) {
      report.note(`Would install DeepSeek Harness ${pin.dsh.version} in ${tilde(root, env)} with npm, from Fieldbook's lockfile (${DSH_DOWNLOAD}).`)
    } else {
      if (!(await this.#confirm(`Install DeepSeek Harness ${pin.dsh.version} in ${tilde(root, env)} (${DSH_DOWNLOAD})?`, true))) {
        throw new StepFailed(EXIT.install, 'DeepSeek Harness was not installed: you said no.', ['Run fieldbook setup again when you are ready.'])
      }
      await this.#stopIdleAgent('to replace DeepSeek Harness')
      report.note(`Installing DeepSeek Harness ${pin.dsh.version} with npm, from Fieldbook's lockfile (${DSH_DOWNLOAD}); no package's install script runs...`)
      const started = Date.now()
      try {
        await installDsh({
          paths: this.#paths,
          pinDir: source.pinDir,
          version: pin.dsh.version,
          nodePath: computer.nodePath,
          env,
          onOutput: (line) => report.detail(line),
          onProgress: (seconds) => report.note(`still installing (${seconds} s)`),
        })
      } catch (error) {
        if (!(error instanceof DshInstallError)) throw error
        throw new StepFailed(EXIT.install, `DeepSeek Harness could not be installed: ${error.message}`, [
          `npm's own output is in ${tilde(join(this.#paths.stateDir, 'setup.log'), env)}. Check the network connection to registry.npmjs.org (and the proxy, if one is set), then run setup again.`,
        ])
      }
      report.ok(`Installed DeepSeek Harness ${pin.dsh.version} in ${tilde(root, env)} (${Math.round((Date.now() - started) / 1000)} s)`)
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

  /** Step 3: the server, by its name, confirmed as Outcrop; HTTPS where this computer trusts it. */
  async #findServer(): Promise<ServerFound> {
    const report = this.#report
    report.step(3, 'The server')
    const current = await this.#currentConfig()
    let given = this.#options.server ?? current?.server.url
    if (given === undefined) {
      if (!this.#io.interactive) throw new StepFailed(EXIT.server, 'No server was given.', ["Give its name: --server YOUR-SERVER.local (the name in your Outcrop console's address)."])
      given = await this.#asker().line("Your Outcrop server's name or address (the one in its console's address, such as YOUR-SERVER.local): ")
    }
    // A server set up with HTTPS stays on HTTPS unless asked otherwise: setup never moves it to HTTP silently.
    const sameHost = current !== undefined && sameServerHost(current.server.url, given)
    const scheme = this.#options.scheme === 'auto' && sameHost && current.server.url.startsWith('https://') ? 'https' : this.#options.scheme
    let found: ServerFound
    try {
      found = await findServer(given, scheme)
    } catch (error) {
      if (error instanceof ServerProblem) throw new StepFailed(EXIT.server, error.message, error.fix)
      if (error instanceof ServerAddressError) throw new StepFailed(EXIT.server, error.message)
      throw error
    }
    report.ok(`${found.url} is ${describeFound(found.health)}`)
    if (found.httpNote !== undefined) report.warn(found.httpNote)
    if (current !== undefined && current.server.url !== found.url) report.note(`Until now Fieldbook used ${current.server.url}.`)
    return found
  }

  /** Step 4: this computer's token, which the server must accept. */
  async #getToken(server: ServerFound): Promise<{ readonly token: string; readonly changed: boolean; readonly status: OutcropStatus | null }> {
    const report = this.#report
    const env = this.#io.env
    report.step(4, 'The token')
    let stored: string | undefined
    try {
      stored = await readToken(this.#paths.credentialsFile)
    } catch (error) {
      if (!(error instanceof CredentialsError)) throw error
      throw new StepFailed(EXIT.token, error.message)
    }
    let token: string
    let from: 'file' | 'stored' | 'typed'
    // The stored token goes only to the server it was stored for (token-host.ts).
    const storedFits = stored === undefined ? undefined : await tokenIsFor(this.#paths, server.url, (await this.#currentConfig())?.server.url)
    if (this.#options.tokenFile !== undefined) {
      token = await readTokenFile(this.#options.tokenFile)
      from = 'file'
    } else if (stored !== undefined && storedFits?.ok === true) {
      token = stored
      from = 'stored'
    } else if (stored !== undefined) {
      const target = originOf(server.url) ?? server.url
      const other = `This computer's token was stored for ${storedFits?.storedFor ?? 'another server'}, so Fieldbook does not send it to ${target}.`
      if (!this.#io.interactive) throw new StepFailed(EXIT.token, other, [`Give the token for ${target}: --token-file FILE, a file with the token alone on one line. Make one in its Outcrop console (Tokens).`])
      report.note(other)
      token = await this.#asker().hidden(`Paste this computer's token for ${target} (made in its Outcrop console, under Tokens; it is not shown): `)
      from = 'typed'
    } else {
      if (!this.#io.interactive) throw new StepFailed(EXIT.token, 'This computer has no token for the server.', ['Give one: --token-file FILE, a file with the token alone on one line. Make one in the Outcrop console (Tokens).'])
      token = await this.#asker().hidden('Paste this computer\'s token for the server (made in the Outcrop console, under Tokens; it is not shown): ')
      from = 'typed'
    }
    this.#log?.addSecret(token)
    for (;;) {
      try {
        await checkToken(server.url, token, { timeoutMs: 15_000 })
        break
      } catch (error) {
        if (!(error instanceof OutcropError)) throw error
        const refused = error.code === 'unauthorized' || error.code === 'forbidden' || error.code === 'bad-token'
        if (refused && from === 'stored' && this.#io.interactive) {
          report.warn(`The server does not accept the token this computer has: ${error.message}`)
          token = await this.#asker().hidden('Paste a new token for this computer (it is not shown): ')
          this.#log?.addSecret(token)
          from = 'typed'
          continue
        }
        throw new StepFailed(EXIT.token, `${from === 'stored' ? 'The token this computer has' : 'The token'} did not work: ${error.message}`, [
          from === 'stored' ? 'Give a new one: --token-file FILE.' : 'Check that it is the whole token, for this server.',
        ])
      }
    }
    const status = await getStatus(server.url, token, { health: server.health, timeoutMs: 10_000 }).catch(() => null)
    const name = status?.you.token.name
    const accepted = `The server accepts ${from === 'stored' ? "this computer's token" : 'the token'}${name === null || name === undefined ? '' : ` (it is called "${name}" there)`}`
    const changed = token !== stored
    if (!changed) {
      // The server accepted it: the note says this server, whatever it said before (another name of the same server,
      // HTTPS now, a note of a host alone, or none).
      if (!this.#options.dryRun && (await readTokenHost(this.#paths)) !== originOf(server.url)) await writeTokenHost(this.#paths, server.url)
      report.ok(`${accepted}; it is stored in ${tilde(this.#paths.credentialsFile, env)}`)
    } else if (this.#options.dryRun) {
      report.ok(`${accepted}. Would store it in ${tilde(this.#paths.credentialsFile, env)}.`)
    } else {
      try {
        await writeToken(this.#paths.credentialsFile, token)
        await writeTokenHost(this.#paths, server.url)
      } catch (error) {
        if (!(error instanceof CredentialsError)) throw error
        throw new StepFailed(EXIT.token, error.message)
      }
      report.ok(`${accepted}. Stored it in ${tilde(this.#paths.credentialsFile, env)}, which only you can read.`)
      this.#changes.push('stored the token')
    }
    return { token, changed, status }
  }

  /** Step 5: config.json, install.json and the patch, each written only where it is not already so. */
  async #configure(computer: Computer, core: InstalledCore, pin: PinJson, server: ServerFound, token: { readonly status: OutcropStatus | null }): Promise<{ readonly config: FieldbookConfig; readonly patch: string }> {
    const report = this.#report
    const env = this.#io.env
    report.step(5, 'The configuration')
    const current = await this.#currentConfig()
    const previous = await readInstall(this.#paths.installJson).catch(() => undefined)
    const requested = this.#options.network
    // The person's choice, now or from before, kept as it is; what the sandbox gives now is worked out from it.
    const chosen = requested ?? current?.options.commandsNetworkChosen
    const network = commandsNetwork(chosen, current?.options.commandsNetwork, computer.sandbox)
    const base = defaultConfig(server.url)
    const config: FieldbookConfig = {
      ...base,
      model: modelOf(server, token.status, base.model),
      options: { commandsNetwork: network, ...(chosen === undefined ? {} : { commandsNetworkChosen: chosen }), useAgentsHome: current?.options.useAgentsHome ?? base.options.useAgentsHome },
    }
    const networkWords = commandsNetworkWords(network)
    await this.#write('config.json', current !== undefined && canonicalJson(current) === canonicalJson(config), `server ${config.server.url}, ${networkWords}`, () => saveConfig(this.#paths.configJson, config), this.#paths.configJson)
    if (chosen !== undefined && chosen !== network) report.note(`This computer's sandbox cannot give the setting you chose (${chosen === 'ask' ? 'off' : chosen}), which is kept for when it can; until then ${commandsNetworkWords(network)}.`)
    else if (current !== undefined && current.options.commandsNetwork !== network) report.note(networkChangeNote(current.options.commandsNetwork, network))

    const recorded = sandboxRecordOf(computer.sandbox, describeSandbox(computer.sandbox, undefined).headline)
    const { sandboxProblem } = recorded
    // The sockets kept before stay, with those found now (socketsToKeep). They are not in the patch but in a file the
    // sandbox script reads at each command's start (install.ts, socketsFileOf), so one added changes nothing in the
    // agent's configuration: the agent hides it from its next command, without a restart.
    const sandbox =
      recorded.sandbox === null
        ? null
        : { ...recorded.sandbox, extraSockets: socketsToKeep(previous?.sandbox?.extraSockets ?? [], { sockets: recorded.sandbox.extraSockets, complete: computer.sandbox.socketsComplete }, { keep: true }) }
    // The note of the folders setup made (folders.ts), with install.json's copy of it before: outer folders only.
    const made = onlyOuter(this.#paths, env, [...(previous?.madeFolders ?? []), ...(await readMadeFolders(this.#paths, env)), ...(this.#options.dryRun ? this.#missingAtStart : [])])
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
    }
    const sameRecord = previous !== undefined && canonicalJson(previous) === canonicalJson(record)
    // Only sockets added to the list: written, and said, but no change to how Fieldbook is set up.
    const withoutSockets = (entry: InstallRecord): string => canonicalJson({ ...entry, sandbox: entry.sandbox === null ? null : { ...entry.sandbox, extraSockets: [] } })
    const added = sameRecord || previous === undefined || withoutSockets(previous) !== withoutSockets(record) ? 0 : (record.sandbox?.extraSockets.length ?? 0) - (previous.sandbox?.extraSockets.length ?? 0)
    if (added > 0 && !this.#options.dryRun) {
      try {
        await writeInstall(this.#paths.installJson, record)
      } catch (error) {
        throw new StepFailed(EXIT.config, `install.json could not be written: ${error instanceof Error ? error.message : String(error)}`)
      }
      report.ok(`install.json is as it should be, with ${added === 1 ? 'a socket' : `${added} sockets`} more for the sandbox to hide, from the next command on (${tilde(this.#paths.installJson, env)})`)
      this.#socketsAdded = added
    } else if (added > 0) {
      report.note(`Would add ${added === 1 ? 'a socket' : `${added} sockets`} to those the sandbox hides.`)
    } else {
      await this.#write('install.json', sameRecord, 'what is installed, and where', () => writeInstall(this.#paths.installJson, record), this.#paths.installJson)
    }
    // The list the sandbox script reads at each command's start, which refuses to run a command without it: there
    // before anything starts the agent (the supervisor writes it again before each start).
    if (!this.#options.dryRun && record.sandbox !== null) {
      for (const dropped of await writeSocketsFile(this.#paths, record.sandbox.extraSockets)) this.#log?.line(`   | left out of the list of sockets, not being a path on one line: ${JSON.stringify(dropped)}`)
    }

    const home = env['HOME']
    // dsh loads the guard from a copy of its own in the data folder (guard.ts), as planStart has it.
    const patch = generatePatch(config, { appVersion: VERSION, guardPlugin: guardCopyIn(this.#paths.dataDir), sandboxRunner: sandboxRunnerFor(this.#paths, record.sandbox, config.options.commandsNetwork, home !== undefined && home.startsWith('/') ? home : undefined, computer.nodePath) })
    const currentPatch = await readFile(this.#paths.patchFile, 'utf8').catch(() => undefined)
    await this.#write(
      "DeepSeek Harness's patch",
      currentPatch === patch,
      'generated from config.json',
      async () => {
        await writeFileAtomic(this.#paths.patchFile, patch, { mode: 0o600, dirMode: 0o700 })
        await mkdir(this.#paths.dshHome, { recursive: true, mode: 0o700 })
        await mkdir(this.#paths.agentsHome, { recursive: true, mode: 0o700 })
      },
      this.#paths.patchFile,
    )
    return { config, patch }
  }

  /** Write one file of the configuration where it is not already as it should be, and say which. */
  async #write(name: string, same: boolean, what: string, write: () => Promise<void>, file: string): Promise<void> {
    const where = tilde(file, this.#io.env)
    if (same) {
      this.#report.ok(`${name} is as it should be (${where})`)
      return
    }
    if (this.#options.dryRun) {
      this.#report.note(`Would write ${name}: ${what} (${where}).`)
      return
    }
    try {
      await write()
    } catch (error) {
      throw new StepFailed(EXIT.config, `${name} could not be written: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.#report.ok(`Wrote ${name}: ${what} (${where})`)
    this.#changes.push(`wrote ${name}`)
  }

  /** Step 6: the lockdown check, then the agent, then a first question through it. */
  async #verify(
    configured: { readonly config: FieldbookConfig; readonly patch: string },
    core: CoreSource,
    server: ServerFound,
    token: { readonly token: string; readonly changed: boolean; readonly status: OutcropStatus | null },
  ): Promise<void> {
    const report = this.#report
    report.step(6, 'The check')
    if (this.#options.dryRun) {
      report.note("Would check DeepSeek Harness's configuration (the privacy check), start the agent, and ask the server a first question through it.")
      return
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
        return
      }
      if (restart) {
        await this.#stopAgent()
        report.note('Stopped the agent, which ran with the configuration from before; it starts again now.')
      }
    }
    let agent: AgentConnection
    try {
      // The supervisor is the installed core, run by the private Node: what the fieldbook command runs.
      agent = await findOrStartAgent(this.#paths, { supervisor: { command: plan.nodePath, args: [core.file, 'agent', 'serve'], env: this.#supervisorEnv() }, client: 'setup' })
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
      const preset = (await getStatus(server.url, token.token, { health: server.health, timeoutMs: 10_000 }).catch(() => null))?.engine.preset ?? token.status?.engine.preset
      const network = configured.config.options.commandsNetwork
      const commands = network === 'allow' ? ' (The commands the agent runs may use the network: see step 1.)' : network === 'every-site' ? ' (The commands the agent runs reach every site on the internet through Fieldbook\'s proxy.)' : ''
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
    const text = launcherText(computer.nodePath, core.file, env['FIELDBOOK_HOME'] === undefined || env['FIELDBOOK_HOME'] === '' ? undefined : env['FIELDBOOK_HOME'])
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
    if (!isOnPath(folder, env)) {
      // Ubuntu's and Debian's ~/.profile, and Fedora's ~/.bashrc, put ~/.local/bin on PATH; nothing puts FIELDBOOK_HOME's there.
      const usual = folder === join(env['HOME'] ?? '/nonexistent', '.local', 'bin')
      const later = usual
        ? this.#options.dryRun && !existsSync(folder)
          ? 'Many systems add it when you log in once it exists, which setup makes it. '
          : 'Many systems add it when you next log in, now that it exists. '
        : `To type just fieldbook, add ${tilde(folder, env)} to PATH. `
      report.warn(`${tilde(folder, env)} is not on your PATH in this terminal.`, `${later}Until then, run it as ${tilde(file, env)}.`)
    }
  }

  #finish(): void {
    const report = this.#report
    if (this.#options.dryRun) report.say('\nA dry run: nothing was written or started.')
    else if (this.#changes.length === 0 && this.#socketsAdded > 0) report.say(`\nNothing changed: Fieldbook was already set up like this, but for ${this.#socketsAdded === 1 ? 'a socket' : `${this.#socketsAdded} sockets`} more that the sandbox hides from the next command on.`)
    else if (this.#changes.length === 0) report.say('\nNothing changed: Fieldbook was already set up like this.')
    else report.say(`\nDone. This run ${this.#changes.join(', ')}.`)
    report.say('Check it at any time with: fieldbook doctor')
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
    await makeRunFolder(this.#paths.runDir)
    await markStoppedOnPurpose(this.#paths, 'fieldbook setup')
    await stopAgent(this.#paths, { timeoutMs: 0 }).catch(async () => clearStoppedOnPurpose(this.#paths))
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
export function commandsNetwork(chosen: ChosenNetwork | undefined, current: CommandsNetwork | undefined, sandbox: SandboxFinding): CommandsNetwork {
  if (!canAsk(sandbox)) return 'allow'
  const proxy = sandbox.unusable['per-site'] === undefined && sandbox.unusable['every-site'] === undefined
  const wanted: ChosenNetwork = chosen ?? (current === 'allow' || current === 'every-site' ? 'every-site' : 'per-site')
  return wanted === 'ask' || !proxy ? 'ask' : wanted
}

/** What setup says when it changed the setting, from what it was to what it is now. */
export function networkChangeNote(before: CommandsNetwork, now: CommandsNetwork): string {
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

/** Whether two addresses name the same host, whatever their scheme and port. */
function sameServerHost(configured: string, given: string): boolean {
  try {
    const host = (address: string): string => new URL(address.includes('://') ? address : `http://${address}`).hostname.toLowerCase()
    return host(configured) === host(given)
  } catch {
    return false
  }
}

/** The options of a run, for the log: never the token, which no option holds. */
function describeOptions(options: SetupOptions): string {
  const parts = [
    options.server === undefined ? null : `--server ${options.server}`,
    options.tokenFile === undefined ? null : `--token-file ${options.tokenFile}`,
    options.scheme === 'auto' ? null : `--${options.scheme}`,
    options.fixSandbox ? '--fix-sandbox' : null,
    options.yes ? '--yes' : null,
    options.dryRun ? '--dry-run' : null,
  ].filter((part) => part !== null)
  return parts.length === 0 ? '(none)' : parts.join(' ')
}
