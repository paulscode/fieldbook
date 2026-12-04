// When the person last had each session open in the panel, kept for every window (VS Code's global storage): a
// session that changed after that is marked unread in the list.
/** How many sessions are remembered: the most recently seen. */
const KEPT = 500

export class SeenSessions {
  readonly #save: (value: string) => Promise<void>
  readonly #load: (() => string | undefined) | undefined
  #seen: Map<string, number>
  /** What `load` gave last: merged once. */
  #loaded: string | undefined

  /**
   * `saved` is what `save` was last given (or nothing). `load` reads what is saved now, which other windows change:
   * their marks are taken in, so that a session seen in one window is not unread in another.
   */
  constructor(saved: string | undefined, save: (value: string) => Promise<void>, load?: () => string | undefined) {
    this.#save = save
    this.#load = load
    this.#seen = parse(saved)
    this.#loaded = saved
  }

  get all(): ReadonlyMap<string, number> {
    this.#merge()
    return this.#seen
  }

  /** Other windows' marks, taken in: the later of each. */
  #merge(): void {
    const saved = this.#load?.()
    if (saved === undefined || saved === this.#loaded) return
    this.#loaded = saved
    const next = new Map(this.#seen)
    for (const [id, at] of parse(saved)) if ((next.get(id) ?? -1) < at) next.set(id, at)
    this.#seen = next
  }

  /** The person has the session open and in view: whatever it holds up to `updatedAt` is seen. */
  mark(sessionId: string, updatedAt: number | undefined): void {
    this.#merge()
    if (updatedAt === undefined || (this.#seen.get(sessionId) ?? -1) >= updatedAt) return
    const next = new Map(this.#seen)
    next.delete(sessionId)
    next.set(sessionId, updatedAt)
    for (const key of [...next.keys()].slice(0, Math.max(0, next.size - KEPT))) next.delete(key)
    this.#seen = next
    const saved = JSON.stringify([...next])
    this.#loaded = saved
    void this.#save(saved).catch(() => undefined)
  }
}

function parse(saved: string | undefined): Map<string, number> {
  if (saved === undefined) return new Map()
  try {
    const value: unknown = JSON.parse(saved)
    if (!Array.isArray(value)) return new Map()
    return new Map(value.flatMap((entry): [string, number][] => (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number' && Number.isFinite(entry[1]) ? [[entry[0], entry[1]]] : [])).slice(-KEPT))
  } catch {
    return new Map()
  }
}
