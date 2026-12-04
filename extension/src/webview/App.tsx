// The panel (PLAN §4.2): what blocks it, or the session's title, the conversation, the to-do list, the status line and
// the message box. Everything it draws comes from the host's state; everything it does is an intent sent to the host.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { Intent } from '../shared/bridge.ts'
import { isChat } from '../shared/model.ts'
import type { Blocker, ContextChip, Mode, PanelNotice, PanelState } from '../shared/model.ts'
import { showControls } from '../shared/text.ts'
import { Composer } from './Composer.tsx'
import { FirstRun } from './FirstRun.tsx'
import { Privacy } from './Privacy.tsx'
import { SessionList } from './Sessions.tsx'
import type { NewSession } from './Composer.tsx'
import type { PanelHost } from './host.ts'
import { itemElementId, rowLabel, RowView, TodoList } from './items.tsx'
import type { CardContext } from './items.tsx'
import { SessionSites, SiteCards } from './sites.tsx'
import { actionIntent, Announcer, Status } from './status.tsx'
import { aboutDuration, baseName, rowsOf, serverWords, speedLine } from './view.ts'

/** How long the first Esc waits for the second before a running turn is stopped. */
export const ESC_WINDOW_MS = 3000

export function App({ host }: { host: PanelHost }) {
  const state = useSyncExternalStore(host.subscribe, () => host.state, () => host.state)
  const unreadable = useSyncExternalStore(host.subscribe, () => host.unreadable, () => host.unreadable)
  const send = (intent: Intent): void => host.send(intent)
  useFocusKept(state)
  if (state === undefined) {
    return (
      <main className="panel">
        {unreadable ? (
          <Unreadable send={send} />
        ) : (
          <p className="muted" role="status">
            Fieldbook is starting…
          </p>
        )}
      </main>
    )
  }
  // The privacy panel, asked for from the menu, comes before all else; then the first run, which is drawn alone.
  if (state.privacyPanel !== undefined) return <Privacy view={state.privacyPanel} send={send} />
  if (state.firstRun !== undefined) return <FirstRun view={state.firstRun} send={send} />
  if (state.blocker !== undefined) return <BlockerView blocker={state.blocker} send={send} />
  return <Panel state={state} host={host} send={send} unreadable={unreadable} />
}

/**
 * Where the focus goes when what had it is taken away, so that the keyboard does not start again from the top of the
 * page: from a closed privacy panel to the message box (the panel's own place to start), and from a closed sessions
 * list (Esc, Close, or a session opened) to the title that opens it. Only when the focus was lost with what closed:
 * never taken from where the person put it.
 */
function useFocusKept(state: PanelState | undefined): void {
  const before = useRef<{ readonly privacy: boolean; readonly sessions: boolean } | undefined>(undefined)
  const privacy = state?.privacyPanel !== undefined
  const sessions = state?.sessions.shown === true
  useEffect(() => {
    const was = before.current
    before.current = { privacy, sessions }
    if (was === undefined) return
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    // The first of these that is there.
    const go = (...selectors: string[]): void => selectors.map((selector) => document.querySelector<HTMLElement>(selector)).find((element) => element !== null)?.focus()
    if (was.privacy && !privacy) go('.sessions-search', '.composer textarea:not(:disabled)', '.title-button', 'main button')
    else if (was.sessions && !sessions && !privacy) go('.title-button')
  }, [privacy, sessions])
}

/**
 * The host sent what the page could not read: it has asked for all of it again, and says so meanwhile, with what it
 * last drew left as it was (or nothing, before the first state).
 */
function Unreadable({ send }: { send: (intent: Intent) => void }) {
  return (
    <div className="notice error unreadable" role="alert">
      <span className="tone-mark" aria-hidden="true">
        ✕
      </span>
      <span>The panel could not read what Fieldbook sent. It has asked again.</span>
      <button type="button" className="link" onClick={() => send({ type: 'action', action: 'showLog' })}>
        Show log
      </button>
    </div>
  )
}

