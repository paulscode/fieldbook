// The message box and the row under it (PLAN §4.2): the chips it sends with the message, what is queued, and the three
// things that matter: the mode (§4.5), the server and whether this session thinks (§4.9), how full the context is
// (§4.8). Everything here is an intent: the host accepts only the modes and chips it offered.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, RefObject } from 'react'
import type { Intent } from '../shared/bridge.ts'
import { chipKey, isChat, MODES } from '../shared/model.ts'
import type { ChipCost, ContextChip, GoalView, Mode, ModelChoice, PanelState, QueuedMessage, ServerView, WebSearchView } from '../shared/model.ts'
import { chipDescription, chipLabel } from './items.tsx'
import { aboutDuration, contextMeter, messageCost, serverWords, speedLine } from './view.ts'

type Send = (intent: Intent) => void

/** The words in the box, kept by the App so that a starting point can fill it. */
export interface Draft {
  readonly text: string
  readonly setText: (text: string) => void
}

/** A key, as `aria-keyshortcuts` names it and as the panel's words say it. */
interface Key {
  readonly aria: string
  readonly words: string
}

/**
 * The message box's keys, from the "send with Enter" setting: sending (queued while a turn runs), and steering into
 * the running turn. Every title and `aria-keyshortcuts` says what is here, and `keyAction` reads the same table.
 */
export const SEND_KEYS: Readonly<Record<'enter' | 'controlEnter', { readonly send: Key; readonly steer: Key }>> = {
  enter: { send: { aria: 'Enter', words: 'Enter' }, steer: { aria: 'Control+Enter', words: 'Ctrl+Enter' } },
  controlEnter: { send: { aria: 'Control+Enter', words: 'Ctrl+Enter' }, steer: { aria: 'Control+Shift+Enter', words: 'Ctrl+Shift+Enter' } },
}

export function sendKeys(sendWithEnter: boolean): { readonly send: Key; readonly steer: Key } {
  return SEND_KEYS[sendWithEnter ? 'enter' : 'controlEnter']
}

/** What a key in the message box does, by the table: Cmd counts as Ctrl. A new line is the textarea's own. */
export function keyAction(event: { readonly key: string; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean; readonly altKey: boolean }, sendWithEnter: boolean): 'send' | 'steer' | undefined {
  if (event.key !== 'Enter' || event.altKey) return undefined
  const typed = `${event.ctrlKey || event.metaKey ? 'Control+' : ''}${event.shiftKey ? 'Shift+' : ''}Enter`
  const keys = sendKeys(sendWithEnter)
  return typed === keys.send.aria ? 'send' : typed === keys.steer.aria ? 'steer' : undefined
}

/**
 * Enter sends (with the setting off, Ctrl+Enter does, and Enter is a new line), Shift+Enter is a new line; while a turn
 * runs, a message sent is queued for when it ends, and Ctrl+Enter (Ctrl+Shift+Enter with the setting off) steers: it
 * goes into the running turn instead. Typing @ at the start of a word opens VS Code's own picker of the folder's
 * files. Enter here never answers an approval.
 */
