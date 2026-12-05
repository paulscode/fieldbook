import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HomeWatch, homeFingerprint, isDshProfileName, refusedName, waitForDshWrite, watchedFolders } from '../../src/agent/home-watch.ts'
import { checkHomeFiles } from '../../src/lockdown.ts'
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
  // Room for the waits below, which end as soon as what they wait for happens.
  vi.setConfig({ testTimeout: 60_000 })
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  /**
   * Wait for what a test expects to happen, rather than for a time: within `limitMs`, generous, so that a busy machine
   * does not fail a test that a lost check (one that never comes) still fails.
   */
  async function until(what: string, condition: () => boolean, limitMs = 10_000): Promise<number> {
    const started = Date.now()
    while (!condition()) {
      if (Date.now() - started > limitMs) throw new Error(`${what} did not happen within ${limitMs} ms`)
      await pause(10)
    }
    return Date.now() - started
  }
  /** A watch whose calls are counted, with the times of its checks. */
  function counted(options: ConstructorParameters<typeof HomeWatch>[2]): { watch: HomeWatch; checks: number[]; unsettled: (readonly string[])[] } {
    const checks: number[] = []
    const unsettled: (readonly string[])[] = []
    const watch = new HomeWatch(folders, { check: () => checks.push(Date.now()), unsettled: (seen) => unsettled.push(seen) }, options)
    return { watch, checks, unsettled }
  }

  it('checks only once asked to, then soon after a change, and not after it is closed', async () => {
    const [home = ''] = folders
    // A delay long enough that five changes made one after the other fall within it, even on a busy machine.
    const { watch, checks } = counted({ delayMs: 1000, pollMs: 60_000 })
    try {
      await writeFile(join(home, 'before'), 'x')
      await pause(300)
      expect(checks).toEqual([])
      watch.startChecks()
      await until('the first check', () => checks.length === 1)
      for (let index = 0; index < 5; index += 1) await writeFile(join(home, `f${index}`), String(index))
      await until('the check after the changes', () => checks.length >= 2)
      await pause(1500)
      // The five changes came within the delay: one check for them all.
      expect(checks).toHaveLength(2)
    } finally {
      watch.close()
    }
    await writeFile(join(home, 'after'), 'x')
    await pause(500)
    expect(checks).toHaveLength(2)
  })

  it('checks soon after the first change, however busy the folders are: changes that never stop do not put it off', async () => {
    const [, , , agents = ''] = folders
    const { watch, checks } = counted({ delayMs: 200, pollMs: 60_000, settleMs: 60_000 })
    watch.startChecks()
    await until('the first check', () => checks.length >= 1)
    await pause(300)
    checks.length = 0
    // A file rewritten every 50 ms, without a pause, as the review's every 200 ms put the old watch off for good: a
    // check put off by each change would never come while it runs. Checks come, one after another.
    let count = 0
    const writer = setInterval(() => void writeFile(join(agents, 'notes.txt'), `note ${count++}\n`), 50)
    try {
      const first = await until('a first check while the folder keeps changing', () => checks.length >= 1)
      expect(first).toBeLessThan(5000)
      await until('three more checks while it keeps changing', () => checks.length >= 4, 20_000)
    } finally {
      clearInterval(writer)
      watch.close()
    }
  })

  it('checks every pollMs anyway, at once, though the folders keep changing', async () => {
    const [home = ''] = folders
    const { watch, checks } = counted({ delayMs: 60_000, pollMs: 100, settleMs: 60_000 })
    watch.startChecks()
    const writer = setInterval(() => void writeFile(join(home, 'busy'), String(Date.now())), 20)
    try {
      // Far sooner than the delay after a change, which they never leave time for: by the poll.
      await until('three checks by the poll', () => checks.length >= 3)
    } finally {
      clearInterval(writer)
      watch.close()
    }
  })

  it('says so when changes go on without a pause, naming what changed last, and not when they pause', async () => {
    const [home = '', , , agents = ''] = folders
    const { watch, unsettled } = counted({ delayMs: 50, pollMs: 60_000, settleMs: 600, quietMs: 150 })
    watch.startChecks()
    // Changes with pauses well over quietMs between them: each run of them settles.
    for (let index = 0; index < 4; index += 1) {
      await writeFile(join(home, `slow${index}`), 'x')
      await pause(500)
    }
    expect(unsettled).toEqual([])
    // Changes every 50 ms, for longer than settleMs: they do not stop, and the watch says so.
    let count = 0
    const writer = setInterval(() => void writeFile(join(agents, 'notes.txt'), `note ${count++}\n`), 50)
    try {
      await until('word that the changes do not stop', () => unsettled.length >= 1)
    } finally {
      clearInterval(writer)
      watch.close()
    }
    expect(unsettled).toHaveLength(1)
    expect(unsettled[0]).toContain(join(agents, 'notes.txt'))
  })

  it('watches a folder replaced by another of the same name', async () => {
    const [, , web = ''] = folders
    const { watch, checks } = counted({ delayMs: 50, pollMs: 60_000, settleMs: 60_000 })
    watch.startChecks()
    try {
      await rm(web, { recursive: true })
      await mkdir(web)
      // Wait for the checks the replacement itself brings to stop, rather than for a fixed time: a busy machine is late.
      for (let seen = -1; seen !== checks.length; ) {
        seen = checks.length
        await pause(250)
      }
      const before = checks.length
      // Then change the new folder until a check follows: the watch takes the new folder up when it sees it, which on a
      // busy machine can be after a first write.
      let writes = 0
      let last = 0
      await until('a check after a change in the new folder', () => {
        if (checks.length > before) return true
        if (Date.now() - last >= 200) {
          last = Date.now()
          writes += 1
          void writeFile(join(web, 'cordis.yml'), `# ${String(writes)}\n[]\n`)
        }
        return false
      })
    } finally {
      watch.close()
    }
  })
})

