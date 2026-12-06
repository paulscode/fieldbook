// A session's conversation as Markdown ("Export as Markdown", PLAN §4.8): what the panel draws, in the order it draws
// it, for a person to keep, paste into an issue or read again. Pure: the host reads the whole history, projects it,
// and gives this the conversation.
//
// The document is opened in VS Code, whose Markdown preview loads pictures from the web and draws raw HTML: what the
// model (or anyone) wrote must not be able to make it do either, nor pass for Fieldbook's own headings ("## You").
// So every text that is not Fieldbook's own is inert: the person's messages, the model's answers and plans in fenced
// blocks (a fence longer than any it holds), short texts escaped or in code, every hidden character named. Only the
// folder's last name is written, not where it is. Headings and the lines between them are Fieldbook's alone.
//
// dsh at the pin has an export of its own (`/api/session.markdown`, an HTTP route beside its gateway), but it writes
// the session file's absolute path into the text and is not one of the gateway's calls; this one is built from the
// same events the panel draws, and leaves out what the panel folds away: the model's thinking, tool output.
import { basename } from 'node:path'
import type { ContextChip, Conversation, Item, SummaryItem, ToolItem } from '../../shared/model.ts'
import { isCommandTool, MODES } from '../../shared/model.ts'
import { turnFigures } from '../../shared/summary.ts'
import { showControls } from '../../shared/text.ts'

/** The Markdown of a conversation, ending in one line break. `exportedAt` is in ms since 1970. */
export function conversationMarkdown(conversation: Conversation, exportedAt: number): string {
  const sections: string[] = [`# ${plain(conversation.title ?? 'Untitled session')}`]
  const facts = [
    ...(conversation.cwd === undefined ? [] : [`Folder: ${code(basename(conversation.cwd) || conversation.cwd)}`]),
    ...(conversation.mode === undefined ? [] : [`Mode: ${MODES[conversation.mode].label}`]),
    `Exported from Fieldbook on ${new Date(exportedAt).toISOString().slice(0, 10)}`,
  ]
  sections.push(facts.join(' · '))
  if (conversation.hasOlder) sections.push('_The conversation began earlier than this export: its start was not found._')
  let tools: ToolItem[] = []
  const flushTools = (): void => {
    if (tools.length === 0) return
    sections.push(tools.map((tool) => `- ${toolLine(tool, conversation.cwd)}`).join('\n'))
    tools = []
  }
  for (const item of conversation.items) {
    if (item.kind === 'tool') {
      tools.push(item)
      continue
    }
    flushTools()
    const section = itemSection(item)
    if (section !== undefined) sections.push(section)
  }
  flushTools()
  return `${sections.join('\n\n').trimEnd()}\n`
}

function itemSection(item: Exclude<Item, ToolItem>): string | undefined {
  switch (item.kind) {
    case 'user': {
      const heading = `## ${item.steered ? 'You, into the running turn' : 'You'} · ${time(item.time)}`
      const chips = item.chips.length === 0 ? '' : `\n\nSent with it: ${item.chips.map(chipWords).join(', ')}`
      return `${heading}\n\n${fenced(item.text)}${chips}`
    }
    case 'thinking':
      // Folded in the panel, and long: left out, as dsh's own export leaves it out.
      return undefined
    case 'text':
      return item.text.trim() === '' ? undefined : `### The agent\n\n${fenced(item.text.trim())}${item.interrupted ? '\n\n_(cut off: the turn was stopped here)_' : ''}`
    case 'approval': {
      const what = isCommandTool(item.toolName) ? `run ${code(item.subject)}` : `change ${code(item.path ?? item.subject)}`
      const answer = item.state === 'allowed' ? 'allowed once' : item.state === 'denied' ? 'denied' : item.state === 'waiting' ? 'not answered yet' : 'no longer needed'
      return `_The agent asked to ${what}${item.fullAccess ? ' outside the sandbox' : ''}: ${answer}._`
    }
    case 'question': {
      const lines = item.questions.map((question) => `- ${code(question.question)}${question.options.length > 0 ? `: ${question.options.map((option) => code(option.label)).join(' / ')}` : ''}`)
      const answer = item.state === 'answered' ? 'answered' : item.state === 'waiting' ? 'not answered yet' : 'no longer needed'
      return `_The agent asked (${answer}):_\n\n${lines.join('\n')}`
    }
    case 'plan': {
      const state = { proposed: 'not decided yet', approved: 'carried out here', rejected: 'sent back to keep planning', 'set-aside': 'not carried out in this session' }[item.state]
      return `### The agent's plan (${state})\n\n${fenced(item.markdown.trim())}`
    }
    case 'notice':
      return `_${plain(item.text)}_`
    case 'summary':
      return `_${summaryLine(item)}_`
  }
}

