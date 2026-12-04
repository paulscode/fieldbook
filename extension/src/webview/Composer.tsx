// The message box and the row under it (PLAN §4.2): the chips it sends with the message, what is queued, and the three
// things that matter: the mode (§4.5), the server and whether this session thinks (§4.9), how full the context is
// (§4.8). Everything here is an intent: the host accepts only the modes and chips it offered.
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { Intent } from '../shared/bridge.ts'
import { MODES } from '../shared/model.ts'
import type { ContextChip, Mode, PanelState, ServerView } from '../shared/model.ts'
import { chipDescription, chipLabel } from './items.tsx'
import { aboutDuration, contextMeter, serverWords, speedLine } from './view.ts'

type Send = (intent: Intent) => void

/** The words in the box, kept by the App so that a starting point can fill it. */
export interface Draft {
  readonly text: string
  readonly setText: (text: string) => void
}

/**
 * Enter sends (the setting swaps it with Ctrl+Enter), Shift+Enter is a new line, Ctrl+Enter steers while a turn runs.
 * While a turn runs, a message is queued for when it ends; Steer sends it into the running turn instead. Typing @ at
 * the start of a word opens VS Code's own picker of the folder's files. Enter here never answers an approval.
 */
export function Composer({ state, send, draft, box, newSession }: { state: PanelState; send: Send; draft: Draft; box: RefObject<HTMLTextAreaElement | null>; newSession: NewSession }) {
  const [removed, setRemoved] = useState<readonly string[]>([])
  const running = state.conversation?.running === true
  const offered = state.composer.offered
  const offeredKey = JSON.stringify(offered)
  // A chip removed stays removed until the editor offers something else.
  useEffect(() => setRemoved([]), [offeredKey])
  const chips: ContextChip[] = offered.filter((chip) => !removed.includes(JSON.stringify(chip)))
  const text = draft.text
  const sendable = state.composer.enabled && (text.trim() !== '' || chips.length > 0)
  const submit = (how: 'queue' | 'steer'): void => {
    if (!sendable) return
    send({ type: 'send', text, chips, how, ...(state.conversation === undefined ? { session: { mode: newSession.mode, thinking: newSession.thinking } } : {}) })
    draft.setText('')
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    const control = event.ctrlKey || event.metaKey
    if (running && control) {
      event.preventDefault()
      submit('steer')
    } else if (state.settings.sendWithEnter ? !event.shiftKey && !control && !event.altKey : control) {
      event.preventDefault()
      submit('queue')
    }
  }
  const onChange = (value: string, caret: number | null): void => {
    // "@" typed at the start of a word: the folder's files, in VS Code's own picker. The @ stays as it was typed.
    if (caret !== null && value.length === text.length + 1 && value[caret - 1] === '@' && (caret === 1 || /\s/.test(value[caret - 2] ?? ''))) send({ type: 'pickFile' })
    draft.setText(value)
  }
  const sendKey = state.settings.sendWithEnter ? 'Enter' : 'Control+Enter'
  const sendKeyWords = state.settings.sendWithEnter ? 'Enter' : 'Ctrl+Enter'
  const queued = state.conversation?.queued ?? []
  return (
    <div className="composer">
      {queued.length > 0 ? (
        <ul className="queued" aria-label="Waiting to be sent">
          {queued.map((message) => (
            <li key={message.id}>
              <span className="muted">{message.steering ? 'Into the running turn: ' : 'Queued for when the turn ends: '}</span>
              <span className="queued-text">{message.text}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="box">
        {chips.length > 0 ? (
          <ul className="chips" aria-label="Sent with the message">
            {chips.map((chip) => (
              <li key={JSON.stringify(chip)} className="chip" title={chipDescription(chip)}>
                <span>{chipLabel(chip)}</span>
                <button type="button" className="chip-remove" aria-label={`Do not send ${chipLabel(chip)}`} title={`Do not send ${chipDescription(chip).replace(/^The /, 'the ')}`} onClick={() => setRemoved([...removed, JSON.stringify(chip)])}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <textarea
          ref={box}
          value={text}
          rows={3}
          placeholder={state.composer.placeholder}
          aria-label="Message to Fieldbook"
          aria-keyshortcuts={running ? `${sendKey} Control+Enter` : sendKey}
          disabled={!state.composer.enabled}
          onChange={(event) => onChange(event.target.value, event.target.selectionStart)}
          onKeyDown={onKey}
        />
      </div>
      <div className="composer-row">
        <span className="composer-choices">
          <ModeChoice state={state} send={send} newSession={newSession} />
          <button type="button" className="secondary" title="Attach a file of this folder (or type @)" aria-label="Attach a file" onClick={() => send({ type: 'pickFile' })}>
            @ File
          </button>
        </span>
        <span className="composer-buttons">
          {running ? (
            <button type="button" className="secondary" title="Stop the turn (Esc twice)" aria-keyshortcuts="Escape" onClick={() => send({ type: 'stop' })}>
              Stop
            </button>
          ) : null}
          {running ? (
            <button type="button" className="secondary" disabled={!sendable} title="Send it into the running turn, at its next step (Ctrl+Enter)" aria-keyshortcuts="Control+Enter" onClick={() => submit('steer')}>
              Steer
            </button>
          ) : null}
          <button type="button" disabled={!sendable} title={running ? `Send it when the turn ends (${sendKeyWords})` : `Send (${sendKeyWords})`} aria-keyshortcuts={sendKey} onClick={() => submit('queue')}>
            {running ? 'Queue' : 'Send'}
          </button>
        </span>
      </div>
      <div className="composer-row facts">
        <span className="facts-left">
          <ServerChip server={state.server} state={state} send={send} />
          <ThinkingChoice state={state} send={send} newSession={newSession} />
        </span>
        <ContextMeter state={state} />
      </div>
      <ThinkingCost state={state} />
    </div>
  )
}

/** What a new session gets: chosen before its first message, the settings' to start with. */
export interface NewSession {
  readonly mode: Mode
  readonly thinking: boolean
  readonly setMode: (mode: Mode) => void
  readonly setThinking: (thinking: boolean) => void
}

/** The session's own mode, as dsh says: one the panel does not offer is drawn as such, in red, and not to be chosen. */
function ModeChoice({ state, send, newSession }: { state: PanelState; send: Send; newSession: NewSession }) {
  const conversation = state.conversation
  const mode = conversation === undefined ? newSession.mode : conversation.mode
  const described = state.composer.modes.find((option) => option.mode === mode)
  const unoffered = mode !== undefined && described === undefined
  const className = [unoffered ? 'mode-unoffered' : '', mode === 'fullAccess' ? 'mode-full-access' : ''].filter((name) => name !== '').join(' ')
  return (
    <select
      aria-label="Mode"
      className={className === '' ? undefined : className}
      title={mode === undefined ? "The session's mode is not known yet." : MODES[mode].description}
      value={mode ?? ''}
      onChange={(event) => {
        const chosen = state.composer.modes.find((option) => option.mode === event.target.value)?.mode
        if (chosen === undefined) return
        if (conversation === undefined) newSession.setMode(chosen)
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
  )
}

const DOT_WORDS: Readonly<Record<ServerView['state'], string>> = { unknown: 'unknown', ok: 'ok', loading: 'busy', switching: 'busy', unreachable: 'down', 'not-outcrop': 'down' }

/** "speed": what the server runs (§4.9), with its state as a dot. It opens to the server's details and the doctor. */
function ServerChip({ server, state, send }: { server: ServerView | undefined; state: PanelState; send: Send }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const details = useId()
  const conversation = state.conversation
  const label = server?.preset ?? server?.host
  const close = (): void => {
    setOpen(false)
    button.current?.focus()
  }
  return (
    <span className="server-chip">
      {server !== undefined ? (
        <button
          ref={button}
          type="button"
          className="chip-button"
          aria-expanded={open}
          aria-controls={open ? details : undefined}
          onClick={() => setOpen(!open)}
        >
          <span className={`dot ${DOT_WORDS[server.state]}`} aria-hidden="true" />
          <span className="visually-hidden">
            The server, {server.host}: {serverWords(server)}.{' '}
          </span>
          {label}
        </button>
      ) : null}
      {open && server !== undefined ? (
        <div
          className="server-details"
          id={details}
          role="group"
          aria-label="The server"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            close()
          }}
        >
          <div>
            <strong>{server.host}</strong>: {serverWords(server)}
          </div>
          {server.preset !== undefined ? <div>Running the preset {server.preset}</div> : null}
          {speedLine(server) !== undefined ? <div className="muted">{speedLine(server)}</div> : null}
          {conversation !== undefined ? (
            <div className="muted">
              This session {conversation.thinking ? 'thinks' : 'does not think'} before each step.
            </div>
          ) : null}
          {server.checkedAt !== undefined ? <div className="muted">Last asked at {new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(server.checkedAt))}</div> : null}
          <div className="actions">
            {server.state === 'unreachable' || server.state === 'not-outcrop' ? (
              <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'tryNow' })}>
                Try now
              </button>
            ) : null}
            <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'runDoctor' })}>
              Run doctor
            </button>
            <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'showLog' })}>
              Show log
            </button>
            <button type="button" className="link" onClick={close}>
              Close
            </button>
          </div>
        </div>
      ) : null}
    </span>
  )
}

