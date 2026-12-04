// The checkpoint service with the real git: a turn's record, a file as it was, the undo's plan and the undo itself,
// what undo refuses, and housekeeping.
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CheckpointService, checkpointSettingsOf, DEFAULT_CHECKPOINT_SETTINGS } from '../../src/checkpoints/service.ts'
import type { CheckpointSettings } from '../../src/checkpoints/service.ts'
import { SnapshotError } from '../../src/checkpoints/store.ts'
import type { SnapshotRecord } from '../../src/checkpoints/store.ts'
import type { Attribution } from '../../src/checkpoints/changes.ts'
import { TurnTracker } from '../../src/checkpoints/tracker.ts'

let base = ''
let project = ''
let root = ''
let settings: CheckpointSettings
let running: Set<string>
let service: CheckpointService
const notes: string[] = []

const NOBODY: Attribution = { otherSessions: 0, backgroundCommands: false, own: new Set(), others: new Set() }

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'fieldbook-ckpt-service-'))
  project = join(base, 'project')
  root = join(base, 'state', 'checkpoints')
  await mkdir(project)
  settings = { ...DEFAULT_CHECKPOINT_SETTINGS }
  running = new Set()
  notes.length = 0
  service = new CheckpointService({ root, settings: async () => settings, refusal: () => undefined, busyIn: async (folder) => (running.has(folder) ? 'A session runs in this folder.' : undefined), log: (line) => notes.push(line) })
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

/** A turn: a snapshot, what `change` does, a snapshot, and its record. */
async function turn(sessionId: string, number: number, change: () => Promise<void>, attribution: Attribution = NOBODY): Promise<{ before: SnapshotRecord; after: SnapshotRecord }> {
  const before = await service.snapshot(project)
  await service.openTurn(project, sessionId, number, Date.now())
  await change()
  const after = await service.snapshot(project)
  await service.closeTurn({ folder: project, sessionId, turn: number, startedAt: before.startedAt, endedAt: Date.now(), before, after, late: false, attribution })
  return { before, after }
}

describe('whose change a file is', () => {
  it('is nobody\'s alone when both sessions\' file tools changed it', async () => {
    const { ownerOf } = await import('../../src/checkpoints/changes.ts')
    const attribution = { otherSessions: 1, backgroundCommands: false, own: new Set(['both', 'mine']), others: new Set(['both', 'theirs']) }
    expect(['both', 'mine', 'theirs', 'nobody'].map((path) => ownerOf(path, attribution))).toEqual(['uncertain', 'turn', 'other', 'uncertain'])
  })
})

describe('settings', () => {
  it('fills in what config.json leaves out', () => {
    expect(checkpointSettingsOf(undefined)).toEqual({ enabled: true, maxFileBytes: 5 * 1024 * 1024, keepDays: 30 })
    expect(checkpointSettingsOf({ maxFileMB: 1.5, keepDays: 3, enabled: false })).toEqual({ enabled: false, maxFileBytes: 1572864, keepDays: 3 })
  })
})

