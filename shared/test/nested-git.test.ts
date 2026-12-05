import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findGitEntries, gitEntryOf, isGitName, isQuarantineName, kindOfIdentity, NestedGitWatch, quarantineEntry, quarantineName } from '../src/nested-git.ts'
import { NestedGitGuard } from '../src/agent/nested-git-guard.ts'
import type { NestedGitNotice } from '../src/agent/nested-git-guard.ts'
import { testFolder } from './test-folder.ts'

/** Moving a `.git` aside needs /proc/self/fd (no-follow.ts): elsewhere the guard only says what it found. */
const MOVES = process.platform === 'linux'

let root = ''
let project = ''
beforeEach(async () => {
  root = await mkdtemp(join(testFolder(), 'fieldbook-nested-git-'))
  project = join(root, 'project')
  await mkdir(project)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A repository's folder as a command would plant it, with a configuration that names a program. */
async function plant(folder: string): Promise<void> {
  await mkdir(join(folder, 'objects'), { recursive: true })
  await mkdir(join(folder, 'refs', 'heads'), { recursive: true })
  await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(folder, 'config'), '[core]\n\tfsmonitor = touch /nowhere/pwned; false\n')
}

/**
 * A repository planted whole at `target`: made outside the project, then moved into place, as the watch moves a
 * `.git` aside before a plant made in place would have finished.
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

/** The names in a folder that begin with `.git`, in any case. */
async function gits(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => name.toLowerCase().startsWith('.git')).sort()
}

describe('the names', () => {
  it('takes .git in any case, and nothing else', () => {
    expect(['.git', '.GIT', '.Git'].map(isGitName)).toEqual([true, true, true])
    expect(['.gitignore', 'git', '.git ', '.gitmodules', '.git.fieldbook-quarantine-x'].map(isGitName)).toEqual([false, false, false, false, false])
  })

  it('takes a changed path as the .git it is or is in', () => {
    expect(gitEntryOf('docs/.git')).toBe('docs/.git')
    expect(gitEntryOf('docs/.GIT/config')).toBe('docs/.GIT')
    expect(gitEntryOf('a\\b\\.git\\hooks\\x')).toBe('a/b/.git')
    expect(gitEntryOf('.git/index')).toBe('.git')
    expect(gitEntryOf('docs/.gitignore')).toBeUndefined()
    expect(gitEntryOf('docs/.git.fieldbook-quarantine-x/config')).toBeUndefined()
    expect(gitEntryOf('q/.git.fieldbook-quarantine-x/sub/.git')).toBeUndefined()
  })

  it('moves aside to a name with the time, in UTC, and a random part', () => {
    const name = quarantineName(new Date('2026-12-05T17:18:50.123Z'))
    expect(name).toMatch(/^\.git\.fieldbook-quarantine-20261205T171850Z-[0-9a-f]{8}$/)
    expect(isQuarantineName(name)).toBe(true)
    expect(isGitName(name)).toBe(false)
    expect(quarantineName(new Date(0))).not.toBe(quarantineName(new Date(0)))
  })
})

describe('findGitEntries', () => {
  it('finds every .git at any depth, the top included, folders, files and links; not inside a .git, a quarantined folder, or through a link', async () => {
    await plant(join(project, '.git'))
    await plant(join(project, 'a', 'b', '.git'))
    await mkdir(join(project, 'sub'), { recursive: true })
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../a/b/.git\n')
    await mkdir(join(project, 'up'))
    await plant(join(project, 'up', '.GIT'))
    await mkdir(join(project, 'linked'))
    await symlink('../a/b/.git', join(project, 'linked', '.git'))
    // Not looked into: a .git's own folders, a quarantined folder, a link to a folder.
    await plant(join(project, '.git', 'modules', 'x', '.git'))
    await plant(join(project, 'q', '.git.fieldbook-quarantine-x', 'deeper', '.git'))
    await plant(join(root, 'outside', '.git'))
    await symlink(join(root, 'outside'), join(project, 'out'))
    const { entries, complete } = await findGitEntries(project)
    expect(complete).toBe(true)
    expect([...entries.keys()].sort()).toEqual(['.git', 'a/b/.git', 'linked/.git', 'sub/.git', 'up/.GIT'])
    expect(kindOfIdentity(entries.get('a/b/.git') ?? '')).toBe('folder')
    expect(kindOfIdentity(entries.get('sub/.git') ?? '')).toBe('file')
    expect(kindOfIdentity(entries.get('linked/.git') ?? '')).toBe('link')
  })

  it("changes a file's identity with its content, and a link's with its target", async () => {
    await mkdir(join(project, 'sub'))
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../one\n')
    const first = (await findGitEntries(project)).entries.get('sub/.git')
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../two\n')
    expect((await findGitEntries(project)).entries.get('sub/.git')).not.toBe(first)
    await symlink('one', join(project, '.git'))
    const link1 = (await findGitEntries(project)).entries.get('.git')
    await rm(join(project, '.git'))
    await symlink('two', join(project, '.git'))
    expect((await findGitEntries(project)).entries.get('.git')).not.toBe(link1)
  })

  it('stops at its limit of folders, and says it did not read them all', async () => {
    await mkdir(join(project, 'a', 'b', 'c'), { recursive: true })
    expect((await findGitEntries(project, { maxFolders: 2 })).complete).toBe(false)
  })
})

