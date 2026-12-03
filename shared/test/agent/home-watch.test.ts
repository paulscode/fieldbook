import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HomeWatch, homeFingerprint, watchedFolders } from '../../src/agent/home-watch.ts'
import { fieldbookPaths } from '../../src/paths.ts'

let root = ''
let folders: string[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-watch-'))
  folders = watchedFolders(fieldbookPaths({ FIELDBOOK_HOME: root }))
  for (const folder of folders) await mkdir(folder, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("the fingerprint of dsh's home", () => {
  it("is of dsh's home, its profiles, its web profile and the agents' home", () => {
    expect(folders).toEqual([join(root, 'data', 'dsh-home'), join(root, 'data', 'dsh-home', 'profiles'), join(root, 'data', 'dsh-home', 'profiles', 'web'), join(root, 'data', 'agents-home')])
  })

  it('stays when the same text is written again, and changes with any content, name, kind or link', async () => {
    const [home = '', , web = ''] = folders
    await writeFile(join(web, 'cordis.yml'), 'bundles: []\n')
    const first = await homeFingerprint(folders)
    // As dsh's own dump does with cordis.yml.
    await writeFile(join(web, 'cordis.yml'), 'bundles: []\n')
    expect(await homeFingerprint(folders)).toBe(first)
    const changes: (() => Promise<unknown>)[] = [
      () => writeFile(join(web, 'cordis.yml'), 'bundles: [x]\n'),
      () => writeFile(join(home, 'cordis.patch.yml'), '- id: timer\n'),
      () => mkdir(join(home, 'node_modules')),
      () => symlink('/etc/hostname', join(home, 'link')),
    ]
    const seen = new Set([first])
    for (const change of changes) {
      await change()
      const print = await homeFingerprint(folders)
      expect(seen.has(print)).toBe(false)
      seen.add(print)
    }
    // Not what is inside a subfolder: dsh's sessions change all the time.
    const before = await homeFingerprint(folders)
    await mkdir(join(home, 'sessions'))
    const withSessions = await homeFingerprint(folders)
    expect(withSessions).not.toBe(before)
    await writeFile(join(home, 'sessions', 'one.jsonl'), '{}\n')
    expect(await homeFingerprint(folders)).toBe(withSessions)
  })

  it('takes a folder that is not there as such', async () => {
    await rm(folders[2] ?? '', { recursive: true })
    await expect(homeFingerprint(folders)).resolves.toMatch(/^[0-9a-f]{64}$/)
  })

  it('reads nothing but plain files: a named pipe, or a link to a device, is taken by its kind, without waiting', async () => {
    const [, , web = ''] = folders
    await writeFile(join(web, 'cordis.yml'), '[]\n')
    const before = await homeFingerprint(folders)
    await rm(join(web, 'cordis.yml'))
    execFileSync('mkfifo', ['-m', '600', join(web, 'cordis.yml')])
    const withPipe = await homeFingerprint(folders)
    expect(withPipe).not.toBe(before)
    await symlink('/dev/zero', join(web, 'zero'))
    expect(await homeFingerprint(folders)).not.toBe(withPipe)
  }, 2000)
})

describe("the watch of dsh's home", () => {
  it('calls once the folders have been quiet after changes, and not after it is closed', async () => {
    const [home = ''] = folders
    let calls = 0
    const watch = new HomeWatch(folders, () => (calls += 1), { quietMs: 150, pollMs: 60_000 })
    try {
      for (let index = 0; index < 5; index += 1) {
        await writeFile(join(home, `f${index}`), String(index))
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(calls).toBe(1)
    } finally {
      watch.close()
    }
    await writeFile(join(home, 'after'), 'x')
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(calls).toBe(1)
  })

  it('calls every pollMs anyway', async () => {
    let calls = 0
    const watch = new HomeWatch(folders, () => (calls += 1), { quietMs: 10, pollMs: 100 })
    try {
      await new Promise((resolve) => setTimeout(resolve, 450))
      expect(calls).toBeGreaterThanOrEqual(2)
    } finally {
      watch.close()
    }
  })
})
