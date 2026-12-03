// The minimal panel: what blocks it, the conversation, the status line, the message box. Everything it draws comes
// from the host's state; everything it does is an intent sent to the host.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent } from 'react'
import type { Intent } from '../shared/bridge.ts'
import { MODES } from '../shared/model.ts'
import type { Blocker, ContextChip, Mode, PanelNotice, PanelState, StatusLine } from '../shared/model.ts'
import type { PanelHost } from './host.ts'
import { chipLabel, itemElementId, ItemView } from './items.tsx'

export function App({ host }: { host: PanelHost }) {
  const state = useSyncExternalStore(host.subscribe, () => host.state, () => host.state)
  if (state === undefined) return <main className="panel muted">Fieldbook is starting…</main>
  const send = (intent: Intent): void => host.send(intent)
  if (state.blocker !== undefined) return <BlockerView blocker={state.blocker} send={send} />
  return (
    <main className="panel">
      <FolderLine state={state} send={send} />
      <Notices notices={state.notices} send={send} />
      <ConversationView state={state} send={send} />
      <Status line={state.status} send={send} />
      <Composer state={state} host={host} send={send} />
    </main>
  )
}

function BlockerView({ blocker, send }: { blocker: Blocker; send: (intent: Intent) => void }) {
  return (
    <main className="panel blocker" role="alert">
      <h2>{blocker.title}</h2>
      <p>{blocker.text}</p>
      {blocker.details.length > 0 ? (
        <ul>
          {blocker.details.map((detail, index) => (
            <li key={index}>{detail}</li>
          ))}
        </ul>
      ) : null}
      <div className="actions">
        {blocker.actions.map((action, index) => (
          <button key={action.id} type="button" className={index === 0 ? '' : 'secondary'} onClick={() => send({ type: 'action', action: action.id })}>
            {action.label}
          </button>
        ))}
      </div>
    </main>
  )
}

/** The folder Fieldbook works on, named; where the agent works, when it moved elsewhere; and a way to choose another. */
function FolderLine({ state, send }: { state: PanelState; send: (intent: Intent) => void }) {
  const folder = state.folder
  if (folder === undefined) return null
  const working = state.conversation?.workingDirectory
  const cwd = state.conversation?.cwd
  return (
    <div className="folder-line muted">
      <span title={folder.path}>Folder: {folder.name}</span>
      {working !== undefined && cwd !== undefined && working !== cwd ? (
        <span className="folder-working" title={working}>
          {' '}
          · the agent works in {working}
        </span>
      ) : null}
      {folder.several ? (
        <button type="button" className="link" onClick={() => send({ type: 'action', action: 'chooseFolder' })}>
          Change
        </button>
      ) : null}
    </div>
  )
}

