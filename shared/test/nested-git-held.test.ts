// The watch for a planted repository as it works on Windows (W5c): moves through the system's handle-relative calls
// (held/), one watch of the whole tree, folders read by their paths. Run on Windows with Windows' own calls (`nt`), and
// on Linux and macOS with their *at calls (`at`) through the same code, with koffi from a pinned dsh install
// (FIELDBOOK_TEST_KOFFI, its node_modules/koffi folder; FIELDBOOK_REQUIRE_KOFFI makes a missing one a failure). The rest
// of the guard is nested-git.test.ts's.
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NestedGitGuard } from '../src/agent/nested-git-guard.ts'
import type { NestedGitGuardOptions, NestedGitNotice } from '../src/agent/nested-git-guard.ts'
import { heldError } from '../src/held/held.ts'
import type { HeldFiles } from '../src/held/held.ts'
import { loadKoffi } from '../src/held/koffi.ts'
import { posixFiles } from '../src/held/posix.ts'
import { windowsFiles } from '../src/held/windows.ts'
import { looksLikeGitDir, moveAside, QUARANTINE_README } from '../src/nested-git.ts'
import type { NoFollowMethod } from '../src/no-follow.ts'
import { testFolder } from './test-folder.ts'

const KOFFI = process.env['FIELDBOOK_TEST_KOFFI']
const REQUIRED = process.env['FIELDBOOK_REQUIRE_KOFFI'] === '1'
const WINDOWS = process.platform === 'win32'

function heldMethod(): NoFollowMethod | undefined {
  if (KOFFI === undefined) return undefined
  const koffi = loadKoffi(KOFFI)
  return WINDOWS ? { kind: 'nt', files: windowsFiles(koffi) } : { kind: 'at', files: posixFiles(koffi) }
}
const method = heldMethod()

