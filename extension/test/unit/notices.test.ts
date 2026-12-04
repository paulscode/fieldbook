// The licence notices the build writes: every bundled package, from esbuild's metafile, with its licence text.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bundledPackageFolders, noticesText } from '../../scripts/notices.mjs'

describe('the licence notices of what the bundles carry', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fieldbook-notices-'))
    const add = async (folder: string, manifest: Record<string, unknown>, files: Record<string, string>): Promise<void> => {
      await mkdir(join(root, folder), { recursive: true })
      await writeFile(join(root, folder, 'package.json'), JSON.stringify(manifest))
      for (const [name, text] of Object.entries(files)) await writeFile(join(root, folder, name), text)
    }
    await add('node_modules/alpha', { name: 'alpha', version: '1.0.0', license: 'MIT' }, { LICENSE: 'MIT License\n\nCopyright (c) Alpha' })
    await add('node_modules/@scope/beta', { name: '@scope/beta', version: '2.0.0', license: 'ISC' }, { 'license.md': 'ISC License, Beta' })
    await add('node_modules/alpha/node_modules/gamma', { name: 'gamma', version: '3.0.0', license: 'Apache-2.0' }, {})
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const metafile = (inputs: string[]) => ({ inputs: Object.fromEntries(inputs.map((input) => [input, {}])) })

  it('finds each package by the folder its files are in, nested and scoped ones too, and not Fieldbook\'s own files', () => {
    const folders = bundledPackageFolders([metafile(['node_modules/alpha/index.js', 'node_modules/alpha/lib/a.js', 'node_modules/@scope/beta/b.js']), metafile(['node_modules/alpha/node_modules/gamma/g.js', 'src/own.ts'])], root)
    expect(folders).toEqual([join(root, 'node_modules/@scope/beta'), join(root, 'node_modules/alpha'), join(root, 'node_modules/alpha/node_modules/gamma')])
  })

  it('writes each package with its version, its licence and the text it ships', () => {
    const text = noticesText([metafile(['node_modules/alpha/index.js', 'node_modules/@scope/beta/b.js', 'node_modules/alpha/node_modules/gamma/g.js'])], root)
    expect(text).toContain('carry the code of the 3 packages below')
    expect(text).toContain('alpha 1.0.0 (MIT)\n\nMIT License\n\nCopyright (c) Alpha')
    expect(text).toContain('@scope/beta 2.0.0 (ISC)\n\nISC License, Beta')
    expect(text).toContain('gamma 3.0.0 (Apache-2.0)\n\nThis package ships no licence file; its package.json says: Apache-2.0.')
  })

  it('refuses a bundled package whose terms are not known', async () => {
    await mkdir(join(root, 'node_modules/mystery'), { recursive: true })
    await writeFile(join(root, 'node_modules/mystery/package.json'), JSON.stringify({ name: 'mystery', version: '0.0.1' }))
    expect(() => noticesText([metafile(['node_modules/mystery/m.js'])], root)).toThrow('These bundled packages state no licence: mystery.')
  })
})
