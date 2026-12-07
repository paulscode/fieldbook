// The first run in the panel (PLAN §4.3): the panel checks what exists and shows only the steps still needed:
// install the agent, connect the server, check. Each runs Fieldbook's own setup (setup.sh, then the core it hands over
// to), the same that `./setup.sh` and `fieldbook setup` run in a terminal, from the copy the extension carries in
// dist/setup/: with `--events`, so that it says where it is in JSON on stdout and its words go to stderr (which go to
// "Show details", an output channel). Nothing of setup's logic is copied here: the checks of Node's and dsh's digests,
// the pairing, the certificate authority's rules, the configuration and the lockdown check are setup's own.
//
// What the page can steer, and what it cannot. The command line is made here from the host's own values: the server
// the person typed, as normalizeServer takes it; "Commands and the network" from setup's three choices; web search on
// or off; pairing or a token on stdin; and, after VS Code's own dialog, the fingerprint the person compared (from
// setup's own event, never the page's) or plain HTTP. No path, no other server, no other option. "Every site" and web
// search on, which widen what the agent may do, are asked in VS Code's own dialog first. The token the person pastes
// goes from the page's hidden field to the host, and from the host to setup's stdin alone: never into the state, a
// log or a file but dsh's credentials file, which setup writes.
//
// Stopping: Cancel stops setup (SIGTERM to its process group). setup.sh's own download and unpack are left as files
// it removes at its next run; npm's install is stopped by setup itself, which removes its folder (nothing of a stopped
// install is kept); a pairing that waits stops, and nothing is stored. When the window closes (the extension host
// ends), setup's stdin ends, which setup takes as a stop where one matters: while it waits for the approval, and while
// npm installs.
import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { canPair, dshDownload, getHealth, loadConfig, normalizeServer, readToken, ServerAddressError } from '@fieldbook/shared'
import type { FieldbookPaths, OutcropHealth } from '@fieldbook/shared'
import pin from '../../../../pin/pin.json' with { type: 'json' }
import type { Action, CheckLine, FirstRunStepState, FirstRunView, NetworkChoice, SetupProblem } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'
import { directFetch } from '../outcrop/direct.ts'
import { serverPageGuess } from '../outcrop/links.ts'
import { agentEnvironment } from './find.ts'

/** What exists of Fieldbook on this computer, by its files: what the first run shows ticked. */
export interface Existing {
  /** Node, DeepSeek Harness (with the list of its files, written when npm had installed it whole) and the command. */
  readonly installed: boolean
  /** config.json, and a token in dsh's credentials file. */
  readonly connected: boolean
  /** install.json, which setup writes once it has installed (with --install-only too, before it connects). */
  readonly recorded: boolean
}

/** Look at what exists, without reading any file's contents but config.json's and whether the token is there. */
export async function whatExists(paths: FieldbookPaths, platform: NodeJS.Platform = process.platform): Promise<Existing> {
  const there = (file: string): Promise<boolean> =>
    access(file, constants.F_OK).then(
      () => true,
      () => false,
    )
  // Windows' Node has node.exe at the top of its folder; the others, bin/node.
  const node = platform === 'win32' ? join(paths.nodeDir(pin.node.version), 'node.exe') : join(paths.nodeDir(pin.node.version), 'bin', 'node')
  const installed = (await there(node)) && (await there(join(paths.dshDir(pin.dsh.version), '.fieldbook-files'))) && (await there(paths.binLink))
  const config = await loadConfig(paths.configJson).catch(() => undefined)
  const token = config === undefined ? undefined : await readToken(paths.credentialsFile).catch(() => undefined)
  return { installed, connected: config !== undefined && token !== undefined, recorded: await there(paths.installJson) }
}

/** What config.json says the person chose before: the first run's form starts from it, and widens only by a dialog. */
export interface Saved {
  /** The server as config.json names it (its HTTPS address, where setup moved to one). */
  readonly server: string | undefined
  readonly network: NetworkChoice | undefined
  readonly webSearch: boolean
  /** Pairing asks to switch the server's model too (config.json's options.allowSwitch). */
  readonly allowSwitch?: boolean | undefined
}

/** The choices config.json holds, where it can be read: the person's own network choice first, then the one in use. */
export async function readSaved(paths: FieldbookPaths): Promise<Saved> {
  const config = await loadConfig(paths.configJson).catch(() => undefined)
  if (config === undefined) return { server: undefined, network: undefined, webSearch: false }
  const options = config.options
  const network = options.commandsNetworkChosen ?? (options.commandsNetwork === 'allow' ? undefined : options.commandsNetwork)
  // The server as Fieldbook reaches it now: its HTTPS address once setup moved there.
  return { server: config.server.url, network, webSearch: options.webSearch === true, ...(options.allowSwitch === true ? { allowSwitch: true } : {}) }
}

/**
 * The dialog before every connection the first run makes: where the agent's prompts and code go from then on, in the
 * host's own copy of the address. `saved`: the server Fieldbook uses now, which this replaces.
 */
export function serverDialog(server: string, saved: string | undefined): { message: string; detail: string; action: string } {
  const host = showControls(new URL(server).hostname)
  const replaces = saved !== undefined && new URL(saved).origin !== new URL(server).origin
  return {
    message: `Send your prompts and code to ${host}?`,
    detail: [
      `Server: ${showControls(server)}`,
      '',
      "From now on Fieldbook's agent sends what its sessions read and write (your prompts, the code it reads, what commands print) to this server, and acts on what it answers. Choose it only if it is your own Outcrop server.",
      ...(replaces ? ['', `It replaces ${showControls(saved)}, which Fieldbook uses now, and this computer's token for it.`] : []),
    ].join('\n'),
    action: `Connect to ${host}`,
  }
}

/** One run of setup, as the first run sees it. */
export interface SetupChild {
  /** Each line of stdout (an event), and of stderr (setup's words). */
  onLine(listener: (stream: 'out' | 'err', line: string) => void): void
  /** Stop it: SIGTERM to its process group; on Windows, its stdin ended, then its whole tree ended (taskkill /T /F). */
  stop(): void
  /** Its exit code (130 when it was stopped by a signal; 1 when it could not start). */
  readonly exited: Promise<number>
}

/** Start setup (setup.sh, or setup.ps1 on Windows) with these options, this environment, and, when given, a first line on its stdin. */
export type SpawnSetup = (args: readonly string[], env: NodeJS.ProcessEnv, stdinLine: string | undefined) => SetupChild

/** Windows' own programs, by their full paths: never one found on PATH, or in the folder setup runs in. */
export function windowsSystemProgram(env: NodeJS.ProcessEnv, ...parts: string[]): string {
  const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? env['windir'] ?? 'C:\\Windows'
  return win32.join(/^[A-Za-z]:\\/.test(root) ? root : 'C:\\Windows', 'System32', ...parts)
}

/** How long setup on Windows has to stop by itself, once its stdin has ended, before its tree is ended. */
const WINDOWS_STOP_GRACE_MS = 10_000

