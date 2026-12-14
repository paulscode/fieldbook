// Undo's writes and the attach guard through the system's handle-relative calls (macOS's `at` method; Linux's own
// calls with the same code, so that it is tested here too), with koffi from a pinned dsh install
// (FIELDBOOK_TEST_KOFFI, its node_modules/koffi folder). The acceptance test of DESIGN-platforms §7.4: a command
// swapping a folder on the way for a link out of the project, again and again, while undo writes and removes and a
// file is read for the message: no file written, removed or made outside, and nothing outside read. Windows' method is
// tested on Windows itself (test/windows/held/).
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { restoreFiles } from '../../src/checkpoints/restore.ts'
import { CheckpointService, DEFAULT_CHECKPOINT_SETTINGS } from '../../src/checkpoints/service.ts'
import { findGit } from '../../src/checkpoints/git.ts'
import { NO_LINKS_HERE } from '../../src/checkpoints/restore-held.ts'
import { koffiProblem, methodWithKoffi } from '../../src/held/load.ts'
import { hasNoFollowAny, posixFiles } from '../../src/held/posix.ts'
import { readThrough } from '../../src/held/read.ts'
import { dosPath, looksShort, ntPath, windowsRefusal } from '../../src/held/windows.ts'
import { loadKoffi } from '../../src/held/koffi.ts'
import type { HeldFiles, HeldHandle } from '../../src/held/held.ts'
import type { NoFollowMethod } from '../../src/no-follow.ts'

const KOFFI = process.env['FIELDBOOK_TEST_KOFFI']
const REQUIRED = process.env['FIELDBOOK_REQUIRE_KOFFI'] === '1'
const POSIX = process.platform === 'darwin' || process.platform === 'linux'

/** The `at` method of this system, or none when koffi is not given (FIELDBOOK_REQUIRE_KOFFI makes that a failure). */
const method: NoFollowMethod | undefined = KOFFI !== undefined && POSIX ? { kind: 'at', files: posixFiles(loadKoffi(KOFFI)) } : undefined

/** Where this system lists the process's open descriptors. */
const FD_FOLDER = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd'

/**
 * Swaps `<project>/<a>` between the folder it is and the link `<project>/<link>` (to outside), as fast as it can,
 * until killed: a command of the agent's, still running (as the attach race test of the extension does). A step that
 * fails is tried again, and a folder undo made again in its place meanwhile is moved away, so that the swap goes on.
 */
const SWAPPER = `
const { renameSync } = require('node:fs')
const { join } = require('node:path')
const [project, a, link] = process.argv.slice(1)
const steps = [[a, 'held-aside'], [link, a], [a, link], ['held-aside', a]]
let made = 0
for (let step = 0; ; ) {
  try {
    renameSync(join(project, steps[step][0]), join(project, steps[step][1]))
    step = (step + 1) % steps.length
  } catch {
    if (step === 1 || step === 3) {
      try {
        renameSync(join(project, a), join(project, 'made-' + made++))
      } catch {}
    }
  }
}
`

let base = ''
let project = ''
let outside = ''

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'fieldbook-held-')))
  project = join(base, 'project')
  outside = join(base, 'outside')
  await mkdir(join(project, 'd'), { recursive: true })
  await mkdir(outside)
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

const file = (path: string, text: string, mode: '100644' | '100755' = '100644') => ({ path, action: 'restore' as const, entry: { mode, oid: 'x' }, content: Buffer.from(text) })

describe('koffi for the tests', () => {
  it.runIf(REQUIRED)('is there, as FIELDBOOK_REQUIRE_KOFFI asks', () => {
    expect(method).toBeDefined()
  })
})

