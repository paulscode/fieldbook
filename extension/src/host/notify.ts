// Notifications and the view's badge (PLAN §4.4): when a turn finishes, or a session needs the person, and the panel
// is hidden (`fieldbook.notify`), a notification of VS Code's own says so with "Show"; the view's icon counts the
// sessions that need the person, or finished unread.
//
// What a notification says is Fieldbook's own words with, at most, the session's title made plain: no model text
// beyond that. VS Code draws a notification's text as Markdown links and icons (`[x](command:…)`, `$(icon)`), so the
// title keeps only letters, digits, spaces and plain punctuation, and is cut short.

/** The longest title a notification names, in characters. */
export const TITLE_LENGTH = 48

/** A session's title, fit for a notification: plain characters only, on one line, cut short; quoted. */
export function plainTitle(title: string | undefined): string {
  const plain = (title ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} .,:;!?'"/+=%#@&-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain === '') return '“Untitled session”'
  return `“${plain.length > TITLE_LENGTH ? `${plain.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : plain}”`
}

/** Where a session stands, for notifications. */
export interface SessionStand {
  readonly title: string | undefined
  /** A turn runs, or one of its subagents works: "finished" waits for both. */
  readonly busy: boolean
  /** It waits for an approval (`ok`) or answers (`answer`). */
  readonly waiting: 'ok' | 'answer' | undefined
  /** What tells this change from another of the same session: the request's id, or when the session last changed. */
  readonly stamp?: string
}

export interface Notification {
  readonly sessionId: string
  readonly text: string
  /** The same in every window that sees the same change: it is told once. */
  readonly key: string
}

/** Turns the sessions' changes into notifications: each change once, and nothing for how things stood at first. */
export class Notifier {
  #was: ReadonlyMap<string, SessionStand> | undefined

  /**
   * The sessions as they stand now (those this window tells of): what changed since last time, in words.
   * @param tell - whether to tell at all (the setting, the panel's visibility); what changed is taken in either way.
   */
  observe(now: ReadonlyMap<string, SessionStand>, tell: boolean): Notification[] {
    const was = this.#was
    this.#was = now
    if (was === undefined || !tell) return []
    const out: Notification[] = []
    for (const [sessionId, stand] of now) {
      const before = was.get(sessionId)
      if (before === undefined) continue
      if (stand.waiting !== undefined && before.waiting === undefined) {
        out.push({ sessionId, key: `${sessionId}:needs:${stand.stamp ?? ''}`, text: stand.waiting === 'ok' ? `Fieldbook needs your OK: ${plainTitle(stand.title)}` : `Fieldbook has a question for you: ${plainTitle(stand.title)}` })
      } else if (before.busy && !stand.busy && stand.waiting === undefined) {
        out.push({ sessionId, key: `${sessionId}:finished:${stand.stamp ?? ''}`, text: `Fieldbook finished: ${plainTitle(stand.title)}` })
      }
    }
    return out
  }
}

/** The badge's tooltip: what it counts. */
export function badgeTooltip(waiting: number, unread: number): string {
  const parts = [waiting === 0 ? '' : `${waiting} ${waiting === 1 ? 'session needs' : 'sessions need'} you`, unread === 0 ? '' : `${unread} finished unread`]
  return `Fieldbook: ${parts.filter((part) => part !== '').join(', ')}`
}
