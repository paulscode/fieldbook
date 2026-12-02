// The lockdown check against the pinned dsh itself. For every combination of the options, the patch Fieldbook
// generates is given to the real `dsh web --patch FILE --dump-config`, which starts nothing and connects to nothing,
// and what dsh prints must pass the check. The fixture the unit tests use must still be what dsh prints.
//
// Needs FIELDBOOK_DSH_ROOT: the folder the pinned dsh is installed in (`npm ci` of pin/). Skipped without it.
// dsh runs with a throwaway home, and in an empty folder (FIELDBOOK_DSH_RUN_DIR, or a new one), never in this
// repository: it reads a `.env` in the folder it starts in. FIELDBOOK_UPDATE_FIXTURE=1 writes the fixtures again.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defaultConfig } from '../../src/config.ts'
import type { FieldbookConfig } from '../../src/config.ts'
import { parseDump } from '../../src/dump.ts'
import { checkDump, checkProfileBundles, parsePinnedRows } from '../../src/lockdown.ts'
import { generatePatch } from '../../src/patch.ts'
import type { PatchOptions } from '../../src/rows.ts'

const ROOT = process.env['FIELDBOOK_DSH_ROOT'] ?? ''
const DSH = join(ROOT, 'node_modules', '.bin', 'dsh')
const SKIPPED = ROOT === '' ? 'FIELDBOOK_DSH_ROOT is not set' : existsSync(DSH) ? undefined : `there is no dsh in ${ROOT}`

const FIXTURE = fileURLToPath(new URL('../fixtures/dump-good.yml', import.meta.url))
const PROFILE_FIXTURE = fileURLToPath(new URL('../fixtures/profile-web-package.json', import.meta.url))
const PINNED = parsePinnedRows(readFileSync(new URL('../../../pin/rows-web.json', import.meta.url), 'utf8'))
const APP_VERSION = '0.1.0'
const RUNNER = '/home/YOU/.local/share/fieldbook/bin/fieldbook-sandbox'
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

  /** Write a patch and ask the pinned dsh for the configuration it would start with, in a new throwaway home. */
  function dump(patch: string): Dump {
    count += 1
    const folder = join(scratch, String(count))
    for (const sub of ['home', 'agents', 'run']) mkdirSync(join(folder, sub), { recursive: true })
    const patchFile = join(folder, 'dsh.patch.yml')
    writeFileSync(patchFile, patch)
    const result = spawnSync(process.execPath, [DSH, 'web', '--patch', patchFile, '--dump-config'], {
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
    const profileFile = join(folder, 'home', 'profiles', 'web', 'package.json')
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, patchFile, profile: existsSync(profileFile) ? readFileSync(profileFile, 'utf8') : '' }
  }

  const base = defaultConfig('YOUR-SERVER.local')
  const combinations: [name: string, config: FieldbookConfig, options: PatchOptions][] = []
  for (const commandsNetwork of ['ask', 'allow'] as const) {
    for (const runner of [RUNNER, undefined]) {
      for (const images of [true, false]) {
        for (const url of ['http://YOUR-SERVER.local:8080', 'https://YOUR-SERVER.local']) {
          for (const useAgentsHome of [false, true]) {
            const name = `network ${commandsNetwork}, ${runner === undefined ? 'no sandbox script' : 'the sandbox script'}, images ${images ? 'on' : 'off'}, ${url}, ~/.agents ${useAgentsHome ? 'used' : 'not used'}`
            const config: FieldbookConfig = { ...base, server: { url }, model: { ...base.model, images }, options: { commandsNetwork, useAgentsHome } }
            combinations.push([name, config, { appVersion: APP_VERSION, sandboxRunner: runner }])
          }
        }
      }
    }
  }

  it.each(combinations)('%s: dsh takes the patch without a warning, and the check passes', (_name, config, options) => {
    const result = dump(generatePatch(config, options))
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(checkDump({ dump: result.stdout, stderr: result.stderr, config, pinnedRows: PINNED, ...options })).toEqual({ ok: true, findings: [] })
    expect(checkProfileBundles(result.profile)).toEqual({ ok: true, findings: [] })
  })

  it('still prints exactly the fixture the unit tests use, and writes exactly the profile list they use', () => {
    const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER }))
    expect(result.status).toBe(0)
    const printed = result.stdout.split(result.patchFile).join(PATCH_AS_INSTALLED)
    if (process.env['FIELDBOOK_UPDATE_FIXTURE'] === '1') {
      writeFileSync(FIXTURE, printed)
      writeFileSync(PROFILE_FIXTURE, result.profile)
    }
    expect(printed).toBe(readFileSync(FIXTURE, 'utf8'))
    expect(result.profile).toBe(readFileSync(PROFILE_FIXTURE, 'utf8'))
  })

  it("states the permission presets exactly as dsh's own bundle has them: dsh does not count the row as changed", () => {
    const result = dump(generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER }))
    const permission = parseDump(result.stdout).filter((row) => row.id === 'permission')
    expect(permission.map((row) => row.origin)).toEqual(['@deepseek-ai/dsh-base'])
  })

  it('says so when a patch names a row dsh does not have, in the words the check looks for', () => {
    // The one failure that needs dsh itself: its warning, which goes to stderr while dsh carries on.
    const result = dump(`${generatePatch(base, { appVersion: APP_VERSION, sandboxRunner: RUNNER })}- id: no-such-row\n  disabled: true\n`)
    expect(result.status).toBe(0)
    const found = checkDump({ dump: result.stdout, stderr: result.stderr, config: base, pinnedRows: PINNED, appVersion: APP_VERSION, sandboxRunner: RUNNER })
    expect(found.findings.map((finding) => [finding.code, finding.row])).toEqual([['patch-row-not-found', 'no-such-row']])
  })
})
