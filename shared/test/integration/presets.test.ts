// The part of the presets' specification that lives in the pinned dsh: the plan-mode text Fieldbook copies, the names
// and order of the plugins it takes from dsh's own presets, and the licence of that text.
//
// Needs FIELDBOOK_DSH_ROOT: the folder the pinned dsh is installed in (`npm ci` of pin/). Skipped without it.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { ALL_PRESET_IDS, PLAN_MODE_SECTION, presetPlugins } from '../../src/presets.ts'
import type { PluginRow } from '../../src/presets.ts'

const ASK = { commandsAskForNetwork: true, gitReadOnly: true, webServer: 'http://ai-server.local:8080' }

/** Rows of Fieldbook's presets that dsh's standard preset does not have: dsh composes them elsewhere, or not at all. */
const OURS_ONLY = new Set(['tool-working-directory', 'mcp-web'])
const DSH_ROOT = process.env['FIELDBOOK_DSH_ROOT']
const STANDARD = DSH_ROOT === undefined ? '' : join(DSH_ROOT, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml')
const SKIPPED = DSH_ROOT === undefined || DSH_ROOT === '' ? 'FIELDBOOK_DSH_ROOT is not set' : existsSync(STANDARD) ? undefined : `there is no dsh-web-app in ${DSH_ROOT}`

/** Every row of a preset, with the rows inside its groups, in order. */
function flat(rows: readonly PluginRow[]): PluginRow[] {
  return rows.flatMap((row) => (row['group'] === true ? [row, ...flat(row['config'] as PluginRow[])] : [row]))
}

/** dsh's tag for an expression; the text is all these tests need of it. */
const EXPRESSION = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => `!!js ${source}` }

describe.skipIf(SKIPPED !== undefined)(`the presets against the pinned dsh${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  function standardRows(): PluginRow[] {
    const patches = parse(readFileSync(STANDARD, 'utf8'), { customTags: [EXPRESSION] }) as [{ insert: [{ config: { plugins: PluginRow[] } }] }]
    return flat(patches[0].insert[0].config.plugins)
  }

  it("copies dsh's plan-mode text word for word", () => {
    const planMode = standardRows().find((candidate) => candidate.id === 'plan-mode')
    expect((planMode?.['config'] as { section: string }).section).toBe(PLAN_MODE_SECTION)
  })

  it('carries the licence of the package that text comes from, word for word, in THIRD_PARTY_NOTICES.md', () => {
    const notices = readFileSync(new URL('../../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')
    const licence = readFileSync(join(STANDARD, '..', '..', 'LICENSE'), 'utf8')
    expect(notices).toContain(`\`\`\`text\n${licence}\`\`\`\n`)
  })

  it("gives every row the name, and every group the realm, of the same row in dsh's standard preset", () => {
    const standard = new Map(standardRows().map((candidate) => [candidate.id, candidate]))
    for (const ours of flat(presetPlugins('fieldbook-gswx', ASK)).filter((row) => !OURS_ONLY.has(row.id))) {
      const theirs = standard.get(ours.id)
      expect(theirs, ours.id).toBeDefined()
      expect(ours.name, ours.id).toBe(theirs?.name)
      expect(ours['group'], ours.id).toEqual(theirs?.['group'])
      expect(ours['isolate'], ours.id).toEqual(theirs?.['isolate'])
    }
  })

  it("keeps dsh's order", () => {
    const theirs = standardRows().map((candidate) => candidate.id)
    const ours = flat(presetPlugins('fieldbook-gswx', ASK))
      .map((row) => row.id)
      .filter((id) => !OURS_ONLY.has(id))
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
    const minimal = parse(readFileSync(join(STANDARD, '..', 'minimal.patch.yml'), 'utf8'), { customTags: [EXPRESSION] }) as [{ insert: [{ config: { plugins: PluginRow[] } }] }]
    const theirs = minimal[0].insert[0].config.plugins.find((candidate) => candidate.id === 'compaction')
    const ours = presetPlugins('fieldbook-chat', ASK).find((candidate) => candidate.id === 'compaction')
    expect(ours?.['isolate']).toEqual(theirs?.['isolate'])
    expect((ours?.['config'] as PluginRow[]).map(({ id, name }) => ({ id, name }))).toEqual(theirs?.['config'])
  })
})