function Panel({ state, host, send, unreadable }: { state: PanelState; host: PanelHost; send: (intent: Intent) => void; unreadable: boolean }) {
  const [text, setText] = useState('')
  const [newMode, setNewMode] = useState<Mode>(state.composer.newSession.mode)
  const [newThinking, setNewThinking] = useState(state.composer.newSession.thinking)
  const [newKeepGoing, setNewKeepGoing] = useState(state.composer.newSession.keepGoing)
  const [escArmed, setEscArmed] = useState(false)
  // What the page itself did that the person should hear (a site forgotten): a new node each time.
  const [said, setSaid] = useState({ text: '', count: 0 })
  const announce = useCallback((words: string) => setSaid((before) => ({ text: words, count: before.count + 1 })), [])
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => host.onFocus(() => box.current?.focus()), [host])
  // "Fieldbook: Steer": the message box sends what it holds into the running turn, as its Steer button does.
  const steer = useRef<() => void>(() => box.current?.focus())
  useEffect(() => host.onSteer(() => steer.current()), [host])
  // Words the host gives back (not sent): into the message box, as the Composer says.
  const giveBack = useRef<(text: string) => void>(() => undefined)
  useEffect(() => host.onDraft((words) => giveBack.current(words)), [host])
  const running = state.conversation?.running === true
  // Esc asks before it stops ("Press Esc again to stop the turn"), because a slip costs minutes here.
  useEffect(() => {
    if (!escArmed) return
    const timer = setTimeout(() => setEscArmed(false), ESC_WINDOW_MS)
    return () => clearTimeout(timer)
  }, [escArmed])
  useEffect(() => {
    if (!running) setEscArmed(false)
  }, [running])
  // On the window, so that Esc works wherever the focus is (on the page itself once a card's buttons are gone, say).
  const escape = useRef({ running, escArmed, send })
  escape.current = { running, escArmed, send }
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || !escape.current.running) return
      // Esc in a field of its own (a card's answer, the mode) belongs to that field; the message box's is the panel's.
      const target = event.target
      if (target instanceof HTMLElement && target !== box.current && target.matches('input:not([type="checkbox"]):not([type="radio"]), select, textarea')) return
      event.preventDefault()
      if (escape.current.escArmed) {
        setEscArmed(false)
        escape.current.send({ type: 'stop' })
      } else setEscArmed(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const newSession: NewSession = { mode: newMode, thinking: newThinking, keepGoing: newKeepGoing, setMode: setNewMode, setThinking: setNewThinking, setKeepGoing: setNewKeepGoing }
  // A starting point fills an empty box; with words in it already, it goes in where the caret is.
  const caret = useRef<number | undefined>(undefined)
  const start = (words: string): void => {
    const element = box.current
    if (text.trim() === '' || element === null) {
      setText(words)
      caret.current = words.length
    } else {
      const at = element.selectionStart ?? text.length
      const before = text.slice(0, at)
      const after = text.slice(element.selectionEnd ?? at)
      const inserted = `${before !== '' && !/\s$/.test(before) ? ' ' : ''}${words}${after !== '' && !/^\s/.test(after) ? ' ' : ''}`
      setText(before + inserted + after)
      caret.current = before.length + inserted.length
    }
    element?.focus()
  }
  useLayoutEffect(() => {
    if (caret.current === undefined) return
    box.current?.setSelectionRange(caret.current, caret.current)
    caret.current = undefined
  }, [text])
  return (
    <main className="panel">
      <h1 className="visually-hidden">Fieldbook</h1>
      <Header state={state} send={send} />
      {unreadable ? <Unreadable send={send} /> : null}
      <Notices notices={state.notices} send={send} />
      {state.sessions.shown ? (
        <SessionList view={state.sessions} send={send} now={Date.now()} />
      ) : isChat(state.conversation?.preset) && state.conversation?.items.length === 0 ? (
        <EmptyChat state={state} />
      ) : state.conversation === undefined || state.conversation.items.length === 0 ? (
        <Empty state={state} start={start} send={send} thinking={newThinking} />
      ) : (
        <ConversationView state={state} send={send} />
      )}
      <footer className="dock">
        {state.conversation?.todos !== undefined && state.conversation.todos.length > 0 ? <TodoList todos={state.conversation.todos} label="The agent's to-do list" /> : null}
        <SiteCards sites={state.network} send={send} />
        <SessionSites view={state.answeredSites} notices={state.notices} send={send} announce={announce} />
        <Status line={state.status} agent={state.agent} send={send} escArmed={escArmed} />
        <Composer state={state} send={send} draft={{ text, setText }} box={box} newSession={newSession} steer={steer} giveBack={giveBack} />
      </footer>
      <Announcer state={state} escArmed={escArmed} said={said} />
    </main>
  )
}

