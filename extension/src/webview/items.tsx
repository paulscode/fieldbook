// The conversation's items, one component each (PLAN §4.2, §4.5). Every card is drawn from the host's item alone;
// what a button does is an intent the host checks.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { Intent } from '../shared/bridge.ts'
import { isCommandTool } from '../shared/model.ts'
import type { ApprovalItem, ContextChip, FileDiff, Item, NoticeItem, PanelSettings, PlanDecision, PlanItem, ProposedChange, QuestionItem, SummaryItem, TextItem, ThinkingItem, Todo, ToolItem, TurnChanges, UserItem } from '../shared/model.ts'
import { changedText, count, duration, turnFigures } from '../shared/summary.ts'
import { showControls } from '../shared/text.ts'
import { Markdown } from './Markdown.tsx'
import { baseName, exploredTitle, lineDiff } from './view.ts'
import type { Row } from './view.ts'

type Send = (intent: Intent) => void

/** What some cards say or offer beyond their item: what the conversation around them is. */
export interface CardContext {
  /** The open session. */
  readonly sessionId: string | undefined
  /** A turn runs. */
  readonly running: boolean
  /** How long the server would take to read this conversation again ("1 min"), when it can be said. */
  readonly reread: string | undefined
  /** A branch can be made from the end of a turn. */
  readonly branch: boolean
  /** What a turn changed in the folder, from the agent's checkpoints, when they say. */
  readonly changes?: (turn: number) => TurnChanges | undefined
}

const NO_CONTEXT: CardContext = { sessionId: undefined, running: false, reread: undefined, branch: false }

/** `folder` is the session's folder: a command that runs elsewhere says where. */
export function ItemView({ item, send, settings, folder, context = NO_CONTEXT }: { item: Item; send: Send; settings: PanelSettings; folder: string | undefined; context?: CardContext }) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} />
    case 'thinking':
      return settings.showThinking === 'hidden' ? null : <Thinking item={item} open={settings.showThinking === 'open'} />
    case 'text':
      return <Answer item={item} send={send} />
    case 'tool':
      return <ToolCard item={item} folder={folder} send={send} context={context} />
    case 'approval':
      return <ApprovalCard item={item} send={send} />
    case 'notice':
      return <Notice item={item} />
    case 'summary':
      return <Summary item={item} send={send} context={context} />
    case 'question':
      return <QuestionCard item={item} send={send} />
    case 'plan':
      return <PlanCard item={item} send={send} context={context} />
  }
}

/** A row of the conversation: one item, or reads and searches drawn as one line. */
export function RowView({ row, send, settings, folder, context = NO_CONTEXT }: { row: Row; send: Send; settings: PanelSettings; folder: string | undefined; context?: CardContext }) {
  if (row.kind === 'item') return <ItemView item={row.item} send={send} settings={settings} folder={folder} context={context} />
  return <Explored row={row} send={send} settings={settings} folder={folder} />
}

/** What a row is, for a screen reader moving through the conversation. */
export function rowLabel(row: Row): string {
  if (row.kind === 'explored') return exploredTitle(row.tools)
  const item = row.item
  switch (item.kind) {
    case 'user':
      return `You, ${timeOfDay(item.time)}`
    case 'thinking':
      return 'Thinking'
    case 'text':
      return "The agent's answer"
    case 'tool':
      return item.title
    case 'approval':
      return approvalHeading(item)
    case 'question':
      return 'The agent asks'
    case 'plan':
      return item.title === undefined ? "The agent's plan" : `The agent's plan: ${item.title}`
    case 'notice':
      return item.text
    case 'summary':
      return 'The turn ended'
  }
}

/** The id of an item's element in the page, for scrolling to it. */
export function itemElementId(id: string): string {
  return `fieldbook-item-${id}`
}

export function chipLabel(chip: ContextChip): string {
  switch (chip.kind) {
    case 'image':
      return chip.name
    case 'file':
      return baseName(chip.path)
    case 'selection': {
      const name = baseName(chip.path)
      return chip.lines.start === chip.lines.end ? `${name} ${chip.lines.start}` : `${name} ${chip.lines.start}–${chip.lines.end}`
    }
    case 'problems':
      return chip.path === undefined ? 'Problems' : chip.line === undefined ? `Problems: ${baseName(chip.path)}` : `Problem: ${baseName(chip.path)} ${chip.line}`
    case 'changes':
      return 'Changes'
  }
}

/** What a chip is, in full: for its tooltip and for a screen reader. */
export function chipDescription(chip: ContextChip): string {
  switch (chip.kind) {
    case 'image':
      return `The picture ${chip.name}`
    case 'file':
      return `The file ${chip.path}`
    case 'selection':
      return chip.lines.start === chip.lines.end ? `Line ${chip.lines.start} of ${chip.path}` : `Lines ${chip.lines.start} to ${chip.lines.end} of ${chip.path}`
    case 'problems':
      return chip.path === undefined ? 'The problems VS Code reports in this folder' : chip.line === undefined ? `The problems VS Code reports in ${chip.path}` : `The problem VS Code reports at line ${chip.line} of ${chip.path}, with the lines around it`
    case 'changes':
      return 'The uncommitted changes in this folder'
  }
}

/** 14:02, in the person's own way of writing a time. */
export function timeOfDay(time: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(time))
}

