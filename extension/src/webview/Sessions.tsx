// The sessions list (PLAN §4.8): this folder's sessions, newest first, with what each is doing (running, needs you,
// finished, failed) and whether something happened since it was last seen; a box that finds sessions by their title,
// and by their own words (dsh's search); every folder's, or the archived ones, on request. Per session: open, rename,
// branch, export as Markdown, archive or restore, delete (the host asks first, in VS Code's own dialog).
//
// Keyboard: the box first; Down from it to the sessions; Up and Down (Home and End) move between sessions, Enter
// opens one, F2 renames it, Escape closes the list (or ends a rename). Each session is one entry in the Tab order, its
// actions behind its "Actions" button.
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { Intent } from '../shared/bridge.ts'
import { MAX_TITLE_LENGTH } from '../shared/bridge.ts'
import type { SessionRow, SessionStatus, SessionsView } from '../shared/model.ts'
import { filterSessions, searchWords } from '../shared/sessions.ts'
import { ago } from './view.ts'

type Send = (intent: Intent) => void

/** How long typing pauses before the box asks dsh to search the sessions' words. */
export const SEARCH_PAUSE_MS = 350

/** What each status says, and its mark: never a colour alone. */
export const STATUS_WORDS: Readonly<Record<SessionStatus, { readonly mark: string; readonly words: string }>> = {
  running: { mark: '●', words: 'running' },
  waiting: { mark: '◐', words: 'needs you' },
  finished: { mark: '○', words: 'finished' },
  failed: { mark: '✕', words: 'failed' },
  new: { mark: '○', words: 'nothing sent yet' },
}

/** A row's line of facts: "needs you · 12 min ago", "finished · yesterday · unread". */
export function rowFacts(row: SessionRow, now: number, allFolders: boolean): string {
  const parts = [STATUS_WORDS[row.status].words]
  if (row.updatedAt !== undefined && row.status !== 'running') parts.push(ago(row.updatedAt, now))
  if (row.unread) parts.push('unread')
  if (row.archived) parts.push('archived')
  if (allFolders && !row.inFolder && row.folderName !== '') parts.push(`in ${row.folderName}`)
  return parts.join(' · ')
}