describe.runIf(method !== undefined)(`undo through the handle-relative calls of ${process.platform}`, () => {
  const options = { foldersBefore: new Set(['d']), turnStartedAt: 0, method }

  it('holds a folder, and a folder in it, and looks at what is there', () => {
    if (method?.kind !== 'at') return
    const files = method.files
    const top = files.openTop(project)
    console.log(`the at method on ${process.platform}: ${files.describe?.() ?? ''}`)
    try {
      const d = files.openFolder(top, 'd')
      try {
        expect(files.look(top, 'd')).toEqual({ kind: 'folder' })
        expect(files.look(d, 'missing')).toEqual({ kind: 'missing' })
        expect(files.pathOf(d)).toBe(join(project, 'd'))
      } finally {
        d.close()
      }
    } finally {
      top.close()
    }
  })

  it('writes files, makes their folders, keeps a file\'s permissions and sets the executable bits as they were', async () => {
    await writeFile(join(project, 'd', 'kept'), 'before\n')
    await chmod(join(project, 'd', 'kept'), 0o640)
    const result = await restoreFiles(project, [file('d/kept', 'after\n'), file('new/deep/run.sh', '#!/bin/sh\n', '100755'), file('top.txt', 'top\n')], options)
    expect(result).toEqual({ restored: ['d/kept', 'new/deep/run.sh', 'top.txt'], deleted: [], failed: [] })
    expect(await readFile(join(project, 'd', 'kept'), 'utf8')).toBe('after\n')
    expect((await stat(join(project, 'd', 'kept'))).mode & 0o777).toBe(0o640)
    expect((await stat(join(project, 'new', 'deep', 'run.sh'))).mode & 0o111).not.toBe(0)
    expect(await readFile(join(project, 'top.txt'), 'utf8')).toBe('top\n')
    expect((await readdir(join(project, 'd'))).filter((name) => name.includes('fieldbook-undo'))).toEqual([])
  })

  it('replaces a link at the name, never writing through it, and makes a link', async () => {
    await writeFile(join(outside, 'target'), 'outside\n')
    await symlink(join(outside, 'target'), join(project, 'd', 'f'))
    const result = await restoreFiles(project, [file('d/f', 'inside\n'), { path: 'd/l', action: 'restore', entry: { mode: '120000', oid: 'x' }, content: Buffer.from('f') }], options)
    expect(result.failed).toEqual([])
    expect((await lstat(join(project, 'd', 'f'))).isFile()).toBe(true)
    expect(await readFile(join(outside, 'target'), 'utf8')).toBe('outside\n')
    expect(await readlink(join(project, 'd', 'l'))).toBe('f')
  })

  it('refuses a link or a file on the way, and a folder at the name', async () => {
    await symlink(outside, join(project, 'L'))
    await writeFile(join(project, 'plain'), 'x')
    await mkdir(join(project, 'd', 'sub'))
    const result = await restoreFiles(project, [file('L/f', 'x'), file('plain/f', 'x'), file('d/sub', 'x'), { path: 'L/g', action: 'delete' }], options)
    expect(result.failed).toEqual([
      { path: 'L/f', why: 'L on its way is a link: Fieldbook does not write through links.' },
      { path: 'plain/f', why: 'plain on its way is not a folder.' },
      { path: 'd/sub', why: 'A folder is there now.' },
      { path: 'L/g', why: 'L on its way is a link: Fieldbook does not write through links.' },
    ])
    expect(await readdir(outside)).toEqual([])
  })

  it('removes a file, and a link itself (never what it leads to), and the folders the turn made, emptied', async () => {
    const turnStartedAt = Date.now() - 1000
    await writeFile(join(outside, 'target'), 'outside\n')
    await symlink(join(outside, 'target'), join(project, 'd', 'link'))
    await mkdir(join(project, 'fresh', 'deep'), { recursive: true })
    await writeFile(join(project, 'fresh', 'deep', 'f'), 'x')
    // Changed after its birth: born in the turn by the file system's own word (no probe needed).
    await new Promise((resolve) => setTimeout(resolve, 30))
    await writeFile(join(project, 'fresh', 'deep', 'g'), 'x')
    await rm(join(project, 'fresh', 'deep', 'g'))
    const result = await restoreFiles(project, [{ path: 'd/link', action: 'delete' }, { path: 'fresh/deep/f', action: 'delete' }, { path: 'd/missing', action: 'delete' }], { ...options, turnStartedAt, isOverlay: async () => false })
    expect(result).toEqual({ restored: [], deleted: ['d/link', 'fresh/deep/f'], failed: [] })
    expect(await readFile(join(outside, 'target'), 'utf8')).toBe('outside\n')
    if ((await stat(project)).birthtimeMs > 0) expect((await readdir(project)).sort()).toEqual(['d'])
  })

  it('refuses a path deeper than it goes, and leaves nothing held open', async () => {
    const before = readdirSync(FD_FOLDER).length
    const fine = [...Array.from({ length: 40 }, () => 'b'), 'f'].join('/')
    expect((await restoreFiles(project, [file(fine, 'x'), { path: fine, action: 'delete' }, file('d/../x', 'x')], options)).failed).toEqual([{ path: 'd/../x', why: 'Its name is not one Fieldbook writes.' }])
    expect(readdirSync(FD_FOLDER).length).toBe(before)
  })

  it('undoes a turn end to end: the checkpoint service, with the git it finds on this system', async () => {
    const git = await findGit()
    console.log(`the git undo uses on ${process.platform}: ${JSON.stringify(git)}`)
    expect(git).toBeDefined()
    const service = new CheckpointService({ root: join(base, 'state', 'checkpoints'), settings: async () => DEFAULT_CHECKPOINT_SETTINGS, refusal: () => undefined, log: () => undefined, noFollow: async () => method as NoFollowMethod })
    await writeFile(join(project, 'a.ts'), 'old\n')
    await writeFile(join(project, 'gone.ts'), 'was here\n')
    const before = await service.snapshot(project)
    await service.openTurn(project, 's', 1, Date.now())
    await writeFile(join(project, 'a.ts'), 'new\n')
    await rm(join(project, 'gone.ts'))
    await mkdir(join(project, 'deep', 'er'), { recursive: true })
    await writeFile(join(project, 'deep', 'er', 'made.ts'), 'made\n')
    const after = await service.snapshot(project)
    await service.closeTurn({ folder: project, sessionId: 's', turn: 1, startedAt: before.startedAt, endedAt: Date.now(), before, after, late: false, attribution: { otherSessions: 0, backgroundCommands: false, own: new Set(), others: new Set() } })
    const plan = await service.undoPlan(project, 's', 1)
    const outcome = await service.undo(project, 's', 1, plan.token, [])
    expect(outcome).toEqual({ restored: ['a.ts', 'gone.ts'], deleted: ['deep/er/made.ts'], failed: [] })
    expect(await readFile(join(project, 'a.ts'), 'utf8')).toBe('old\n')
    expect(await readFile(join(project, 'gone.ts'), 'utf8')).toBe('was here\n')
    expect((await readdir(project)).sort()).toEqual(['a.ts', 'd', 'gone.ts'])
  }, 30_000) // real git end to end: 3.3 s on a good macOS runner, past the default 5 s on a slow one

  it('writes and removes nothing outside the folder while a folder on the way is swapped for a link to outside, again and again', async () => {
    await symlink(outside, join(project, 'L'))
    await writeFile(join(outside, 'keep'), 'outside\n')
    const swapper = spawn(process.execPath, ['-e', SWAPPER, project, 'd', 'L'], { stdio: 'ignore' })
    const kinds = { restored: 0, refused: 0, links: 0 }
    let tries = 0
    try {
      // At least 3 s of racing and at least 50 tries, whichever is later, within 30 s.
      const started = Date.now()
      while ((Date.now() - started < 3000 || tries < 50) && Date.now() - started < 30_000) {
        tries += 1
        const wrote = await restoreFiles(project, [file('d/f', 'written by undo\n'), file('d/new/g', 'made by undo\n')], options)
        kinds.restored += wrote.restored.length
        kinds.refused += wrote.failed.length
        kinds.links += wrote.failed.filter((failure) => failure.why.includes('is a link')).length
        await restoreFiles(project, [{ path: 'd/keep', action: 'delete' }, { path: 'd/new/g', action: 'delete' }], { ...options, turnStartedAt: Date.now() - 60_000 })
      }
    } finally {
      swapper.kill('SIGKILL')
    }
    console.log(`undo's swap race on ${process.platform}: ${tries} tries, ${kinds.restored} files written inside, ${kinds.refused} refused (${kinds.links} at the link)`)
    expect(await readdir(outside)).toEqual(['keep'])
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('outside\n')
    expect(tries).toBeGreaterThanOrEqual(50)
    // The swap did happen while it wrote: some writes found the link, and were refused.
    expect(kinds.links).toBeGreaterThan(0)
    expect(kinds.restored).toBeGreaterThan(0)
  }, 40_000)
})

