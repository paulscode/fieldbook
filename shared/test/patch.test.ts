import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { ConfigError, defaultConfig } from '../src/config.ts'
import type { FieldbookConfig } from '../src/config.ts'
import { generatePatch } from '../src/patch.ts'
import { ALL_PRESET_IDS, FILE_LINKS_SENTENCE, GIT_READ_ONLY_SENTENCE, NETWORK_SENTENCE, PLAN_MODE_SECTION, presetPlugins, SUBAGENT_WAIT_SENTENCE } from '../src/presets.ts'
import { allRules, NOT_FOR_THIS_PANEL, NOTHING_ELSE_IS_CONTACTED, patchModel } from '../src/rows.ts'
import type { PatchOptions } from '../src/rows.ts'
import { fieldbookPaths } from '../src/paths.ts'
import { sandboxFolders, sandboxRunnerCommand } from '../src/sandbox-runner.ts'
import { seatbeltRunnerCommand } from '../src/seatbelt-runner.ts'
import type { SeatbeltRunnerOptions } from '../src/seatbelt-runner.ts'
import { FIXTURE_SEATBELT_PROXY_RUNNER, FIXTURE_SEATBELT_RUNNER } from './fixtures/runner.ts'
import { JsExpression } from '../src/values.ts'

// "Off": the setting the fixtures and the golden files were made with.
const CONFIG = { ...defaultConfig('YOUR-SERVER.local'), options: { commandsNetwork: 'ask' as const, useAgentsHome: false } }
// What the sandbox script is made for, for a person whose home folder is /home/you.
const RUNNER = { bwrapPath: '/usr/bin/bwrap', ...sandboxFolders(fieldbookPaths({ HOME: '/home/you' }, { isPrivateFolder: () => false })), home: '/home/you' }
// Fieldbook's guard plugin, where the core would install it for that person.
const GUARD = '/home/you/.local/share/fieldbook/core/dsh-plugins/fieldbook-guard.mjs'
const OPTIONS: PatchOptions = { appVersion: '0.1.0', sandboxRunner: RUNNER, guardPlugin: GUARD }
// The same with the proxy's folder and Node, for "Ask per site" and "Every site".
const PROXY = { socketsDir: '/home/you/.local/share/fieldbook/proxy', nodePath: '/home/you/.local/share/fieldbook/node/24.22.3/bin/node' }
const PROXY_OPTIONS: PatchOptions = { ...OPTIONS, sandboxRunner: { ...RUNNER, proxy: PROXY } }

// A server's own certificate authority, as setup keeps it for that person.
const CA_SHA256 = '3F:A2:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:9C'
const CA_FILE = '/home/you/.config/fieldbook/server-ca-3fa2001122334455.pem'

describe("the server's own certificate authority, given to the guard alone", () => {
  const config = { ...CONFIG, server: { url: 'https://YOUR-SERVER.local', caSha256: CA_SHA256 } }

  it("names the file and the fingerprint in the guard's row, and nowhere else", () => {
    const patch = generatePatch(config, { ...OPTIONS, serverCaFile: CA_FILE })
    const guard = entries(patch).flatMap((candidate) => candidate.insert ?? []).find((row) => row.id === 'fieldbook-guard')
    expect(guard).toEqual({ id: 'fieldbook-guard', name: GUARD, config: { serverCa: { file: CA_FILE, sha256: CA_SHA256 } } })
    expect(patch.split(CA_FILE)).toHaveLength(2)
  })

  it('gives the guard no configuration without one, and cannot write the patch without its file where config.json names one', () => {
    const plain = entries(generatePatch(CONFIG, OPTIONS)).flatMap((candidate) => candidate.insert ?? []).find((row) => row.id === 'fieldbook-guard')
    expect(plain).toEqual({ id: 'fieldbook-guard', name: GUARD })
    expect(() => generatePatch(config, OPTIONS)).toThrow(/serverCaFile must be the absolute path/)
    expect(() => generatePatch(config, { ...OPTIONS, serverCaFile: 'server-ca.pem' })).toThrow(/serverCaFile must be the absolute path/)
    expect(() => generatePatch(config, { ...OPTIONS, serverCaFile: '/a\nb.pem' })).toThrow(/serverCaFile must be the absolute path/)
  })
})

function withOptions(options: Partial<FieldbookConfig['options']>): FieldbookConfig {
  return { ...CONFIG, options: { ...CONFIG.options, ...options } }
}