export function SessionList({ view, send, now }: { view: SessionsView; send: Send; now: number }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | undefined>(undefined)
  const [renaming, setRenaming] = useState<string | undefined>(undefined)
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const headingId = useId()
  const [current, setCurrent] = useState<string | undefined>(undefined)
  useEffect(() => search.current?.focus(), [])
  // dsh's search, once typing pauses (titles are matched here at once); an emptied box ends it, once.
  const sender = useRef(send)
  sender.current = send
  const asked = useRef('')
  useEffect(() => {
    if (!view.can.search) return
    const wanted = searchWords(query).length === 0 ? '' : query
    if (wanted === asked.current) return
    const timer = setTimeout(
      () => {
        asked.current = wanted
        sender.current({ type: 'searchSessions', query: wanted })
      },
      wanted === '' ? 0 : SEARCH_PAUSE_MS,
    )
    return () => clearTimeout(timer)
  }, [query, view.can.search])
  const shown = filterSessions(view, query)
  // A subagent's session is drawn inside the session that started it: by where it is, never by what its title says.
  const shownIds = new Set(shown.map((entry) => entry.row.id))
  const roots = shown.filter((entry) => entry.row.parentId === undefined || !shownIds.has(entry.row.parentId))
  const childrenOf = (id: string): typeof shown => shown.filter((entry) => entry.row.parentId === id && entry.row.id !== id)
  const item = ({ row, snippet }: (typeof shown)[number], seen: ReadonlySet<string> = new Set()): ReactNode => {
    const children = seen.has(row.id) ? [] : childrenOf(row.id)
    return (
      <SessionItem
        key={row.id}
        row={row}
        snippet={snippet}
        view={view}
        send={send}
        now={now}
        tabbable={row.id === tabbable}
        onFocus={() => setCurrent(row.id)}
        actionsOpen={open === row.id}
        setActionsOpen={(on) => setOpen(on ? row.id : undefined)}
        renaming={renaming === row.id}
        setRenaming={(on) => setRenaming(on ? row.id : undefined)}
        child={row.parentId !== undefined && shownIds.has(row.parentId)}
      >
        {children.length > 0 ? (
          <ul className="session-children" aria-label={`Subagents of ${row.title}`}>
            {children.map((entry) => item(entry, new Set([...seen, row.id])))}
          </ul>
        ) : null}
      </SessionItem>
    )
  }
  const tabbable = shown.some((entry) => entry.row.id === current) ? current : shown[0]?.row.id
  const close = (): void => send({ type: 'showSessions', show: false })
  const openers = (): HTMLButtonElement[] => [...(list.current?.querySelectorAll<HTMLButtonElement>('.session-open') ?? [])]
  const onListKey = (event: KeyboardEvent<HTMLElement>): void => {
    const target = event.target as HTMLElement
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      close()
      return
    }
    if (!target.classList.contains('session-open')) return
    const all = openers()
    const at = all.indexOf(target as HTMLButtonElement)
    let next: number | undefined
    if (event.key === 'ArrowDown') next = Math.min(all.length - 1, at + 1)
    else if (event.key === 'ArrowUp') next = at - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = all.length - 1
    else if (event.key === 'F2') {
      event.preventDefault()
      setRenaming(target.dataset['id'])
      return
    }
    if (next === undefined) return
    event.preventDefault()
    if (next < 0) search.current?.focus()
    else all[next]?.focus()
  }
  const searching = view.search !== undefined && view.search.query.trim() === query.trim() && view.search.state === 'searching'
  const unavailable = view.search !== undefined && view.search.query.trim() === query.trim() && view.search.state === 'unavailable'
  return (
    <section className="sessions" aria-labelledby={headingId} onKeyDown={onListKey}>
      <div className="sessions-head">
        <h2 id={headingId}>Sessions</h2>
        <button type="button" className="link" onClick={close}>
          Close
        </button>
      </div>
      <input
        ref={search}
        type="text"
        className="sessions-search"
        aria-label="Find a session by its title or its words"
        placeholder="Find a session"
        value={query}
        maxLength={500}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            openers()[0]?.focus()
          }
        }}
      />
      <div className="sessions-filters">
        <label>
          <input type="checkbox" checked={view.allFolders} onChange={(event) => send({ type: 'sessionFilter', allFolders: event.target.checked, archived: view.archived })} /> Every folder
        </label>
        {view.can.archive ? (
          <label>
            <input type="checkbox" checked={view.archived} onChange={(event) => send({ type: 'sessionFilter', allFolders: view.allFolders, archived: event.target.checked })} /> Archived too
          </label>
        ) : null}
      </div>
      <p className="muted sessions-count" role="status">
        {searching ? 'Searching the sessions’ words… ' : ''}
        {unavailable ? 'The agent cannot search the sessions’ words: titles only. ' : ''}
        {view.search !== undefined && view.search.query.trim() === query.trim() && view.search.more ? 'The agent found more sessions with these words than it lists: more words narrow it. ' : ''}
        {shown.length === 0 ? (query.trim() === '' ? 'No sessions here yet.' : 'No session matches.') : shown.length === 1 ? '1 session' : `${shown.length} sessions`}
      </p>
      <ul className="sessions-list" ref={list} aria-labelledby={headingId}>
        {roots.map((entry) => item(entry))}
      </ul>
    </section>
  )
}