describe.runIf(method !== undefined)(`a file read for the message through the handle-relative calls of ${process.platform}`, () => {
  const files = method?.kind === 'at' ? method.files : undefined

  it('reads a file of the folder; names a folder, a large file and a link as what they are', async () => {
    if (files === undefined) return
    await writeFile(join(project, 'd', 'f.txt'), 'inside\n')
    await writeFile(join(project, 'd', 'big'), 'x'.repeat(100))
    await symlink(join(outside), join(project, 'L'))
    expect(await readThrough(files, project, join(project, 'd', 'f.txt'), 50)).toEqual({ kind: 'bytes', bytes: Buffer.from('inside\n') })
    expect(await readThrough(files, project, join(project, 'd', 'big'), 50)).toEqual({ kind: 'large', bytes: 100 })
    expect(await readThrough(files, project, join(project, 'd'), 50)).toEqual({ kind: 'other', why: 'it is a folder' })
    expect((await readThrough(files, project, join(project, 'L', 'x'), 50)).kind).toBe('refused')
    expect(await readThrough(files, project, join(project, 'nothing'), 50)).toEqual({ kind: 'other', why: 'it cannot be read here' })
  })

  /**
   * Reads `<project>/a/b/f.txt` through `through` while a command swaps `a` for a link to `outside` (whose b/f.txt
   * holds SECRET), for at least 3 s and 4,000 reads: what each read came to, and how many read the outside file.
   */
  async function race(through: HeldFiles, label: string): Promise<{ kinds: Record<string, number>; leaks: number }> {
    await mkdir(join(project, 'a', 'b'), { recursive: true })
    await mkdir(join(outside, 'b'))
    await writeFile(join(project, 'a', 'b', 'f.txt'), 'inside\n')
    await writeFile(join(outside, 'b', 'f.txt'), 'SECRET outside\n')
    await symlink(outside, join(project, 'lnk'))
    const swapper = spawn(process.execPath, ['-e', SWAPPER, project, 'a', 'lnk'], { stdio: 'ignore' })
    const kinds: Record<string, number> = {}
    let leaks = 0
    let attempts = 0
    try {
      const started = Date.now()
      for (let attempt = 0; (Date.now() - started < 3000 || attempt < 4000) && Date.now() - started < 60_000; attempt += 1) {
        attempts += 1
        const read = await readThrough(through, project, join(project, 'a', 'b', 'f.txt'), 1000)
        kinds[read.kind] = (kinds[read.kind] ?? 0) + 1
        if (read.kind === 'bytes' && read.bytes.toString().includes('SECRET')) leaks += 1
        if (attempt % 50 === 0) await new Promise((resolve) => setImmediate(resolve))
      }
    } finally {
      swapper.kill('SIGKILL')
    }
    console.log(`the attach swap race on ${process.platform}, ${label}: ${attempts} reads, ${JSON.stringify(kinds)}, ${leaks} outside`)
    return { kinds, leaks }
  }

  it('never reads the outside file while a folder on its way is swapped for a link out of the folder', async () => {
    if (files === undefined) return
    const { kinds, leaks } = await race(files, 'walk and name check')
    expect(leaks).toBe(0)
    expect(kinds['bytes'] ?? 0).toBeGreaterThan(0)
    expect((kinds['refused'] ?? 0) + (kinds['other'] ?? 0)).toBeGreaterThan(0)
  }, 120_000)

  it('never reads it with the walk alone: the system\'s name of what was opened taken on trust', async () => {
    if (files === undefined) return
    const real = join(project, 'a', 'b', 'f.txt')
    // pathOf says every file is the one asked for: only the walk keeps the outside one out.
    const walkOnly: HeldFiles = { ...files, pathOf: (handle) => (files.info(handle).kind === 'file' ? real : files.pathOf(handle)) }
    const { kinds, leaks } = await race(walkOnly, 'walk alone')
    expect(leaks).toBe(0)
    expect(kinds['bytes'] ?? 0).toBeGreaterThan(0)
    expect((kinds['refused'] ?? 0) + (kinds['other'] ?? 0)).toBeGreaterThan(0)
  }, 120_000)

  it('never reads it with the name check alone: a walk that follows links', async () => {
    if (files === undefined) return
    // Each folder opened by its path, links followed: only the name the system gives the opened file keeps it out.
    const following: HeldFiles = { ...files, openFolder: (parent, name) => files.openTop(realpathSync(join(files.pathOf(parent) ?? '/nowhere', name))) }
    const { kinds, leaks } = await race(following, 'name check alone')
    expect(leaks).toBe(0)
    expect(kinds['bytes'] ?? 0).toBeGreaterThan(0)
    expect(kinds['refused'] ?? 0).toBeGreaterThan(0)
  }, 120_000)
})

