import { describe, expect, it } from 'vitest'
import {
  AGENT_PERSONA_PREFIX,
  AGENT_PRESET_CHOICES,
  ALL_PRESET_IDS,
  CHAT_PERSONA_PREFIX,
  CHAT_PRESET_ID,
  COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_PRESET_ID,
  FILE_LINKS_SENTENCE,
  GIT_READ_ONLY_SENTENCE,
  MCP_CLIENT_PACKAGE,
  presetHasWeb,
  WEB_ROW_ID,
  webToolsRow,
  webToolsUrl,
  NETWORK_SENTENCE,
  PLAN_MODE_SECTION,
  PRESET_PACKAGE,
  presetIdFor,
  presetPlugins,
  presetRowId,
  SUBAGENT_WAIT_SENTENCE,
} from '../src/presets.ts'
import type { AgentPresetId, PluginRow, PresetId } from '../src/presets.ts'

const SERVER = 'http://ai-server.local:8080'
const ASK = { commandsAskForNetwork: true, gitReadOnly: true, webServer: SERVER }
const ALLOW = { commandsAskForNetwork: false, gitReadOnly: true, webServer: SERVER }
/** No sandbox script: dsh's own sandbox, which neither takes the network away nor protects the repository. */
const NO_SCRIPT = { commandsAskForNetwork: false, gitReadOnly: false, webServer: SERVER }
/** config.json's options.webSearch off: the presets with web search have no web tools. */
const NO_WEB = { ...ASK, webServer: undefined }
const AGENT_PRESETS = ALL_PRESET_IDS.filter((id): id is AgentPresetId => id !== 'fieldbook-chat')

/** Every row of a preset, with the rows inside its groups, in order. */
function flat(rows: readonly PluginRow[]): PluginRow[] {
  return rows.flatMap((row) => (row['group'] === true ? [row, ...flat(row['config'] as PluginRow[])] : [row]))
}

function ids(preset: PresetId, settings = ASK): string[] {
  return flat(presetPlugins(preset, settings)).map((row) => row.id)
}

function row(preset: PresetId, id: string, settings = ASK): PluginRow {
  const found = flat(presetPlugins(preset, settings)).filter((candidate) => candidate.id === id)
  expect(found, `${id} in ${preset}`).toHaveLength(1)
  return found[0] as PluginRow
}

describe('the preset ids', () => {
  it('are these thirteen, for good: a saved session can only be reopened while its preset exists', () => {
    expect(ALL_PRESET_IDS).toEqual([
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
    ])
    expect(DEFAULT_PRESET_ID).toBe('fieldbook')
    expect(CHAT_PRESET_ID).toBe('fieldbook-chat')
    expect(PRESET_PACKAGE).toBe('@deepseek-ai/dsh-agent-preset')
    expect(ALL_PRESET_IDS.map(presetRowId)).toEqual([
      'preset-fieldbook',
      'preset-fieldbook-g',
      'preset-fieldbook-s',
      'preset-fieldbook-gs',
      'preset-fieldbook-sw',
      'preset-fieldbook-gsw',
      'preset-fieldbook-chat',
      'preset-fieldbook-x',
      'preset-fieldbook-gx',
      'preset-fieldbook-sx',
      'preset-fieldbook-gsx',
      'preset-fieldbook-swx',
      'preset-fieldbook-gswx',
    ])
  })

  it('has no preset called "ask"', () => {
    expect(ALL_PRESET_IDS.filter((id) => id.includes('ask'))).toEqual([])
  })

  it.each([
    [false, false, false, 'fieldbook'],
    [true, false, false, 'fieldbook-g'],
    [false, true, false, 'fieldbook-s'],
    [true, true, false, 'fieldbook-gs'],
    [false, true, true, 'fieldbook-sw'],
    [true, true, true, 'fieldbook-gsw'],
    // A workflow needs subagents: without them it is the preset without the workflow.
    [false, false, true, 'fieldbook'],
    [true, false, true, 'fieldbook-g'],
  ])('goals %s, subagents %s, workflows %s is %s, and with web search its x', (goals, subagents, workflows, id) => {
    expect(presetIdFor({ goals, subagents, workflows, web: false })).toBe(id)
    expect(presetIdFor({ goals, subagents, workflows, web: true })).toBe(`${id === 'fieldbook' ? 'fieldbook-' : `${id}`}x`)
  })

  it('never resolves to the chat preset, and reaches every agent preset', () => {
    const reached = new Set<string>()
    for (const goals of [false, true]) {
      for (const subagents of [false, true]) {
        for (const workflows of [false, true]) for (const web of [false, true]) reached.add(presetIdFor({ goals, subagents, workflows, web }))
      }
    }
    expect([...reached].sort()).toEqual([...AGENT_PRESETS].sort())
  })

  it('says which presets have the web tools: the x ones, and no other', () => {
    expect(ALL_PRESET_IDS.filter((id) => presetHasWeb(id))).toEqual(['fieldbook-x', 'fieldbook-gx', 'fieldbook-sx', 'fieldbook-gsx', 'fieldbook-swx', 'fieldbook-gswx'])
    for (const other of [undefined, '', 'standard', 'toString', '__proto__', 'fieldbook-chat']) expect(presetHasWeb(other), String(other)).toBe(false)
  })

  it('lists what each agent preset has', () => {
    expect(Object.keys(AGENT_PRESET_CHOICES)).toEqual(AGENT_PRESETS)
    for (const id of AGENT_PRESETS) expect(presetIdFor(AGENT_PRESET_CHOICES[id])).toBe(id)
  })
})