/**
 * Windows PowerShell's script that ends what is left of setup's tree: every process under `root` (by its parent
 * process IDs, started since setup was), children first, but for the agent's supervisor (`agent serve`, or its
 * launcher) and everything under it, which setup's check started to run on by itself; then `root` itself, where it is
 * still setup's PowerShell (`killRoot`).
 */
export function windowsTreeKillScript(root: number, since: Date, killRoot: boolean): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    `$root = ${String(root)}`,
    `$since = [DateTime]::FromFileTimeUtc(${String(BigInt(since.getTime()) * 10_000n + 116_444_736_000_000_000n)})`,
    '$all = @(Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -and $_.CreationDate.ToUniversalTime() -ge $since.AddSeconds(-2) })',
    '$kids = @{}',
    'foreach ($p in $all) { $parent = [int]$p.ParentProcessId; if (-not $kids.ContainsKey($parent)) { $kids[$parent] = @() }; $kids[$parent] += $p }',
    '$seen = @{}',
    '$out = New-Object System.Collections.Generic.List[int]',
    'function Walk([int]$id) { if (-not $kids.ContainsKey($id)) { return }; foreach ($c in $kids[$id]) { $cid = [int]$c.ProcessId; if ($seen.ContainsKey($cid)) { continue }; $seen[$cid] = $true; if ([string]$c.CommandLine -match \' agent (serve|launch)\\s*$\') { continue }; Walk $cid; $out.Add($cid) } }',
    'Walk $root',
    ...(killRoot ? ['$out.Add($root)'] : []),
    'foreach ($id in $out) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }',
  ].join('\n')
}

/** What spawnSetup uses of the system: for its tests. */
export interface SpawnSetupSystem {
  readonly spawn?: typeof spawn
  /** How long a stop waits for setup to end by itself on Windows. */
  readonly graceMs?: number
}

/**
 * setup.sh from the extension's own folder, by the system's sh, in a process group of its own; on Windows, setup.ps1
 * beside it, by Windows PowerShell 5.1 with the execution policy set aside for that one process (never setup.cmd:
 * Node does not start a .cmd, and cmd.exe would read & | < > ^ % in an argument as its own).
 */