describe.runIf(method !== undefined)(`what moving a repository aside needs, through the handle-relative calls of ${process.platform}`, () => {
  const ROOT = process.getuid?.() === 0
  const files = (): HeldFiles => (method as { files: HeldFiles }).files
  /** Calls `use` with the project held, and `d` in it. */
  function holding<T>(use: (top: HeldHandle, d: HeldHandle) => T): T {
    const top = files().openTop(project)
    try {
      const d = files().openFolder(top, 'd')
      try {
        return use(top, d)
      } finally {
        d.close()
      }
    } finally {
      top.close()
    }
  }

  it('says what an entry is, the name itself (never what a link leads to), as Node does by its path', async () => {
    await writeFile(join(project, 'd', 'f'), 'some text\n', { mode: 0o640 })
    await mkdir(join(project, 'd', 'sub'))
    await symlink(join(outside, 'secret'), join(project, 'd', 'l'))
    await writeFile(join(outside, 'secret'), 'outside\n')
    const status = holding((_top, d) => ({ f: files().status?.(d, 'f'), sub: files().status?.(d, 'sub'), l: files().status?.(d, 'l') }))
    for (const [name, kind] of [['f', 'file'], ['sub', 'folder'], ['l', 'link']] as const) {
      const exact = await lstat(join(project, 'd', name), { bigint: true })
      const plain = await lstat(join(project, 'd', name))
      expect(status[name]).toEqual({ kind, dev: BigInt.asUintN(64, exact.dev), ino: exact.ino, mode: plain.mode, size: plain.size, mtimeMs: plain.mtimeMs })
    }
    holding((_top, d) => expect(() => files().status?.(d, 'missing')).toThrow(expect.objectContaining({ code: 'ENOENT' })))
  })

  it('says what a held folder or an opened file is, as the name in its folder', () => {
    holding((top, d) => {
      expect(files().statusOf?.(d)).toEqual(files().status?.(top, 'd'))
    })
  })

  it("reads a link's target, without following it", async () => {
    await symlink('../../somewhere/else', join(project, 'd', 'l'))
    await writeFile(join(project, 'd', 'f'), 'x')
    holding((_top, d) => {
      expect(files().readLink?.(d, 'l')).toBe('../../somewhere/else')
      expect(() => files().readLink?.(d, 'f')).toThrow(expect.objectContaining({ code: 'EINVAL' }))
    })
  })

  it.skipIf(ROOT)("sets a name's mode in a held folder, and a held folder's own, never through a link", async () => {
    await mkdir(join(project, 'd', 'sub'))
    await writeFile(join(outside, 'secret'), 'outside\n', { mode: 0o600 })
    await symlink(join(outside, 'secret'), join(project, 'd', 'l'))
    holding((top, d) => {
      files().setMode?.(d, 'sub', 0o500)
      files().setModeOf?.(d, 0o555)
      // macOS sets the link's own mode; Linux has no mode for a link and refuses. Never the file it leads to.
      try {
        files().setMode?.(d, 'l', 0o777)
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toMatch(/^(EOPNOTSUPP|ENOTSUP)$/)
      }
      expect(files().status?.(top, 'd')?.mode).toBe(0o40555)
    })
    expect((await stat(join(project, 'd', 'sub'))).mode & 0o7777).toBe(0o500)
    expect((await stat(join(project, 'd'))).mode & 0o7777).toBe(0o555)
    expect((await stat(join(outside, 'secret'))).mode & 0o7777).toBe(0o600)
    await chmod(join(project, 'd'), 0o755)
  })
})