function UserMessage({ item }: { item: UserItem }) {
  return (
    <div className="user">
      <div className="who">
        <span>You{item.steered ? ', into the running turn' : ''}</span>
        <time className="muted" dateTime={new Date(item.time).toISOString()}>
          {timeOfDay(item.time)}
        </time>
      </div>
      <div className="user-text">{item.text}</div>
      {item.chips.length > 0 ? (
        <ul className="chips" aria-label="Sent with it">
          {item.chips.map((chip, index) => (
            <li key={index} className="chip" title={chipDescription(chip)}>
              {chipLabel(chip)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** Folded to "Thought for 14 s"; while it is written, shown live in a dimmer style, so a long think is never a frozen panel. */
function Thinking({ item, open }: { item: ThinkingItem; open: boolean }) {
  if (item.streaming) {
    return (
      <div className="thinking live">
        <div className="thinking-label">Thinking…</div>
        <div className="thinking-text">{item.text}</div>
      </div>
    )
  }
  const seconds = item.durationMs === undefined ? undefined : Math.max(1, Math.round(item.durationMs / 1000))
  return (
    <details className="thinking" open={open}>
      <summary>{seconds === undefined ? 'Thought' : `Thought for ${seconds} s`}</summary>
      <div className="thinking-text">{item.text}</div>
    </details>
  )
}

function Answer({ item, send }: { item: TextItem; send: Send }) {
  return (
    <div className={item.streaming ? 'answer live' : 'answer'}>
      <Markdown text={item.text} send={send} />
      {item.interrupted ? <div className="muted">Stopped here.</div> : null}
    </div>
  )
}

// --- Tool calls ---

const STATE_WORDS: Readonly<Record<ToolItem['state'], string>> = { preparing: 'preparing', running: 'running', done: 'done', failed: 'failed', cancelled: 'stopped' }

/** "failed · 9 s", "+6 −2", "passed · 8 s": what a tool line says after its title. */
export function toolFacts(item: ToolItem): string {
  const detail = item.detail
  const facts: string[] = []
  if (detail.tool === 'command' && detail.background) facts.push('in the background')
  if (detail.tool === 'command' && detail.exitCode !== undefined && detail.exitCode !== 0) facts.push(`exit ${detail.exitCode}`)
  if (detail.tool === 'edit' && item.state === 'done') facts.push(detail.created ? `new file, ${count(detail.added)} lines` : `+${detail.added} −${detail.removed}`)
  if (detail.tool === 'search' && detail.found !== undefined) facts.push(`${count(detail.found)} found`)
  if (detail.tool === 'todo') {
    const done = detail.todos.filter((todo) => todo.status === 'completed').length
    facts.push(`${done} of ${detail.todos.length} done`)
  }
  if (item.errorCode !== undefined) facts.push(item.errorCode)
  facts.push(detail.tool === 'command' && item.state === 'done' ? 'passed' : STATE_WORDS[item.state])
  if (item.endedAt !== undefined) facts.push(duration(Math.max(0, item.endedAt - item.time)))
  return facts.join(' · ')
}

/** The file a tool card can open in the editor (the host opens it only inside the folder), with its lines. */
function fileOf(item: ToolItem): { path: string; line?: number; endLine?: number } | undefined {
  const detail = item.detail
  if (detail.tool === 'edit') return { path: detail.path }
  if (detail.tool === 'read') return detail.lines === undefined ? { path: detail.path } : { path: detail.path, line: detail.lines.start, endLine: detail.lines.end }
  return undefined
}

/** One line until opened: a command opens to its output, an edit to what it changed, a read to what it read. */
function ToolCard({ item, folder, send, context = NO_CONTEXT }: { item: ToolItem; folder: string | undefined; send: Send; context?: CardContext }) {
  const [open, setOpen] = useState(item.following)
  const body = useId()
  // "Show output": the card opens on what the command writes.
  useEffect(() => {
    if (item.following) setOpen(true)
  }, [item.following])
  const detail = item.detail
  // A file change that has not run yet (it may wait for an approval) shows what it asks to change.
  const proposed = detail.tool === 'edit' && item.state !== 'done' && item.state !== 'failed' ? detail.proposed : undefined
  const diffs = detail.tool === 'edit' ? detail.diffs : []
  const file = fileOf(item)
  const more = item.output !== undefined || proposed !== undefined || diffs.length > 0 || file !== undefined || (detail.tool === 'todo' && detail.todos.length > 0) || (detail.tool === 'other' && detail.arguments !== '') || (detail.tool === 'command' && detail.description !== undefined)
  const facts = toolFacts(item)
  const line = (
    <>
      <span className="tool-title">{item.title}</span>
      <span className="tool-facts">{facts}</span>
    </>
  )
  return (
    <div className={`tool ${item.state}`}>
      {more ? (
        <button type="button" className="tool-line" aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => setOpen(!open)}>
          <span className="disclosure" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          {line}
        </button>
      ) : (
        <div className="tool-line">
          <span className="disclosure" aria-hidden="true" />
          {line}
        </div>
      )}
      {detail.tool === 'edit' && item.state === 'done' && item.turn !== undefined && context.changes?.(item.turn)?.state === 'done' ? (
        <button type="button" className="link tool-diff" title="This file before the turn, and as it is now" onClick={() => send({ type: 'diffEdit', id: item.id })}>
          Diff
        </button>
      ) : null}
      {detail.tool === 'command' && detail.runsIn !== undefined && detail.runsIn !== folder ? (
        <div className={detail.outsideFolder ? 'tool-where warning' : 'tool-where'}>
          In <bdi>{showControls(detail.runsIn)}</bdi>
          {detail.outsideFolder ? ": outside this session's folder" : ''}
        </div>
      ) : null}
      {open ? (
        <div className="tool-body" id={body}>
          {detail.tool === 'command' && detail.description !== undefined ? (
            <div className="muted">
              <bdi>{showControls(detail.description)}</bdi>
            </div>
          ) : null}
          {file !== undefined ? (
            <button type="button" className="link" onClick={() => send({ type: 'openFile', ...file })}>
              Open <bdi>{showControls(baseName(file.path))}</bdi>
              {file.line === undefined ? '' : file.endLine === undefined || file.endLine === file.line ? ` at line ${file.line}` : `, lines ${file.line}–${file.endLine}`}
            </button>
          ) : null}
          {detail.tool === 'todo' ? <TodoList todos={detail.todos} /> : null}
          {detail.tool === 'other' && detail.arguments !== '' ? (
            <pre className="tool-output" role="group" tabIndex={0} aria-label="What the model asked for">
              {detail.arguments}
            </pre>
          ) : null}
          {detail.tool === 'web' ? (
            <div className="muted web-note">From the web, through your server: the model reads this as it reads a file. A page can say anything, including things written to steer the agent.</div>
          ) : null}
          {proposed !== undefined ? <ChangeView change={proposed} /> : null}
          {diffs.map((diff, index) => (
            <DiffView key={index} diff={diff} />
          ))}
          {item.output !== undefined ? (
            <pre className="tool-output" role="group" tabIndex={0} aria-label={item.state === 'failed' ? 'Why it failed' : 'Its output'}>
              {item.outputTruncated ? '…\n' : ''}
              {item.output}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Reads and searches that came one after another: one line, "Explored 8 files", that opens to each. */
function Explored({ row, send, settings, folder }: { row: Extract<Row, { kind: 'explored' }>; send: Send; settings: PanelSettings; folder: string | undefined }) {
  const [open, setOpen] = useState(false)
  const body = useId()
  const running = row.tools.some((tool) => tool.state === 'running' || tool.state === 'preparing')
  const failed = row.tools.filter((tool) => tool.state === 'failed').length
  const facts = [running ? 'running' : 'done', ...(failed > 0 ? [`${failed} failed`] : [])].join(' · ')
  return (
    <div className="tool explored">
      <button type="button" className="tool-line" aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => setOpen(!open)}>
        <span className="disclosure" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="tool-title">{exploredTitle(row.tools)}</span>
        <span className="tool-facts">{facts}</span>
      </button>
      {open ? (
        <div className="tool-body explored-body" id={body}>
          {row.items.map((item) => (
            <ItemView key={item.id} item={item} send={send} settings={settings} folder={folder} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** A change a file tool made, line by line: removed lines marked −, added ones +, as well as coloured. */
function DiffView({ diff }: { diff: FileDiff }) {
  const lines = lineDiff(diff.oldText, diff.newText)
  return (
    <figure className="diff">
      <figcaption className="muted">
        <bdi>{showControls(diff.path)}</bdi>
      </figcaption>
      <pre role="group" tabIndex={0} aria-label={`What changed in ${showControls(baseName(diff.path))}`}>
        {lines.map((line, index) => (
          <span key={index} className={`diff-line ${line.op}`}>
            <span className="diff-mark" aria-hidden="true">
              {line.op === 'added' ? '+' : line.op === 'removed' ? '−' : ' '}
            </span>
            {line.op === 'same' ? null : <span className="visually-hidden">{line.op === 'added' ? 'added: ' : 'removed: '}</span>}
            {line.text}
            {'\n'}
          </span>
        ))}
      </pre>
    </figure>
  )
}

const TODO_MARKS: Readonly<Record<string, string>> = { completed: '✓', in_progress: '◐', pending: '○' }
const TODO_WORDS: Readonly<Record<string, string>> = { completed: 'done', in_progress: 'in progress', pending: 'to do' }

/**
 * Whether an element's content is taller than the element (it scrolls): such an area is put in the Tab order, named,
 * so that the keyboard can scroll it too. Looked at again whenever it or what it holds changes size.
 */
export function useOverflowing(element: RefObject<HTMLElement | null>): boolean {
  const [overflowing, setOverflowing] = useState(false)
  useEffect(() => {
    const target = element.current
    if (target === null) return
    const look = (): void => setOverflowing(target.scrollHeight > target.clientHeight + 1)
    look()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(look)
    observer.observe(target)
    for (const child of target.children) observer.observe(child)
    return () => observer.disconnect()
  }, [element])
  return overflowing
}

/** The agent's to-do list: ✓ done, ◐ in progress, ○ to do. */
export function TodoList({ todos, label }: { todos: readonly Todo[]; label?: string }) {
  // In the dock, the list scrolls on its own when the dock is crowded: the keyboard can scroll it then.
  const list = useRef<HTMLUListElement>(null)
  const overflowing = useOverflowing(list)
  return (
    <ul ref={list} className="todos" aria-label={label} tabIndex={overflowing ? 0 : undefined}>
      {todos.map((todo, index) => (
        <li key={index} className={`todo ${todo.status}`}>
          <span className="todo-mark" aria-hidden="true">
            {TODO_MARKS[todo.status] ?? '·'}
          </span>
          <span>
            <bdi>{showControls(todo.content)}</bdi>
          </span>
          <span className="visually-hidden">, {TODO_WORDS[todo.status] ?? todo.status}</span>
        </li>
      ))}
    </ul>
  )
}

// --- What waits for the person ---

function approvalHeading(item: ApprovalItem): string {
  const command = isCommandTool(item.toolName)
  if (item.toolName.endsWith('__web_search')) return 'The agent asks to search the web'
  if (item.toolName.endsWith('__open_page')) return 'The agent asks to open a web page'
  if (item.toolName.startsWith('mcp__') || item.toolName.endsWith('_mcp_resource') || item.toolName.endsWith('_mcp_resources') || item.toolName.endsWith('_mcp_resource_templates')) return `The agent asks to use ${item.toolName} on your server`
  return item.fullAccess
    ? command
      ? 'The agent wants to run a command outside the sandbox'
      : 'The agent wants to change a file outside the sandbox'
    : item.change !== undefined
      ? `The agent asks to ${item.change.kind === 'write' ? 'write' : 'change'} a file`
      : `The agent asks to use ${item.toolName}`
}

/** What an approval is about, in one sentence: for the live region that announces a card as it arrives. */
export function approvalAnnouncement(item: ApprovalItem): string {
  return `${approvalHeading(item)}. The card is in the conversation; nothing runs until you answer.`
}

/** A card's buttons do nothing for this long after they appear: a click meant for what was there is not an answer. */
export const ARM_MS = 600

/**
 * After a first answer is sent, the card's buttons and keys do nothing more until the host changes the card, or for
 * this long: a double click, or a key held down, is one answer. (The host keeps it to one of VS Code's dialogs as
 * well.) Once it has passed with the card unchanged (its dialog cancelled, say), the card can be answered again.
 */
export const LATCH_MS = 2000

/**
 * Whether a card can be answered now: `ready` (the host says it can be) for ARM_MS without a change to `what` it shows.
 * Counted from when the card becomes answerable here, not from when it appeared: a card that waited for its call, or
 * for another window, arms only once its buttons are there.
 */
export function useArmed(ready: boolean, what: string): boolean {
  const [armed, setArmed] = useState<string | undefined>(undefined)
  const key = ready ? what : undefined
  useEffect(() => {
    setArmed(undefined)
    if (key === undefined) return
    const timer = setTimeout(() => setArmed(key), ARM_MS)
    return () => clearTimeout(timer)
  }, [key])
  return key !== undefined && armed === key
}

/** One answer per gesture: `once(send)` sends, then nothing more until `item` changes or LATCH_MS has passed. */
export function useLatch(item: object): (send: () => void) => void {
  const sent = useRef<{ item: object; at: number } | undefined>(undefined)
  return (send) => {
    const last = sent.current
    if (last !== undefined && last.item === item && Date.now() - last.at < LATCH_MS) return
    sent.current = { item, at: Date.now() }
    send()
  }
}

/**
 * When a card stops waiting while the focus is on one of its controls (they go, or are disabled), the focus goes to the
 * card itself rather than to nowhere: the keyboard stays where it was, and Esc and Tab go on from there.
 */
function useFocusKept(card: RefObject<HTMLElement | null>, waiting: boolean): void {
  // Read before React takes the controls away: whether the focus was in the card.
  const held = useRef(false)
  if (card.current !== null) held.current = card.current.contains(document.activeElement) && document.activeElement !== card.current
  useLayoutEffect(() => {
    if (waiting || !held.current) return
    const active = document.activeElement
    if (active === null || active === document.body || (card.current?.contains(active) === true && active.matches(':disabled'))) card.current?.focus()
  }, [waiting, card])
}

/**
 * The letter of an approval's key (Alt+A, Alt+D): by the character typed, so that AZERTY's Alt+Q is not Alt+A; by the
 * key's place only when what it typed is not a plain Latin letter (macOS's Alt+A types å).
 */
export function approvalKey(event: { readonly key: string; readonly code: string }): 'a' | 'd' | undefined {
  const typed = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : event.code === 'KeyA' ? 'a' : event.code === 'KeyD' ? 'd' : undefined
  return typed === 'a' || typed === 'd' ? typed : undefined
}

/**
 * The approval card (PLAN §4.5): the call as the model wrote it (a command line with every character outside printable
 * ASCII as its code point and every line break marked, or a file and the change asked for), where it runs, Fieldbook's
 * warnings (the files this session changed that the command runs), and after them the agent's reason, framed as its
 * own words. What a command then runs (a project's scripts) the card names where it can, never in full. Neither
 * button takes the focus when the card appears; a click in the first moments its buttons are there does nothing, nor
 * one in the first moments after what it shows changed (`useArmed`); a double click or a held key sends one answer
 * (`useLatch`); and the message box's Enter never answers it: its keys (Alt+A, Alt+D) work only with the focus inside
 * the card. Allow once, for a call that leaves the sandbox or changes a protected file, only asks for VS Code's own
 * dialog. "Always allow this file…" is drawn only where the host offers a rule (a file tool's change to one file of the
 * folder, in Ask before edits: never a command), and only asks for VS Code's own dialog, where the rule is made.
 */
function ApprovalCard({ item, send }: { item: ApprovalItem; send: Send }) {
  const headingId = useId()
  const card = useRef<HTMLDivElement>(null)
  const command = isCommandTool(item.toolName)
  const heading = approvalHeading(item)
  const answered =
    item.state === 'allowed'
      ? item.byRule === true
        ? 'Allowed by your rule.'
        : item.byFolder === true
          ? 'Allowed without asking, as this folder chose.'
          : 'Allowed once.'
      : item.state === 'denied'
        ? 'Denied.'
        : item.state === 'gone'
          ? 'No longer needed: the turn ended first.'
          : undefined
  // Answerable only as the host says: it got the request and knows the call.
  const canAnswer = answered === undefined && item.callKnown && item.answerable
  const armed = useArmed(canAnswer, JSON.stringify([item.subjectShown, item.runsIn, item.path, item.realPath, item.outsideFolder, item.fullAccess, item.change, item.confirmation, item.changedFilesItRuns]))
  const once = useLatch(item)
  useFocusKept(card, canAnswer)
  const answer = (decision: 'allow-once' | 'deny'): void => {
    if (!armed || !canAnswer) return
    once(() => send({ type: 'answerApproval', id: item.id, decision }))
  }
  // "Always allow this file…" only asks the host for VS Code's own dialog, where the person makes the rule.
  const alwaysAllow = (): void => {
    if (!armed || !canAnswer || item.ruleOffered !== true) return
    once(() => send({ type: 'alwaysAllow', id: item.id }))
  }
  const onKey = (event: KeyboardEvent<HTMLElement>): void => {
    if (!event.altKey || event.ctrlKey || event.metaKey || !canAnswer) return
    const key = approvalKey(event)
    if (key === undefined) return
    event.preventDefault()
    if (event.repeat) return
    answer(key === 'a' ? 'allow-once' : 'deny')
  }
  const where = (path: string, label: string) => (
    <div className="approval-where">
      {label} <bdi>{showControls(path)}</bdi>
      {item.realPath !== undefined ? (
        <>
          {' '}
          (really <bdi>{showControls(item.realPath)}</bdi>)
        </>
      ) : null}
    </div>
  )
  return (
    <div role="group" ref={card} tabIndex={-1} id={itemElementId(item.id)} className={`approval ${item.state}${item.fullAccess ? ' full-access' : ''}`} aria-labelledby={headingId} onKeyDown={onKey}>
      <h3 className="approval-heading" id={headingId}>
        {heading}
      </h3>
      {item.fullAccess ? <div className="approval-warning">⚠ With full access: the network, and every file you can change</div> : null}
      {item.subjectLines > 1 ? (
        <div className="approval-lines">
          {command ? 'The command' : 'It'} has {item.subjectLines} lines:
        </div>
      ) : null}
      {/* Its own scroll, so that a long command cannot push the card's heading, or its buttons, out of view. */}
      <pre className="approval-subject" role="group" tabIndex={0} aria-label={command ? 'The command' : 'What it changes'}>
        {command ? `$ ${item.subjectShown}` : item.subjectShown}
      </pre>
      {item.runsIn !== undefined ? where(item.runsIn, 'In') : null}
      {item.path !== undefined && (item.path !== item.subject || item.realPath !== undefined) ? where(item.path, 'The file') : null}
      {item.outsideFolder ? <div className="approval-warning">⚠ {command ? 'It runs' : 'The file is'} outside this session's folder</div> : null}
      {item.pathUnclear === true ? (
        <div className="approval-warning">⚠ Its path has ".." in it, or starts with ~: the system works out where it lands, through any link on the way, and that may not be the file named here</div>
      ) : null}
      {/^mcp__/.test(item.toolName) ? <div className="approval-where">What it sends leaves this computer: your server passes it to a public search engine or the page's site.</div> : null}
      {item.background ? <div className="approval-where">It keeps running in the background once allowed.</div> : null}
      {item.change !== undefined ? <ChangeView change={item.change} /> : null}
      {item.changedFilesItRuns.map((path) => (
        <div key={path} className="approval-changed">
          ⚠ This session changed <bdi>{path}</bdi>, which this command runs
        </div>
      ))}
      {item.guardReason !== undefined ? <div className="approval-warning">⚠ Fieldbook's guard: {item.guardReason}</div> : null}
      {/* The agent's own words come after everything Fieldbook says, framed as the agent's: they can say anything. */}
      {item.reason !== undefined ? (
        <figure className="approval-reason">
          <figcaption className="muted">The agent's reason, in its own words (Fieldbook has not checked it):</figcaption>
          <blockquote>
            <bdi>{item.reason}</bdi>
          </blockquote>
        </figure>
      ) : null}
      {answered !== undefined ? (
        <div className="approval-answered">{answered}</div>
      ) : !item.callKnown ? (
        <div className="approval-unknown">Fieldbook has not seen the call this is about yet, so what it would run is not known: it can be answered once it has.</div>
      ) : item.answerable ? (
        <>
          <div className="approval-actions">
            <button
              type="button"
              aria-keyshortcuts="Alt+A"
              title={item.confirmation === undefined ? 'Alt+A, with the focus in this card' : 'VS Code asks you to confirm, with what will run'}
              onClick={() => answer('allow-once')}
            >
              {item.confirmation === undefined ? 'Allow once' : 'Allow once…'}
              <kbd className="key">Alt+A</kbd>
            </button>
            <button type="button" className="secondary" aria-keyshortcuts="Alt+D" title="Alt+D, with the focus in this card" onClick={() => answer('deny')}>
              Deny
              <kbd className="key">Alt+D</kbd>
            </button>
            {item.ruleOffered === true ? (
              <button type="button" className="secondary" title="Let the agent change this one file without asking, in Ask before edits: VS Code asks you first" onClick={alwaysAllow}>
                Always allow this file…
              </button>
            ) : null}
          </div>
          {item.confirmation !== undefined ? (
            <div className="muted approval-confirm">
              {item.confirmation === 'full-access' ? 'It leaves the sandbox: ' : 'It changes a file other programs run on their own: '}
              VS Code asks you to confirm, with what will run.
            </div>
          ) : null}
        </>
      ) : (
        <div className="muted">Waiting for an answer in another window.</div>
      )}
    </div>
  )
}

/** The change a file tool asks to make: what it replaces and with what, or the file's whole new content. */
export function ChangeView({ change }: { change: ProposedChange }) {
  const lines = (n: number): string => (n === 1 ? '1 line' : `${n} lines`)
  const cut = (characters: number) => (characters > 0 ? <div className="change-cut">…and {count(characters)} more characters, not shown here.</div> : null)
  if (change.kind === 'write') {
    return (
      <div className="change">
        <div className="change-label">The whole file becomes ({lines(change.newLines)}):</div>
        <pre className="change-new" role="group" tabIndex={0} aria-label="The new content">
          {change.newText}
        </pre>
        {cut(change.newCut)}
      </div>
    )
  }
  return (
    <div className="change">
      <div className="change-label">
        Replace{change.replaceAll ? ' every match of' : ''} ({lines(change.oldLines)}):
      </div>
      <pre className="change-old" role="group" tabIndex={0} aria-label="What it replaces">
        {change.oldText}
      </pre>
      {cut(change.oldCut)}
      <div className="change-label">With ({lines(change.newLines)}):</div>
      <pre className="change-new" role="group" tabIndex={0} aria-label="What it puts in its place">
        {change.newText}
      </pre>
      {cut(change.newCut)}
    </div>
  )
}

/**
 * The agent's questions: each with its options (one, or several when it says so) and room for an answer of one's
 * own. The turn waits for them: Send answers them, Decline tells the agent no answer is coming. Its buttons are armed
 * and latched as an approval's are: a click in their first moments does nothing, and a double click is one answer.
 */
function QuestionCard({ item, send }: { item: QuestionItem; send: Send }) {
  const [chosen, setChosen] = useState<Readonly<Record<string, { readonly options: readonly number[]; readonly text: string }>>>({})
  const headingId = useId()
  const card = useRef<HTMLDivElement>(null)
  const choiceOf = (id: string) => chosen[id] ?? { options: [], text: '' }
  // A question left without an answer is skipped (dsh tells the agent so); at least one is answered.
  const ready = item.questions.some((question) => {
    const choice = choiceOf(question.id)
    return choice.options.length > 0 || choice.text.trim() !== ''
  })
  const done = item.state === 'answered' ? 'Answered.' : item.state === 'gone' ? 'No longer needed: the turn ended first.' : undefined
  const canAnswer = done === undefined && item.answerable
  const armed = useArmed(canAnswer, JSON.stringify(item.questions))
  const once = useLatch(item)
  useFocusKept(card, canAnswer)
  const act = (intent: Intent): void => {
    if (!armed || !canAnswer) return
    once(() => send(intent))
  }
  return (
    <div role="group" ref={card} tabIndex={-1} id={itemElementId(item.id)} className={`question ${item.state}`} aria-labelledby={headingId}>
      <h3 className="approval-heading" id={headingId}>
        The agent asks
      </h3>
      {item.questions.map((question) => {
        const choice = choiceOf(question.id)
        const pick = (index: number, on: boolean): void => {
          const options = question.multiSelect ? (on ? [...choice.options, index] : choice.options.filter((other) => other !== index)) : on ? [index] : []
          setChosen({ ...chosen, [question.id]: { ...choice, options } })
        }
        return (
          <fieldset key={question.id} className="question-one" disabled={!canAnswer}>
            <legend>
              {question.header !== undefined ? <span className="muted">{question.header}: </span> : null}
              <bdi>{question.question}</bdi>
            </legend>
            {question.detail !== undefined ? <div className="muted">{question.detail}</div> : null}
            {question.multiSelect && question.options.length > 0 ? <div className="muted">Choose any that apply.</div> : null}
            {question.options.map((option, index) => (
              <label key={index} className="question-option">
                <input
                  type={question.multiSelect ? 'checkbox' : 'radio'}
                  name={`${item.id}:${question.id}`}
                  checked={choice.options.includes(index)}
                  onChange={(event) => pick(index, event.target.checked)}
                />{' '}
                <bdi>{option.label}</bdi>
                {option.description !== undefined ? <span className="muted"> · {option.description}</span> : null}
              </label>
            ))}
            <input
              type="text"
              className="question-text"
              aria-label={question.options.length > 0 ? 'Another answer' : 'Your answer'}
              placeholder={question.options.length > 0 ? 'Or answer in your own words' : 'Your answer'}
              value={choice.text}
              onChange={(event) => setChosen({ ...chosen, [question.id]: { ...choice, text: event.target.value } })}
            />
          </fieldset>
        )
      })}
      {done !== undefined ? (
        <div className="approval-answered">{done}</div>
      ) : item.answerable ? (
        <div className="approval-actions">
          <button
            type="button"
            disabled={!ready}
            onClick={() => act({ type: 'answerQuestion', id: item.id, answers: item.questions.map((question) => ({ id: question.id, options: choiceOf(question.id).options, text: choiceOf(question.id).text })) })}
          >
            Send answer
          </button>
          <button type="button" className="secondary" onClick={() => act({ type: 'declineQuestion', id: item.id })}>
            Decline
          </button>
        </div>
      ) : (
        <div className="muted">Waiting for an answer in another window.</div>
      )}
    </div>
  )
}

const PLAN_WORDS: Readonly<Record<PlanItem['state'], string>> = {
  proposed: 'Not decided yet.',
  approved: 'Approved: the agent carries it out in this session.',
  rejected: 'Sent back: the agent keeps planning.',
  'set-aside': 'Not carried out in this session, which stays in plan mode.',
}

/**
 * A plan to review (PLAN §4.2, §4.5): the plan, and three answers. "Do it in a new session" comes first: a fresh
 * session starts from the plan and reads a few hundred tokens, where "Do it here" has the server read this whole
 * conversation again (the system prompt changes when plan mode ends), and says how long that takes. "Keep planning"
 * sends the agent back to it, with the person's words when they give some. As an approval's buttons: none has the
 * focus when the card appears, a click in their first moments does nothing, and a double click is one answer.
 */
function PlanCard({ item, send, context }: { item: PlanItem; send: Send; context: CardContext }) {
  const headingId = useId()
  const card = useRef<HTMLDivElement>(null)
  const [feedback, setFeedback] = useState('')
  const [giving, setGiving] = useState(false)
  const canAnswer = item.state === 'proposed' && item.answerable
  const armed = useArmed(canAnswer, item.markdown)
  const once = useLatch(item)
  useFocusKept(card, canAnswer)
  const answer = (decision: PlanDecision): void => {
    if (!armed || !canAnswer) return
    const words = feedback.trim()
    once(() => send(decision === 'keepPlanning' && words !== '' ? { type: 'answerPlan', id: item.id, decision, feedback: words } : { type: 'answerPlan', id: item.id, decision }))
  }
  const hereCost = context.reread === undefined ? 'The server reads this conversation again first.' : `The server reads this conversation again first: about ${context.reread}.`
  const hereId = useId()
  return (
    <div role="group" ref={card} tabIndex={-1} id={itemElementId(item.id)} className={`plan ${item.state}`} aria-labelledby={headingId}>
      <h3 className="approval-heading" id={headingId}>
        {item.title === undefined ? "The agent's plan" : <>The agent's plan: <bdi>{item.title}</bdi></>}
      </h3>
      <div className="plan-text" role="group" tabIndex={0} aria-label="The plan">
        {/* Every link's target and every reference definition shown: nothing in it goes unread before it is approved. */}
        <Markdown text={item.markdown} send={send} reveal={true} />
      </div>
      <button type="button" className="link plan-document" onClick={() => send({ type: 'openPlan', id: item.id })}>
        Open the plan as a document
      </button>
      {canAnswer ? (
        <>
          <div className="approval-actions">
            <button type="button" title="A new session, in the mode new sessions get, starts from this plan: it reads a few hundred tokens, not this conversation" onClick={() => answer('newSession')}>
              Do it in a new session
            </button>
            <button type="button" className="secondary" aria-describedby={hereId} onClick={() => answer('here')}>
              Do it here
            </button>
            <button type="button" className="secondary" aria-expanded={giving} onClick={() => (giving ? answer('keepPlanning') : setGiving(true))}>
              Keep planning
            </button>
          </div>
          <div className="muted" id={hereId}>
            Do it here: {hereCost}
          </div>
          {giving ? (
            <label className="plan-feedback">
              What to change (optional)
              <textarea
                rows={2}
                value={feedback}
                maxLength={20_000}
                onChange={(event) => setFeedback(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    // This Esc closes the box: it is not the first of two that stop the turn.
                    event.preventDefault()
                    event.stopPropagation()
                    setGiving(false)
                  }
                }}
              />
              <span className="approval-actions">
                <button type="button" onClick={() => answer('keepPlanning')}>
                  Send back to planning
                </button>
              </span>
            </label>
          ) : null}
        </>
      ) : item.state === 'proposed' ? (
        <div className="muted">{context.running ? 'Waiting for an answer in another window.' : PLAN_WORDS.proposed}</div>
      ) : (
        <div className="approval-answered">{PLAN_WORDS[item.state]}</div>
      )}
    </div>
  )
}

const TONE_MARKS: Readonly<Record<NoticeItem['tone'], string>> = { info: 'ℹ', warning: '⚠', error: '✕' }

/** Something that happened, on one line; more on request. */
function Notice({ item }: { item: NoticeItem }) {
  const mark = (
    <span className="tone-mark" aria-hidden="true">
      {TONE_MARKS[item.tone]}
    </span>
  )
  if (item.detail === undefined) {
    return (
      <div className={`notice ${item.tone}`}>
        {mark}
        <span>{item.text}</span>
      </div>
    )
  }
  return (
    <details className={`notice ${item.tone}`}>
      <summary>
        {mark}
        <span>{item.text}</span>
      </summary>
      <pre className="notice-detail">{item.detail}</pre>
    </details>
  )
}

/** "1 file changed · 3 min 12 s · read 1,900 new tokens (18,200 reused) · wrote 640" */
export function summaryText(item: SummaryItem, changes?: TurnChanges): string {
  // What the checkpoints saw changed, however it changed, rather than what the file tools did.
  const counted = changes?.state === 'done'
  const figures = turnFigures({ files: counted ? 0 : item.filesChanged.length, durationMs: item.durationMs, tokens: item.tokens })
  if (!counted || changes.filesTotal === 0) return figures
  return figures === '' ? changedText(changes) : `${changedText(changes)} · ${figures}`
}

const OUTCOME_WORDS: Readonly<Record<SummaryItem['outcome'], string>> = {
  completed: '',
  stopped: 'Stopped',
  error: 'Ended with an error',
  'max-tokens': 'Stopped: the answer reached its length limit',
  blocked: 'Stopped: blocked',
  interrupted: 'Cut off',
  forked: 'Cut off: the session was branched while it ran',
  other: '',
}

const STATUS_MARKS: Readonly<Record<TurnChanges['files'][number]['status'], string>> = { added: 'new', modified: '', deleted: 'removed', type: 'type changed' }

/** "+6 −2", "new · +12", "removed", "not text". */
function fileFacts(file: TurnChanges['files'][number]): string {
  const lines = file.added === undefined || file.removed === undefined ? 'not text' : `+${file.added} −${file.removed}`
  const status = STATUS_MARKS[file.status]
  return file.status === 'deleted' ? status : status === '' ? lines : `${status} · ${lines}`
}

/**
 * The line under a finished turn: what it changed in the folder (from the checkpoints, with Review and Undo) or the
 * files its file tools changed, its time and tokens; a warning when it changed files other programs run; the limits
 * that bite; and a branch can start from it.
 */
function Summary({ item, send, context }: { item: SummaryItem; send: Send; context: CardContext }) {
  const outcome = item.outcome === 'other' ? `Ended (${item.reason})` : OUTCOME_WORDS[item.outcome]
  const changes = item.turn === undefined ? undefined : context.changes?.(item.turn)
  const done = changes?.state === 'done' && changes.filesTotal > 0 ? changes : undefined
  const turn = item.turn ?? 0
  const actions =
    done !== undefined ? (
      <>
        <button type="button" className="link" title="What it changed, in VS Code's diff editor: before the turn, and the files now" onClick={() => send({ type: 'reviewTurn', turn })}>
          Review
        </button>
        {!context.running && !done.undone ? (
          <button type="button" className="link" title="Put the files it changed back as they were before it" onClick={() => send({ type: 'undoTurn', turn, branch: false })}>
            Undo
          </button>
        ) : null}
      </>
    ) : null
  return (
    <div className={`summary ${item.outcome}`}>
      <div className="summary-line">
        {outcome !== '' ? <span className="summary-outcome">{outcome}</span> : null}
        <span>{summaryText(item, changes)}</span>
        {done?.undone === true ? <span className="summary-undone">undone</span> : null}
        {changes?.state === 'done' && changes.protected.length > 0 ? null : actions}
      </div>
      {changes?.state === 'done' && changes.protected.length > 0 ? (
        <div className="summary-warning" role="note">
          <span aria-hidden="true">⚠ </span>
          It changed {changes.protected.length === 1 ? 'a file' : 'files'} other programs run on their own:{' '}
          <bdi>{changes.protected.join(', ')}</bdi>. {done !== undefined ? actions : 'Undo never changes .git: look at it yourself.'}
        </div>
      ) : null}
      {done !== undefined ? (
        <ul className="summary-files" aria-label="Files it changed">
          {done.files.map((file, index) => (
            <li key={index}>
              <button type="button" className="link" title="This file before the turn, and as it is now" onClick={() => send({ type: 'diffChanged', turn, index })}>
                <bdi>{file.path}</bdi>
              </button>
              <span className="muted summary-file-facts">{fileFacts(file)}</span>
            </li>
          ))}
          {done.filesTotal > done.files.length ? <li className="muted">and {(done.filesTotal - done.files.length).toLocaleString('en-US')} more (Review shows them)</li> : null}
        </ul>
      ) : changes === undefined && item.filesChanged.length > 0 ? (
        <ul className="summary-files" aria-label="Files it changed">
          {item.filesChanged.map((path) => (
            <li key={path}>
              <button type="button" className="link" title={path} onClick={() => send({ type: 'openFile', path })}>
                {path}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {changes?.state === 'running' ? <div className="muted summary-note">Taking the snapshot of its end…</div> : null}
      {changes !== undefined && changes.notes.length > 0 ? (
        <ul className="summary-notes muted" aria-label="Limits">
          {changes.notes.map((note, index) => (
            <li key={index}>{note}</li>
          ))}
        </ul>
      ) : null}
      {item.error !== undefined ? <div className="summary-error">{item.error}</div> : null}
      <div className="summary-more">
        {context.branch && context.sessionId !== undefined && !context.running ? (
          <button type="button" className="link summary-branch" title="A new session with this conversation up to here" onClick={() => send({ type: 'branchSession', id: context.sessionId ?? '', at: item.id })}>
            Branch from here
          </button>
        ) : null}
        {done !== undefined && done.canBranch && context.branch && !context.running && !done.undone ? (
          <button type="button" className="link summary-branch" title="Put the files back as they were before this turn, and start a new session from the conversation before it" onClick={() => send({ type: 'undoTurn', turn, branch: true })}>
            Undo and branch
          </button>
        ) : null}
      </div>
    </div>
  )
}

export { duration }
