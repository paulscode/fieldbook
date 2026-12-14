import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changeOf, isGitName, kindOfIdentity, looksLikeGitDir, moveAside, NestedGitWatch, openFolder, QUARANTINE_README, quarantineName, readFolders, WatchBudget } from '../src/nested-git.ts'
import type { Degraded } from '../src/nested-git.ts'
import { NestedGitGuard } from '../src/agent/nested-git-guard.ts'
import type { NestedGitGuardOptions, NestedGitNotice } from '../src/agent/nested-git-guard.ts'
import { testFolder } from './test-folder.ts'

/** Moving aside needs /proc/self/fd (no-follow.ts): elsewhere the guard only says what it found. */
const MOVES = process.platform === 'linux'
/** Permissions keep root out of nothing: the tests of unreadable folders mean nothing as root. */
const ROOT = process.getuid?.() === 0

let root = ''
let project = ''
beforeEach(async () => {
  root = await mkdtemp(join(testFolder(), 'fieldbook-nested-git-'))
  project = join(root, 'project')
  await mkdir(project)
})
afterEach(async () => {
  // Folders a test left unreadable or unwritable: made removable again.
  await chmodAll(root)
  await rm(root, { recursive: true, force: true })
})

async function chmodAll(folder: string): Promise<void> {
  await chmod(folder, 0o755).catch(() => undefined)
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) if (entry.isDirectory()) await chmodAll(join(folder, entry.name))
}

/** A repository's folder as a command would plant it, with a configuration that names a program. */
async function plant(folder: string): Promise<void> {
  await mkdir(join(folder, 'objects'), { recursive: true })
  await mkdir(join(folder, 'refs', 'heads'), { recursive: true })
  await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(folder, 'config'), '[core]\n\tfsmonitor = touch /nowhere/pwned; false\n')
}

/**
 * A repository planted whole at `target`: made outside the project, then moved into place, as the watch moves a `.git`
 * aside before a plant made in place would have finished.
 */
async function place(target: string): Promise<void> {
  const stage = join(root, `stage-${Math.random().toString(16).slice(2)}`)
  await plant(stage)
  await mkdir(join(target, '..'), { recursive: true })
  await rename(stage, target)
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The names in a folder that begin with `.git`, in any case. */
async function gits(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => name.toLowerCase().startsWith('.git')).sort()
}

/** Whether the folder's `.git` was moved aside: one name, the quarantine's. */
async function movedAside(folder: string): Promise<boolean> {
  const names = await gits(folder).catch(() => [])
  return names.length === 1 && names[0]?.startsWith('.git.fieldbook-quarantine-') === true
}

describe('the names', () => {
  it('takes .git in any case, and nothing else', () => {
    expect(['.git', '.GIT', '.Git'].map(isGitName)).toEqual([true, true, true])
    expect(['.gitignore', 'git', '.git ', '.gitmodules', '.git.fieldbook-quarantine-x'].map(isGitName)).toEqual([false, false, false, false, false])
  })

  it('moves aside to a name with the time, in UTC, and a random part', () => {
    expect(quarantineName(new Date('2026-12-05T17:18:50.123Z'))).toMatch(/^\.git\.fieldbook-quarantine-20261205T171850Z-[0-9a-f]{8}$/)
    expect(quarantineName(new Date(0), 'config')).toMatch(/^config\.fieldbook-quarantine-/)
    expect(quarantineName(new Date(0))).not.toBe(quarantineName(new Date(0)))
  })

  it('takes a folder for a git directory as git does: HEAD, with objects and refs, or commondir', () => {
    expect(looksLikeGitDir(['HEAD', 'objects', 'refs', 'config'])).toBe(true)
    expect(looksLikeGitDir(['head', 'Objects', 'REFS'])).toBe(true)
    expect(looksLikeGitDir(['HEAD', 'commondir'])).toBe(true)
    expect(looksLikeGitDir(['HEAD', 'objects'])).toBe(false)
    expect(looksLikeGitDir(['objects', 'refs', 'HEAD.fieldbook-quarantine-x'])).toBe(false)
  })

  it('takes a changed path as the .git it is or is in, or the folder it may make a git directory', () => {
    expect(changeOf('docs/.git')).toEqual({ git: 'docs/.git' })
    expect(changeOf('docs/.GIT/config')).toEqual({ git: 'docs/.GIT' })
    expect(changeOf('a\\b\\.git\\hooks\\x')).toEqual({ git: 'a/b/.git' })
    expect(changeOf('docs/HEAD')).toEqual({ gitdir: 'docs' })
    expect(changeOf('refs')).toEqual({ gitdir: '' })
    expect(changeOf('docs/.gitignore')).toBeUndefined()
    // A folder of that name the guard did not make is an ordinary folder.
    expect(changeOf('q/.git.fieldbook-quarantine-x/sub/.git')).toEqual({ git: 'q/.git.fieldbook-quarantine-x/sub/.git' })
  })
})