/** A path as the export writes it: relative to the session's folder when inside it, so that where that is stays out. */
function shownPath(path: string, folder: string | undefined): string {
  return folder !== undefined && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path
}

function toolLine(tool: ToolItem, folder: string | undefined): string {
  const detail = tool.detail
  const state = tool.state === 'failed' ? ' (failed)' : tool.state === 'cancelled' ? ' (stopped)' : tool.state === 'running' || tool.state === 'preparing' ? ' (running)' : ''
  switch (detail.tool) {
    case 'command':
      return `Ran ${code(`$ ${detail.command}`)}${detail.exitCode !== undefined && detail.exitCode !== 0 ? ` (exit code ${detail.exitCode})` : state}`
    case 'edit':
      return `${detail.created ? 'Created' : 'Edited'} ${code(shownPath(detail.path, folder))} (+${detail.added} −${detail.removed})${state}`
    default:
      return `${code(tool.title)}${state}`
  }
}

function summaryLine(item: SummaryItem): string {
  const outcome = { completed: 'Done', stopped: 'Stopped', error: 'Ended with an error', 'max-tokens': 'Stopped at the length limit', blocked: 'Blocked', interrupted: 'Cut off', forked: 'Cut off: the session was branched while it ran', other: `Ended (${plain(item.reason)})` }[item.outcome]
  const figures = turnFigures({ files: item.filesChanged.length, durationMs: item.durationMs, tokens: item.tokens })
  const files = item.filesChanged.length === 0 ? '' : `: ${item.filesChanged.map(code).join(', ')}`
  return `${outcome}${figures === '' ? '' : ` · ${figures}`}${files}${item.error === undefined ? '' : ` · ${plain(item.error)}`}`
}

function chipWords(chip: ContextChip): string {
  switch (chip.kind) {
    case 'file':
      return code(chip.path)
    case 'selection':
      return code(`${chip.path}#L${chip.lines.start}-L${chip.lines.end}`)
    case 'image':
      return `a picture (${code(chip.name)})`
    case 'problems':
      return chip.path === undefined ? "the folder's problems" : chip.line === undefined ? `the problems in ${code(chip.path)}` : `a problem at ${code(`${chip.path}#L${chip.line}`)}`
    case 'changes':
      return 'the uncommitted changes'
  }
}

/**
 * Text in a fenced block, as it is but for its hidden characters (named): nothing in it is Markdown, HTML or a
 * picture to the preview. The fence is longer than any run of backticks or tildes in the text.
 */
export function fenced(text: string): string {
  const shown = showControls(text)
  const longest = Math.max(2, ...[...shown.matchAll(/`+|~+/g)].map((match) => match[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}text\n${shown}\n${fence}`
}

/** Inline code that holds any text on one line, its hidden characters named: a fence longer than any it holds. */
function code(text: string): string {
  const line = oneLine(showControls(text))
  const longest = Math.max(0, ...[...line.matchAll(/`+/g)].map((match) => match[0].length))
  const fence = '`'.repeat(longest + 1)
  return line.startsWith('`') || line.endsWith('`') ? `${fence} ${line} ${fence}` : `${fence}${line}${fence}`
}

/** Words on one line, as words: every character Markdown or HTML could read escaped, hidden characters named. */
export function plain(text: string): string {
  return oneLine(showControls(text)).replace(/[\\`*_{}[\]()#+\-.!|<>&~]/g, (character) => (character === '<' ? '&lt;' : character === '>' ? '&gt;' : character === '&' ? '&amp;' : `\\${character}`))
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function time(ms: number): string {
  const date = new Date(ms)
  return `${date.toISOString().slice(0, 10)} ${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')} UTC`
}

/**
 * A plan as a Markdown document of its own (the plan card's "Open the plan as a document"): its words as the model
 * wrote them, to read, keep or edit; but no picture loads and no HTML is drawn in VS Code's preview: a picture's mark
 * and every `<` are escaped everywhere, inside code too (where `&lt;` then shows as it is written): telling code from
 * the rest as a Markdown reader does is not worth a way through. Every hidden character is named.
 */
export function planDocument(markdown: string): string {
  return `${showControls(markdown).replace(/!\[/g, '!\\[').replace(/</g, '&lt;').trimEnd()}\n`
}