function SessionItem({
  row,
  snippet,
  view,
  send,
  now,
  tabbable,
  onFocus,
  actionsOpen,
  setActionsOpen,
  renaming,
  setRenaming,
  child,
  children,
}: {
  row: SessionRow
  snippet: string | undefined
  view: SessionsView
  send: Send
  now: number
  tabbable: boolean
  onFocus: () => void
  actionsOpen: boolean
  setActionsOpen: (open: boolean) => void
  renaming: boolean
  setRenaming: (on: boolean) => void
  child: boolean
  children: ReactNode
}) {
  const factsId = useId()
  const actionsId = useId()
  const opener = useRef<HTMLButtonElement>(null)
  const status = STATUS_WORDS[row.status]
  const facts = rowFacts(row, now, view.allFolders)
  // A subagent's session opens only through its parent (dsh's rule); an archived one does not run until restored.
  const canOpen = row.parentId === undefined && !row.archived
  const why = row.parentId !== undefined ? 'A subagent of the session above: it is opened there.' : row.archived ? 'Archived: restore it to open it.' : undefined
  // The focus goes back to the session once its button is drawn again.
  const [refocus, setRefocus] = useState(false)
  useEffect(() => {
    if (!refocus || renaming) return
    opener.current?.focus()
    setRefocus(false)
  }, [refocus, renaming])
  const done = (): void => {
    setRenaming(false)
    setRefocus(true)
  }
  return (
    <li className={['session', row.current ? 'current' : '', row.unread ? 'unread' : '', child ? 'child' : '', `status-${row.status}`].filter((name) => name !== '').join(' ')}>
      {renaming ? (
        <Rename row={row} send={send} done={done} />
      ) : (
        <button
          ref={opener}
          type="button"
          className="session-open"
          data-id={row.id}
          tabIndex={tabbable ? 0 : -1}
          aria-current={row.current ? 'true' : undefined}
          aria-describedby={factsId}
          // Not `disabled`: the keyboard still moves through it, and hears why it does not open.
          aria-disabled={canOpen ? undefined : 'true'}
          title={why ?? (row.inFolder ? undefined : 'Opens its folder in a new window')}
          onFocus={onFocus}
          onClick={() => {
            if (canOpen) send({ type: 'openSession', id: row.id })
          }}
        >
          <span className="session-mark" aria-hidden="true">
            {status.mark}
          </span>
          {row.unread ? <span className="session-unread" aria-hidden="true" title="Unread" /> : null}
          {child ? (
            <span className="session-child-mark" aria-hidden="true">
              ↳{' '}
            </span>
          ) : null}
          <bdi className="session-title">{row.title}</bdi>
        </button>
      )}
      <div className="session-facts muted" id={factsId}>
        {row.fullAccess === true ? <span className="session-full-access">Full access · </span> : null}
        {child ? 'subagent · ' : ''}
        {facts}
        {row.current ? ' · open here' : ''}
        {why !== undefined ? ` · ${why}` : ''}
      </div>
      {snippet !== undefined ? <div className="session-snippet muted">“{snippet}”</div> : null}
      {/* A subagent's session is archived with its parent, and restored with it. */}
      {row.archived && row.parentId === undefined && view.can.archive && !renaming ? (
        <button type="button" className="link session-restore" tabIndex={tabbable ? 0 : -1} aria-label={`Restore ${row.title}`} onClick={() => send({ type: 'archiveSession', id: row.id, archived: false })}>
          Restore
        </button>
      ) : null}
      {!renaming && row.parentId === undefined ? (
        <button type="button" className="link session-actions-toggle" tabIndex={tabbable ? 0 : -1} aria-expanded={actionsOpen} aria-controls={actionsOpen ? actionsId : undefined} aria-label={`Actions for ${row.title}`} onClick={() => setActionsOpen(!actionsOpen)}>
          Actions
        </button>
      ) : null}
      {actionsOpen && !renaming ? (
        <div className="session-actions" id={actionsId} role="group" aria-label={`Actions for ${row.title}`}>
          <button type="button" className="secondary" onClick={() => setRenaming(true)}>
            Rename
          </button>
          {view.can.branch ? (
            <button type="button" className="secondary" title="A new session with this one's conversation up to its last finished turn" onClick={() => send({ type: 'branchSession', id: row.id })}>
              Branch
            </button>
          ) : null}
          <button type="button" className="secondary" onClick={() => send({ type: 'exportSession', id: row.id })}>
            Export as Markdown
          </button>
          {view.can.archive ? (
            <button type="button" className="secondary" onClick={() => send({ type: 'archiveSession', id: row.id, archived: !row.archived })}>
              {row.archived ? 'Restore' : 'Archive'}
            </button>
          ) : null}
          {view.can.delete ? (
            <button type="button" className="secondary danger" onClick={() => send({ type: 'deleteSession', id: row.id })}>
              Delete…
            </button>
          ) : null}
        </div>
      ) : null}
      {children}
    </li>
  )
}

/** A session's title, being changed: Enter keeps it, Escape leaves it as it was. */
function Rename({ row, send, done }: { row: SessionRow; send: Send; done: () => void }) {
  // dsh's own title, not the panel's drawing of it: a rename keeps what was not changed as it was.
  const [title, setTitle] = useState(row.editTitle)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    field.current?.focus()
    field.current?.select()
  }, [])
  const keep = (): void => {
    const words = title.trim()
    if (words !== '' && words !== row.editTitle.trim()) send({ type: 'renameSession', id: row.id, title: words })
    done()
  }
  return (
    <form
      className="session-rename"
      onSubmit={(event) => {
        event.preventDefault()
        keep()
      }}
    >
      <input
        ref={field}
        type="text"
        aria-label={`New title for ${row.title}`}
        value={title}
        maxLength={MAX_TITLE_LENGTH}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          // This Esc ends the rename: the list stays open.
          event.preventDefault()
          event.stopPropagation()
          done()
        }}
      />
      <button type="submit">Rename</button>
      <button type="button" className="secondary" onClick={done}>
        Cancel
      </button>
    </form>
  )
}