export function Composer({
  state,
  send,
  draft,
  box,
  newSession,
  steer,
  giveBack,
}: {
  state: PanelState
  send: Send
  draft: Draft
  box: RefObject<HTMLTextAreaElement | null>
  newSession: NewSession
  /** What "Fieldbook: Steer" does: set here, where the message box is. */
  steer?: RefObject<() => void>
  /** Where the host's words given back go: set here, where the message box is. */
  giveBack?: RefObject<(text: string) => void>
}) {
  const [removed, setRemoved] = useState<readonly string[]>([])
  /** A switch into or out of Plan mode, waiting for its cost to be read and the switch confirmed. */
  const [asking, setAsking] = useState<Mode | undefined>(undefined)
  const running = state.conversation?.running === true
  const offered = state.composer.offered
  const offeredKey = JSON.stringify(offered)
  // A chip removed stays removed until the editor offers something else.
  useEffect(() => setRemoved([]), [offeredKey])
  const chips: ContextChip[] = offered.filter((chip) => !removed.includes(JSON.stringify(chip)))
  const text = draft.text
  const sendable = state.composer.enabled && (text.trim() !== '' || chips.length > 0)
  // "Keep going until done": for a new session, its own choice; for the open one, ticked for its next message.
  const [keepGoingNext, setKeepGoingNext] = useState(false)
  const conversationId = state.conversation?.sessionId
  useEffect(() => setKeepGoingNext(false), [conversationId])
  const canKeepGoing = state.conversation === undefined || state.composer.keepGoing
  const keepGoing = canKeepGoing && (state.conversation === undefined ? newSession.keepGoing : keepGoingNext)
  const submit = (how: 'queue' | 'steer'): void => {
    if (!sendable) return
    const goal = keepGoing && text.trim() !== '' ? { goal: true } : {}
    send({ type: 'send', text, chips, how, ...(state.conversation === undefined ? { session: { mode: newSession.mode, thinking: newSession.thinking } } : {}), ...goal })
    draft.setText('')
    setKeepGoingNext(false)
  }
  const drop = (chip: ContextChip): void => {
    setRemoved([...removed, JSON.stringify(chip)])
    // What the person attached goes back from the host too; the editor's own chips are only left out here.
    send({ type: 'unattach', key: chipKey(chip) })
  }
  /** Pictures pasted or dropped: what the person put in the box, each sent to the host to check. */
  const pictures = (files: readonly File[]): boolean => {
    const images = files.filter((file) => file.type.startsWith('image/'))
    for (const image of images) void readPicture(image).then((data) => send({ type: 'attachPicture', name: image.name, data }))
    return images.length > 0
  }
  if (steer !== undefined) {
    steer.current = () => {
      if (running && sendable) submit('steer')
      else box.current?.focus()
    }
  }
  /**
   * Words not sent: typed into a waiting message the agent took meanwhile, or given back by the host (a message to a
   * session archived meanwhile, a change dsh did not make). Put in the box after what it holds, and said so.
   */
  const [lostNote, setLostNote] = useState(false)
  const lost = (words: string): void => {
    if (words.trim() === '') return
    draft.setText(draft.text.trim() === '' ? words : `${draft.text}\n\n${words}`)
    setLostNote(true)
  }
  if (giveBack !== undefined) giveBack.current = lost
  useEffect(() => {
    if (!lostNote) return
    const timer = setTimeout(() => setLostNote(false), 10_000)
    return () => clearTimeout(timer)
  }, [lostNote])
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    const action = keyAction(event, state.settings.sendWithEnter)
    if (action === 'send') {
      event.preventDefault()
      submit('queue')
    } else if (action === 'steer' && running) {
      event.preventDefault()
      submit('steer')
    }
  }
  const onChange = (value: string, caret: number | null): void => {
    // "@" typed at the start of a word: the folder's files, in VS Code's own picker. The @ stays as it was typed.
    if (caret !== null && value.length === text.length + 1 && value[caret - 1] === '@' && (caret === 1 || /\s/.test(value[caret - 2] ?? ''))) send({ type: 'pickFile' })
    draft.setText(value)
  }
  const keys = sendKeys(state.settings.sendWithEnter)
  const queued = state.conversation?.queued ?? []
  // A chat has no tools: no mode, no file attached by name, no web search.
  const chat = isChat(state.conversation?.preset)
  const cost = asking === undefined ? undefined : modeSwitchCost(state, asking)
  const costs = new Map(state.composer.costs.map((each) => [each.key, each]))
  const total = messageCost(chips.flatMap((chip) => costs.get(chipKey(chip)) ?? []), state.server?.readsPerSecond)
  const goal = state.conversation?.goal
  return (
    <div className="composer">
      {asking !== undefined && cost !== undefined ? <ModeCost to={asking} cost={cost} send={send} done={() => setAsking(undefined)} /> : null}
      {goal !== undefined ? <GoalBar goal={goal} running={running} send={send} /> : null}
      {queued.length > 0 ? (
        // Its own scroll, so that a long message pasted does not push the message box and Stop out of view.
        <ul className="queued" aria-label="Waiting to be sent">
          {queued.map((message) => (
            <QueuedRow key={message.id} message={message} send={send} running={running} lost={lost} />
          ))}
        </ul>
      ) : null}
      {lostNote ? (
        <div className="muted queued-lost" role="status">
          What you wrote was not sent, or not kept: it is back in the message box.
        </div>
      ) : null}
      <div
        className="box"
        onDragOver={(event) => {
          if ([...event.dataTransfer.types].includes('Files')) event.preventDefault()
        }}
        onDrop={(event) => {
          if (pictures([...event.dataTransfer.files])) event.preventDefault()
        }}
      >
        {chips.length > 0 ? (
          <ul className="chips" aria-label="Sent with the message">
            {chips.map((chip) => (
              <ChipView key={JSON.stringify(chip)} chip={chip} cost={costs.get(chipKey(chip))} drop={() => drop(chip)} />
            ))}
          </ul>
        ) : null}
        {total !== undefined ? (
          <div className="muted message-cost" role="status">
            {total}
          </div>
        ) : null}
        <textarea
          ref={box}
          value={text}
          rows={3}
          placeholder={state.composer.placeholder}
          aria-label="Message to Fieldbook"
          aria-keyshortcuts={running ? `${keys.send.aria} ${keys.steer.aria}` : keys.send.aria}
          disabled={!state.composer.enabled}
          onChange={(event) => onChange(event.target.value, event.target.selectionStart)}
          onKeyDown={onKey}
          onPaste={(event) => {
            if (pictures([...event.clipboardData.files])) event.preventDefault()
          }}
        />
      </div>
      <FolderChoice state={state} send={send} />
      <div className="composer-row">
        <span className="composer-choices">
          {chat ? (
            <span className="chat-kind" title="A chat has no tools: it answers from what you send it, and changes nothing.">
              Chat · no tools
            </span>
          ) : (
            <>
              <ModeChoice state={state} send={send} newSession={newSession} ask={setAsking} />
              <button type="button" className="secondary" title="Attach a file of this folder (or type @)" aria-label="Attach a file" onClick={() => send({ type: 'pickFile' })}>
                @ File
              </button>
            </>
          )}
          <AttachMenu state={state} send={send} />
        </span>
        <span className="composer-buttons">
          {running ? (
            <button type="button" className="secondary" title="Stop the turn (Esc twice)" aria-keyshortcuts="Escape" onClick={() => send({ type: 'stop' })}>
              Stop
            </button>
          ) : null}
          {running ? (
            <button type="button" className="secondary" disabled={!sendable} title={`Send it into the running turn, at its next step (${keys.steer.words})`} aria-keyshortcuts={keys.steer.aria} onClick={() => submit('steer')}>
              Steer
            </button>
          ) : null}
          <button type="button" disabled={!sendable} title={running ? `Send it when the turn ends (${keys.send.words})` : `Send (${keys.send.words})`} aria-keyshortcuts={keys.send.aria} onClick={() => submit('queue')}>
            {running ? 'Queue' : 'Send'}
          </button>
        </span>
      </div>
      {canKeepGoing ? (
        <label className="keep-going" title={`The agent works on by itself, a turn at a time, until it is done: at most ${state.composer.goalRounds} rounds. You can pause or clear it at any time.`}>
          <input
            type="checkbox"
            checked={keepGoing}
            disabled={!state.composer.enabled}
            onChange={(event) => (state.conversation === undefined ? newSession.setKeepGoing(event.target.checked) : setKeepGoingNext(event.target.checked))}
          />{' '}
          Keep going until done
        </label>
      ) : null}
      <div className="composer-row facts">
        <span className="facts-left">
          <ServerChip server={state.server} state={state} send={send} />
          <ThinkingChoice state={state} send={send} newSession={newSession} />
          {!chat && state.composer.webSearch !== undefined ? <WebSearchChoice view={state.composer.webSearch} send={send} /> : null}
        </span>
        <ContextMeter state={state} send={send} />
      </div>
      <ThinkingCost state={state} />
    </div>
  )
}