function BlockerView({ blocker, send }: { blocker: Blocker; send: (intent: Intent) => void }) {
  return (
    <main className="panel blocker">
      <div role="alert" className="blocker-text">
        <h1>{blocker.title}</h1>
        <p>{blocker.text}</p>
      </div>
      {blocker.details.length > 0 ? (
        <ul className="blocker-details">
          {blocker.details.map((detail, index) => (
            <li key={index}>{detail}</li>
          ))}
        </ul>
      ) : null}
      <div className="actions">
        {blocker.actions.map((action, index) => (
          <button key={`${action.id}:${action.target ?? ''}`} type="button" className={index === 0 ? '' : 'secondary'} onClick={() => send(actionIntent(action))}>
            {action.label}
          </button>
        ))}
      </div>
    </main>
  )
}

/** The session's title; the folder Fieldbook works on, where the agent works when it moved elsewhere, and a way to choose another. */
function Header({ state, send }: { state: PanelState; send: (intent: Intent) => void }) {
  const folder = state.folder
  const conversation = state.conversation
  const working = conversation?.workingDirectory
  const cwd = conversation?.cwd
  const shown = state.sessions.shown
  return (
    <header className="panel-head">
      <h2 className="title">
        {/* The title opens the sessions list (PLAN §4.8): to rename this one, or switch to another. */}
        <button type="button" className="title-button" aria-expanded={shown} title={shown ? 'Close the sessions list' : 'Show the sessions: rename this one, or switch to another'} onClick={() => send({ type: 'showSessions', show: !shown })}>
          <bdi>{conversation === undefined ? 'New session' : (conversation.title ?? (isChat(conversation.preset) ? 'Untitled chat' : 'Untitled session'))}</bdi>
          <span className="title-caret" aria-hidden="true">
            {shown ? ' ▴' : ' ▾'}
          </span>
          <span className="visually-hidden">{shown ? ': close the sessions list' : ': show the sessions'}</span>
        </button>
        {isChat(conversation?.preset) ? (
          <span className="kind-badge" title="A chat has no tools: it answers from what you send it.">
            Chat
          </span>
        ) : null}
      </h2>
      {folder !== undefined ? (
        <div className="folder-line muted">
          <span title={folder.path}>
            Folder: <bdi>{showControls(folder.name)}</bdi>
          </span>
          {working !== undefined && cwd !== undefined && working !== cwd ? (
            <span className="folder-working" title={working}>
              {' '}
              · the agent works in <bdi>{showControls(working)}</bdi>
            </span>
          ) : null}
          {folder.several ? (
            <button type="button" className="link" onClick={() => send({ type: 'action', action: 'chooseFolder' })}>
              Change
            </button>
          ) : null}
        </div>
      ) : null}
    </header>
  )
}

const NOTICE_MARKS: Readonly<Record<PanelNotice['tone'], string>> = { info: 'ℹ', warning: '⚠', error: '✕' }

