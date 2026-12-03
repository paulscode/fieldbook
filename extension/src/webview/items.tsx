// The conversation's items, one component each: enough to show the path end to end. The full design (grouped
// reads, diffs, the to-do list, questions and plans) is the full panel's.
import { useEffect, useState } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { ApprovalItem, ContextChip, Item, NoticeItem, PanelSettings, ProposedChange, QuestionItem, SummaryItem, TextItem, ThinkingItem, ToolItem, UserItem } from '../shared/model.ts'
import { count, duration, turnFigures } from '../shared/summary.ts'
import { Markdown } from './Markdown.tsx'

type Send = (intent: Intent) => void

/** `folder` is the session's folder: a command that runs elsewhere says where. */
export function ItemView({ item, send, settings, folder }: { item: Item; send: Send; settings: PanelSettings; folder: string | undefined }) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} />
    case 'thinking':
      return settings.showThinking === 'hidden' ? null : <Thinking item={item} open={settings.showThinking === 'open'} />
    case 'text':
      return <Answer item={item} send={send} />
    case 'tool':
      return <ToolCard item={item} folder={folder} />
    case 'approval':
      return <ApprovalCard item={item} send={send} />
    case 'notice':
      return <Notice item={item} />
    case 'summary':
      return <Summary item={item} />
    case 'question':
      return <QuestionCard item={item} send={send} />
    case 'plan':
      return (
        <div className="plan">
          <div className="muted">A plan the agent wrote ({item.state})</div>
          <Markdown text={item.markdown} send={send} />
        </div>
      )
  }
}

/** The id of an item's element in the page, for scrolling to it. */
export function itemElementId(id: string): string {
  return `fieldbook-item-${id}`
}

export function chipLabel(chip: ContextChip): string {
  const name = chip.kind === 'image' ? chip.name : (chip.path.split('/').at(-1) ?? chip.path)
  if (chip.kind !== 'selection') return name
  return chip.lines.start === chip.lines.end ? `${name} ${chip.lines.start}` : `${name} ${chip.lines.start}–${chip.lines.end}`
}

