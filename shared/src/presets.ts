// Fieldbook's agent presets: which of dsh's plugins a session gets.
//
// dsh fixes a session's tool list when the session is created, so every combination of the person's choices is a
// preset of its own, and all of them are always generated: a saved session can only be reopened while its preset
// still exists. That makes the preset ids below permanent.
import { TOKEN_REF } from './credentials.ts'
import type { PatchValue } from './values.ts'

/**
 * Every preset Fieldbook defines. g = goals, s = subagents, w = workflow, x = web search (Outcrop's two web tools).
 * Never rename or remove one: the `x` ones were added after the others, at the end, and the order is otherwise kept.
 */
export const ALL_PRESET_IDS = [
  'fieldbook',
  'fieldbook-g',
  'fieldbook-s',
  'fieldbook-gs',
  'fieldbook-sw',
  'fieldbook-gsw',
  'fieldbook-chat',
  'fieldbook-x',
  'fieldbook-gx',
  'fieldbook-sx',
  'fieldbook-gsx',
  'fieldbook-swx',
  'fieldbook-gswx',
] as const

export type PresetId = (typeof ALL_PRESET_IDS)[number]

/** The preset dsh uses when a session names none. */
export const DEFAULT_PRESET_ID: PresetId = 'fieldbook'

/** The preset with no tools of ours: for questions about what is already in the conversation. */
export const CHAT_PRESET_ID: PresetId = 'fieldbook-chat'

/** The dsh package that declares a preset. Each of ours is a row `preset-<id>` of this package. */
export const PRESET_PACKAGE = '@deepseek-ai/dsh-agent-preset'

/** The id of the row in dsh's configuration that declares a preset. */
export function presetRowId(id: PresetId): string {
  return `preset-${id}`
}

/** What a session may be given on top of the tools every agent session has. */
export interface PresetChoices {
  /** "Keep working until this is done", across turns. */
  readonly goals: boolean
  /** Handing a piece of work to a separate conversation. */
  readonly subagents: boolean
  /** A script that fans out to several subagents. Needs subagents. */
  readonly workflows: boolean
  /**
   * Outcrop's web search and page reader, through its MCP endpoint (`x`): for folders where the person turned web
   * search on. What they return is text from the web, which the model reads as it reads a file.
   */
  readonly web: boolean
}

/** A preset whose sessions have tools: every preset but the chat one. */
export type AgentPresetId = Exclude<PresetId, 'fieldbook-chat'>

/** What each agent preset has. The chat preset is not here: it has none of this and no tools at all. */
export const AGENT_PRESET_CHOICES: Readonly<Record<AgentPresetId, PresetChoices>> = {
  fieldbook: { goals: false, subagents: false, workflows: false, web: false },
  'fieldbook-g': { goals: true, subagents: false, workflows: false, web: false },
  'fieldbook-s': { goals: false, subagents: true, workflows: false, web: false },
  'fieldbook-gs': { goals: true, subagents: true, workflows: false, web: false },
  'fieldbook-sw': { goals: false, subagents: true, workflows: true, web: false },
  'fieldbook-gsw': { goals: true, subagents: true, workflows: true, web: false },
  'fieldbook-x': { goals: false, subagents: false, workflows: false, web: true },
  'fieldbook-gx': { goals: true, subagents: false, workflows: false, web: true },
  'fieldbook-sx': { goals: false, subagents: true, workflows: false, web: true },
  'fieldbook-gsx': { goals: true, subagents: true, workflows: false, web: true },
  'fieldbook-swx': { goals: false, subagents: true, workflows: true, web: true },
  'fieldbook-gswx': { goals: true, subagents: true, workflows: true, web: true },
}

/** Whether a preset (by its id, as dsh records it for a session) has Outcrop's web tools. */
export function presetHasWeb(id: string | undefined): boolean {
  return id !== undefined && Object.hasOwn(AGENT_PRESET_CHOICES, id) && AGENT_PRESET_CHOICES[id as AgentPresetId].web
}

/**
 * The agent preset for a set of choices. A workflow runs subagents, so workflows without subagents is not a
 * preset: it resolves to the one without the workflow tool.
 */
