import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkModuleFolders, optionalModulesOf } from '../src/modules.ts'

let root = ''
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-modules-')))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A package folder with this package.json. */
function pkg(folder: string, manifest: Record<string, unknown>): void {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'package.json'), JSON.stringify(manifest))
}

describe('optionalModulesOf', () => {
  it('lists the optional dependencies and optional peers an install leaves out, and no other', () => {
    const modules = join(root, 'install', 'node_modules')
    pkg(join(modules, 'ws'), { name: 'ws', peerDependencies: { bufferutil: '*', 'utf-8-validate': '*', present: '*' }, peerDependenciesMeta: { bufferutil: { optional: true }, 'utf-8-validate': { optional: true } } })
    pkg(join(modules, 'debug'), { name: 'debug', optionalDependencies: { 'supports-color': '*', 'has-flag': '*' } })
    // Installed where Node finds it from the package that asks: at the top, or in the package's own node_modules.
    pkg(join(modules, 'has-flag'), { name: 'has-flag' })
    pkg(join(modules, '@scope', 'tool'), { name: '@scope/tool', optionalDependencies: { '@scope/tool-linux-x64': '*', '@scope/tool-darwin-arm64': '*' } })
    pkg(join(modules, '@scope', 'tool', 'node_modules', '@scope', 'tool-linux-x64'), { name: '@scope/tool-linux-x64' })
    // A package deeper down asks for one that only the top has: found.
    pkg(join(modules, 'outer', 'node_modules', 'inner'), { name: 'inner', optionalDependencies: { 'has-flag': '*', 'only-deep': '*' } })
    expect(optionalModulesOf(join(root, 'install'))).toEqual(['@scope/tool-darwin-arm64', 'bufferutil', 'only-deep', 'supports-color', 'utf-8-validate'])
  })

  it('reads an install with no packages as asking for nothing', () => {
    mkdirSync(join(root, 'empty', 'node_modules'), { recursive: true })
    expect(optionalModulesOf(join(root, 'empty'))).toEqual([])
  })
})

describe('checkModuleFolders', () => {
  // dsh installed three folders down, Node in a folder of its own, a home folder beside them.
  const dshRoot = (): string => join(root, 'data', 'dsh', '0.2.2-rc.5')
  const nodePath = (): string => join(root, 'data', 'node', '24.22.3', 'bin', 'node')
  const home = (): string => join(root, 'home')
  const input = (): Parameters<typeof checkModuleFolders>[0] => ({ dshRoot: dshRoot(), nodePath: nodePath(), home: home(), optionalModules: ['supports-color', '@scope/tool-darwin-arm64'] })
  beforeEach(() => {
    mkdirSync(join(dshRoot(), 'node_modules'), { recursive: true })
    mkdirSync(join(nodePath(), '..'), { recursive: true })
    writeFileSync(nodePath(), '')
    mkdirSync(home())
  })

  it('passes where no folder Node would look in holds anything', async () => {
    expect(await checkModuleFolders(input())).toEqual({ ok: true, findings: [] })
  })

  it.each([
    ['in a node_modules above the install', (): string => join(root, 'data', 'node_modules', 'supports-color')],
    ['at the top of the disk tree it is in', (): string => join(root, 'node_modules', '@scope', 'tool-darwin-arm64')],
    ['in ~/.node_modules', (): string => join(root, 'home', '.node_modules', 'supports-color')],
    ['in ~/.node_libraries', (): string => join(root, 'home', '.node_libraries', 'supports-color')],
    ["in Node's own lib/node", (): string => join(root, 'data', 'node', '24.22.3', 'lib', 'node', 'supports-color')],
  ])('refuses a module the install leaves out %s', async (_where, place) => {
    mkdirSync(place(), { recursive: true })
    const result = await checkModuleFolders(input())
    expect(result.ok).toBe(false)
    expect(result.findings.filter((finding) => finding.warning !== true)).toEqual([
      { code: 'module-folder', message: expect.stringMatching(new RegExp(`^Fieldbook found ${place().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. dsh asks for that module, .* Delete it, then run \`fieldbook doctor\`\\.$`)) },
    ])
  })

  it('warns, and passes, about a node_modules above the install that holds none of them', async () => {
    mkdirSync(join(root, 'data', 'node_modules', 'left-pad'), { recursive: true })
    const result = await checkModuleFolders(input())
    expect(result).toEqual({ ok: true, findings: [{ code: 'ancestor-node-modules', warning: true, message: expect.stringContaining(`${join(root, 'data', 'node_modules')} is a node_modules folder above dsh's install`) }] })
    // Not for the home folder's or Node's own: those are looked in only for the modules named.
    mkdirSync(join(root, 'home', '.node_modules', 'left-pad'), { recursive: true })
    expect((await checkModuleFolders(input())).findings).toHaveLength(1)
  })

  it('follows the install through a link, as Node does, and leaves the home folder out when there is none', async () => {
    symlinkSync(dshRoot(), join(root, 'linked-dsh'))
    mkdirSync(join(root, 'data', 'dsh', 'node_modules', 'supports-color'), { recursive: true })
    expect((await checkModuleFolders({ ...input(), dshRoot: join(root, 'linked-dsh') })).findings.map((finding) => finding.code)).toEqual(['module-folder'])
    mkdirSync(join(root, 'home', '.node_modules', 'supports-color'), { recursive: true })
    expect((await checkModuleFolders({ ...input(), home: undefined })).findings.map((finding) => finding.code)).toEqual(['module-folder'])
  })
})
