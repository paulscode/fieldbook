// The watch of a folder, and what a command does to it at the very moments the watch makes its own moves: stand-ins
// for the system's watch (fs.watch) and for reading a folder (readdir) that act on the folder just then. What the watch
// is told before its watch is made it cannot be told by the system, so a folder must be read after its watch is made,
// never before; and a folder whose mode a command changes between two of the guard's steps must still be read.
import type * as nodeFs from 'node:fs'
import { chmodSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import type * as nodeFsPromises from 'node:fs/promises'
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testFolder } from './test-folder.ts'

/** What the stand-ins do, each once, to a folder by its name; and the name each folder was watched by. */
const stand = vi.hoisted(() => ({
  /** As the watch of the folder is made. */
  onWatch: new Map<string, (folder: string) => void>(),
  /** The /proc name (the descriptor's number) each folder was watched by. */
  watchedAs: new Map<string, string>(),
  /** A reading of the folder that fails with this code, without reading. */
  readFails: new Map<string, string>(),
  /** Just after a reading of the folder. */
  afterRead: new Map<string, (folder: string) => void>(),
}))

/** The folder a path names: a held folder's /proc name, or itself. */
function folderOf(fs: typeof nodeFs, path: unknown): string | undefined {
  try {
    return typeof path === 'string' ? fs.realpathSync(path) : undefined
  } catch {
    return undefined
  }
}

function take<T>(map: Map<string, T>, folder: string | undefined): T | undefined {
  if (folder === undefined) return undefined
  const value = map.get(basename(folder))
  map.delete(basename(folder))
  return value
}

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof nodeFs>()
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      const [path] = args
      const folder = folderOf(fs, path)
      if (folder !== undefined && typeof path === 'string') stand.watchedAs.set(basename(folder), basename(path))
      take(stand.onWatch, folder)?.(folder as string)
      return fs.watch(...args)
    },
  }
})

vi.mock('node:fs/promises', async (original) => {
  const fsp = await original<typeof nodeFsPromises>()
  const fs = await vi.importActual<typeof nodeFs>('node:fs')
  return {
    ...fsp,
    readdir: (async (path: string, options?: unknown) => {
      const folder = folderOf(fs, path)
      const code = take(stand.readFails, folder)
      if (code !== undefined) throw Object.assign(new Error(`${code}, stand-in`), { code })
      const entries = await (fsp.readdir as (path: string, options?: unknown) => Promise<unknown>)(path, options)
      take(stand.afterRead, folder)?.(folder as string)
      return entries
    }) as typeof fsp.readdir,
  }
})

const { NestedGitWatch, openFolder, readFolders } = await import('../src/nested-git.ts')
const { NestedGitGuard } = await import('../src/agent/nested-git-guard.ts')
type Watch = InstanceType<typeof NestedGitWatch>
type Guard = InstanceType<typeof NestedGitGuard>

const LINUX = process.platform === 'linux'
const ROOT = process.getuid?.() === 0