/**
 * A message waiting to be taken (PLAN §4.4): it can be changed or taken back until the agent takes it, and one queued
 * for after the turn can go into it now instead ("Steer now"). Every button is reached with Tab; in the box that
 * changes it, Enter keeps the change (Shift+Enter is a new line) and Escape leaves it as it was.
 */
function QueuedRow({ message, send, running, lost }: { message: QueuedMessage; send: Send; running: boolean; lost: (words: string) => void }) {
  const [editing, setEditing] = useState<string | undefined>(undefined)
  // Taken by the agent (or elsewhere) while it was being changed: the words typed are not lost. A change sent and not
  // made by dsh, the host gives back itself.
  const typed = useRef<{ words: string | undefined; lost: (words: string) => void }>({ words: undefined, lost })
  typed.current = { words: editing !== undefined && editing !== message.text ? editing : undefined, lost }
  useEffect(
    () => () => {
      const { words, lost: keepIt } = typed.current
      if (words !== undefined) keepIt(words)
    },
    [],
  )
  const editButton = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  // Into the box when a change starts; back to "Change" once it ends, when that button is drawn again.
  const editingNow = editing !== undefined
  const started = useRef(false)
  useEffect(() => {
    if (editingNow) field.current?.focus()
    else if (started.current) editButton.current?.focus()
    started.current = editingNow
  }, [editingNow])
  const what = message.steering ? 'Into the running turn' : 'Queued for when the turn ends'
  const stop = (): void => setEditing(undefined)
  const keep = (): void => {
    const words = editing?.trim() ?? ''
    if (words !== '' && words !== message.text.trim()) send({ type: 'editQueued', id: message.id, text: editing ?? '' })
    stop()
  }
  return (
    <li className="queued-message">
      <span className="muted">{what}: </span>
      {editing === undefined ? (
        <span className="queued-text">{message.text}</span>
      ) : (
        <textarea
          ref={field}
          className="queued-edit"
          rows={2}
          aria-label="The waiting message"
          value={editing}
          onChange={(event) => setEditing(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') {
              // This Esc leaves the change: it is not the first of two that stop the turn.
              event.preventDefault()
              event.stopPropagation()
              stop()
            } else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
              event.preventDefault()
              keep()
            }
          }}
        />
      )}
      {message.chips.length > 0 ? <span className="muted"> (with {message.chips.length === 1 ? '1 attachment' : `${message.chips.length} attachments`})</span> : null}
      <span className="queued-actions">
        {editing === undefined ? (
          <>
            {message.editable ? (
              <button ref={editButton} type="button" className="link" aria-label={`Change: ${message.text.slice(0, 80)}`} onClick={() => setEditing(message.text)}>
                Change
              </button>
            ) : null}
            {!message.steering && running ? (
              <button type="button" className="link" aria-label={`Steer now: ${message.text.slice(0, 80)}`} title="Send it into the running turn now, at its next step" onClick={() => send({ type: 'steerQueued', id: message.id })}>
                Steer now
              </button>
            ) : null}
            <button type="button" className="link" aria-label={`Take back: ${message.text.slice(0, 80)}`} onClick={() => send({ type: 'removeQueued', id: message.id })}>
              Take back
            </button>
          </>
        ) : (
          <>
            <button type="button" className="link" onClick={keep}>
              Keep the change
            </button>
            <button type="button" className="link" onClick={stop}>
              Cancel
            </button>
          </>
        )}
      </span>
    </li>
  )
}