export function presetIdFor(choices: PresetChoices): PresetId {
  const letters = (choices.goals ? 'g' : '') + (choices.subagents ? 's' : '') + (choices.subagents && choices.workflows ? 'w' : '') + (choices.web ? 'x' : '')
  const id = letters === '' ? 'fieldbook' : `fieldbook-${letters}`
  // Every combination of the three letters above is a key of the table; this is what tells the compiler so.
  if (!Object.hasOwn(AGENT_PRESET_CHOICES, id)) throw new Error(`No preset is called ${id}.`)
  return id as PresetId
}

// --- The text Fieldbook adds to the system prompt ---

export const AGENT_PERSONA_PREFIX = 'You are a coding agent powered by the {{model}} model.'

export const CHAT_PERSONA_PREFIX =
  'You are a coding assistant powered by the {{model}} model. Answer from what is in the conversation.'

/**
 * How to mention a file, so that the panel can make it a link. It takes the place of dsh's own guidance (the row
 * `deliverable-file-references`, which the patch switches off because it tells the model to use a tool Fieldbook
 * does not mount).
 */
export const FILE_LINKS_SENTENCE =
  'Outside commands and code blocks, write each mention of an existing file as a Markdown link to its path relative to the working directory, with #L24 or #L24-L30 for known lines: [retry.ts](src/net/retry.ts#L24).'

/**
 * What to do while a subagent works, for the presets that can start one. On a server that answers one conversation
 * at a time and keeps one ready, a parent that keeps checking on its subagent makes the server read the child's
 * whole conversation again at every switch. It does not tell the agent to end its turn: the parent's turn spans the
 * child's work, and where the server can run several conversations the agent may go on working meanwhile.
 *
 * Measured with the real model on both test servers: each of six runs kept to a single turn. On the slowest server
 * a delegated question took 510 s and 425 s (984 s without this sentence), and one handed to a fork 301 s (983 s
 * without). The wording was tested; change it only with a new measurement. (3600000 is the longest wait dsh's
 * wait_agent accepts.)
 */
export const SUBAGENT_WAIT_SENTENCE =
  'A subagent you start does not need watching: you are told when it finishes. While it works, do not do its work yourself and do not check on it; when you need its result, call wait_agent once with timeout_ms 3600000.'

/**
 * What to do when a command needs the network, for sessions whose commands run without it. The wording was tested
 * with the real model; change it only with a new test.
 */
export const NETWORK_SENTENCE =
  'Commands run in a sandbox with no network access. When a command needs the network (installing packages, fetching a URL, pushing to a remote), run that same command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification. The user is then asked to approve it.'

/**
 * What commands can reach, for sessions whose commands have no network but Fieldbook's proxy ("Ask per site"): that
 * the proxy is there and already set, that a site may wait for the person's answer, what a 403 and a 504 mean, that
 * either is to be taken as it is, and how to ask for the full-access approval when a tool ignores proxy settings. The
 * wording was tested with the real model; change it only with a new test. A refusal reaches the model mostly as a bare
 * 403 (npm and curl over CONNECT show nothing of the proxy's words), so the sentence says what it means: told only
 * not to "reach it another way", the model tried other registries and mirrors, ran the command again and asked for
 * full access; and "time out: then run it again" kept it re-running npm when nobody answered.
 */
export const PROXY_NETWORK_SENTENCE =
  'Commands reach the network only through an HTTP(S) proxy already set in their environment, which tools such as npm, pip, curl and git over HTTPS use. The user is asked the first time each site is reached, so a command may wait for the answer. A 403 from the proxy means the site was refused, most often by the user; a 504, or a command that times out, that the user did not answer. Either way, stop: do not run the command again, and do not try a mirror, another registry or site, a proxy setting or "danger-full-access" instead; tell the user which site the task needs. A tool that ignores the proxy (ssh, a database client) has no network: run that same command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification.'

/**
 * The same, for "Every site": sites on the internet go through without a question; hosts on the local network still
 * need the user's answer. A 403 here is also a site that cannot be reached (a name that does not resolve, an address
 * never reached). Tested with the real model, like the sentence above, on a fetch from a name that does not resolve.
 */