let root = ''
let project = ''
let watch: Watch | undefined
let guard: Guard | undefined
beforeEach(async () => {
  root = await mkdtemp(join(testFolder(), 'fieldbook-nested-git-race-'))
  project = join(realpathSync(root), 'project')
  await mkdir(project)
  for (const map of [stand.onWatch, stand.watchedAs, stand.readFails, stand.afterRead]) map.clear()
})
afterEach(async () => {
  watch?.close()
  watch = undefined
  await guard?.close()
  guard = undefined
  await chmod(join(project, 'h'), 0o755).catch(() => undefined)
  await rm(root, { recursive: true, force: true })
})

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** A repository's folder as a command would plant it. */
function plant(folder: string): void {
  mkdirSync(join(folder, 'objects'), { recursive: true })
  mkdirSync(join(folder, 'refs', 'heads'), { recursive: true })
  writeFileSync(join(folder, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(folder, 'config'), '[core]\n\trepositoryformatversion = 0\n')
}

const EVIL = '[core]\n\tfsmonitor = touch /nowhere/pwned; false\n'

describe.skipIf(!LINUX)('NestedGitWatch, a .git made in a folder as its watch is made (Linux: one watch per folder)', () => {
  function start(): { found: string[]; current: Watch } {
    const found: string[] = []
    watch = new NestedGitWatch(project, { found: (path) => found.push(path), gitdir: () => undefined, degraded: () => undefined }, { recursive: false })
    return { found, current: watch }
  }

  it('reports a .git made in a folder that came, between the folder coming and its watch (`mkdir upper && mkdir upper/.GIT`)', async () => {
    const { found, current } = start()
    await current.start()
    stand.onWatch.set('upper', (folder) => mkdirSync(join(folder, '.GIT', 'objects'), { recursive: true }))
    await mkdir(join(project, 'upper'))
    await until(() => found.includes('upper/.GIT'), 'upper/.GIT')
  })

  it('reports a .git made in a folder there before, as the watch begins', async () => {
    await mkdir(join(project, 'docs'))
    stand.onWatch.set('docs', (folder) => mkdirSync(join(folder, '.git', 'objects'), { recursive: true }))
    const { current } = start()
    const reading = await current.start()
    expect([...reading.gits.keys()]).toEqual(['docs/.git'])
  })

  it('reports a .git made in a folder of a tree moved in whole', async () => {
    const { found, current } = start()
    await current.start()
    mkdirSync(join(root, 'stage', 'deep', 'er'), { recursive: true })
    stand.onWatch.set('er', (folder) => mkdirSync(join(folder, '.git', 'objects'), { recursive: true }))
    await rename(join(root, 'stage'), join(project, 'tree'))
    await until(() => found.includes('tree/deep/er/.git'), 'tree/deep/er/.git')
  })

  it("reports a .git in a folder named as the descriptor its parent was watched by (`F/20`, F watched as /proc/self/fd/20): not taken for the parent's own change", async () => {
    await mkdir(join(project, 'F'))
    const { found, current } = start()
    await current.start()
    const self = stand.watchedAs.get('F')
    expect(self).toMatch(/^\d+$/)
    await mkdir(join(project, 'F', self as string))
    await mkdir(join(project, 'F', self as string, '.git'))
    await until(() => found.includes(`F/${self}/.git`), `F/${self}/.git`)
  })
})

describe.skipIf(!LINUX)('openFolder and readFolders, a mode changed between two of their steps (Linux)', () => {
  it('reads again, without changing its mode or saying it was opened, a folder whose reading was refused though its mode lacks nothing', async () => {
    await mkdir(join(project, 'h'))
    const mode = statSync(join(project, 'h')).mode
    stand.readFails.set('h', 'EACCES')
    let calls = 0
    const read = await openFolder(project, 'h', undefined, () => {
      calls += 1
      return undefined
    })
    if (typeof read === 'string') throw new Error(`not read: ${read}`)
    await read.handle?.close()
    expect(read.opened).toBe(false)
    expect(calls).toBe(2)
    expect(statSync(join(project, 'h')).mode).toBe(mode)
  })

  it('lets go of what it made before reading, when the folder is gone by then', async () => {
    await mkdir(join(project, 'h'))
    stand.readFails.set('h', 'ENOENT')
    let letGo = 0
    expect(await openFolder(project, 'h', undefined, () => () => (letGo += 1))).toBe('gone')
    expect(letGo).toBe(1)
  })

  it.skipIf(ROOT)("finds the .git of a folder made unsearchable just after it was read (a command's chmod 600), given back u+rx", async () => {
    plant(join(project, 'h', '.git'))
    stand.afterRead.set('h', (folder) => chmodSync(folder, 0o600))
    const reading = await readFolders(project)
    expect([...reading.gits.keys()]).toEqual(['h/.git'])
    expect(reading.opened).toEqual(['h'])
    expect(reading.unreadable).toEqual([])
    expect(statSync(join(project, 'h')).mode & 0o777).toBe(0o700)
  })
})

describe.skipIf(!LINUX)("NestedGitGuard, a nested repository's config rewritten as the watch of its files is made (Linux)", () => {
  /**
   * A guard, after a moment: a repository planted in the same millisecond as the session begins would be born after it
   * (its birth time has a fraction, the session's start none), and taken for a new one.
   */
  async function make(): Promise<Guard> {
    await new Promise((resolve) => setTimeout(resolve, 20))
    guard = new NestedGitGuard({ log: () => undefined, graceMs: 50, jobsPollMs: 50, sweepMs: 50, recursive: false, isOverlay: async () => false })
    return guard
  }

  const configMoved = async (repo: string): Promise<boolean> => !(await readdir(join(project, repo))).includes('config')

  it('moves it aside while the turn runs, as the watch begins', async () => {
    plant(join(project, 'vendor', 'lib', '.git'))
    stand.onWatch.set('.git', (folder) => writeFileSync(join(folder, 'config'), EVIL))
    const current = await make()
    current.sessionStarted(project, 's1')
    await current.settled()
    await until(() => configMoved('vendor/lib/.git'), "vendor/lib/.git's config moved")
  })

  it('moves it aside once the repository was moved elsewhere in the project and watched there', async () => {
    plant(join(project, 'vendor', 'lib', '.git'))
    const current = await make()
    current.sessionStarted(project, 's1')
    await current.settled()
    stand.onWatch.set('.git', (folder) => writeFileSync(join(folder, 'config'), EVIL))
    await rename(join(project, 'vendor'), join(project, 'third'))
    await until(() => configMoved('third/lib/.git'), "third/lib/.git's config moved")
  })

  it('moves it aside once its hooks folder, replaced, was moved aside and the repository watched again', async () => {
    plant(join(project, 'vendor', 'lib', '.git'))
    await mkdir(join(project, 'vendor', 'lib', '.git', 'hooks'))
    const current = await make()
    current.sessionStarted(project, 's1')
    await current.settled()
    stand.onWatch.set('.git', (folder) => writeFileSync(join(folder, 'config'), EVIL))
    // Another folder in its place (made beside it, so that it is not the same inode again).
    await mkdir(join(project, 'vendor', 'lib', '.git', 'hooks2'))
    await rename(join(project, 'vendor', 'lib', '.git', 'hooks2'), join(project, 'vendor', 'lib', '.git', 'hooks'))
    await until(() => configMoved('vendor/lib/.git'), "vendor/lib/.git's config moved")
  })
})