interface PatchEntry {
  id?: string
  disabled?: unknown
  config?: Record<string, unknown>
  insert?: { id: string; name: string; config: { id: string; plugins: unknown[] } }[]
}

/** The patch as dsh reads it: a list of entries, with dsh's expressions kept apart from text. */
function entries(patch: string): PatchEntry[] {
  const expression = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => new JsExpression(source) }
  return parse(patch, { customTags: [expression] }) as PatchEntry[]
}

function entry(patch: string, id: string): PatchEntry {
  const found = entries(patch).filter((candidate) => candidate.id === id)
  expect(found, id).toHaveLength(1)
  return found[0] as PatchEntry
}

const PINNED = JSON.parse(readFileSync(new URL('../../pin/rows-web.json', import.meta.url), 'utf8')) as { id: string; name: string }[]

describe('"Ask per site" and "Every site" without the proxy', () => {
  it.each(['per-site', 'every-site'] as const)('with %s and a sandbox script given no proxy, makes the script "Off" makes, which takes the network away, and says so to the agent', (network) => {
    expect(generatePatch(withOptions({ commandsNetwork: network }), OPTIONS)).toBe(generatePatch(CONFIG, OPTIONS))
  })
})

describe('the generated patch, byte for byte', () => {
  // Set FIELDBOOK_UPDATE_GOLDEN=1 to write these files again after a change that is meant.
  const golden: [name: string, config: FieldbookConfig, options: PatchOptions][] = [
    ['patch-ask.yml', CONFIG, OPTIONS],
    ['patch-allow.yml', withOptions({ commandsNetwork: 'allow' }), OPTIONS],
    ['patch-per-site.yml', withOptions({ commandsNetwork: 'per-site' }), PROXY_OPTIONS],
    ['patch-every-site.yml', withOptions({ commandsNetwork: 'every-site' }), PROXY_OPTIONS],
    ['patch-no-images.yml', { ...CONFIG, model: { ...CONFIG.model, images: false } }, OPTIONS],
    ['patch-https.yml', { ...CONFIG, server: { url: 'https://YOUR-SERVER.local' } }, OPTIONS],
    // With the server's own certificate authority: the guard's row names its file and fingerprint.
    ['patch-https-ca.yml', { ...CONFIG, server: { url: 'https://YOUR-SERVER.local', caSha256: CA_SHA256 } }, { ...OPTIONS, serverCaFile: CA_FILE }],
    // With web search: Outcrop's web tools in each preset that has them.
    ['patch-web.yml', withOptions({ webSearch: true }), OPTIONS],
    // Without a sandbox script (no usable bwrap), but with the guard, as on such a computer.
    ['patch-no-sandbox.yml', CONFIG, { appVersion: '0.1.0', guardPlugin: GUARD }],
    // macOS's sandbox script, with each kind of setting.
    ['patch-macos-ask.yml', CONFIG, { ...OPTIONS, sandboxRunner: FIXTURE_SEATBELT_RUNNER }],
    ['patch-macos-allow.yml', withOptions({ commandsNetwork: 'allow' }), { ...OPTIONS, sandboxRunner: FIXTURE_SEATBELT_RUNNER }],
    ['patch-macos-per-site.yml', withOptions({ commandsNetwork: 'per-site' }), { ...OPTIONS, sandboxRunner: FIXTURE_SEATBELT_PROXY_RUNNER }],
  ]
  it.each(golden)('%s', (name, config, options) => {
    const file = fileURLToPath(new URL(`./golden/${name}`, import.meta.url))
    const patch = generatePatch(config, options)
    if (process.env['FIELDBOOK_UPDATE_GOLDEN'] === '1') writeFileSync(file, patch)
    expect(existsSync(file), `${file} is missing`).toBe(true)
    expect(patch).toBe(readFileSync(file, 'utf8'))
  })

  it('is the same every time, whatever the order of the keys it is given', () => {
    const shuffled = {
      options: { webSearch: false, useAgentsHome: false, commandsNetwork: 'ask' },
      model: { images: true, contextWindow: 262144, id: 'qwen3.8-flash-next' },
      server: { url: 'http://YOUR-SERVER.local:8080' },
      version: 1,
    } as FieldbookConfig
    const first = generatePatch(CONFIG, OPTIONS)
    expect(generatePatch(CONFIG, OPTIONS)).toBe(first)
    expect(generatePatch(shuffled, { guardPlugin: GUARD, sandboxRunner: RUNNER, appVersion: '0.1.0' })).toBe(first)
    expect(generatePatch(structuredClone(CONFIG), { ...OPTIONS })).toBe(first)
  })

  it("has no date, no host name of this computer and none of its paths: only those it was given, and the system's", () => {
    const patch = generatePatch(CONFIG, OPTIONS)
    expect(patch).not.toMatch(/20[0-9][0-9]-[0-9][0-9]/)
    // In the script: Fieldbook's folders, Docker Desktop's sockets and the ssh and gpg folders, all in the home folder
    // it was given.
    expect(patch.match(/\/home\/[^\s"']*/g)?.every((path) => path === '/home/you' || path.startsWith('/home/you/'))).toBe(true)
    expect(patch).not.toContain(process.cwd())
    if (process.env['HOME'] !== undefined && process.env['HOME'].length > 1) expect(patch).not.toContain(process.env['HOME'])
  })

  it('says at the top that it is generated, by what and from what', () => {
    const [first, second, third, fourth] = generatePatch(CONFIG, OPTIONS).split('\n')
    expect(first).toBe('# Generated by Fieldbook 0.1.0 from its config.json. Do not edit this file: Fieldbook writes it again')
    expect(second).toMatch(/^# /)
    expect(third).toMatch(/^# /)
    expect(fourth).toBe('')
  })

  it('ends with one line break and has no line that ends with a space', () => {
    for (const [, config, options] of golden) {
      const patch = generatePatch(config, options)
      expect(patch.endsWith('\n') && !patch.endsWith('\n\n')).toBe(true)
      expect(patch).not.toMatch(/[ \t]\n/)
    }
  })
})

describe('the generated patch, as dsh reads it', () => {
  const patch = generatePatch(CONFIG, OPTIONS)

  it("is exactly the rows of the model: each rule once, in order, then one insert for each of Fieldbook's plugins and one for its presets", () => {
    const model = patchModel(CONFIG, OPTIONS)
    const expected = [
      ...allRules(model).map((rule) => ('off' in rule ? { id: rule.id, disabled: true } : { id: rule.id, config: rule.config })),
      ...model.plugins.map((plugin) => ({ insert: [{ id: plugin.id, name: plugin.path }] })),
      { insert: model.inserted },
    ]
    expect(entries(patch)).toEqual(expected)
  })

  it('states the rows in the order of the plan: provider, lockdown, panel, sandbox and limits, the guard, presets', () => {
    expect(entries(patch).map((candidate) => candidate.id ?? 'insert')).toEqual([
      'llm-pi-ai',
      'agent-default-model',
      ...NOTHING_ELSE_IS_CONTACTED.map((rule) => rule.id),
      ...NOT_FOR_THIS_PANEL.map((rule) => rule.id),
      'sandbox-policy',
      'approval',
      'permission',
      'sandbox',
      'goal',
      'agent-preset-registry',
      'insert',
      'insert',
    ])
  })

  it('sets the provider exactly so', () => {
    expect(entry(patch, 'llm-pi-ai')).toEqual({
      id: 'llm-pi-ai',
      config: {
        providers: {
          outcrop: {
            displayName: 'Outcrop',
            apiKeyEnv: 'OUTCROP_API_KEY',
            api: 'openai-completions',
            baseURL: 'http://YOUR-SERVER.local:8080/v1',
            defaultInput: ['text', 'image'],
            headers: { 'X-Outcrop-App': 'fieldbook/0.1.0' },
            cacheRetention: 'long',
            timeoutMs: 7200000,
            streamIdleTimeoutMs: 7200000,
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: 'max_tokens',
              supportsUsageInStreaming: true,
              thinkingFormat: 'qwen-chat-template',
              requiresReasoningContentOnAssistantMessages: true,
            },
            models: [{ id: 'qwen3.8-flash-next', name: 'Outcrop', contextWindow: 262144, maxTokens: 16384, reasoningEfforts: { off: null, high: 'high' } }],
          },
        },
      },
    })
    expect(entry(patch, 'agent-default-model')).toEqual({ id: 'agent-default-model', config: { provider: 'outcrop', model: 'qwen3.8-flash-next' } })
  })

  it('names no thinking level on the provider, so a request without one runs with thinking off', () => {
    expect(patch).not.toMatch(/^\s*reasoning:/m)
  })

  it('follows the configuration: server, model, images, version', () => {
    const other: FieldbookConfig = { ...CONFIG, server: { url: 'https://YOUR-SERVER.local:8443' }, model: { id: 'org/other:7b', contextWindow: 131072, images: false } }
    const changed = generatePatch(other, { appVersion: '1.2.3-beta.4', sandboxRunner: RUNNER, guardPlugin: GUARD })
    const outcrop = (entry(changed, 'llm-pi-ai').config?.['providers'] as { outcrop: Record<string, unknown> }).outcrop
    expect(outcrop['baseURL']).toBe('https://YOUR-SERVER.local:8443/v1')
    expect(outcrop['defaultInput']).toEqual(['text'])
    expect(outcrop['headers']).toEqual({ 'X-Outcrop-App': 'fieldbook/1.2.3-beta.4' })
    expect(outcrop['models']).toEqual([{ id: 'org/other:7b', name: 'Outcrop', contextWindow: 131072, maxTokens: 16384, reasoningEfforts: { off: null, high: 'high' } }])
    expect(entry(changed, 'agent-default-model').config).toEqual({ provider: 'outcrop', model: 'org/other:7b' })
  })

  it('switches off every lockdown row with a literal true, and pins the two that stay on', () => {
    for (const id of [
      'session-telemetry-otel', 'desktop-product-telemetry', 'product-analytics', 'llm-deepseek', 'llm-deepseek-account', 'deepseek-account',
      'session-log-deepseek', 'plugin-package-inventory-deepseek', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'plugin-manager',
      'preset-standard', 'preset-ptc', 'preset-cordis', 'preset-minimal', 'session-title-llm',
      'harness-dev-context', 'skill-office', 'office-kit', 'schedule', 'deliverable-file-references', 'terminal-controller', 'ui-sidebar-terminal',
      'hmr', 'client-hmr', 'workspace-changes', 'ui-deliverables',
    ]) {
      expect(entry(patch, id)).toEqual({ id, disabled: true })
    }
    expect(entry(patch, 'ui-plugin-manager')).toEqual({ id: 'ui-plugin-manager', config: { registryProbeEnabled: false } })
    expect(entry(patch, 'mcp-manager')).toEqual({ id: 'mcp-manager', config: { servers: {} } })
  })

  it('sets the other rows exactly so', () => {
    expect(entry(patch, 'web-runtime').config).toEqual({ openBrowser: false, printUrl: true, publicUrl: new JsExpression('ctx.webStartup.publicUrl'), surfaceContext: false })
    expect(entry(patch, 'connection').config).toEqual({ trustedHosts: new JsExpression('ctx.webStartup.trustedHosts'), cookieMaxAgeDays: 1 })
    expect(entry(patch, 'session-query-sqlite').config).toEqual({ path: ':memory:', openAt: 'first-search' })
    expect(entry(patch, 'goal').config).toEqual({ defaultMaxGoalRounds: 12 })
    expect(entry(patch, 'agent-preset-registry').config).toEqual({ default: 'fieldbook' })
  })

  it('writes the sandbox mode and the approval policy as plain values, whatever the environment says', () => {
    expect(entry(patch, 'sandbox-policy').config).toEqual({ mode: 'workspace-write', workspaceRoot: new JsExpression('process.cwd()') })
    expect(entry(patch, 'approval').config).toEqual({ policy: 'ask' })
    expect(patch).toMatch(/^ {4}mode: workspace-write$/m)
    expect(patch).toMatch(/^ {4}policy: ask$/m)
    expect(patch).not.toContain('DSH_PERMISSION_MODE ??')
  })

  it("states dsh's own permission presets, with no default among them, so that dsh's settings cannot set one", () => {
    expect(entry(patch, 'permission')).toEqual({
      id: 'permission',
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    })
    for (const network of ['ask', 'allow'] as const) {
      for (const options of [OPTIONS, { appVersion: '0.1.0', guardPlugin: GUARD }]) {
        expect(entry(generatePatch(withOptions({ commandsNetwork: network }), options), 'permission')).toEqual(entry(patch, 'permission'))
      }
    }
  })

  it("writes dsh's expressions with dsh's tag, and nothing else as an expression", () => {
    expect(patch.split('\n').filter((line) => line.includes('!!js'))).toEqual([
      '    publicUrl: !!js "ctx.webStartup.publicUrl"',
      '    trustedHosts: !!js "ctx.webStartup.trustedHosts"',
      '    workspaceRoot: !!js "process.cwd()"',
    ])
  })

  it('leaves the subagent row alone, so its limits can change while dsh runs', () => {
    expect(entries(patch).filter((candidate) => candidate.id === 'subagent')).toEqual([])
    expect(patch).not.toMatch(/^- id: subagent$/m)
    for (const [network, options] of [['ask', OPTIONS], ['allow', OPTIONS], ['ask', { appVersion: '0.1.0', guardPlugin: GUARD }]] as const) {
      expect(allRules(patchModel(withOptions({ commandsNetwork: network }), options)).map((rule) => rule.id)).not.toContain('subagent')
    }
  })

  it("switches dsh's own working_directory row off, which every agent preset has itself and the chat has not", () => {
    expect(entries(patch).filter((candidate) => candidate.id === 'tool-working-directory')).toEqual([{ id: 'tool-working-directory', disabled: true }])
  })

  it("adds Fieldbook's guard plugin by its path, with its reason above it, and no configuration", () => {
    const inserts = entries(patch).filter((candidate) => candidate.insert !== undefined)
    expect(inserts).toHaveLength(2)
    expect(inserts[0]).toEqual({ insert: [{ id: 'fieldbook-guard', name: GUARD }] })
    expect(patch).toContain(`# Fieldbook's guard: dsh's own file tools ask the person before they change a file other programs run (.git, .vscode, .envrc and the like)\n- insert:\n    - id: fieldbook-guard\n      name: "${GUARD}"\n`)
    // Every patch has it: none, or a path that is not absolute, is refused.
    expect(() => generatePatch(CONFIG, { ...OPTIONS, guardPlugin: undefined as unknown as string })).toThrow(/guardPlugin must be the absolute path/)
    for (const guardPlugin of ['', 'dsh-plugins/fieldbook-guard.mjs', '/home/you/a\nb.mjs']) {
      expect(() => generatePatch(CONFIG, { ...OPTIONS, guardPlugin }), guardPlugin).toThrow(/guardPlugin must be the absolute path/)
    }
  })

  it('adds every preset exactly once, each with its rows', () => {
    const inserts = entries(patch).filter((candidate) => candidate.insert !== undefined)
    expect(inserts).toHaveLength(2)
    const rows = inserts[1]?.insert ?? []
    expect(rows.map((row) => row.id)).toEqual(ALL_PRESET_IDS.map((id) => `preset-${id}`))
    expect(rows.map((row) => row.config.id)).toEqual([...ALL_PRESET_IDS])
    for (const [index, id] of ALL_PRESET_IDS.entries()) {
      expect(rows[index]).toEqual({ id: `preset-${id}`, name: '@deepseek-ai/dsh-agent-preset', config: { id, plugins: presetPlugins(id, { commandsAskForNetwork: true, gitReadOnly: true, webServer: undefined }) } })
    }
    for (const id of ALL_PRESET_IDS) expect(patch.match(new RegExp(`^ {4}- id: preset-${id}$`, 'gm'))).toHaveLength(1)
  })

  it("gives the presets with web search Outcrop's web tools at the configured server only while config.json's webSearch is on", () => {
    type Preset = { id: string; config: { plugins: { id: string; name: string; config?: { url?: string } }[] } }
    const presetsOf = (text: string): Preset[] => (entries(text).at(-1)?.insert ?? []) as Preset[]
    const off = presetsOf(patch)
    expect(JSON.stringify(off)).not.toContain('mcp')
    expect(patch).not.toContain('/tools/mcp')
    const on = presetsOf(generatePatch(withOptions({ webSearch: true }), OPTIONS))
    for (const preset of on) {
      const clients = preset.config.plugins.filter((plugin) => plugin.name === '@deepseek-ai/dsh-mcp-client')
      expect(clients.map((client) => client.config?.url), preset.id).toEqual(preset.id.endsWith('x') ? ['http://YOUR-SERVER.local:8080/tools/mcp'] : [])
    }
    // Everything else of the presets is the same either way.
    expect(on.map((preset) => ({ ...preset, config: { ...preset.config, plugins: preset.config.plugins.filter((plugin) => plugin.id !== 'mcp-web') } }))).toEqual(off)
  })

  it("carries dsh's plan-mode text and Fieldbook's sentences unchanged", () => {
    const fieldbook = entries(patch).at(-1)?.insert?.[0]?.config.plugins as { id: string; config: Record<string, unknown> }[]
    const persona = fieldbook.find((row) => row.id === 'persona')
    expect(persona?.config['suffix']).toBe(`${FILE_LINKS_SENTENCE}\n\n${GIT_READ_ONLY_SENTENCE}\n\n${NETWORK_SENTENCE}`)
    const planning = fieldbook.find((row) => row.id === 'planning') as unknown as { config: { config: { section: string } }[] }
    expect(planning.config[0]?.config.section).toBe(PLAN_MODE_SECTION)
  })
})

describe('the sandbox row, and the sentences about the repository and the network', () => {
  const suffixes = (config: FieldbookConfig, options: PatchOptions): string[] => {
    const rows = entries(generatePatch(config, options)).at(-1)?.insert ?? []
    return rows.map((row) => String(((row.config.plugins[0] as { config: Record<string, unknown> }).config['suffix'] as string | undefined) ?? ''))
  }
  const sandbox = (config: FieldbookConfig, options: PatchOptions): PatchEntry[] => entries(generatePatch(config, options)).filter((candidate) => candidate.id === 'sandbox')

  it('runs commands through the script, written out whole, made for the network setting of config.json', () => {
    for (const network of ['ask', 'allow'] as const) {
      const runnerCommand = sandboxRunnerCommand({ ...RUNNER, network })
      expect(runnerCommand.slice(0, 2)).toEqual(['/bin/sh', '-c'])
      expect(sandbox(withOptions({ commandsNetwork: network }), OPTIONS)).toEqual([{ id: 'sandbox', config: { runnerCommand, runnerFailureSignatures: ['bwrap: '] } }])
    }
    // As a block, line by line, as the script is written.
    expect(generatePatch(CONFIG, OPTIONS)).toContain(`    runnerCommand:\n      - "/bin/sh"\n      - "-c"\n      - |\n        # Fieldbook's sandbox script, generated`)
  })

  it("runs commands through macOS's script, with sandbox-exec's failures as dsh's sign that the sandbox failed", () => {
    for (const network of ['ask', 'allow'] as const) {
      const runnerCommand = seatbeltRunnerCommand({ ...FIXTURE_SEATBELT_RUNNER, network } as SeatbeltRunnerOptions)
      expect(sandbox(withOptions({ commandsNetwork: network }), { ...OPTIONS, sandboxRunner: FIXTURE_SEATBELT_RUNNER })).toEqual([{ id: 'sandbox', config: { runnerCommand, runnerFailureSignatures: ['sandbox-exec: '] } }])
    }
    // A proxy setting with no folder of ports: the script that takes the network away.
    expect(generatePatch(withOptions({ commandsNetwork: 'per-site' }), { ...OPTIONS, sandboxRunner: FIXTURE_SEATBELT_RUNNER })).toBe(generatePatch(CONFIG, { ...OPTIONS, sandboxRunner: FIXTURE_SEATBELT_RUNNER }))
  })

  it('sets no sandbox row without a script', () => {
    for (const network of ['ask', 'allow'] as const) expect(sandbox(withOptions({ commandsNetwork: network }), { appVersion: '0.1.0', guardPlugin: GUARD })).toEqual([])
    expect(sandbox(CONFIG, { appVersion: '0.1.0', sandboxRunner: undefined, guardPlugin: GUARD })).toEqual([])
  })

  it('tells the agent the repository is read-only whenever a script runs the commands, and to ask for the network only when commands must ask', () => {
    // In the order of ALL_PRESET_IDS: fieldbook, -g, -s, -gs, -sw, -gsw, -chat, then the six with web search, in the
    // same order. Those with subagents are told how to wait for one.
    const links = FILE_LINKS_SENTENCE
    const wait = `${FILE_LINKS_SENTENCE}\n\n${SUBAGENT_WAIT_SENTENCE}`
    const git = (suffix: string): string => `${suffix}\n\n${GIT_READ_ONLY_SENTENCE}`
    const ask = (suffix: string): string => `${git(suffix)}\n\n${NETWORK_SENTENCE}`
    const six = (each: (suffix: string) => string): string[] => [each(links), each(links), each(wait), each(wait), each(wait), each(wait)]
    expect(suffixes(withOptions({ commandsNetwork: 'ask' }), OPTIONS)).toEqual([...six(ask), '', ...six(ask)])
    expect(suffixes(withOptions({ commandsNetwork: 'allow' }), OPTIONS)).toEqual([...six(git), '', ...six(git)])
    expect(generatePatch(withOptions({ commandsNetwork: 'allow' }), OPTIONS)).not.toContain('no network access')
    for (const network of ['ask', 'allow'] as const) {
      const options = { appVersion: '0.1.0', guardPlugin: GUARD }
      expect(suffixes(withOptions({ commandsNetwork: network }), options)).toEqual([...six((suffix) => suffix), '', ...six((suffix) => suffix)])
      expect(generatePatch(withOptions({ commandsNetwork: network }), options)).not.toContain('no network access')
      expect(generatePatch(withOptions({ commandsNetwork: network }), options)).not.toContain('read-only to commands')
    }
  })

  it('writes paths with spaces, quotes and other letters into the script so that a reader gets the script back exactly', () => {
    const awkward = '/home/y o u/it\'s "here"/Dépôt 日本'
    const runner = { ...RUNNER, bwrapPath: `${awkward}/bwrap`, home: awkward, extraSockets: [`${awkward}/s.sock`] }
    expect(sandbox(CONFIG, { appVersion: '0.1.0', sandboxRunner: runner, guardPlugin: GUARD })[0]?.config?.['runnerCommand']).toEqual(sandboxRunnerCommand({ ...runner, network: 'ask' }))
  })
})

describe('the rows of the patch and the pinned dsh', () => {
  const pinnedIds = new Set(PINNED.map((row) => row.id))

  it('changes only rows the pinned dsh has, each once', () => {
    for (const options of [OPTIONS, { appVersion: '0.1.0', guardPlugin: GUARD }]) {
      const ids = allRules(patchModel(CONFIG, options)).map((rule) => rule.id)
      expect(ids.filter((id) => !pinnedIds.has(id))).toEqual([])
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('adds only rows the pinned dsh does not have', () => {
    expect(patchModel(CONFIG, OPTIONS).inserted.map((row) => row.id).filter((id) => pinnedIds.has(id))).toEqual([])
  })

  it('gives a reason for every row, on one line', () => {
    for (const rule of allRules(patchModel(CONFIG, OPTIONS))) {
      expect(rule.why, rule.id).toMatch(/^[\x20-\x7E]{10,}$/)
      expect(generatePatch(CONFIG, OPTIONS)).toContain(`\n# ${rule.why}\n- id: ${rule.id}\n`)
    }
  })

  it("switches off every one of dsh's own presets", () => {
    const off = allRules(patchModel(CONFIG, OPTIONS)).filter((rule) => 'off' in rule).map((rule) => rule.id)
    for (const row of PINNED.filter((candidate) => candidate.name === '@deepseek-ai/dsh-agent-preset')) expect(off).toContain(row.id)
  })
})

describe('what generatePatch refuses', () => {
  it('a configuration that is not valid', () => {
    expect(() => generatePatch({ ...CONFIG, server: { url: 'http://YOUR-SERVER.local:8080/v1' } }, OPTIONS)).toThrow(ConfigError)
    expect(() => generatePatch({ ...CONFIG, server: { url: 'http://a:b@YOUR-SERVER.local:8080' } }, OPTIONS)).toThrow(ConfigError)
    expect(() => generatePatch({ ...CONFIG, model: { ...CONFIG.model, id: 'two words' } }, OPTIONS)).toThrow(ConfigError)
    expect(() => generatePatch({ ...CONFIG, options: { ...CONFIG.options, commandsNetwork: 'never' as 'ask' } }, OPTIONS)).toThrow(ConfigError)
  })

  it.each(['', ' ', '0.1.0 x', '0.1.0\n', 'v/1', '../1', 'x'.repeat(65)])('the version %j', (appVersion) => {
    expect(() => generatePatch(CONFIG, { appVersion, guardPlugin: GUARD })).toThrow(/appVersion must be a version number/)
  })

  it.each(['', 'bin/bwrap', './bwrap', 'bwrap', '/usr/bin/a\nb', '/usr/bin/a\u0000b'])('the bwrap path %j for the sandbox script', (bwrapPath) => {
    expect(() => generatePatch(CONFIG, { appVersion: '0.1.0', sandboxRunner: { ...RUNNER, bwrapPath }, guardPlugin: GUARD })).toThrow(/bwrapPath must be an absolute path on one line/)
  })
})
