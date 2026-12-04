// When the tracker takes snapshots, from dsh's status notices and the sessions' logs, with stand-ins for both.
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '../../src/gateway/wire.ts'
import { SnapshotError } from '../../src/checkpoints/store.ts'
import type { SnapshotRecord } from '../../src/checkpoints/store.ts'
import { BEFORE_FRESH_MS, changedPaths, TurnTracker } from '../../src/checkpoints/tracker.ts'
import type { TrackerHost, TrackerSink } from '../../src/checkpoints/tracker.ts'

interface Closed {
  folder: string
  sessionId: string
  turn: number
  before: string
  after: string
  late: boolean
  otherSessions: number
  own: string[]
  others: string[]
  backgroundCommands: boolean
}

function setup(sessions: Record<string, { cwd: string; parent?: string }>) {
  let clock = 1_000_000
  let taken = 0
  const snapshots: string[] = []
  const opened: string[] = []
  const closed: Closed[] = []
  /** The snapshots the tracker holds now (pinned), with how often. */
  const pins = new Map<string, number>()
  /** The start snapshot each opened turn's record got. */
  const recordedBefore = new Map<string, string>()
  const follows = new Map<string, (events: readonly SessionEvent[]) => void>()
  const followed: string[] = []
  let failNext = false
  let background = false
  const host: TrackerHost = {
    sessionInfo: async (id) => (sessions[id] === undefined ? undefined : { cwd: sessions[id].cwd, parentSessionId: sessions[id].parent }),
    follow: async (id, handlers) => {
      follows.set(id, handlers.onEvents)
      followed.push(id)
      return { close: () => follows.delete(id) }
    },
    backgroundCommandsElsewhere: async () => background,
    log: () => undefined,
    now: () => clock,
  }
  const sink: TrackerSink = {
    snapshot: async (folder, options) => {
      if (failNext) {
        failNext = false
        throw new SnapshotError('too-many-files', 'Too many.')
      }
      taken += 1
      const id = `snap${taken}`
      snapshots.push(`${id}@${folder}`)
      if (options?.pin === true) pins.set(id, (pins.get(id) ?? 0) + 1)
      return { id, tree: 'a'.repeat(40), startedAt: clock, doneAt: clock + 10, skipped: [], nested: [], git: {}, unreadable: false } satisfies SnapshotRecord
    },
    openTurn: async (folder, sessionId, turn, _startedAt, before) => {
      opened.push(`${sessionId}#${turn}@${folder}`)
      const taken = await before
      if (taken !== undefined && !(taken instanceof SnapshotError)) recordedBefore.set(`${sessionId}#${turn}`, taken.id)
    },
    pin: (id) => void pins.set(id, (pins.get(id) ?? 0) + 1),
    unpin: (id) => {
      const count = (pins.get(id) ?? 0) - 1
      if (count > 0) pins.set(id, count)
      else pins.delete(id)
    },
    closeTurn: async (input) => {
      closed.push({
        folder: input.folder,
        sessionId: input.sessionId,
        turn: input.turn,
        before: input.before instanceof SnapshotError ? `error:${input.before.problem}` : input.before.id,
        after: input.after instanceof SnapshotError ? `error:${input.after.problem}` : input.after.id,
        late: input.late,
        otherSessions: input.attribution.otherSessions,
        own: [...input.attribution.own].sort(),
        others: [...input.attribution.others].sort(),
        backgroundCommands: input.attribution.backgroundCommands,
      })
    },
  }
  const tracker = new TurnTracker(host, sink)
  let seq = 0
  const event = (type: string, data: unknown, time = clock): SessionEvent => ({ type, seq: ++seq, time, data })
  const emit = (id: string, ...events: SessionEvent[]): void => follows.get(id)?.(events)
  return {
    tracker,
    pins,
    recordedBefore,
    snapshots,
    opened,
    closed,
    followed,
    event,
    emit,
    tick: (ms: number) => (clock += ms),
    failNext: () => (failNext = true),
    background: (on: boolean) => (background = on),
    now: () => clock,
  }
}

