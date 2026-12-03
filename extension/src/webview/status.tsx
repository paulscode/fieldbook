// The status line (PLAN §4.4) and what a screen reader is told (§4.13): the line says what is happening, always, while
// something is; the live regions announce a phase once when it begins, finished sentences of the answer (not every
// token), and an approval or a question as it arrives.
import { useEffect, useRef, useState } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { Action, AgentView, Conversation, PanelState, StatusLine } from '../shared/model.ts'
import { approvalAnnouncement } from './items.tsx'
import { clock, finishedSentences } from './view.ts'

type Send = (intent: Intent) => void

export function actionIntent(action: Action): Intent {
  return { type: 'action', action: action.id, ...(action.target === undefined ? {} : { target: action.target }) }
}

/** The clock runs here, so the host need not send a patch every second for it. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

const TONE_MARKS: Readonly<Record<StatusLine['tone'], string>> = { info: '', warning: '⚠', error: '✕' }

/** What the panel says while the agent is not connected yet, and the host has no status line of its own. */
function agentLine(agent: AgentView): string | undefined {
  if (agent.state === 'starting') return 'Starting the agent…'
  if (agent.state === 'reconnecting') return 'Connecting to the agent again…'
  return undefined
}

/**
 * "Reading the prompt: about 3,300 of 12,200 tokens · about 45 s left · 0:18", with its bar, its buttons and, after a
 * long wait, a second line. `escArmed`: Esc was pressed once while a turn runs, and the line says how to stop.
 */
export function Status({ line, agent, send, escArmed }: { line: StatusLine | undefined; agent: AgentView; send: Send; escArmed: boolean }) {
  const now = useNow(line?.since !== undefined)
  if (escArmed) {
    return (
      <div className="status warning">
        <div className="status-text">
          <span className="tone-mark" aria-hidden="true">
            ⚠
          </span>
          Press Esc again to stop the turn.
        </div>
      </div>
    )
  }
  if (line === undefined) {
    const waiting = agentLine(agent)
    return waiting === undefined ? null : (
      <div className="status info">
        <div className="status-text">{waiting}</div>
      </div>
    )
  }
  const elapsed = line.since === undefined ? '' : ` · ${clock(now - line.since)}`
  const progress = line.progress !== undefined && line.progress.total > 0 ? line.progress : undefined
  return (
    <div className={`status ${line.tone}`}>
      <div className="status-text">
        {TONE_MARKS[line.tone] !== '' ? (
          <span className="tone-mark" aria-hidden="true">
            {TONE_MARKS[line.tone]}
          </span>
        ) : null}
        <span>
          {line.text}
          <span className="status-clock">{elapsed}</span>
        </span>
        {line.actions.map((action) => (
          <button key={`${action.id}:${action.target ?? ''}`} type="button" className="link" onClick={() => send(actionIntent(action))}>
            {action.label}
          </button>
        ))}
      </div>
      {progress !== undefined ? <Bar done={progress.done} total={progress.total} /> : null}
      {line.note !== undefined ? <div className="muted status-note">{line.note}</div> : null}
    </div>
  )
}

/** A bar that never pulses: it shows how much, and nothing moves on its own. */
function Bar({ done, total }: { done: number; total: number }) {
  const value = Math.max(0, Math.min(done, total))
  const percent = Math.round((value / total) * 100)
  return (
    <div className="bar" role="progressbar" aria-label="How much of the prompt the server has read" aria-valuemin={0} aria-valuemax={total} aria-valuenow={value} aria-valuetext={`${percent}%`}>
      <div className="bar-done" style={{ width: `${percent}%` }} />
    </div>
  )
}

/**
 * The live regions, out of sight. The status line is announced once when its phase (or its tone) changes, not as its
 * numbers move; the answer, a finished sentence at a time; an approval or a question, as it arrives, assertively.
 */
export function Announcer({ state, escArmed }: { state: PanelState; escArmed: boolean }) {
  const status = state.status
  const statusKey = escArmed ? 'esc' : status === undefined ? '' : `${status.phase}|${status.tone}|${status.actions.map((action) => action.id).join(',')}`
  const [statusText, setStatusText] = useState('')
  const statusNow = escArmed ? 'Press Esc again to stop the turn.' : (status?.text ?? '')
  const latest = useRef(statusNow)
  latest.current = statusNow
  // Only when the phase changes: the text's numbers move every second.
  useEffect(() => setStatusText(latest.current), [statusKey])
  const sentences = useSentences(state.conversation)
  const arrived = useArrivals(state.conversation)
  return (
    <div className="visually-hidden">
      <div role="status" aria-live="polite" aria-atomic="true">
        {statusText}
      </div>
      <div aria-live="polite" aria-atomic="true">
        {sentences}
      </div>
      <div aria-live="assertive" aria-atomic="true">
        {arrived}
      </div>
    </div>
  )
}

/** Finished sentences of the answer being written, after what was already said. Text there before the page was is not read. */
function useSentences(conversation: Conversation | undefined): string {
  const said = useRef(new Map<string, number>())
  const seen = useRef(false)
  const [text, setText] = useState('')
  const items = conversation?.items
  useEffect(() => {
    if (items === undefined) return
    const first = !seen.current
    seen.current = true
    const parts: string[] = []
    for (const item of items) {
      if (item.kind !== 'text') continue
      const from = said.current.get(item.id)
      if (from === undefined && (first || !item.streaming)) {
        // Already there when the page drew it (or arrived whole): its sentences are not read out one by one.
        said.current.set(item.id, first ? item.text.length : 0)
        if (first) continue
      }
      const next = finishedSentences(item.text, said.current.get(item.id) ?? 0, !item.streaming)
      said.current.set(item.id, next.upTo)
      if (next.said !== '') parts.push(next.said)
    }
    if (parts.length > 0) setText(parts.join(' '))
  }, [items])
  return text
}

/** "The agent wants to run a command outside the sandbox…": a card that waits for the person, once, as it arrives. */
function useArrivals(conversation: Conversation | undefined): string {
  const announced = useRef(new Set<string>())
  const [text, setText] = useState('')
  const items = conversation?.items
  useEffect(() => {
    if (items === undefined) return
    for (const item of items) {
      if ((item.kind !== 'approval' && item.kind !== 'question') || item.state !== 'waiting' || announced.current.has(item.id)) continue
      announced.current.add(item.id)
      if (item.kind === 'approval') setText(item.callKnown ? approvalAnnouncement(item) : 'The agent asks for your OK. Fieldbook has not seen the call yet.')
      else setText(`The agent asks you ${item.questions.length === 1 ? 'a question' : `${item.questions.length} questions`}. The card is in the conversation.`)
    }
  }, [items])
  return text
}
