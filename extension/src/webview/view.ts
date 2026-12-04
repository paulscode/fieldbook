// What the panel works out from the state to draw it: no decisions, only presentation. Pure, so it is tested alone.
import type { ChipCost, Item, PanelSettings, ServerView, ToolItem } from '../shared/model.ts'
import { showControls } from '../shared/text.ts'

// --- The conversation's rows ---

/**
 * One row of the conversation: an item, or reads and searches that came one after another, drawn as one line
 * ("Read retry.ts, net.test.ts", "Explored 8 files") until opened (PLAN §4.2). Thinking between them stays inside the
 * group, so that a turn that reads eight files is one line with thinking on as well as off.
 */
export type Row = { readonly kind: 'item'; readonly id: string; readonly item: Item } | { readonly kind: 'explored'; readonly id: string; readonly items: readonly Item[]; readonly tools: readonly ToolItem[] }

function isLookup(item: Item): item is ToolItem {
  return item.kind === 'tool' && (item.detail.tool === 'read' || item.detail.tool === 'search')
}

/** The rows, in order. A group's id is its first item's: it stays the same while the group grows. */
export function rowsOf(items: readonly Item[], settings: PanelSettings): Row[] {
  const shown = settings.showThinking === 'hidden' ? items.filter((item) => item.kind !== 'thinking') : items
  const rows: Row[] = []
  let index = 0
  while (index < shown.length) {
    const first = shown[index] as Item
    if (!isLookup(first)) {
      rows.push({ kind: 'item', id: first.id, item: first })
      index += 1
      continue
    }
    // Reads and searches of the same turn, with only (finished) thinking between them.
    let end = index + 1
    let lastLookup = index
    while (end < shown.length) {
      const next = shown[end] as Item
      if (next.turn !== first.turn) break
      if (isLookup(next)) lastLookup = end
      else if (!(next.kind === 'thinking' && !next.streaming)) break
      end += 1
    }
    const members = shown.slice(index, lastLookup + 1)
    const tools = members.filter(isLookup)
    if (tools.length < 2) rows.push({ kind: 'item', id: first.id, item: first })
    else rows.push({ kind: 'explored', id: first.id, items: members, tools })
    index = tools.length < 2 ? index + 1 : lastLookup + 1
  }
  return rows
}

/** A path's last part: `retry.ts`. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part !== '')
  return parts.at(-1) ?? path
}

/**
 * "Read retry.ts, net.test.ts", "Explored 8 files · 2 searches", "Searched 3 times". The model chose the files' names:
 * their hidden characters are named.
 */
export function exploredTitle(tools: readonly ToolItem[]): string {
  const files: string[] = []
  let searches = 0
  for (const tool of tools) {
    if (tool.detail.tool === 'read') {
      const name = showControls(baseName(tool.detail.path))
      if (!files.includes(name)) files.push(name)
    } else searches += 1
  }
  const searched = searches === 0 ? '' : searches === 1 ? '1 search' : `${searches} searches`
  if (files.length === 0) return searches === 1 ? 'Searched once' : `Searched ${searches} times`
  const read = files.length <= 3 ? `Read ${files.join(', ')}` : `Explored ${files.length} files`
  return searched === '' ? read : `${read} · ${searched}`
}

// --- Changes, line by line ---

export interface DiffLine {
  readonly op: 'same' | 'removed' | 'added'
  readonly text: string
}

/** Above this many lines on either side the change is shown as all of the old, then all of the new. */
const DIFF_LIMIT = 400

/** The lines of `before` and `after`, as removed, added or the same (the longest common subsequence). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  if (a.length > DIFF_LIMIT || b.length > DIFF_LIMIT) {
    return [...a.map((text) => ({ op: 'removed' as const, text })), ...b.map((text) => ({ op: 'added' as const, text }))]
  }
  // lengths[i][j]: the longest common subsequence of a[i:] and b[j:].
  const lengths: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const row = lengths[i] as number[]
    const below = lengths[i + 1] as number[]
    for (let j = b.length - 1; j >= 0; j -= 1) row[j] = a[i] === b[j] ? (below[j + 1] as number) + 1 : Math.max(below[j] as number, row[j + 1] as number)
  }
  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ op: 'same', text: a[i] as string })
      i += 1
      j += 1
    } else if ((lengths[i + 1]?.[j] ?? 0) >= (lengths[i]?.[j + 1] ?? 0)) {
      lines.push({ op: 'removed', text: a[i] as string })
      i += 1
    } else {
      lines.push({ op: 'added', text: b[j] as string })
      j += 1
    }
  }
  while (i < a.length) lines.push({ op: 'removed', text: a[i++] as string })
  while (j < b.length) lines.push({ op: 'added', text: b[j++] as string })
  return lines
}

// --- The status line ---

/**
 * The status line's text in its parts: what phases.ts writes between backticks (the command of "Running `npm test`")
 * is drawn as code. From the first backtick to the last, so that a command with backticks of its own stays whole. The
 * line carries what the model chose (a command, a file's name, a subagent's label): hidden characters are named.
 */
