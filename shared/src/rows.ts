// What Fieldbook sets in dsh's configuration, as data.
//
// This is the one place that says it. The patch generator (patch.ts) writes exactly these rows, and the lockdown
// check (lockdown.ts) requires exactly these rows in what dsh then reports, so the two cannot drift apart: a row
// added here is written and checked, and a row removed here is neither.
//
// Every row and key was run at the pinned dsh, 0.2.2-rc.5. `why` is the reason for a row in a few words; it goes
// into the patch as a comment and into the check's messages.
import { posix, win32 } from 'node:path'
import type { FieldbookConfig } from './config.ts'
import { TOKEN_REF } from './credentials.ts'
import { GOAL_ROUND_LIMIT } from './gateway/goals.ts'
import { ALL_PRESET_IDS, DEFAULT_PRESET_ID, PRESET_PACKAGE, presetPlugins, presetRowId } from './presets.ts'
import { sandboxRunnerCommand } from './sandbox-runner.ts'
import type { SandboxRunnerOptions } from './sandbox-runner.ts'
import { isSeatbeltRunner, SEATBELT_FAILURE_SIGNATURES, seatbeltRunnerCommand } from './seatbelt-runner.ts'
import type { SeatbeltRunnerOptions } from './seatbelt-runner.ts'
import { isWindowsRunner, WINDOWS_FAILURE_SIGNATURES, windowsRunnerCommand } from './windows/runner.ts'
import type { WindowsRunnerOptions } from './windows/runner.ts'
import { JsExpression } from './values.ts'
import type { PatchValue } from './values.ts'

/**
 * What the sandbox script is made for, but the network setting: bwrap's on Linux, Seatbelt's on macOS, Fieldbook's
 * runner on Windows.
 */
export type SandboxRunner = Omit<SandboxRunnerOptions, 'network'> | Omit<SeatbeltRunnerOptions, 'network'> | Omit<WindowsRunnerOptions, 'network'>

/** What the patch is made for, besides `config.json`. */
export interface PatchOptions {
  /** Fieldbook's version. It goes to the server with each request, so its Requests page can say "Fieldbook". */
  readonly appVersion: string
  /**
   * What Fieldbook's sandbox script is made for (sandbox-runner.ts on Linux, seatbelt-runner.ts on macOS), but the
   * network setting, which config.json gives. The patch carries the whole script, which dsh runs every sandboxed
   * command through. Leave it out when the system's sandbox cannot be used on this computer; dsh then falls back to its
   * own, weaker, sandbox.
   */
  readonly sandboxRunner?: SandboxRunner | undefined
  /**
   * Fieldbook's guard plugin (dsh-plugins/fieldbook-guard.mjs) as installed with the core, by absolute path
   * (install.json's core.guard): dsh loads it from there, and the check requires it at exactly that path. Every patch
   * has it: without it, dsh's file tools would be free to change the files other programs run.
   */
  readonly guardPlugin: string
  /**
   * The file of the server's own certificate authority (paths.serverCa of config.json's `server.caSha256`), as an
   * absolute path: the guard's row names it, with that fingerprint, and the guard adds it to what dsh's process
   * trusts. Required when config.json names an authority; left out otherwise.
   */
  readonly serverCaFile?: string | undefined
  /** The system the patch is for: this process's when left out (the presets' command tool depends on it). */
  readonly platform?: NodeJS.Platform | undefined
}

/** An absolute path, on POSIX (/…) or on a Windows drive (C:\…). */
function isAbsolutePath(path: string): boolean {
  return posix.isAbsolute(path) || (/^[A-Za-z]:\\/.test(path) && win32.isAbsolute(path))
}

/** One of dsh's own rows as Fieldbook wants it: switched off, or with exactly this configuration. */
export type RowRule =
  | { readonly id: string; readonly why: string; readonly off: true }
  | { readonly id: string; readonly why: string; readonly config: PatchValue }

/** A row Fieldbook adds to dsh's configuration. */
export type InsertedRow = { readonly id: string; readonly name: string; readonly config: PatchValue }

