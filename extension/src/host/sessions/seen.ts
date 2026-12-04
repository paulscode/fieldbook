// When the person last had each session open in the panel, kept for every window (VS Code's global storage): a
// session that changed after that is marked unread in the list.
/** How many sessions are remembered: the most recently seen. */
const KEPT = 500

export class SeenSessions {
  readonly #save: (value: string) => Promise<void>
  #seen: Map<string, number>

  /** `saved` is what `save` was last given (or nothing). */
  constructor(saved: string | undefined, save: (value: string) => Promise<void>) {
    this.#save = save
    this.#seen = parse(saved)
  }

  get all(): ReadonlyMap<string, number> {
    return this.#seen
  }

  /** The person has the session open and in view: whatever it holds up to `updatedAt` is seen. */
  mark(sessionId: string, updatedAt: number | undefined): void {
    if (updatedAt === undefined || (this.#seen.get(sessionId) ?? -1) >= updatedAt) return
    const next = new Map(this.#seen)
    next.delete(sessionId)
    next.set(sessionId, updatedAt)
    for (const key of [...next.keys()].slice(0, Math.max(0, next.size - KEPT))) next.delete(key)
    this.#seen = next
    void this.#save(JSON.stringify([...next])).catch(() => undefined)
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
