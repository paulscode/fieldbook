// The .vsix's modes, made 644 or 755 in the zip itself rather than by changing the checkout (scripts/zip-modes.mjs).
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { normaliseZipModes } from '../../scripts/zip-modes.mjs'

const hasZip = spawnSync('zip', ['-v']).status === 0 && spawnSync('zipinfo', ['-h']).status === 0

describe.skipIf(!hasZip)('the modes in a zip', () => {
  const folder = mkdtempSync(join(tmpdir(), 'fieldbook-zip-'))
  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  it('are 644, or 755 where the file runs, and nothing else in the zip changes', () => {
    for (const [name, mode] of [['a.txt', 0o664], ['b.sh', 0o775], ['c.txt', 0o600]] as const) {
      writeFileSync(join(folder, name), name)
      chmodSync(join(folder, name), mode)
    }
    expect(spawnSync('zip', ['-q', '-X', 'z.zip', 'a.txt', 'b.sh', 'c.txt'], { cwd: folder }).status).toBe(0)
    const before = readFileSync(join(folder, 'z.zip'))
    const after = normaliseZipModes(Buffer.from(before))
    expect(after.length).toBe(before.length)
    writeFileSync(join(folder, 'z.zip'), after)
    const listing = spawnSync('zipinfo', [join(folder, 'z.zip')], { encoding: 'utf8' }).stdout
    expect(listing).toMatch(/-rw-r--r-- .* a\.txt/)
    expect(listing).toMatch(/-rwxr-xr-x .* b\.sh/)
    expect(listing).toMatch(/-rw-r--r-- .* c\.txt/)
    expect(spawnSync('unzip', ['-tq', join(folder, 'z.zip')]).status).toBe(0)
  })

  it('refuses what is not a zip', () => {
    expect(() => normaliseZipModes(Buffer.from('not a zip'))).toThrow('not a zip')
  })
})