/** A plugin of Fieldbook's own that the patch adds: a row naming the module by absolute path, with its configuration. */
export interface InsertedPlugin {
  readonly id: string
  /** The module, as an absolute path. dsh shows it as a file: URL. */
  readonly path: string
  readonly why: string
  /** Its configuration, exactly as written; none when it has none. */
  readonly config?: GuardConfig | undefined
}

/** The guard's configuration: the server's own certificate authority, its file and the fingerprint it must have. */
export interface GuardConfig {
  readonly serverCa: { readonly file: string; readonly sha256: string }
}

export interface PatchSection {
  readonly title: string
  readonly rules: readonly RowRule[]
}

/** Everything the patch says: the rows of dsh's that it changes, section by section, then the rows it adds. */
export interface PatchModel {
  readonly sections: readonly PatchSection[]
  /** Fieldbook's own plugins. */
  readonly plugins: readonly InsertedPlugin[]
  /** Fieldbook's agent presets. */
  readonly inserted: readonly InsertedRow[]
  /**
   * The server whose MCP endpoint the presets with web search connect to (config.json's server, when its
   * `options.webSearch` is on); `undefined` when they connect to none. The one MCP server the lockdown allows.
   */
  readonly webServer: string | undefined
}

/** What the guard plugin's row says it does (fieldbook-guard.mjs), above it in the patch. */
export const GUARD_WHY =
  "Fieldbook's guard: no tool runs in a session whose folder Fieldbook refuses, and the working directory moves to none (the supervisor is asked before each call); dsh's own file tools ask the person before they change a file other programs run (.git, .vscode, .envrc and the like); every call to an MCP server asks first; and goals keep Fieldbook's round limit"

/** The id of the guard plugin's row. */
export const GUARD_ROW_ID = 'fieldbook-guard'

/** The name Fieldbook's one provider has in dsh. */
export const PROVIDER_ID = 'outcrop'

/** The most a single reply may be, in tokens. */
export const MODEL_MAX_OUTPUT_TOKENS = 16384

/** Two hours: how long dsh waits for a reply to begin, and through silence inside one. Its defaults are ten and
 * five minutes, and the second also covers a request waiting in the server's queue. */
const REPLY_TIMEOUT_MS = 7_200_000

function off(id: string, why: string): RowRule {
  return { id, why, off: true }
}

function set(id: string, config: PatchValue, why: string): RowRule {
  return { id, why, config }
}

/**
 * Every row of the pinned dsh that can reach something other than the model server, and what closes it.
 * (`llm-pi-ai` can too; the patch owns its whole list of providers, which is the first section.)
 */
export const NOTHING_ELSE_IS_CONTACTED: readonly RowRule[] = [
  off('session-telemetry-otel', "session upload to DeepSeek's collector"),
  off('desktop-product-telemetry', "telemetry of dsh's desktop app; off outside it already, and stated here so that the check is simple"),
  off('product-analytics', "analytics of dsh's desktop app; the same"),
  off('llm-deepseek', "DeepSeek's API, and its model list every 10 minutes, whenever a DeepSeek key is in the environment"),
  off('llm-deepseek-account', "DeepSeek's API through a DeepSeek account"),
  off('deepseek-account', "DeepSeek's account and sign-in services"),
  off('session-log-deepseek', 'adds the session log to requests to DeepSeek'),
  off('plugin-package-inventory-deepseek', 'adds the list of plugins to requests to DeepSeek'),
  off('web-search-deepseek', "dsh's own web_search, through DeepSeek"),
  off('web-deepseek-api', "DeepSeek's search and fetch API"),
  off('web-fetch-http', "dsh's own web_fetch: a GET to any address, private ones included"),
  off('plugin-manager', 'npm registries, GitHub and CDNs; also the way optional bundles get added'),
  set('ui-plugin-manager', { registryProbeEnabled: false }, "dsh's install dialog would ping npm registries"),
  set('mcp-manager', { servers: {} }, "no MCP servers, and none can be added from dsh's settings"),
  off('preset-standard', 'dsh\'s own "standard" preset: it carries web_fetch, plugin_manager and schedules'),
  off('preset-ptc', 'dsh\'s own "ptc" preset: the same, and it runs programs the model writes'),
  off('preset-cordis', 'dsh\'s own "cordis" preset: the same, and tools for changing dsh itself'),
  off('preset-minimal', 'dsh\'s own "minimal" preset: a shell with none of Fieldbook\'s settings'),
  off('session-title-llm', 'a second conversation beside the first step of every session; titles come from the first prompt'),
]