describe('CheckpointService', () => {
  it('says when checkpoints are off, and why', async () => {
    settings = { ...settings, enabled: false }
    expect((await service.availability(project)).problem).toBe('off')
    settings = { ...settings, enabled: true }
    const noGit = new CheckpointService({ root, settings: async () => settings, refusal: () => undefined, log: () => undefined, findGit: async () => undefined })
    expect(await noGit.availability(project)).toEqual({ available: false, problem: 'no-git', message: 'Undo is off: it needs git (2.25 or newer).' })
    await expect(noGit.snapshot(project)).rejects.toBeInstanceOf(SnapshotError)
    const refusing = new CheckpointService({ root, settings: async () => settings, refusal: () => 'Not in your home folder.', log: () => undefined })
    expect((await refusing.availability(project)).problem).toBe('folder-refused')
    expect((await service.availability(project)).available).toBe(true)
  })

  it('records a turn: running until it ends, then what it changed', async () => {
    await writeFile(join(project, 'a.ts'), 'const a = 1\n')
    const before = await service.snapshot(project)
    await service.openTurn(project, 'session-1', 1, 1000)
    expect((await service.turns(project, 'session-1')).turns.map((record) => record.state)).toEqual(['running'])
    await writeFile(join(project, 'a.ts'), 'const a = 2\nconst b = 3\n')
    await writeFile(join(project, 'b.ts'), 'new\n')
    const after = await service.snapshot(project)
    await service.closeTurn({ folder: project, sessionId: 'session-1', turn: 1, startedAt: 1000, endedAt: 2000, before, after, late: true, attribution: NOBODY })
    const [record] = (await service.turns(project, 'session-1')).turns
    expect(record).toMatchObject({ state: 'done', turn: 1, filesTotal: 2, added: 3, removed: 1, late: true, overlap: null, protectedGit: [], endedAt: 2000 })
    expect(record?.files.map((file) => file.path)).toEqual(['a.ts', 'b.ts'])
    expect((await service.turns(project, 'session-2')).turns).toEqual([])
  })

  it('records why a turn has no checkpoint', async () => {
    const after = await service.snapshot(project)
    await service.closeTurn({ folder: project, sessionId: 's', turn: 4, startedAt: 1, endedAt: 2, before: new SnapshotError('too-many-files', 'Too many.'), after, late: false, attribution: NOBODY })
    expect((await service.turns(project, 's')).turns[0]).toMatchObject({ state: 'unavailable', problem: 'too-many-files', message: 'Too many.' })
    await expect(service.undoPlan(project, 's', 4)).rejects.toThrow('Too many.')
  })

  it('gives a file as it was before the turn, and nothing for one the turn made', async () => {
    await writeFile(join(project, 'a.ts'), 'old\n')
    await turn('s', 1, async () => {
      await writeFile(join(project, 'a.ts'), 'new\n')
      await writeFile(join(project, 'b.ts'), 'b\n')
    })
    expect((await service.fileAt(project, 's', 1, 'before', 'a.ts'))?.content.toString()).toBe('old\n')
    expect((await service.fileAt(project, 's', 1, 'after', 'a.ts'))?.content.toString()).toBe('new\n')
    expect(await service.fileAt(project, 's', 1, 'before', 'b.ts')).toBeUndefined()
    await expect(service.fileAt(project, 's', 1, 'before', '../outside')).rejects.toThrow('not a path in the folder')
    await expect(service.fileAt(project, 's', 1, 'before', '.git/config')).rejects.toThrow('not a path in the folder')
    await expect(service.fileAt(project, 's', 2, 'before', 'a.ts')).rejects.toThrow('no checkpoint')
  })

  it('undoes a turn: what it changed put back, what it made removed, with the folders it made', async () => {
    await writeFile(join(project, 'keep.ts'), 'keep\n')
    await writeFile(join(project, 'a.ts'), 'old\n')
    await writeFile(join(project, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    await writeFile(join(project, 'gone.ts'), 'was here\n')
    await mkdir(join(project, 'lib'))
    await writeFile(join(project, 'lib', 'x.ts'), 'x\n')
    await turn('s', 1, async () => {
      await writeFile(join(project, 'a.ts'), 'new\n')
      await writeFile(join(project, 'run.sh'), 'echo changed\n', { mode: 0o644 })
      await rm(join(project, 'gone.ts'))
      await mkdir(join(project, 'deep', 'er'), { recursive: true })
      await writeFile(join(project, 'deep', 'er', 'made.ts'), 'made\n')
      await writeFile(join(project, 'lib', 'y.ts'), 'y\n')
    })
    const plan = await service.undoPlan(project, 's', 1)
    expect(plan.entries.map((entry) => [entry.path, entry.action, entry.owner, entry.changedSince])).toEqual([
      ['a.ts', 'restore', 'turn', false],
      ['deep/er/made.ts', 'delete', 'turn', false],
      ['gone.ts', 'restore', 'turn', false],
      ['lib/y.ts', 'delete', 'turn', false],
      ['run.sh', 'restore', 'turn', false],
    ])
    const outcome = await service.undo(project, 's', 1, plan.token, [])
    expect(outcome.failed).toEqual([])
    expect(await readFile(join(project, 'a.ts'), 'utf8')).toBe('old\n')
    expect(await readFile(join(project, 'gone.ts'), 'utf8')).toBe('was here\n')
    expect(((await lstat(join(project, 'run.sh'))).mode & 0o111) !== 0).toBe(true)
    expect((await readdir(project)).sort()).toEqual(['a.ts', 'gone.ts', 'keep.ts', 'lib', 'run.sh'])
    expect(await readdir(join(project, 'lib'))).toEqual(['x.ts'])
    expect((await service.turns(project, 's')).turns[0]?.undoneAt).not.toBeNull()
  })

  it('names a file changed after the turn, and refuses an undo whose files changed since its plan', async () => {
    await writeFile(join(project, 'retry.ts'), 'v1\n')
    await turn('s', 1, async () => writeFile(join(project, 'retry.ts'), 'v2\n'))
    await writeFile(join(project, 'retry.ts'), 'v3 by hand\n')
    const plan = await service.undoPlan(project, 's', 1)
    expect(plan.entries).toEqual([{ path: 'retry.ts', action: 'restore', owner: 'turn', changedSince: true, protected: false }])
    await writeFile(join(project, 'retry.ts'), 'v4 meanwhile\n')
    await expect(service.undo(project, 's', 1, plan.token, [])).rejects.toMatchObject({ code: 'changed' })
    expect(await readFile(join(project, 'retry.ts'), 'utf8')).toBe('v4 meanwhile\n')
    const again = await service.undoPlan(project, 's', 1)
    await service.undo(project, 's', 1, again.token, [])
    expect(await readFile(join(project, 'retry.ts'), 'utf8')).toBe('v1\n')
  })

  it('leaves files it cannot tell are the turn\'s unless they are ticked', async () => {
    await writeFile(join(project, 'mine.ts'), '1\n')
    await writeFile(join(project, 'theirs.ts'), '1\n')
    await writeFile(join(project, 'unknown.ts'), '1\n')
    await turn(
      's',
      1,
      async () => {
        for (const name of ['mine.ts', 'theirs.ts', 'unknown.ts']) await writeFile(join(project, name), '2\n')
      },
      { otherSessions: 1, backgroundCommands: false, own: new Set(['mine.ts']), others: new Set(['theirs.ts']) },
    )
    const plan = await service.undoPlan(project, 's', 1)
    expect(plan.overlap).toEqual({ sessions: 1, backgroundCommands: false })
    expect(plan.entries.map((entry) => [entry.path, entry.owner])).toEqual([
      ['mine.ts', 'turn'],
      ['theirs.ts', 'other'],
      ['unknown.ts', 'uncertain'],
    ])
    await service.undo(project, 's', 1, plan.token, ['unknown.ts'])
    expect(await readFile(join(project, 'mine.ts'), 'utf8')).toBe('1\n')
    expect(await readFile(join(project, 'unknown.ts'), 'utf8')).toBe('1\n')
    expect(await readFile(join(project, 'theirs.ts'), 'utf8')).toBe('2\n')
  })

  it('waits until nothing runs in the folder', async () => {
    await turn('s', 1, async () => writeFile(join(project, 'a'), 'a'))
    const plan = await service.undoPlan(project, 's', 1)
    running.add(project)
    await expect(service.undo(project, 's', 1, plan.token, [])).rejects.toMatchObject({ code: 'running' })
    expect(await readdir(project)).toEqual(['a'])
  })

  it('never writes through a link, out of the folder, or into .git', async () => {
    const outside = join(base, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'target.txt'), 'outside\n')
    await mkdir(join(project, 'sub'))
    await writeFile(join(project, 'sub', 'f.txt'), 'before\n')
    await writeFile(join(project, 'linked.txt'), 'before\n')
    await turn('s', 1, async () => {
      await writeFile(join(project, 'sub', 'f.txt'), 'after\n')
      await writeFile(join(project, 'linked.txt'), 'after\n')
    })
    // Meanwhile: the folder on the way became a link out of the project, and the file a link to a file outside.
    await rm(join(project, 'sub'), { recursive: true })
    await symlink(outside, join(project, 'sub'))
    await rm(join(project, 'linked.txt'))
    await symlink(join(outside, 'target.txt'), join(project, 'linked.txt'))
    const plan = await service.undoPlan(project, 's', 1)
    const outcome = await service.undo(project, 's', 1, plan.token, [])
    expect(outcome.failed.map((failure) => failure.path)).toEqual(['sub/f.txt'])
    expect(outcome.failed[0]?.why).toContain('link')
    expect(outcome.restored).toEqual(['linked.txt'])
    // The link was replaced by the file, not written through.
    expect((await lstat(join(project, 'linked.txt'))).isFile()).toBe(true)
    expect(await readFile(join(project, 'linked.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(join(outside, 'target.txt'), 'utf8')).toBe('outside\n')
    expect(await readdir(outside)).toEqual(['target.txt'])
    await expect(service.undo(project, 's', 1, 'x', ['../outside/target.txt'])).rejects.toMatchObject({ code: 'changed' })
  })

  it('puts a link back as a link, and refuses a folder where a file was', async () => {
    await symlink('somewhere', join(project, 'link'))
    await writeFile(join(project, 'file'), 'f\n')
    await turn('s', 1, async () => {
      await rm(join(project, 'link'))
      await writeFile(join(project, 'link'), 'now a file\n')
      await rm(join(project, 'file'))
      await mkdir(join(project, 'file'))
      await writeFile(join(project, 'file', 'inside'), 'i\n')
    })
    const plan = await service.undoPlan(project, 's', 1)
    const outcome = await service.undo(project, 's', 1, plan.token, [])
    expect(await readlink(join(project, 'link'))).toBe('somewhere')
    expect(outcome.failed.map((failure) => [failure.path, failure.why])).toEqual([['file', 'A folder is there now.']])
  })

  it('lists apart what it cannot put back: a file too large to keep, and the project\'s .git', async () => {
    settings = { ...settings, maxFileBytes: 100 }
    await mkdir(join(project, '.git'))
    await writeFile(join(project, '.git', 'config'), '[core]\n')
    await turn('s', 1, async () => {
      await writeFile(join(project, 'huge.bin'), Buffer.alloc(1000))
      await writeFile(join(project, 'small.txt'), 'ok\n')
      await writeFile(join(project, '.git', 'config'), '[core]\n\tfsmonitor = evil\n')
    })
    const plan = await service.undoPlan(project, 's', 1)
    expect(plan.entries.map((entry) => entry.path)).toEqual(['small.txt'])
    expect(plan.protectedGit).toEqual(['.git/config'])
    const [record] = (await service.turns(project, 's')).turns
    expect(record?.skipped).toEqual(['huge.bin'])
    await service.undo(project, 's', 1, plan.token, [])
    expect(await readFile(join(project, '.git', 'config'), 'utf8')).toContain('evil')
  })

  it('forgets a deleted session\'s checkpoints, and prunes old ones', async () => {
    await turn('gone', 1, async () => writeFile(join(project, 'a'), '1'))
    await turn('kept', 1, async () => writeFile(join(project, 'a'), '2'))
    expect(await service.forget(['gone'])).toBe(1)
    expect((await service.turns(project, 'gone')).turns).toEqual([])
    expect((await service.turns(project, 'kept')).turns).toHaveLength(1)
    await service.prune()
    expect((await service.turns(project, 'kept')).turns).toHaveLength(1)
    // Thirty days on: nothing is left, and the shadow folder goes.
    const later = Date.now() + 31 * 24 * 60 * 60_000
    const realNow = Date.now
    Date.now = () => later
    try {
      await service.prune()
    } finally {
      Date.now = realNow
    }
    expect(await readdir(root)).toEqual([])
    expect(notes.some((note) => note.includes('removed the shadow repository'))).toBe(true)
  })

  it('keeps the checkpoints of a folder that is not there now (a disk not mounted) until they are old enough to go', async () => {
    await turn('s', 1, async () => writeFile(join(project, 'a'), '1'))
    await rm(project, { recursive: true })
    const fresh = new CheckpointService({ root, settings: async () => settings, refusal: () => undefined, log: () => undefined })
    await fresh.prune()
    expect(await readdir(root)).toHaveLength(1)
    const realNow = Date.now
    Date.now = () => realNow() + 31 * 24 * 60 * 60_000
    try {
      await fresh.prune()
    } finally {
      Date.now = realNow
    }
    expect(await readdir(root)).toEqual([])
  })

  it('takes the first snapshot of a folder in the background when asked', async () => {
    await writeFile(join(project, 'a'), '1')
    expect(await service.prepare(project)).toEqual({ state: 'preparing' })
    // The next snapshot waits for it, in line.
    await service.snapshot(project)
    expect(await service.prepare(project)).toEqual({ state: 'ready' })
  })

  it("never lets go of a running turn's start, nor a snapshot the tracker holds, when another session is forgotten", async () => {
    await writeFile(join(project, 'a.txt'), 'one\n')
    await turn('X', 1, async () => writeFile(join(project, 'x.txt'), 'x\n'))
    // Session Y begins a turn now: its start is recorded with the turn as soon as it is taken.
    await writeFile(join(project, 'a.txt'), 'two\n')
    const y0 = service.snapshot(project)
    await service.openTurn(project, 'Y', 1, Date.now(), y0)
    // A window's "before" the tracker holds.
    const held = await service.snapshot(project)
    service.pin(held.id)
    await writeFile(join(project, 'b.txt'), 'b\n')
    await service.snapshot(project)
    expect(await service.forget(['X'])).toBe(1)
    await writeFile(join(project, 'y.txt'), 'y\n')
    const y1 = await service.snapshot(project)
    await service.closeTurn({ folder: project, sessionId: 'Y', turn: 1, startedAt: Date.now(), endedAt: Date.now(), before: await y0, after: y1, late: false, attribution: NOBODY })
    const [record] = (await service.turns(project, 'Y')).turns
    expect(record).toMatchObject({ state: 'done', problem: null })
    expect(record?.files.map((file) => file.path)).toEqual(['b.txt', 'y.txt'])
    expect((await service.fileAt(project, 'Y', 1, 'before', 'a.txt'))?.content.toString()).toBe('two\n')
    // The held one is still there to be used.
    await service.openTurn(project, 'Z', 1, Date.now(), Promise.resolve(held))
    await service.closeTurn({ folder: project, sessionId: 'Z', turn: 1, startedAt: 1, endedAt: 2, before: held, after: y1, late: false, attribution: NOBODY })
    expect((await service.fileAt(project, 'Z', 1, 'before', 'a.txt'))?.content.toString()).toBe('two\n')
  })

  it("removes the whole shadow folder, and every copy of the deleted session's files, when no turn is left", async () => {
    await turn('gone', 1, async () => writeFile(join(project, 'secret.txt'), 'TOP-SECRET-VALUE\n'))
    await rm(join(project, 'secret.txt'))
    await service.snapshot(project)
    expect(await service.forget(['gone'])).toBe(1)
    expect(await readdir(root)).toEqual([])
  })

  it('honours the off switch at every snapshot, in a folder already open', async () => {
    await service.snapshot(project)
    settings = { ...settings, enabled: false }
    await expect(service.snapshot(project)).rejects.toMatchObject({ problem: 'off' })
  })

  it('leaves files that crossed the size limit out of what a turn changed, and its numbers', async () => {
    settings = { ...settings, maxFileBytes: 100 }
    await writeFile(join(project, 'grows.txt'), 'small\n')
    await writeFile(join(project, 'small.txt'), 'a\n')
    await turn('s', 1, async () => {
      await writeFile(join(project, 'grows.txt'), 'x\n'.repeat(200))
      await writeFile(join(project, 'small.txt'), 'b\n')
    })
    const [record] = (await service.turns(project, 's')).turns
    expect(record).toMatchObject({ filesTotal: 1, added: 1, removed: 1, skipped: ['grows.txt'] })
    expect(record?.files.map((file) => file.path)).toEqual(['small.txt'])
  })

  it('names every protected file a turn changed, however many files it changed', async () => {
    await turn('s', 1, async () => {
      for (let index = 0; index < 2100; index += 1) await writeFile(join(project, `f${String(index).padStart(4, '0')}`), 'x')
      await mkdir(join(project, '.vscode'))
      await writeFile(join(project, '.vscode', 'tasks.json'), '{}')
    })
    const [record] = (await service.turns(project, 's')).turns
    expect(record?.filesTotal).toBe(2101)
    expect(record?.files).toHaveLength(2000)
    expect(record?.protectedFiles).toEqual(['.vscode/tasks.json'])
  })

  it('keeps its state file within its size, dropping the oldest turns', async () => {
    const { MAX_STATE_BYTES } = await import('../../src/checkpoints/service.ts')
    const big = 'p'.repeat(4000)
    const own = new Set(Array.from({ length: 1000 }, (_, index) => `${big}${index}`))
    for (let index = 1; index <= 4; index += 1) await turn('s', index, async () => writeFile(join(project, 'a'), String(index)), { otherSessions: 1, backgroundCommands: false, own, others: new Set() })
    const size = (await readFile(join(root, (await readdir(root))[0] ?? '', 'state.json'))).length
    expect(size).toBeLessThanOrEqual(MAX_STATE_BYTES)
    expect((await service.turns(project, 's')).turns.map((record) => record.turn).at(-1)).toBe(4)
  })

  it('looks for git again each time it is asked while it is missing', async () => {
    let found = false
    const later = new CheckpointService({ root, settings: async () => settings, refusal: () => undefined, log: () => undefined, findGit: async () => (found ? { path: '/usr/bin/git', version: '2.43.0' } : undefined) })
    expect((await later.availability(project)).problem).toBe('no-git')
    found = true
    expect((await later.availability(project)).available).toBe(true)
  })

  it('asks again whether anything runs in the folder just before it writes, and writes nothing if something does', async () => {
    await writeFile(join(project, 'a'), 'before\n')
    await turn('s', 1, async () => writeFile(join(project, 'a'), 'after\n'))
    const plan = await service.undoPlan(project, 's', 1)
    let asked = 0
    const checking = new CheckpointService({
      root,
      settings: async () => settings,
      refusal: () => undefined,
      log: () => undefined,
      busyIn: async () => ((asked += 1) > 1 ? 'A background command runs in this folder.' : undefined),
    })
    await expect(checking.undo(project, 's', 1, plan.token, [])).rejects.toMatchObject({ code: 'running' })
    expect(asked).toBe(2)
    expect(await readFile(join(project, 'a'), 'utf8')).toBe('after\n')
  })

  it('remembers a folder has too many files for a while, without reading it again', async () => {
    for (let index = 0; index < 12; index += 1) await writeFile(join(project, `f${index}`), 'x')
    const small = new CheckpointService({ root, settings: async () => settings, refusal: () => undefined, log: () => undefined, maxFiles: 10 })
    await expect(small.snapshot(project)).rejects.toMatchObject({ problem: 'too-many-files' })
    for (let index = 0; index < 12; index += 1) await rm(join(project, `f${index}`))
    await expect(small.snapshot(project)).rejects.toMatchObject({ problem: 'too-many-files' })
  })

  it("pins a window's before in the folder's queue as it is taken: a forget queued right behind it keeps it", async () => {
    await turn('X', 1, async () => writeFile(join(project, 'x'), 'x'))
    const tracker = new TurnTracker(
      {
        sessionInfo: async () => ({ cwd: project, parentSessionId: undefined }),
        follow: async (_id, handlers) => {
          follow = handlers.onEvents
          return { close: () => undefined }
        },
        backgroundCommandsElsewhere: async () => false,
        log: () => undefined,
      },
      service,
    )
    let follow: (events: readonly { type: string; seq: number; time: number; data: unknown }[]) => void = () => undefined
    const pending = tracker.before('Y')
    await new Promise((resolve) => setImmediate(resolve))
    const forgot = service.forget(['X'])
    expect(await pending).toEqual({ state: 'taken' })
    expect(await forgot).toBe(1)
    expect(await readdir(root)).toHaveLength(1)
    await tracker.status('Y', true)
    const now = Date.now()
    follow([{ seq: 1, time: now, type: 'turn/start', data: { turn: 1 } }])
    await writeFile(join(project, 'y'), 'y')
    follow([{ seq: 2, time: now + 1, type: 'turn/end', data: { turn: 1 } }])
    await tracker.status('Y', false)
    await tracker.settled()
    expect((await service.turns(project, 'Y')).turns).toMatchObject([{ state: 'done', problem: null }])
    await tracker.close()
  })

  it("lets go of a window's before when its session is forgotten, and when it waits too long, so nothing of it stays", async () => {
    const host = { sessionInfo: async () => ({ cwd: project, parentSessionId: undefined }), follow: async () => ({ close: () => undefined }), backgroundCommandsElsewhere: async () => false, log: () => undefined }
    await turn('S1', 1, async () => writeFile(join(project, '.env'), 'API_KEY=sk-live-PINNED-SECRET\n'))
    const tracker = new TurnTracker(host, service)
    expect(await tracker.before('S1')).toEqual({ state: 'taken' })
    await rm(join(project, '.env'))
    await tracker.forget(['S1'])
    expect(await service.forget(['S1'])).toBe(1)
    expect(await readdir(root)).toEqual([])
    // And one whose turn never comes is let go once it is too old to be used.
    await turn('S2', 1, async () => writeFile(join(project, 'a'), 'a'))
    const quick = new TurnTracker(host, service, { freshMs: 50 })
    expect(await quick.before('S2')).toEqual({ state: 'taken' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await service.forget(['S2'])).toBe(1)
    expect(await readdir(root)).toEqual([])
  })

  it('cuts one huge turn\'s record to its size, and never pushes the other turns out for it', async () => {
    for (let index = 1; index <= 3; index += 1) await turn('PERSON', index, async () => writeFile(join(project, 'a.txt'), `a${index}\n`))
    const ctl = '\u0001'.repeat(240)
    const deep = join(project, ctl, ctl, ctl)
    await mkdir(deep, { recursive: true })
    await turn('MODEL', 1, async () => {
      for (let index = 0; index < 2000; index += 1) await writeFile(join(deep, `${String(index).padStart(4, '0')}${ctl}`), '')
    })
    expect((await service.turns(project, 'PERSON')).turns.map((record) => record.turn)).toEqual([1, 2, 3])
    const [hostile] = (await service.turns(project, 'MODEL')).turns
    expect(hostile?.filesTotal).toBe(2000)
    expect(hostile?.files.length).toBeLessThan(2000)
    const { MAX_TURN_BYTES } = await import('../../src/checkpoints/service.ts')
    const state = JSON.parse(await readFile(join(root, (await readdir(root))[0] ?? '', 'state.json'), 'utf8')) as { turns: { sessionId: string }[] }
    for (const record of state.turns) expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(MAX_TURN_BYTES)
  })

  it("never pushes the person's turns out for what the snapshots of a hostile folder name", async () => {
    const { MAX_STATE_BYTES } = await import('../../src/checkpoints/service.ts')
    for (let index = 1; index <= 3; index += 1) await turn('PERSON', index, async () => writeFile(join(project, 'a.txt'), `a${index}\n`))
    // One command: 200 small repositories under a folder named with characters JSON escapes six times over.
    const ctl = '\u0001'.repeat(240)
    const folder = join(project, ctl, ctl, ctl)
    for (let index = 0; index < 200; index += 1) {
      const repo = join(folder, String(index).padStart(3, '0'), '.git')
      await mkdir(join(repo, 'objects'), { recursive: true })
      await mkdir(join(repo, 'refs'))
      await writeFile(join(repo, 'HEAD'), 'ref: refs/heads/main\n')
    }
    // The model's next turns, each changing one small file: every snapshot finds the 200 repositories again. Its names
    // are kept within their size; and a state file kept smaller than all of them (here, a tenth of the real cap)
    // shrinks the snapshot records of ended turns, never a turn.
    const small = Math.round(MAX_STATE_BYTES / 10)
    service = new CheckpointService({ root, settings: async () => settings, refusal: () => undefined, log: () => undefined, maxStateBytes: small })
    for (let index = 1; index <= 40; index += 1) await turn('MODEL', index, async () => writeFile(join(project, 'm.txt'), `${index}\n`))
    expect((await service.turns(project, 'PERSON')).turns.map((record) => record.turn)).toEqual([1, 2, 3])
    expect((await service.turns(project, 'MODEL')).turns).toHaveLength(40)
    const state = await readFile(join(root, (await readdir(root))[0] ?? '', 'state.json'), 'utf8')
    expect(Buffer.byteLength(state)).toBeLessThanOrEqual(small)
    expect(state).toContain('"shrunk":true')
    // Undo of an ended turn still works from its record.
    const plan = await service.undoPlan(project, 'PERSON', 3)
    expect(plan.entries.map((entry) => entry.path)).toEqual(['a.txt'])
  }, 120_000)
})