/** What a new session gets: chosen before its first message, the settings' to start with. */
export interface NewSession {
  readonly mode: Mode
  readonly thinking: boolean
  /** "Keep going until done": its first message is its goal. */
  readonly keepGoing: boolean
  readonly setMode: (mode: Mode) => void
  readonly setThinking: (thinking: boolean) => void
  readonly setKeepGoing: (keepGoing: boolean) => void
}

/** A picture's bytes in base64, as the host takes them. */
function readPicture(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = typeof reader.result === 'string' ? reader.result : ''
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('The picture could not be read.'))
    reader.readAsDataURL(file)
  })
}

/** One chip: what it is, what it costs (PLAN §4.7), and a way to leave it out. */
function ChipView({ chip, cost, drop }: { chip: ContextChip; cost: ChipCost | undefined; drop: () => void }) {
  const label = chipLabel(chip)
  const description = chipDescription(chip)
  return (
    <li className="chip" title={cost === undefined ? description : `${description}. ${cost.detail}`}>
      <span className="chip-label">{label}</span>
      {cost !== undefined ? (
        <span className="chip-cost">
          {' '}
          · {cost.text}
          <span className="visually-hidden">. {cost.detail}</span>
        </span>
      ) : null}
      <button type="button" className="chip-remove" aria-label={`Do not send ${label}`} title={`Do not send ${description.replace(/^The /, 'the ')}`} onClick={drop}>
        ✕
      </button>
    </li>
  )
}

/** More to attach than a file: the problems VS Code reports, the uncommitted changes, a picture. */
function AttachMenu({ state, send }: { state: PanelState; send: Send }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useId()
  const close = (): void => {
    setOpen(false)
    button.current?.focus()
  }
  const pick = (what: 'problems-file' | 'problems-folder' | 'changes' | 'picture'): void => {
    send({ type: 'attach', what })
    close()
  }
  const hasFile = state.composer.offered.some((chip) => chip.kind === 'file' || chip.kind === 'selection')
  const attach = state.composer.attach
  return (
    <span
      className="attach-menu"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return
        // This Esc closes the menu: it is not the first of two that stop the turn.
        event.preventDefault()
        event.stopPropagation()
        close()
      }}
    >
      <button ref={button} type="button" className="secondary" aria-expanded={open} aria-controls={open ? menu : undefined} disabled={!state.composer.enabled} title="Attach the problems VS Code reports, the uncommitted changes, or a picture" onClick={() => setOpen(!open)}>
        More ▾
      </button>
      {open ? (
        <div className="attach-options" id={menu} role="group" aria-label="Attach">
          {attach.problems ? (
            <>
              <button type="button" className="link" disabled={!hasFile} title={hasFile ? undefined : 'No file of this folder is open in the editor.'} onClick={() => pick('problems-file')}>
                Problems in the open file
              </button>
              <button type="button" className="link" onClick={() => pick('problems-folder')}>
                Problems in this folder
              </button>
            </>
          ) : null}
          {attach.changes ? (
            <button type="button" className="link" onClick={() => pick('changes')}>
              Uncommitted changes
            </button>
          ) : null}
          {attach.images ? (
            <button type="button" className="link" title="Or paste or drop a picture into the message box" onClick={() => pick('picture')}>
              Picture…
            </button>
          ) : null}
          <button type="button" className="link" onClick={close}>
            Close
          </button>
        </div>
      ) : null}
    </span>
  )
}

