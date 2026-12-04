// The status line (PLAN §4.4) and what a screen reader is told (§4.13): the line says what is happening, always, while
// something is; the live regions announce a phase once when it begins, finished sentences of the answer being written
// (not every token, and not the history), an approval or a question once it waits, and a notice once.
import { useEffect, useRef, useState } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { Action, AgentView, Conversation, PanelNotice, PanelState, SiteQuestionView, StatusLine } from '../shared/model.ts'
import { approvalAnnouncement } from './items.tsx'
import { siteWords } from './sites.tsx'
import { clock, finishedSentences, statusLead, statusParts, statusWords } from './view.ts'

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
  const parts = statusParts(line.text)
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
          {parts.before}
          {parts.code === undefined ? null : (
            <code>
              <bdi>{parts.code}</bdi>
            </code>
          )}
          {parts.after}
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
 * The live regions, out of sight. The status line is announced once when its phase, its tone or its lead words change
 * (`statusLead`), not as its numbers move; the answer being written, a finished sentence at a time, after saying once
 * that the words are the agent's; an approval or a question, assertively, once it waits (whether or not this window
 * can answer it), and once more, in a sentence, when it becomes answerable here; a notice that is not an error (an
 * error is an alert of its own), once for each thing it says.
 */
export function Announcer({ state, escArmed, said }: { state: PanelState; escArmed: boolean; said?: Said }) {
  const status = state.status
  const statusKey = escArmed ? 'esc' : status === undefined ? '' : `${status.phase}|${status.tone}|${status.actions.map((action) => action.id).join(',')}|${statusLead(status.text)}`
  const [statusText, setStatusText] = useState('')
  const statusNow = escArmed ? 'Press Esc again to stop the turn.' : status === undefined ? '' : statusWords(status.text)
  const latest = useRef(statusNow)
  latest.current = statusNow
  // Only when the phase changes: the text's numbers move every second.
  useEffect(() => setStatusText(latest.current), [statusKey])
  const sentences = useSentences(state.conversation)
  const arrived = useArrivals(state.conversation, state.network)
  const noticed = useNotices(state.notices)
  return (
    <div className="visually-hidden">
      <div role="status" aria-live="polite" aria-atomic="true">
        {statusText}
      </div>
      <div aria-live="polite" aria-atomic="true">
        {sentences.text === '' ? null : <span key={sentences.count}>{sentences.text}</span>}
      </div>
      <div role="log" aria-label="Notices">
        {noticed.text === '' ? null : <span key={noticed.count}>{noticed.text}</span>}
        {said === undefined || said.text === '' ? null : <span key={`said:${said.count}`}>{said.text}</span>}
      </div>
      <div aria-live="assertive" aria-atomic="true">
        {arrived.text === '' ? null : <span key={arrived.count}>{arrived.text}</span>}
      </div>
    </div>
  )
}

/** What a live region says, and how many times it has been given something to say: each time is a new node. */
export interface Said {
  readonly text: string
  readonly count: number
}

/** Said before the first sentences of each answer: what follows is the agent's, not Fieldbook's. */
export const AGENT_WORDS = 'The agent writes: '

/**
 * Finished sentences of the answer being written, after what was already said. What the page did not see arrive is
 * not read: the history there when it first drew a session (or opened another), and older items loaded above it.
 * Only text after the last item already seen is new: an answer being written, or one that arrived whole.
 */
