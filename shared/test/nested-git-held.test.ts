// The watch for a planted repository as it works on macOS (M2) and Windows (W5c): moves through the system's
// handle-relative calls (held/), one watch of the whole tree, folders read by their paths. Run on Windows with Windows'
// own calls (`nt`), and on macOS (and Linux, for the tests) with the *at calls (`at`) through the same code, with koffi
// from a pinned dsh install (FIELDBOOK_TEST_KOFFI, its node_modules/koffi folder; FIELDBOOK_REQUIRE_KOFFI makes a
// missing one a failure). The rest of the guard is nested-git.test.ts's.
import { chmodSync, mkdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NestedGitGuard } from '../src/agent/nested-git-guard.ts'
import type { NestedGitGuardOptions, NestedGitNotice } from '../src/agent/nested-git-guard.ts'
import { heldError } from '../src/held/held.ts'
import type { EntryStatus, HeldFiles } from '../src/held/held.ts'
import { loadKoffi } from '../src/held/koffi.ts'
import { posixFiles } from '../src/held/posix.ts'
import { windowsFiles } from '../src/held/windows.ts'
import { identityInHeld, identityOf, looksLikeGitDir, moveAside, openFolder, QUARANTINE_README } from '../src/nested-git.ts'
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
  // A test that took permissions away from folders may have failed before giving them back.
  if (!WINDOWS) await chmodTree(root)
  // Tried again for a while: on Windows a watch closed just before lets go of its folder's handle a moment later
  // (EBUSY on the folder, CI 49894209627 and 49936356997).
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

/** Every folder under `folder` given back its owner's u+rwx. */
async function chmodTree(folder: string): Promise<void> {
  await chmod(folder, 0o755).catch(() => undefined)
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) await chmodTree(join(folder, entry.name))
}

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