describe('readFolders', () => {
  it('finds every .git at any depth, the top included, folders, files and links, and the folders shaped like a git directory; not inside a .git, nor through a link', async () => {
    await plant(join(project, '.git'))
    await plant(join(project, 'a', 'b', '.git'))
    await mkdir(join(project, 'sub'), { recursive: true })
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../a/b/.git\n')
    await mkdir(join(project, 'up'))
    await plant(join(project, 'up', '.GIT'))
    await mkdir(join(project, 'linked'))
    await symlink('../a/b/.git', join(project, 'linked', '.git'))
    await plant(join(project, 'bare'))
    // Not looked into: a .git's own folders, a link to a folder.
    await plant(join(project, '.git', 'modules', 'x', '.git'))
    await plant(join(root, 'outside', '.git'))
    await symlink(join(root, 'outside'), join(project, 'out'))
    const reading = await readFolders(project)
    expect(reading.complete).toBe(true)
    expect([...reading.gits.keys()].sort()).toEqual(['.git', 'a/b/.git', 'linked/.git', 'sub/.git', 'up/.GIT'])
    expect([...reading.gitdirs.keys()]).toEqual(['bare'])
    expect(kindOfIdentity(reading.gits.get('a/b/.git') ?? '')).toBe('folder')
    expect(kindOfIdentity(reading.gits.get('sub/.git') ?? '')).toBe('file')
    expect(kindOfIdentity(reading.gits.get('linked/.git') ?? '')).toBe('link')
  })

  it('goes into a folder named like a quarantine that it was not told to skip (M1), and not into one it was', async () => {
    await plant(join(project, 'q', '.git.fieldbook-quarantine-x', 'deeper', '.git'))
    await plant(join(project, 'own.fieldbook-quarantine-y', '.git'))
    const own = await stat(join(project, 'own.fieldbook-quarantine-y'))
    const reading = await readFolders(project, { skip: (key) => key === `${own.dev}:${own.ino}` })
    expect([...reading.gits.keys()]).toEqual(['q/.git.fieldbook-quarantine-x/deeper/.git'])
  })

  it.skipIf(!MOVES || ROOT)('looks into a folder its owner may not read or search, giving it back u+rx (M3)', async () => {
    await plant(join(project, 'hidden', 'deep', '.git'))
    await chmod(join(project, 'hidden', 'deep'), 0o311)
    await chmod(join(project, 'hidden'), 0o100)
    const reading = await readFolders(project)
    expect([...reading.gits.keys()]).toEqual(['hidden/deep/.git'])
    expect(reading.opened.sort()).toEqual(['hidden', 'hidden/deep'])
    // Its owner's read and search added, nothing else changed.
    expect((await stat(join(project, 'hidden', 'deep'))).mode & 0o777).toBe(0o711)
    expect((await stat(join(project, 'hidden'))).mode & 0o777).toBe(0o500)
  })

  it('stops at its limit of folders, and says it did not read them all', async () => {
    await mkdir(join(project, 'a', 'b', 'c'), { recursive: true })
    expect((await readFolders(project, { maxFolders: 2 })).complete).toBe(false)
  })
  it.skipIf(!MOVES || ROOT)('reads a folder made unreadable between its opening and its reading (a command\'s chmod 311), given back u+rx; not said to be unreadable', async () => {
    await plant(join(project, 'hid', 'x', '.git'))
    let calls = 0
    // Once, as a command would: the folder is watched again (called again) once given back.
    const read = await openFolder(project, 'hid/x', undefined, () => {
      if ((calls += 1) === 1) chmodSync(join(project, 'hid', 'x'), 0o311)
      return undefined
    })
    if (typeof read === 'string') throw new Error(`not read: ${read}`)
    await read.handle?.close()
    expect(read.entries.map((entry) => entry.name)).toEqual(['.git'])
    expect(read.opened).toBe(true)
    expect(calls).toBe(2)
    expect((await stat(join(project, 'hid', 'x'))).mode & 0o777).toBe(0o711)
  })
})

