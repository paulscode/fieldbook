import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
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
  NETWORK_SENTENCE,
  PLAN_MODE_SECTION,
  PRESET_PACKAGE,
  presetIdFor,
  presetPlugins,
  presetRowId,
  SUBAGENT_WAIT_SENTENCE,
} from '../src/presets.ts'
import type { AgentPresetId, PluginRow, PresetId } from '../src/presets.ts'

const ASK = { commandsAskForNetwork: true, gitReadOnly: true }
const ALLOW = { commandsAskForNetwork: false, gitReadOnly: true }
/** No sandbox script: dsh's own sandbox, which neither takes the network away nor protects the repository. */
const NO_SCRIPT = { commandsAskForNetwork: false, gitReadOnly: false }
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
  it('are these seven, for good: a saved session can only be reopened while its preset exists', () => {
    expect(ALL_PRESET_IDS).toEqual(['fieldbook', 'fieldbook-g', 'fieldbook-s', 'fieldbook-gs', 'fieldbook-sw', 'fieldbook-gsw', 'fieldbook-chat'])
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
  ])('goals %s, subagents %s, workflows %s is %s', (goals, subagents, workflows, id) => {
    expect(presetIdFor({ goals, subagents, workflows })).toBe(id)
  })

  it('never resolves to the chat preset, and reaches every agent preset', () => {
    const reached = new Set<string>()
    for (const goals of [false, true]) {
      for (const subagents of [false, true]) {
        for (const workflows of [false, true]) reached.add(presetIdFor({ goals, subagents, workflows }))
      }
    }
    expect([...reached].sort()).toEqual([...AGENT_PRESETS].sort())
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
  ] as [PresetId, string[]][])('%s adds exactly %j', (preset, added) => {
    const found = ids(preset)
    expect(found.filter((id) => !CORE.includes(id))).toEqual(added)
    expect(found.filter((id) => CORE.includes(id))).toEqual(CORE)
  })

  it('puts the rows in the order of the pinned standard preset', () => {
    expect(ids('fieldbook-gsw')).toEqual([
      'persona',
      'agent-instructions',
      'time-context',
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

  it('mounts none of the plugins the lockdown keeps out', () => {
    const everything = JSON.stringify(ALL_PRESET_IDS.flatMap((preset) => [presetPlugins(preset, ASK), presetPlugins(preset, ALLOW)]))
    for (const kept of ['tool-web', 'plugin-manager', 'plugin-market', 'tool-schedule', 'tool-office', 'tool-present', 'tool-pwsh', 'tool-cordis', 'tool-executor-ptc', 'mcp']) {
      expect(everything).not.toContain(kept)
    }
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

// The part of the specification that lives in the pinned dsh. It runs wherever that dsh is installed and its
// folder is named in FIELDBOOK_DSH_ROOT, and is skipped elsewhere.
const DSH_ROOT = process.env['FIELDBOOK_DSH_ROOT']
const STANDARD = DSH_ROOT === undefined ? '' : join(DSH_ROOT, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml')

describe.skipIf(!existsSync(STANDARD))('against the pinned dsh (needs FIELDBOOK_DSH_ROOT)', () => {
  function standardRows(): PluginRow[] {
    // dsh's own tag for an expression; the text is all this test needs of it.
    const expression = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => `!!js ${source}` }
    const patches = parse(readFileSync(STANDARD, 'utf8'), { customTags: [expression] }) as [{ insert: [{ config: { plugins: PluginRow[] } }] }]
    return flat(patches[0].insert[0].config.plugins)
  }

  it("copies dsh's plan-mode text word for word", () => {
    const planMode = standardRows().find((candidate) => candidate.id === 'plan-mode')
    expect((planMode?.['config'] as { section: string }).section).toBe(PLAN_MODE_SECTION)
  })

  it("carries the licence of the package that text comes from, word for word, in THIRD_PARTY_NOTICES.md", () => {
    const notices = readFileSync(new URL('../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')
    const licence = readFileSync(join(STANDARD, '..', '..', 'LICENSE'), 'utf8')
    expect(notices).toContain(`\`\`\`text\n${licence}\`\`\`\n`)
  })

  it("gives every row the name, and every group the realm, of the same row in dsh's standard preset", () => {
    const standard = new Map(standardRows().map((candidate) => [candidate.id, candidate]))
    for (const ours of flat(presetPlugins('fieldbook-gsw', ASK))) {
      const theirs = standard.get(ours.id)
      expect(theirs, ours.id).toBeDefined()
      expect(ours.name, ours.id).toBe(theirs?.name)
      expect(ours['group'], ours.id).toEqual(theirs?.['group'])
      expect(ours['isolate'], ours.id).toEqual(theirs?.['isolate'])
    }
  })

  it("keeps dsh's order", () => {
    const theirs = standardRows().map((candidate) => candidate.id)
    const ours = ids('fieldbook-gsw')
    expect(theirs.filter((id) => ours.includes(id))).toEqual(ours)
  })

  it('names only plugins the pinned dsh has', () => {
    for (const ours of ALL_PRESET_IDS.flatMap((preset) => flat(presetPlugins(preset, ASK)))) {
      if (ours.name === 'cordis:group') continue
      const folder = join(String(DSH_ROOT), 'node_modules', ...ours.name.split('/'))
      expect(existsSync(join(folder, 'package.json')), ours.name).toBe(true)
    }
  })

  it("takes the chat preset's compaction group from dsh's minimal preset", () => {
    const expression = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => `!!js ${source}` }
    const minimal = parse(readFileSync(join(STANDARD, '..', 'minimal.patch.yml'), 'utf8'), { customTags: [expression] }) as [{ insert: [{ config: { plugins: PluginRow[] } }] }]
    const theirs = minimal[0].insert[0].config.plugins.find((candidate) => candidate.id === 'compaction')
    const ours = presetPlugins('fieldbook-chat', ASK).find((candidate) => candidate.id === 'compaction')
    expect(ours?.['isolate']).toEqual(theirs?.['isolate'])
    expect((ours?.['config'] as PluginRow[]).map(({ id, name }) => ({ id, name }))).toEqual(theirs?.['config'])
  })
})
