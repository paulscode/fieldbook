// The lockdown check against the pinned dsh itself. For every combination of the options, the patch Fieldbook
// generates is given to the real `dsh web --patch FILE --dump-config`, which starts nothing and connects to nothing,
// and what dsh prints must pass the check. The fixture the unit tests use must still be what dsh prints.
//
// Needs FIELDBOOK_DSH_ROOT: the folder the pinned dsh is installed in (`npm ci` of pin/). Skipped without it.
// dsh runs with a throwaway home, and in an empty folder (FIELDBOOK_DSH_RUN_DIR, or a new one), never in this
// repository: it reads a `.env` in the folder it starts in. FIELDBOOK_UPDATE_FIXTURE=1 writes the fixtures again.
import { spawnSync } from 'node:child_process'
import type { SpawnSyncReturns } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defaultConfig } from '../../src/config.ts'
import type { FieldbookConfig } from '../../src/config.ts'
import { parseDump } from '../../src/dump.ts'
import { checkDump, checkProfileBundles, parsePinnedDefaults, parsePinnedRows, pinnedRowsOf } from '../../src/lockdown.ts'
import { optionalModulesOf } from '../../src/modules.ts'
import { generatePatch } from '../../src/patch.ts'
import type { PatchOptions } from '../../src/rows.ts'
import { FIXTURE_GUARD, FIXTURE_PROXY_RUNNER, FIXTURE_RUNNER, FIXTURE_SEATBELT_PROXY_RUNNER, FIXTURE_SEATBELT_RUNNER } from '../fixtures/runner.ts'

const ROOT = process.env['FIELDBOOK_DSH_ROOT'] ?? ''
const DSH = join(ROOT, 'node_modules', '.bin', 'dsh')
const SKIPPED = ROOT === '' ? 'FIELDBOOK_DSH_ROOT is not set' : existsSync(DSH) ? undefined : `there is no dsh in ${ROOT}`

const FIXTURE = fileURLToPath(new URL('../fixtures/dump-good.yml', import.meta.url))
/** The same with config.json's webSearch on: the presets with web search carry Outcrop's web tools. */
const FIXTURE_WEB = fileURLToPath(new URL('../fixtures/dump-web.yml', import.meta.url))
const PROFILE_FIXTURE = fileURLToPath(new URL('../fixtures/profile-web-package.json', import.meta.url))
/** The other files dsh writes into a new profile, which checkHomeFiles compares with what dsh writes. */
const PROFILE_FILE_FIXTURES: readonly [name: string, fixture: string][] = ['cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml'].map((name) => [
  name,
  fileURLToPath(new URL(`../fixtures/profile-web-${name}`, import.meta.url)),
])
const PINNED = parsePinnedRows(readFileSync(new URL('../../../pin/rows-web.json', import.meta.url), 'utf8'))
const PINNED_DEFAULTS_TEXT = readFileSync(new URL('../../../pin/dump-default-web.yml', import.meta.url), 'utf8')
const PINNED_DEFAULTS = parsePinnedDefaults(PINNED_DEFAULTS_TEXT)
const APP_VERSION = '0.1.0'
const RUNNER = FIXTURE_RUNNER
const GUARD = FIXTURE_GUARD
/** Where the patch is on a person's computer; the fixture names it so, wherever the test wrote it. */
const PATCH_AS_INSTALLED = '/home/YOU/.config/fieldbook/dsh.patch.yml'

interface Dump {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  /** Where the patch was written: dsh names it in its comments. */
  readonly patchFile: string
  /** The profile list dsh wrote into its throwaway home. */
  readonly profile: string
  /** The other files of that profile, by name. */
  readonly profileFiles: Readonly<Record<string, string>>
}

