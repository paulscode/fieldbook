import { describe, expect, it } from 'vitest'
import { ActivityCache, countActivity } from '../../src/agent/activity.ts'
import type { ActivitySource } from '../../src/agent/activity.ts'

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A dsh with `sessions` idle sessions whose agents are loaded, each answering for its jobs after `jobMs`. */
function source(sessions: number, jobMs: number): ActivitySource & { asked: number; most: number } {
  let inFlight = 0
  const seen = {
    asked: 0,
    most: 0,
    listSessions: async () => Array.from({ length: sessions }, (_, index) => ({ sessionId: `s${index}`, running: false, agentAvailable: true })),
    listJobs: async (sessionId: string) => {
      seen.asked += 1
      inFlight += 1
      seen.most = Math.max(seen.most, inFlight)
      await wait(jobMs)
      inFlight -= 1
      return sessionId === 's7' ? [{ id: 'j1', status: 'running' }, { id: 'j2', status: 'done' }] : sessionId === 's9' ? [{ id: 'j1', status: 'running' }] : []
    },
  }
  return seen
}

describe('what sessions and jobs are doing', () => {
  it('asks for at most 50 sessions’ jobs, 8 at a time, and counts each job once', async () => {
    const dsh = source(80, 50)
    const started = Date.now()
    await expect(countActivity(dsh)).resolves.toEqual({ sessionsRunning: 0, jobsRunning: 1 })
    expect(dsh.asked).toBe(50)
    expect(dsh.most).toBe(8)
    // 50 sessions, 8 at a time, 50 ms each: 7 rounds, not 50.
    expect(Date.now() - started).toBeLessThan(1500)
  })

  it('does not ask for jobs while a session runs', async () => {
    const dsh = source(3, 10)
    dsh.listSessions = async () => [{ sessionId: 'a', running: true, agentAvailable: true }]
    await expect(countActivity(dsh)).resolves.toEqual({ sessionsRunning: 1, jobsRunning: 0 })
    expect(dsh.asked).toBe(0)
  })

  it('says nothing (null) when dsh fails to answer, or not within the deadline', async () => {
    const failing = source(3, 10)
    failing.listJobs = async () => {
      throw new Error('gone')
    }
    await expect(countActivity(failing)).resolves.toBeNull()
    const started = Date.now()
    await expect(countActivity(source(50, 5000), { deadlineMs: 300 })).resolves.toBeNull()
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('is kept for a moment, and a call while one is under way waits for that one', async () => {
    let asked = 0
    const cache = new ActivityCache(async () => {
      asked += 1
      await wait(50)
      return { sessionsRunning: 0, jobsRunning: asked }
    })
    const [first, second] = await Promise.all([cache.get(), cache.get()])
    expect(first).toEqual({ sessionsRunning: 0, jobsRunning: 1 })
    expect(second).toBe(first)
    expect(await cache.get(10_000)).toBe(first)
    expect(asked).toBe(1)
    expect(await cache.get(0)).toEqual({ sessionsRunning: 0, jobsRunning: 2 })
    cache.clear()
    expect(await cache.get(10_000)).toEqual({ sessionsRunning: 0, jobsRunning: 3 })
  })
})