export const PROXY_EVERY_SITE_SENTENCE =
  'Commands reach the network only through an HTTP(S) proxy already set in their environment, which tools such as npm, pip, curl and git over HTTPS use to reach the internet. Hosts on the local network need the user\'s answer, so such a command may wait for it. A 403 from the proxy means the site was refused or cannot be reached; a 504, or a command that times out, that the user did not answer. Either way, stop: do not run the command again, and do not try a mirror, another registry or site, a proxy setting or "danger-full-access" instead; tell the user what failed. A tool that ignores the proxy (ssh, a database client) has no network: run that same command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification.'

/**
 * What to do when a command needs to change the repository, for sessions whose commands run through Fieldbook's
 * sandbox script: it shows commands the project's `.git` read-only, so a commit, a new branch or a stash fails inside
 * the sandbox. The wording is to be tested with the real model; change it only with a new test.
 */
export const GIT_READ_ONLY_SENTENCE =
  'The project\'s .git folder is read-only to commands. To commit, change branches or otherwise change the repository, run the git command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification. The user is then asked to approve it.'

/**
 * dsh's own instructions for plan mode, copied word for word from the pinned dsh-web-app/presets/standard.patch.yml
 * (DeepSeek Harness 0.2.2-rc.5, Copyright (c) 2026 DeepSeek, MIT licence: its notice is in THIRD_PARTY_NOTICES.md
 * at the root of the repository). The row needs the text and has no default. A test compares this with that file
 * whenever the pinned dsh is installed. The long dashes in the first paragraph are dsh's.
 */
export const PLAN_MODE_SECTION =
  [
    'You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user\'s conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.',
    'Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.',
    'The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.',
    'Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.',
    'Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.',
    'When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.',
  ].join('\n\n') + '\n'

/**
 * The longest summary dsh may write when it compacts a session, in tokens. It is the only thing Fieldbook changes
 * about compaction; when to compact is left to dsh.
 *
 * Measured: the summary of a 40,000-token stretch was about 4,400 tokens of text. dsh's default limit of 65,536
 * would allow 27 minutes of writing on the slowest server. A limit of 4,096 cut summaries off, and dsh discards a
 * summary that was cut off.
 */
export const COMPACTION_SUMMARY_MAX_TOKENS = 16384

// --- The rows ---

/** One plugin row of a preset, as dsh's YAML has it: `id`, `name`, and for some `config`, `group`, `isolate`. */
export type PluginRow = { readonly [key: string]: PatchValue } & { readonly id: string; readonly name: string }

function plugin(id: string, name: string, config?: PatchValue): PluginRow {
  return config === undefined ? { id, name } : { id, name, config }
}

/**
 * A group gives the plugins in it a realm of their own for the services named in `isolate`. dsh requires that of
 * every preset row that provides a service; the groups and their `isolate` keys are dsh's own (standard.patch.yml).
 */
function group(id: string, isolate: { readonly [service: string]: true }, rows: readonly PluginRow[]): PluginRow {
  return { id, name: 'cordis:group', group: true, isolate, config: rows }
}

const TIME_CONTEXT = plugin('time-context', '@deepseek-ai/dsh-time-context')

/**
 * dsh's working_directory tool (read the agent's working folder, or `cd`). dsh's own composition registers it for
 * every session from a row of its own, chats too; Fieldbook switches that row off (rows.ts) and adds the tool to each
 * agent preset instead, so that a chat has no tool at all.
 */
const WORKING_DIRECTORY = plugin('tool-working-directory', '@deepseek-ai/dsh-tool-working-directory')

const COMPACTION_BASIC = plugin('compaction-basic', '@deepseek-ai/dsh-compaction-basic', { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS })

const COMMAND_COMPACT = plugin('command-compact', '@deepseek-ai/dsh-command-compact')