function Notices({ notices, send }: { notices: readonly PanelNotice[]; send: (intent: Intent) => void }) {
  if (notices.length === 0) return null
  return (
    <div className="panel-notices" role="region" aria-label="Notices" tabIndex={0}>
      {notices.map((notice) => (
        <div key={notice.id} className={`notice ${notice.tone}${notice.id === 'full-access' ? ' full-access-on' : ''}`} role={notice.tone === 'error' ? 'alert' : undefined}>
          <span className="tone-mark" aria-hidden="true">
            {NOTICE_MARKS[notice.tone]}
          </span>
          <span>{notice.text}</span>
          {notice.actions.map((action) => (
            <button key={`${action.id}:${action.target ?? ''}`} type="button" className="link" onClick={() => send(actionIntent(action))}>
              {action.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}

/** Starting points drawn from what the editor offers: they fill an empty box, and send nothing by themselves. */
function starters(offered: readonly ContextChip[]): string[] {
  const file = offered.find((chip) => chip.kind === 'file')
  const selection = offered.find((chip) => chip.kind === 'selection')
  const words: string[] = []
  if (file !== undefined) words.push('Explain this file.')
  if (selection !== undefined) words.push('Find a bug in the selection.')
  const named = file ?? selection
  if (named !== undefined) words.push(`Write tests for ${showControls(baseName(named.path))}.`)
  if (words.length === 0) words.push("Explain how this folder's code is laid out.")
  return words
}

/** An empty chat: what it is, what to send it, and what it costs a session running beside it (PLAN §4.7, §4.9). */
function EmptyChat({ state }: { state: PanelState }) {
  return (
    <section className="empty" aria-label="A new chat">
      <p>A chat has no tools: it answers from what you send it, and changes nothing. Select the code to ask about and send it with your question, or use Explain on a selection in the editor.</p>
      {state.composer.chatCost !== undefined ? <p className="muted chat-cost">{state.composer.chatCost}</p> : null}
    </section>
  )
}

/** An empty session: starting points, the server's state, and one line about speed from its own measured figure. */
function Empty({ state, start, send, thinking }: { state: PanelState; start: (words: string) => void; send: (intent: Intent) => void; thinking: boolean }) {
  const server = state.server
  const speed = speedLine(server)
  return (
    <section className="empty" aria-label="Starting points">
      <p>Ask Fieldbook to read, change or explain the code in this folder.</p>
      <ul className="starters">
        {starters(state.composer.offered).map((words) => (
          <li key={words}>
            <button type="button" className="secondary starter" disabled={!state.composer.enabled} onClick={() => start(words)}>
              {words.replace(/\.$/, '')}
            </button>
          </li>
        ))}
      </ul>
      {server !== undefined ? (
        <p className="muted">
          <span className={`dot ${server.state === 'ok' ? 'ok' : server.state === 'unknown' ? 'unknown' : server.state === 'loading' || server.state === 'switching' ? 'busy' : 'down'}`} aria-hidden="true" /> The server, {server.host}: {serverWords(server)}
          {server.preset !== undefined ? ` · ${server.preset}` : ''}
        </p>
      ) : null}
      {speed !== undefined ? <p className="muted">{speed}</p> : null}
      <p className="muted">It works in a sandbox: it changes files only in this folder, and asks before anything outside it.</p>
      <p className="muted">
        Or{' '}
        <button type="button" className="link" disabled={!state.composer.enabled} title={state.composer.chatCost} onClick={() => send({ type: 'newChat', thinking })}>
          start a chat
        </button>
        : no tools, for a question about code you send it.
      </p>
      {state.privacy.map((note) => (
        <p key={note} className="muted privacy-note">
          {note}
        </p>
      ))}
    </section>
  )
}

/**
 * The conversation, as a feed: each row an article, one of them in the Tab order; Page Up and Page Down (or Alt+Up
 * and Alt+Down) move between them, Home and End to the first and last. A card that waits for the person is brought
 * into view from its top (its heading and what it is about, not just its buttons), and the conversation stays there
 * while it waits; otherwise it follows its end. The focus is never moved by what arrives.
 */
function ConversationView({ state, send }: { state: PanelState; send: (intent: Intent) => void }) {
  const end = useRef<HTMLDivElement>(null)
  const feed = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const older = useRef<HTMLButtonElement>(null)
  const conversation = state.conversation
  const items = conversation?.items
  const rows = useMemo(() => (items === undefined ? [] : rowsOf(items, state.settings)), [items, state.settings])
  const [current, setCurrent] = useState<string | undefined>(undefined)
  const count = items?.length ?? 0
  const last = items?.at(-1)
  const lastText = last !== undefined && (last.kind === 'text' || last.kind === 'thinking') ? last.text.length : 0
  const waiting = items?.findLast((item) => (item.kind === 'approval' || item.kind === 'question') && item.state === 'waiting')?.id
  const busy = items?.some((item) => (item.kind === 'text' || item.kind === 'thinking') && item.streaming) === true
  const { loading, prepended, ask } = useOlderPages(conversation, scroller, older, send)
  useEffect(() => {
    if (waiting !== undefined) document.getElementById(itemElementId(waiting))?.scrollIntoView({ block: 'start' })
  }, [waiting])
  useEffect(() => {
    // Earlier messages put above stay out of sight: the place read stays where it was.
    if (prepended.current) {
      prepended.current = false
      return
    }
    if (waiting === undefined) end.current?.scrollIntoView({ block: 'end' })
  }, [count, lastText, waiting, prepended])
  if (conversation === undefined) return null
  const changes = new Map((state.checkpoints?.turns ?? []).map((turn) => [turn.turn, turn]))
  const context: CardContext = { sessionId: conversation.sessionId, running: conversation.running, reread: rereadTime(state), branch: state.sessions.can.branch, changes: (turn) => changes.get(turn) }
  const tabbable = rows.some((row) => row.id === current) ? current : rows.at(-1)?.id
  const onKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement
    if (target.getAttribute('role') !== 'article' && !(event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown'))) return
    const articles = [...(feed.current?.querySelectorAll<HTMLElement>(':scope > [role="article"]') ?? [])]
    const at = articles.findIndex((article) => article.contains(target))
    if (at === -1) return
    let next: number | undefined
    if (event.key === 'PageDown' || (event.altKey && event.key === 'ArrowDown')) next = Math.min(articles.length - 1, at + 1)
    else if (event.key === 'PageUp' || (event.altKey && event.key === 'ArrowUp')) next = Math.max(0, at - 1)
    else if (event.key === 'Home' && target.getAttribute('role') === 'article') next = 0
    else if (event.key === 'End' && target.getAttribute('role') === 'article') next = articles.length - 1
    if (next === undefined) return
    event.preventDefault()
    articles[next]?.focus()
  }
  return (
    <div className="conversation" ref={scroller}>
      {conversation.hasOlder ? (
        <button ref={older} type="button" className="link older" aria-disabled={loading} onClick={ask}>
          {loading ? 'Loading earlier messages…' : 'Show earlier messages'}
        </button>
      ) : null}
      <div className="feed" role="feed" aria-label="The conversation" aria-busy={busy} ref={feed} onKeyDown={onKey}>
        {rows.map((row, index) => (
          <div
            key={row.id}
            role="article"
            className="row"
            tabIndex={row.id === tabbable ? 0 : -1}
            aria-posinset={index + 1}
            aria-setsize={conversation.hasOlder ? -1 : rows.length}
            aria-label={rowLabel(row)}
            onFocus={(event) => {
              if (event.target === event.currentTarget) setCurrent(row.id)
            }}
          >
            <RowView row={row} send={send} settings={state.settings} folder={conversation.cwd} context={context} />
          </div>
        ))}
      </div>
      <div ref={end} />
    </div>
  )
}

/** How long the page waits for a page of history before "Show earlier messages" may ask again. */
export const OLDER_WAIT_MS = 10_000

/**
 * Pages of earlier history, as the conversation is scrolled up to its top (or "Show earlier messages" is chosen): one
 * page at a time, and the place read kept where it was when a page is put above it.
 */
function useOlderPages(
  conversation: PanelState['conversation'],
  scroller: RefObject<HTMLDivElement | null>,
  older: RefObject<HTMLButtonElement | null>,
  send: (intent: Intent) => void,
): { readonly loading: boolean; readonly prepended: RefObject<boolean>; readonly ask: () => void } {
  const [asked, setAsked] = useState<string | undefined>(undefined)
  const prepended = useRef(false)
  const firstId = conversation?.items[0]?.id
  const lastId = conversation?.items.at(-1)?.id
  const hasOlder = conversation?.hasOlder === true
  // A page arrived (the first item changed), or there is no more: the next may be asked for.
  const before = useRef({ firstId, lastId, distance: 0 })
  useLayoutEffect(() => {
    const element = scroller.current
    const was = before.current
    if (element !== null && was.firstId !== undefined && firstId !== was.firstId && lastId === was.lastId) {
      element.scrollTop = Math.max(0, element.scrollHeight - was.distance)
      prepended.current = true
    }
    before.current = { firstId, lastId, distance: element === null ? 0 : element.scrollHeight - element.scrollTop }
    setAsked(undefined)
  }, [firstId, lastId, hasOlder, scroller])
  // The distance from the end is kept as it is scrolled, for the next page.
  useEffect(() => {
    const element = scroller.current
    if (element === null) return
    const onScroll = (): void => {
      before.current = { ...before.current, distance: element.scrollHeight - element.scrollTop }
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => element.removeEventListener('scroll', onScroll)
  }, [scroller])
  useEffect(() => {
    if (asked === undefined) return
    const timer = setTimeout(() => setAsked(undefined), OLDER_WAIT_MS)
    return () => clearTimeout(timer)
  }, [asked])
  const key = `${conversation?.sessionId ?? ''}:${firstId ?? ''}`
  const loading = asked === key
  // Read when asking, not from the last drawing: the observer and a click may both ask before the page draws again.
  const askedNow = useRef<string | undefined>(undefined)
  askedNow.current = asked
  const ask = useRef<() => void>(() => undefined)
  ask.current = () => {
    if (!hasOlder || askedNow.current === key) return
    askedNow.current = key
    setAsked(key)
    send({ type: 'loadOlder' })
  }
  useEffect(() => {
    const target = older.current
    const root = scroller.current
    if (target === null || root === null || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) ask.current()
    }, { root })
    observer.observe(target)
    return () => observer.disconnect()
  }, [older, scroller, hasOlder, firstId])
  return { loading, prepended, ask: () => ask.current() }
}

/** How long the server would take to read the open conversation again ("2 min"), from its own measured speed. */
export function rereadTime(state: PanelState): string | undefined {
  const used = state.conversation?.context.used
  const speed = state.server?.readsPerSecond
  return used === undefined || used <= 0 || speed === undefined || speed <= 0 ? undefined : aboutDuration(used / speed)
}