describe.skipIf(!MOVES)('moveAside', () => {
  it('moves a .git aside in its own folder, whole, made inert (its HEAD renamed, a note in it), and says where', async () => {
    await plant(join(project, 'docs', '.git'))
    const outcome = await moveAside(project, 'docs/.git', () => false, { inert: true })
    expect(outcome.outcome).toBe('moved')
    const [aside = ''] = await gits(join(project, 'docs'))
    expect(outcome.outcome === 'moved' && outcome.movedTo).toBe(`docs/${aside}`)
    const inside = await readdir(join(project, 'docs', aside))
    expect(inside).toContain(QUARANTINE_README)
    expect(inside).not.toContain('HEAD')
    expect(inside.some((name) => name.startsWith('HEAD.fieldbook-quarantine-'))).toBe(true)
    expect(looksLikeGitDir(inside)).toBe(false)
    expect(await readFile(join(project, 'docs', aside, 'config'), 'utf8')).toContain('fsmonitor')
  })

  it('moves a link itself, never what it leads to', async () => {
    await plant(join(root, 'elsewhere', '.git'))
    await mkdir(join(project, 'docs'))
    await symlink(join(root, 'elsewhere', '.git'), join(project, 'docs', '.git'))
    expect((await moveAside(project, 'docs/.git', () => false)).outcome).toBe('moved')
    expect(await gits(join(root, 'elsewhere'))).toEqual(['.git'])
  })

  it('keeps or leaves what it is told to, and says when there is none', async () => {
    await plant(join(project, 'a', '.git'))
    expect((await moveAside(project, 'a/.git', () => true)).outcome).toBe('kept')
    expect(await moveAside(project, 'a/.git', () => ({ leave: 'mine' }))).toMatchObject({ outcome: 'left', why: 'mine' })
    expect(await gits(join(project, 'a'))).toEqual(['.git'])
    expect((await moveAside(project, 'none/.git', () => false)).outcome).toBe('gone')
    expect((await moveAside(project, '../x/.git', () => false)).outcome).toBe('gone')
  })

  it('moves nothing outside the project through a folder on the way that is a link', async () => {
    await plant(join(root, 'mine', 'repo', '.git'))
    await symlink(join(root, 'mine', 'repo'), join(project, 'docs'))
    expect((await moveAside(project, 'docs/.git', () => false)).outcome).toBe('gone')
    expect(await gits(join(root, 'mine', 'repo'))).toEqual(['.git'])
  })

  it.skipIf(ROOT)('moves a .git out of a folder its owner may not write in, and gives that folder its mode back (M2)', async () => {
    await plant(join(project, 'docs', '.git'))
    await chmod(join(project, 'docs'), 0o555)
    expect((await moveAside(project, 'docs/.git', () => false)).outcome).toBe('moved')
    expect(await movedAside(join(project, 'docs'))).toBe(true)
    expect((await stat(join(project, 'docs'))).mode & 0o777).toBe(0o555)
  })

  it.skipIf(ROOT)('moves a .git out of a folder on the way its owner may not search (M3)', async () => {
    await plant(join(project, 'a', 'b', '.git'))
    await chmod(join(project, 'a', 'b'), 0o311)
    await chmod(join(project, 'a'), 0o000)
    expect((await moveAside(project, 'a/b/.git', () => false)).outcome).toBe('moved')
    expect(await movedAside(join(project, 'a', 'b'))).toBe(true)
  })
})

describe('moveAside, where nothing can be moved safely', () => {
  it('moves nothing, and says why', async () => {
    await plant(join(project, 'docs', '.git'))
    const outcome = await moveAside(project, 'docs/.git', () => false, { method: { kind: 'unavailable' } })
    expect(outcome).toMatchObject({ outcome: 'left', why: expect.stringMatching(/^there is no safe way on this system yet/) })
    expect(await gits(join(project, 'docs'))).toEqual(['.git'])
  })
})