/** What depends on the configuration rather than on the preset. */
export interface PresetSettings {
  /** Commands run in a sandbox without network and must ask to leave it; the agent is told how. */
  readonly commandsAskForNetwork: boolean
  /** Commands reach the network only through Fieldbook's proxy, with this setting; the agent is told so, and how to ask. */
  readonly commandsThroughProxy?: 'per-site' | 'every-site' | undefined
  /** Commands run through Fieldbook's sandbox script, which shows them the project's `.git` read-only. */
  readonly gitReadOnly: boolean
  /**
   * The configured server's address (config.json's `server.url`, no slash at its end), where the web tools are, when
   * config.json's `options.webSearch` gives the `x` presets those tools; `undefined` when it does not, and the `x`
   * presets are then the same as the presets without (dsh connects to an MCP server in a preset when it starts).
   */
  readonly webServer: string | undefined
  /**
   * The shell commands run in: `bash` (dsh's tool-bash), or on Windows `pwsh` (dsh's tool-pwsh: dsh switches its bash
   * rows off there, and runs PowerShell 7 where it is installed, Windows PowerShell 5.1 otherwise). bash when left out.
   */
  readonly shell?: 'bash' | 'pwsh' | undefined
}

/** The name the web tools' MCP server has in dsh: the model sees its tools as `mcp__web__web_search`, `mcp__web__open_page`. */
export const WEB_SERVER_NAME = 'web'

/**
 * The service Fieldbook's guard provides once dsh's process trusts the server's own certificate authority, or at once
 * where there is none: the guard's SERVER_TRUST_SERVICE (shared/dsh-plugins/fieldbook-guard.mjs; a test keeps them equal).
 */
export const SERVER_TRUST_SERVICE = 'fieldbookServerTrust'

/** The id of the row, inside each `x` preset, that connects to Outcrop's MCP endpoint. */
export const WEB_ROW_ID = 'mcp-web'

/** dsh's MCP client: the only package that can bring an MCP server's tools into a session. */
export const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client'

/** Outcrop's MCP endpoint for its web tools (its CONNECT-WEB.md), on the configured server. */
export function webToolsUrl(serverUrl: string): string {
  return `${serverUrl}/tools/mcp`
}

/**
 * The row that gives an `x` preset Outcrop's web tools: dsh's MCP client, over Streamable HTTP, to the configured
 * server's `/tools/mcp` and nowhere else, with this computer's own token, which the server accepts there only when it
 * has the `web` scope. The token is not in the row: `${credential:…}` names it, and dsh's client reads it from its
 * credentials file when it connects (`expandTemplates`), and shows `[redacted]` for it in its messages. It starts after
 * dsh's credentials provider (`inject`), as Outcrop's own recipe for dsh says, and after Fieldbook's guard has given dsh
 * the server's own certificate authority, where there is one (SERVER_TRUST_SERVICE): dsh starts its rows all at once,
 * and over HTTPS a connection made before would not trust the server. dsh connects when it loads the preset,
 * at its own start, and waits for the server's tools then: at most 5 s (`startupTimeoutMs`; with an endpoint that does
 * not answer, each start of the agent takes that much longer). A server that refuses the token, or cannot be reached,
 * leaves the presets without web tools, and the rest works; dsh tries again twice (`reconnect.maxAttempts`), not ten
 * times, so that a token without the scope does not fill the server's log with refusals (Outcrop raises an alert at
 * 20 refused requests in 5 minutes).
 */
export function webToolsRow(serverUrl: string): PluginRow {
  return {
    id: WEB_ROW_ID,
    name: MCP_CLIENT_PACKAGE,
    inject: ['credentials', SERVER_TRUST_SERVICE],
    config: {
      serverName: WEB_SERVER_NAME,
      transport: 'streamable-http',
      url: webToolsUrl(serverUrl),
      expandTemplates: true,
      headers: { Authorization: `Bearer \${credential:${TOKEN_REF}}` },
      startupTimeoutMs: 5000,
      reconnect: { maxAttempts: 2 },
    },
  }
}


/**
 * The plugin rows of one preset, in dsh's own order.
 * @param id - the preset.
 * @param settings - what the configuration decides.
 */
