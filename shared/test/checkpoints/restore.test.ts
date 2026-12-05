// Undo's writes, against a folder that changes under them: nothing is ever written or removed outside the folder.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bornAfter, MAX_DEPTH, restoreFiles, UNDO_UNAVAILABLE } from '../../src/checkpoints/restore.ts'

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
      // At least 3 s of racing and at least 50 tries, whichever is later (a busy machine makes fewer in 3 s), within 30 s.
      const started = Date.now()
      let tries = 0
      while ((Date.now() - started < 3000 || tries < 50) && Date.now() - started < 30_000) {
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
  }, 40_000)

  it('removes a folder emptied by the undo only when the turn made it', async () => {
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30))
    // An empty folder from before the turn, which the turn put a file in; and one the turn made.
    await mkdir(join(project, 'old'))
    await pause()
    const turnStartedAt = Date.now()
    await pause()
    await writeFile(join(project, 'old', 'f'), 'x')
    await mkdir(join(project, 'new'))
    // A folder whose birth and last change fall in one tick of the file system's clock is not taken as born in the
    // turn (bornAfter: some file systems report the change as the birth): let the clock move before filling it.
    await pause()
    await mkdir(join(project, 'new', 'deep'))
    await pause()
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

  it('writes and removes nothing, and says so, on a system without /proc (until a handle-relative way exists)', async () => {
    await writeFile(join(project, 'd', 'keep'), 'before\n')
    const result = await restoreFiles(
      project,
      [{ path: 'd/keep', action: 'restore', entry: { mode: '100644', oid: 'x' }, content: Buffer.from('written by undo\n') }, { path: 'd/keep', action: 'delete' }, { path: 'd/new', action: 'restore', entry: { mode: '100644', oid: 'x' }, content: Buffer.from('x') }],
      { foldersBefore: new Set(['d']), turnStartedAt: 0, method: { kind: 'unavailable' } },
    )
    expect(result).toEqual({ restored: [], deleted: [], failed: ['d/keep', 'd/keep', 'd/new'].map((path) => ({ path, why: UNDO_UNAVAILABLE })) })
    expect(UNDO_UNAVAILABLE).toMatch(/^Undo cannot write files on this system yet/)
    expect(await readdir(join(project, 'd'))).toEqual(['keep'])
    expect(await readFile(join(project, 'd', 'keep'), 'utf8')).toBe('before\n')
  })
})
