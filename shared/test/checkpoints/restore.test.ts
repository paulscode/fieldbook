// Undo's writes, against a folder that changes under them: nothing is ever written or removed outside the folder.
import { spawn } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bornAfter, MAX_DEPTH, restoreFiles } from '../../src/checkpoints/restore.ts'
import type { RestoreStep } from '../../src/checkpoints/restore.ts'
import type { NoFollowMethod } from '../../src/no-follow.ts'

const EXCHANGE = fileURLToPath(new URL('../fixtures/exchange.py', import.meta.url))
let base = ''
let project = ''
let outside = ''

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'fieldbook-restore-'))
  project = join(base, 'project')
  outside = join(base, 'outside')
  await mkdir(join(project, 'd'), { recursive: true })
  await mkdir(outside)
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('restoreFiles', () => {
  it.skipIf(!existsSync('/usr/bin/python3'))('writes and removes nothing outside the folder while a folder on the way is swapped for a link to outside, again and again', async () => {
    await symlink(outside, join(project, 'L'))
    await writeFile(join(outside, 'keep'), 'outside\n')
    // A command of the agent's, still running: it exchanges d and the link L as fast as it can.
    const swapper = spawn('/usr/bin/python3', ['-I', EXCHANGE, project, 'd', 'L'], { stdio: 'ignore' })
    try {
      const until = Date.now() + 3000
      let tries = 0
      while (Date.now() < until) {
        tries += 1
        await restoreFiles(project, [{ path: 'd/f', action: 'restore', entry: { mode: '100644', oid: 'x' }, content: Buffer.from('written by undo\n') }], { foldersBefore: new Set(['d']), turnStartedAt: 0 })
        await restoreFiles(project, [{ path: 'd/keep', action: 'delete' }], { foldersBefore: new Set(['d']), turnStartedAt: 0 })
      }
      expect(tries).toBeGreaterThan(20)
    } finally {
      swapper.kill('SIGKILL')
    }
    expect(await readdir(outside)).toEqual(['keep'])
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('outside\n')
  })

  it('removes a folder emptied by the undo only when the turn made it', async () => {
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30))
    // An empty folder from before the turn, which the turn put a file in; and one the turn made.
    await mkdir(join(project, 'old'))
    await pause()
    const turnStartedAt = Date.now()
    await pause()
    await writeFile(join(project, 'old', 'f'), 'x')
    await mkdir(join(project, 'new', 'deep'), { recursive: true })
    await writeFile(join(project, 'new', 'deep', 'f'), 'x')
    expect((await lstat(join(project, 'new'))).birthtimeMs).toBeGreaterThan(0)
    const result = await restoreFiles(project, [{ path: 'old/f', action: 'delete' }, { path: 'new/deep/f', action: 'delete' }], { foldersBefore: new Set(), turnStartedAt })
    expect(result.deleted).toEqual(['old/f', 'new/deep/f'])
    expect((await readdir(project)).sort()).toEqual(['d', 'old'])
  })

  it('refuses a path deeper than it goes, and leaves nothing held open', async () => {
    const before = (await readdir('/proc/self/fd')).length
    const deep = [...Array.from({ length: MAX_DEPTH + 1 }, () => 'a'), 'f'].join('/')
    const result = await restoreFiles(project, [{ path: deep, action: 'restore', entry: { mode: '100644', oid: 'x' }, content: Buffer.from('x') }], { foldersBefore: new Set(), turnStartedAt: 0 })
    expect(result.failed[0]?.why).toBe(`It is more than ${MAX_DEPTH} folders deep, deeper than undo goes.`)
    const fine = [...Array.from({ length: 40 }, () => 'b'), 'f'].join('/')
    expect((await restoreFiles(project, [{ path: fine, action: 'restore', entry: { mode: '100644', oid: 'x' }, content: Buffer.from('x') }], { foldersBefore: new Set(), turnStartedAt: 0 })).restored).toEqual([fine])
    expect((await readdir('/proc/self/fd')).length).toBe(before)
  })

  it('takes a folder as born after the turn only on a real birth time', () => {
    expect(bornAfter({ birthtimeMs: 2000, ctimeMs: 3000 }, 1000)).toBe(true)
    expect(bornAfter({ birthtimeMs: 0, ctimeMs: 3000 }, 1000)).toBe(false)
    expect(bornAfter({ birthtimeMs: 3000, ctimeMs: 3000 }, 1000)).toBe(false)
    expect(bornAfter({ birthtimeMs: 500, ctimeMs: 3000 }, 1000)).toBe(false)
  })
})

/**
 * The methods of systems without /proc (no-follow.ts), run here on Linux: macOS's with O_NOFOLLOW_ANY given as 0 (Linux
 * has no such flag; that the flag reaches every open is shown below), and the real-path checks of Windows (and of macOS
 * where Node has no O_NOFOLLOW_ANY).
 */
