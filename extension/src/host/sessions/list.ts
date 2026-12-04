// The sessions list (PLAN §4.8), from dsh's session list and what this window knows besides: which sessions wait for
// the person (dsh asks every window), which are archived (dsh's workspace says), which were deleted here (dsh lists
// them until it next starts), and when the person last had each open. Pure: the host gives it the facts.
import { basename } from 'node:path'
import type { SessionSummary } from '@fieldbook/shared'
import type { SessionRow, SessionStatus } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'

export interface ListFacts {
  readonly sessions: Iterable<SessionSummary>
  readonly archived: ReadonlySet<string>
  /** Sessions whose files were deleted: dsh still lists them until it next starts. Never shown. */
  readonly deleted: ReadonlySet<string>
  /** Sessions with a request for an answer waiting: an approval, questions, a plan's review. */
  readonly waiting: ReadonlySet<string>
  /** What each session's `updatedAt` was when the person last had it open in the panel. */
  readonly seen: ReadonlyMap<string, number>
  /** The session the panel shows, and how its own conversation says it stands (better than the list's word). */
  readonly current: { readonly id: string; readonly status: SessionStatus | undefined; readonly title: string | undefined; readonly fullAccess?: boolean } | undefined
  /** Whether a session's folder (dsh's name for it) is the one the panel works on. */
  readonly inFolder: (cwd: string | undefined) => boolean
  readonly allFolders: boolean
  readonly showArchived: boolean
}

/** A session's title, as the list shows it. */
export const UNTITLED = 'Untitled session'

/** Where a listed session stands, from dsh's row and the requests waiting. */
export function statusOf(session: SessionSummary, waiting: boolean): SessionStatus {
  if (waiting) return 'waiting'
  if (session.running) return 'running'
  if (session.blank) return 'new'
  // dsh's continuation rule: the last turn ended in a failure of the server's, which an empty prompt picks up again.
  return typeof session.projections['conversationContinuation'] === 'number' ? 'failed' : 'finished'
}

/**
 * Something happened in a session since the person last had it open here: it changed after that, and is not running
 * (a running session says so itself). A session never opened here is not marked: the list would start all marked.
 */
export function isUnread(session: SessionSummary, seen: number | undefined, status: SessionStatus): boolean {
  if (seen === undefined || status === 'running' || status === 'new') return false
  return (session.updatedAt ?? 0) > seen
}

/** The rows the list shows: newest first, each subagent's session after the session that started it. */
export function sessionRows(facts: ListFacts): SessionRow[] {
  const all = [...facts.sessions].filter((session) => !facts.deleted.has(session.sessionId))
  const byId = new Map(all.map((session) => [session.sessionId, session]))
  // A subagent's session is archived with its parent (dsh's own gate follows the lineage).
  const archived = (session: SessionSummary): boolean => {
    const visited = new Set<string>()
    let current: SessionSummary | undefined = session
    while (current !== undefined && !visited.has(current.sessionId)) {
      if (facts.archived.has(current.sessionId)) return true
      visited.add(current.sessionId)
      current = current.parentSessionId === undefined ? undefined : byId.get(current.parentSessionId)
    }
    return false
  }
  const shown = all.filter((session) => (facts.allFolders || facts.inFolder(session.cwd) || session.sessionId === facts.current?.id) && (facts.showArchived || !archived(session)))
  const shownIds = new Set(shown.map((session) => session.sessionId))
  const children = new Map<string, SessionSummary[]>()
  const roots: SessionSummary[] = []
  for (const session of shown) {
    const parent = session.parentSessionId
    if (parent !== undefined && shownIds.has(parent) && parent !== session.sessionId) children.set(parent, [...(children.get(parent) ?? []), session])
    else roots.push(session)
  }
  const newest = (a: SessionSummary, b: SessionSummary): number => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.sessionId.localeCompare(b.sessionId)
  const rows: SessionRow[] = []
  const placed = new Set<string>()
  const place = (session: SessionSummary): void => {
    if (placed.has(session.sessionId)) return
    placed.add(session.sessionId)
    rows.push(rowOf(session, facts, archived(session)))
    for (const child of (children.get(session.sessionId) ?? []).sort(newest)) place(child)
  }
  for (const session of roots.sort(newest)) place(session)
  // A loop in what dsh says of parents leaves some unplaced: they are listed all the same.
  for (const session of shown.sort(newest)) place(session)
  return rows
}

function rowOf(session: SessionSummary, facts: ListFacts, archived: boolean): SessionRow {
  const current = facts.current?.id === session.sessionId ? facts.current : undefined
  const status = current?.status ?? statusOf(session, facts.waiting.has(session.sessionId))
  // The open session's title is its conversation's, already with its hidden characters named.
  const title = current?.title ?? (session.title === undefined || session.title.trim() === '' ? undefined : showControls(oneLine(session.title)))
  return {
    id: session.sessionId,
    title: title ?? UNTITLED,
    // Whole: the rename box starts from dsh's own title, and dsh's own limit applies to what it is given.
    editTitle: session.title === undefined ? '' : session.title.replace(/\s+/g, ' ').trim(),
    folderName: session.cwd === undefined ? '' : showControls(basename(session.cwd) || session.cwd),
    inFolder: facts.inFolder(session.cwd),
    status,
    updatedAt: session.updatedAt,
    unread: current === undefined && isUnread(session, facts.seen.get(session.sessionId), status),
    current: current !== undefined,
    archived,
    parentId: session.parentSessionId,
    ...((current?.fullAccess ?? isFullAccess(session)) ? { fullAccess: true } : {}),
  }
}

/** Whether dsh's list says a session is in Full access (its permission preset `danger-full-access`). */
export function isFullAccess(session: SessionSummary): boolean {
  const permissions = session.projections['permissions']
  return typeof permissions === 'object' && permissions !== null && (permissions as Record<string, unknown>)['currentValue'] === 'danger-full-access'
}

/** A title on one line, and not longer than a list can show. */
function oneLine(title: string): string {
  const line = title.replace(/\s+/g, ' ').trim()
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** The session and every subagent's session under it, as far down as dsh's list says: what deleting it deletes. */
export function withDescendants(sessionId: string, sessions: Iterable<SessionSummary>): string[] {
  const all = [...sessions]
  const found = [sessionId]
  for (let index = 0; index < found.length; index += 1) {
    for (const session of all) if (session.parentSessionId === found[index] && !found.includes(session.sessionId)) found.push(session.sessionId)
  }
  return found
}