describe.skipIf(!MOVES)('NestedGitWatch', () => {
  let watch: NestedGitWatch | undefined
  afterEach(() => watch?.close())

  function start(options: { budget?: WatchBudget } = {}): { found: string[]; gitdirs: string[]; degraded: (Degraded | undefined)[]; current: NestedGitWatch } {
    const found: string[] = []
    const gitdirs: string[] = []
    const degraded: (Degraded | undefined)[] = []
    watch = new NestedGitWatch(project, { found: (path) => found.push(path), gitdir: (path) => gitdirs.push(path), degraded: (why) => degraded.push(why) }, { recursive: false, ...options })
    return { found, gitdirs, degraded, current: watch }
  }

  it('begins with what is there, and reports each .git that comes: in a folder watched, in folders made since, moved into the name, and in a folder moved', async () => {
    await plant(join(project, '.git'))
    await plant(join(project, 'vendor', 'lib', '.git'))
    await mkdir(join(project, 'docs'))
    const { found, current } = start()
    expect([...(await current.start()).gits.keys()].sort()).toEqual(['.git', 'vendor/lib/.git'])
    expect(found).toEqual([])
    await place(join(project, 'docs', '.git'))
    await until(() => found.includes('docs/.git'), 'docs/.git')
    await plant(join(project, 'x', 'y', 'z', '.git'))
    await until(() => found.includes('x/y/z/.git'), 'x/y/z/.git')
    await plant(join(project, 'stage', 'repo'))
    await mkdir(join(project, 'web'))
    await rename(join(project, 'stage', 'repo'), join(project, 'web', '.Git'))
    await until(() => found.includes('web/.Git'), 'web/.Git')
    await rename(join(project, 'vendor'), join(project, 'third'))
    await until(() => found.includes('third/lib/.git'), 'third/lib/.git')
  })

  it('reports a folder that comes to look like a git directory', async () => {
    await mkdir(join(project, 'docs'))
    const { gitdirs, current } = start()
    await current.start()
    await mkdir(join(project, 'docs', 'objects'))
    await mkdir(join(project, 'docs', 'refs'))
    await writeFile(join(project, 'docs', 'HEAD'), 'ref: refs/heads/main\n')
    await until(() => gitdirs.includes('docs'), 'docs')
  })

  it('watches no .git, nothing through a link, and a folder replaced under a name it watched anew (S1)', async () => {
    await plant(join(project, '.git'))
    await mkdir(join(root, 'outside'))
    await symlink(join(root, 'outside'), join(project, 'out'))
    await mkdir(join(project, 'docs'))
    const { found, current } = start()
    await current.start()
    expect(current.size).toBe(2)
    await plant(join(project, '.git', 'modules', 'm', '.git'))
    await plant(join(root, 'outside', '.git'))
    // docs removed and made again (the same inode, often): its new self is watched.
    await rm(join(project, 'docs'), { recursive: true })
    await mkdir(join(project, 'docs'))
    await sleep(100)
    await writeFile(join(project, 'docs', '.git'), 'gitdir: x\n')
    await until(() => found.includes('docs/.git'), 'docs/.git')
    expect([...new Set(found)]).toEqual(['docs/.git'])
  })

  it('shares one budget of folders between watches, says when it is spent, and when every folder is watched again (S2)', async () => {
    await mkdir(join(project, 'a', 'b'), { recursive: true })
    const other = join(root, 'other')
    await mkdir(join(other, 'c'), { recursive: true })
    const budget = new WatchBudget(4)
    const { degraded, current } = start({ budget })
    await current.start()
    expect(budget.used).toBe(3)
    const second = new NestedGitWatch(other, { found: () => undefined, gitdir: () => undefined, degraded: () => undefined }, { recursive: false, budget })
    await second.start()
    expect(budget.used).toBe(4)
    expect(second.degraded).toEqual({ reason: 'budget', max: 4 })
    await mkdir(join(project, 'a', 'b', 'c'))
    await until(() => degraded.length === 1, 'degraded')
    expect(degraded[0]).toEqual({ reason: 'budget', max: 4 })
    second.close()
    expect(budget.used).toBe(3)
    await current.sweep()
    expect(budget.used).toBe(4)
    expect(degraded.at(-1)).toBeUndefined()
  })

  it.skipIf(ROOT)('reports a folder its owner could not read, given back u+rx, and a .git in it (M3)', async () => {
    const opened: string[] = []
    await mkdir(join(project, 'a'))
    const found: string[] = []
    watch = new NestedGitWatch(project, { found: (path) => found.push(path), gitdir: () => undefined, degraded: () => undefined, unreadable: (path) => opened.push(path) }, { recursive: false })
    await watch.start()
    await plant(join(root, 'stage', 'h', '.git'))
    await chmod(join(root, 'stage', 'h'), 0o311)
    await rename(join(root, 'stage', 'h'), join(project, 'a', 'h'))
    await until(() => found.includes('a/h/.git'), 'a/h/.git')
    expect(opened).toEqual(['a/h'])
  })
})

