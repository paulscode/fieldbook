// Undo's writes, against a folder that changes under them: nothing is ever written or removed outside the folder.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { forgetBirthTimes, probeIn, provesRealBirthTimes, realBirthTimes } from '../../src/checkpoints/birth-times.ts'
import { bornAfter, isOverlay, MAX_DEPTH, restoreFiles, UNDO_UNAVAILABLE } from '../../src/checkpoints/restore.ts'

/** Whether the temporary folder's file system keeps birth times at all. */
const keepsBirthTimes = async (): Promise<boolean> => (await stat(tmpdir())).birthtimeMs > 0

const OVERLAY_UNDO = fileURLToPath(new URL('../fixtures/overlay-undo.ts', import.meta.url))

/** Whether an overlay can be mounted here by an unprivileged user, in a user and mount namespace of its own. */
const OVERLAY = ((): boolean => {
  const probe = spawnSync('unshare', ['-rm', '/bin/sh', '-c', 'd=$(mktemp -d) && mkdir "$d/l" "$d/u" "$d/w" "$d/m" && mount -t overlay overlay -o "lowerdir=$d/l,upperdir=$d/u,workdir=$d/w" "$d/m"; s=$?; umount "$d/m" 2>/dev/null; rm -rf "$d"; exit $s'], { timeout: 10_000 })
  return probe.status === 0
})()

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
    // A birth time equal to the change time, on a file system seen to keep real ones; never 0, never before the turn.
    expect(bornAfter({ birthtimeMs: 3000, ctimeMs: 3000 }, 1000, true)).toBe(true)
    expect(bornAfter({ birthtimeMs: 0, ctimeMs: 0 }, 0, true)).toBe(false)
    expect(bornAfter({ birthtimeMs: 500, ctimeMs: 500 }, 1000, true)).toBe(false)
    // The time is rounded down to its millisecond: a birth time in that millisecond may be from before it.
    expect(bornAfter({ birthtimeMs: 1000.4, ctimeMs: 3000 }, 1000)).toBe(false)
    expect(bornAfter({ birthtimeMs: 1000.999, ctimeMs: 1000.999 }, 1000, true)).toBe(false)
    expect(bornAfter({ birthtimeMs: 1001, ctimeMs: 3000 }, 1000)).toBe(true)
  })

  /**
   * `mkdir -p fresh/deep && echo x > fresh/deep/f`, then undo's removal of the file, all within one tick of the file
   * system's clock, so that each folder's birth and change times are still equal when undo looks: tried again until
   * that happens (undo then asks whether the file system keeps real birth times), at most 200 times.
   * @returns what is left in the project, or `undefined` when it never happened.
   */
  async function undoneInOneTick(proved: (device: number) => Promise<boolean>): Promise<string[] | undefined> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await rm(join(project, 'fresh'), { recursive: true, force: true })
      // The file system's clock lags the process's by up to a tick: the turn began a little before.
      const turnStartedAt = Date.now() - 50
      const made = spawnSync('/bin/sh', ['-c', 'mkdir -p fresh/deep && echo x > fresh/deep/f'], { cwd: project })
      expect(made.status).toBe(0)
      let asked = false
      const result = await restoreFiles(project, [{ path: 'fresh/deep/f', action: 'delete' }], {
        foldersBefore: new Set(),
        turnStartedAt,
        realBirthTimes: async (device) => ((asked = true), proved(device)),
      })
      expect(result.deleted).toEqual(['fresh/deep/f'])
      if (asked) return (await readdir(project)).sort()
    }
    return undefined
  }

  it('removes the folders of `mkdir -p x && echo > x/f` made in one tick, on a file system seen to keep real birth times, as this one is', async (context) => {
    if (!(await keepsBirthTimes())) context.skip()
    forgetBirthTimes()
    // Fieldbook's own folder, on the project's device: where the probe is made.
    const own = join(base, 'own-state')
    await mkdir(own)
    const left = await undoneInOneTick((device) => realBirthTimes(device, [join(base, 'missing'), own]))
    if (left === undefined) context.skip()
    expect(left).toEqual(['d'])
    expect(await readdir(own)).toEqual([])
  })

  it('leaves them where nothing proved real birth times: a birth time equal to the change time may be made up', async (context) => {
    if (!(await keepsBirthTimes())) context.skip()
    const left = await undoneInOneTick(async () => false)
    if (left === undefined) context.skip()
    expect(left).toEqual(['d', 'fresh'])
    expect(await readdir(join(project, 'fresh'))).toEqual(['deep'])
  })

  it('removes the folders of `mkdir -p x && echo > x/f` undone later, by their change, whatever the probe', async () => {
    const turnStartedAt = Date.now() - 50
    expect(spawnSync('/bin/sh', ['-c', 'mkdir -p fresh/deep && echo x > fresh/deep/f'], { cwd: project }).status).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    let asked = 0
    const result = await restoreFiles(project, [{ path: 'fresh/deep/f', action: 'delete' }], { foldersBefore: new Set(), turnStartedAt, realBirthTimes: async () => (asked++, false) })
    expect(result.deleted).toEqual(['fresh/deep/f'])
    if ((await stat(tmpdir())).birthtimeMs > 0) expect((await readdir(project)).sort()).toEqual(['d'])
    // Undo's own removal changed each folder after its birth: the file system was not asked.
    expect(asked).toBe(0)
  })

  it('removes no folder by its birth time on an overlay file system, whatever the probe proved', async () => {
    const turnStartedAt = Date.now() - 50
    expect(spawnSync('/bin/sh', ['-c', 'mkdir -p fresh/deep && echo x > fresh/deep/f'], { cwd: project }).status).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const asked: string[] = []
    const result = await restoreFiles(project, [{ path: 'fresh/deep/f', action: 'delete' }], {
      foldersBefore: new Set(),
      turnStartedAt,
      realBirthTimes: async () => true,
      isOverlay: async (folder) => (asked.push(folder), true),
    })
    expect(result.deleted).toEqual(['fresh/deep/f'])
    if ((await stat(tmpdir())).birthtimeMs > 0) expect(asked).toHaveLength(1)
    expect(await readdir(join(project, 'fresh'))).toEqual(['deep'])
    // This file system is not one.
    expect(await isOverlay(project)).toBe(false)
  })

  it.skipIf(!OVERLAY)('leaves a folder of an overlay\'s lower layer that the turn copied up, as a real overlay mounts it', async () => {
    for (const folder of ['lower/project/keep', 'upper', 'work', 'mount']) await mkdir(join(base, folder), { recursive: true })
    const script = [
      'mount -t overlay overlay -o "lowerdir=$1/lower,upperdir=$1/upper,workdir=$1/work" "$1/mount" || exit 77',
      'exec "$2" "$3" "$1/mount"',
    ].join('\n')
    const ran = spawnSync('unshare', ['-rm', '/bin/sh', '-c', script, 'sh', base, process.execPath, OVERLAY_UNDO], { encoding: 'utf8', timeout: 30_000 })
    expect(ran.status, ran.stderr).toBe(0)
    const seen = JSON.parse(ran.stdout) as { bornInTheTurn: boolean; deleted: string[]; kept: boolean }
    // Copied up, it looks born in the turn: the old rule would have removed it.
    expect(seen).toEqual({ bornInTheTurn: true, deleted: ['keep/made.txt'], kept: true })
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

describe('realBirthTimes: the probe of a file system', () => {
  beforeEach(() => forgetBirthTimes())

  it('proves real birth times only where the birth time is there and stayed while the change time moved', () => {
    expect(provesRealBirthTimes({ birthtimeMs: 1000, ctimeMs: 1000 }, { birthtimeMs: 1000, ctimeMs: 1020 })).toBe(true)
    // No birth time (a file system that keeps none: statx gives 0).
    expect(provesRealBirthTimes({ birthtimeMs: 0, ctimeMs: 1000 }, { birthtimeMs: 0, ctimeMs: 1020 })).toBe(false)
    // The change time put in its place (no statx): it moves with every change.
    expect(provesRealBirthTimes({ birthtimeMs: 1000, ctimeMs: 1000 }, { birthtimeMs: 1020, ctimeMs: 1020 })).toBe(false)
    // The clock did not move: nothing seen.
    expect(provesRealBirthTimes({ birthtimeMs: 1000, ctimeMs: 1000 }, { birthtimeMs: 1000, ctimeMs: 1000 })).toBe(false)
  })

  it("probes in Fieldbook's own folder on the device, once, and leaves nothing there", async (context) => {
    if (!(await keepsBirthTimes())) context.skip()
    const own = join(base, 'own-cache')
    await mkdir(own)
    expect(await probeIn(own)).toBe(true)
    const device = (await stat(own)).dev
    const first = realBirthTimes(device, [own])
    expect(realBirthTimes(device, [own])).toBe(first)
    expect(await first).toBe(true)
    expect(await readdir(own)).toEqual([])
  })

  it("proves nothing where none of Fieldbook's folders is on the device, or none is there", async () => {
    const own = join(base, 'own-cache')
    await mkdir(own)
    const device = (await stat(own)).dev
    expect(await realBirthTimes(device + 1, [own])).toBe(false)
    expect(await realBirthTimes(device, [join(base, 'missing')])).toBe(false)
    expect(await readdir(own)).toEqual([])
  })
})