describe('TurnTracker', () => {
  it('takes a snapshot when a session starts running, and at each turn\'s end; a queued turn begins where the last ended', async () => {
    const t = setup({ s1: { cwd: '/p' } })
    await t.tracker.status('s1', true)
    expect(t.snapshots).toEqual(['snap1@/p'])
    expect(t.followed).toEqual(['s1'])
    t.emit('s1', t.event('turn/start', { turn: 1 }), t.event('tool/call', { name: 'bash' }))
    t.tick(50)
    t.emit('s1', t.event('turn/end', { turn: 1 }), t.event('turn/start', { turn: 2 }))
    t.emit('s1', t.event('turn/end', { turn: 2 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.opened).toEqual(['s1#1@/p', 's1#2@/p'])
    expect(t.closed.map((c) => [c.turn, c.before, c.after])).toEqual([
      [1, 'snap1', 'snap2'],
      [2, 'snap2', 'snap3'],
    ])
    // The first snapshot finished after the first tool call began: late.
    expect(t.closed[0]?.late).toBe(true)
    expect(t.closed[1]?.late).toBe(false)
  })

  it('uses the snapshot a window took just before it sent, when it is recent', async () => {
    const t = setup({ s1: { cwd: '/p' } })
    expect(await t.tracker.before('s1')).toEqual({ state: 'taken' })
    t.tick(1000)
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 1 }))
    t.tick(5000)
    t.emit('s1', t.event('tool/call', {}), t.event('turn/end', { turn: 1 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.closed.map((c) => [c.before, c.after, c.late])).toEqual([['snap1', 'snap2', false]])
    // Not one that is stale.
    expect(await t.tracker.before('s1')).toEqual({ state: 'taken' })
    t.tick(BEFORE_FRESH_MS + 1)
    await t.tracker.status('s1', true)
    expect(t.snapshots).toEqual(['snap1@/p', 'snap2@/p', 'snap3@/p', 'snap4@/p'])
  })

  it('refuses a window\'s snapshot while the session runs, and for a session it does not know', async () => {
    const t = setup({ s1: { cwd: '/p' }, c1: { cwd: '/p', parent: 's1' } })
    await t.tracker.status('s1', true)
    expect(await t.tracker.before('s1')).toEqual({ state: 'running' })
    expect(await t.tracker.before('c1')).toEqual({ state: 'running' })
    expect(await t.tracker.before('nobody')).toEqual({ state: 'unknown' })
  })

  it('counts a subagent as its parent\'s turn: no snapshot of its own, its file tools\' changes the parent\'s', async () => {
    const t = setup({ s1: { cwd: '/p' }, c1: { cwd: '/p', parent: 's1' } })
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 1 }))
    await t.tracker.status('c1', true)
    t.emit('c1', t.event('tool/result', { meta: { diffs: [{ path: '/p/src/child.ts', oldText: '', newText: 'x' }] } }))
    await t.tracker.status('c1', false)
    t.emit('s1', t.event('turn/end', { turn: 1 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.snapshots).toHaveLength(2)
    expect(t.closed).toMatchObject([{ sessionId: 's1', turn: 1, own: ['src/child.ts'], otherSessions: 0 }])
  })

  it('keeps a turn open while a subagent it started still works after dsh ended it, and counts what the subagent changes', async () => {
    const t = setup({ s1: { cwd: '/p' }, c1: { cwd: '/p', parent: 's1' } })
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 1 }))
    await t.tracker.status('c1', true)
    t.emit('s1', t.event('turn/end', { turn: 1 }))
    await t.tracker.status('s1', false)
    expect(await t.tracker.before('s1')).toEqual({ state: 'running' })
    t.emit('c1', t.event('tool/result', { meta: { diffs: [{ path: '/p/late.ts' }] } }))
    await t.tracker.settled()
    expect(t.closed).toEqual([])
    await t.tracker.status('c1', false)
    // The subagent's result wakes the parent: a turn of its own, which begins where the first ended.
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 2 }), t.event('turn/end', { turn: 2 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.closed.map((c) => [c.turn, c.before, c.after, c.own])).toEqual([
      [1, 'snap1', 'snap2', ['late.ts']],
      [2, 'snap3', 'snap4', []],
    ])
  })

  it('marks turns that overlap with another session in the folder, and whose file tools changed what', async () => {
    const t = setup({ a: { cwd: '/p' }, b: { cwd: '/p' }, elsewhere: { cwd: '/q' } })
    await t.tracker.status('a', true)
    t.emit('a', t.event('turn/start', { turn: 1 }))
    await t.tracker.status('elsewhere', true)
    await t.tracker.status('b', true)
    t.emit('b', t.event('turn/start', { turn: 7 }))
    t.emit('a', t.event('tool/result', { meta: { diffs: [{ path: '/p/a.ts' }], path: '/p/a.ts' } }))
    t.emit('b', t.event('tool/result', { meta: { diffs: [{ path: '/p/b.ts' }, { path: '/outside/x' }] } }))
    t.emit('b', t.event('turn/end', { turn: 7 }))
    await t.tracker.status('b', false)
    t.background(true)
    t.emit('a', t.event('turn/end', { turn: 1 }))
    await t.tracker.status('a', false)
    await t.tracker.settled()
    const bySession = Object.fromEntries(t.closed.map((c) => [c.sessionId, c]))
    expect(bySession['a']).toMatchObject({ otherSessions: 1, own: ['a.ts'], others: ['b.ts'], backgroundCommands: true })
    expect(bySession['b']).toMatchObject({ otherSessions: 1, own: ['b.ts'], others: ['a.ts'] })
  })

  it('takes up from the follow\'s snapshot what happened before it was open, and nothing older', async () => {
    const t = setup({ s1: { cwd: '/p' } })
    await t.tracker.status('s1', true)
    const old = t.event('turn/start', { turn: 1 }, t.now() - 60_000)
    const oldEnd = t.event('turn/end', { turn: 1 }, t.now() - 59_000)
    t.emit('s1', old, oldEnd, t.event('turn/start', { turn: 2 }), t.event('turn/end', { turn: 2 }))
    // The same events again, as a follow opened anew would send them: taken once.
    t.emit('s1', t.event('turn/end', { turn: 2 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.closed.map((c) => c.turn)).toEqual([2])
  })

  it('ends a turn whose end it did not see when the session stops, and all of them when dsh goes', async () => {
    const t = setup({ s1: { cwd: '/p' }, s2: { cwd: '/p' } })
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 3 }))
    await t.tracker.status('s1', false)
    await t.tracker.status('s2', true, { late: true })
    t.emit('s2', t.event('turn/start', { turn: 1 }))
    await t.tracker.close()
    expect(t.closed.map((c) => [c.sessionId, c.turn, c.late])).toEqual([
      ['s1', 3, false],
      ['s2', 1, true],
    ])
  })

  it('records why a snapshot failed', async () => {
    const t = setup({ s1: { cwd: '/p' } })
    t.failNext()
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 1 }), t.event('turn/end', { turn: 1 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.closed[0]?.before).toBe('error:too-many-files')
  })

  it('holds the snapshots no record has yet (a stretch\'s start, a window\'s before), and lets each go once a record has it', async () => {
    const t = setup({ s1: { cwd: '/p' } })
    expect(await t.tracker.before('s1')).toEqual({ state: 'taken' })
    await t.tracker.settled()
    expect([...t.pins.keys()]).toEqual(['snap1'])
    await t.tracker.status('s1', true)
    t.emit('s1', t.event('turn/start', { turn: 1 }))
    await t.tracker.settled()
    // The turn's record has its start as soon as the turn opens: no longer held.
    expect(t.recordedBefore.get('s1#1')).toBe('snap1')
    expect([...t.pins.keys()]).toEqual([])
    t.emit('s1', t.event('turn/end', { turn: 1 }))
    await t.tracker.settled()
    // Its end is the next turn's start: held until that turn's record has it, or the stretch ends.
    expect([...t.pins.keys()]).toEqual(['snap2'])
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect([...t.pins.keys()]).toEqual([])
  })

  it('opens the turn running when it began watching late, as late, from the follow\'s snapshot however old its start', async () => {
    const t = setup({ s1: { cwd: '/p' } })
    await t.tracker.status('s1', true, { late: true })
    t.emit('s1', t.event('turn/start', { turn: 3 }, t.now() - 600_000), t.event('turn/end', { turn: 3 }, t.now() - 590_000), t.event('turn/start', { turn: 4 }, t.now() - 10_000))
    t.tick(5000)
    t.emit('s1', t.event('turn/end', { turn: 4 }))
    await t.tracker.status('s1', false)
    await t.tracker.settled()
    expect(t.closed.map((c) => [c.turn, c.late])).toEqual([[4, true]])
  })

  it('after its event stream is opened again: a session that stopped meanwhile has stopped, one that runs is followed again', async () => {
    const t = setup({ s1: { cwd: '/p' }, s2: { cwd: '/q' } })
    await t.tracker.status('s1', true)
    await t.tracker.status('s2', true)
    expect(t.tracker.runningIn('/p')).toBe(true)
    await t.tracker.resync(new Set(['s2']))
    expect(t.tracker.runningIn('/p')).toBe(false)
    expect(t.tracker.runningIn('/q')).toBe(true)
  })

  it('counts sessions in a folder and one inside it as overlapping, and Undo waits for either', async () => {
    const t = setup({ a: { cwd: '/p' }, b: { cwd: '/p/sub' } })
    await t.tracker.status('a', true)
    t.emit('a', t.event('turn/start', { turn: 1 }))
    await t.tracker.status('b', true)
    t.emit('b', t.event('turn/start', { turn: 1 }), t.event('tool/result', { meta: { diffs: [{ path: '/p/sub/x.ts' }] } }), t.event('turn/end', { turn: 1 }))
    await t.tracker.status('b', false)
    expect(t.tracker.runningIn('/p/sub')).toBe(true)
    t.emit('a', t.event('turn/end', { turn: 1 }))
    await t.tracker.status('a', false)
    await t.tracker.settled()
    expect(t.closed.find((c) => c.sessionId === 'a')).toMatchObject({ otherSessions: 1, others: ['sub/x.ts'] })
    expect(t.closed.find((c) => c.sessionId === 'b')).toMatchObject({ otherSessions: 1, own: ['x.ts'] })
  })

  it('reads the paths a file tool changed', () => {
    expect(changedPaths({ meta: { diffs: [{ path: '/a' }, { path: '/a' }, { nope: 1 }], path: '/b' } })).toEqual(['/a', '/b'])
    expect(changedPaths({ meta: { path: '/read-only' } })).toEqual([])
    expect(changedPaths(null)).toEqual([])
  })
})
