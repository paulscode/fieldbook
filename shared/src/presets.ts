// Fieldbook's agent presets: which of dsh's plugins a session gets.
//
// dsh fixes a session's tool list when the session is created, so every combination of the person's choices is a
// preset of its own, and all of them are always generated: a saved session can only be reopened while its preset
// still exists. That makes the preset ids below permanent.
import type { PatchValue } from './values.ts'

/** Every preset Fieldbook defines. g = goals, s = subagents, w = workflow. Never rename or remove one. */
export const ALL_PRESET_IDS = [
  'fieldbook',
  'fieldbook-g',
  'fieldbook-s',
  'fieldbook-gs',
  'fieldbook-sw',
  'fieldbook-gsw',
  'fieldbook-chat',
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
}

/** A preset whose sessions have tools: every preset but the chat one. */
export type AgentPresetId = Exclude<PresetId, 'fieldbook-chat'>

/** What each agent preset has. The chat preset is not here: it has none of this and no tools at all. */
export const AGENT_PRESET_CHOICES: Readonly<Record<AgentPresetId, PresetChoices>> = {
  fieldbook: { goals: false, subagents: false, workflows: false },
  'fieldbook-g': { goals: true, subagents: false, workflows: false },
  'fieldbook-s': { goals: false, subagents: true, workflows: false },
  'fieldbook-gs': { goals: true, subagents: true, workflows: false },
  'fieldbook-sw': { goals: false, subagents: true, workflows: true },
  'fieldbook-gsw': { goals: true, subagents: true, workflows: true },
}

/**
 * The agent preset for a set of choices. A workflow runs subagents, so workflows without subagents is not a
 * preset: it resolves to the one without the workflow tool.
 */
export function presetIdFor(choices: PresetChoices): PresetId {
  const letters = (choices.goals ? 'g' : '') + (choices.subagents ? 's' : '') + (choices.subagents && choices.workflows ? 'w' : '')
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
 * the proxy is there and already set, that a site may wait for the person's answer, that a refusal is to be taken as
 * it is, and how to ask for the full-access approval when a tool ignores proxy settings. Not yet tested with the real
 * model; change it only with a new test once it is.
 */
export const PROXY_NETWORK_SENTENCE =
  'Commands run in a sandbox whose only network is an HTTP and HTTPS proxy, already set in their environment (HTTP_PROXY, HTTPS_PROXY): tools that use it, such as npm, pip, curl and git over HTTPS, work through it. The first time a session reaches a site, the user is asked whether to allow it, so such a command may wait for that answer. A site the user did not allow gets an HTTP 403 from the proxy that says why: do not try to reach it another way. A tool that ignores proxy settings (ssh, git over ssh, a database client, any other direct connection) has no network at all; when it needs one, run that same command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification. The user is then asked to approve it.'

/**
 * The same, for "Every site": sites on the internet go through without a question; hosts on the local network still
 * need the user's answer. Not yet tested with the real model.
 */
export const PROXY_EVERY_SITE_SENTENCE =
  'Commands run in a sandbox whose only network is an HTTP and HTTPS proxy, already set in their environment (HTTP_PROXY, HTTPS_PROXY): tools that use it, such as npm, pip, curl and git over HTTPS, reach sites on the internet through it. A host on the local network needs the user\'s permission, so such a command may wait for that answer; this computer itself (localhost) is never reached through it. A site that is refused gets an HTTP 403 from the proxy that says why: do not try to reach it another way. A tool that ignores proxy settings (ssh, git over ssh, a database client, any other direct connection) has no network at all; when it needs one, run that same command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification. The user is then asked to approve it.'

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
  const { goals, subagents, workflows } = AGENT_PRESET_CHOICES[id]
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
    plugin('tool-bash', '@deepseek-ai/dsh-tool-bash'),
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