/**
 * "Think before each step": off by default (faster), one click to turn on for a harder task. For a new session it is
 * chosen with its first message; for the open one, the host switches it between turns (it says why it will not while
 * one runs). The server reuses nothing of the conversation across the switch: `ThinkingCost` says so beside it.
 */
function ThinkingChoice({ state, send, newSession }: { state: PanelState; send: Send; newSession: NewSession }) {
  const conversation = state.conversation
  const switched = useSwitched()
  if (conversation === undefined) {
    return (
      <label className="thinking-choice" title="Slower: the model thinks before each step. For problems that need long reasoning.">
        <input type="checkbox" checked={newSession.thinking} onChange={(event) => newSession.setThinking(event.target.checked)} /> Think before each step
      </label>
    )
  }
  const running = conversation.running
  const costShown = thinkingCost(state) !== undefined
  return (
    <label className="thinking-choice" title={running ? 'Thinking can be changed between turns.' : 'Slower: the model thinks before each step. For problems that need long reasoning.'}>
      <input
        type="checkbox"
        checked={conversation.thinking}
        disabled={running || !state.composer.enabled}
        aria-describedby={costShown ? COST_ID : undefined}
        onChange={(event) => {
          switched.note(conversation.sessionId)
          send({ type: 'setThinking', on: event.target.checked })
        }}
      />{' '}
      Think before each step
    </label>
  )
}