function UserMessage({ item }: { item: UserItem }) {
  return (
    <div className="user">
      <div className="who">You{item.steered ? ' (into the running turn)' : ''}</div>
      <div className="user-text">{item.text}</div>
      {item.chips.length > 0 ? (
        <div className="chips">
          {item.chips.map((chip, index) => (
            <span key={index} className="chip" title={chip.kind === 'image' ? chip.name : chip.path}>
              {chipLabel(chip)}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function Thinking({ item, open }: { item: ThinkingItem; open: boolean }) {
  if (item.streaming) return <div className="thinking live">{item.text}</div>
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

const STATE_WORDS: Readonly<Record<ToolItem['state'], string>> = { preparing: 'preparing', running: 'running', done: 'done', failed: 'failed', cancelled: 'stopped' }

function ToolCard({ item, folder }: { item: ToolItem; folder: string | undefined }) {
  const [open, setOpen] = useState(item.following)
  // "Show output": the card opens on what the command writes.
  useEffect(() => {
    if (item.following) setOpen(true)
  }, [item.following])
  const detail = item.detail
  const facts: string[] = []
  if (detail.tool === 'command' && detail.background) facts.push('in the background')
  if (detail.tool === 'command' && detail.exitCode !== undefined && detail.exitCode !== 0) facts.push(`exit ${detail.exitCode}`)
  if (detail.tool === 'edit' && item.state === 'done') facts.push(`+${detail.added} −${detail.removed}`)
  if (detail.tool === 'search' && detail.found !== undefined) facts.push(`${detail.found} found`)
  if (item.endedAt !== undefined) facts.push(`${Math.max(0, Math.round((item.endedAt - item.time) / 100) / 10)} s`)
  facts.push(detail.tool === 'command' && item.state === 'done' ? 'passed' : STATE_WORDS[item.state])
  // A file change that has not run yet (it may wait for an approval) shows what it asks to change.
  const proposed = detail.tool === 'edit' && item.state !== 'done' && item.state !== 'failed' ? detail.proposed : undefined
  const more = item.output !== undefined || proposed !== undefined
  return (
    <div className={`tool ${item.state}`}>
      <button type="button" className="tool-line" aria-expanded={more ? open : undefined} disabled={!more} onClick={() => setOpen(!open)}>
        <span className="tool-title">{item.title}</span>
        <span className="tool-facts">{facts.join(' · ')}</span>
      </button>
      {detail.tool === 'command' && detail.runsIn !== undefined && detail.runsIn !== folder ? (
        <div className={detail.outsideFolder ? 'tool-where warning' : 'tool-where'}>
          In {detail.runsIn}
          {detail.outsideFolder ? ': outside this session\'s folder' : ''}
        </div>
      ) : null}
      {open && proposed !== undefined ? <ChangeView change={proposed} /> : null}
      {open && item.output !== undefined ? (
        <pre className="tool-output">
          {item.outputTruncated ? '…\n' : ''}
          {item.output}
        </pre>
      ) : null}
    </div>
  )
}

/**
 * The approval card (PLAN §4.5): the call as the model wrote it (a command line with every character outside printable
 * ASCII as its code point and every line break marked, or a file and the change asked for), where it runs, Fieldbook's
 * warnings (the files this session changed that the command runs), and after them the agent's reason, framed as its
 * own words. What a command then runs (a project's scripts) the card names where it can, never in full. Neither
 * button takes the focus when the card appears, and the message box's Enter never answers it. Allow once, for a call
 * that leaves the sandbox, only asks for VS Code's own dialog. There is no "always allow".
 */
function ApprovalCard({ item, send }: { item: ApprovalItem; send: Send }) {
  const command = item.toolName === 'bash'
  const heading = item.fullAccess
    ? command
      ? 'The agent wants to run a command outside the sandbox'
      : 'The agent wants to change a file outside the sandbox'
    : item.change !== undefined
      ? `The agent asks to ${item.change.kind === 'write' ? 'write' : 'change'} a file`
      : `The agent asks to use ${item.toolName}`
  const answered = item.state === 'allowed' ? 'Allowed once.' : item.state === 'denied' ? 'Denied.' : item.state === 'gone' ? 'No longer needed.' : undefined
  return (
    <section id={itemElementId(item.id)} className={`approval ${item.state}`} aria-label={heading}>
      <div className="approval-heading">{heading}</div>
      {item.fullAccess ? <div className="approval-warning">With full access: the network, and every file you can change</div> : null}
      {item.subjectLines > 1 ? <div className="approval-lines">{command ? 'The command' : 'It'} has {item.subjectLines} lines:</div> : null}
      {/* Its own scroll, so that a long command cannot push the card's heading, or its buttons, out of view. */}
      <pre className="approval-subject" tabIndex={0} aria-label={command ? 'The command' : 'What it changes'}>
        {command ? `$ ${item.subjectShown}` : item.subjectShown}
      </pre>
      {item.runsIn !== undefined ? (
        <div className="approval-where">
          In {item.runsIn}
          {item.realPath !== undefined ? ` (really ${item.realPath})` : ''}
        </div>
      ) : null}
      {item.path !== undefined && (item.path !== item.subject || item.realPath !== undefined) ? (
        <div className="approval-where">
          The file {item.path}
          {item.realPath !== undefined ? ` (really ${item.realPath})` : ''}
        </div>
      ) : null}
      {item.outsideFolder ? <div className="approval-warning">⚠ {command ? 'It runs' : 'The file is'} outside this session's folder</div> : null}
      {item.background ? <div className="approval-where">It keeps running in the background once allowed.</div> : null}
      {item.change !== undefined ? <ChangeView change={item.change} /> : null}
      {item.changedFilesItRuns.map((path) => (
        <div key={path} className="approval-changed">
          ⚠ This session changed {path}, which this command runs
        </div>
      ))}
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
        <div className="muted">{answered}</div>
      ) : !item.callKnown ? (
        <div className="approval-unknown">Fieldbook has not seen the call this is about yet, so what it would run is not known: it can be answered once it has.</div>
      ) : item.answerable ? (
        <div className="approval-actions">
          <button
            type="button"
            title={item.confirmation === undefined ? undefined : 'VS Code asks you to confirm, with what will run'}
            onClick={() => send({ type: 'answerApproval', id: item.id, decision: 'allow-once' })}
          >
            {item.confirmation === undefined ? 'Allow once' : 'Allow once…'}
          </button>
          <button type="button" className="secondary" onClick={() => send({ type: 'answerApproval', id: item.id, decision: 'deny' })}>
            Deny
          </button>
        </div>
      ) : (
        <div className="muted">Waiting for an answer in another window.</div>
      )}
    </section>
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
        <pre className="change-new" tabIndex={0}>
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
      <pre className="change-old" tabIndex={0}>
        {change.oldText}
      </pre>
      {cut(change.oldCut)}
      <div className="change-label">With ({lines(change.newLines)}):</div>
      <pre className="change-new" tabIndex={0}>
        {change.newText}
      </pre>
      {cut(change.newCut)}
    </div>
  )
}

/**
 * The agent's questions: each with its options (one, or several when it says so) and room for an answer of one's
 * own. The turn waits for them: Send answers them, Decline tells the agent no answer is coming.
 */
function QuestionCard({ item, send }: { item: QuestionItem; send: Send }) {
  const [chosen, setChosen] = useState<Readonly<Record<string, { readonly options: readonly number[]; readonly text: string }>>>({})
  const choiceOf = (id: string) => chosen[id] ?? { options: [], text: '' }
  // A question left without an answer is skipped (dsh tells the agent so); at least one is answered.
  const ready = item.questions.some((question) => {
    const choice = choiceOf(question.id)
    return choice.options.length > 0 || choice.text.trim() !== ''
  })
  const done = item.state === 'answered' ? 'Answered.' : item.state === 'gone' ? 'No longer needed.' : undefined
  return (
    <section id={itemElementId(item.id)} className={`question ${item.state}`} aria-label="The agent asks">
      <div className="approval-heading">The agent asks</div>
      {item.questions.map((question) => {
        const choice = choiceOf(question.id)
        const pick = (index: number, on: boolean): void => {
          const options = question.multiSelect ? (on ? [...choice.options, index] : choice.options.filter((other) => other !== index)) : on ? [index] : []
          setChosen({ ...chosen, [question.id]: { ...choice, options } })
        }
        return (
          <fieldset key={question.id} className="question-one" disabled={!item.answerable}>
            <legend>
              {question.header !== undefined ? <span className="muted">{question.header}: </span> : null}
              <bdi>{question.question}</bdi>
            </legend>
            {question.detail !== undefined ? <div className="muted">{question.detail}</div> : null}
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
        <div className="muted">{done}</div>
      ) : item.answerable ? (
        <div className="approval-actions">
          <button
            type="button"
            disabled={!ready}
            onClick={() => send({ type: 'answerQuestion', id: item.id, answers: item.questions.map((question) => ({ id: question.id, options: choiceOf(question.id).options, text: choiceOf(question.id).text })) })}
          >
            Send answer
          </button>
          <button type="button" className="secondary" onClick={() => send({ type: 'declineQuestion', id: item.id })}>
            Decline
          </button>
        </div>
      ) : (
        <div className="muted">Waiting for an answer in another window.</div>
      )}
    </section>
  )
}

function Notice({ item }: { item: NoticeItem }) {
  return (
    <div className={`notice ${item.tone}`} title={item.detail}>
      {item.text}
    </div>
  )
}

/** "1 file changed · 3 min 12 s · read 1,900 new tokens (18,200 reused) · wrote 640" */
export function summaryText(item: SummaryItem): string {
  return turnFigures({ files: item.filesChanged.length, durationMs: item.durationMs, tokens: item.tokens })
}

function Summary({ item }: { item: SummaryItem }) {
  const outcome = item.outcome === 'completed' ? '' : item.outcome === 'stopped' ? 'Stopped' : item.outcome === 'error' ? 'Ended with an error' : `Ended (${item.reason})`
  return (
    <div className={`summary ${item.outcome}`}>
      {outcome !== '' ? <span className="summary-outcome">{outcome}</span> : null}
      <span>{summaryText(item)}</span>
      {item.error !== undefined ? <div className="summary-error">{item.error}</div> : null}
    </div>
  )
}

export { duration }