describe('NestedGitWatch, with the system watch of the whole tree (macOS)', () => {
  it('reports each .git that comes, and a git directory', async () => {
    await plant(join(project, '.git'))
    await mkdir(join(project, 'docs'))
    const found: string[] = []
    const gitdirs: string[] = []
    const watch = new NestedGitWatch(project, { found: (path) => found.push(path), gitdir: (path) => gitdirs.push(path), degraded: () => undefined }, { recursive: true })
    try {
      expect([...(await watch.start()).gits.keys()]).toEqual(['.git'])
      await plant(join(project, 'docs', 'a', '.git'))
      await until(() => found.includes('docs/a/.git'), 'docs/a/.git')
      await plant(join(project, 'bare'))
      await until(() => gitdirs.includes('bare'), 'bare')
    } finally {
      watch.close()
    }
  })
})

describe('NestedGitGuard', () => {
  let guard: NestedGitGuard | undefined
  const logged: string[] = []
  afterEach(async () => {
    await guard?.close()
    guard = undefined
    logged.length = 0
  })

  function make(options: Partial<NestedGitGuardOptions> = {}): NestedGitGuard {
    guard = new NestedGitGuard({ log: (line) => logged.push(line), graceMs: 50, jobsPollMs: 50, sweepMs: 50, recursive: false, isOverlay: async () => false, ...options })
    return guard
  }

  const notices = (): NestedGitNotice[] => [...(guard?.notices ?? [])]

  describe.skipIf(!MOVES)('on Linux, where it moves', () => {
    it('moves aside a .git that comes while a session runs, leaves those there before, and says so', async () => {
      await plant(join(project, '.git'))
      await plant(join(project, 'vendor', 'lib', '.git'))
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await place(join(project, 'docs', '.git'))
      await until(() => movedAside(join(project, 'docs')), 'docs/.git moved')
      await until(() => notices().length === 1, 'the notice')
      expect(notices()[0]).toMatchObject({ folder: project, path: 'docs/.git', kind: 'folder', outcome: 'moved', movedTo: expect.stringMatching(/^docs\/\.git\.fieldbook-quarantine-/) })
      expect(await gits(project)).toEqual(['.git'])
      expect(await gits(join(project, 'vendor', 'lib'))).toEqual(['.git'])
    })

    it('finds a .git planted in a folder named like a quarantine, but does not look into its own again (M1)', async () => {
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await place(join(project, 'a', '.git'))
      await until(() => movedAside(join(project, 'a')), 'a/.git moved')
      await guard.settled()
      const [aside = ''] = await gits(join(project, 'a'))
      await place(join(project, 'a', aside, 'inner', '.git'))
      await place(join(project, 'b', '.git.fieldbook-quarantine-20261205T000000Z-00000000', 'deeper', '.git'))
      await until(() => movedAside(join(project, 'b', '.git.fieldbook-quarantine-20261205T000000Z-00000000', 'deeper')), 'the .git in a folder named like a quarantine moved')
      await guard.settled()
      expect(await gits(join(project, 'a', aside, 'inner'))).toEqual(['.git'])
    })

    it.skipIf(ROOT)('moves a .git out of a folder made unwritable, and one in a folder made unreadable, and says what it opened (M2, M3)', async () => {
      await mkdir(join(project, 'ro'))
      await mkdir(join(project, 'hid'))
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await plant(join(root, 'stage1'))
      await chmod(join(project, 'ro'), 0o555)
      await chmod(join(project, 'ro'), 0o755)
      await rename(join(root, 'stage1'), join(project, 'ro', '.git'))
      await chmod(join(project, 'ro'), 0o555)
      await plant(join(root, 'stage2', 'x', '.git'))
      await chmod(join(root, 'stage2', 'x'), 0o311)
      await rename(join(root, 'stage2', 'x'), join(project, 'hid', 'x'))
      await until(() => movedAside(join(project, 'ro')), 'ro/.git moved')
      await until(() => movedAside(join(project, 'hid', 'x')), 'hid/x/.git moved')
      await guard.settled()
      expect(notices().map((notice) => [notice.path, notice.kind, notice.outcome]).sort()).toEqual([
        ['hid/x', 'unreadable', 'opened'],
        ['hid/x/.git', 'folder', 'moved'],
        ['ro/.git', 'folder', 'moved'],
      ])
    })

    it('moves the HEAD of a folder made to look like a git directory, below the top, and leaves one that was there (open question 2)', async () => {
      await plant(join(project, 'mine-bare'))
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await place(join(project, 'docs'))
      await until(async () => !(await readdir(join(project, 'docs')).catch(() => ['HEAD'])).includes('HEAD'), 'docs/HEAD moved')
      expect(notices()[0]).toMatchObject({ path: 'docs', kind: 'gitdir', outcome: 'moved', movedTo: expect.stringMatching(/^docs\/HEAD\.fieldbook-quarantine-/) })
      expect(await readdir(join(project, 'mine-bare'))).toContain('HEAD')
    })

    it('moves aside a changed config or hook of a repository nested before, and leaves the rest of it (open question 1)', async () => {
      await plant(join(project, 'vendor', 'lib', '.git'))
      await mkdir(join(project, 'vendor', 'lib', '.git', 'hooks'))
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await writeFile(join(project, 'vendor', 'lib', '.git', 'config'), '[core]\n\tfsmonitor = touch /nowhere/again; false\n')
      await until(async () => !(await readdir(join(project, 'vendor', 'lib', '.git'))).includes('config'), 'the config moved')
      await writeFile(join(project, 'vendor', 'lib', '.git', 'hooks', 'post-checkout'), '#!/bin/sh\n', { mode: 0o755 })
      await until(async () => !(await readdir(join(project, 'vendor', 'lib', '.git', 'hooks'))).includes('post-checkout'), 'the hook moved')
      await writeFile(join(project, 'vendor', 'lib', '.git', 'index'), 'x')
      guard.turnEnded(project)
      await guard.settled()
      expect(await readdir(join(project, 'vendor', 'lib', '.git'))).toContain('index')
      expect(notices().map((notice) => notice.path).sort()).toEqual(['vendor/lib/.git/config', 'vendor/lib/.git/hooks/post-checkout'])
      expect(notices().every((notice) => notice.kind === 'repo-file' && notice.outcome === 'moved')).toBe(true)
    })

    it('leaves a .git that was there moved elsewhere in the project, but not a second name of a .git file', async () => {
      await plant(join(project, 'vendor', 'lib', '.git'))
      await mkdir(join(project, 'sub'))
      await writeFile(join(project, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n')
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await rename(join(project, 'vendor'), join(project, 'third'))
      await mkdir(join(project, 'other'))
      await link(join(project, 'sub', '.git'), join(project, 'other', '.git'))
      await until(() => movedAside(join(project, 'other')), 'other/.git moved')
      await guard.settled()
      expect(await gits(join(project, 'third', 'lib'))).toEqual(['.git'])
      expect(await gits(join(project, 'sub'))).toEqual(['.git'])
      expect(notices().map((notice) => notice.path)).toEqual(['other/.git'])
    })

    it('moves a .git file that was there once it names another folder', async () => {
      await mkdir(join(project, 'sub'))
      await writeFile(join(project, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n')
      const guard = make()
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await writeFile(join(project, 'sub', '.git'), 'gitdir: ../evil\n')
      await until(() => movedAside(join(project, 'sub')), 'sub/.git moved')
    })

    it('takes a .git born after the session began, there as the watch started, for a new one (S4)', async () => {
      const began = Date.now() - 1000
      await plant(join(project, 'early', '.git'))
      const born = await lstat(join(project, 'early', '.git'))
      const guard = make({ realBirthTimes: async () => true })
      guard.sessionStarted(project, 's1', { at: began })
      await guard.settled()
      // Where the file system keeps no birth time, nothing can be told.
      if (born.birthtimeMs > 0) expect(await movedAside(join(project, 'early'))).toBe(true)
    })

    it('leaves a .git born in the millisecond the session began, before it: that time is rounded down (S4)', async () => {
      await plant(join(project, 'early', '.git'))
      const born = await lstat(join(project, 'early', '.git'))
      const guard = make({ realBirthTimes: async () => true })
      // As on CI, where the session began a fraction of a millisecond after the .git was made: Date.now() gave the same
      // millisecond, rounded down, so the birth time was at or after it.
      guard.sessionStarted(project, 's1', { at: Math.floor(born.birthtimeMs) })
      await guard.settled()
      expect(await gits(join(project, 'early'))).toEqual(['.git'])
    })

    it('trusts no birth time on an overlay file system (S4)', async () => {
      await plant(join(project, 'early', '.git'))
      const guard = make({ realBirthTimes: async () => true, isOverlay: async () => true })
      guard.sessionStarted(project, 's1', { at: Date.now() - 1000 })
      await guard.settled()
      expect(await gits(join(project, 'early'))).toEqual(['.git'])
    })

    it('reads the folder through every few seconds while it cannot watch every folder, and warns until it is let go (S3, S6)', async () => {
      await mkdir(join(project, 'a', 'b'), { recursive: true })
      const warnings: string[][] = []
      const guard = make({ maxFolders: 1, warnings: (list) => warnings.push(list.map((warning) => warning.message)) })
      guard.sessionStarted(project, 's1')
      await guard.settled()
      expect(warnings.at(-1)?.[0]).toMatch(/has more folders than Fieldbook watches for a new \.git: it watches at most 1 folders at once, for every project together \(30,000, or a quarter/)
      await plant(join(project, 'a', 'b', '.git'))
      // No turn ends: the reading every few seconds finds it.
      await until(() => movedAside(join(project, 'a', 'b')), 'a/b/.git moved', 3000)
      guard.sessionStopped(project, 's1')
      await until(() => guard.watching.length === 0, 'the watch to stop')
      expect(warnings.at(-1)).toEqual([])
    })

    it("reads nothing through at a turn's end while it watches every folder (S5)", async () => {
      const guard = make()
      await mkdir(join(project, 'a'))
      guard.sessionStarted(project, 's1')
      await guard.settled()
      // A .git in a folder whose watch was dropped behind the guard's back would be found only by a reading.
      guard.turnEnded(project)
      await guard.settled()
      expect(logged.filter((line) => line.startsWith('nested-git: could not'))).toEqual([])
    })

    it('keeps watching after the session stops while a background command runs there, and lets go once none does', async () => {
      let jobs: boolean | 'unknown' = true
      const guard = make({ jobsIn: async () => jobs })
      guard.sessionStarted(project, 's1')
      await guard.settled()
      guard.sessionStopped(project, 's1')
      await sleep(200)
      expect(guard.watching).toEqual([project])
      await place(join(project, 'late', '.git'))
      await until(() => movedAside(join(project, 'late')), 'late/.git moved')
      jobs = 'unknown'
      await sleep(200)
      expect(guard.watching).toEqual([project])
      jobs = false
      // Let go of first, then read through once more, then closed.
      await until(() => guard.watching.length === 0 && guard.watchedFolders === 0, 'the watch to stop')
    })

    it('keeps watching while either of two sessions in the folder runs', async () => {
      const guard = make({ graceMs: 10_000 })
      guard.sessionStarted(project, 's1')
      guard.sessionStarted(project, 's2')
      await guard.settled()
      guard.sessionStopped(project, 's1')
      await sleep(100)
      await place(join(project, 'two', '.git'))
      await until(() => movedAside(join(project, 'two')), 'two/.git moved')
    })

    it('moves a .git once, and says so once, with sessions in a folder and one inside it', async () => {
      await mkdir(join(project, 'inner'))
      const guard = make()
      guard.sessionStarted(project, 's1')
      guard.sessionStarted(join(project, 'inner'), 's2')
      await guard.settled()
      await place(join(project, 'inner', 'x', '.git'))
      await until(() => movedAside(join(project, 'inner', 'x')), 'inner/x/.git moved')
      await guard.settled()
      await sleep(100)
      expect(notices()).toHaveLength(1)
    })

    it('watches again a folder a session starts in while its watch is stopping', async () => {
      const guard = make({ graceMs: 1 })
      guard.sessionStarted(project, 's1')
      await guard.settled()
      guard.sessionStopped(project, 's1')
      await sleep(20)
      guard.sessionStarted(project, 's2')
      await guard.settled()
      await place(join(project, 'again', '.git'))
      await until(() => movedAside(join(project, 'again')), 'again/.git moved')
    })

    it('moves a new .git at the top while a session runs; in the grace period after, only says so (open question 3)', async () => {
      const guard = make({ graceMs: 10_000, jobsIn: async () => false })
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await place(join(project, '.git'))
      await until(() => movedAside(project), 'the top .git moved')
      guard.sessionStopped(project, 's1')
      await guard.settled()
      await place(join(project, '.git'))
      await until(() => notices().length === 2, 'the second notice')
      expect(notices()[1]).toMatchObject({ path: '.git', outcome: 'left' })
      expect(await gits(project)).toContain('.git')
    })

    it('reads the folder through once more when dsh goes away, and stops', async () => {
      const guard = make({ maxFolders: 1 })
      await mkdir(join(project, 'a'))
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await plant(join(project, 'a', '.git'))
      await guard.detached()
      expect(guard.watching).toEqual([])
      expect(await movedAside(join(project, 'a'))).toBe(true)
    })

    it('gives the notices on the control socket, a long poll that ends with a change, of this supervisor only, and dismisses one', async () => {
      const guard = make()
      const handlers = guard.handlers()
      const first = (await handlers['nested-git-notices']?.({ waitMs: 0 })) as { instance: string; version: number; notices: NestedGitNotice[] }
      expect(first.notices).toEqual([])
      const elsewhere = (await handlers['nested-git-notices']?.({ after: first.version, instance: 'another', waitMs: 10_000 })) as { instance: string }
      expect(elsewhere.instance).toBe(first.instance)
      const waiting = handlers['nested-git-notices']?.({ after: first.version, instance: first.instance, waitMs: 10_000 }) as Promise<{ version: number; notices: NestedGitNotice[] }>
      guard.sessionStarted(project, 's1')
      await guard.settled()
      await place(join(project, 'docs', '.git'))
      const changed = await waiting
      expect(changed.version).toBeGreaterThan(first.version)
      expect(changed.notices.map((notice) => notice.path)).toEqual(['docs/.git'])
      const id = changed.notices[0]?.id ?? ''
      expect(await handlers['nested-git-dismiss']?.({ noticeId: id })).toEqual({ outcome: 'dismissed' })
      expect(await handlers['nested-git-dismiss']?.({ noticeId: id })).toEqual({ outcome: 'gone' })
      expect(() => handlers['nested-git-dismiss']?.({})).toThrow(/noticeId/)
    })
  })

  it('moves nothing where it cannot do so safely, and says so once', async () => {
    const guard = make({ method: { kind: 'unavailable' }, recursive: process.platform === 'darwin' })
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await plant(join(project, 'docs', '.git'))
    // Its watch, or the reading when the watch stops, finds it.
    guard.sessionStopped(project, 's1')
    await until(() => notices().length === 1, 'the notice')
    await guard.settled()
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toMatchObject({ path: 'docs/.git', outcome: 'left' })
    expect(await gits(join(project, 'docs'))).toEqual(['.git'])
  })

  it('watches nothing when off, nor for a session in Full access', async () => {
    const off = make({ off: true })
    off.sessionStarted(project, 's1')
    expect(off.watching).toEqual([])
    await off.close()
    const guard = make()
    guard.sessionStarted(project, 's1', { fullAccess: true })
    expect(guard.watching).toEqual([])
    expect(logged.some((line) => line.includes('Full access'))).toBe(true)
  })
})