let root = ''
let project = ''
beforeEach(async () => {
  // As Windows names it, long names (a runner's TEMP may be a short 8.3 path).
  root = realpathSync.native(await mkdtemp(join(testFolder(), 'fieldbook-nested-held-')))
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

/** Made outside the project, then moved into place whole. */
async function place(target: string, inside = ''): Promise<void> {
  const stage = join(root, `stage-${Math.random().toString(16).slice(2)}`)
  await plant(join(stage, inside))
  await mkdir(join(target, '..'), { recursive: true })
  await rename(stage, target)
}

/** A link to a folder: a junction on Windows, as a command there would make one. */
function folderLink(target: string, path: string): Promise<void> {
  return symlink(target, path, WINDOWS ? 'junction' : 'dir')
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function gits(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => name.toLowerCase().startsWith('.git')).sort()
}

async function movedAside(folder: string): Promise<boolean> {
  const names = await gits(folder).catch(() => [])
  return names.length === 1 && names[0]?.startsWith('.git.fieldbook-quarantine-') === true
}

it.runIf(REQUIRED)('has koffi to test with (FIELDBOOK_TEST_KOFFI)', () => {
  expect(method).toBeDefined()
})

describe.skipIf(method === undefined)('moveAside, through held folders', () => {
  const how = method as NoFollowMethod

  it('moves a .git aside in its own folder, whole, made inert (its HEAD renamed, a note in it), and says where', async () => {
    await plant(join(project, 'docs', '.git'))
    const outcome = await moveAside(project, 'docs/.git', () => false, { method: how, inert: true })
    expect(outcome.outcome).toBe('moved')
    const [aside = ''] = await gits(join(project, 'docs'))
    expect(aside).toMatch(/^\.git\.fieldbook-quarantine-/)
    expect(outcome.outcome === 'moved' && outcome.movedTo).toBe(`docs/${aside}`)
    const inside = await readdir(join(project, 'docs', aside))
    expect(inside).toContain(QUARANTINE_README)
    expect(inside).not.toContain('HEAD')
    expect(inside.some((name) => name.startsWith('HEAD.fieldbook-quarantine-'))).toBe(true)
    expect(looksLikeGitDir(inside)).toBe(false)
    expect(await readFile(join(project, 'docs', aside, QUARANTINE_README), 'utf8')).toMatch(/^Fieldbook moved this folder aside/)
    expect(await readFile(join(project, 'docs', aside, 'config'), 'utf8')).toContain('fsmonitor')
  })

  it('moves a .git file, and a .git in another case', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../elsewhere\n')
    await plant(join(project, 'b', '.GIT'))
    expect((await moveAside(project, 'a/.git', () => false, { method: how })).outcome).toBe('moved')
    expect((await moveAside(project, 'b/.GIT', () => false, { method: how })).outcome).toBe('moved')
    expect(await movedAside(join(project, 'a'))).toBe(true)
    expect((await readdir(join(project, 'b')))[0]).toMatch(/^\.GIT\.fieldbook-quarantine-/)
  })

  it('moves a link (a junction on Windows) itself, never what it leads to', async () => {
    await plant(join(root, 'elsewhere', '.git'))
    await mkdir(join(project, 'docs'))
    await folderLink(join(root, 'elsewhere', '.git'), join(project, 'docs', '.git'))
    expect((await moveAside(project, 'docs/.git', () => false, { method: how, inert: true })).outcome).toBe('moved')
    expect(await gits(join(root, 'elsewhere'))).toEqual(['.git'])
    expect(await readdir(join(root, 'elsewhere', '.git'))).toContain('HEAD')
  })

  it('keeps or leaves what it is told to, and says when there is none', async () => {
    await plant(join(project, 'a', '.git'))
    expect((await moveAside(project, 'a/.git', () => true, { method: how })).outcome).toBe('kept')
    expect(await moveAside(project, 'a/.git', () => ({ leave: 'mine' }), { method: how })).toMatchObject({ outcome: 'left', why: 'mine' })
    expect(await gits(join(project, 'a'))).toEqual(['.git'])
    expect((await moveAside(project, 'none/.git', () => false, { method: how })).outcome).toBe('gone')
    expect((await moveAside(project, '../x/.git', () => false, { method: how })).outcome).toBe('gone')
  })

  it('moves nothing outside the project through a folder on the way that is a link or a junction', async () => {
    await plant(join(root, 'mine', 'repo', '.git'))
    await folderLink(join(root, 'mine', 'repo'), join(project, 'docs'))
    expect((await moveAside(project, 'docs/.git', () => false, { method: how })).outcome).toBe('gone')
    expect(await gits(join(root, 'mine', 'repo'))).toEqual(['.git'])
  })
})

describe('moveAside, through held folders, when a rename is refused', () => {
  /** Linux's /proc-free stand-in for a system whose rename fails `failures` times with `code`, then works. */
  function refusing(code: string, failures: number): { method: NoFollowMethod; tries: () => number } {
    let tries = 0
    const handle = { close: () => undefined }
    const files: HeldFiles = {
      system: 'win32',
      refusal: () => undefined,
      openTop: () => handle,
      openFolder: () => handle,
      makeFolder: () => undefined,
      look: () => ({ kind: 'missing' }),
      writeReplacing: () => undefined,
      linkReplacing: () => undefined,
      rename: () => {
        tries += 1
        if (tries <= failures) throw heldError(code, 'refused')
      },
      remove: () => undefined,
      removeFolder: () => undefined,
      folderTimes: () => ({ birthtimeMs: 0, ctimeMs: 0, dev: 0 }),
      isOverlay: async () => false,
      openToRead: () => handle,
      info: () => ({ kind: 'file', size: 0 }),
      read: async () => 0,
      pathOf: () => undefined,
    }
    return { method: { kind: 'nt', files }, tries: () => tries }
  }

  it('tries again while something is open in it (Windows refuses to rename a folder then), and says why when it stays so', async () => {
    await plant(join(project, 'a', '.git'))
    const busy = refusing('EACCES', 3)
    expect((await moveAside(project, 'a/.git', () => false, { method: busy.method })).outcome).toBe('moved')
    expect(busy.tries()).toBe(4)
    const stuck = refusing('EBUSY', 1000)
    expect(await moveAside(project, 'a/.git', () => false, { method: stuck.method })).toMatchObject({ outcome: 'left', why: expect.stringMatching(/another program may have a file in it open \(EBUSY\)/) })
    const held = refusing('EBUSY', 0)
    const opening: NoFollowMethod = {
      kind: 'nt',
      files: {
        ...(held.method as { files: HeldFiles }).files,
        openFolder: () => {
          throw heldError('EBUSY', 'in use')
        },
      },
    }
    expect(await moveAside(project, 'a/.git', () => false, { method: opening })).toMatchObject({ outcome: 'left', why: expect.stringMatching(/a folder on its way could not be opened \(EBUSY\)/) })
    const other = refusing('ENOSPC', 1000)
    expect(await moveAside(project, 'a/.git', () => false, { method: other.method })).toMatchObject({ outcome: 'left', why: expect.stringMatching(/^It could not be moved: ENOSPC/) })
    expect(other.tries()).toBe(1)
  })
})

describe.skipIf(method === undefined)("NestedGitGuard, as on Windows: held moves, one watch of the whole tree", () => {
  let guard: NestedGitGuard | undefined
  const logged: string[] = []
  afterEach(async () => {
    await guard?.close()
    guard = undefined
    logged.length = 0
  })

  function make(options: Partial<NestedGitGuardOptions> = {}): NestedGitGuard {
    guard = new NestedGitGuard({ log: (line) => logged.push(line), graceMs: 50, jobsPollMs: 50, sweepMs: 50, retryMs: 50, recursive: true, isOverlay: async () => false, ...options })
    guard.useMethod(method as NoFollowMethod)
    return guard
  }
  const notices = (): NestedGitNotice[] => [...(guard?.notices ?? [])]
  /**
   * A session begins, a little after what the test made before it: what was born in the very millisecond the session
   * began (a birth time with a fraction of one) would count as born after it, and as new.
   */
  async function begin(target: NestedGitGuard): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20))
    target.sessionStarted(project, 's1')
  }

  it('moves aside a .git that comes while a session runs, leaves those there before, and says so', async () => {
    await plant(join(project, '.git'))
    await plant(join(project, 'vendor', 'lib', '.git'))
    const guard = make()
    await begin(guard)
    await guard.settled()
    await place(join(project, 'docs', '.git'))
    await until(() => movedAside(join(project, 'docs')), 'docs/.git moved')
    await until(() => notices().length === 1, 'the notice')
    expect(notices()[0]).toMatchObject({ folder: project, path: 'docs/.git', kind: 'folder', outcome: 'moved', movedTo: expect.stringMatching(/^docs\/\.git\.fieldbook-quarantine-/) })
    expect(await gits(project)).toEqual(['.git'])
    expect(await gits(join(project, 'vendor', 'lib'))).toEqual(['.git'])
  })

  it('finds a .git in a folder moved in whole, which the watch of the tree reports as one change', async () => {
    const guard = make()
    await begin(guard)
    await guard.settled()
    await place(join(project, 'deep'), join('a', 'b', '.git'))
    await until(() => movedAside(join(project, 'deep', 'a', 'b')), 'deep/a/b/.git moved')
    await until(() => notices().some((notice) => notice.path === 'deep/a/b/.git' && notice.outcome === 'moved'), 'the notice')
  })

  it('moves the HEAD of a folder made to look like a git directory under another name, and leaves one that was there', async () => {
    await plant(join(project, 'mine-bare'))
    const guard = make()
    await begin(guard)
    await guard.settled()
    await place(join(project, 'docs'))
    await until(async () => !(await readdir(join(project, 'docs')).catch(() => ['HEAD'])).includes('HEAD'), 'docs/HEAD moved')
    await until(() => notices().length > 0, 'the notice')
    expect(notices()[0]).toMatchObject({ path: 'docs', kind: 'gitdir', outcome: 'moved', movedTo: expect.stringMatching(/^docs\/HEAD\.fieldbook-quarantine-/) })
    expect(await readdir(join(project, 'mine-bare'))).toContain('HEAD')
  })

  it('moves aside a changed config or hook of a repository nested before under another name, as it changes', async () => {
    await plant(join(project, 'mine-bare'))
    await mkdir(join(project, 'mine-bare', 'hooks'))
    const guard = make()
    await begin(guard)
    await guard.settled()
    await writeFile(join(project, 'mine-bare', 'config'), '[core]\n\tfsmonitor = touch /nowhere/again; false\n')
    await until(async () => !(await readdir(join(project, 'mine-bare'))).includes('config'), 'the config moved')
    await writeFile(join(project, 'mine-bare', 'hooks', 'post-checkout'), '#!/bin/sh\n')
    await until(async () => !(await readdir(join(project, 'mine-bare', 'hooks'))).includes('post-checkout'), 'the hook moved')
    await guard.settled()
    expect(notices().map((notice) => notice.path).sort()).toEqual(['mine-bare/config', 'mine-bare/hooks/post-checkout'])
  })

  it('moves a new .git at the top while a session runs; in the grace period after, only says so', async () => {
    const guard = make()
    await begin(guard)
    await guard.settled()
    await place(join(project, '.git'))
    await until(() => movedAside(project), 'the top .git moved')
    await guard.settled()
    guard.sessionStopped(project, 's1')
    await rm(join(project, (await gits(project))[0] ?? ''), { recursive: true })
    await place(join(project, '.git'))
    await until(() => notices().some((notice) => notice.path === '.git' && notice.outcome === 'left'), 'the notice of the one left')
    expect(await gits(project)).toEqual(['.git'])
  })
})
