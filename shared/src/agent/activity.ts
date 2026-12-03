// What sessions and background jobs are doing in dsh, as the supervisor asks it: for the status answer, the idle check
// and a stop that waits. Asking takes one request for the sessions and one for each session's jobs; those are made a
// few at a time, the whole within a deadline, and an answer is kept for a moment, so that a status answer, whoever
// asks and however many sessions there are, comes well within a client's wait for it.

/** What sessions and jobs are doing, as far as dsh says. */
export interface Activity {
  readonly sessionsRunning: number
  readonly jobsRunning: number
}

/** How dsh is asked: its sessions, and one session's jobs. */
export interface ActivitySource {
  listSessions(): Promise<readonly { readonly sessionId: string; readonly running: boolean; readonly agentAvailable: boolean }[]>
  listJobs(sessionId: string): Promise<readonly { readonly id: string; readonly status: string }[]>
}

export interface ActivityOptions {
  /** The most sessions whose jobs are asked for. 50 when left out. */
  readonly maxSessions?: number
  /** How many sessions' jobs are asked for at once. 8 when left out. */
  readonly concurrency?: number
  /** How long the whole may take; the answer is `null` after that. 6 s when left out. */
  readonly deadlineMs?: number
}

/**
 * Running sessions and background jobs. Jobs live in dsh's memory and belong to sessions whose agent is loaded, so
 * those are the sessions asked (at most `maxSessions`, `concurrency` at a time); each answers for its own jobs and
 * for the ones no session owns.
 * @returns the counts, or `null` when dsh did not say, or not within the deadline.
 */
export async function countActivity(source: ActivitySource, options: ActivityOptions = {}): Promise<Activity | null> {
  const { maxSessions = 50, concurrency = 8, deadlineMs = 6000 } = options
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deadlineMs)
  })
  const count = async (): Promise<Activity | null> => {
    const sessions = await source.listSessions()
    const sessionsRunning = sessions.filter((session) => session.running).length
    if (sessionsRunning > 0) return { sessionsRunning, jobsRunning: 0 }
    const asked = sessions.filter((candidate) => candidate.agentAvailable).slice(0, maxSessions)
    const running = new Set<string>()
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < asked.length) {
        const session = asked[next]
        next += 1
        if (session === undefined) return
        for (const job of await source.listJobs(session.sessionId)) if (job.status === 'running' || job.status === 'stopping') running.add(job.id)
      }
    }
    await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), asked.length) }, () => worker()))
    return { sessionsRunning, jobsRunning: running.size }
  }
  try {
    return await Promise.race([count().catch(() => null), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * countActivity, kept for `maxAgeMs` and shared: a call while one is under way waits for that one, and a call within
 * `maxAgeMs` of the last answer gets it.
 */
export class ActivityCache {
  readonly #ask: () => Promise<Activity | null>
  #last: { readonly at: number; readonly value: Activity | null } | undefined
  #running: Promise<Activity | null> | undefined

  constructor(ask: () => Promise<Activity | null>) {
    this.#ask = ask
  }

  /** The activity, no older than `maxAgeMs` (0: asked now, or by the call under way). */
  get(maxAgeMs = 0): Promise<Activity | null> {
    const last = this.#last
    if (last !== undefined && maxAgeMs > 0 && Date.now() - last.at <= maxAgeMs) return Promise.resolve(last.value)
    if (this.#running !== undefined) return this.#running
    const running = this.#ask()
      .catch(() => null)
      .then((value) => {
        this.#last = { at: Date.now(), value }
        return value
      })
      .finally(() => {
        if (this.#running === running) this.#running = undefined
      })
    this.#running = running
    return running
  }

  /** Forget the last answer: dsh stopped, or another one started. */
  clear(): void {
    this.#last = undefined
    this.#running = undefined
  }
}