export function statusParts(text: string): { readonly before: string; readonly code: string | undefined; readonly after: string } {
  const first = text.indexOf('`')
  const last = text.lastIndexOf('`')
  if (first === -1 || last <= first + 1) return { before: showControls(text), code: undefined, after: '' }
  return { before: showControls(text.slice(0, first)), code: showControls(text.slice(first + 1, last)), after: showControls(text.slice(last + 1)) }
}

/** The status line as it is said: its code without the backticks. */
export function statusWords(text: string): string {
  const parts = statusParts(text)
  return parts.code === undefined ? parts.before : `${parts.before}${parts.code}${parts.after}`
}

/**
 * What of the status line is announced when it changes: its phase, its tone, its buttons, and its words up to the
 * first colon or `·` with the numbers left out. "The server is reading this conversation again" is said when the
 * reading of the prompt turns into it; the numbers that move every second are not.
 */
export function statusLead(text: string): string {
  return (text.split(/[:·]/, 1)[0] ?? '').replace(/\d[\d,.]*/g, '#').trim()
}

// --- What a screen reader is told ---

/**
 * The finished sentences of a text being written, after what was already said: up to the last end of a sentence
 * followed by a space or a line break (so that `3.5` or `retry.ts` does not end one), or a blank line. When the text
 * is finished, the rest. `upTo` is where the next call starts.
 */
export function finishedSentences(text: string, from: number, finished: boolean): { readonly said: string; readonly upTo: number } {
  if (from >= text.length) return { said: '', upTo: from }
  let upTo = from
  if (finished) upTo = text.length
  else {
    const ends = /[.!?…](?=\s)|\n\s*\n/g
    ends.lastIndex = from
    for (let match = ends.exec(text); match !== null; match = ends.exec(text)) upTo = match.index + match[0].length
  }
  return { said: spoken(text.slice(from, upTo)), upTo }
}

/** Markdown's marks taken out, for reading aloud. */
export function spoken(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/[*_`#>|~]+/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

// --- Numbers in words ---

/** 0:18, 12:04: the status line's clock. */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = String(seconds % 60).padStart(2, '0')
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`
}

/** 47K, 262K, 900: tokens as the meter says them. */
export function tokensShort(count: number): string {
  if (count < 1000) return String(Math.round(count))
  if (count < 10_000) return `${(Math.round(count / 100) / 10).toString()}K`
  return `${Math.round(count / 1000)}K`
}

/** About 4 min, about 40 s. */
export function aboutDuration(seconds: number): string {
  const s = Math.max(1, Math.round(seconds))
  if (s < 60) return `${s} s`
  const minutes = Math.round(s / 60)
  return minutes === 1 ? '1 min' : `${minutes} min`
}

/** From this many tokens on, the message box says what the whole message adds (PLAN §4.7). */
export const LARGE_MESSAGE_TOKENS = 4000

/**
 * "This message adds about 12K tokens (about a minute)": what the chips put in the message add, when it is a lot;
 * pictures, whose cost the server counts itself, are said apart.
 */
export function messageCost(costs: readonly ChipCost[], readsPerSecond: number | undefined): string | undefined {
  const tokens = costs.reduce((sum, cost) => sum + (cost.inline ? cost.tokens : 0), 0)
  if (tokens < LARGE_MESSAGE_TOKENS) return undefined
  const time = readsPerSecond === undefined || readsPerSecond <= 0 ? '' : ` (about ${aboutDuration(tokens / readsPerSecond)} to read)`
  return `This message adds about ${tokensShort(tokens)} tokens${time}.`
}

/** The context meter: how full the model's window is, and how long it would take the server to read it again. */
export function contextMeter(used: number | undefined, window: number | undefined, readsPerSecond: number | undefined): { readonly percent: number; readonly text: string } | undefined {
  if (used === undefined || window === undefined || window <= 0) return undefined
  const percent = Math.min(100, Math.round((used / window) * 100))
  const reread = readsPerSecond === undefined || readsPerSecond <= 0 ? '' : ` · about ${aboutDuration(used / readsPerSecond)} to re-read if the server forgets this conversation`
  return { percent, text: `${tokensShort(used)} of ${tokensShort(window)} tokens${reread}` }
}

/** The server's state in a few words. */
export function serverWords(server: ServerView): string {
  switch (server.state) {
    case 'unknown':
      return 'not asked yet'
    case 'ok':
      return 'answering'
    case 'loading':
      return 'loading its model'
    case 'switching':
      return 'switching presets'
    case 'unreachable':
      return 'not reachable'
    case 'not-outcrop':
      return "on, but Outcrop isn't answering"
  }
}

/** "Your server reads about 200 tokens a second. Short, specific requests work best." */
export function speedLine(server: ServerView | undefined): string | undefined {
  const speed = server?.readsPerSecond
  if (speed === undefined || speed <= 0) return undefined
  const rounded = speed >= 100 ? Math.round(speed / 10) * 10 : Math.round(speed)
  return `Your server reads about ${rounded.toLocaleString('en-US')} tokens a second. Short, specific requests work best.`
}

/**
 * When something happened, as the sessions list says it: "just now", "12 min ago", "3 h ago", "yesterday", "4 days
 * ago", then the date. `now` and `time` are in ms since 1970.
 */
export function ago(time: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - time) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  return new Date(time).toISOString().slice(0, 10)
}