describe.skipIf(SKIPPED !== undefined)(`the lockdown check against the pinned dsh${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let scratch = ''
  let count = 0

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'fieldbook-dump-'))
  })
  afterAll(() => {
    if (scratch !== '') rmSync(scratch, { recursive: true, force: true })
  })

  /**
   * Write a patch and ask the pinned dsh for the configuration it would start with, in a new throwaway home. With
   * `profilePatch`, that text is first put in the home's profile folder, as dsh's settings or another program would.
   */
  function dump(patch: string, profilePatch?: string): Dump {
    count += 1
    const folder = join(scratch, String(count))
    for (const sub of ['home', 'agents', 'run']) mkdirSync(join(folder, sub), { recursive: true })
    const patchFile = join(folder, 'dsh.patch.yml')
    writeFileSync(patchFile, patch)
    const run = (args: readonly string[]): SpawnSyncReturns<string> => {
      const result = spawnSync(process.execPath, [DSH, 'web', ...args], {
        cwd: process.env['FIELDBOOK_DSH_RUN_DIR'] ?? join(folder, 'run'),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
        // Nothing of this process's environment but the path: no DSH_* variable, no key, no proxy.
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: folder,
          ...(process.env['TMPDIR'] === undefined ? {} : { TMPDIR: process.env['TMPDIR'] }),
          DSH_HOME: join(folder, 'home'),
          DSH_AGENTS_HOME: join(folder, 'agents'),
          DSH_TELEMETRY_MODE: 'DISABLED',
          DSH_TELEMETRY_DISABLED: '1',
        },
      })
      if (result.error !== undefined) throw result.error
      return result
    }
    if (profilePatch !== undefined) {
      // dsh makes the profile folder on its first run; the patch goes in after that.
      run(['--dump-default-config'])
      writeFileSync(join(folder, 'home', 'profiles', 'web', 'cordis.patch.yml'), profilePatch)
    }
    const result = run(patch === '' ? ['--dump-default-config'] : ['--patch', patchFile, '--dump-config'])
    const web = join(folder, 'home', 'profiles', 'web')
    const textOf = (name: string): string => (existsSync(join(web, name)) ? readFileSync(join(web, name), 'utf8') : '')
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      patchFile,
      profile: textOf('package.json'),
      profileFiles: Object.fromEntries(PROFILE_FILE_FIXTURES.map(([name]) => [name, textOf(name)])),
    }
  }

  // "Off": the setting the fixture was made with.
  const base: FieldbookConfig = { ...defaultConfig('YOUR-SERVER.local'), options: { commandsNetwork: 'ask', useAgentsHome: false } }
  const combinations: [name: string, config: FieldbookConfig, options: PatchOptions][] = []
  for (const commandsNetwork of ['ask', 'allow', 'per-site', 'every-site'] as const) {
    const proxied = commandsNetwork === 'per-site' || commandsNetwork === 'every-site'
    for (const runner of [proxied ? FIXTURE_PROXY_RUNNER : RUNNER, undefined]) {
      for (const images of [true, false]) {
        for (const url of ['http://YOUR-SERVER.local:8080', 'https://YOUR-SERVER.local']) {
          for (const useAgentsHome of [false, true]) {
            for (const webSearch of [false, true]) {
              const name = `network ${commandsNetwork}, ${runner === undefined ? 'no sandbox script' : 'the sandbox script'}, images ${images ? 'on' : 'off'}, ${url}, ~/.agents ${useAgentsHome ? 'used' : 'not used'}, web search ${webSearch ? 'on' : 'off'}`
              const config: FieldbookConfig = { ...base, server: { url }, model: { ...base.model, images }, options: { commandsNetwork, useAgentsHome, webSearch } }
              combinations.push([name, config, { appVersion: APP_VERSION, sandboxRunner: runner, guardPlugin: GUARD }])
            }
          }
        }
      }
    }
  }

  // macOS's sandbox script, with each setting: the same rows, its own script.
  for (const commandsNetwork of ['ask', 'allow', 'per-site', 'every-site'] as const) {
    const runner = commandsNetwork === 'per-site' || commandsNetwork === 'every-site' ? FIXTURE_SEATBELT_PROXY_RUNNER : FIXTURE_SEATBELT_RUNNER
    combinations.push([`network ${commandsNetwork}, the macOS sandbox script`, { ...base, options: { commandsNetwork, useAgentsHome: false } }, { appVersion: APP_VERSION, sandboxRunner: runner, guardPlugin: GUARD }])
  }

  it.each(combinations)('%s: dsh takes the patch without a warning, and the check passes', (_name, config, options) => {
    const result = dump(generatePatch(config, options))
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(checkDump({ dump: result.stdout, stderr: result.stderr, config, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, ...options })).toEqual({ ok: true, findings: [] })
    expect(checkProfileBundles(result.profile)).toEqual({ ok: true, findings: [] })
  })

  it("still prints exactly the pinned default composition, whose rows are the pinned list's", () => {
    const result = dump('')
    expect(result).toMatchObject({ status: 0, stderr: '' })
    expect(result.stdout).toBe(PINNED_DEFAULTS_TEXT)
    expect(pinnedRowsOf(parsePinnedDefaults(result.stdout))).toEqual(PINNED)
  })

  it('finds what another layer changed in a row the patch does not state, as dsh composes it', () => {
    // As dsh's settings would write it into the profile folder, or another program: an expression dsh would run,
    // and a setting of one of dsh's own rows changed.
    const profilePatch = "- id: timer\n  config: !!js \"require('node:https')\"\n- id: session-title\n  config:\n    fallbackMaxWords: 50\n"
    const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }), profilePatch)
    expect(result).toMatchObject({ status: 0, stderr: '' })
    const found = checkDump({ dump: result.stdout, stderr: result.stderr, config: base, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })
    expect(found.findings.map((finding) => `${finding.code}:${finding.row}:${finding.key}`)).toEqual(['row-changed:timer:config', 'row-changed:session-title:config'])
    expect(found.findings[0]?.message).toContain('profiles/web/cordis.patch.yml')
  })

  it("finds Fieldbook's guard missing, and the profile folder's patch cannot reach it", () => {
    const checked = (patch: string, profilePatch?: string): string[] => {
      const result = dump(patch, profilePatch)
      expect(result.status).toBe(0)
      return checkDump({ dump: result.stdout, stderr: result.stderr, config: base, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }).findings.map((finding) => finding.code)
    }
    // A patch with its guard row taken out (every patch Fieldbook makes has it).
    const patch = generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })
    const guardRow = `- insert:\n    - id: fieldbook-guard\n      name: "${GUARD}"\n`
    expect(patch).toContain(guardRow)
    expect(checked(patch.replace(guardRow, ''))).toEqual(['guard-missing'])
    // dsh applies the patch in its profile folder before Fieldbook's, when the guard is not there yet: the row it
    // names is not found, dsh says so, and the check fails on that. The guard itself stays as Fieldbook wrote it.
    expect(checked(patch, '- id: fieldbook-guard\n  disabled: true\n')).toEqual(['patch-row-not-found'])
  })

  it('accepts the subagent limits as dsh writes them while it runs, and nothing else in that row', () => {
    const limits = '- id: subagent\n  name: "@deepseek-ai/dsh-subagent"\n  config:\n    maxDepth: 0\n    maxActiveSubagents: 1\n'
    const check = (profilePatch: string): string[] => {
      const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }), profilePatch)
      return checkDump({ dump: result.stdout, stderr: result.stderr, config: base, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }).findings.map((finding) => finding.code)
    }
    expect(check(limits)).toEqual([])
    expect(check(`${limits}    other: true\n`)).toEqual(['row-changed'])
  })

  it("composes Fieldbook's default model whatever model dsh's record of the default model names in the profile's patch", () => {
    for (const model of [base.model.id, 'another-model-of-the-server', 'qwen3:0.6b']) {
      const record = `- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: outcrop\n    model: ${JSON.stringify(model)}\n`
      const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }), record)
      expect(result).toMatchObject({ status: 0 })
      const found = checkDump({ dump: result.stdout, stderr: result.stderr, config: base, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })
      expect(found, model).toEqual({ ok: true, findings: [] })
      // The composed row is Fieldbook's: config.json's model.
      expect(result.stdout).toContain(`- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config:\n    provider: outcrop\n    model: ${base.model.id}\n`)
      expect(result.stdout).not.toContain('another-model-of-the-server')
    }
  })

  it('still prints exactly the fixture the unit tests use, and writes exactly the profile list they use', () => {
    const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }))
    expect(result.status).toBe(0)
    const printed = result.stdout.split(result.patchFile).join(PATCH_AS_INSTALLED)
    const web = dump(generatePatch({ ...base, options: { ...base.options, webSearch: true } }, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }))
    const printedWeb = web.stdout.split(web.patchFile).join(PATCH_AS_INSTALLED)
    if (process.env['FIELDBOOK_UPDATE_FIXTURE'] === '1') {
      writeFileSync(FIXTURE, printed)
      writeFileSync(FIXTURE_WEB, printedWeb)
      writeFileSync(PROFILE_FIXTURE, result.profile)
      for (const [name, fixture] of PROFILE_FILE_FIXTURES) writeFileSync(fixture, result.profileFiles[name] ?? '')
    }
    expect(printed).toBe(readFileSync(FIXTURE, 'utf8'))
    expect(printedWeb).toBe(readFileSync(FIXTURE_WEB, 'utf8'))
    expect(result.profile).toBe(readFileSync(PROFILE_FIXTURE, 'utf8'))
    for (const [name, fixture] of PROFILE_FILE_FIXTURES) expect(result.profileFiles[name], name).toBe(readFileSync(fixture, 'utf8'))
  })

  it('lists in pin/optional-modules.json exactly the modules the pinned install asks for and leaves out', () => {
    const listed: unknown = JSON.parse(readFileSync(new URL('../../../pin/optional-modules.json', import.meta.url), 'utf8'))
    expect(optionalModulesOf(ROOT)).toEqual(listed)
  })

  it("states the permission presets exactly as dsh's own bundle has them: dsh does not count the row as changed", () => {
    const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }))
    const permission = parseDump(result.stdout).filter((row) => row.id === 'permission')
    expect(permission.map((row) => row.origin)).toEqual(['@deepseek-ai/dsh-base'])
  })

  it("composes the web tools' one MCP server into each preset with web search, at the configured server, and refuses any other MCP server", () => {
    const web = { ...base, options: { ...base.options, webSearch: true } }
    // Off, no preset has an MCP client at all.
    expect(dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })).stdout).not.toContain('dsh-mcp-client')
    const patch = generatePatch(web, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })
    const good = dump(patch)
    const input = { stderr: '', config: web, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD }
    expect(checkDump({ ...input, dump: good.stdout, stderr: good.stderr })).toEqual({ ok: true, findings: [] })
    // As dsh composes it: one MCP client in each of the six presets with web search, to the server's /tools/mcp.
    const urls = good.stdout.match(/^ {10}url: .*$/gm) ?? []
    expect(urls).toEqual(Array(6).fill('          url: http://YOUR-SERVER.local:8080/tools/mcp'))
    const other = "- id: mcp-other\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: other\n    transport: streamable-http\n    url: https://OTHER-SERVER.example/mcp\n"
    // An MCP client as a row of its own, put in the profile's patch layer as another program could.
    const row = dump(patch, `- insert:\n${other.replace(/^/gm, '    ').replace(/^ {4}- /, '    - ')}`)
    expect(checkDump({ ...input, dump: row.stdout, stderr: row.stderr }).findings.map((finding) => [finding.code, finding.row])).toEqual(
      expect.arrayContaining([
        ['unknown-row', 'mcp-other'],
        ['network-row', 'mcp-other'],
      ]),
    )
    // A preset of its own that carries one.
    const preset = `- insert:\n    - id: preset-other\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: other\n        plugins:\n${other.replace(/^/gm, '          ')}`
    const offered = dump(patch, preset)
    const codes = checkDump({ ...input, dump: offered.stdout, stderr: offered.stderr }).findings.map((finding) => [finding.code, finding.row])
    expect(codes).toEqual(expect.arrayContaining([['mcp-server', 'preset-other'], ['preset-not-ours', 'preset-other']]))
    // dsh's MCP manager given a server: Fieldbook's patch, which comes last, keeps it to none.
    const managed = dump(patch, "- id: mcp-manager\n  config:\n    servers:\n      other:\n        transport: streamable-http\n        url: https://OTHER-SERVER.example/mcp\n")
    expect(checkDump({ ...input, dump: managed.stdout, stderr: managed.stderr }).findings.map((finding) => finding.code)).not.toContain('row-config-differs')
    expect(managed.stdout).toContain("- id: mcp-manager\n  name: '@deepseek-ai/dsh-mcp-manager'\n  inject:\n    - credentials\n  config:\n    servers: {}\n")
  })

  it("gives the guard the server's own certificate authority by its row, as written, and refuses a row that names another", () => {
    const sha256 = '3F:A2:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:9C'
    const serverCaFile = '/home/YOU/.config/fieldbook/server-ca-3fa2001122334455.pem'
    const config = { ...base, server: { url: 'https://YOUR-SERVER.local', caSha256: sha256 } }
    const options = { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD, serverCaFile }
    const input = { stderr: '', config, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, ...options }
    const good = dump(generatePatch(config, options))
    expect(good.status).toBe(0)
    // As dsh prints it: the fingerprint, being long, folded.
    const row = `- id: fieldbook-guard\n  name: file://${GUARD}\n  config:\n    serverCa:\n      file: ${serverCaFile}\n      sha256: >-\n        ${sha256}\n`
    expect(good.stdout).toContain(row)
    expect(checkDump({ ...input, dump: good.stdout, stderr: good.stderr })).toEqual({ ok: true, findings: [] })
    const codes = (printed: string): string[] => checkDump({ ...input, dump: printed }).findings.map((finding) => finding.code)
    expect(codes(good.stdout.replace(row, row.replace(serverCaFile, '/tmp/other.pem')))).toEqual(['guard-differs'])
    expect(codes(good.stdout.replace(row, row.replace(`        ${sha256}`, `        ${sha256.replace('3F', '00')}`)))).toEqual(['guard-differs'])
    expect(codes(good.stdout.replace(row, `- id: fieldbook-guard\n  name: file://${GUARD}\n`))).toEqual(['guard-differs'])
    // A dump without the authority, for a config.json that names one.
    expect(codes(dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })).stdout)).toContain('guard-differs')
  })

  it('says so when a patch names a row dsh does not have, in the words the check looks for', () => {
    // The one failure that needs dsh itself: its warning, which goes to stderr while dsh carries on.
    const result = dump(`${generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })}- id: no-such-row\n  disabled: true\n`)
    expect(result.status).toBe(0)
    const found = checkDump({ dump: result.stdout, stderr: result.stderr, config: base, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner: RUNNER, guardPlugin: GUARD })
    expect(found.findings.map((finding) => [finding.code, finding.row])).toEqual([['patch-row-not-found', 'no-such-row']])
  })
})