function Notices({ notices, send }: { notices: readonly PanelNotice[]; send: (intent: Intent) => void }) {
  if (notices.length === 0) return null
  return (
    <div className="panel-notices">
      {notices.map((notice) => (
        <div key={notice.id} className={`notice ${notice.tone}`} role={notice.tone === 'error' ? 'alert' : undefined}>
          <span>{notice.text}</span>
          {notice.actions.map((action) => (
            <button key={action.id} type="button" className="link" onClick={() => send({ type: 'action', action: action.id, ...(action.target === undefined ? {} : { target: action.target }) })}>
              {action.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}

function ConversationView({ state, send }: { state: PanelState; send: (intent: Intent) => void }) {
  const end = useRef<HTMLDivElement>(null)
  const conversation = state.conversation
  const count = conversation?.items.length ?? 0
  const last = conversation?.items.at(-1)
  const lastText = last !== undefined && (last.kind === 'text' || last.kind === 'thinking') ? last.text.length : 0
  // A card that waits for the person is brought into view from its top (its heading and what it is about, not
  // just its buttons), and the conversation stays there while it waits; otherwise it follows its end.
  const waiting = conversation?.items.findLast((item) => (item.kind === 'approval' || item.kind === 'question') && item.state === 'waiting')?.id
  useEffect(() => {
    if (waiting !== undefined) document.getElementById(itemElementId(waiting))?.scrollIntoView({ block: 'start' })
  }, [waiting])
  useEffect(() => {
    if (waiting === undefined) end.current?.scrollIntoView({ block: 'end' })
  }, [count, lastText, waiting])
  if (conversation === undefined) {
    return (
      <div className="empty">
        <p>Ask Fieldbook to read, change or explain the code in this folder.</p>
        <p className="muted">It works in a sandbox: it changes files only in this folder, and asks before anything outside it.</p>
        {state.privacy.map((note) => (
          <p key={note} className="muted privacy-note">
            {note}
          </p>
        ))}
      </div>
    )
  }
  return (
    <div className="conversation" aria-label="The conversation">
      {conversation.title !== undefined ? (
        <h2 className="title">
          <span className="muted">Session: </span>
          <bdi>{conversation.title}</bdi>
        </h2>
      ) : null}
      {conversation.hasOlder ? (
        <button type="button" className="link" onClick={() => send({ type: 'loadOlder' })}>
          Show earlier messages
        </button>
      ) : null}
      {conversation.items.map((item) => (
        <ItemView key={item.id} item={item} send={send} settings={state.settings} folder={conversation.cwd} />
      ))}
      {conversation.queued.map((message) => (
        <div key={message.id} className="queued muted">
          {message.steering ? 'Into the running turn: ' : 'Queued: '}
          {message.text}
        </div>
      ))}
      <div ref={end} />
    </div>
  )
}

/** "Thinking · 0:18": the clock runs here, so the host need not send a patch every second for it. */
function Status({ line, send }: { line: StatusLine | undefined; send: (intent: Intent) => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (line?.since === undefined) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [line?.since])
  if (line === undefined) return null
  const elapsed = line.since === undefined ? '' : ` · ${clock(now - line.since)}`
  return (
    <div className={`status ${line.tone}`} role="status">
      <div>
        {line.text}
        {elapsed}
        {line.actions.map((action) => (
          <button key={action.id} type="button" className="link" onClick={() => send({ type: 'action', action: action.id, ...(action.target === undefined ? {} : { target: action.target }) })}>
            {action.label}
          </button>
        ))}
      </div>
      {line.progress !== undefined && line.progress.total > 0 ? (
        <progress max={line.progress.total} value={Math.min(line.progress.done, line.progress.total)} aria-label="How much of the prompt the server has read" />
      ) : null}
      {line.note !== undefined ? <div className="muted">{line.note}</div> : null}
    </div>
  )
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function Composer({ state, host, send }: { state: PanelState; host: PanelHost; send: (intent: Intent) => void }) {
  const [text, setText] = useState('')
  const [removed, setRemoved] = useState<readonly string[]>([])
  // What a new session gets: chosen here before its first message, the settings' to start with.
  const [newMode, setNewMode] = useState<Mode>(state.composer.newSession.mode)
  const [newThinking, setNewThinking] = useState(state.composer.newSession.thinking)
  const box = useRef<HTMLTextAreaElement>(null)
  const running = state.conversation?.running === true
  const offered = state.composer.offered
  const offeredKey = JSON.stringify(offered)
  // A chip removed stays removed until the editor offers something else.
  useEffect(() => setRemoved([]), [offeredKey])
  useEffect(() => host.onFocus(() => box.current?.focus()), [host])
  const chips: ContextChip[] = offered.filter((chip) => !removed.includes(JSON.stringify(chip)))
  const submit = (how: 'queue' | 'steer'): void => {
    if (!state.composer.enabled || (text.trim() === '' && chips.length === 0)) return
    send({ type: 'send', text, chips, how, ...(state.conversation === undefined ? { session: { mode: newMode, thinking: newThinking } } : {}) })
    setText('')
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    const control = event.ctrlKey || event.metaKey
    if (running && control) {
      event.preventDefault()
      submit('steer')
    } else if (state.settings.sendWithEnter ? !event.shiftKey && !control : control) {
      event.preventDefault()
      submit('queue')
    }
  }
  const conversation = state.conversation
  // The session's own mode, as dsh says: one the panel does not offer is drawn as such, in red.
  const mode = conversation === undefined ? newMode : conversation.mode
  const described = state.composer.modes.find((option) => option.mode === mode)
  const unoffered = mode !== undefined && described === undefined
  return (
    <div className="composer">
      {chips.length > 0 ? (
        <div className="chips">
          {chips.map((chip) => (
            <span key={JSON.stringify(chip)} className="chip">
              {chipLabel(chip)}
              <button type="button" className="chip-remove" aria-label={`Remove ${chipLabel(chip)}`} onClick={() => setRemoved([...removed, JSON.stringify(chip)])}>
                ✕
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <textarea
        ref={box}
        value={text}
        rows={3}
        placeholder={state.composer.placeholder}
        aria-label="Message to Fieldbook"
        disabled={!state.composer.enabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKey}
      />
      <div className="composer-row">
        <span className="composer-choices">
          <select
            aria-label="Mode"
            className={unoffered ? 'mode-unoffered' : undefined}
            title={mode === undefined ? "The session's mode is not known yet." : MODES[mode].description}
            value={mode ?? ''}
            onChange={(event) => {
              const chosen = state.composer.modes.find((option) => option.mode === event.target.value)?.mode
              if (chosen === undefined) return
              if (conversation === undefined) setNewMode(chosen)
              else send({ type: 'setMode', mode: chosen })
            }}
          >
            {mode === undefined ? (
              <option value="" disabled>
                Mode not known yet
              </option>
            ) : null}
            {unoffered ? (
              <option value={mode} disabled>
                {MODES[mode].label} (not offered here)
              </option>
            ) : null}
            {state.composer.modes.map((option) => (
              <option key={option.mode} value={option.mode}>
                {option.label}
              </option>
            ))}
          </select>
          <button type="button" className="secondary" title="Attach a file of this folder" aria-label="Attach a file" onClick={() => send({ type: 'pickFile' })}>
            @ File
          </button>
          {conversation === undefined ? (
            <label title="Slower; for problems that need long reasoning. It is chosen for the session when it starts.">
              <input type="checkbox" checked={newThinking} onChange={(event) => setNewThinking(event.target.checked)} /> Think before each step
            </label>
          ) : (
            <span className="muted">{conversation.thinking ? 'thinking on' : 'thinking off'}</span>
          )}
        </span>
        <span className="composer-buttons">
          {running ? (
            <button type="button" className="secondary" onClick={() => send({ type: 'stop' })}>
              Stop
            </button>
          ) : null}
          <button type="button" disabled={!state.composer.enabled || (text.trim() === '' && chips.length === 0)} onClick={() => submit('queue')}>
            {running ? 'Queue' : 'Send'}
          </button>
        </span>
      </div>
    </div>
  )
}
