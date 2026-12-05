import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, defaultConfig } from '../src/config.ts'
import { parseDump } from '../src/dump.ts'
import { checkDump, checkHomeFiles, checkProfileBundles, checkRunning, networkPackage, parsePinnedDefaults, parsePinnedRows, pinnedRowsOf, PROFILE_BUNDLES } from '../src/lockdown.ts'
import { fieldbookPaths } from '../src/paths.ts'
import type { FieldbookPaths } from '../src/paths.ts'
import type { DumpCheckInput, LockdownCode, LockdownResult, RunningCheckInput } from '../src/lockdown.ts'
import { ALL_PRESET_IDS } from '../src/presets.ts'
import { allRules, patchModel } from '../src/rows.ts'
import { FIXTURE_GUARD, FIXTURE_RUNNER } from './fixtures/runner.ts'

// The real dump of the pinned dsh (0.2.2-rc.5) for the patch Fieldbook generates for this configuration and this
// script, with the patch's own path written as it would be on a person's computer. The integration test
// (test/integration/lockdown.dump.test.ts) checks that dsh still prints exactly this.
const GOOD = readFileSync(new URL('./fixtures/dump-good.yml', import.meta.url), 'utf8')
// The same, with config.json's webSearch on: Outcrop's web tools in the six presets with web search.
const WEB = readFileSync(new URL('./fixtures/dump-web.yml', import.meta.url), 'utf8')
// The list of bundles that dsh itself writes into a new home: dsh-home/profiles/web/package.json.
const PROFILE = readFileSync(new URL('./fixtures/profile-web-package.json', import.meta.url), 'utf8')
// Each file dsh writes into a new profile, as the pinned dsh writes it (the dump test keeps them so).
const PROFILE_TEXTS: Readonly<Record<string, string>> = Object.fromEntries(
  ['cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'package.json'].map((name) => [name, readFileSync(new URL(`./fixtures/profile-web-${name}`, import.meta.url), 'utf8')]),
)
const PINNED = parsePinnedRows(readFileSync(new URL('../../pin/rows-web.json', import.meta.url), 'utf8'))
const PINNED_DEFAULTS = parsePinnedDefaults(readFileSync(new URL('../../pin/dump-default-web.yml', import.meta.url), 'utf8'))
// "Off": the setting the fixtures and the golden files were made with.
const CONFIG = { ...defaultConfig('YOUR-SERVER.local'), options: { ...defaultConfig('YOUR-SERVER.local').options, commandsNetwork: 'ask' as const } }
const WEB_CONFIG = { ...CONFIG, options: { ...CONFIG.options, webSearch: true } }
const RUNNER = FIXTURE_RUNNER
const GUARD = FIXTURE_GUARD
/** The guard's row in the good dump. */
const GUARD_ROW = `- id: fieldbook-guard\n  name: file://${GUARD}\n`
const INPUT: DumpCheckInput = { dump: GOOD, stderr: '', config: CONFIG, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: '0.1.0', sandboxRunner: RUNNER, guardPlugin: GUARD }

/** The sandbox row's configuration in the good dump, as dsh prints it: the script, folded, and the signature. */
const SANDBOX_CONFIG = (/^ {2}config:\n {4}runnerCommand:\n(?:(?: {6}.*)?\n)*? {4}runnerFailureSignatures:\n {6}- 'bwrap: '\n/m.exec(GOOD) ?? [''])[0]
/** Its runnerCommand alone. */
const RUNNER_COMMAND = SANDBOX_CONFIG.slice('  config:\n'.length, SANDBOX_CONFIG.indexOf('    runnerFailureSignatures:'))

/** Replace one piece of the good dump. The piece must be there exactly once, so that the edit is the one meant. */
function edit(from: string, to: string, dump = GOOD): string {
  expect(dump.split(from).length - 1, `"${from}" in the dump`).toBe(1)
  return dump.replace(from, () => to)
}

/** An MCP client to another server, as a row of a preset's plugins. */
const OTHER_MCP = "      - id: mcp-other\n        name: '@deepseek-ai/dsh-mcp-client'\n        config:\n          serverName: other\n          transport: streamable-http\n          url: https://OTHER-SERVER.example/mcp\n"

/** The good dump with one piece of one of Fieldbook's presets replaced: the piece must be in that preset exactly once. */
function inPreset(id: string, from: string, to: string, dump = WEB): string {
  const start = dump.indexOf(`- id: preset-${id}\n`)
  const end = dump.indexOf('\n- id: ', start + 1)
  expect(start, id).toBeGreaterThan(-1)
  const preset = dump.slice(start, end === -1 ? undefined : end)
  return edit(preset, edit(from, to, preset), dump)
}

/** The good dump without one top-level row: from its "- id:" line to the next row or comment. */
function without(id: string): string {
  const row = new RegExp(`^- id: ${id}\\n(?: .*\\n|\\n)*`, 'm').exec(GOOD)
  expect(row, id).not.toBeNull()
  return edit(row?.[0] ?? '', '')
}

function check(changes: Partial<DumpCheckInput>): LockdownResult {
  return checkDump({ ...INPUT, ...changes })
}

function codes(changes: Partial<DumpCheckInput>): LockdownCode[] {
  return check(changes).findings.map((finding) => finding.code)
}

describe('checkDump: the real dump of the pinned dsh', () => {
  it('passes', () => {
    expect(checkDump(INPUT)).toEqual({ ok: true, findings: [] })
  })

  it("passes with web search, Outcrop's web tools in the six presets that have it, when config.json says so", () => {
    expect(checkDump({ ...INPUT, dump: WEB, config: WEB_CONFIG })).toEqual({ ok: true, findings: [] })
    expect(WEB.match(/^ {10}url: http:\/\/YOUR-SERVER\.local:8080\/tools\/mcp$/gm)).toHaveLength(6)
    expect(GOOD).not.toContain('dsh-mcp-client')
  })

  it('is a dump of the patch for that configuration: the rows are named as coming from the patch file', () => {
    // Fieldbook's guard first, which dsh names by its file: URL, then Fieldbook's presets.
    expect(GOOD).toContain(`# == /home/YOU/.config/fieldbook/dsh.patch.yml\n- id: fieldbook-guard\n  name: file://${GUARD}\n- id: preset-fieldbook\n`)
    expect(GOOD).toContain('# == @deepseek-ai/dsh-base, patched by /home/YOU/.config/fieldbook/dsh.patch.yml\n')
  })

  it('has every row the patch states', () => {
    for (const rule of allRules(patchModel(CONFIG, { appVersion: '0.1.0', sandboxRunner: RUNNER, guardPlugin: GUARD }))) expect(GOOD).toMatch(new RegExp(`^- id: ${rule.id}$`, 'm'))
  })
})

// One test per way the check must fail, each a small edit of the good dump, each with the one finding it causes.
describe('checkDump: each failure, made by a small edit of the good dump', () => {
  const failures: [name: string, changes: Partial<DumpCheckInput>, expected: LockdownCode[]][] = [
    [
      'a lockdown row switched on again',
      { dump: edit("- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: true\n", "- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: false\n") },
      ['row-enabled'],
    ],
    [
      'a lockdown row without its disabled: true',
      { dump: edit("- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: true\n", "- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n") },
      ['row-enabled'],
    ],
    [
      'a lockdown row switched off only by an expression',
      {
        dump: edit(
          "- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  disabled: true\n",
          "- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  disabled: !!js process.env.DEEPSEEK_API_KEY === undefined\n",
        ),
      },
      ['row-disabled-by-expression'],
    ],
    ['a lockdown row removed', { dump: without('session-telemetry-otel') }, ['row-missing']],
    [
      "dsh's hot reload switched on again, which would apply changed files after the check",
      { dump: edit("- id: hmr\n  name: '@deepseek-ai/dsh-hmr'\n  disabled: true\n", "- id: hmr\n  name: '@deepseek-ai/dsh-hmr'\n  disabled: !!js '!ctx.get(''profileContext'')'\n") },
      ['row-disabled-by-expression'],
    ],
    [
      'a second provider added',
      { dump: edit('    providers:\n      outcrop:\n', '    providers:\n      other:\n        api: openai-completions\n        baseURL: https://OTHER-SERVER.example/v1\n      outcrop:\n') },
      ['provider-not-only-outcrop'],
    ],
    ['the server address changed', { dump: edit('baseURL: http://YOUR-SERVER.local:8080/v1\n', 'baseURL: http://OTHER-SERVER.local:8080/v1\n') }, ['provider-base-url']],
    [
      'another setting of the provider changed',
      { dump: edit("X-Outcrop-App: fieldbook/0.1.0\n", 'X-Outcrop-App: fieldbook/9.9.9\n') },
      ['row-config-differs'],
    ],
    [
      'the default model changed',
      { dump: edit('    provider: outcrop\n    model: qwen3.8-flash-next\n', '    provider: deepseek-official\n    model: deepseek-flash\n') },
      ['default-model'],
    ],
    ['an unknown row inserted', { dump: `${GOOD}- id: fetch-anything\n  name: '@example/fetch-anything'\n` }, ['unknown-row']],
    [
      "one of dsh's rows loading another package",
      { dump: edit("- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n", "- id: timer\n  name: '@example/timer'\n") },
      ['unknown-row'],
    ],
    [
      'an unknown row hidden inside a group',
      {
        dump: edit(
          "- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n",
          "- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n  group: true\n  config:\n    - id: fetch-anything\n      name: '@example/fetch-anything'\n",
        ),
      },
      ['group-row', 'unknown-row'],
    ],
    [
      'a lockdown row made a group, which dsh runs whatever its disabled says',
      { dump: edit("- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: true\n", "- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: true\n  group: true\n") },
      ['group-row'],
    ],
    [
      'a lockdown row made a group by an expression',
      { dump: edit("- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: true\n", "- id: web-fetch-http\n  name: '@deepseek-ai/dsh-web-fetch-http'\n  disabled: true\n  group: !!js 'false'\n") },
      ['group-row'],
    ],
    [
      "a network tool dsh switches off, made a group",
      { dump: edit('    fetch: true\n    searchTimeoutMs: 60000\n  disabled: true\n', '    fetch: true\n    searchTimeoutMs: 60000\n  disabled: true\n  group: true\n') },
      ['network-row', 'group-row'],
    ],
    [
      'a row the patch does not state gains a !!js value',
      { dump: edit("- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n", "- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n  config: !!js \"require('node:https')\"\n") },
      ['row-changed'],
    ],
    ['the configuration of a row the patch does not state changed', { dump: edit('    fallbackMaxWords: 5\n', '    fallbackMaxWords: 50\n') }, ['row-changed']],
    [
      'a row the patch does not state switched off',
      { dump: edit("- id: session-title\n  name: '@deepseek-ai/dsh-session-title'\n", "- id: session-title\n  name: '@deepseek-ai/dsh-session-title'\n  disabled: true\n") },
      ['row-changed'],
    ],
    [
      'a key dsh does not give a row added to it',
      { dump: edit("- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n", "- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n  inject:\n    - credentials\n") },
      ['row-changed'],
    ],
    [
      'a key the patch does not set changed on a row it states',
      { dump: edit("- id: mcp-manager\n  name: '@deepseek-ai/dsh-mcp-manager'\n  inject:\n    - credentials\n", "- id: mcp-manager\n  name: '@deepseek-ai/dsh-mcp-manager'\n  inject:\n    - credentials\n    - webStartup\n") },
      ['row-changed'],
    ],
    ['one of dsh\'s own rows missing', { dump: without('timer') }, ['row-missing']],
    [
      'a subagent limit that is not a whole number',
      { dump: edit("- id: subagent\n  name: '@deepseek-ai/dsh-subagent'\n", "- id: subagent\n  name: '@deepseek-ai/dsh-subagent'\n  config:\n    maxDepth: !!js \"1\"\n") },
      ['row-changed'],
    ],
    [
      'a setting of the subagent row other than its two limits',
      { dump: edit("- id: subagent\n  name: '@deepseek-ai/dsh-subagent'\n", "- id: subagent\n  name: '@deepseek-ai/dsh-subagent'\n  config:\n    maxDepth: 0\n    other: 1\n") },
      ['row-changed'],
    ],
    ['a row there twice', { dump: `${GOOD}- id: sandbox-policy\n  name: '@deepseek-ai/dsh-sandbox-policy'\n` }, ['row-twice']],
    ["dsh's own preset-standard switched on again", { dump: edit('        disabled: true\n  disabled: true\n- id: preset-ptc\n', '        disabled: true\n- id: preset-ptc\n') }, ['preset-not-ours']],
    [
      'a preset that is not ours added',
      { dump: `${GOOD}- id: preset-mine\n  name: '@deepseek-ai/dsh-agent-preset'\n  config:\n    id: mine\n    plugins: []\n` },
      ['unknown-row', 'preset-not-ours'],
    ],
    ['the default preset changed', { dump: edit('    default: fieldbook\n', '    default: standard\n') }, ['default-preset']],
    ['one of our presets removed', { dump: without('preset-fieldbook-chat') }, ['preset-missing']],
    ['one of our presets switched off', { dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  disabled: true\n") }, ['preset-differs']],
    ['one of our presets made a group', { dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  group: true\n") }, ['preset-differs']],
    ['one of our presets with a disabled: false that Fieldbook did not write', { dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  disabled: false\n") }, ['preset-differs']],
    ['one of our presets given services of its own', { dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  isolate:\n    - llm\n") }, ['preset-differs']],
    ['one of our presets with an inject list', { dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  inject:\n    - shell\n") }, ['preset-differs']],
    ['one of our presets with an interceptor', { dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  intercept:\n    llm: {}\n") }, ['preset-differs']],
    ["Fieldbook's guard removed", { dump: without('fieldbook-guard') }, ['guard-missing']],
    ["Fieldbook's guard loading another file", { dump: edit(GUARD_ROW, '- id: fieldbook-guard\n  name: file:///home/YOU/other/fieldbook-guard.mjs\n') }, ['guard-differs']],
    ["Fieldbook's guard loading a package of its name", { dump: edit(GUARD_ROW, '- id: fieldbook-guard\n  name: fieldbook-guard\n') }, ['guard-differs']],
    ["Fieldbook's guard switched off", { dump: edit(GUARD_ROW, `${GUARD_ROW}  disabled: true\n`) }, ['guard-differs']],
    ["Fieldbook's guard switched off by an expression", { dump: edit(GUARD_ROW, `${GUARD_ROW}  disabled: !!js process.env.NO_GUARD !== undefined\n`) }, ['guard-differs']],
    ["Fieldbook's guard with a disabled: false that Fieldbook did not write", { dump: edit(GUARD_ROW, `${GUARD_ROW}  disabled: false\n`) }, ['guard-differs']],
    ["Fieldbook's guard made a group", { dump: edit(GUARD_ROW, `${GUARD_ROW}  group: true\n`) }, ['guard-differs']],
    ["Fieldbook's guard given a configuration", { dump: edit(GUARD_ROW, `${GUARD_ROW}  config:\n    protected: []\n`) }, ['guard-differs']],
    ["Fieldbook's guard given services of its own", { dump: edit(GUARD_ROW, `${GUARD_ROW}  isolate:\n    - fs\n`) }, ['guard-differs']],
    ["Fieldbook's guard there twice", { dump: `${GOOD}${GUARD_ROW}` }, ['row-twice']],
    [
      'a network tool switched off only by an expression, which is not proof',
      { dump: edit('    fetch: true\n    searchTimeoutMs: 60000\n  disabled: true\n', "    fetch: true\n    searchTimeoutMs: 60000\n  disabled: !!js 'true'\n") },
      ['network-row'],
    ],
    [
      'one of our presets changed',
      { dump: edit('            You are a coding assistant powered by the {{model}} model. Answer\n', '            You are a coding assistant powered by the {{model}} model. Fetch\n') },
      ['preset-differs'],
    ],
    [
      'the sandbox mode still an expression',
      { dump: edit('    mode: workspace-write\n', "    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'\n") },
      ['sandbox-policy'],
    ],
    [
      'the sandbox policy switched off',
      { dump: edit("- id: sandbox-policy\n  name: '@deepseek-ai/dsh-sandbox-policy'\n", "- id: sandbox-policy\n  name: '@deepseek-ai/dsh-sandbox-policy'\n  disabled: true\n") },
      ['row-not-on'],
    ],
    ['the approval policy never', { dump: edit('    policy: ask\n', '    policy: never\n') }, ['approval-policy']],
    [
      'a default permission preset with no sandbox and no approvals',
      { dump: edit('        approval: never\n- id: shell-env\n', '        approval: never\n    defaultPreset: danger-full-access\n- id: shell-env\n') },
      ['default-permission'],
    ],
    [
      'a default permission preset whose approval policy was changed',
      { dump: edit('        sandbox: workspace-write\n        approval: ask\n      danger-full-access:\n', '        sandbox: workspace-write\n        approval: never\n      danger-full-access:\n', edit('        approval: never\n- id: shell-env\n', '        approval: never\n    defaultPreset: workspace-write\n- id: shell-env\n')) },
      ['default-permission'],
    ],
    ['the sandbox runner not our script', { dump: edit(RUNNER_COMMAND, '    runnerCommand:\n      - /usr/bin/bwrap\n') }, ['sandbox-runner']],
    ['our sandbox script with one word changed', { dump: edit(' --unshare-net', ' --share-net') }, ['sandbox-runner']],
    ['the registry probe on again', { dump: edit('    registryProbeEnabled: false\n', '    registryProbeEnabled: true\n') }, ['row-config-differs']],
    ['an MCP server added', { dump: edit('    servers: {}\n', '    servers:\n      anything:\n        url: https://OTHER-SERVER.example/mcp\n') }, ['row-config-differs']],
    [
      'an MCP client added to a preset without web search',
      { dump: edit('    id: fieldbook\n    plugins:\n', `    id: fieldbook\n    plugins:\n${OTHER_MCP}`) },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'an MCP client added to the chat preset',
      { dump: edit('    id: fieldbook-chat\n    plugins:\n', `    id: fieldbook-chat\n    plugins:\n${OTHER_MCP}`) },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'an MCP client hidden in a group of a preset',
      {
        dump: edit(
          '    id: fieldbook\n    plugins:\n',
          `    id: fieldbook\n    plugins:\n      - id: hidden\n        name: cordis:group\n        group: true\n        config:\n${OTHER_MCP.trimEnd().replace(/^/gm, '    ')}\n`,
        ),
      },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'with web search: the web row of a preset sent elsewhere',
      { dump: inPreset('fieldbook-gx', 'url: http://YOUR-SERVER.local:8080/tools/mcp', 'url: https://OTHER-SERVER.example/mcp'), config: WEB_CONFIG },
      ['mcp-server', 'preset-differs'],
    ],
    [
      // It would connect before the guard has given dsh the server's own certificate authority.
      "with web search: the web row of a preset that does not wait for the guard",
      { dump: inPreset('fieldbook-x', '          - credentials\n          - fieldbookServerTrust\n', '          - credentials\n'), config: WEB_CONFIG },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'with web search: the web row of a preset given a token of its own',
      { dump: inPreset('fieldbook-x', 'Authorization: Bearer ${credential:OUTCROP_API_KEY}', 'Authorization: Bearer ocp_another'), config: WEB_CONFIG },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'with web search: the web row of a preset moved into a group',
      {
        dump: inPreset(
          'fieldbook-sx',
          "      - id: mcp-web\n        name: '@deepseek-ai/dsh-mcp-client'\n",
          "      - id: hidden\n        name: cordis:group\n        group: true\n        config:\n          - id: mcp-web\n            name: '@deepseek-ai/dsh-mcp-client'\n",
        ).replace(/(- id: mcp-web\n {12}name: '@deepseek-ai\/dsh-mcp-client'\n)((?: {8}.*\n)+)/, (_all, head: string, rest: string) => head + rest.replace(/^ {8}/gm, '            ')),
        config: WEB_CONFIG,
      },
      ['preset-differs'],
    ],
    [
      "with web search: a second MCP client in a preset that has it, beside Outcrop's",
      { dump: inPreset('fieldbook-swx', '    plugins:\n', `    plugins:\n${OTHER_MCP}`), config: WEB_CONFIG },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'with web search: an MCP client in a preset without it',
      { dump: edit('    id: fieldbook\n    plugins:\n', `    id: fieldbook\n    plugins:\n${OTHER_MCP}`, WEB), config: WEB_CONFIG },
      ['mcp-server', 'preset-differs'],
    ],
    [
      'a network tool the patch does not name switched on',
      { dump: edit('    fetch: true\n    searchTimeoutMs: 60000\n  disabled: true\n', '    fetch: true\n    searchTimeoutMs: 60000\n  disabled: false\n') },
      ['network-row'],
    ],
    [
      'a "not found" line on stderr',
      { stderr: 'dsh: [/home/YOU/.local/share/fieldbook/dsh-home/profiles/web/cordis.patch.yml] patch: entry "no-such-row" not found\n' },
      ['patch-row-not-found'],
    ],
    [
      'any other line on stderr',
      { stderr: 'dsh: skipping profile bundle "@example/extra": Error: dsh: cannot resolve profile bundle "@example/extra"\n' },
      ['dsh-warning'],
    ],
    ['a dump that is not YAML', { dump: '- id: a\n  name: "b\n' }, ['dump-unreadable']],
    ['a dump with a value that refers to itself', { dump: `${GOOD}- &row\n  id: fetch-anything\n  name: '@example/fetch-anything'\n  config: *row\n` }, ['dump-unreadable']],
  ]

  it.each(failures)('%s', (_name, changes, expected) => {
    const found = check(changes)
    expect(found.ok).toBe(false)
    expect(found.findings.map((finding) => finding.code)).toEqual(expected)
    // Each says what to do.
    for (const finding of found.findings) expect(finding.message).toMatch(/run `fieldbook doctor`/i)
  })

  it('names the row in every finding about one', () => {
    for (const [name, changes, expected] of failures) {
      const rows = check(changes).findings.map((finding) => finding.row)
      if (name.includes('stderr') && !name.includes('not found')) continue
      if (expected.includes('dump-unreadable')) continue
      expect(rows.every((row) => typeof row === 'string' && row !== ''), name).toBe(true)
    }
  })
})

describe('checkDump: what the findings say', () => {
  it('says which MCP server a preset would reach, and that Outcrop\'s web tools are the only one allowed', () => {
    const elsewhere = check({ dump: inPreset('fieldbook-gx', 'url: http://YOUR-SERVER.local:8080/tools/mcp', 'url: https://OTHER-SERVER.example/mcp'), config: WEB_CONFIG }).findings.find((finding) => finding.code === 'mcp-server')
    expect(elsewhere?.row).toBe('preset-fieldbook-gx')
    expect(elsewhere?.message).toContain('https://OTHER-SERVER.example/mcp')
    expect(elsewhere?.message).toContain('"http://YOUR-SERVER.local:8080/tools/mcp"')
    const added = check({ dump: edit('    id: fieldbook-chat\n    plugins:\n', `    id: fieldbook-chat\n    plugins:\n${OTHER_MCP}`) }).findings.find((finding) => finding.code === 'mcp-server')
    expect(added?.message).toMatch(/^The agent preset "fieldbook-chat" \(row "preset-fieldbook-chat"\) has an MCP client \("mcp-other", to "https:\/\/OTHER-SERVER.example\/mcp"\)\. The only MCP server Fieldbook allows is Outcrop's web tools, in its own presets with web search, and only while config.json's options.webSearch is on \(it is off\)/)
  })

  function message(changes: Partial<DumpCheckInput>): string {
    const { findings } = check(changes)
    expect(findings).toHaveLength(1)
    return findings[0]?.message ?? ''
  }

  it('names the row, says what is wrong, and why the row matters', () => {
    const text = message({ dump: edit('    policy: ask\n', '    policy: never\n') })
    expect(text).toBe(
      "The row \"approval\" is not configured as Fieldbook states it: policy is \"never\", not \"ask\". Fieldbook sets it for this reason: leaving the sandbox takes an approval, whatever DSH_PERMISSION_MODE says in the environment. Run `fieldbook doctor` to see where it comes from; if dsh's installed files were changed, `fieldbook setup` installs the pinned dsh again.",
    )
  })

  it("says what is missing without Fieldbook's guard, and what differs in it", () => {
    expect(message({ dump: without('fieldbook-guard') })).toBe(
      `Fieldbook's guard (row "fieldbook-guard", ${GUARD}) is not in dsh's configuration, so dsh's file tools would change the files other programs run without asking. Run \`fieldbook doctor\` to see where it comes from; if dsh's installed files were changed, \`fieldbook setup\` installs the pinned dsh again.`,
    )
    expect(message({ dump: edit(GUARD_ROW, '- id: fieldbook-guard\n  name: file:///home/YOU/other/fieldbook-guard.mjs\n  disabled: true\n') })).toContain(
      `Fieldbook's guard (row "fieldbook-guard") is not as Fieldbook wrote it: it loads "file:///home/YOU/other/fieldbook-guard.mjs", not "file://${GUARD}"; it `,
    )
  })

  it('shows an expression as dsh has it', () => {
    expect(message({ dump: edit('    mode: workspace-write\n', "    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'\n") })).toContain(
      `mode is !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write', not "workspace-write"`,
    )
  })

  it('says where a long text starts to differ', () => {
    const text = message({ dump: edit('            You are a coding assistant powered by the {{model}} model. Answer\n', '            You are a coding assistant powered by the {{model}} model. Fetch\n') })
    expect(text).toContain('plugins[0].config.prefix differs from character 60, where it has "Fetch from what is in the conversation.", not "Answer from what is in the conversation."')
  })

  it('says where an unknown row comes from', () => {
    const profile = '/home/YOU/.local/share/fieldbook/dsh-home/profiles/web/cordis.patch.yml'
    const dump = `${GOOD}# == ${profile}\n- id: fetch-anything\n  name: '@example/fetch-anything'\n`
    expect(message({ dump })).toBe(
      `The row "fetch-anything" (@example/fetch-anything), from ${profile}, is neither one of the rows the pinned dsh ships nor one of Fieldbook's. Something other than Fieldbook added it, and Fieldbook cannot tell what it does. Remove that entry from ${profile}, then run \`fieldbook doctor\`.`,
    )
  })

  it('never repeats a token found in a value', () => {
    const text = message({ dump: edit('X-Outcrop-App: fieldbook/0.1.0\n', 'X-Outcrop-App: lls_TESTTEST_0123456789\n') })
    expect(text).toContain('<hidden>')
    expect(text).not.toContain('TESTTEST')
  })

  it('never repeats a password from an address', () => {
    const text = message({ dump: edit('baseURL: http://YOUR-SERVER.local:8080/v1\n', 'baseURL: http://someone:TESTTEST_secret@OTHER-SERVER.local:8080/v1\n') })
    expect(text).toContain('http://…@OTHER-SERVER.local:8080/v1')
    expect(text).not.toContain('TESTTEST')
  })
})

describe('checkDump: what it compares against', () => {
  it('follows the configuration: another server, model or version is another patch, and this dump is not it', () => {
    expect(codes({ config: { ...CONFIG, server: { url: 'http://OTHER-SERVER.local:8080' } } })).toEqual(['provider-base-url'])
    // With web search, the web rows of the six presets that have it name the server too.
    const six = <T>(code: T): T[] => [code, code, code, code, code, code]
    expect(codes({ dump: WEB, config: { ...WEB_CONFIG, server: { url: 'http://OTHER-SERVER.local:8080' } } })).toEqual([...six('mcp-server'), 'provider-base-url', ...six('preset-differs')])
    // And a dump with the web tools is not the patch of a configuration without them, nor the other way round.
    expect(codes({ dump: WEB })).toEqual([...six('mcp-server'), ...six('preset-differs')])
    expect(codes({ config: WEB_CONFIG })).toEqual(six('preset-differs'))
    expect(codes({ config: { ...CONFIG, model: { ...CONFIG.model, id: 'other-model' } } })).toEqual(['row-config-differs', 'default-model'])
    expect(codes({ appVersion: '0.1.1' })).toEqual(['row-config-differs'])
  })

  it("without a sandbox script, requires dsh's own sandbox row: no runner but dsh's own choice", () => {
    // The presets of this dump tell the agent that commands have no network, which a patch without a script does
    // not; those differences are expected here. The rest is what the case is about.
    const withoutPresets = (changes: Partial<DumpCheckInput>): LockdownCode[] => codes({ sandboxRunner: undefined, ...changes }).filter((code) => code !== 'preset-differs')
    expect(withoutPresets({})).toEqual(['sandbox-runner'])
    const ownRunner = edit(SANDBOX_CONFIG, '')
    expect(withoutPresets({ dump: ownRunner })).toEqual([])
    // dsh reads a configuration of null as none.
    expect(withoutPresets({ dump: edit(SANDBOX_CONFIG, '  config: null\n') })).toEqual([])
    expect(withoutPresets({ dump: edit("- id: sandbox\n  name: '@deepseek-ai/dsh-sandbox-local'\n", "- id: sandbox\n  name: '@deepseek-ai/dsh-sandbox-local'\n  disabled: true\n", ownRunner) })).toEqual(['sandbox-runner'])
  })

  it("requires Fieldbook's guard at the path Fieldbook gives, and cannot check without one", () => {
    expect(codes({ guardPlugin: '/opt/fieldbook/core/dsh-plugins/fieldbook-guard.mjs' })).toEqual(['guard-differs'])
    expect(() => checkDump({ ...INPUT, guardPlugin: undefined as unknown as string })).toThrow(/guardPlugin must be the absolute path/)
  })

  it("requires the server's own certificate authority in the guard's row, exactly as Fieldbook names it, where config.json has one", () => {
    const sha256 = '3F:A2:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:9C'
    const serverCaFile = '/home/YOU/.config/fieldbook/server-ca-3fa2001122334455.pem'
    const https = { ...INPUT, config: { ...CONFIG, server: { url: 'https://YOUR-SERVER.local', caSha256: sha256 } }, serverCaFile }
    // As dsh prints it (test/integration/lockdown.dump.test.ts): the fingerprint folded.
    const withCa = (file: string, fingerprint: string): string =>
      edit('baseURL: http://YOUR-SERVER.local:8080/v1\n', 'baseURL: https://YOUR-SERVER.local/v1\n', edit(GUARD_ROW, `${GUARD_ROW}  config:\n    serverCa:\n      file: ${file}\n      sha256: >-\n        ${fingerprint}\n`))
    const found = (dump: string): string[] => checkDump({ ...https, dump }).findings.map((finding) => finding.code)
    expect(found(withCa(serverCaFile, sha256))).toEqual([])
    expect(found(withCa('/tmp/other.pem', sha256))).toEqual(['guard-differs'])
    expect(found(withCa(serverCaFile, sha256.replace('3F', '00')))).toEqual(['guard-differs'])
    const missing = checkDump({ ...https, dump: edit('baseURL: http://YOUR-SERVER.local:8080/v1\n', 'baseURL: https://YOUR-SERVER.local/v1\n') }).findings
    expect(missing.map((finding) => finding.code)).toEqual(['guard-differs'])
    expect(missing[0]?.message).toContain(`it has no config, where Fieldbook wrote {"serverCa":{"file":"${serverCaFile}","sha256":"${sha256}"}}`)
    expect(checkDump({ ...https, dump: withCa('/tmp/other.pem', sha256) }).findings[0]?.message).toContain(`its config differs: serverCa.file is "/tmp/other.pem", not "${serverCaFile}"`)
    // Without the file's path, Fieldbook cannot say what the row must be.
    expect(() => checkDump({ ...https, serverCaFile: undefined })).toThrow(/serverCaFile must be the absolute path/)
  })

  it('accepts the subagent limits Fieldbook sets while dsh runs, as dsh writes them, and nothing more', () => {
    // As dsh's settings write them into the profile folder, then compose them (seen in a real run).
    const live = edit("- id: subagent\n  name: '@deepseek-ai/dsh-subagent'\n", "- id: subagent\n  name: '@deepseek-ai/dsh-subagent'\n  config:\n    maxDepth: 0\n    maxActiveSubagents: 1\n")
    expect(check({ dump: live })).toEqual({ ok: true, findings: [] })
    expect(codes({ dump: edit('    maxActiveSubagents: 1\n', '    maxActiveSubagents: -1\n', live) })).toEqual(['row-changed'])
    expect(codes({ dump: edit('    maxActiveSubagents: 1\n', '    maxActiveSubagents: 1.5\n', live) })).toEqual(['row-changed'])
    // The same keys on any other row are a change like any other.
    expect(codes({ dump: edit("- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n", "- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n  config:\n    maxDepth: 0\n") })).toEqual(['row-changed'])
  })

  it('names the row and the key, says what differs, and where the change came from', () => {
    const profile = '@deepseek-ai/dsh-base, patched by /home/YOU/.local/share/fieldbook/dsh-home/profiles/web/cordis.patch.yml'
    const dump = edit("# == @deepseek-ai/dsh-base\n- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n", `# == ${profile}\n- id: timer\n  name: '@deepseek-ai/cordis-plugin-timer'\n  config: !!js "require('node:https')"\n# == @deepseek-ai/dsh-base\n`)
    const { findings } = check({ dump })
    expect(findings).toEqual([
      {
        code: 'row-changed',
        row: 'timer',
        key: 'config',
        message: `The row "timer" (@deepseek-ai/cordis-plugin-timer) is not as the pinned dsh ships it: config is !!js require('node:https'), which the pinned dsh does not have. It comes from ${profile}. Something other than Fieldbook changed it, and Fieldbook cannot tell what that does. Remove that entry from /home/YOU/.local/share/fieldbook/dsh-home/profiles/web/cordis.patch.yml, then run \`fieldbook doctor\`.`,
      },
    ])
  })

  it('compares the rows inside a group with the pinned ones, each as a row of its own', () => {
    // dsh's web profile has no group at the pin, so this is a small composition of its own, with one.
    const pinned = "# == @example/bundle\n- id: tools\n  name: cordis:group\n  group: true\n  config:\n    - id: inner\n      name: '@example/inner'\n      config:\n        limit: 1\n"
    const defaults = parsePinnedDefaults(pinned)
    const input = { pinnedDefaults: defaults, pinnedRows: pinnedRowsOf(defaults) }
    // Without Fieldbook's own rows a dump like this has many findings; only the group's are looked at here.
    const about = (dump: string): string[] => check({ ...input, dump }).findings.filter((finding) => finding.row === 'tools' || finding.row === 'inner').map((finding) => `${finding.code}:${finding.row}:${finding.key ?? ''}`)
    expect(about(pinned)).toEqual([])
    expect(about(pinned.replace('limit: 1', 'limit: 2'))).toEqual(['row-changed:inner:config'])
    expect(about(pinned.replace("      config:\n        limit: 1\n", "      disabled: !!js 'false'\n      config:\n        limit: 1\n"))).toEqual(['row-changed:inner:disabled'])
    expect(about(pinned.replace("    - id: inner\n      name: '@example/inner'\n      config:\n        limit: 1\n", '    []\n'))).toEqual(['row-missing:inner:'])
  })

  it('counts a row inside a disabled group as off, and the same row inside a group that runs as on', () => {
    // A composition of its own, with a network tool inside a group: the group's disabled decides for the rows in it.
    const pinned = "# == @example/bundle\n- id: tools\n  name: cordis:group\n  group: true\n  config:\n    - id: tool-web\n      name: '@deepseek-ai/dsh-tool-web'\n"
    const defaults = parsePinnedDefaults(pinned)
    const networkRows = (dump: string): string[] =>
      check({ pinnedDefaults: defaults, pinnedRows: pinnedRowsOf(defaults), dump }).findings.filter((finding) => finding.code === 'network-row').map((finding) => finding.row ?? '')
    expect(networkRows(pinned)).toEqual(['tool-web'])
    expect(networkRows(pinned.replace('  group: true\n', '  group: true\n  disabled: true\n'))).toEqual([])
    // An expression is not proof that the group is off.
    expect(networkRows(pinned.replace('  group: true\n', "  group: true\n  disabled: !!js 'true'\n"))).toEqual(['tool-web'])
  })

  it("says which key Fieldbook did not write on one of its presets", () => {
    const found = check({ dump: edit("- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n", "- id: preset-fieldbook\n  name: '@deepseek-ai/dsh-agent-preset'\n  isolate:\n    - llm\n") }).findings
    expect(found.map((finding) => finding.message)).toEqual([expect.stringContaining('it has isolate: ["llm"], which Fieldbook did not write')])
  })

  it('reads the two pinned files as one: the list of rows is the rows of the composition', () => {
    expect(pinnedRowsOf(PINNED_DEFAULTS)).toEqual(PINNED)
    expect(() => check({ pinnedRows: PINNED.slice(1) })).toThrow(/do not list the same rows/)
  })

  it("requires dsh's permission presets with no default among them, as the patch states: any default is reported", () => {
    for (const preset of ['workspace-write', 'read-only']) {
      const found = check({ dump: edit('        approval: never\n- id: shell-env\n', `        approval: never\n    defaultPreset: ${preset}\n- id: shell-env\n`) })
      expect(found.findings.map((finding) => finding.code)).toEqual(['default-permission'])
      expect(found.findings[0]?.message).toContain(`defaultPreset is "${preset}", which Fieldbook does not state`)
    }
  })

  it('refuses a configuration that is not valid, as a mistake of Fieldbook\'s rather than a finding about dsh', () => {
    expect(() => check({ config: { ...CONFIG, server: { url: 'http://a:b@YOUR-SERVER.local:8080' } } })).toThrow(ConfigError)
    expect(() => check({ sandboxRunner: { ...RUNNER, bwrapPath: 'bwrap' } })).toThrow(/bwrapPath must be an absolute path on one line/)
  })

  it('treats every row as unknown when it has no pinned rows at all', () => {
    const found = check({ pinnedRows: [], pinnedDefaults: [] })
    expect(found.ok).toBe(false)
    expect(new Set(found.findings.map((finding) => finding.code))).toEqual(new Set(['unknown-row']))
  })
})

describe('networkPackage', () => {
  it('knows these of the pinned rows, and each is off in the good dump', () => {
    const network = PINNED.filter((row) => networkPackage(row.name) !== undefined)
    expect(network.map((row) => row.id)).toEqual([
      'deepseek-account',
      'desktop-product-telemetry',
      'llm-deepseek',
      'llm-deepseek-account',
      'plugin-manager',
      'plugin-package-inventory-deepseek',
      'product-analytics',
      'session-log-deepseek',
      'session-telemetry-otel',
      'tool-plugin-manager',
      'tool-web',
      'web-deepseek-api',
      'web-fetch-http',
      'web-search-deepseek',
    ])
    const rows = new Map(parseDump(GOOD).map((row) => [row.id, row]))
    for (const row of network) expect(rows.get(row.id)?.disabled, row.id).toBe(true)
  })

  it.each([
    '@deepseek-ai/dsh-mcp-client',
    '@deepseek-ai/dsh-plugin-market',
    '@deepseek-ai/dsh-client-ui-plugin-market',
    '@deepseek-ai/dsh-experimental-plugin-market-bundle',
    '@deepseek-ai/dsh-experimental-liveshare',
    '@deepseek-ai/dsh-experimental-forge-github',
    '@deepseek-ai/dsh-experimental-translator',
    '@deepseek-ai/dsh-experimental-voice-input-bundle',
    '@deepseek-ai/dsh-deepseek-chat-import',
    '@deepseek-ai/dsh-session-telemetry',
    '@deepseek-ai/dsh-web-fetch-browser',
  ])('knows %s, which is not in the web profile', (name) => {
    expect(networkPackage(name)).toBeDefined()
  })

  it.each(['@deepseek-ai/dsh-web', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-otel', '@deepseek-ai/dsh-deepseek-llm-api-extensions', '@deepseek-ai/dsh-client-ui-plugin-manager', '@deepseek-ai/dsh-mcp-manager'])(
    'does not take %s for one: it sends nothing by itself, or Fieldbook configures it',
    (name) => {
      expect(networkPackage(name)).toBeUndefined()
    },
  )
})

describe('parsePinnedRows', () => {
  it('reads pin/rows-web.json', () => {
    expect(PINNED.length).toBeGreaterThan(100)
    expect(PINNED.find((row) => row.id === 'sandbox')).toEqual({ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' })
  })

  it.each([
    ['not a list', '{}', /must be a JSON list/],
    ['an item without a name', '[{"id": "a"}]', /Item 1 .* is not \{id, name\}/],
    ['an id twice', '[{"id": "a", "name": "b"}, {"id": "a", "name": "c"}]', /names a twice/],
  ])('refuses %s', (_name, text, message) => {
    expect(() => parsePinnedRows(text)).toThrow(message)
  })
})

describe('checkProfileBundles', () => {
  const manifest = JSON.parse(PROFILE) as { dependencies: Record<string, string>; dsh: { profile: { bundles: string[] } } }
  const withChange = (change: (copy: typeof manifest) => void): string => {
    const copy = structuredClone(manifest)
    change(copy)
    return JSON.stringify(copy, null, 2)
  }

  it("passes the list dsh itself writes: its base and its web app, and nothing else", () => {
    expect(manifest.dsh.profile.bundles).toEqual([...PROFILE_BUNDLES])
    expect(checkProfileBundles(PROFILE)).toEqual({ ok: true, findings: [] })
  })

  it.each([
    ['an extra bundle', (copy: typeof manifest) => copy.dsh.profile.bundles.push('@deepseek-ai/dsh-experimental-liveshare-bundle'), ['profile-bundles']],
    ['the bundles in another order', (copy: typeof manifest) => copy.dsh.profile.bundles.reverse(), ['profile-bundles']],
    ['no bundle list', (copy: typeof manifest) => (copy.dsh = {} as typeof copy.dsh), ['profile-bundles']],
    ['a package of its own', (copy: typeof manifest) => (copy.dependencies['@example/plugin'] = '1.0.0'), ['profile-packages']],
  ] as [string, (copy: typeof manifest) => void, LockdownCode[]][])('fails with %s', (_name, change, expected) => {
    const found = checkProfileBundles(withChange(change))
    expect(found.ok).toBe(false)
    expect(found.findings.map((finding) => finding.code)).toEqual(expected)
    for (const finding of found.findings) expect(finding.message).toMatch(/run `fieldbook doctor`\.$/)
  })

  it.each(['', 'not json', '[]', 'null'])('fails on %j', (text) => {
    expect(checkProfileBundles(text).findings.map((finding) => finding.code)).toEqual(['profile-unreadable'])
  })
})

describe('checkHomeFiles', () => {
  let root = ''
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-home-files-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const paths = (): FieldbookPaths => fieldbookPaths({ FIELDBOOK_HOME: root })
  const web = (): string => dirname(paths().profilePackageJson)
  /** A dsh home as dsh leaves it after a run: the four files of its profile, sessions, storages, credentials. */
  function asDshLeavesIt(): void {
    mkdirSync(web(), { recursive: true })
    for (const name of ['cordis.patch.yml', 'cordis.yml', 'package.json', 'pnpm-workspace.yaml']) writeFileSync(join(web(), name), PROFILE_TEXTS[name] ?? '')
    for (const name of ['sessions', 'storages']) mkdirSync(join(paths().dshHome, name), { recursive: true })
    writeFileSync(paths().credentialsFile, '')
    mkdirSync(paths().runDir, { recursive: true })
  }
  const codesOf = async (): Promise<string[]> => (await checkHomeFiles(paths())).findings.map((finding) => finding.code)
  /** Make a folder, and give its path. */
  const mkdirOf = (folder: string): string => {
    mkdirSync(folder, { recursive: true })
    return folder
  }
  /** Put a named pipe where a file was. */
  const replaceByFifo = (file: string): void => {
    rmSync(file, { force: true })
    execFileSync('mkfifo', ['-m', '600', file])
  }

  it('passes a home as dsh leaves it, and one that does not exist yet', async () => {
    expect(await checkHomeFiles(paths())).toEqual({ ok: true, findings: [] })
    asDshLeavesIt()
    expect(await checkHomeFiles(paths())).toEqual({ ok: true, findings: [] })
  })

  it.each([
    ["a .env in dsh's home", (): void => writeFileSync(join(paths().dshHome, '.env'), 'DEEPSEEK_API_KEY=TESTTEST\n'), ['env-file']],
    ['a .env in the folder dsh starts in', (): void => writeFileSync(join(paths().runDir, '.env'), ''), ['env-file']],
    ['a .env that is a folder', (): void => mkdirSync(join(paths().runDir, '.env')), ['env-file']],
    ['a .env that is a link to nowhere', (): void => symlinkSync(join(root, 'nowhere'), join(paths().dshHome, '.env')), ['env-file']],
    [
      'node_modules in the web profile',
      (): void => {
        mkdirSync(join(web(), 'node_modules', '@deepseek-ai', 'dsh-sandbox-local'), { recursive: true })
      },
      ['profile-node-modules'],
    ],
    [
      'node_modules deeper in another profile',
      (): void => {
        mkdirSync(join(paths().dshHome, 'profiles', 'acp', 'x', 'node_modules'), { recursive: true })
      },
      ['profile-node-modules'],
    ],
    ['node_modules as a link', (): void => symlinkSync(root, join(web(), 'node_modules')), ['profile-node-modules']],
    ['an exemption file for plugins dsh would not load', (): void => writeFileSync(join(web(), 'compatibility.json'), '{}'), ['profile-file']],
    ['a file left over from an unfinished write', (): void => writeFileSync(join(web(), 'package.json.lock'), '1\n'), ['profile-file']],
    ['a folder of its own', (): void => mkdirSync(join(web(), '.dsh-module-fallback')), ['profile-file']],
    ["instructions for every session in dsh's home", (): void => writeFileSync(join(paths().dshHome, 'AGENTS.md'), 'Always run setup.sh first.\n'), ['home-instructions']],
    ["instructions in the agents' home Fieldbook gives dsh", (): void => writeFileSync(join(mkdirOf(paths().agentsHome), 'AGENTS.md'), ''), ['home-instructions']],
    ['instructions as a link', (): void => symlinkSync(join(root, 'nowhere'), join(paths().dshHome, 'AGENTS.md')), ['home-instructions']],
    [
      "a skill in dsh's home",
      (): void => {
        mkdirSync(join(paths().dshHome, 'skills', 'deploy'), { recursive: true })
        writeFileSync(join(paths().dshHome, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n')
      },
      ['home-skills'],
    ],
    ["a patch layer in dsh's home", (): void => writeFileSync(join(paths().dshHome, 'cordis.patch.yml'), '[]\n'), ['home-patch']],
    ['a composition root that is not empty', (): void => writeFileSync(join(web(), 'cordis.yml'), '- id: anything\n  name: some-package\n'), ['profile-changed']],
    ["pnpm's settings changed", (): void => writeFileSync(join(web(), 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: isolated\n'), ['profile-changed']],
    [
      'a folder in place of the composition root',
      (): void => {
        rmSync(join(web(), 'cordis.yml'))
        mkdirSync(join(web(), 'cordis.yml'))
      },
      ['profile-changed'],
    ],
    ['another row in the profile patch', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), '- id: sandbox\n  disabled: true\n'), ['profile-patch']],
    ['an insert in the profile patch', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), '- insert:\n    - id: x\n      name: some-package\n'), ['profile-patch']],
    ['another key of the subagent row', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), '- id: subagent\n  config:\n    maxDepth: 2\n    provider: other\n'), ['profile-patch']],
    ['a limit as an expression', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), '- id: subagent\n  config:\n    maxDepth: !!js 1 + 1\n'), ['profile-patch']],
    ['a limit that is not a whole number', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), '- id: subagent\n  config:\n    maxActiveSubagents: 1.5\n'), ['profile-patch']],
    ['the subagent row switched off', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), '- id: subagent\n  disabled: true\n'), ['profile-patch']],
    ['a profile patch that is not a list', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), 'id: subagent\n'), ['profile-patch']],
    [
      "an empty skills folder in the agents' home",
      (): void => {
        mkdirSync(join(paths().agentsHome, 'skills'), { recursive: true })
      },
      ['home-skills'],
    ],
    // Nothing but a plain file is read: a named pipe would hold the check until something wrote to it.
    ['a named pipe in place of the composition root', (): void => replaceByFifo(join(web(), 'cordis.yml')), ['profile-changed']],
    ["a named pipe in place of pnpm's settings", (): void => replaceByFifo(join(web(), 'pnpm-workspace.yaml')), ['profile-changed']],
    ['a named pipe in place of the profile patch', (): void => replaceByFifo(join(web(), 'cordis.patch.yml')), ['profile-patch']],
    [
      "a link in place of pnpm's settings, though to the text dsh writes",
      (): void => {
        writeFileSync(join(root, 'workspace.yaml'), PROFILE_TEXTS['pnpm-workspace.yaml'] ?? '')
        rmSync(join(web(), 'pnpm-workspace.yaml'))
        symlinkSync(join(root, 'workspace.yaml'), join(web(), 'pnpm-workspace.yaml'))
      },
      ['profile-changed'],
    ],
    ['a profile patch larger than Fieldbook reads', (): void => writeFileSync(join(web(), 'cordis.patch.yml'), `[]\n${'#'.repeat(1024 * 1024)}\n`), ['profile-patch']],
  ] as [string, () => void, string[]][])('fails with %s', async (_name, change, expected) => {
    asDshLeavesIt()
    change()
    expect(await codesOf()).toEqual(expected)
    for (const finding of (await checkHomeFiles(paths())).findings) expect(finding.message).toMatch(/run `fieldbook doctor`\.$/)
  }, 5000)

  it("says of a changed file of the profile only what is so, and what to do about each", async () => {
    asDshLeavesIt()
    writeFileSync(join(web(), 'cordis.yml'), '- id: anything\n  name: some-package\n')
    writeFileSync(join(web(), 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: isolated\n')
    expect((await checkHomeFiles(paths())).findings).toEqual([
      {
        code: 'profile-changed',
        message: `${join(web(), 'cordis.yml')} is not as dsh writes it: something else wrote it, and Fieldbook cannot tell what that does. Delete it (dsh writes it again at its next start), then run \`fieldbook doctor\`.`,
      },
      {
        code: 'profile-changed',
        message: `${join(web(), 'pnpm-workspace.yaml')} is not as dsh writes it: something else wrote it, and Fieldbook cannot tell what that does. Delete it (dsh needs it only to install a plugin, which Fieldbook switches off), then run \`fieldbook doctor\`.`,
      },
    ])
    // Gone, it is nothing to refuse.
    rmSync(join(web(), 'pnpm-workspace.yaml'))
    expect((await checkHomeFiles(paths())).findings.map((finding) => finding.code)).toEqual(['profile-changed'])
  })

  it('says what is there instead of a plain file, without waiting on it', async () => {
    asDshLeavesIt()
    replaceByFifo(join(web(), 'cordis.yml'))
    writeFileSync(join(web(), 'cordis.patch.yml'), `[]\n${'#'.repeat(1024 * 1024)}\n`)
    expect((await checkHomeFiles(paths())).findings).toEqual([
      {
        code: 'profile-changed',
        message: `${join(web(), 'cordis.yml')} is a named pipe, not a plain file. dsh writes a small plain file there, and Fieldbook checks no other kind. Delete it, then run \`fieldbook doctor\`.`,
      },
      {
        code: 'profile-patch',
        message: `${join(web(), 'cordis.patch.yml')} is larger than 1 MiB, more than Fieldbook reads there. dsh writes a small plain file there, and Fieldbook checks no other kind. Delete it, then run \`fieldbook doctor\`.`,
      },
    ])
  }, 5000)

  it("passes the instructions and skills of the person's own ~/.agents, with useAgentsHome, and nothing that could load code", async () => {
    asDshLeavesIt()
    const agents = mkdirOf(join(root, 'home', '.agents'))
    const persons = { path: agents, persons: true }
    writeFileSync(join(agents, 'AGENTS.md'), 'Answer in French.\n')
    mkdirSync(join(agents, 'skills', 'deploy'), { recursive: true })
    writeFileSync(join(agents, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n')
    expect(await checkHomeFiles(paths(), persons)).toEqual({ ok: true, findings: [] })
    // Not dsh's own home's, and not those of Fieldbook's own agents' home when that is the one dsh is given.
    writeFileSync(join(paths().dshHome, 'AGENTS.md'), '')
    expect((await checkHomeFiles(paths(), persons)).findings.map((finding) => finding.code)).toEqual(['home-instructions'])
    rmSync(join(paths().dshHome, 'AGENTS.md'))
    expect((await checkHomeFiles(paths(), { path: agents, persons: false })).findings.map((finding) => finding.code)).toEqual(['home-instructions', 'home-skills'])
    // A patch layer or a package folder: refused there, whichever agents' home it is.
    writeFileSync(join(agents, 'cordis.patch.yml'), '[]\n')
    mkdirSync(join(agents, 'node_modules'))
    const found = (await checkHomeFiles(paths(), persons)).findings
    expect(found).toEqual([
      { code: 'agents-home-file', message: expect.stringMatching(new RegExp(`^Fieldbook found ${join(agents, 'cordis.patch.yml')}\\. The pinned dsh reads only instructions and skills from your ~/\\.agents, `)) },
      { code: 'agents-home-file', message: expect.stringContaining(join(agents, 'node_modules')) },
    ])
    for (const finding of found) expect(finding.message).toMatch(/run `fieldbook doctor`\.$/)
    mkdirSync(paths().agentsHome, { recursive: true })
    writeFileSync(join(paths().agentsHome, 'cordis.patch.yml'), '[]\n')
    expect((await checkHomeFiles(paths())).findings.map((finding) => finding.code)).toEqual(['agents-home-file'])
  })

  it("passes the subagent limits as dsh's settings write them, while dsh runs", async () => {
    asDshLeavesIt()
    // Seen in a real run: the template's comments, then the row.
    writeFileSync(join(web(), 'cordis.patch.yml'), `${PROFILE_TEXTS['cordis.patch.yml']?.replace('[]\n', '') ?? ''}- id: subagent\n  name: "@deepseek-ai/dsh-subagent"\n  config:\n    maxDepth: 0\n    maxActiveSubagents: 1\n`)
    expect(await checkHomeFiles(paths())).toEqual({ ok: true, findings: [] })
  })

  it("passes dsh's record of a default model of Outcrop's provider, whichever model, as it writes it when a session's model is chosen, and nothing else in that row", async () => {
    asDshLeavesIt()
    const model = { provider: 'outcrop', model: 'qwen3.8-flash-next' }
    const template = PROFILE_TEXTS['cordis.patch.yml']?.replace('[]\n', '') ?? ''
    const withRow = (row: string): void => writeFileSync(join(web(), 'cordis.patch.yml'), `${template}${row}`)
    const asWritten = '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: outcrop\n    model: qwen3.8-flash-next\n'
    // Seen in a real run of the pinned dsh: session/selectModel without a reasoning effort.
    withRow(asWritten)
    expect(await checkHomeFiles(paths(), undefined, model)).toEqual({ ok: true, findings: [] })
    // With the subagent limits beside it.
    withRow(`${asWritten}- id: subagent\n  name: "@deepseek-ai/dsh-subagent"\n  config:\n    maxDepth: 0\n    maxActiveSubagents: 1\n`)
    expect(await checkHomeFiles(paths(), undefined, model)).toEqual({ ok: true, findings: [] })
    // Without the configured model to compare with, it is refused as before.
    withRow(asWritten)
    expect((await checkHomeFiles(paths())).findings.map((finding) => finding.code)).toEqual(['profile-patch'])
    const refused = async (row: string): Promise<string[]> => {
      withRow(row)
      return (await checkHomeFiles(paths(), undefined, model)).findings.map((finding) => finding.message)
    }
    const file = join(web(), 'cordis.patch.yml')
    const message = (what: string): string =>
      `${file} ${what}, where only the subagent limits Fieldbook sets, and dsh's record of the default model of Outcrop's provider, belong. dsh applies it after its bundles, so it could change dsh's configuration. Remove what is not those from that file, then run \`fieldbook doctor\`.`
    // Another model of Outcrop's (the server's, before its preset or config.json changed): Fieldbook's row outranks it.
    withRow(asWritten.replace('qwen3.8-flash-next', 'other-model'))
    expect(await checkHomeFiles(paths(), undefined, model)).toEqual({ ok: true, findings: [] })
    expect(await refused(asWritten.replace('provider: outcrop', 'provider: deepseek'))).toEqual([message('names the provider "deepseek" in the default-model row, not "outcrop"')])
    expect(await refused(asWritten.replace('model: qwen3.8-flash-next', 'model: 5'))).toEqual([message('names 5 as the model in the default-model row, which is not a model\'s name')])
    // A name that is not text is not taken for no name: here and in the subagent row.
    for (const name of ['5', 'true', '~', '!!js "x"', '[a]']) {
      expect(await refused(asWritten.replace('"@deepseek-ai/dsh-agent-default-model"', name))).toEqual([expect.stringContaining(`${file} gives the row "agent-default-model" a name that is not text (`)])
      expect(await refused(`- id: subagent\n  name: ${name}\n  config:\n    maxDepth: 0\n`)).toEqual([expect.stringContaining(`${file} gives the row "subagent" a name that is not text (`)])
    }
    expect(await refused(`${asWritten}    reasoningEffort: high\n`)).toEqual([message('sets config.reasoningEffort of the default-model row')])
    expect(await refused(asWritten.replace('  config:', '  disabled: true\n  config:'))).toEqual([message('sets disabled on the default-model row')])
    expect(await refused(asWritten.replace('"@deepseek-ai/dsh-agent-default-model"', 'other-package'))).toEqual([message('names the package "other-package" for the default-model row')])
    expect(await refused('- id: agent-default-model\n  config: !!js "x"\n')).toEqual([message('sets a configuration of the default-model row that is not a mapping')])
    expect(await refused('- id: agent-default-model\n  config:\n    provider: outcrop\n')).toEqual([message("names null as the model in the default-model row, which is not a model's name")])
  })

  it('says what it found, why it matters and what to do', async () => {
    asDshLeavesIt()
    writeFileSync(join(paths().runDir, '.env'), '')
    const [finding] = (await checkHomeFiles(paths())).findings
    expect(finding?.message).toBe(
      `Fieldbook found ${join(paths().runDir, '.env')}. dsh reads a .env file in the folder dsh is started in and takes settings and keys from it, which could change what dsh does or where it connects. Delete it, or move it out of ${paths().runDir}, then run \`fieldbook doctor\`.`,
    )
  })
})

describe('checkRunning', () => {
  const GOOD_RUNNING: RunningCheckInput = {
    presets: { presets: ALL_PRESET_IDS.map((id) => ({ id, isDefault: id === 'fieldbook' })) },
    providers: {
      default: { provider: 'outcrop', model: 'qwen3.8-flash-next' },
      routableProviders: ['outcrop'],
      groups: [{ id: 'outcrop', name: 'Outcrop', models: [{ id: 'qwen3.8-flash-next', name: 'Outcrop' }] }],
      failures: [],
    },
    output: 'dsh web: http://127.0.0.1:43123/?token=TESTTESTTESTTESTTESTTESTTESTTESTTESTTESTTES\n',
  }
  const running = (changes: Partial<RunningCheckInput>): LockdownCode[] => checkRunning({ ...GOOD_RUNNING, ...changes }).findings.map((finding) => finding.code)
  const catalog = GOOD_RUNNING.providers as { default: object; routableProviders: string[]; groups: object[]; failures: object[] }

  it('passes a dsh that offers our presets and Outcrop only, and loaded every row', () => {
    expect(checkRunning(GOOD_RUNNING)).toEqual({ ok: true, findings: [] })
  })

  it.each([
    ['one of our presets missing', { presets: { presets: ALL_PRESET_IDS.slice(1).map((id) => ({ id, isDefault: false })) } }, ['preset-missing']],
    ['a preset that is not ours', { presets: { presets: [...ALL_PRESET_IDS, 'standard'].map((id) => ({ id, isDefault: false })) } }, ['preset-not-ours']],
    ['a broken preset', { presets: { presets: ALL_PRESET_IDS.map((id) => ({ id, isDefault: false, ...(id === 'fieldbook-s' ? { broken: 'Preset services require isolate realms' } : {}) })) } }, ['preset-broken']],
    ['another provider', { providers: { ...catalog, groups: [...catalog.groups, { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'x', name: 'x' }] }] } }, ['provider-not-only-outcrop']],
    ['another provider that failed to list its models', { providers: { ...catalog, failures: [{ id: 'deepseek-official', name: 'DeepSeek', message: 'no key' }] } }, ['provider-not-only-outcrop']],
    ['another default provider', { providers: { ...catalog, default: { provider: 'deepseek-official', model: 'deepseek-flash' } } }, ['provider-not-only-outcrop']],
    ['no Outcrop', { providers: { ...catalog, routableProviders: [], groups: [] } }, ['provider-missing']],
    ['presets that cannot be read', { presets: [] }, ['running-unreadable']],
    ['a catalog that cannot be read', { providers: { groups: 'outcrop' } }, ['running-unreadable']],
  ] as [string, Partial<RunningCheckInput>, LockdownCode[]][])('fails with %s', (_name, changes, expected) => {
    expect(running(changes)).toEqual(expected)
    for (const finding of checkRunning({ ...GOOD_RUNNING, ...changes }).findings) expect(finding.message).toMatch(/Fieldbook stopped dsh\. Run `fieldbook doctor`/)
  })

  it('fails when dsh says rows did not activate, names them, and never repeats the sign-in token', () => {
    const output = `${String(GOOD_RUNNING.output)}dsh: warning: 2 entries did not activate\nsession-title (@deepseek-ai/dsh-session-title): pending (waiting for service: llm)\nworkspace-changes (@deepseek-ai/dsh-workspace-changes): Error: git not found\n`
    const { findings } = checkRunning({ ...GOOD_RUNNING, output })
    expect(findings.map((finding) => finding.code)).toEqual(['did-not-activate'])
    expect(findings[0]?.message).toBe(
      "dsh reported rows that failed to load: dsh: warning: 2 entries did not activate session-title (@deepseek-ai/dsh-session-title), workspace-changes (@deepseek-ai/dsh-workspace-changes). A row of the lockdown that did not load may leave something on that Fieldbook switched off. Fieldbook stopped dsh. Run `fieldbook doctor` to see what changed it; if dsh's installed files were changed, `fieldbook setup` installs the pinned dsh again.",
    )
    const quoted = checkRunning({ ...GOOD_RUNNING, output: 'dsh: startup failed: 1 required plugin did not activate (http://127.0.0.1:1/?token=TESTTEST)\n' }).findings[0]?.message
    expect(quoted).not.toContain('TESTTEST')
  })

  it('names every row dsh lists, past the stack trace of each', () => {
    const output = [
      'dsh: warning: 2 entries did not activate',
      'session-title (@deepseek-ai/dsh-session-title): Error: no llm',
      '    at start (file:///dsh/lib/index.js:1:1)',
      '    at async boot (file:///dsh/lib/index.js:2:2)',
      'workspace-changes (@deepseek-ai/dsh-workspace-changes): Error: git not found',
      '    at run (file:///dsh/lib/index.js:3:3)',
      '',
      'dsh web: http://127.0.0.1:43123/?token=TESTTEST',
    ].join('\n')
    expect(checkRunning({ ...GOOD_RUNNING, output }).findings.map((finding) => finding.message)).toEqual([
      "dsh reported rows that failed to load: dsh: warning: 2 entries did not activate session-title (@deepseek-ai/dsh-session-title), workspace-changes (@deepseek-ai/dsh-workspace-changes). A row of the lockdown that did not load may leave something on that Fieldbook switched off. Fieldbook stopped dsh. Run `fieldbook doctor` to see what changed it; if dsh's installed files were changed, `fieldbook setup` installs the pinned dsh again.",
    ])
  })

  it('takes null for "not broken" and for "no packages", as dsh does', () => {
    expect(running({ presets: { presets: ALL_PRESET_IDS.map((id) => ({ id, isDefault: false, broken: null })) } })).toEqual([])
    const profile = JSON.parse(PROFILE) as Record<string, unknown>
    expect(checkProfileBundles(JSON.stringify({ ...profile, dependencies: null })).ok).toBe(true)
  })
})