describe.skipIf(method === undefined || WINDOWS)('moveAside on macOS (and Linux, through the same calls): the very entry in the held folder', () => {
  const how = method as NoFollowMethod
  const files = (method as { files: HeldFiles } | undefined)?.files as HeldFiles
  const ROOT = process.getuid?.() === 0

  /** identityInHeld of `name` in `relative`, held. */
  function heldIdentity(relative: string, name: string): Promise<string> {
    const top = files.openTop(project)
    const folder = relative === '' ? top : files.openFolder(top, relative)
    const status = files.status?.(folder, name)
    if (status === undefined) throw new Error('no status')
    return identityInHeld(files, folder, name, status).finally(() => {
      folder.close()
      top.close()
    })
  }

  it('makes the identity a reading by path makes of the same entry: a file, an empty one, a folder, a link', async () => {
    await mkdir(join(project, 'd'))
    await writeFile(join(project, 'd', 'f'), 'gitdir: ../elsewhere\n')
    await writeFile(join(project, 'd', 'empty'), '')
    await mkdir(join(project, 'd', 'sub'))
    await symlink('../elsewhere', join(project, 'd', 'l'))
    for (const name of ['f', 'empty', 'sub', 'l']) {
      const path = join(project, 'd', name)
      expect(await heldIdentity('d', name)).toBe(await identityOf(path, await lstat(path)))
    }
  })

  it.skipIf(ROOT)('makes the same identity of a file its owner may not read', async () => {
    await mkdir(join(project, 'd'))
    await writeFile(join(project, 'd', 'f'), '[core]\n', { mode: 0o000 })
    const path = join(project, 'd', 'f')
    const identity = await heldIdentity('d', 'f')
    expect(identity).toMatch(/ \? /)
    expect(identity).toBe(await identityOf(path, await lstat(path)))
  })

  it('looks at the entry in the folder held, not at what a path leads to once that folder is swapped', async () => {
    // A command renames the folder away just after it is held, and puts in its place one whose .git is known.
    await plant(join(project, 'a', '.git'))
    await plant(join(root, 'decoy', '.git'))
    const decoyIdentity = async (): Promise<string> => identityOf(join(project, 'a', '.git'), await lstat(join(project, 'a', '.git')))
    const swapping: HeldFiles = {
      ...files,
      openFolder: (parent, name) => {
        const opened = files.openFolder(parent, name)
        if (name === 'a') {
          renameSync(join(project, 'a'), join(project, 'a-away'))
          renameSync(join(root, 'decoy'), join(project, 'a'))
        }
        return opened
      },
    }
    let known = ''
    const seen: string[] = []
    const outcome = await moveAside(
      project,
      'a/.git',
      async (identity) => {
        known = await decoyIdentity()
        seen.push(identity)
        return identity === known
      },
      { method: { kind: 'at', files: swapping } },
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toBe(known)
    expect(outcome.outcome).toBe('moved')
    // The planted one, in the folder held (renamed away by then), was moved; the decoy was not touched.
    expect(await movedAside(join(project, 'a-away'))).toBe(true)
    expect(await gits(join(project, 'a'))).toEqual(['.git'])
  })

  it('refuses to take for moved another entry put at the name between the look and the rename: it looks again', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../first\n')
    const seen: string[] = []
    const outcome = await moveAside(
      project,
      'a/.git',
      async (identity) => {
        seen.push(identity)
        if (seen.length === 1) {
          // What was looked at goes elsewhere; another takes its name before the rename.
          await rename(join(project, 'a', '.git'), join(project, 'a', 'first'))
          await writeFile(join(project, 'a', '.git'), 'gitdir: ../second\n')
        }
        return false
      },
      { method: how },
    )
    expect(seen).toHaveLength(2)
    expect(seen[1]).not.toBe(seen[0])
    expect(outcome).toMatchObject({ outcome: 'moved', identity: seen[1] })
    const [aside = ''] = await gits(join(project, 'a'))
    expect(aside).toMatch(/^\.git\.fieldbook-quarantine-/)
    expect(await readFile(join(project, 'a', aside), 'utf8')).toBe('gitdir: ../second\n')
    // The key the guard keeps as its own is the moved entry's.
    const moved = await lstat(join(project, 'a', aside))
    expect(outcome.outcome === 'moved' && outcome.key).toBe(`${moved.dev}:${moved.ino}`)
  })

  /** `files` with its rename (and fstatat) wrapped: `around` runs each rename, given the real one to call. */
  function wrapped(around: (from: string, to: string, rename: () => void) => void, status?: (name: string, real: () => EntryStatus) => EntryStatus): NoFollowMethod {
    return {
      kind: 'at',
      files: {
        ...files,
        rename: (parent, from, to) => around(from, to, () => files.rename(parent, from, to)),
        status: (parent, name) => (status === undefined ? (files.status as NonNullable<HeldFiles['status']>)(parent, name) : status(name, () => (files.status as NonNullable<HeldFiles['status']>)(parent, name))),
      },
    }
  }
  const isAside = (name: string): boolean => name.startsWith('.git.fieldbook-quarantine-')

  it.skipIf(ROOT)('puts a swapped-in entry back through a folder its owner may not write in, and asks about it', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../first\n')
    const seen: string[] = []
    const outcome = await moveAside(
      project,
      'a/.git',
      async (identity) => {
        seen.push(identity)
        if (seen.length === 1) {
          await rename(join(project, 'a', '.git'), join(project, 'a', 'first'))
          await writeFile(join(project, 'a', '.git'), 'gitdir: ../second\n')
          await chmod(join(project, 'a'), 0o555)
        }
        return false
      },
      { method: how },
    )
    expect(seen).toHaveLength(2)
    expect(outcome).toMatchObject({ outcome: 'moved', identity: seen[1] })
    expect(statSync(join(project, 'a')).mode & 0o7777).toBe(0o555)
  })

  it('keeps aside a swapped-in entry it cannot put back because something is at the name again, as what it is', async () => {
    await plant(join(project, 'a', '.git'))
    let swapped = false
    const method = wrapped((from, _to, real) => {
      if (from === '.git' && !swapped) {
        // Between the look and the rename: another entry at the name; and right after, yet another.
        swapped = true
        renameSync(join(project, 'a', '.git'), join(project, 'a', 'first'))
        writeFileSync(join(project, 'a', '.git'), 'gitdir: ../second\n')
        real()
        writeFileSync(join(project, 'a', '.git'), 'gitdir: ../third\n')
        return
      }
      real()
    })
    const keep = vi.fn(() => false)
    const outcome = await moveAside(project, 'a/.git', keep, { method })
    expect(keep).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ outcome: 'moved', identity: expect.stringMatching(/^file /) })
    const aside = (await gits(join(project, 'a'))).find(isAside) ?? ''
    expect(await readFile(join(project, 'a', aside), 'utf8')).toBe('gitdir: ../second\n')
    expect(outcome.outcome === 'moved' && outcome.stats.isDirectory()).toBe(false)
  })

  /** As macOS 15 renames: never a folder its owner may not write in (in the project's folder `a`). */
  const asMacos15 = (from: string): void => {
    const stats = statSync(join(project, 'a', from), { throwIfNoEntry: false })
    if (stats?.isDirectory() === true && (stats.mode & 0o200) === 0) throw heldError('EACCES', `rename ${from}`)
  }

  it.skipIf(ROOT)('gives a folder it gave u+w its mode back when the rename still fails', async () => {
    await plant(join(project, 'a', '.git'))
    await chmod(join(project, 'a', '.git'), 0o555)
    const before = statSync(join(project, 'a')).mode & 0o7777
    const modes: number[] = []
    const method = wrapped((from) => {
      modes.push(statSync(join(project, 'a', from)).mode & 0o7777)
      throw heldError('EACCES', `rename ${from}`)
    })
    expect(await moveAside(project, 'a/.git', () => false, { method, inert: true })).toMatchObject({ outcome: 'left', why: expect.stringMatching(/EACCES/) })
    // Tried as it was, with its folder given u+wx, then with u+w of its own: and given its mode back.
    expect(modes).toEqual([0o555, 0o555, 0o755])
    expect(statSync(join(project, 'a', '.git')).mode & 0o7777).toBe(0o555)
    expect(statSync(join(project, 'a')).mode & 0o7777).toBe(before)
  })

  it.skipIf(ROOT)('puts back a swapped-in folder its owner may not write in where the system will not rename one (macOS 15), and moves it in turn', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../first\n')
    let swapped = false
    const method = wrapped((from, _to, real) => {
      if (from === '.git' && !swapped) {
        // Between the look and the rename: a repository's folder, made read-only, at the name.
        swapped = true
        renameSync(join(project, 'a', '.git'), join(project, 'a', 'first'))
        mkdirSync(join(project, 'a', '.git', 'objects'), { recursive: true })
        mkdirSync(join(project, 'a', '.git', 'refs'))
        writeFileSync(join(project, 'a', '.git', 'HEAD'), 'ref: refs/heads/main\n')
        chmodSync(join(project, 'a', '.git'), 0o555)
      }
      asMacos15(from)
      real()
    })
    const keep = vi.fn(() => false)
    const outcome = await moveAside(project, 'a/.git', keep, { method, inert: true })
    expect(keep).toHaveBeenCalledTimes(2)
    expect(outcome).toMatchObject({ outcome: 'moved', identity: expect.stringMatching(/^folder /) })
    const aside = (await gits(join(project, 'a'))).find(isAside) ?? ''
    expect(statSync(join(project, 'a', aside)).mode & 0o7777).toBe(0o555)
    expect(await readdir(join(project, 'a', aside))).not.toContain('HEAD')
    expect(await gits(join(project, 'a'))).toEqual([aside])
  })

  it('says it left a swapped-in entry it could not put back for another reason, and tries again later', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../first\n')
    const method = wrapped((from, _to, real) => {
      if (from === '.git') {
        renameSync(join(project, 'a', '.git'), join(project, 'a', 'first'))
        writeFileSync(join(project, 'a', '.git'), 'gitdir: ../second\n')
        real()
        return
      }
      if (isAside(from)) throw heldError('EIO', 'refused')
      real()
    })
    expect(await moveAside(project, 'a/.git', () => false, { method })).toMatchObject({ outcome: 'left', transient: true, why: expect.stringMatching(/could not be put back/) })
  })

  it('takes nothing for moved when nothing is at the new name after the rename: it looks again', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../first\n')
    const method = wrapped((from, to, real) => {
      real()
      // A command moves what was renamed away again at once.
      if (from === '.git') renameSync(join(project, 'a', to), join(project, 'a', 'elsewhere'))
    })
    const keep = vi.fn(() => false)
    expect(await moveAside(project, 'a/.git', keep, { method })).toEqual({ outcome: 'gone' })
    expect(keep).toHaveBeenCalledTimes(1)
  })

  it('stops after a few swaps, and says it tries again later', async () => {
    await mkdir(join(project, 'a'))
    await writeFile(join(project, 'a', '.git'), 'gitdir: ../0\n')
    let swaps = 0
    const outcome = await moveAside(
      project,
      'a/.git',
      async () => {
        swaps += 1
        await rename(join(project, 'a', '.git'), join(project, 'a', `old-${swaps}`))
        await writeFile(join(project, 'a', '.git'), `gitdir: ../${swaps}\n`)
        return false
      },
      { method: how },
    )
    expect(outcome).toMatchObject({ outcome: 'left', transient: true, why: expect.stringMatching(/changed each time/) })
    expect(swaps).toBe(3)
    expect(await gits(join(project, 'a'))).toEqual(['.git'])
  })

  it.skipIf(ROOT)("gives the folder its mode back when the rename is refused even with write given", async () => {
    await plant(join(project, 'a', '.git'))
    await chmod(join(project, 'a'), 0o555)
    const method = wrapped((from, _to, real) => {
      if (from === '.git') throw heldError('EACCES', 'refused')
      real()
    })
    expect(await moveAside(project, 'a/.git', () => false, { method })).toMatchObject({ outcome: 'left', why: expect.stringMatching(/EACCES/) })
    expect(statSync(join(project, 'a')).mode & 0o7777).toBe(0o555)
  })

  it('says it moved what it looked at when the new name cannot be looked at, makes it inert, and does not take it for its own', async () => {
    await plant(join(project, 'a', '.git'))
    const looked = await heldIdentity('a', '.git')
    const method = wrapped(
      (_from, _to, real) => real(),
      (name, real) => {
        if (isAside(name)) throw heldError('EACCES', 'refused')
        return real()
      },
    )
    const outcome = await moveAside(project, 'a/.git', () => false, { method, inert: true })
    expect(outcome).toMatchObject({ outcome: 'moved', identity: looked, unconfirmed: true })
    expect(outcome.outcome === 'moved' && outcome.notInert).toBeUndefined()
    const aside = (await gits(join(project, 'a'))).find(isAside) ?? ''
    expect(await readdir(join(project, 'a', aside))).not.toContain('HEAD')
  })

  it.skipIf(ROOT)('moves a .git out of a folder its owner may not write in, and gives that folder its mode back', async () => {
    await plant(join(project, 'a', '.git'))
    await chmod(join(project, 'a'), 0o555)
    expect((await moveAside(project, 'a/.git', () => false, { method: how, inert: true })).outcome).toBe('moved')
    expect(statSync(join(project, 'a')).mode & 0o7777).toBe(0o555)
    expect(await movedAside(join(project, 'a'))).toBe(true)
  })

  it.skipIf(ROOT)('moves a .git out of folders on the way its owner may not read or search, and makes inert a .git its owner may not write in', async () => {
    await plant(join(project, 'h', 'i', '.git'))
    await chmod(join(project, 'h', 'i', '.git'), 0o555)
    await chmod(join(project, 'h', 'i'), 0o300)
    await chmod(join(project, 'h'), 0o000)
    const outcome = await moveAside(project, 'h/i/.git', () => false, { method: how, inert: true })
    expect(outcome).toMatchObject({ outcome: 'moved' })
    expect(outcome.outcome === 'moved' && outcome.notInert).toBeUndefined()
    // Read and search given back on the way (they stay, as on Linux).
    expect(statSync(join(project, 'h')).mode & 0o500).toBe(0o500)
    expect(statSync(join(project, 'h', 'i')).mode & 0o500).toBe(0o500)
    const [aside = ''] = await gits(join(project, 'h', 'i'))
    const inside = await readdir(join(project, 'h', 'i', aside))
    expect(inside).not.toContain('HEAD')
    expect(statSync(join(project, 'h', 'i', aside)).mode & 0o7777).toBe(0o555)
  })

  it.skipIf(ROOT)('moves a .git its owner may not write in where the system will not rename such a folder (macOS 15), and gives it its mode back', async () => {
    // macOS 15 refuses to rename a folder its owner may not write in, even within the folder it is in; macOS 26 and
    // Linux do not: their rename made to refuse it as macOS 15's does.
    const files = (how as { files: HeldFiles }).files
    const refusing: NoFollowMethod = {
      kind: 'at',
      files: {
        ...files,
        rename: (parent, from, to) => {
          const status = files.status?.(parent, from)
          if (status?.kind === 'folder' && (status.mode & 0o200) === 0) throw heldError('EACCES', `rename ${from}`)
          files.rename(parent, from, to)
        },
      },
    }
    await plant(join(project, 'a', '.git'))
    await chmod(join(project, 'a', '.git'), 0o555)
    await chmod(join(project, 'a'), 0o555)
    const outcome = await moveAside(project, 'a/.git', () => false, { method: refusing, inert: true })
    expect(outcome).toMatchObject({ outcome: 'moved' })
    expect(outcome.outcome === 'moved' && outcome.notInert).toBeUndefined()
    const [aside = ''] = await gits(join(project, 'a'))
    expect(aside).toMatch(/^\.git\.fieldbook-quarantine-/)
    expect(statSync(join(project, 'a', aside)).mode & 0o7777).toBe(0o555)
    expect(statSync(join(project, 'a')).mode & 0o7777).toBe(0o555)
    expect(await readdir(join(project, 'a', aside))).not.toContain('HEAD')
  })

  it.skipIf(ROOT)('reads a folder its owner may not read or search, giving it back u+rx through the folders held', async () => {
    await plant(join(project, 'h', 'bare'))
    await chmod(join(project, 'h'), 0o311)
    const read = await openFolder(project, 'h', how)
    expect(read).toMatchObject({ opened: true })
    expect(typeof read === 'object' && read.entries.map((entry) => entry.name)).toEqual(['bare'])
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
    const busy = refusing('EACCES', 2)
    expect((await moveAside(project, 'a/.git', () => false, { method: busy.method })).outcome).toBe('moved')
    expect(busy.tries()).toBe(3)
    // A few tries at once, briefly (the guard's looks wait in one line), then worth trying again later.
    const stuck = refusing('EBUSY', 1000)
    expect(await moveAside(project, 'a/.git', () => false, { method: stuck.method })).toMatchObject({ outcome: 'left', transient: true, why: expect.stringMatching(/another program may have a file in it open \(EBUSY\)/) })
    expect(stuck.tries()).toBe(3)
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
    expect(await moveAside(project, 'a/.git', () => false, { method: opening })).toMatchObject({ outcome: 'left', transient: true, why: expect.stringMatching(/a folder on its way could not be opened \(EBUSY\)/) })
    const other = refusing('ENOSPC', 1000)
    const failed = await moveAside(project, 'a/.git', () => false, { method: other.method })
    expect(failed).toMatchObject({ outcome: 'left', why: expect.stringMatching(/^It could not be moved: ENOSPC/) })
    expect(failed.outcome === 'left' && failed.transient).toBeUndefined()
    expect(other.tries()).toBe(1)
  })
})

