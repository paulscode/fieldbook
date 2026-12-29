// scripts/compare-trees.mjs, which the pin gate uses to hold Fieldbook's installer to npm ci's tree: it must see every
// kind of difference, not only report none.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error: a script of the repository's, without types
import { compareTrees } from '../../scripts/compare-trees.mjs'

const compare = compareTrees as (a: string, b: string, options?: { modes?: boolean }) => Promise<{ a: number; b: number; differences: string[] }>

let root = ''
const tree = (name: string): string => {
  const at = join(root, name)
  mkdirSync(join(at, 'node_modules', 'x', 'lib'), { recursive: true })
  writeFileSync(join(at, 'node_modules', 'x', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(at, 'node_modules', 'x', 'lib', 'run.sh'), 'echo\n', { mode: 0o755 })
  chmodSync(join(at, 'node_modules', 'x', 'lib', 'run.sh'), 0o755)
  if (process.platform !== 'win32') {
    mkdirSync(join(at, 'node_modules', '.bin'))
    symlinkSync('../x/lib/run.sh', join(at, 'node_modules', '.bin', 'x'))
  }
  return at
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-compare-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('compare-trees.mjs', () => {
  it('finds no difference between two trees made alike, and counts their entries', async () => {
    const result = await compare(tree('a'), tree('b'))
    expect(result.differences).toEqual([])
    expect(result.a).toBe(process.platform === 'win32' ? 5 : 7)
  })

  it('reports a file only in one tree, a changed byte, and a folder only in one', async () => {
    const a = tree('a')
    const b = tree('b')
    writeFileSync(join(b, 'node_modules', 'x', 'extra.js'), '')
    writeFileSync(join(b, 'node_modules', 'x', 'index.js'), 'module.exports = 2\n')
    mkdirSync(join(a, 'node_modules', 'empty'))
    const { differences } = await compare(a, b)
    expect(differences).toHaveLength(3)
    expect(differences).toEqual(expect.arrayContaining([expect.stringMatching(/^only in B: node_modules\/x\/extra\.js \(file /), expect.stringMatching(/^differs: node_modules\/x\/index\.js: A file [0-9a-f]{64}/), expect.stringMatching(/^only in A: node_modules\/empty \(folder/)]))
  })

  it.skipIf(process.platform === 'win32')('reports a changed mode and a link to somewhere else', async () => {
    const a = tree('a')
    const b = tree('b')
    chmodSync(join(b, 'node_modules', 'x', 'lib', 'run.sh'), 0o644)
    rmSync(join(b, 'node_modules', '.bin', 'x'))
    symlinkSync('../x/index.js', join(b, 'node_modules', '.bin', 'x'))
    const { differences } = await compare(a, b)
    expect(differences).toEqual([
      'differs: node_modules/.bin/x: A link -> ../x/lib/run.sh / B link -> ../x/index.js',
      expect.stringMatching(/^differs: node_modules\/x\/lib\/run\.sh: A file [0-9a-f]{64} 0755 \/ B file [0-9a-f]{64} 0644$/),
    ])
    // Without modes (as on Windows), the mode is not compared.
    expect((await compare(a, b, { modes: false })).differences).toHaveLength(1)
  })
})