describe('the rows of the agent presets', () => {
  const CORE = [
    'persona',
    'agent-instructions',
    'time-context',
    'tool-working-directory',
    'tool-bash',
    'tool-fs',
    'tool-fs-search',
    'tool-jobs',
    'skill-filesystem',
    'tool-skill',
    'planning',
    'plan-mode',
    'compaction',
    'compaction-basic',
    'command-compact',
    'tool-result-pruner',
    'tool-ask-user',
    'tool-todo',
  ]
  const GOALS = ['command-goal', 'tool-goal']
  const SUBAGENTS = ['delegation', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork']
  const WORKFLOW = ['workflow-ptc', 'tool-workflow']

  it('fieldbook has the rows every agent session has, in this order', () => {
    expect(ids('fieldbook')).toEqual(CORE)
  })

  it.each([
    ['fieldbook-g', GOALS],
    ['fieldbook-s', SUBAGENTS],
    ['fieldbook-gs', [...GOALS, ...SUBAGENTS]],
    ['fieldbook-sw', [...SUBAGENTS, ...WORKFLOW]],
    ['fieldbook-gsw', [...GOALS, ...SUBAGENTS, ...WORKFLOW]],
  ] as [PresetId, string[]][])('%s adds exactly %j, and its x the web row after them', (preset, added) => {
    const found = ids(preset)
    expect(found.filter((id) => !CORE.includes(id))).toEqual(added)
    expect(found.filter((id) => CORE.includes(id))).toEqual(CORE)
    const web = `${preset === 'fieldbook' ? 'fieldbook-' : preset}x` as PresetId
    expect(ids(web)).toEqual([...found, WEB_ROW_ID])
    expect(presetPlugins(web, ASK).slice(0, -1)).toEqual(presetPlugins(preset, ASK))
  })

  it('fieldbook-x is fieldbook with the web row', () => {
    expect(ids('fieldbook-x')).toEqual([...CORE, WEB_ROW_ID])
  })

  it("makes each preset with web search the same as the one without, while config.json's webSearch is off", () => {
    for (const preset of AGENT_PRESETS.filter((id) => presetHasWeb(id))) {
      const twin = (preset === 'fieldbook-x' ? 'fieldbook' : preset.slice(0, -1)) as PresetId
      expect(presetPlugins(preset, NO_WEB), preset).toEqual(presetPlugins(twin, NO_WEB))
    }
    expect(JSON.stringify(ALL_PRESET_IDS.map((preset) => presetPlugins(preset, NO_WEB)))).not.toContain('mcp')
  })

  it("connects the web row to the configured server's MCP endpoint, and nowhere else, with the token by its name", () => {
    expect(webToolsUrl(SERVER)).toBe('http://ai-server.local:8080/tools/mcp')
    expect(webToolsRow(SERVER)).toEqual({
      id: 'mcp-web',
      name: '@deepseek-ai/dsh-mcp-client',
      // After dsh's credentials, and after the guard has given dsh's process the server's own authority.
      inject: ['credentials', 'fieldbookServerTrust'],
      config: {
        serverName: 'web',
        transport: 'streamable-http',
        url: 'http://ai-server.local:8080/tools/mcp',
        expandTemplates: true,
        headers: { Authorization: 'Bearer ${credential:OUTCROP_API_KEY}' },
        startupTimeoutMs: 5000,
        reconnect: { maxAttempts: 2 },
      },
    })
    expect(MCP_CLIENT_PACKAGE).toBe('@deepseek-ai/dsh-mcp-client')
    for (const preset of ALL_PRESET_IDS) {
      const clients = flat(presetPlugins(preset, ASK)).filter((candidate) => candidate.name === MCP_CLIENT_PACKAGE)
      expect(clients, preset).toEqual(presetHasWeb(preset) ? [webToolsRow(SERVER)] : [])
    }
    expect(row('fieldbook-gswx', WEB_ROW_ID, { ...ASK, webServer: 'https://ai-server.local:8443' })['config']).toMatchObject({ url: 'https://ai-server.local:8443/tools/mcp' })
  })

  it('puts the rows in the order of the pinned standard preset, with working_directory after the time', () => {
    expect(ids('fieldbook-gsw')).toEqual([
      'persona',
      'agent-instructions',
      'time-context',
      'tool-working-directory',
      'tool-bash',
      'tool-fs',
      'tool-fs-search',
      'tool-jobs',
      'skill-filesystem',
      'tool-skill',
      'command-goal',
      'tool-goal',
      'planning',
      'plan-mode',
      'compaction',
      'compaction-basic',
      'command-compact',
      'tool-result-pruner',
      'delegation',
      'tool-subagent-control',
      'tool-subagent',
      'tool-subagent-fork',
      'workflow-ptc',
      'tool-workflow',
      'tool-ask-user',
      'tool-todo',
    ])
  })

  it('gives the chat preset no tool at all: no row of a tools package, no MCP client, not even working_directory', () => {
    const chat = flat(presetPlugins('fieldbook-chat', ASK))
    expect(chat.map((candidate) => candidate.id)).toEqual(['persona', 'time-context', 'compaction', 'compaction-basic', 'command-compact'])
    expect(chat.filter((candidate) => /tool|mcp|skill|subagent|workflow|goal|plan/.test(candidate.name))).toEqual([])
  })

  it('has no row id twice in a preset', () => {
    for (const preset of ALL_PRESET_IDS) {
      const found = ids(preset)
      expect(new Set(found).size, preset).toBe(found.length)
    }
  })

  it('names the plugins and sets their options exactly so', () => {
    expect(presetPlugins('fieldbook-gsw', ALLOW)).toEqual([
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: AGENT_PERSONA_PREFIX, suffix: `${FILE_LINKS_SENTENCE}\n\n${SUBAGENT_WAIT_SENTENCE}\n\n${GIT_READ_ONLY_SENTENCE}` },
      },
      { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'tool-working-directory', name: '@deepseek-ai/dsh-tool-working-directory' },
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
      { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
      { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs', config: { maxConsecutiveWakes: 3 } },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
      { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      {
        id: 'planning',
        name: 'cordis:group',
        group: true,
        isolate: { planMode: true },
        config: [{ id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: PLAN_MODE_SECTION } }],
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { maxTokens: 16384 } },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          {
            id: 'tool-result-pruner',
            name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
        ],
      },
      {
        id: 'delegation',
        name: 'cordis:group',
        group: true,
        isolate: { workflowEngine: true },
        config: [
          { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
          { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent' } },
          { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
          { id: 'workflow-ptc', name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn', maxConcurrentAgents: 1, maxTotalAgents: 16 } },
          { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow' },
        ],
      },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    ])
  })

  it('writes the keys of a row in the order dsh writes them', () => {
    expect(Object.keys(row('fieldbook', 'tool-fs'))).toEqual(['id', 'name', 'config'])
    expect(Object.keys(row('fieldbook', 'planning'))).toEqual(['id', 'name', 'group', 'isolate', 'config'])
  })

  it('lets no subagent choose its own model', () => {
    for (const preset of ['fieldbook-s', 'fieldbook-gs', 'fieldbook-sw', 'fieldbook-gsw'] as const) {
      for (const id of ['tool-subagent', 'tool-subagent-fork']) {
        expect(Object.keys(row(preset, id)['config'] as object).sort()).toEqual(['provider', 'toolName'])
      }
    }
    expect(JSON.stringify(ALL_PRESET_IDS.map((preset) => presetPlugins(preset, ASK)))).not.toMatch(/modelSelection|modelDiscovery/)
  })

  it('adds no skill folders of its own', () => {
    for (const preset of AGENT_PRESETS) expect(row(preset, 'skill-filesystem')).toEqual({ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' })
  })

  it('mounts none of the plugins the lockdown keeps out, and an MCP client only as the web row of an x preset', () => {
    const everything = JSON.stringify(ALL_PRESET_IDS.flatMap((preset) => [presetPlugins(preset, ASK), presetPlugins(preset, ALLOW)]))
    for (const kept of ['tool-web', 'plugin-manager', 'plugin-market', 'tool-schedule', 'tool-office', 'tool-present', 'tool-pwsh', 'tool-cordis', 'tool-executor-ptc', 'mcp-manager']) {
      expect(everything).not.toContain(kept)
    }
    const withoutWeb = JSON.stringify(ALL_PRESET_IDS.filter((preset) => !presetHasWeb(preset)).flatMap((preset) => [presetPlugins(preset, ASK), presetPlugins(preset, ALLOW)]))
    expect(withoutWeb).not.toContain('mcp')
  })

  it('sets only the size of the summary on compaction, in every preset', () => {
    expect(COMPACTION_SUMMARY_MAX_TOKENS).toBe(16384)
    for (const preset of ALL_PRESET_IDS) {
      expect(row(preset, 'compaction-basic')).toEqual({
        id: 'compaction-basic',
        name: '@deepseek-ai/dsh-compaction-basic',
        config: { maxTokens: COMPACTION_SUMMARY_MAX_TOKENS },
      })
    }
  })
})

describe('what the agent is told', () => {
  it('uses these sentences, word for word', () => {
    expect(AGENT_PERSONA_PREFIX).toBe('You are a coding agent powered by the {{model}} model.')
    expect(CHAT_PERSONA_PREFIX).toBe('You are a coding assistant powered by the {{model}} model. Answer from what is in the conversation.')
    expect(FILE_LINKS_SENTENCE).toBe(
      'Outside commands and code blocks, write each mention of an existing file as a Markdown link to its path relative to the working directory, with #L24 or #L24-L30 for known lines: [retry.ts](src/net/retry.ts#L24).',
    )
    expect(NETWORK_SENTENCE).toBe(
      'Commands run in a sandbox with no network access. When a command needs the network (installing packages, fetching a URL, pushing to a remote), run that same command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification. The user is then asked to approve it.',
    )
    expect(SUBAGENT_WAIT_SENTENCE).toBe(
      'A subagent you start does not need watching: you are told when it finishes. While it works, do not do its work yourself and do not check on it; when you need its result, call wait_agent once with timeout_ms 3600000.',
    )
    expect(GIT_READ_ONLY_SENTENCE).toBe(
      'The project\'s .git folder is read-only to commands. To commit, change branches or otherwise change the repository, run the git command again with sandbox_permissions set to "danger-full-access" and a one-sentence justification. The user is then asked to approve it.',
    )
  })

  it.each([
    ['fieldbook', false],
    ['fieldbook-g', false],
    ['fieldbook-s', true],
    ['fieldbook-gs', true],
    ['fieldbook-sw', true],
    ['fieldbook-gsw', true],
    ['fieldbook-x', false],
    ['fieldbook-gx', false],
    ['fieldbook-sx', true],
    ['fieldbook-gsx', true],
    ['fieldbook-swx', true],
    ['fieldbook-gswx', true],
  ] as [AgentPresetId, boolean][])(
    '%s: how to mention a file, how to wait for a subagent (%s), then the repository and the network sentences when they hold',
    (preset, subagents) => {
      const waiting = subagents ? [SUBAGENT_WAIT_SENTENCE] : []
      expect(row(preset, 'persona', ASK)['config']).toEqual({
        prefix: AGENT_PERSONA_PREFIX,
        suffix: [FILE_LINKS_SENTENCE, ...waiting, GIT_READ_ONLY_SENTENCE, NETWORK_SENTENCE].join('\n\n'),
      })
      expect(row(preset, 'persona', ALLOW)['config']).toEqual({
        prefix: AGENT_PERSONA_PREFIX,
        suffix: [FILE_LINKS_SENTENCE, ...waiting, GIT_READ_ONLY_SENTENCE].join('\n\n'),
      })
      expect(row(preset, 'persona', NO_SCRIPT)['config']).toEqual({ prefix: AGENT_PERSONA_PREFIX, suffix: [FILE_LINKS_SENTENCE, ...waiting].join('\n\n') })
    },
  )

  it('tells every agent preset, and not the chat, that the repository is read-only when a script runs the commands', () => {
    for (const settings of [ASK, ALLOW, NO_SCRIPT]) {
      const told = ALL_PRESET_IDS.filter((preset) => JSON.stringify(presetPlugins(preset, settings)).includes('.git folder is read-only'))
      expect(told).toEqual(settings.gitReadOnly ? AGENT_PRESETS : [])
    }
  })

  it('tells exactly the presets that can start a subagent how to wait for one', () => {
    for (const settings of [ASK, ALLOW]) {
      const told = ALL_PRESET_IDS.filter((preset) => JSON.stringify(presetPlugins(preset, settings)).includes('wait_agent'))
      expect(told).toEqual(AGENT_PRESETS.filter((preset) => AGENT_PRESET_CHOICES[preset].subagents))
      for (const preset of told) expect(ids(preset, settings)).toContain('tool-subagent-control')
    }
  })

  it('is otherwise the same whatever the network setting, and with or without a script', () => {
    for (const preset of ALL_PRESET_IDS) {
      const [, ...asking] = presetPlugins(preset, ASK)
      const [, ...allowing] = presetPlugins(preset, ALLOW)
      const [, ...unscripted] = presetPlugins(preset, NO_SCRIPT)
      expect(asking).toEqual(allowing)
      expect(unscripted).toEqual(allowing)
    }
  })
})

describe('the chat preset', () => {
  it('has a persona with no suffix, the time note and compaction, and no tools of ours', () => {
    for (const settings of [ASK, ALLOW]) {
      expect(presetPlugins('fieldbook-chat', settings)).toEqual([
        { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: CHAT_PERSONA_PREFIX } },
        { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
        {
          id: 'compaction',
          name: 'cordis:group',
          group: true,
          isolate: { compaction: true },
          config: [
            { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { maxTokens: 16384 } },
            { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          ],
        },
      ])
    }
    expect(ids('fieldbook-chat').filter((id) => id.startsWith('tool-') || id.startsWith('skill-'))).toEqual([])
  })
})