/** Parts of dsh's own app that a Fieldbook session should not have. */
export const NOT_FOR_THIS_PANEL: readonly RowRule[] = [
  off('harness-dev-context', 'tells the model it is talking through the DeepSeek Harness Web GUI'),
  off(
    'tool-working-directory',
    "gives every session dsh's working_directory tool, chats too; Fieldbook's agent presets have it themselves, so that a chat has no tool at all",
  ),
  off('skill-office', 'skills for Office documents'),
  off('office-kit', 'the tools behind those skills'),
  off('schedule', 'timers that start turns on their own'),
  off('deliverable-file-references', 'tells the model to use the "present" tool, which Fieldbook does not mount; the presets say how to mention a file'),
  off('terminal-controller', "dsh's own terminal API, which the panel does not use"),
  off('ui-sidebar-terminal', "the terminal pane of dsh's own web UI"),
  off(
    'hmr',
    "would watch dsh's code and configuration files and load each change as it happens, after Fieldbook checked them at the start; off, dsh does not watch them, though its own settings still read the configuration files again whenever a setting is changed",
  ),
  off('client-hmr', "reloads the code of dsh's own web client while it runs, for dsh's own development"),
  set(
    'web-runtime',
    // A patch replaces a row's whole configuration, so dsh's own two other keys are restated as dsh has them.
    { openBrowser: false, printUrl: true, publicUrl: new JsExpression('ctx.webStartup.publicUrl'), surfaceContext: false },
    "never open a browser, and do not add dsh's text about its web UI to the prompt",
  ),
  off(
    'workspace-changes',
    "runs git add --all in the session's folder at every turn's start, outside any sandbox, so git would run whatever a .git/config written there names (core.fsmonitor, a filter) with the person's rights; Fieldbook's own checkpoints take its place",
  ),
  off('ui-deliverables', "the pane of dsh's own web UI that shows a turn's changes: it needs workspace-changes, and would not load without it"),
  set(
    'connection',
    // A patch replaces a row's whole configuration, so dsh's own list of trusted hosts is restated as dsh has it.
    { trustedHosts: new JsExpression('ctx.webStartup.trustedHosts'), cookieMaxAgeDays: 1 },
    "dsh's sign-in cookie lasts one day, not dsh's 30, so that a copied cookie opens dsh for no longer",
  ),
  set('session-query-sqlite', { path: ':memory:', openAt: 'first-search' }, 'session search, which is off as shipped'),
]

/**
 * dsh's permission presets, as its base bundle ships them, with no `defaultPreset`. A new session starts with the
 * sandbox mode and approval policy of the default preset: the `defaultPreset` when one is set (and dsh's own settings
 * can set one, even while dsh runs), otherwise the preset that matches the `sandbox-policy` and `approval` rows.
 * Stated in the patch, the row cannot be changed through dsh's settings.
 */
const PERMISSION_PRESETS: PatchValue = {
  presets: {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  },
}

/**
 * The sandbox for the agent's commands, and one limit.
 *
 * dsh's own `sandbox-policy` and `approval` rows read DSH_PERMISSION_MODE from the environment; with
 * `danger-full-access` there, a new session has no sandbox at all (run, and seen). So both are written out with
 * plain values. `workspaceRoot` is dsh's own expression, restated because a patch replaces the whole configuration.
 */
function sandboxAndLimits(config: FieldbookConfig, options: PatchOptions): RowRule[] {
  return [
    set(
      'sandbox-policy',
      { mode: 'workspace-write', workspaceRoot: new JsExpression('process.cwd()') },
      'commands may write in the project folder only, whatever DSH_PERMISSION_MODE says in the environment',
    ),
    set('approval', { policy: 'ask' }, 'leaving the sandbox takes an approval, whatever DSH_PERMISSION_MODE says in the environment'),
    set(
      'permission',
      PERMISSION_PRESETS,
      "dsh's own permission presets and no default among them, so that a new session starts with the two rows above, whatever dsh's settings say",
    ),
    ...(options.sandboxRunner === undefined ? [] : [sandboxRow(options.sandboxRunner, scriptNetwork(config, options))]),
    set('goal', { defaultMaxGoalRounds: GOAL_ROUND_LIMIT }, "dsh's default is 256 unattended rounds"),
  ]
}