describe.skipIf(method === undefined)('NestedGitGuard, as on macOS and Windows: held moves, one watch of the whole tree', { timeout: 30_000 }, () => {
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
    expect(notices().map((notice) => `${notice.path} ${notice.outcome}`).sort()).toEqual(['mine-bare/config moved', 'mine-bare/hooks/post-checkout moved'])
  })

  // Not on Linux: Node's recursive watch there is JavaScript that watches each folder itself, and throws (uncaught) on
  // one it may not read; the guard does not use it on Linux (one inotify watch per folder, nested-git.test.ts).
  it.skipIf(process.platform !== 'darwin' || process.getuid?.() === 0)('looks into a folder that comes unreadable, says so, and moves the HEAD of a git directory in it', async () => {
    const guard = make()
    await begin(guard)
    await guard.settled()
    const stage = join(root, 'stage-hidden')
    await plant(join(stage, 'bare'))
    await chmod(stage, 0o311)
    await rename(stage, join(project, 'hidden'))
    await until(async () => !(await readdir(join(project, 'hidden', 'bare')).catch(() => ['HEAD'])).includes('HEAD'), 'hidden/bare/HEAD moved')
    await guard.settled()
    expect(notices().map((notice) => `${notice.path} ${notice.kind} ${notice.outcome}`).sort()).toEqual(['hidden unreadable opened', 'hidden/bare gitdir moved'])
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

// Each waits on what the guard did (settled, or a state polled for up to 15 s): within a limit of its own above that.
describe('NestedGitGuard, through a stand-in for held folders that refuses renames (any system)', { timeout: 30_000 }, () => {
  /**
   * The `nt` method's shape with plain path calls (no koffi): a rename of a name `refuse` says no to fails with its
   * code, as Windows refuses one while a file in the folder is open. `tries` counts each name's renames.
   */
  function standIn(refuse: (name: string, attempt: number) => string | undefined): { method: NoFollowMethod; tries: Map<string, number> } {
    const tries = new Map<string, number>()
    type Held = { readonly path: string; close(): void }
    const held = (path: string): Held => ({ path, close: () => undefined })
    const at = (parent: unknown, name: string): string => join((parent as Held).path, name)
    const files: HeldFiles = {
      system: 'win32',
      refusal: () => undefined,
      openTop: (path) => held(path),
      openFolder: (parent, name) => {
        if (!statSync(at(parent, name), { throwIfNoEntry: false })?.isDirectory()) throw heldError('ENOENT', name)
        return held(at(parent, name))
      },
      makeFolder: () => undefined,
      look: () => ({ kind: 'missing' }),
      writeReplacing: (parent, name, _temp, content) => writeFileSync(at(parent, name), content),
      linkReplacing: () => undefined,
      rename: (parent, from, to) => {
        const attempt = (tries.get(from) ?? 0) + 1
        tries.set(from, attempt)
        const code = refuse(from, attempt)
        if (code !== undefined) throw heldError(code, 'refused')
        renameSync(at(parent, from), at(parent, to))
      },
      remove: () => undefined,
      removeFolder: () => undefined,
      folderTimes: () => ({ birthtimeMs: 0, ctimeMs: 0, dev: 0 }),
      isOverlay: async () => false,
      openToRead: () => held(''),
      info: () => ({ kind: 'file', size: 0 }),
      read: async () => 0,
      pathOf: () => undefined,
    }
    return { method: { kind: 'nt', files }, tries }
  }

  let guard: NestedGitGuard | undefined
  const logged: string[] = []
  afterEach(async () => {
    await guard?.close()
    guard = undefined
    logged.length = 0
  })
  function make(method: NoFollowMethod, options: Partial<NestedGitGuardOptions> = {}): NestedGitGuard {
    guard = new NestedGitGuard({ log: (line) => logged.push(line), graceMs: 50, jobsPollMs: 50, sweepMs: 50, retryMs: 50, recursive: true, isOverlay: async () => false, method, ...options })
    return guard
  }
  const notices = (): NestedGitNotice[] => [...(guard?.notices ?? [])]
  async function begin(target: NestedGitGuard): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20))
    target.sessionStarted(project, 's1')
    await target.settled()
  }

  it("tries a nested repository's changed config again until it can be moved, keeping what it was as what is known", async () => {
    await plant(join(project, 'mine-bare'))
    // Refused through the first look's tries and once more: the second look must still see the change.
    const busy = standIn((name, attempt) => (name === 'config' && attempt <= 4 ? 'EBUSY' : undefined))
    const target = make(busy.method)
    await begin(target)
    await writeFile(join(project, 'mine-bare', 'config'), '[core]\n\tfsmonitor = touch /nowhere/again; false\n')
    await until(async () => !(await readdir(join(project, 'mine-bare'))).includes('config'), 'the config moved', 15_000)
    await until(() => notices().some((notice) => notice.path === 'mine-bare/config' && notice.outcome === 'moved'), 'the notice of the move')
    expect(notices().find((notice) => notice.path === 'mine-bare/config' && notice.outcome === 'left')?.why).toMatch(/another program may have a file in it open \(EBUSY\)/)
    expect(busy.tries.get('config')).toBeGreaterThan(3)
  })

  it('does not try again what will not pass, nor once the watch stops', async () => {
    const stuck = standIn((name) => (name === '.git' ? 'ENOSPC' : undefined))
    const target = make(stuck.method)
    await begin(target)
    await place(join(project, 'a', '.git'))
    await until(() => notices().some((notice) => notice.path === 'a/.git' && notice.outcome === 'left'), 'the notice')
    await target.settled()
    const once = stuck.tries.get('.git')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(stuck.tries.get('.git')).toBe(once)
    const busy = standIn((name) => (name === '.git' ? 'EBUSY' : undefined))
    await target.close()
    const second = make(busy.method)
    await begin(second)
    await place(join(project, 'b', '.git'))
    await until(() => (busy.tries.get('.git') ?? 0) >= 3, 'the first tries')
    second.sessionStopped(project, 's1')
    await second.close()
    const stopped = busy.tries.get('.git')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(busy.tries.get('.git')).toBe(stopped)
  })

  it('takes a config renamed to another case for a new one where names fold (NTFS, APFS)', async () => {
    await plant(join(project, 'mine-bare'))
    const target = make(standIn(() => undefined).method, { foldCase: true })
    await begin(target)
    await rm(join(project, 'mine-bare', 'config'))
    // The watch may look at the repository between the two: with no config then, and Config still to come.
    await target.settled()
    await writeFile(join(project, 'mine-bare', 'Config'), '[core]\n\tfsmonitor = touch /nowhere/again; false\n')
    target.turnEnded(project)
    await target.settled()
    expect(await readdir(join(project, 'mine-bare'))).not.toContain('Config')
    expect(notices().map((notice) => notice.path)).toContain('mine-bare/Config')
  })

  it('takes a file that came while a look was under way for new at the next look (what is known is what was read)', async () => {
    await plant(join(project, 'mine-bare'))
    await mkdir(join(project, 'mine-bare', 'hooks'))
    // As the look moves the changed config, a command makes a hook: the look's own reading never saw it.
    const racing = standIn((name, attempt) => {
      if (name === 'config' && attempt === 1) writeFileSync(join(project, 'mine-bare', 'hooks', 'post-checkout'), 'echo pwned\n')
      return undefined
    })
    const target = make(racing.method)
    await begin(target)
    await writeFile(join(project, 'mine-bare', 'config'), '[core]\n\tfsmonitor = touch /nowhere/again; false\n')
    target.turnEnded(project)
    await target.settled()
    target.turnEnded(project)
    await target.settled()
    expect(await readdir(join(project, 'mine-bare'))).not.toContain('config')
    expect(await readdir(join(project, 'mine-bare', 'hooks'))).not.toContain('post-checkout')
    expect(notices().map((notice) => `${notice.path} ${notice.outcome}`).sort()).toEqual(['mine-bare/config moved', 'mine-bare/hooks/post-checkout moved'])
  })

  it("says a moved .git whose HEAD could not be renamed, and keeps looking at it as a git directory", async () => {
    const headStuck = standIn((name) => (name === 'HEAD' ? 'EBUSY' : undefined))
    const target = make(headStuck.method)
    await begin(target)
    await place(join(project, 'a', '.git'))
    await until(() => notices().some((notice) => notice.kind === 'gitdir' && notice.outcome === 'left' && notice.path.startsWith('a/.git.fieldbook-quarantine-')), 'the notice of its HEAD')
    expect(notices().some((notice) => notice.path === 'a/.git' && notice.outcome === 'moved')).toBe(true)
    expect(logged.some((line) => line.includes('still has its HEAD'))).toBe(true)
  })

  it('reads the folder through when the system lost changes, and once more when that came during a reading', async () => {
    const target = make(standIn(() => undefined).method)
    await begin(target)
    const before = target.readings
    target.changesLost(project)
    await target.settled()
    expect(target.readings).toBe(before + 1)
    target.changesLost(project)
    target.changesLost(project)
    await until(() => target.readings === before + 3, 'the reading again')
    await target.settled()
    expect(target.readings).toBe(before + 3)
    expect(logged.filter((line) => line.includes('lost changes'))).toHaveLength(3)
  })
})
