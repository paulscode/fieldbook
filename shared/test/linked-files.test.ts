import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findLinkedFiles } from '../src/linked-files.ts'
import type { LinkFs } from '../src/linked-files.ts'
import { testFolder } from './test-folder.ts'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
})

describe('hard-linked files in a project (SEC3)', () => {
  it('finds the files with more than one name, at any depth, without following links', async () => {
    const root = mkdtempSync(join(testFolder(), 'linked-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const project = join(root, 'project')
    const store = join(root, 'store')
    mkdirSync(join(project, 'node_modules', '.pnpm', 'pkg'), { recursive: true })
    mkdirSync(store)
    writeFileSync(join(store, 'a.js'), 'a')
    writeFileSync(join(store, 'b.js'), 'b')
    writeFileSync(join(project, 'plain.js'), 'plain')
    linkSync(join(store, 'a.js'), join(project, 'node_modules', '.pnpm', 'pkg', 'a.js'))
    // A symbolic link to a folder of linked files is not followed (what it leads to is not the project's).
    symlinkSync(store, join(project, 'store-link'))
    const found = await findLinkedFiles(project)
    expect(found).toEqual({ files: [join(project, 'node_modules', '.pnpm', 'pkg', 'a.js')], count: 1, partial: false, unreadable: [] })
    // Names skipped (the supervisor's `.git`, read-only to commands on Linux and macOS) are not looked into.
    expect((await findLinkedFiles(project, { skip: (path) => path === join(project, 'node_modules') })).count).toBe(0)
    // With `mixed`, the folders that hold a file of the project's own: not node_modules/.pnpm/pkg, which holds only links.
    expect((await findLinkedFiles(project, { mixed: true })).mixed).toEqual([project])
    writeFileSync(join(project, 'node_modules', '.pnpm', 'pkg', 'built.node'), 'built')
    expect((await findLinkedFiles(project, { mixed: true })).mixed).toEqual([project, join(project, 'node_modules', '.pnpm', 'pkg')])
    // A folder that is not there has nothing in it.
    expect(await findLinkedFiles(join(root, 'gone'))).toEqual({ files: [], count: 0, partial: false, unreadable: [] })
  })

  it("leaves out a file whose every name is in the folder (cargo's, cp -al's), and keeps one with a name outside too", async () => {
    const root = mkdtempSync(join(testFolder(), 'linked-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const project = join(root, 'project')
    mkdirSync(join(project, 'target', 'debug', 'deps'), { recursive: true })
    mkdirSync(join(root, 'store'))
    // A pair in the project: the project's own, writable.
    writeFileSync(join(project, 'target', 'debug', 'deps', 'app-1234'), 'app')
    linkSync(join(project, 'target', 'debug', 'deps', 'app-1234'), join(project, 'target', 'debug', 'app'))
    // Three names, two in the project and one outside: both kept.
    writeFileSync(join(root, 'store', 'lib.js'), 'lib')
    linkSync(join(root, 'store', 'lib.js'), join(project, 'a.js'))
    linkSync(join(root, 'store', 'lib.js'), join(project, 'target', 'b.js'))
    const found = await findLinkedFiles(project, { mixed: true })
    expect([...found.files].sort()).toEqual([join(project, 'a.js'), join(project, 'target', 'b.js')])
    expect(found.mixed).toEqual([join(project, 'target', 'debug'), join(project, 'target', 'debug', 'deps')])
    // Looked through from inside target/debug only, the pair's other name is outside: kept.
    expect((await findLinkedFiles(join(project, 'target', 'debug', 'deps'))).files).toEqual([join(project, 'target', 'debug', 'deps', 'app-1234')])
  })

  it.skipIf(process.platform !== 'linux')('stops, and says so, at a name that is not valid UTF-8, rather than pass over what is behind it', async () => {
    const root = mkdtempSync(join(testFolder(), 'linked-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const project = join(root, 'project')
    mkdirSync(project)
    writeFileSync(join(root, 'store.js'), 'store')
    linkSync(join(root, 'store.js'), Buffer.concat([Buffer.from(`${project}/bad`), Buffer.from([0xff]), Buffer.from('name.js')]))
    const found = await findLinkedFiles(project, { mixed: true })
    expect(found.partial).toBe(true)
    expect(found.undecodable).toEqual([`${project}: a name in it is not valid UTF-8 ("bad\uFFFDname.js")`])
  })

  it('counts past its limit, says a walk it stopped, and what it could not read', async () => {
    const tree: Record<string, { name: string; directory: boolean; link: boolean }[]> = {
      '/p': [{ name: 'a', directory: false, link: false }, { name: 'b', directory: false, link: false }, { name: 'd', directory: true, link: false }, { name: 'locked', directory: true, link: false }],
      '/p/d': [{ name: 'c', directory: false, link: false }],
    }
    const fs: LinkFs = {
      async readdir(folder) {
        if (folder === '/p/locked') throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return tree[folder] ?? []
      },
      async links(path) {
        return path === '/p/a' ? 1 : 3
      },
    }
    const found = await findLinkedFiles('/p', { fs, limit: 1 })
    expect(found).toEqual({ files: ['/p/b'], count: 2, partial: true, unreadable: ['/p/locked: EACCES: permission denied'] })
    expect((await findLinkedFiles('/p', { fs, maxEntries: 2 })).partial).toBe(true)
  })
})