/**
 * The session's goal, while it has one (PLAN §6): what it is, how far it got, and Pause or Resume, and Clear, which
 * work whatever the agent is doing. Pause stops the round that runs.
 */
function GoalBar({ goal, running, send }: { goal: GoalView; running: boolean; send: Send }) {
  const where =
    goal.phase === 'active'
      ? goal.waiting
        ? 'waits: resume it to go on'
        : running
          ? `round ${Math.max(1, goal.rounds)} of ${goal.maxRounds}`
          : goal.rounds === 0
            ? `starts when this turn ends · at most ${goal.maxRounds} rounds`
            : `round ${goal.rounds + 1} of ${goal.maxRounds} starts next`
      : goal.phase === 'paused'
        ? `paused after ${goal.rounds} of ${goal.maxRounds} rounds`
        : `stopped after ${goal.rounds} of ${goal.maxRounds} rounds: ${goal.blocked ?? 'it cannot go on.'}`
  const resume = goal.phase === 'paused' || goal.waiting || (goal.phase === 'blocked' && !goal.exhausted)
  return (
    <div className={`goal-bar${goal.phase === 'blocked' ? ' warning' : ''}`} role="group" aria-label="The goal">
      <span className="goal-text">
        <strong>Goal</strong> <span className="muted">({where})</span>: <bdi>{goal.objective}</bdi>
      </span>
      <span className="goal-actions">
        {goal.phase === 'active' && !goal.waiting ? (
          <button type="button" className="link" title="No new round starts; the one running now stops" onClick={() => send({ type: 'goal', action: 'pause' })}>
            Pause
          </button>
        ) : null}
        {resume ? (
          <button type="button" className="link" onClick={() => send({ type: 'goal', action: 'resume' })}>
            Resume
          </button>
        ) : null}
        <button type="button" className="link" title="The goal goes; the conversation stays" onClick={() => send({ type: 'goal', action: 'clear' })}>
          Clear
        </button>
      </span>
    </div>
  )
}

/**
 * Switching a session into Plan mode, or out of it, changes the system prompt: the server reads the whole conversation
 * again at the next step. With a conversation to read, the switch is said with its cost first (PLAN §4.5); otherwise,
 * or between the other modes, it happens at once.
 */
export function modeSwitchCost(state: PanelState, to: Mode): string | undefined {
  const conversation = state.conversation
  if (conversation === undefined || conversation.items.length === 0 || conversation.mode === to || (to !== 'plan' && conversation.mode !== 'plan')) return undefined
  const used = conversation.context.used
  const speed = state.server?.readsPerSecond
  const time = used === undefined || used <= 0 || speed === undefined || speed <= 0 ? '' : `: about ${aboutDuration(used / speed)}`
  return `${to === 'plan' ? 'Plan mode' : 'Leaving plan mode'} makes the server read this conversation again at the next step${time}.`
}

/**
 * In a workspace of several folders, the folder a new session starts in (PLAN §6, multi-root): chosen before its first
 * message. A session's folder never changes; choosing another moves the panel there, to a new session.
 */
function FolderChoice({ state, send }: { state: PanelState; send: Send }) {
  const folder = state.folder
  const conversation = state.conversation
  if (folder === undefined || !folder.several || folder.roots.length < 2 || (conversation !== undefined && (conversation.items.length > 0 || conversation.running))) return null
  return (
    <div className="folder-row">
      <select className="folder-choice" aria-label="Folder of the new session" title="The folder this session works on: it cannot change once the session has started" value={folder.path} disabled={!state.composer.enabled} onChange={(event) => send({ type: 'newSessionIn', path: event.target.value })}>
        {folder.roots.map((root) => (
          <option key={root.path} value={root.path} title={root.path}>
            In {root.name}
          </option>
        ))}
      </select>
    </div>
  )
}