export function spawnSetup(script: string, platform: NodeJS.Platform = process.platform, system: SpawnSetupSystem = {}): SpawnSetup {
  const start = system.spawn ?? spawn
  return (args, env, stdinLine) => {
    const windows = platform === 'win32'
    const began = new Date()
    const powershell = windowsSystemProgram(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = windows
      ? start(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', win32.join(win32.dirname(script), 'setup.ps1'), ...args], {
          env,
          cwd: win32.dirname(script),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : start('/bin/sh', [script, ...args], { env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const listeners: ((stream: 'out' | 'err', line: string) => void)[] = []
    const reader = (stream: 'out' | 'err') => {
      let pending = ''
      return (chunk: Buffer): void => {
        pending += chunk.toString('utf8')
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        // A line without an end, past 64 KiB, is cut: nothing setup says is that long.
        if (pending.length > 65_536) pending = ''
        // Windows PowerShell ends its lines with CR LF.
        for (const line of lines) for (const listener of listeners) listener(stream, windows ? line.replace(/\r$/, '') : line)
      }
    }
    child.stdout.on('data', reader('out'))
    child.stderr.on('data', reader('err'))
    child.stdin.on('error', () => undefined)
    // The token, when one is given, is the first line; stdin then stays open: its end tells setup this window is gone.
    if (stdinLine !== undefined) child.stdin.write(`${stdinLine}\n`)
    let stopped = false
    let closed = false
    const exited = new Promise<number>((resolve) => {
      child.once('error', () => resolve(1))
      child.once('close', (code, signal) => {
        closed = true
        child.stdin.destroy()
        // A run that ended well, during a stop's wait, ended well. Windows has no signals: a tree ended by the stop ends
        // with code 1, said here as stopped.
        if (code === 0) resolve(0)
        else resolve(stopped && windows ? 130 : (code ?? (signal === null ? 1 : 130)))
      })
    })
    return {
      onLine: (listener) => void listeners.push(listener),
      stop: () => {
        if (child.pid === undefined || stopped) return
        if (windows) {
          if (closed) return
          stopped = true
          // Windows has no SIGTERM to give: stdin's end first, which setup takes as a stop where one matters (a
          // pairing that waits, npm installing: it cleans up then, and its agent stays). After a while, what is left of
          // setup's tree is ended, PowerShell (where it is still running) and what it started, but the agent's
          // supervisor setup's check left running for windows to use (windowsTreeKillScript).
          child.stdin.end()
          const pid = child.pid
          const timer = setTimeout(() => {
            if (closed) return
            const script = windowsTreeKillScript(pid, began, child.exitCode === null)
            start(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true }).once('error', () => {
              if (child.exitCode === null) child.kill()
            })
          }, system.graceMs ?? WINDOWS_STOP_GRACE_MS)
          timer.unref?.()
          return
        }
        if (child.exitCode !== null) return
        stopped = true
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          child.kill('SIGTERM')
        }
      },
      exited,
    }
  }
}

/** What the first run needs of the host and of VS Code. */
export interface FirstRunEnvironment {
  readonly paths: FieldbookPaths
  /** The environment setup runs with: the person's (VS Code's own variables left out), with FIELDBOOK_HOME where set. */
  readonly env: NodeJS.ProcessEnv
  readonly spawn: SpawnSetup
  /** The server's /health, asked straight (no proxy): whether it can pair. */
  readonly health: (server: string) => Promise<OutcropHealth>
  /** VS Code's own modal dialog: `true` only when the person chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>
  /** "Show details": setup's own words, line by line, in an output channel. */
  readonly details: { line(text: string): void }
  readonly now: () => number
  /** Something changed: draw again. */
  changed(): void
  readonly log: { info(line: string): void; warn(line: string): void }
  /** The system setup runs on: this process's when left out (tests give another). */
  readonly platform?: NodeJS.Platform
}

/** The default way the first run asks the server for its /health: straight, never through VS Code's proxy. */
export function directHealth(server: string): Promise<OutcropHealth> {
  return getHealth(server, { timeoutMs: 8000, fetch: directFetch })
}

/** The environment setup gets: the person's, without VS Code's own, and with the Fieldbook home the settings name. */
export function setupEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return agentEnvironment(env)
}

/** What setup says it is doing at each of its steps, in the panel's words (on this system: the install's time). */
function stepWords(platform: NodeJS.Platform): Readonly<Record<number, string>> {
  return {
    1: 'Checking this computer and its sandbox',
    2: `Installing DeepSeek Harness (${dshDownload(platform)})`,
    3: 'Finding the server',
    4: 'Getting this computer’s token',
    5: 'Writing the configuration',
    6: 'Checking that it works: the agent starts and the server answers a first question (the first one is the slow one)',
    7: 'Installing the fieldbook command',
  }
}

/**
 * What the panel says when setup is about to run its one step as an administrator (Windows: the sandbox's accounts and
 * network filters), for which Windows shows its own prompt.
 */
export const ADMINISTRATOR_WORDS =
  "Windows is about to ask for an administrator's permission: Fieldbook's sandbox needs two accounts of its own and Windows' network filters for them, made once. Answer it now. If it is answered No, or goes unanswered until Windows closes it, setup goes on without that sandbox and says so: the agent's commands then run with DeepSeek Harness's own, weaker sandbox, which keeps their writes in the folder but not their network or reads."

/** What installed without Fieldbook's sandbox means (Windows), and what Set up the sandbox does. */
export const WITHOUT_SANDBOX_WORDS = "Until it is, the agent's commands run with DeepSeek Harness's own, weaker sandbox: their writes stay in the folder, but they run as you, can read your files and use the network."
export const SET_UP_SANDBOX_WORDS = "Set up the sandbox runs setup again: DeepSeek Harness is installed already, so Windows asks for the administrator's permission after setup's first checks, without the long install: stay for it."

/** The action that runs setup's install again, to set up the Windows sandbox (its administrator's prompt comes first). */
const SET_UP_SANDBOX: Action = { id: 'setUpSandbox', label: 'Set up the sandbox' }

/** What the panel says when setup changed nothing because a session runs in the agent. */
export const AGENT_BUSY_TEXT = 'Fieldbook is working in a session; try again when it finishes.'

/** setup.sh's own exit codes (20 to 29): it stopped before Node was there. */
const BOOTSTRAP = { min: 20, max: 29 }
/** fieldbook setup's: 10 this computer, 11 the install, 12 the server, 13 the token, 14 the configuration, 15 the check, 16 the command, 4 the privacy check. */
const SERVER_CODES = new Set([12, 13])
const CHECK_CODES = new Set([4, 15])

/** The modal dialog before "Every site" (it widens what commands may reach). */
export const EVERY_SITE_DIALOG = {
  message: "Let the agent's commands reach every site on the internet without asking?",
  detail:
    "With \"Every site\", commands the agent runs reach any site on the internet through Fieldbook's proxy, and nothing asks first: a model misled by something it read (a file, a page) could send what it can read to any site. Hosts on your own network are still asked about.\n\n\"Ask per site\", the default, asks you the first time a session's commands reach each site. You can change this later with fieldbook setup --network.",
  action: 'Use Every site',
} as const

/** How far each choice lets commands reach: what counts as widening. */
const WIDENESS: Readonly<Record<NetworkChoice, number>> = { ask: 0, 'per-site': 1, 'every-site': 2 }

/** The modal dialog before "Off" is widened to "Ask per site" (commands may then reach sites, once each is allowed). */
export const PER_SITE_DIALOG = {
  message: "Let the agent's commands reach the network, asking you for each site?",
  detail:
    "Commands now have no network (\"Off\"). With \"Ask per site\", they reach the network through Fieldbook's proxy, which asks you the first time a session's commands reach each site; once a site is allowed, the session's commands can send it anything they can read.",
  action: 'Use Ask per site',
} as const

/** The modal dialog before web search is turned on for the agent (it widens what leaves the computer). */
export const WEB_SEARCH_DIALOG = {
  message: "Turn on web search for Fieldbook's agent?",
  detail:
    "Fieldbook's agent then offers your Outcrop server's two web tools (web_search, and open_page for a page from those results); pairing asks the server for the web scope too. Each search's words leave this computer: your server sends them to public search engines, and a model misled by something it read can put what it read into a search. What a page says goes to the model, and a page can be written to steer it.\n\nNo session gets the tools yet: you turn web search on folder by folder, with the 🌐 switch under the message box, and each search waits for your OK unless you choose otherwise there.",
  action: 'Turn on web search',
} as const

/** What the server step says when it is opened for "How to grant it" (a token without web search). */
export const WEB_SCOPE_HOW =
  "This computer's token doesn't include web search. Connect again with web search on: pairing asks the server for the web tools, and the console's approver grants them. Or, in the Outcrop console, open Access, edit this computer's token and give it the web scope; check too that Settings → Chat has Internet access on."

/** What the form says when it opens from the server menu for a token that may not switch the server's model. */
export const SWITCH_SCOPE_HOW =
  "This computer's token may not switch the server's model. Connect again with \"Allow this computer to switch the server's model\" on: pairing asks the server for it, and the console's approver grants it. Or, in the Outcrop console, edit this computer's token and give it \"Switch the model\". The server's owner must also allow apps to switch it (Apps may switch the model)."

/** The modal dialog before plain HTTP is kept, where the server offers HTTPS. */
export const PLAIN_HTTP_DIALOG = {
  message: 'Use plain HTTP with this server?',
  detail:
    "Your prompts, the code the agent reads and this computer's token would cross the network unencrypted, and a device on it could pose as the server: it could answer as the model, and the agent would act on what it says. Choose this only on a network you trust; you can move to HTTPS later with fieldbook setup in a terminal.",
  action: 'Use plain HTTP',
} as const

/** The modal dialog that asks the person to compare the fingerprint of the server's certificate authority. */
export function compareDialog(host: string, sha256: string, limited: boolean): { message: string; detail: string; action: string } {
  return {
    message: `Is this the fingerprint your Outcrop console shows for ${showControls(host)}?`,
    detail: [
      `SHA-256  ${sha256}`,
      '',
      "Compare it with the one in the Outcrop console (Connect → HTTPS for apps), or with what `outcrop console ca` prints on the server (with an older Outcrop on StartOS: StartOS's root certificate authority, from StartOS's own settings). Only if they are the same does Fieldbook trust the server's certificate authority, and only for its own requests to this server; the agent trusts it for whatever it may sign, and the commands it runs do not.",
      ...(limited ? [] : ['', 'This authority is not limited to the server\'s names: it can sign for any site (a StartOS root is so). Fieldbook takes it only on your word.']),
      '',
      'If they differ, something on the network may be between this computer and the server: choose Cancel.',
    ].join('\n'),
    action: 'They are the same',
  }
}

const SHOW_DETAILS: Action = { id: 'showSetupDetails', label: 'Show details' }

/** The parts of a run that the panel follows: which step it is at, and what it found. */
interface RunFacts {
  step: number | undefined
  failure: { code: number; message: string; fix: readonly string[]; reason: string | undefined } | undefined
  bootstrapError: string | undefined
  compare: { host: string; sha256: string; limited: boolean } | undefined
  server: { url: string; model: string; context: number } | undefined
  token: { name: string | null; scopes: readonly string[] | null } | undefined
  sandbox: { ok: boolean; headline: string; again?: boolean } | undefined
  network: { setting: string; chosen: string | null } | undefined
  web: boolean | undefined
  privacy: boolean
  answered: { seconds: number; preset: string | null } | undefined
  questionSkipped: boolean
  paired: { name: string; scopes: readonly string[] } | undefined
  nodeState: string | undefined
  /** Setup said Windows' administrator prompt is coming (its `administrator` event). */
  administrator?: boolean
  /** Windows' administrator prompt was shown in this run (`administrator` asking), and the sandbox's accounts were made (`done`). */
  asked?: boolean
  sandboxMade?: boolean
}

function newFacts(): RunFacts {
  return { step: undefined, failure: undefined, bootstrapError: undefined, compare: undefined, server: undefined, token: undefined, sandbox: undefined, network: undefined, web: undefined, privacy: false, answered: undefined, questionSkipped: false, paired: undefined, nodeState: undefined, administrator: false }
}

/** The connection the person asked for: the host's own copy of their choices. */
interface Connection {
  readonly server: string
  readonly network: NetworkChoice
  readonly webSearch: boolean
  readonly allowSwitch?: boolean | undefined
}

export class FirstRun {
  readonly #env: FirstRunEnvironment
  #installed: boolean
  readonly #alreadyInstalled: boolean
  #install: { state: FirstRunStepState; progress: { done: number; total: number } | undefined; doing: string | undefined; since: number | undefined; problem: SetupProblem | undefined; sandbox?: SetupProblem | undefined } = {
    state: 'todo',
    progress: undefined,
    doing: undefined,
    since: undefined,
    problem: undefined,
  }
  #connect: FirstRunView['connect'] = { state: 'todo', how: undefined, server: undefined, network: 'per-site', webSearch: false, pairing: undefined, doing: undefined, problem: undefined }
  #check: { state: FirstRunStepState; lines: CheckLine[] } = { state: 'todo', lines: [] }
  #child: SetupChild | undefined
  /** The connection asked for, the host's own copy. */
  #asked: Connection | undefined
  /**
   * The token the person pasted, kept in this process only while a run with it may have to be made again (after the
   * fingerprint is compared, or plain HTTP chosen); dropped once connected, on Cancel, on a change, and on dispose.
   */
  #pasted: string | undefined
  /** The fingerprint setup asked the person to compare, from setup's own event. */
  #compare: { host: string; sha256: string; limited: boolean } | undefined
  /** The token the stored one is, from pairing that ended in a stop for HTTPS: a run again keeps it (no new pairing). */
  #tokenStored = false
  /** A run of this first run may have written a token or the configuration: it can no longer be left as it began. */
  #touched = false
  /** How many of VS Code's dialogs, or asks of the server, a first-run action waits for now: none may be left meanwhile. */
  #pending = 0
  #disposed = false

  /** Fieldbook was connected when the first run began (to connect again, or for web search). */
  readonly #beganConnected: boolean

  get beganConnected(): boolean {
    return this.#beganConnected
  }

  /** What config.json held when the first run began: where the form starts, and what counts as widening. */
  readonly #saved: Saved

  /**
   * @param saved - the choices config.json holds (readSaved); none on a first install.
   * @param seed - what the form starts with besides: web search on, for "How to grant it" (a token without web search);
   * switching the model allowed, for the server menu's "How to allow it" (a token without the switch scope).
   */
  constructor(env: FirstRunEnvironment, existing: Existing, saved: Saved = { server: undefined, network: undefined, webSearch: false }, seed: { readonly webSearch?: boolean; readonly allowSwitch?: boolean } = {}) {
    this.#env = env
    this.#installed = existing.installed
    this.#alreadyInstalled = existing.installed
    this.#saved = saved
    this.#beganConnected = existing.connected
    if (existing.installed) this.#install = { ...this.#install, state: 'done' }
    this.#connect = {
      ...this.#connect,
      server: saved.server,
      network: saved.network ?? 'per-site',
      webSearch: seed.webSearch ?? saved.webSearch,
      ...(saved.allowSwitch === true ? { allowSwitch: true } : {}),
      ...(seed.allowSwitch === true ? { allowSwitch: true, problem: { text: SWITCH_SCOPE_HOW, fix: [], actions: [] } } : {}),
      ...(seed.webSearch === true ? { problem: { text: WEB_SCOPE_HOW, fix: [], actions: [] } } : {}),
    }
  }

  view(): FirstRunView {
    // Set up the sandbox is offered only where it can start now: never a button that does nothing.
    const busy = this.#child !== undefined || this.#pending > 0
    const sandbox = this.#install.sandbox
    const offered = sandbox === undefined || !busy ? sandbox : { ...sandbox, actions: sandbox.actions.filter((action) => action.id !== SET_UP_SANDBOX.id) }
    return {
      install: { ...this.#install, ...(offered === undefined ? {} : { sandbox: offered }), already: this.#alreadyInstalled, where: this.#where() },
      connect: this.#connect,
      check: { state: this.#check.state, lines: [...this.#check.lines] },
      ready: this.#check.state === 'done',
      works: this.#works,
      running: this.#child !== undefined,
      leave: this.mayLeave ? hostnameOf(this.#saved.server) : undefined,
    }
  }

  /**
   * Whether the first run can be left with Fieldbook as it was: it was connected when the first run began (opened to
   * connect to another server, say), and nothing runs or has written anything since.
   */
  get mayLeave(): boolean {
    return this.#beganConnected && this.#child === undefined && this.#pending === 0 && !this.#touched && !this.#tokenStored && this.#connect.state !== 'done'
  }

  /** Wait for a dialog or the server's answer, as part of an action: the first run cannot be left meanwhile. */
  async #waitFor<T>(what: Promise<T>): Promise<T> {
    this.#pending += 1
    if (this.#pending === 1) this.#env.changed()
    try {
      return await what
    } finally {
      this.#pending -= 1
      if (this.#pending === 0 && !this.#disposed) this.#env.changed()
    }
  }

  /** VS Code's own dialog, waited for as part of an action; `false` once the first run is gone meanwhile. */
  async #confirm(message: string, detail: string, action: string): Promise<boolean> {
    const yes = await this.#waitFor(this.#env.confirm(message, detail, action))
    return yes && !this.#disposed
  }

  /** What "How it works here" says of commands, from the last connection's own findings. */
  #works: FirstRunView['works']

  /** Where setup puts things in the Fieldbook home in use, as a person would type them (`~/…`). */
  #where(): FirstRunView['install']['where'] {
    const home = this.#env.env['HOME']
    const tilde = (path: string): string => (home !== undefined && home !== '' && home !== '/' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)
    const paths = this.#env.paths
    return { data: tilde(paths.dataDir), config: tilde(paths.configDir), command: tilde(paths.binLink), size: dshDownload(this.#platform()) }
  }

  #platform(): NodeJS.Platform {
    return this.#env.platform ?? process.platform
  }

  /** Whether a run of setup is going. */
  get running(): boolean {
    return this.#child !== undefined
  }

  /** Step 1: setup's steps 1, 2 and 7 (this computer, DeepSeek Harness and the core, the command). */
  async install(): Promise<void> {
    if (this.#disposed || this.#child !== undefined) return
    await this.#installRun()
  }

  /**
   * Windows, once installed without Fieldbook's sandbox: the same run of setup again (--install-only), which finds
   * DeepSeek Harness installed and whole and asks for the administrator's permission at once, before anything else.
   */
  async setUpSandbox(): Promise<void> {
    // Only where the Install step offers it: Windows, installed, nothing running or about to (a connection asks the
    // server first), and not connected by this first run (its own setup set the sandbox up, or said why not).
    const offered = this.#install.sandbox?.actions.some((action) => action.id === SET_UP_SANDBOX.id) === true
    if (this.#disposed || this.#child !== undefined || this.#pending > 0 || !this.#installed || !offered || this.#connect.state === 'running' || this.#connect.state === 'done') return
    await this.#installRun()
  }

  /**
   * What the Install step says of Windows' sandbox, from a run's `sandbox` event: nothing where it is set up (or not
   * Windows); why not, where it is not; and Set up the sandbox where that can change and `offer` allows it.
   */
  #sandboxSaid(sandbox: RunFacts['sandbox'], offer: boolean): SetupProblem | undefined {
    if (this.#platform() !== 'win32' || sandbox === undefined || sandbox.ok) return undefined
    const again = offer && sandbox.again === true
    return { text: sandbox.headline, fix: [WITHOUT_SANDBOX_WORDS, ...(again ? [SET_UP_SANDBOX_WORDS] : [])], actions: again ? [SET_UP_SANDBOX, SHOW_DETAILS] : [SHOW_DETAILS] }
  }

  async #installRun(): Promise<void> {
    const words = stepWords(this.#platform())
    // Installed before this run (Set up the sandbox, or the install run again): a run that stops or fails leaves it so.
    const wasInstalled = this.#installed
    const sandboxBefore = this.#install.sandbox
    this.#install = { state: 'running', progress: { done: 0, total: 4 }, doing: 'Checking Node, which Fieldbook runs on', since: this.#env.now(), problem: undefined }
    this.#env.changed()
    const facts = newFacts()
    const code = await this.#run(['--install-only', '--yes', '--events'], undefined, facts, (event) => {
      const stage = facts.step === undefined ? (facts.nodeState === 'ready' ? 1 : 0) : facts.step === 1 ? 1 : facts.step === 2 ? 2 : 3
      const doing =
        facts.step !== undefined
          ? words[facts.step]
          : facts.nodeState === 'downloading'
            ? 'Downloading Node from nodejs.org (about 30 MB), and checking its SHA-256'
            : facts.nodeState === 'unpacking'
              ? 'Unpacking Node, and listing its files'
              : 'Checking Node, which Fieldbook runs on'
      const seconds = event?.type === 'installing' ? ` (${String(event['seconds'])} s so far)` : ''
      // Windows' prompt for an administrator: said until setup moves on.
      this.#install = { ...this.#install, progress: { done: stage, total: 4 }, doing: facts.administrator === true ? ADMINISTRATOR_WORDS : `${doing ?? ''}${seconds}` }
    })
    if (this.#disposed) return
    if (code === 0) {
      this.#installed = true
      // Installed without Fieldbook's sandbox (Windows): said in the step, with Set up the sandbox where that can change.
      const sandbox = this.#sandboxSaid(facts.sandbox, true)
      this.#install = { state: 'done', progress: undefined, doing: undefined, since: undefined, problem: undefined, ...(sandbox === undefined ? {} : { sandbox }) }
    } else if (wasInstalled) {
      // Still installed: the step stays done, with what this run found of the sandbox (or what was said before), and
      // why this run ended.
      const sandbox = this.#sandboxSaid(facts.sandbox, true) ?? (facts.sandbox?.ok === true ? undefined : sandboxBefore)
      const ended = code === 130 ? { text: 'Stopped. Fieldbook is installed as before.', fix: [], actions: [] } : problemOf(facts, code, [SHOW_DETAILS])
      this.#install = { state: 'done', progress: undefined, doing: undefined, since: undefined, problem: ended, ...(sandbox === undefined ? {} : { sandbox }) }
    } else if (code === 130) {
      this.#install = { state: 'todo', progress: undefined, doing: undefined, since: undefined, problem: { text: stoppedText(facts), fix: [], actions: [] } }
    } else {
      const problem = problemOf(facts, code, [SHOW_DETAILS])
      const kept = sandboxKept(facts)
      this.#install = { state: 'failed', progress: undefined, doing: undefined, since: undefined, problem: kept === undefined ? problem : { ...problem, fix: [...problem.fix, kept] } }
    }
    this.#env.changed()
  }

  /**
   * Step 2: connect to the server the person named, with their choices. "Every site" and web search on are asked in
   * VS Code's own dialog first. Pairing where the server can pair; otherwise the page asks for a token.
   */
  async connect(server: string, network: NetworkChoice, webSearch: boolean, allowSwitch = false): Promise<void> {
    if (this.#child !== undefined || !this.#installed) return
    let normalized: string
    try {
      normalized = normalizeServer(server)
    } catch (error) {
      this.#connect = { ...this.#connect, state: 'failed', problem: { text: error instanceof ServerAddressError ? error.message : String(error), fix: [], actions: [] } }
      this.#env.changed()
      return
    }
    // Where the prompts and code go from now on: asked in VS Code's own dialog, with the host's copy of the address,
    // before every connection (a page could otherwise move a working install to another server).
    const where = serverDialog(normalized, this.#saved.server)
    if (!(await this.#confirm(where.message, where.detail, where.action))) return
    // What widens what the agent may do, compared with what config.json holds now.
    // "Off" < "Ask per site" < "Every site": each step up from what config.json holds is asked (a first install has
    // nothing to widen, and "Ask per site" is setup's default).
    const was = this.#saved.network === undefined ? undefined : WIDENESS[this.#saved.network]
    if (network === 'every-site' && (was === undefined || was < WIDENESS['every-site']) && !(await this.#confirm(EVERY_SITE_DIALOG.message, EVERY_SITE_DIALOG.detail, EVERY_SITE_DIALOG.action))) return
    if (network === 'per-site' && was !== undefined && was < WIDENESS['per-site'] && !(await this.#confirm(PER_SITE_DIALOG.message, PER_SITE_DIALOG.detail, PER_SITE_DIALOG.action))) return
    if (webSearch && !this.#saved.webSearch && !(await this.#confirm(WEB_SEARCH_DIALOG.message, WEB_SEARCH_DIALOG.detail, WEB_SEARCH_DIALOG.action))) return
    if (this.#child !== undefined || this.#disposed) return
    this.#asked = { server: normalized, network, webSearch, allowSwitch }
    this.#pasted = undefined
    this.#compare = undefined
    this.#tokenStored = false
    this.#check = { state: 'todo', lines: [] }
    this.#connect = { state: 'running', how: undefined, server: normalized, network, webSearch, allowSwitch, pairing: undefined, doing: 'Asking the server whether it can pair', problem: undefined }
    this.#env.changed()
    let health: OutcropHealth
    try {
      health = await this.#waitFor(this.#env.health(normalized))
    } catch (error) {
      if (this.#disposed) return
      this.#connect = { ...this.#connect, state: 'failed', doing: undefined, problem: { text: `${showControls(new URL(normalized).host)} does not answer as an Outcrop server: ${showControls(error instanceof Error ? error.message : String(error))}`, fix: ['Is the server on, and is this computer on the same network? Check the name: the one in the address of its console.'], actions: [] } }
      this.#env.changed()
      return
    }
    if (this.#disposed || this.#asked?.server !== normalized) return
    if (!canPair(health)) {
      // An Outcrop older than pairing: a token made in its console, pasted into the hidden field.
      this.#connect = { ...this.#connect, state: 'todo', how: 'paste', doing: undefined }
      this.#env.changed()
      return
    }
    await this.#connectRun('pair')
  }

  /** "Paste a token instead": pairing stops, if it waits (nothing is stored), and the page asks for the token. */
  async paste(): Promise<void> {
    if (this.#asked === undefined) return
    const child = this.#child
    if (child !== undefined) {
      child.stop()
      await child.exited
    }
    this.#connect = { ...this.#connect, state: 'todo', how: 'paste', pairing: undefined, doing: undefined, problem: undefined }
    this.#env.changed()
  }

  /** The token pasted, for the server asked: to setup's stdin, and nowhere else. */
  async token(token: string): Promise<void> {
    if (this.#child !== undefined || this.#asked === undefined || this.#connect.how !== 'paste') return
    this.#pasted = token
    await this.#connectRun('token')
  }

  /** Cancel: stop the run that is going, and forget a pasted token. What it leaves is said by its own step. */
  cancel(): void {
    this.#pasted = undefined
    this.#child?.stop()
  }

  /** Try a failed step again, with the same choices: the install, or the connection (keeping a stored token). */
  async retry(step: 'install' | 'connect'): Promise<void> {
    if (this.#child !== undefined) return
    if (step === 'install') return this.install()
    if (this.#asked === undefined) return
    await this.#connectRun(this.#pasted !== undefined ? 'token' : this.#tokenStored || this.#connect.state === 'done' ? 'keep' : this.#connect.how === 'paste' ? 'paste' : 'pair')
  }

  /** Back to the server's step: the name and the choices can be changed. Pairing that waits stops. */
  async change(): Promise<void> {
    const child = this.#child
    if (child !== undefined) {
      child.stop()
      await child.exited
    }
    this.#pasted = undefined
    this.#compare = undefined
    this.#connect = { ...this.#connect, state: 'todo', how: undefined, pairing: undefined, doing: undefined, problem: undefined }
    this.#check = { state: 'todo', lines: [] }
    this.#env.changed()
  }

  /** Compare the fingerprint setup gave again, in VS Code's own dialog; on "the same", connect with it. */
  async compareAgain(): Promise<void> {
    const compare = this.#compare
    if (compare === undefined || this.#child !== undefined || this.#asked === undefined) return
    const dialog = compareDialog(compare.host, compare.sha256, compare.limited)
    if (!(await this.#confirm(dialog.message, dialog.detail, dialog.action))) return
    if (this.#disposed) return
    await this.#connectRun(this.#pasted !== undefined ? 'token' : 'keep', ['--ca-sha256', compare.sha256])
  }

  /** Keep plain HTTP with a server that offers HTTPS, once VS Code's own dialog has said what it means. */
  async plainHttp(): Promise<void> {
    if (this.#child !== undefined || this.#asked === undefined) return
    if (!(await this.#confirm(PLAIN_HTTP_DIALOG.message, PLAIN_HTTP_DIALOG.detail, PLAIN_HTTP_DIALOG.action))) return
    if (this.#disposed) return
    await this.#connectRun(this.#pasted !== undefined ? 'token' : this.#tokenStored ? 'keep' : 'pair', ['--http'])
  }

  /** Stop any run (the window is closing, or the first run is left). */
  dispose(): void {
    this.#disposed = true
    this.#pasted = undefined
    this.#child?.stop()
  }

  /** The server the first run is about: the one asked for, or the one in its form, or the one config.json names. */
  server(): string | undefined {
    return this.#asked?.server ?? this.#connect.server ?? this.#saved.server
  }

  /**
   * The server's own page, for "Open the server's page" (which may be its console): the server's name on its usual
   * port, in the scheme it was named or saved with. A guess: the host opens the console's address instead where the
   * server's /health has given it.
   */
  consoleAddress(): string | undefined {
    const server = this.server()
    return server === undefined ? undefined : serverPageGuess(server)
  }

  /**
   * Run setup to connect: steps 1 to 7, with the server and the choices the host keeps, and the token by pairing
   * (`pair`), on stdin (`token`), or the one stored already (`keep`, after a pairing that stored it, or to try again).
   */
  async #connectRun(how: 'pair' | 'token' | 'keep' | 'paste', extra: readonly string[] = []): Promise<void> {
    const asked = this.#asked
    // A first run left or gone (the window closing) runs nothing more.
    if (this.#disposed || asked === undefined || this.#child !== undefined) return
    if (how === 'paste') {
      this.#connect = { ...this.#connect, state: 'todo', how: 'paste', doing: undefined, problem: undefined }
      this.#env.changed()
      return
    }
    const args = ['--server', asked.server, '--network', asked.network === 'ask' ? 'off' : asked.network, '--web-search', asked.webSearch ? 'on' : 'off', ...(asked.allowSwitch === true || this.#saved.allowSwitch === true ? ['--allow-switch', asked.allowSwitch === true ? 'on' : 'off'] : []), '--yes', '--events', ...extra]
    if (how === 'pair') args.push('--pair')
    if (how === 'token') args.push('--token-stdin')
    const token = how === 'token' ? this.#pasted : undefined
    if (how === 'token' && token === undefined) return
    this.#compare = undefined
    this.#connect = { ...this.#connect, state: 'running', how: how === 'token' ? 'paste' : how === 'pair' ? 'pair' : this.#connect.how, doing: stepWords(this.#platform())[3], pairing: undefined, problem: undefined }
    this.#check = { state: 'todo', lines: [] }
    this.#env.changed()
    const facts = newFacts()
    const code = await this.#run(args, token, facts, (event) => {
      if (event?.type === 'pairing') {
        this.#connect = {
          ...this.#connect,
          pairing: { code: String(event['code']), name: String(event['name']), host: String(event['host']), expiresAt: Number(event['expiresAt']), web: Array.isArray(event['wants']) && (event['wants'] as unknown[]).includes('web'), switch: Array.isArray(event['wants']) && (event['wants'] as unknown[]).includes('switch') },
          doing: undefined,
        }
        return
      }
      if (event?.type === 'paired') {
        this.#tokenStored = true
        this.#connect = { ...this.#connect, pairing: undefined }
      }
      if (facts.step !== undefined && facts.step >= 5) {
        this.#connect = { ...this.#connect, state: 'done', doing: undefined, pairing: undefined }
        this.#check = { state: 'running', lines: checkLines(facts, asked) }
      }
      if (this.#connect.pairing === undefined && facts.step !== undefined) this.#connect = { ...this.#connect, doing: this.#connect.state === 'running' ? stepWords(this.#platform())[facts.step] : undefined }
      // Setup sets the sandbox up again where it is missing (Windows): its prompt said, until setup moves on.
      if (facts.administrator === true && this.#connect.state === 'running') this.#connect = { ...this.#connect, doing: ADMINISTRATOR_WORDS }
    })
    if (this.#disposed) return
    // The connection's setup sets Windows' sandbox up too where it is missing (its prompt first): the Install step says
    // what it found now, with no button of its own (the check says it, and the next setup asks again).
    if (facts.sandbox !== undefined && this.#install.state === 'done') {
      const sandbox = this.#sandboxSaid(facts.sandbox, false)
      const { sandbox: _was, ...install } = this.#install
      this.#install = { ...install, problem: undefined, ...(sandbox === undefined ? {} : { sandbox }) }
    }
    if (facts.network !== undefined) {
      const setting = facts.network.setting
      const network = setting === 'per-site' || setting === 'every-site' || setting === 'ask' ? setting : 'allow'
      this.#works = { network, sandbox: facts.sandbox?.ok ?? network !== 'allow' }
    }
    // A token stored by this run (pairing, or the pasted one) is kept for a run again: no new pairing, nothing pasted again.
    if (facts.paired !== undefined || (facts.token !== undefined && how === 'token')) this.#tokenStored = true
    // Whatever this run may have written (a token, the configuration): the first run can no longer be left as it began.
    if (code === 0 || this.#tokenStored || facts.token !== undefined || facts.paired !== undefined || (facts.step !== undefined && facts.step >= 5)) this.#touched = true
    if (code === 0) {
      // The server setup saved must be the one the person named: setup takes an HTTPS address only on that host.
      const saved = await loadConfig(this.#env.paths.configJson).catch(() => undefined)
      const sameHost = saved !== undefined && new URL(saved.server.url).hostname === new URL(asked.server).hostname
      this.#pasted = undefined
      this.#connect = { ...this.#connect, state: 'done', doing: undefined, pairing: undefined, problem: undefined }
      const lines = checkLines(facts, asked)
      if (!sameHost) lines.unshift({ mark: 'fail', text: `Fieldbook's configuration does not name the server you gave (${showControls(new URL(asked.server).hostname)}). Run fieldbook doctor.` })
      this.#check = { state: lines.some((line) => line.mark === 'fail') ? 'failed' : 'done', lines }
    } else if (code === 130) {
      this.#pasted = undefined
      // Said from what this run had written when it stopped.
      if (facts.step !== undefined && facts.step >= 5) {
        this.#tokenStored = true
        const said = facts.step >= 6 ? 'Stopped while checking. The token and configuration are stored; Try again checks them.' : 'Stopped while writing the configuration. The token is stored; Try again writes the configuration and checks it.'
        this.#connect = { ...this.#connect, state: 'done', doing: undefined, pairing: undefined, problem: undefined }
        this.#check = { state: 'failed', lines: [...checkLines(facts, asked), { mark: 'warn', text: said }] }
      } else {
        const stored = facts.paired !== undefined || (facts.token !== undefined && how !== 'pair')
        if (stored) this.#tokenStored = true
        this.#connect = {
          ...this.#connect,
          state: 'todo',
          doing: undefined,
          pairing: undefined,
          problem: { text: stored ? 'Stopped. The token is stored; Try again goes on from there.' : 'Stopped. Nothing was stored: a token the console approves now is revoked by the server after two minutes.', fix: [], actions: [] },
        }
        this.#check = { state: 'todo', lines: [] }
      }
    } else if (CHECK_CODES.has(code) && facts.step !== undefined && facts.step >= 5) {
      this.#pasted = undefined
      this.#connect = { ...this.#connect, state: 'done', doing: undefined, pairing: undefined }
      this.#check = { state: 'failed', lines: [...checkLines(facts, asked), { mark: 'fail', text: problemOf(facts, code, []).text }] }
    } else {
      const actions: Action[] = []
      if (facts.compare !== undefined) {
        this.#compare = facts.compare
        actions.push({ id: 'compareAgain', label: 'Compare the fingerprint' }, { id: 'usePlainHttp', label: 'Use plain HTTP' })
      }
      if (facts.failure?.reason === 'pairing-closed' || facts.failure?.reason === 'pairing-ended') actions.push({ id: 'openConsole', label: "Open the server's page" })
      // As setup offers in a terminal: where pairing cannot go on, a token made in the console, pasted.
      if (facts.failure?.reason === 'pairing-closed' || facts.failure?.reason === 'pairing-ended' || facts.failure?.reason === 'pairing-rejected') actions.push({ id: 'pasteToken', label: 'Paste a token instead' })
      actions.push(SHOW_DETAILS)
      this.#connect = { ...this.#connect, state: 'failed', doing: undefined, pairing: undefined, problem: problemOf(facts, code, actions) }
      this.#check = { state: 'todo', lines: [] }
      if (SERVER_CODES.has(code) && facts.compare !== undefined) {
        this.#env.changed()
        // Asked at once, in VS Code's own dialog: the person compares, or chooses Cancel and decides on the panel.
        await this.compareAgain()
        return
      }
    }
    this.#env.changed()
  }

  /** One run of setup: its events followed, its words to "Show details", its exit code. */
  async #run(args: readonly string[], stdinLine: string | undefined, facts: RunFacts, onEvent: (event: Record<string, unknown> | undefined) => void): Promise<number> {
    // Never a run for a first run that is gone (left, or the window closing): nothing could show or stop it.
    if (this.#disposed) return 130
    this.#env.details.line(`--- Fieldbook setup ${args.filter((arg) => arg !== '--events').join(' ')}`)
    let child: SetupChild
    try {
      child = this.#env.spawn(args, this.#env.env, stdinLine)
    } catch (error) {
      facts.bootstrapError = `Fieldbook's setup could not be started: ${error instanceof Error ? error.message : String(error)}`
      return 1
    }
    this.#child = child
    this.#env.changed()
    child.onLine((stream, line) => {
      if (stream === 'err') {
        this.#env.details.line(line)
        const said = /^setup\.(?:sh|ps1): (.*)$/.exec(line)
        if (said !== null) facts.bootstrapError = said[1]
        return
      }
      const event = parseEvent(line)
      if (event === undefined) return
      applyEvent(facts, event)
      onEvent(event)
      this.#env.changed()
    })
    const code = await child.exited
    this.#child = undefined
    this.#env.details.line(`--- ended with exit code ${code}`)
    return code
  }
}

/** A server's name, as the page shows it: its host name, or nothing where there is none. */
function hostnameOf(server: string | undefined): string {
  if (server === undefined) return ''
  try {
    return new URL(server).hostname
  } catch {
    return ''
  }
}

/** One event line, as an object with a string `type`; anything else is not an event. */
function parseEvent(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith('{') || line.length > 65_536) return undefined
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Record<string, unknown>)['type'] === 'string' ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? showControls(value) : '')
const strings = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : null)

/** What an event says, kept for the step's lines and for its end. */
export function applyEvent(facts: RunFacts, event: Record<string, unknown>): void {
  switch (event['type']) {
    case 'node':
      facts.nodeState = text(event['state'])
      return
    case 'step':
      if (typeof event['step'] === 'number') facts.step = event['step']
      facts.administrator = false
      return
    case 'failed':
      facts.failure = { code: typeof event['code'] === 'number' ? event['code'] : 1, message: text(event['message']), fix: (strings(event['fix']) ?? []).map(showControls), reason: typeof event['reason'] === 'string' ? event['reason'] : undefined }
      return
    case 'compare':
      facts.compare = { host: text(event['host']), sha256: text(event['sha256']), limited: event['limited'] === true }
      return
    case 'server':
      facts.server = { url: text(event['url']), model: text(event['model']), context: typeof event['context'] === 'number' ? event['context'] : 0 }
      return
    case 'token':
      facts.token = { name: typeof event['name'] === 'string' ? showControls(event['name']) : null, scopes: strings(event['scopes']) }
      return
    case 'sandbox':
      facts.administrator = false
      facts.sandbox = { ok: event['ok'] === true, headline: text(event['headline']), again: event['again'] === true }
      return
    case 'network':
      facts.network = { setting: text(event['setting']), chosen: typeof event['chosen'] === 'string' ? event['chosen'] : null }
      return
    case 'web':
      facts.web = event['on'] === true
      return
    case 'privacy':
      facts.privacy = event['ok'] === true
      return
    case 'answered':
      facts.answered = { seconds: typeof event['seconds'] === 'number' ? event['seconds'] : 0, preset: typeof event['preset'] === 'string' ? showControls(event['preset']) : null }
      return
    case 'question-skipped':
      facts.questionSkipped = true
      return
    case 'administrator':
      if (event['state'] === 'done') {
        facts.administrator = false
        facts.sandboxMade = true
      } else {
        facts.administrator = true
        facts.asked = true
      }
      return
    case 'paired':
      facts.paired = { name: text(event['name']), scopes: strings(event['scopes']) ?? [] }
      return
  }
}

/**
 * Windows: what a run that ended before the install was done left of the sandbox, which setup makes before it (its
 * accounts, group, filters and record, and the passwords kept): undefined where it made none.
 */
function sandboxKept(facts: RunFacts): string | undefined {
  const sandboxFailed = facts.sandbox?.ok === false
  if (facts.sandboxMade !== true && !(facts.asked === true && !sandboxFailed)) return undefined
  const stay = facts.sandboxMade === true ? "Fieldbook's sandbox accounts, made before the install, stay" : "Fieldbook's sandbox accounts may have been made before the stop, and stay if so"
  return `${stay}: Install again finishes setting Fieldbook up, and fieldbook uninstall then removes everything, the accounts included.`
}

/** What the Install step says when the install was stopped. */
function stoppedText(facts: RunFacts): string {
  const kept = sandboxKept(facts)
  return kept === undefined ? "The install was stopped. Nothing of it was kept but Node's download, which the next install uses." : `The install was stopped. Nothing of DeepSeek Harness's install was kept but Node's download. ${kept}`
}

/** What a run that stopped says, and what can be done. */
function problemOf(facts: RunFacts, code: number, actions: readonly Action[]): SetupProblem {
  if (facts.failure?.reason === 'agent-busy') return { text: AGENT_BUSY_TEXT, fix: [], actions }
  if (facts.failure !== undefined) return { text: facts.failure.message, fix: facts.failure.fix, actions }
  if (code >= BOOTSTRAP.min && code <= BOOTSTRAP.max && facts.bootstrapError !== undefined) return { text: showControls(facts.bootstrapError), fix: [], actions }
  if (facts.bootstrapError !== undefined) return { text: showControls(facts.bootstrapError), fix: [], actions }
  return { text: `Fieldbook's setup stopped (exit code ${code}). Show details has what it said.`, fix: [], actions }
}

/** The check, in plain words (PLAN §4.3), from what setup found. */
export function checkLines(facts: RunFacts, asked: Connection): CheckLine[] {
  const lines: CheckLine[] = []
  if (facts.server !== undefined) {
    const https = facts.server.url.startsWith('https://')
    const preset = facts.answered?.preset
    const context = facts.server.context > 0 ? `${Math.round(facts.server.context / 1000)}K context` : undefined
    const about = [preset === null || preset === undefined ? undefined : `preset ${preset}`, context].filter((part) => part !== undefined).join(', ')
    lines.push({ mark: 'ok', text: `The server answers${about === '' ? '' : ` (${about})`}` })
    lines.push(
      https
        ? { mark: 'ok', text: 'Your prompts and the token go to it over HTTPS' }
        : { mark: 'warn', text: "Plain HTTP: your prompts and this computer's token cross the network unencrypted. fieldbook setup in a terminal moves to HTTPS where the server offers it." },
    )
  }
  if (facts.token !== undefined) {
    const scopes = facts.token.scopes
    const uses = scopes === null ? '' : `, and may use ${scopes.includes('web') ? 'the model and the web tools' : scopes.includes('inference') ? 'the model' : scopes.join(', ')}`
    const name = facts.token.name === null ? '' : ` (it is called “${facts.token.name}” on the server${uses})`
    lines.push({ mark: 'ok', text: `This computer's token works${name}` })
    if (asked.webSearch && scopes !== null && !scopes.includes('web')) {
      lines.push({ mark: 'warn', text: "The token may not use the web tools: the console did not grant the web scope. Give it in the console (Access, this computer's token), or pair again with web search on." })
    }
    if (asked.allowSwitch === true && scopes !== null && !scopes.includes('switch') && !scopes.includes('admin')) {
      lines.push({ mark: 'warn', text: 'The token may not switch the server\'s model: the approver left that out. Give it "Switch the model" in the console (Tokens), or connect again and approve that line.' })
    }
  }
  if (facts.privacy) lines.push({ mark: 'ok', text: 'Nothing is configured to leave your network' })
  if (facts.sandbox !== undefined || facts.network !== undefined) {
    const setting = facts.network?.setting
    if (facts.sandbox?.ok === false || setting === 'allow') lines.push({ mark: 'warn', text: `${facts.sandbox?.headline ?? 'The sandbox cannot keep commands off the network here.'} Commands may use the network.` })
    else if (setting === 'per-site') lines.push({ mark: 'ok', text: 'The sandbox works, and commands ask before reaching each new site (Ask per site)' })
    else if (setting === 'every-site') lines.push({ mark: 'ok', text: 'The sandbox works; commands reach every site on the internet without asking, as you chose (Every site)' })
    else if (setting === 'ask') lines.push({ mark: 'ok', text: 'The sandbox works, and commands have no network: they ask before using it (Off)' })
    if (setting !== undefined && facts.network?.chosen !== null && facts.network?.chosen !== undefined && facts.network.chosen !== setting && setting !== 'allow') {
      lines.push({ mark: 'warn', text: "This computer's sandbox cannot give the network setting you chose; setup used what it can, and keeps your choice for when it can." })
    }
  }
  if (facts.answered !== undefined) lines.push({ mark: 'ok', text: `A test question was answered in ${facts.answered.seconds} s (the first one is the slow one)` })
  else if (facts.questionSkipped) lines.push({ mark: 'warn', text: "The test question was not asked: a session is running on this computer, and it would push that session's conversation out of the server's memory" })
  return lines
}