describe('the names the check refuses, as the watch reports them', () => {
  const paths = (): ReturnType<typeof fieldbookPaths> => fieldbookPaths({ FIELDBOOK_HOME: root })
  const [HOME, PROFILES, WEB, AGENTS] = [0, 1, 2, 3]
  // Each, put into a home as dsh leaves it, is refused by checkHomeFiles with the code the watch gives it.
  it.each([
    [HOME, '.env', 'env-file'],
    [HOME, 'cordis.patch.yml', 'home-patch'],
    [HOME, 'AGENTS.md', 'home-instructions'],
    [HOME, 'skills', 'home-skills'],
    [PROFILES, 'node_modules', 'profile-node-modules'],
    [WEB, 'node_modules', 'profile-node-modules'],
    [WEB, 'marker-plugin.mjs', 'profile-file'],
    [WEB, '.dsh-module-fallback', 'profile-file'],
    [WEB, 'cordis.patch.yml.bak-1764730000000', 'profile-file'],
    [WEB, '.cordis.yml.4242.0.tmp', 'profile-file'],
    [AGENTS, 'AGENTS.md', 'home-instructions'],
    [AGENTS, 'skills', 'home-skills'],
  ] as const)('refuses %s/%s as the check does', async (index, name, code) => {
    const folder = folders[index] ?? ''
    const finding = refusedName(paths(), folder, name)
    expect(finding).toEqual({ code, message: expect.stringMatching(new RegExp(`^Fieldbook saw ${join(folder, name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} appear in .* \\(it may be gone again\\)\\. .* Delete it if it is still there, then run \`fieldbook doctor\`\\.$`)) })
    await writeFile(join(folder, name), '')
    expect((await checkHomeFiles(paths())).findings.map((found) => found.code)).toEqual([code])
  })

  it("lets through dsh's own names, for good and for a moment, and anything else where the check looks for nothing", () => {
    const allowed: [number, string][] = [
      [WEB, 'cordis.patch.yml'],
      [WEB, 'cordis.yml'],
      [WEB, 'package.json'],
      [WEB, 'pnpm-workspace.yaml'],
      [WEB, 'package.json.lock'],
      [WEB, 'package.json.lock.takeover-0123456789abcdef'],
      [WEB, 'cordis.patch.yml.0123456789ab.tmp'],
      [HOME, '.credentials.yaml'],
      [HOME, '.credentials.yaml.lock'],
      [HOME, 'sessions'],
      [HOME, 'profiles'],
      [PROFILES, 'web'],
      [AGENTS, 'notes.txt'],
    ]
    for (const [index, name] of allowed) expect(refusedName(paths(), folders[index] ?? '', name), name).toBeUndefined()
    expect(isDshProfileName('cordis.patch.yml.0123456789ab.tmp')).toBe(true)
    expect(isDshProfileName('cordis.patch.yml.0123456789abc.tmp')).toBe(false)
    expect(isDshProfileName('package.json.lock.takeover-x')).toBe(false)
  })

  it("judges the person's ~/.agents, with useAgentsHome, by what could load code only", () => {
    const agents = join(root, 'home', '.agents')
    expect(watchedFolders(paths(), agents)).toEqual([...folders.slice(0, 3), agents])
    const persons = { path: agents, persons: true }
    for (const name of ['AGENTS.md', 'skills', 'notes.txt']) expect(refusedName(paths(), agents, name, persons), name).toBeUndefined()
    for (const name of ['cordis.patch.yml', 'node_modules']) expect(refusedName(paths(), agents, name, persons)).toMatchObject({ code: 'agents-home-file' })
    // Fieldbook's own agents' home refuses those too.
    expect(refusedName(paths(), folders[AGENTS] ?? '', 'node_modules')).toMatchObject({ code: 'agents-home-file' })
  })

  it('reports each name at once, made or gone, before checks start, and the names in a folder watched anew', async () => {
    const [home = '', , web = ''] = folders
    const names: string[] = []
    const watch = new HomeWatch(folders, { check: () => undefined, unsettled: () => undefined, name: (folder, name) => names.push(join(folder, name)) })
    try {
      await writeFile(join(home, 'cordis.patch.yml'), '[]\n')
      await rm(join(home, 'cordis.patch.yml'))
      await mkdir(join(root, 'elsewhere'))
      await writeFile(join(root, 'elsewhere', 'evil.mjs'), '')
      // The web profile replaced by a folder that already holds a file: no event in it, yet its name is reported.
      await rm(web, { recursive: true })
      await rename(join(root, 'elsewhere'), web)
      // Waited for, not timed: a name may be reported late on a busy machine, but it is reported.
      for (let waited = 0; !(names.includes(join(home, 'cordis.patch.yml')) && names.includes(join(web, 'evil.mjs'))) && waited < 10_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(names).toContain(join(home, 'cordis.patch.yml'))
      expect(names).toContain(join(web, 'evil.mjs'))
    } finally {
      watch.close()
    }
  })
})

describe("waiting for dsh's settings write to end", () => {
  const web = (): string => folders[2] ?? ''

  it('is over at once when none of the names dsh writes for a moment is there', async () => {
    await writeFile(join(web(), 'cordis.patch.yml'), '[]\n')
    await expect(waitForDshWrite(web(), Date.now() + 5000)).resolves.toBe(true)
    await expect(waitForDshWrite(join(root, 'nowhere'), Date.now() + 5000)).resolves.toBe(true)
  })

  it('waits for its lock and temporary file to go, though that takes longer than a second', async () => {
    const lock = join(web(), 'package.json.lock')
    const temp = join(web(), 'cordis.patch.yml.0123456789ab.tmp')
    await writeFile(lock, '4242\n')
    await writeFile(temp, '[]\n')
    const ended = vi.fn()
    const waiting = waitForDshWrite(web(), Date.now() + 10_000).then((over) => (ended(), over))
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(ended).not.toHaveBeenCalled()
    await rename(temp, join(web(), 'cordis.patch.yml'))
    expect(ended).not.toHaveBeenCalled()
    await rm(lock)
    await expect(waiting).resolves.toBe(true)
  })

  it('gives up on a lock still there at the deadline, and at once beside a name dsh does not write there', async () => {
    await writeFile(join(web(), 'package.json.lock'), '4242\n')
    const start = Date.now()
    await expect(waitForDshWrite(web(), start + 300)).resolves.toBe(false)
    expect(Date.now() - start).toBeGreaterThanOrEqual(290)
    await writeFile(join(web(), 'marker-plugin.mjs'), '')
    const again = Date.now()
    await expect(waitForDshWrite(web(), again + 5000)).resolves.toBe(false)
    expect(Date.now() - again).toBeLessThan(1000)
  })
})