const WITHOUT_PROC: [string, NoFollowMethod][] = [
  ['realpath', { kind: 'realpath' }],
  ['nofollow-any', { kind: 'nofollow-any', flag: 0 }],
]

describe.each(WITHOUT_PROC)('restoreFiles without /proc (%s)', (_name, method) => {
  const restore = (path: string, content = 'written by undo\n', mode: '100644' | '100755' | '120000' = '100644'): RestoreStep => ({ path, action: 'restore', entry: { mode, oid: 'x' }, content: Buffer.from(content) })
  const options = { foldersBefore: new Set(['d']), turnStartedAt: 0, method, platform: 'linux' } as const

  it('writes a file over what is there, makes its folders, and restores a link and an executable file', async () => {
    await writeFile(join(project, 'd', 'f'), 'changed by the turn\n')
    const result = await restoreFiles(project, [restore('d/f'), restore('d/new/deep/g', 'g\n'), restore('d/l', 'f', '120000'), restore('d/x', '#!/bin/sh\n', '100755')], options)
    expect(result).toEqual({ restored: ['d/f', 'd/new/deep/g', 'd/l', 'd/x'], deleted: [], failed: [] })
    expect(await readFile(join(project, 'd', 'f'), 'utf8')).toBe('written by undo\n')
    expect(await readFile(join(project, 'd', 'new', 'deep', 'g'), 'utf8')).toBe('g\n')
    expect(await readlink(join(project, 'd', 'l'))).toBe('f')
    expect((await lstat(join(project, 'd', 'x'))).mode & 0o111).not.toBe(0)
    // No new file is left beside them.
    expect((await readdir(join(project, 'd'))).sort()).toEqual(['f', 'l', 'new', 'x'])
  })

  it('writes over a link at the name, not through it', async () => {
    await writeFile(join(outside, 'keep'), 'outside\n')
    await symlink(join(outside, 'keep'), join(project, 'd', 'f'))
    expect((await restoreFiles(project, [restore('d/f')], options)).restored).toEqual(['d/f'])
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('outside\n')
    expect((await lstat(join(project, 'd', 'f'))).isFile()).toBe(true)
  })

  it('refuses a link on the way, a folder at the name, and a folder that is a link, and touches nothing outside', async () => {
    await writeFile(join(outside, 'keep'), 'outside\n')
    await symlink(outside, join(project, 'L'))
    const result = await restoreFiles(project, [restore('L/keep'), { path: 'L/keep', action: 'delete' }, restore('d')], { ...options, foldersBefore: new Set() })
    expect(result.restored).toEqual([])
    expect(result.deleted).toEqual([])
    expect(result.failed).toEqual([
      { path: 'L/keep', why: 'L on its way is a link: Fieldbook does not write through links.' },
      { path: 'L/keep', why: 'L on its way is a link: Fieldbook does not write through links.' },
      { path: 'd', why: 'A folder is there now.' },
    ])
    const linked = join(base, 'linked')
    await symlink(project, linked)
    expect((await restoreFiles(linked, [restore('d/f')], options)).failed).toEqual([{ path: 'd/f', why: 'The folder is no longer a folder.' }])
    expect(await readdir(outside)).toEqual(['keep'])
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('outside\n')
  })

  it('removes a file, and a folder emptied by it only when the turn made it', async () => {
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30))
    await mkdir(join(project, 'old'))
    await pause()
    const turnStartedAt = Date.now()
    await pause()
    await writeFile(join(project, 'old', 'f'), 'x')
    await mkdir(join(project, 'new', 'deep'), { recursive: true })
    await writeFile(join(project, 'new', 'deep', 'f'), 'x')
    const result = await restoreFiles(project, [{ path: 'old/f', action: 'delete' }, { path: 'new/deep/f', action: 'delete' }, { path: 'gone/f', action: 'delete' }], { foldersBefore: new Set(), turnStartedAt, method, platform: 'linux' })
    expect(result).toEqual({ restored: [], deleted: ['old/f', 'new/deep/f'], failed: [] })
    expect((await readdir(project)).sort()).toEqual(['d', 'old'])
  })
})

describe('restoreFiles with O_NOFOLLOW_ANY', () => {
  it('gives the flag to the open of the file it makes', async () => {
    // O_DIRECTORY in its place, which no new file can be opened with: the write fails, so the flag reached the open.
    const result = await restoreFiles(project, [{ path: 'd/f', action: 'restore', entry: { mode: '100644', oid: 'x' }, content: Buffer.from('x') }], { foldersBefore: new Set(['d']), turnStartedAt: 0, method: { kind: 'nofollow-any', flag: constants.O_DIRECTORY }, platform: 'linux' })
    expect(result.restored).toEqual([])
    expect(result.failed).toEqual([{ path: 'd/f', why: expect.stringMatching(/^It could not be written: /) }])
    expect(await readdir(join(project, 'd'))).toEqual([])
  })
})