/** The `sandbox` row: dsh runs every sandboxed command through Fieldbook's script, written out in it. */
function sandboxRow(runner: SandboxRunner, network: FieldbookConfig['options']['commandsNetwork']): RowRule {
  if (isWindowsRunner(runner)) {
    return set(
      'sandbox',
      { runnerCommand: windowsRunnerCommand({ ...runner, network }), runnerFailureSignatures: [...WINDOWS_FAILURE_SIGNATURES] },
      "every sandboxed command runs through Fieldbook's runner: as a sandbox account of its own, never as you, with a write-restricted token at Low integrity, so that it writes only in the session's folder (whose repository and editor settings stay read-only to it), cannot read your profile, Fieldbook's files among it, and reaches the network only as Windows' filters let that account: Fieldbook's proxy alone, unless commands are allowed the network",
    )
  }
  if (isSeatbeltRunner(runner)) {
    return set(
      'sandbox',
      { runnerCommand: seatbeltRunnerCommand({ ...runner, network }), runnerFailureSignatures: [...SEATBELT_FAILURE_SIGNATURES] },
      "every sandboxed command runs through Fieldbook's script, written out here: macOS's sandbox with Fieldbook's own profile, which hides Fieldbook's folders from the command, keeps the project's repository and editor settings read-only, keeps it from other programs and Unix sockets, and takes the network away unless commands are allowed it, leaving them only Fieldbook's proxy where it is on",
    )
  }
  return set(
    'sandbox',
    {
      runnerCommand: sandboxRunnerCommand({ ...runner, network }),
      runnerFailureSignatures: ['bwrap: '],
    },
    "every sandboxed command runs through Fieldbook's script, written out here: it hides Fieldbook's folders and the services in /run and /tmp from the command, keeps the project's repository and editor settings read-only, and takes the network away unless commands are allowed it, leaving them only Fieldbook's proxy where it is on",
  )
}

/**
 * The setting the sandbox script is made for: config.json's, but "Off" (`ask`) for "Ask per site" or "Every site"
 * where the script is given no proxy (it could not be made to work in this computer's sandbox, sandboxRunnerFor): so
 * commands then have no network, rather than the network.
 */
function scriptNetwork(config: FieldbookConfig, options: PatchOptions): FieldbookConfig['options']['commandsNetwork'] {
  const network = config.options.commandsNetwork
  return (network === 'per-site' || network === 'every-site') && options.sandboxRunner?.proxy === undefined ? 'ask' : network
}

function provider(config: FieldbookConfig, options: PatchOptions): RowRule[] {
  return [
    set(
      'llm-pi-ai',
      {
        providers: {
          [PROVIDER_ID]: {
            displayName: 'Outcrop',
            // A name, not the token: dsh looks it up in its credentials file.
            apiKeyEnv: TOKEN_REF,
            api: 'openai-completions',
            baseURL: `${config.server.url}/v1`,
            defaultInput: config.model.images ? ['text', 'image'] : ['text'],
            headers: { 'X-Outcrop-App': `fieldbook/${options.appVersion}` },
            // Sends the session ID as prompt_cache_key, so the server can tell this computer's conversations apart.
            cacheRetention: 'long',
            timeoutMs: REPLY_TIMEOUT_MS,
            streamIdleTimeoutMs: REPLY_TIMEOUT_MS,
            // No `reasoning` key: a request that names no thinking level runs with thinking off, which is what
            // dsh's own summary request needs. Fieldbook chooses thinking for each session when it creates it.
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: 'max_tokens',
              supportsUsageInStreaming: true,
              thinkingFormat: 'qwen-chat-template',
              requiresReasoningContentOnAssistantMessages: true,
            },
            models: [
              {
                // The plain ID: whatever preset the server runs, never a request to switch.
                id: config.model.id,
                name: 'Outcrop',
                contextWindow: config.model.contextWindow,
                maxTokens: MODEL_MAX_OUTPUT_TOKENS,
                reasoningEfforts: { off: null, high: 'high' },
              },
            ],
          },
        },
      },
      'the whole list of providers is this one, so nothing can be added to it',
    ),
    set('agent-default-model', { provider: PROVIDER_ID, model: config.model.id }, "dsh's own default is DeepSeek's cloud"),
  ]
}