/** The session's own mode, as dsh says: one the panel does not offer is drawn as such, in red, and not to be chosen. */
function ModeChoice({ state, send, newSession, ask }: { state: PanelState; send: Send; newSession: NewSession; ask: (mode: Mode) => void }) {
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
        else if (modeSwitchCost(state, chosen) !== undefined) ask(chosen)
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

/** The cost of a switch into or out of Plan mode, said before it happens, with the switch and a way back. */
function ModeCost({ to, cost, send, done }: { to: Mode; cost: string; send: Send; done: () => void }) {
  const go = useRef<HTMLButtonElement>(null)
  useEffect(() => go.current?.focus(), [])
  return (
    <div
      className="mode-cost notice warning"
      role="group"
      aria-label="Change the mode"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        done()
      }}
    >
      <span>{cost}</span>
      <button
        ref={go}
        type="button"
        className="link"
        onClick={() => {
          send({ type: 'setMode', mode: to })
          done()
        }}
      >
        Switch to {MODES[to].label}
      </button>
      <button type="button" className="link" onClick={done}>
        Keep the mode
      </button>
    </div>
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
  // Placed over the page, above the chip, not inside the message box's area, which scrolls and would cut it.
  const place = usePlaceAbove(open, button)
  return (
    <span className="server-chip">
      {server !== undefined ? (
        <button
          ref={button}
          type="button"
          className="chip-button"
          aria-expanded={open}
          aria-controls={open ? details : undefined}
          onClick={() => {
            // Opened: the server's status asked once, for what the Model section says now (the host asks only a
            // server that offers a status).
            if (!open) send({ type: 'action', action: 'serverMenu' })
            setOpen(!open)
          }}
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
          style={place}
          id={details}
          role="group"
          aria-label="The server"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            // This Esc closes the details: it is not the first of two that stop the turn.
            event.preventDefault()
            event.stopPropagation()
            close()
          }}
        >
          <div>
            <strong>{server.host}</strong>: {serverWords(server)}
          </div>
          {server.preset !== undefined ? <div>Running the preset {server.preset}</div> : null}
          {speedLine(server) !== undefined ? <div className="muted">{speedLine(server)}</div> : null}
          {server.models !== undefined ? <ModelSection choice={server.models} send={send} /> : null}
          {server.subagents !== undefined ? <div className="server-subagents">{server.subagents}</div> : null}
          {server.workflows !== undefined ? <div className="muted">{server.workflows}</div> : null}
          {server.rate !== undefined ? <div className="muted">{server.rate}</div> : null}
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
 * Where a menu opened from a chip goes: fixed over the page, its bottom just above the chip, as tall as the page lets
 * it be (it scrolls beyond that). Measured again when the page changes size, and when what is around the chip does
 * (the dock grows with a notice, a waiting message, a line under the chip), so that it stays above the chip.
 */
function usePlaceAbove(open: boolean, anchor: { readonly current: HTMLElement | null }): CSSProperties | undefined {
  const [place, setPlace] = useState<CSSProperties | undefined>(undefined)
  useLayoutEffect(() => {
    if (!open) return
    const measure = (): void => {
      const rect = anchor.current?.getBoundingClientRect()
      if (rect === undefined) return
      const bottom = Math.max(0, window.innerHeight - rect.top + 4)
      const left = Math.max(4, rect.left)
      setPlace({ position: 'fixed', bottom, left, maxHeight: Math.max(80, rect.top - 12), maxWidth: `min(320px, calc(100vw - ${left + 8}px))` })
    }
    measure()
    window.addEventListener('resize', measure)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    const dock = anchor.current?.closest('.dock')
    for (const element of [document.body, dock, anchor.current?.closest('.composer')]) if (element instanceof Element) observer?.observe(element)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [open, anchor])
  return open ? place : undefined
}

/**
 * The server's model (DESIGN-model-choice §2.2): what runs, what the other trades, and "Switch the server to …" where
 * this computer may. It is the server's model, for everyone: VS Code's own dialog says so before anything switches.
 */
function ModelSection({ choice, send }: { choice: ModelChoice; send: Send }) {
  const id = useId()
  return (
    <div className="server-models" role="group" aria-labelledby={`${id}-title`}>
      <strong id={`${id}-title`}>Model</strong>
      <ul>
        {choice.models.map((option, index) => (
          <li key={`${option.label}-${option.detail}`} className={option.running ? 'running' : undefined}>
            <div>
              <span aria-hidden="true">{option.running ? '● ' : '○ '}</span>
              <strong>{option.label}</strong> ({option.detail}) — {option.running ? 'running' : 'not running'}. <span className="muted">{option.about}</span>
            </div>
            {option.note !== undefined ? <div className="muted">{option.note}</div> : null}
            {option.switchTo !== undefined ? (
              <button
                type="button"
                className="secondary"
                disabled={!option.switchTo.enabled}
                aria-describedby={option.why === undefined ? undefined : `${id}-why-${index}`}
                onClick={() => {
                  if (option.switchTo !== undefined) send({ type: 'action', action: 'switchModel', target: option.switchTo.preset })
                }}
              >
                Switch the server to {option.label}…
              </button>
            ) : null}
            {option.why !== undefined ? (
              <div className="muted" id={`${id}-why-${index}`}>
                {option.why}
              </div>
            ) : null}
            {option.actions !== undefined && option.actions.length > 0 ? (
              <div className="actions">
                {option.actions.map((action) => (
                  <button key={action.id} type="button" className="link" onClick={() => send({ type: 'action', action: action.id, ...(action.target === undefined ? {} : { target: action.target }) })}>
                    {action.label}
                  </button>
                ))}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {choice.progress !== undefined ? (
        <div className="muted" role="status">
          {choice.progress}
        </div>
      ) : null}
    </div>
  )
}

/**
 * "Think before each step": off by default (faster), one click to turn on for a harder task. For a new session it is
 * chosen with its first message; for the open one, the host switches it between turns (while one runs the box is
 * disabled, and says why). The box shows what the host says: a click asks once, and asks nothing more until the
 * session's thinking has changed, the host has said why not, or THINKING_PENDING_MS have passed. The server reuses
 * nothing of the conversation across the switch: `ThinkingCost` says so beside it, until the session's thinking has
 * first changed.
 */
function ThinkingChoice({ state, send, newSession }: { state: PanelState; send: Send; newSession: NewSession }) {
  const conversation = state.conversation
  const [pending, setPending] = useState<boolean | undefined>(undefined)
  const why = useId()
  const thinking = conversation?.thinking
  const running = conversation?.running === true
  // Asked, and answered: the state changed, or something else did that says it will not (a turn began, a notice).
  useEffect(() => setPending(undefined), [thinking, conversation?.sessionId, running, state.notices])
  // Or nothing changed at all (the host failed the same way as before, and its notice is the same): asked long enough.
  useEffect(() => {
    if (pending === undefined) return
    const timer = setTimeout(() => setPending(undefined), THINKING_PENDING_MS)
    return () => clearTimeout(timer)
  }, [pending])
  useNoteSwitch(conversation?.sessionId, thinking)
  useSwitchRedraw()
  if (conversation === undefined) {
    return (
      <label className="thinking-choice" title="Slower: the model thinks before each step. For problems that need long reasoning.">
        <input type="checkbox" checked={newSession.thinking} onChange={(event) => newSession.setThinking(event.target.checked)} /> Think before each step
      </label>
    )
  }
  const costShown = thinkingCost(state) !== undefined
  const describedBy = [running ? why : undefined, costShown ? COST_ID : undefined].filter((id) => id !== undefined).join(' ')
  return (
    <>
      <label className="thinking-choice" title={running ? 'Thinking can be changed between turns.' : 'Slower: the model thinks before each step. For problems that need long reasoning.'}>
        <input
          type="checkbox"
          checked={conversation.thinking}
          disabled={running || !state.composer.enabled}
          aria-describedby={describedBy === '' ? undefined : describedBy}
          onChange={(event) => {
            if (pending !== undefined) return
            setPending(event.target.checked)
            send({ type: 'setThinking', on: event.target.checked })
          }}
        />{' '}
        Think before each step
      </label>
      {running ? (
        <span className="visually-hidden" id={why}>
          Thinking can be changed between turns.
        </span>
      ) : null}
    </>
  )
}

/** How long a click on the thinking switch waits for the host's state to change before another click asks again. */
export const THINKING_PENDING_MS = 2000

/** The cost line's id: there is one at a time. */
const COST_ID = 'fieldbook-thinking-cost'

/** Sessions whose thinking has changed while this page showed them: the cost line is said until then. */
const switchedSessions = new Set<string>()
const switchListeners = new Set<() => void>()

/** Notes a session whose thinking the page saw change: by the host's state, not by a click the host may not act on. */
function useNoteSwitch(sessionId: string | undefined, thinking: boolean | undefined): void {
  const seen = useRef<{ sessionId: string | undefined; thinking: boolean | undefined }>({ sessionId, thinking })
  useEffect(() => {
    const before = seen.current
    seen.current = { sessionId, thinking }
    if (sessionId === undefined || before.sessionId !== sessionId || before.thinking === thinking || switchedSessions.has(sessionId)) return
    switchedSessions.add(sessionId)
    for (const listener of [...switchListeners]) listener()
  }, [sessionId, thinking])
}

/**
 * "Turning thinking on makes the server read this conversation again: about 4 min." Said beside the choice until the
 * session's thinking first changes, and only once there is a conversation to read again.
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

/** Draws again when a session is noted as switched: the cost line, and what refers to it, go. */
function useSwitchRedraw(): void {
  const [, redraw] = useState(0)
  useEffect(() => {
    const listener = (): void => redraw((n) => n + 1)
    switchListeners.add(listener)
    return () => {
      switchListeners.delete(listener)
    }
  }, [])
}

function ThinkingCost({ state }: { state: PanelState }) {
  useSwitchRedraw()
  const cost = thinkingCost(state)
  return cost === undefined ? null : (
    <div className="muted thinking-cost" id={COST_ID}>
      {cost}
    </div>
  )
}

/** What the web search switch says, by where it stands. */
const WEB_WORDS: Readonly<Record<WebSearchView['state'], string>> = {
  ready: 'on',
  restart: 'on after a restart',
  'agent-off': 'off',
  'no-scope': 'on, not allowed',
}

/** What the open session has, in words: its tools were fixed when it began. */
const SESSION_WEB_WORDS: Readonly<Record<NonNullable<WebSearchView['session']>, string>> = {
  on: 'this session: web tools on',
  off: 'this session: no web tools',
  'not-loaded': 'this session: web tools not loaded',
}

/**
 * The globe: web search for new agent sessions in this folder (PLAN §3.4), on or off, and, beside it in words, what the
 * open session has. Turning it on only asks the host, which asks in VS Code's own dialog; off is at once.
 */
function WebSearchChoice({ view, send }: { view: WebSearchView; send: Send }) {
  const words = view.on ? `${WEB_WORDS[view.state]}${view.ask ? ', asks first' : ', without asking'}` : 'off'
  const leaves =
    "Each search's words leave this computer: your server sends them to public search engines, and a model misled by what it read can put that into a search, in every mode."
  const title = view.on
    ? `New agent sessions in this folder get your server's web search and page reader. ${leaves} ${view.ask ? 'Each search waits for your OK.' : 'Searches run without asking.'} Click to turn it off for new sessions.`
    : `New agent sessions in this folder get no web tools. ${leaves} Click to turn web search on: VS Code asks you first.`
  return (
    <span className="web-search">
      <button type="button" className={`chip-button web-choice${view.on ? ' on' : ''}`} aria-pressed={view.on} title={title} onClick={() => send({ type: 'setWebSearch', on: !view.on })}>
        <span aria-hidden="true">🌐 </span>
        Web search: {words}
      </button>
      {view.session !== undefined ? <span className={`web-session ${view.session}`}>{SESSION_WEB_WORDS[view.session]}</span> : null}
    </span>
  )
}

/**
 * "context 18%": how full the model's window is; its full words say how long a re-read would take. Beside it, between
 * turns, what can be done about a long session (PLAN §4.8): Compact now, Continue in a new session.
 */
function ContextMeter({ state, send }: { state: PanelState; send: Send }) {
  const context = state.conversation?.context
  const meter = contextMeter(context?.used, context?.window, state.server?.readsPerSecond)
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const options = useId()
  if (meter === undefined || context?.used === undefined || context.window === undefined) return null
  const offers = state.composer.meter
  const close = (): void => {
    setOpen(false)
    button.current?.focus()
  }
  const act = (action: 'compactNow' | 'continueNew'): void => {
    send({ type: 'action', action })
    close()
  }
  return (
    <span
      className="context-meter"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return
        // This Esc closes the options: it is not the first of two that stop the turn.
        event.preventDefault()
        event.stopPropagation()
        close()
      }}
    >
      <MeterValue context={{ used: context.used, window: context.window }} meter={meter} />
      {offers.compact || offers.continueNew ? (
        <button ref={button} type="button" className="chip-button meter-button" aria-expanded={open} aria-controls={open ? options : undefined} aria-label="What to do about the context" title="Compact now, or continue in a new session" onClick={() => setOpen(!open)}>
          ▾
        </button>
      ) : null}
      {open ? (
        <div className="context-options" id={options} role="group" aria-label="The context">
          <div>{meter.text}</div>
          {offers.continueNew ? (
            <button type="button" className="link" title="The agent writes a summary of this session, and a new session starts from it" onClick={() => act('continueNew')}>
              Continue in a new session
            </button>
          ) : null}
          {offers.compact ? (
            <button type="button" className="link" title="Summarise the conversation now: Fieldbook says what it costs first" onClick={() => act('compactNow')}>
              Compact now
            </button>
          ) : null}
          <button type="button" className="link" onClick={close}>
            Close
          </button>
        </div>
      ) : null}
    </span>
  )
}

function MeterValue({ context, meter }: { context: { readonly used: number; readonly window: number }; meter: { readonly percent: number; readonly text: string } }) {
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