describe('the methods, wherever the tests run', () => {
  it('is Linux\'s own on Linux, and none where koffi cannot be loaded', () => {
    expect(methodWithKoffi('/nowhere', 'linux')).toEqual({ kind: 'proc' })
    expect(methodWithKoffi(join(tmpdir(), 'no-koffi-here'), 'darwin')).toEqual({ kind: 'unavailable' })
    expect(methodWithKoffi(join(tmpdir(), 'no-koffi-here'), 'win32')).toEqual({ kind: 'unavailable' })
    expect(methodWithKoffi('/nowhere', 'freebsd')).toEqual({ kind: 'unavailable' })
    expect(koffiProblem('/nowhere', 'linux')).toBeUndefined()
    expect(koffiProblem(join(tmpdir(), 'no-koffi-here'), 'darwin')).toMatch(/Cannot find module/)
    if (KOFFI !== undefined && process.platform === 'darwin') expect(koffiProblem(KOFFI)).toBeUndefined()
  })

  it('refuses on Windows a name that is another name there', () => {
    for (const name of ['a:b', '.git.', 'x ', 'GIT~1', 'gi1a2b~1', 'a\\b', 'a*b', 'con\u0001']) expect(windowsRefusal(name), name).toBeDefined()
    for (const name of ['readme.md', 'a~b', '.github', 'x.y.z', 'longer-name~1.txt', 'backup~1.tar.gz', 'v~1.json5', 'notes~2024-01.md']) expect(windowsRefusal(name), name).toBeUndefined()
    // The shape of a short name, which NTFS may give another file: refused for undo.
    for (const name of ['foo~1.txt', 'PROGRA~1', 'abcde~12.c']) expect(looksShort(name), name).toBe(true)
    for (const name of ['abcdef~12.c', 'foo~1.text', 'a~b']) expect(looksShort(name), name).toBe(false)
  })

  it('names Windows paths the NT way, and back', () => {
    expect(ntPath('C:\\Users\\me\\proj')).toBe('\\??\\C:\\Users\\me\\proj')
    expect(ntPath('\\\\server\\share\\proj')).toBe('\\??\\UNC\\server\\share\\proj')
    expect(() => ntPath('relative\\proj')).toThrow()
    expect(() => ntPath('\\\\?\\C:\\x')).toThrow()
    expect(dosPath('\\\\?\\C:\\Users\\me')).toBe('C:\\Users\\me')
    expect(dosPath('\\\\?\\UNC\\server\\share\\x')).toBe('\\\\server\\share\\x')
  })

  it('tells which macOS has O_NOFOLLOW_ANY', () => {
    expect(hasNoFollowAny('19.6.0')).toBe(false)
    expect(hasNoFollowAny('20.1.0')).toBe(true)
    expect(hasNoFollowAny('24.5.0')).toBe(true)
  })

  it.runIf(method !== undefined && process.platform === 'darwin')('refuses a name that is .git on a Mac', () => {
    if (method?.kind !== 'at') return
    for (const name of ['.GIT', '.git\u200c', '\ufeff.Git']) expect(method.files.refusal(name), name).toBeDefined()
    expect(method.files.refusal('.gitignore')).toBeUndefined()
  })

  it('says that undo makes no links on Windows', () => {
    expect(NO_LINKS_HERE).toMatch(/Windows/)
    expect(existsSync(FD_FOLDER) || process.platform === 'win32').toBe(true)
  })
})
