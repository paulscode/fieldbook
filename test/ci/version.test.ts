// The version has one source, the root package.json: every copy agrees with it, CHANGELOG.md has an entry for it, and
// scripts/version.mjs --set writes it everywhere the check reads (tried on a copy of the files, not on this tree).
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { changelogDated, changelogHas, changelogSection, setVersion, sourceVersion, versionProblems } from '../../scripts/version.mjs'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const FILES = ['package.json', 'package-lock.json', 'extension/package.json', 'shared/package.json', 'setup/cli/package.json', 'setup/cli/src/context.ts', 'README.md', 'setup/README.md', 'extension/README.md', 'test/vm/README.md', 'CHANGELOG.md']

describe('the version', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fieldbook-version-'))
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  it('is the same in every copy, and CHANGELOG.md has an entry for it', () => {
    expect(versionProblems()).toEqual([])
  })

  it('reads a changelog heading, with or without its date or brackets', () => {
    expect(changelogHas('# Changelog\n\n## 1.2.3 (2027-01-02)\n', '1.2.3')).toBe(true)
    expect(changelogHas('## [1.2.3]\n', '1.2.3')).toBe(true)
    expect(changelogHas('## 1.2.3\n', '1.2.3')).toBe(true)
    expect(changelogHas('## 1.2.30\n', '1.2.3')).toBe(false)
    expect(changelogHas('## 1x2y3\n', '1.2.3')).toBe(false)
    expect(changelogHas('Fixed in 1.2.3\n', '1.2.3')).toBe(false)
  })

  it('asks a release for a dated heading, and a README that no longer says it is not released', () => {
    expect(changelogDated('## 1.2.3 (2027-01-02)\n', '1.2.3')).toBe(true)
    expect(changelogDated('## 1.2.3 (not released yet)\n', '1.2.3')).toBe(false)
    expect(changelogDated('## 1.2.3\n', '1.2.3')).toBe(false)
    // As the repository is now, between releases: fine for npm test, refused for a release.
    expect(versionProblems(REPO, { release: true })).toEqual([
      `CHANGELOG.md's heading for ${sourceVersion()} has no date: "## ${sourceVersion()} (YYYY-MM-DD)".`,
      'extension/README.md still says "not released yet".',
    ])
  })

  it("gives the changelog's entry for a version, for the release's notes", () => {
    const text = '# Changelog\n\n## 1.1.0 (2027-02-01)\n\n- Newer.\n\n## 1.0.0\n\nThe first.\n\n- One.\n'
    expect(changelogSection(text, '1.1.0')).toBe('- Newer.')
    expect(changelogSection(text, '1.0.0')).toBe('The first.\n\n- One.')
    expect(changelogSection(text, '0.9.0')).toBeUndefined()
  })

  it('is written into every copy by --set, and a copy left behind is named', () => {
    for (const file of FILES) cpSync(join(REPO, file), join(scratch, file))
    setVersion('9.8.7', scratch)
    expect(sourceVersion(scratch)).toBe('9.8.7')
    expect(versionProblems(scratch)).toEqual(['CHANGELOG.md has no heading "## 9.8.7".'])
    writeFileSync(join(scratch, 'CHANGELOG.md'), `# Changelog\n\n## 9.8.7 (2027-01-02)\n\n${readFileSync(join(scratch, 'CHANGELOG.md'), 'utf8')}`)
    expect(versionProblems(scratch)).toEqual([])
    const context = join(scratch, 'setup/cli/src/context.ts')
    writeFileSync(context, readFileSync(context, 'utf8').replace("'9.8.7'", "'9.8.6'"))
    expect(versionProblems(scratch)).toEqual(['setup/cli/src/context.ts says 9.8.6, and package.json 9.8.7.'])
    expect(() => setVersion('v1.0', scratch)).toThrow('not a version')
    expect(() => setVersion('1.0.0-rc.1', scratch)).toThrow('not a version')
  })

  it('ships the same licence in the .vsix as in the repository', () => {
    expect(readFileSync(join(REPO, 'extension/LICENSE'), 'utf8')).toBe(readFileSync(join(REPO, 'LICENSE'), 'utf8'))
  })
})