function useSentences(conversation: Conversation | undefined): Said {
  const memory = useRef<{ session: string | undefined; seen: Set<string>; said: Map<string, number>; introduced: Set<string> }>({ session: undefined, seen: new Set(), said: new Map(), introduced: new Set() })
  const [said, setSaid] = useState<Said>({ text: '', count: 0 })
  const items = conversation?.items
  const session = conversation?.sessionId
  useEffect(() => {
    if (items === undefined) return
    const known = memory.current
    if (known.session !== session) {
      // A first draw, of this page or of another session: nothing of it is read out, but what is still written.
      memory.current = {
        session,
        seen: new Set(items.map((item) => item.id)),
        said: new Map(items.flatMap((item) => (item.kind === 'text' ? [[item.id, item.text.length] as const] : []))),
        introduced: new Set(),
      }
      return
    }
    // Where what was already seen ends: an item new to the page before it was loaded from the history.
    let lastSeen = -1
    items.forEach((item, index) => {
      if (known.seen.has(item.id)) lastSeen = index
    })
    const parts: string[] = []
    items.forEach((item, index) => {
      const fresh = !known.seen.has(item.id)
      known.seen.add(item.id)
      if (item.kind !== 'text') return
      if (fresh && index < lastSeen) {
        known.said.set(item.id, item.text.length)
        return
      }
      const next = finishedSentences(item.text, known.said.get(item.id) ?? 0, !item.streaming)
      known.said.set(item.id, next.upTo)
      if (next.said === '') return
      parts.push(known.introduced.has(item.id) ? next.said : `${AGENT_WORDS}${next.said}`)
      known.introduced.add(item.id)
    })
    if (parts.length > 0) setSaid((before) => ({ text: parts.join(' '), count: before.count + 1 }))
  }, [items, session])
  return said
}

/**
 * "The agent wants to run a command outside the sandbox…": each card that waits for the person, once, and once more,
 * in a short sentence, if it could not be answered here then and can now (its call became known, or the request
 * reached this window). Several that arrive together are said together; each time is a new node, so that the same
 * words for a second card are said too.
 */
function useArrivals(conversation: Conversation | undefined, sites: readonly SiteQuestionView[]): Said {
  // Each card that waits, and whether it could be answered here when it was last said.
  const announced = useRef(new Map<string, boolean>())
  const [said, setSaid] = useState<Said>({ text: '', count: 0 })
  const items = conversation?.items
  // The network proxy's cards, each once while it shows, by its question.
  const sitesSaid = useRef(new Set<string>())
  useEffect(() => {
    const words: string[] = []
    const showing = new Set(sites.map((site) => site.id))
    for (const site of sites) {
      if (sitesSaid.current.has(site.id)) continue
      sitesSaid.current.add(site.id)
      const said = siteWords(site)
      words.push(`${said.title} ${said.line} The card is above the message box.`)
    }
    for (const id of [...sitesSaid.current]) if (!showing.has(id)) sitesSaid.current.delete(id)
    if (words.length > 0) setSaid((before) => ({ text: words.join(' '), count: before.count + 1 }))
  }, [sites])
  useEffect(() => {
    if (items === undefined) return
    const words: string[] = []
    for (const item of items) {
      if ((item.kind !== 'approval' && item.kind !== 'question') || item.state !== 'waiting') continue
      const answerable = item.answerable && (item.kind === 'question' || item.callKnown)
      const before = announced.current.get(item.id)
      announced.current.set(item.id, answerable)
      if (before === undefined) {
        if (item.kind === 'approval') words.push(item.callKnown ? approvalAnnouncement(item) : 'The agent asks for your OK. Fieldbook has not seen the call yet.')
        else words.push(`The agent asks you ${item.questions.length === 1 ? 'a question' : `${item.questions.length} questions`}. The card is in the conversation.`)
      } else if (!before && answerable) words.push(item.kind === 'approval' ? 'The card can be answered here now.' : 'The questions can be answered here now.')
    }
    if (words.length > 0) setSaid((before) => ({ text: words.join(' '), count: before.count + 1 }))
  }, [items])
  return said
}

/** The panel's notices that are not errors (an error is an alert of its own), each once while it shows what it says: "Another session in this folder is waiting for your OK." */
function useNotices(notices: readonly PanelNotice[]): Said {
  // By what each says: a notice whose words change under the same id is said again.
  const announced = useRef(new Set<string>())
  const [said, setSaid] = useState<Said>({ text: '', count: 0 })
  useEffect(() => {
    const words: string[] = []
    const showing = new Set(notices.map((notice) => `${notice.id}\u0000${notice.text}`))
    for (const notice of notices) {
      const key = `${notice.id}\u0000${notice.text}`
      if (notice.tone === 'error' || announced.current.has(key)) continue
      announced.current.add(key)
      words.push(notice.text)
    }
    // A notice that went away is said again if it comes back.
    for (const key of [...announced.current]) if (!showing.has(key)) announced.current.delete(key)
    if (words.length > 0) setSaid((before) => ({ text: words.join(' '), count: before.count + 1 }))
  }, [notices])
  return said
}
