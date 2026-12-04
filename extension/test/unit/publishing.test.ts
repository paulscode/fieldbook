// What the Marketplace and Open VSX ask of the manifest, checked before a release rather than by a refused upload: the
// identity (publisher.name), a description, the version, the oldest VS Code, the licence, the repository, a PNG icon of
// 128 by 128, categories and keywords; and that the .vsix carries the icon, the licence and the changelog.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const EXTENSION = fileURLToPath(new URL('../../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(EXTENSION, 'package.json'), 'utf8')) as Record<string, unknown> & {
  readonly icon: string
  readonly scripts: Record<string, string>
  readonly categories: string[]
  readonly keywords: string[]
}
const ignore = readFileSync(join(EXTENSION, '.vscodeignore'), 'utf8')
  .split('\n')
  .filter((line) => line !== '' && !line.startsWith('#'))

/** The categories the Marketplace offers (vsce passes them on as they are; one it does not know is refused there). */
const CATEGORIES = ['AI', 'Azure', 'Chat', 'Data Science', 'Debuggers', 'Education', 'Extension Packs', 'Formatters', 'Keymaps', 'Language Packs', 'Linters', 'Machine Learning', 'Notebooks', 'Other', 'Programming Languages', 'SCM Providers', 'Snippets', 'Testing', 'Themes', 'Visualization']

describe("the extension's manifest, for publishing", () => {
  it('names the extension as the Marketplace and Open VSX know it', () => {
    expect(`${String(manifest['publisher'])}.${String(manifest['name'])}`).toBe('paulscode.fieldbook')
    expect(manifest['displayName']).toBe('Fieldbook')
    expect(typeof manifest['description']).toBe('string')
    expect(String(manifest['description']).length).toBeGreaterThan(20)
    expect(manifest['version']).toMatch(/^\d+\.\d+\.\d+$/)
    expect(manifest['license']).toBe('MIT')
    expect(manifest['repository']).toEqual({ type: 'git', url: 'https://github.com/paulscode/fieldbook' })
    expect(manifest['engines']).toEqual({ vscode: '^1.106.0' })
    expect(manifest['extensionKind']).toEqual(['workspace'])
  })

  it('has categories the Marketplace offers, and keywords within its limit', () => {
    expect(manifest.categories.length).toBeGreaterThan(0)
    expect(manifest.categories.filter((category) => !CATEGORIES.includes(category))).toEqual([])
    expect(manifest.keywords.length).toBeGreaterThan(0)
    expect(manifest.keywords.length).toBeLessThanOrEqual(30)
  })

  it('has an icon the Marketplace takes: a PNG of 128 by 128', () => {
    expect(manifest.icon).toMatch(/\.png$/)
    const png = readFileSync(join(EXTENSION, manifest.icon))
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(png.subarray(12, 16).toString('latin1')).toBe('IHDR')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128])
  })

  it('packs the icon, the licence and the changelog into the .vsix', () => {
    expect(ignore[0]).toBe('**')
    for (const file of [manifest.icon, 'LICENSE', 'README.md', 'package.json', 'dist/CHANGELOG.md']) expect(ignore).toContain(`!${file}`)
    expect(manifest.scripts['package']).toContain('--changelog-path dist/CHANGELOG.md')
    expect(readFileSync(join(EXTENSION, 'build.mjs'), 'utf8')).toContain("copyFileSync(here('../CHANGELOG.md'), here('./dist/CHANGELOG.md'))")
  })

  it("starts its README, the Marketplace's page, with what Fieldbook is rather than how it is built", () => {
    const readme = readFileSync(join(EXTENSION, 'README.md'), 'utf8')
    expect(readme.split('\n')[0]).toBe('# Fieldbook')
    expect(readme.indexOf('## What you need')).toBeLessThan(readme.indexOf('## How the extension works'))
    // vsce makes a relative link absolute with the repository's address, which is private for now.
    expect([...readme.matchAll(/\]\((?!https:\/\/|#)([^)]*)\)/g)].map((found) => found[1])).toEqual([])
  })
})