describe('quarantineEntry', () => {
  it.skipIf(!MOVES)('moves a .git aside in its own folder, whole, and says where', async () => {
    await plant(join(project, 'docs', '.git'))
    const outcome = await quarantineEntry(project, 'docs/.git', () => false)
    expect(outcome.outcome).toBe('moved')
    const names = await gits(join(project, 'docs'))
    expect(names).toHaveLength(1)
    expect(outcome.outcome === 'moved' && outcome.movedTo).toBe(`docs/${names[0] ?? ''}`)
    expect(await readFile(join(project, 'docs', names[0] ?? '', 'config'), 'utf8')).toContain('fsmonitor')
  })

  it.skipIf(!MOVES)('moves a link itself, never what it leads to', async () => {
    await plant(join(root, 'elsewhere', '.git'))
    await mkdir(join(project, 'docs'))
    await symlink(join(root, 'elsewhere', '.git'), join(project, 'docs', '.git'))
    expect((await quarantineEntry(project, 'docs/.git', () => false)).outcome).toBe('moved')
    expect(await gits(join(root, 'elsewhere'))).toEqual(['.git'])
  })

  it.skipIf(!MOVES)('leaves one it is told to keep, and says when there is none', async () => {
    await plant(join(project, '.git'))
    expect((await quarantineEntry(project, '.git', () => true)).outcome).toBe('kept')
    expect(await gits(project)).toEqual(['.git'])
    expect((await quarantineEntry(project, 'none/.git', () => false)).outcome).toBe('gone')
    expect((await quarantineEntry(project, 'docs/notgit', () => false)).outcome).toBe('gone')
    expect((await quarantineEntry(project, '../x/.git', () => false)).outcome).toBe('gone')
  })

  it.skipIf(!MOVES)('moves nothing outside the project through a folder on the way that is a link', async () => {
    await plant(join(root, 'mine', 'repo', '.git'))
    await symlink(join(root, 'mine', 'repo'), join(project, 'docs'))
    expect((await quarantineEntry(project, 'docs/.git', () => false)).outcome).toBe('gone')
    expect(await gits(join(root, 'mine', 'repo'))).toEqual(['.git'])
  })

  it('moves nothing on a system with no safe way to, and says why', async () => {
    await plant(join(project, 'docs', '.git'))
    const outcome = await quarantineEntry(project, 'docs/.git', () => false, { method: { kind: 'unavailable' } })
    expect(outcome.outcome).toBe('left')
    expect(await gits(join(project, 'docs'))).toEqual(['.git'])
  })
})