/**
 * Everything the patch says for one configuration.
 * @throws when `options` cannot be used: a version that is not a version, a path for the sandbox script or the guard
 * plugin that is not absolute or not on one line (see sandboxRunnerScript).
 */
export function patchModel(config: FieldbookConfig, options: PatchOptions): PatchModel {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(options.appVersion)) throw new Error('appVersion must be a version number such as 0.1.0.')
  if (typeof options.guardPlugin !== 'string' || !isAbsolutePath(options.guardPlugin) || /\p{Cc}/u.test(options.guardPlugin)) {
    throw new Error("guardPlugin must be the absolute path of Fieldbook's guard plugin, on one line.")
  }
  const guardConfig = guardConfigFor(config, options)
  const runner = options.sandboxRunner
  // The agent is told to ask for the network only when something takes the network away, and for changes to the
  // repository only when the sandbox script makes it read-only.
  const network = scriptNetwork(config, options)
  const commandsAskForNetwork = network === 'ask' && runner !== undefined
  const commandsThroughProxy = runner !== undefined && (network === 'per-site' || network === 'every-site') ? network : undefined
  const gitReadOnly = runner !== undefined
  // On Windows dsh runs commands in PowerShell, not bash (its bash rows are off there): the presets' command tool too.
  const shell = (options.platform ?? process.platform) === 'win32' ? 'pwsh' : 'bash'
  const webServer = config.options.webSearch === true ? config.server.url : undefined
  return {
    sections: [
      { title: 'The only model provider', rules: provider(config, options) },
      { title: 'Nothing else may be contacted', rules: NOTHING_ELSE_IS_CONTACTED },
      { title: "Parts of dsh's own app that do not belong in this panel", rules: NOT_FOR_THIS_PANEL },
      { title: 'The sandbox for commands, and a limit', rules: sandboxAndLimits(config, options) },
      {
        title: "Fieldbook's own agent presets, added below; dsh's four are switched off above",
        rules: [set('agent-preset-registry', { default: DEFAULT_PRESET_ID }, 'the preset of a session that names none')],
      },
    ],
    plugins: [
      {
        id: GUARD_ROW_ID,
        path: options.guardPlugin,
        why: guardConfig === undefined ? GUARD_WHY : `${GUARD_WHY}; and dsh's process alone trusts the server's own certificate authority, held to its fingerprint`,
        ...(guardConfig === undefined ? {} : { config: guardConfig }),
      },
    ],
    inserted: ALL_PRESET_IDS.map((id) => ({
      id: presetRowId(id),
      name: PRESET_PACKAGE,
      config: { id, plugins: presetPlugins(id, { commandsAskForNetwork, commandsThroughProxy, gitReadOnly, webServer, shell }) },
    })),
    webServer,
  }
}

/**
 * The guard's configuration for config.json's certificate authority: none without one.
 * @throws an Error when config.json names one and `options.serverCaFile` is not an absolute path on one line.
 */
function guardConfigFor(config: FieldbookConfig, options: PatchOptions): GuardConfig | undefined {
  const sha256 = config.server.caSha256
  if (sha256 === undefined) return undefined
  const file = options.serverCaFile
  if (typeof file !== 'string' || !isAbsolutePath(file) || /\p{Cc}/u.test(file)) {
    throw new Error("serverCaFile must be the absolute path of the server's certificate authority, on one line, where config.json names one.")
  }
  return { serverCa: { file, sha256 } }
}

/** Every rule of a model, in the order the patch states them. */
export function allRules(model: PatchModel): RowRule[] {
  return model.sections.flatMap((section) => section.rules)
}