export function presetPlugins(id: PresetId, settings: PresetSettings): PluginRow[] {
  if (id === 'fieldbook-chat') {
    return [
      plugin('persona', '@deepseek-ai/dsh-persona', { prefix: CHAT_PERSONA_PREFIX }),
      TIME_CONTEXT,
      group('compaction', { compaction: true }, [COMPACTION_BASIC, COMMAND_COMPACT]),
    ]
  }
  const { goals, subagents, workflows, web } = AGENT_PRESET_CHOICES[id]
  // One paragraph each, in this order: how to mention a file, how to wait for a subagent, then the sandbox: the
  // repository, the network.
  const suffix = [
    FILE_LINKS_SENTENCE,
    ...(subagents ? [SUBAGENT_WAIT_SENTENCE] : []),
    ...(settings.gitReadOnly ? [GIT_READ_ONLY_SENTENCE] : []),
    ...(settings.commandsThroughProxy === 'per-site'
      ? [PROXY_NETWORK_SENTENCE]
      : settings.commandsThroughProxy === 'every-site'
        ? [PROXY_EVERY_SITE_SENTENCE]
        : settings.commandsAskForNetwork
          ? [NETWORK_SENTENCE]
          : []),
  ].join('\n\n')
  return [
    plugin('persona', '@deepseek-ai/dsh-persona', { prefix: AGENT_PERSONA_PREFIX, suffix }),
    plugin('agent-instructions', '@deepseek-ai/dsh-agent-instructions', { maxBytes: 65536 }),
    TIME_CONTEXT,
    WORKING_DIRECTORY,
    settings.shell === 'pwsh' ? plugin('tool-pwsh', '@deepseek-ai/dsh-tool-pwsh') : plugin('tool-bash', '@deepseek-ai/dsh-tool-bash'),
    plugin('tool-fs', '@deepseek-ai/dsh-tool-fs', { applyPatch: false }),
    plugin('tool-fs-search', '@deepseek-ai/dsh-tool-fs-search', { sampleOverCapGlobResults: false }),
    // A background command that finishes wakes the agent; three in a row is the limit.
    plugin('tool-jobs', '@deepseek-ai/dsh-tool-jobs', { maxConsecutiveWakes: 3 }),
    // The project's own skills only: no customSkillDirs, which is where dsh's presets add skills about dsh itself.
    plugin('skill-filesystem', '@deepseek-ai/dsh-skill-filesystem'),
    plugin('tool-skill', '@deepseek-ai/dsh-tool-skill'),
    ...(goals ? [plugin('command-goal', '@deepseek-ai/dsh-command-goal'), plugin('tool-goal', '@deepseek-ai/dsh-tool-goal')] : []),
    group('planning', { planMode: true }, [plugin('plan-mode', '@deepseek-ai/dsh-plan-mode', { section: PLAN_MODE_SECTION })]),
    group('compaction', { compaction: true, toolResultPruner: true }, [
      COMPACTION_BASIC,
      COMMAND_COMPACT,
      plugin('tool-result-pruner', '@deepseek-ai/dsh-compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }),
    ]),
    ...(subagents ? [delegation(workflows)] : []),
    plugin('tool-ask-user', '@deepseek-ai/dsh-tool-ask-user'),
    plugin('tool-todo', '@deepseek-ai/dsh-tool-todo', { allowParallelInProgress: true }),
    // Last, so that an `x` preset begins as the same preset without it does.
    ...(web && settings.webServer !== undefined ? [webToolsRow(settings.webServer)] : []),
  ]
}

function delegation(workflows: boolean): PluginRow {
  return group('delegation', { workflowEngine: true }, [
    plugin('tool-subagent-control', '@deepseek-ai/dsh-tool-subagent-control', { interrupt: false }),
    // No modelSelection or modelDiscovery: on Outcrop another model ID is another preset, a switch for everyone.
    plugin('tool-subagent', '@deepseek-ai/dsh-tool-subagent', { provider: 'spawn', toolName: 'subagent' }),
    plugin('tool-subagent-fork', '@deepseek-ai/dsh-tool-subagent', { provider: 'fork', toolName: 'subagent_fork' }),
    ...(workflows
      ? [
          // One child at a time and sixteen in all: the server answers one conversation at a time.
          plugin('workflow-ptc', '@deepseek-ai/dsh-workflow-ptc', { provider: 'spawn', maxConcurrentAgents: 1, maxTotalAgents: 16 }),
          plugin('tool-workflow', '@deepseek-ai/dsh-tool-workflow'),
        ]
      : []),
  ])
}
