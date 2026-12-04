// How a message and its chips become a prompt, and how a prompt in the history becomes a message and chips again.
//
// The message is the first text part, exactly as typed. Each chip is a part of its own. A file or a selection starts
// with a mention in dsh's own form, which its system prompt explains to the model ("Tokens prefixed with @ are paths
// the user explicitly referenced"): `@src/retry.ts` alone for a large file, which the model reads when it needs to;
// followed by its text for a small one (PLAN §4.7: small things inline, large things by path); and for a selection,
// `@src/retry.ts#L40-L62` (the form Fieldbook's file links use) followed by the selected lines, so that the model need
// not spend a step reading them. The problems VS Code reports and the uncommitted changes start with a line of
// Fieldbook's own (problems.ts, changes.ts). A picture is a part of its own, as dsh takes it. Reading a prompt back, a
// part after the first that starts as one of these is a chip; anything else is part of the message.
import type { PromptPart } from '@fieldbook/shared'
import type { ContextChip, LineRange } from '../../shared/model.ts'
import { CHANGES_HEADER } from '../context/changes.ts'
import { PROBLEM_HEADER, PROBLEMS_HEADER } from '../context/problems.ts'

/** A chip with what it carries, read when the message is sent: a selection's lines from the editor, a file's text. */
export type ResolvedChip =
  /** A file, named; with `text` (and its fence's language) when it goes in the message. */
  | { readonly kind: 'file'; readonly path: string; readonly text?: string | undefined; readonly language?: string | undefined }
  | { readonly kind: 'selection'; readonly path: string; readonly lines: LineRange; readonly text: string; readonly language: string | undefined }
  /** Text the host made when the chip was attached: the problems, or the changes, with their first line. */
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly name: string; readonly mediaType: string; readonly data: string }

/** The mention of a path: `@path`, or `@"path with spaces"`. */
export function mention(path: string, lines?: LineRange): string {
  const where = /[\s"]/.test(path) ? `"${path.replace(/"/g, '\\"')}"` : path
  const range = lines === undefined ? '' : lines.start === lines.end ? `#L${lines.start}` : `#L${lines.start}-L${lines.end}`
  return `@${where}${range}`
}

/** The prompt for a message and its chips. */
export function promptParts(text: string, chips: readonly ResolvedChip[]): PromptPart[] {
  const parts: PromptPart[] = [{ type: 'text', text }]
  for (const chip of chips) {
    switch (chip.kind) {
      case 'file':
        parts.push({ type: 'text', text: chip.text === undefined ? mention(chip.path) : `${mention(chip.path)}\n${fenced(chip.text, chip.language)}` })
        break
      case 'selection':
        parts.push({ type: 'text', text: `${mention(chip.path, chip.lines)}\n${fenced(chip.text, chip.language)}` })
        break
      case 'text':
        parts.push({ type: 'text', text: chip.text })
        break
      case 'image':
        parts.push({ type: 'image', mediaType: chip.mediaType, data: chip.data, name: chip.name })
        break
    }
  }
  return parts
}

/** Text in a fence that its own backticks cannot close. */
function fenced(text: string, language: string | undefined): string {
  let fence = '```'
  while (text.includes(fence)) fence += '`'
  return `${fence}${language ?? ''}\n${text}\n${fence}`
}

const MENTION = /^@(?:"((?:[^"\\]|\\.)+)"|([^\s"]+?))(?:#L(\d+)(?:-L(\d+))?)?$/

/** A user message's content, read back: what was typed, and the chips. */
export function readPrompt(content: unknown): { text: string; chips: ContextChip[] } {
  if (!Array.isArray(content)) return { text: '', chips: [] }
  const texts: string[] = []
  const chips: ContextChip[] = []
  content.forEach((block, index) => {
    if (typeof block !== 'object' || block === null) return
    const fields = block as Record<string, unknown>
    if (fields['type'] === 'image') {
      const attachment = fields['attachment']
      const name = typeof attachment === 'object' && attachment !== null ? (attachment as Record<string, unknown>)['name'] : undefined
      chips.push({ kind: 'image', name: typeof name === 'string' ? name : 'picture' })
      return
    }
    if (fields['type'] === 'file') {
      const attachment = fields['attachment']
      const name = typeof attachment === 'object' && attachment !== null ? (attachment as Record<string, unknown>)['name'] : undefined
      chips.push({ kind: 'file', path: typeof name === 'string' ? name : 'file' })
      return
    }
    if (fields['type'] !== 'text' || typeof fields['text'] !== 'string') return
    const text = fields['text']
    const chip = index === 0 ? undefined : chipOf(text)
    if (chip === undefined) texts.push(text)
    else chips.push(chip)
  })
  return { text: texts.join('\n\n'), chips }
}

function chipOf(text: string): ContextChip | undefined {
  const [firstLine = '', secondLine] = text.split('\n', 2)
  const problem = PROBLEM_HEADER.exec(firstLine)
  if (problem !== null) return { kind: 'problems', path: problem[1], line: Number(problem[2]) }
  const problems = PROBLEMS_HEADER.exec(firstLine)
  if (problems !== null) return { kind: 'problems', path: problems[1] }
  if (firstLine === CHANGES_HEADER) return { kind: 'changes' }
  const match = MENTION.exec(firstLine)
  if (match === null) return undefined
  const path = match[1] === undefined ? (match[2] ?? '') : match[1].replace(/\\(.)/g, '$1')
  if (path === '') return undefined
  const start = match[3] === undefined ? undefined : Number(match[3])
  // A file named, or put in the message after its mention, in a fence. A quoted path that ends as a line range does
  // is not one Fieldbook writes (its range goes after the quotes).
  if (start === undefined) return text === firstLine || (secondLine?.startsWith('```') === true && !/#L\d+(-L\d+)?$/.test(path)) ? { kind: 'file', path } : undefined
  const end = match[4] === undefined ? start : Number(match[4])
  return { kind: 'selection', path, lines: { start, end: Math.max(start, end) } }
}