/** The cost line's id: there is one at a time. */
const COST_ID = 'fieldbook-thinking-cost'

/** Sessions whose thinking the person has switched from this page: the cost line is said once per session. */
const switchedSessions = new Set<string>()
const switchListeners = new Set<() => void>()
function useSwitched(): { note: (sessionId: string) => void } {
  return {
    note: (sessionId) => {
      switchedSessions.add(sessionId)
      for (const listener of [...switchListeners]) listener()
    },
  }
}

/**
 * "Turning thinking on makes the server read this conversation again: about 4 min." Said beside the choice until it is
 * first used in the session, and only once there is a conversation to read again.
 */
export function thinkingCost(state: PanelState): string | undefined {
  const conversation = state.conversation
  if (conversation === undefined || switchedSessions.has(conversation.sessionId)) return undefined
  const used = conversation.context.used
  if (conversation.items.length === 0 || used === undefined || used <= 0) return undefined
  const speed = state.server?.readsPerSecond
  const time = speed === undefined || speed <= 0 ? '' : `: about ${aboutDuration(used / speed)}`
  return `Turning thinking ${conversation.thinking ? 'off' : 'on'} makes the server read this conversation again${time}.`
}

function ThinkingCost({ state }: { state: PanelState }) {
  const [, redraw] = useState(0)
  useEffect(() => {
    const listener = (): void => redraw((n) => n + 1)
    switchListeners.add(listener)
    return () => {
      switchListeners.delete(listener)
    }
  }, [])
  const cost = thinkingCost(state)
  return cost === undefined ? null : (
    <div className="muted thinking-cost" id={COST_ID}>
      {cost}
    </div>
  )
}

/** "context 18%": how full the model's window is; its full words say how long a re-read would take. */
function ContextMeter({ state }: { state: PanelState }) {
  const context = state.conversation?.context
  const meter = contextMeter(context?.used, context?.window, state.server?.readsPerSecond)
  if (meter === undefined || context?.used === undefined || context.window === undefined) return null
  return (
    <span
      className={meter.percent >= 80 ? 'context warning' : 'context'}
      role="meter"
      tabIndex={0}
      aria-label={`Context: ${meter.text}`}
      aria-valuemin={0}
      aria-valuemax={context.window}
      aria-valuenow={Math.min(context.used, context.window)}
      aria-valuetext={`${meter.percent}%: ${meter.text}`}
      title={meter.text}
    >
      context {meter.percent}%
    </span>
  )
}