describe('NestedGitWatch', () => {
  let watch: NestedGitWatch | undefined
  afterEach(() => watch?.close())

  function start(options: { maxFolders?: number } = {}): { found: string[]; degraded: string[]; begin: () => Promise<Map<string, string>> } {
    const found: string[] = []
    const degraded: string[] = []
    // One watch per folder, as on Linux, on every system the tests run on.
    watch = new NestedGitWatch(project, { found: (path) => found.push(path), degraded: (why) => degraded.push(why) }, { recursive: false, ...options })
    const current = watch
    return { found, degraded, begin: () => current.start() }
  }

  it('begins with the .git entries there, and reports each that comes: in a folder watched, in folders made since, and moved into the name', async () => {
    await plant(join(project, '.git'))
    await plant(join(project, 'vendor', 'lib', '.git'))
    await mkdir(join(project, 'docs'))
    const { found, begin } = start()
    const initial = await begin()
    expect([...initial.keys()].sort()).toEqual(['.git', 'vendor/lib/.git'])
    expect(found).toEqual([])
    await plant(join(project, 'docs', '.git'))
    await until(() => found.includes('docs/.git'), 'docs/.git')
    // mkdir -p of a deep tree at once: each folder is watched, then read.
    await plant(join(project, 'x', 'y', 'z', '.git'))
    await until(() => found.includes('x/y/z/.git'), 'x/y/z/.git')
    // Made elsewhere in the project, then moved into the name.
    await plant(join(project, 'stage', 'repo'))
    await mkdir(join(project, 'web'))
    await rename(join(project, 'stage', 'repo'), join(project, 'web', '.Git'))
    await until(() => found.includes('web/.Git'), 'web/.Git')
    // A folder moved, with a .git in it: reported at its new place.
    await rename(join(project, 'vendor'), join(project, 'third'))
    await until(() => found.includes('third/lib/.git'), 'third/lib/.git')
  })

  it('watches no .git, no quarantined folder and nothing through a link', async () => {
    await plant(join(project, '.git'))
    await mkdir(join(project, 'q', '.git.fieldbook-quarantine-x'), { recursive: true })
    await mkdir(join(root, 'outside'))
    await symlink(join(root, 'outside'), join(project, 'out'))
    const { found, begin } = start()
    await begin()
    expect(watch?.size).toBe(2)
    await plant(join(project, '.git', 'modules', 'm', '.git'))
    await plant(join(project, 'q', '.git.fieldbook-quarantine-x', '.git'))
    await plant(join(root, 'outside', '.git'))
    await mkdir(join(project, 'later'))
    await writeFile(join(project, 'later', '.git'), 'gitdir: x\n')
    await until(() => found.includes('later/.git'), 'later/.git')
    // Once or more (made, then written): never another.
    expect([...new Set(found)]).toEqual(['later/.git'])
  })

  it("with the system's own watch of the whole tree (macOS's), reports each .git that comes, or changes inside one", async () => {
    await plant(join(project, '.git'))
    await mkdir(join(project, 'docs'))
    const found: string[] = []
    watch = new NestedGitWatch(project, { found: (path) => found.push(path), degraded: () => undefined }, { recursive: true })
    expect([...(await watch.start()).keys()]).toEqual(['.git'])
    await plant(join(project, 'docs', 'a', '.git'))
    await until(() => found.includes('docs/a/.git'), 'docs/a/.git')
  })

  it('says once when the project has more folders than it watches, and still reads them all at the start', async () => {
    await plant(join(project, 'a', 'b', 'c', '.git'))
    const { degraded, begin } = start({ maxFolders: 2 })
    const initial = await begin()
    expect([...initial.keys()]).toEqual(['a/b/c/.git'])
    expect(watch?.size).toBe(2)
    expect(degraded).toHaveLength(1)
    expect(degraded[0]).toMatch(/more than 2 folders/)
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

  function make(options: Partial<ConstructorParameters<typeof NestedGitGuard>[0]> = {}): NestedGitGuard {
    guard = new NestedGitGuard({ log: (line) => logged.push(line), graceMs: 50, jobsPollMs: 50, ...options })
    return guard
  }

  it.skipIf(!MOVES)('moves aside a .git that comes while a session runs, leaves those there before, and says so in a notice', async () => {
    await plant(join(project, '.git'))
    await plant(join(project, 'vendor', 'lib', '.git'))
    const guard = make()
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await place(join(project, 'docs', '.git'))
    await until(async () => (await gits(join(project, 'docs')))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 'docs/.git moved')
    await until(() => guard.notices.length === 1, 'the notice')
    const notice = guard.notices[0] as NestedGitNotice
    expect(notice).toMatchObject({ folder: project, path: 'docs/.git', kind: 'folder', outcome: 'moved' })
    expect(notice.movedTo).toMatch(/^docs\/\.git\.fieldbook-quarantine-/)
    expect(await gits(project)).toEqual(['.git'])
    expect(await gits(join(project, 'vendor', 'lib'))).toEqual(['.git'])
    // The top's own is left, whatever happens to it.
    await rm(join(project, '.git'), { recursive: true })
    await place(join(project, '.git'))
    guard.turnEnded(project)
    await guard.settled()
    expect(await gits(project)).toEqual(['.git'])
  })

  it.skipIf(!MOVES)('leaves a .git that was there moved elsewhere in the project, but not a second name of a .git file', async () => {
    await plant(join(project, 'vendor', 'lib', '.git'))
    await mkdir(join(project, 'sub'))
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n')
    const guard = make()
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await rename(join(project, 'vendor'), join(project, 'third'))
    await mkdir(join(project, 'other'))
    await link(join(project, 'sub', '.git'), join(project, 'other', '.git'))
    await until(async () => (await gits(join(project, 'other')))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 'other/.git moved')
    await guard.settled()
    expect(await gits(join(project, 'third', 'lib'))).toEqual(['.git'])
    expect(await gits(join(project, 'sub'))).toEqual(['.git'])
    expect(guard.notices.map((notice) => notice.path)).toEqual(['other/.git'])
  })

  it.skipIf(!MOVES)('moves a .git file that was there once it names another folder', async () => {
    await mkdir(join(project, 'sub'))
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n')
    const guard = make()
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await writeFile(join(project, 'sub', '.git'), 'gitdir: ../evil\n')
    await until(async () => (await gits(join(project, 'sub')))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 'sub/.git moved')
  })

  it.skipIf(!MOVES)('finds at the end of a turn what the watch did not see', async () => {
    const guard = make({ maxFolders: 1 })
    await mkdir(join(project, 'a', 'b'), { recursive: true })
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await plant(join(project, 'a', 'b', '.git'))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await gits(join(project, 'a', 'b'))).toEqual(['.git'])
    guard.turnEnded(project)
    await guard.settled()
    expect((await gits(join(project, 'a', 'b')))[0]).toMatch(/^\.git\.fieldbook-quarantine-/)
  })

  it.skipIf(!MOVES)('keeps watching after the session stops while a background command runs there, and lets go once none does', async () => {
    let jobs: boolean | 'unknown' = true
    const guard = make({ jobsIn: async () => jobs })
    guard.sessionStarted(project, 's1')
    await guard.settled()
    guard.sessionStopped(project, 's1')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(guard.watching).toEqual([project])
    await place(join(project, 'late', '.git'))
    await until(async () => (await gits(join(project, 'late')))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 'late/.git moved')
    jobs = 'unknown'
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(guard.watching).toEqual([project])
    jobs = false
    await until(() => guard.watching.length === 0, 'the watch to stop')
    // A session that starts again watches again, from what is there now.
    guard.sessionStarted(project, 's2')
    expect(guard.watching).toEqual([project])
  })

  it.skipIf(!MOVES)('reads the folder through once more when dsh goes away, and stops', async () => {
    const guard = make({ maxFolders: 1 })
    await mkdir(join(project, 'a'))
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await plant(join(project, 'a', '.git'))
    await guard.detached()
    expect(guard.watching).toEqual([])
    expect((await gits(join(project, 'a')))[0]).toMatch(/^\.git\.fieldbook-quarantine-/)
  })

  it('moves nothing where it cannot do so safely, and says so once', async () => {
    const guard = make({ method: { kind: 'unavailable' } })
    guard.sessionStarted(project, 's1')
    await guard.settled()
    await plant(join(project, 'docs', '.git'))
    await until(() => guard.notices.length === 1, 'the notice')
    guard.turnEnded(project)
    await guard.settled()
    expect(guard.notices).toHaveLength(1)
    expect(guard.notices[0]).toMatchObject({ path: 'docs/.git', outcome: 'left' })
    expect(await gits(join(project, 'docs'))).toEqual(['.git'])
  })

  it('watches nothing when off', async () => {
    const guard = make({ off: true })
    guard.sessionStarted(project, 's1')
    expect(guard.watching).toEqual([])
  })

  it.skipIf(!MOVES)('gives the notices on the control socket, a long poll that ends with a change, and dismisses one', async () => {
    const guard = make()
    const handlers = guard.handlers()
    const first = (await handlers['nested-git-notices']?.({ waitMs: 0 })) as { version: number; notices: NestedGitNotice[] }
    expect(first.notices).toEqual([])
    const waiting = handlers['nested-git-notices']?.({ after: first.version, waitMs: 10_000 }) as Promise<{ version: number; notices: NestedGitNotice[] }>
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
    expect(guard.notices).toEqual([])
  })

  it.skipIf(!MOVES)('warns, for the status answer, when a folder cannot be watched whole', async () => {
    const warnings: string[] = []
    const guard = make({ maxFolders: 1, warnings: (list) => warnings.push(...list.map((warning) => warning.code)) })
    await mkdir(join(project, 'a'))
    guard.sessionStarted(project, 's1')
    await guard.settled()
    expect(warnings).toEqual(['nested-git-watch'])
  })
})
