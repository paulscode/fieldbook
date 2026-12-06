// What a tool call is, for the panel: its kind, a one-line title, and the details its card shows. Read from the
// call's name and arguments (as the model wrote them) and, once it finished, from dsh's result.
//
// The tool names are dsh's at the pinned version, as Fieldbook's presets mount them (shared/src/presets.ts): bash (pwsh on Windows),
// read, read_image, write, edit, glob, grep, job_output, job_list, job_kill, todo_write, and the tools that are not
// drawn as tool cards (ask_user_question, exit_plan_mode). Anything else is drawn as "other", by its name.
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { COMMAND_TOOLS } from '../../shared/model.ts'
import type { FileDiff, LineRange, ProposedChange, Todo, ToolDetail, ToolKind, ToolState } from '../../shared/model.ts'
import { showCodePoints, showControls } from '../../shared/text.ts'
import { isInside, resolveWorkdir } from '../paths.ts'

/** The arguments of a call, parsed; `undefined` while they are incomplete or when they are not a JSON object. */
export function parseArguments(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const COMMANDS = new Set(COMMAND_TOOLS)
const READS = new Set(['read', 'read_image'])
const EDITS = new Set(['edit', 'write'])
const SEARCHES = new Set(['grep', 'glob'])
const JOBS = new Set(['job_output', 'job_list', 'job_kill'])
const TODOS = new Set(['todo_write'])

/** The kind of a tool, by its name. MCP tools carry their server in the name, so web tools are found by a part of it. */
export function toolKind(name: string): ToolKind {
  if (COMMANDS.has(name)) return 'command'
  if (READS.has(name)) return 'read'
  if (EDITS.has(name)) return 'edit'
  if (SEARCHES.has(name)) return 'search'
  if (JOBS.has(name)) return 'job'
  if (TODOS.has(name)) return 'todo'
  if (/web_search|search_web|web_fetch|fetch_url|open_page/.test(name)) return 'web'
  return 'other'
}

/** The longest arguments text an "other" card carries. */
const ARGUMENTS_LIMIT = 2000

/** A diff side longer than this is cut short in the model; the counts are made from the whole. */
const DIFF_TEXT_LIMIT = 8000

/** The longest text of a proposed change the model carries, each side. */
const PROPOSED_TEXT_LIMIT = 6000

/** Where a call starts from: the session's folder, and the agent's working folder when the call was written. */
export interface Whereabouts {
  readonly folder: string | undefined
  readonly directory: string | undefined
}

/**
 * What the panel knows of a call from its name and arguments. `args` is `undefined` while the model is still
 * writing them (the raw text so far is in `raw`). Paths are resolved as dsh resolves them: against the agent's working
 * folder.
 */
export function detailOf(name: string, args: Record<string, unknown> | undefined, raw: string, where: Whereabouts = { folder: undefined, directory: undefined }): ToolDetail {
  const kind = toolKind(name)
  const text = (key: string): string | undefined => (typeof args?.[key] === 'string' ? (args[key] as string) : undefined)
  switch (kind) {
    case 'command': {
      // Where it runs is known once the arguments are: a `workdir` may still be on its way.
      const runsIn = args === undefined ? undefined : resolveWorkdir(text('workdir'), where.directory)
      return {
        tool: 'command',
        command: text('command') ?? partialString(raw, 'command') ?? '',
        description: text('description'),
        fullAccess: args?.['sandbox_permissions'] === 'danger-full-access',
        runsIn,
        outsideFolder: isOutside(runsIn, where.folder),
        exitCode: undefined,
        background: args?.['run_in_background'] === true,
      }
    }
    case 'read': {
      const offset = whole(args?.['offset'])
      const limit = whole(args?.['limit'])
      const lines: LineRange | undefined = offset === undefined ? undefined : { start: offset, end: limit === undefined ? offset : offset + limit - 1 }
      return { tool: 'read', path: resolvedPath(text('file_path') ?? text('path') ?? partialString(raw, 'file_path') ?? '', where.directory), lines }
    }
    case 'edit':
      return {
        tool: 'edit',
        path: resolvedPath(text('file_path') ?? partialString(raw, 'file_path') ?? '', where.directory),
        added: 0,
        removed: 0,
        created: false,
        diffs: [],
        proposed: proposedChange(name, args),
      }
    case 'search':
      return { tool: 'search', pattern: text('pattern') ?? partialString(raw, 'pattern') ?? '', path: text('path') ?? text('include'), found: undefined }
    case 'todo':
      return { tool: 'todo', todos: todosOf(args?.['todos']) }
    case 'job':
      return { tool: 'job', jobId: text('job_id') }
    case 'web':
      return { tool: 'web', query: text('query'), url: text('url') }
    case 'other':
      return { tool: 'other', arguments: raw.length > ARGUMENTS_LIMIT ? `${raw.slice(0, ARGUMENTS_LIMIT)}…` : raw }
  }
}

/** The change an `edit` or `write` call asks for, whole and as the model wrote it. */
export interface FileChange {
  readonly kind: 'edit' | 'write'
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
}

/** The change an `edit` or `write` call asks for, from its arguments; `undefined` while they are incomplete. */
export function changeOf(name: string, args: Record<string, unknown> | undefined): FileChange | undefined {
  if (args === undefined) return undefined
  if (name === 'write') return typeof args['content'] === 'string' ? { kind: 'write', oldText: '', newText: args['content'], replaceAll: false } : undefined
  if (name !== 'edit' || typeof args['old_string'] !== 'string' || typeof args['new_string'] !== 'string') return undefined
  return { kind: 'edit', oldText: args['old_string'], newText: args['new_string'], replaceAll: args['replace_all'] === true }
}

/** Lines of a text, a last line break not starting another. */
export function lineCount(text: string): number {
  return text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** The change an `edit` or `write` call asks for, as the panel carries it: hidden characters named, long texts cut. */
export function proposedChange(name: string, args: Record<string, unknown> | undefined): ProposedChange | undefined {
  const change = changeOf(name, args)
  if (change === undefined) return undefined
  const cut = (text: string): { text: string; cut: number } =>
    text.length > PROPOSED_TEXT_LIMIT ? { text: text.slice(0, PROPOSED_TEXT_LIMIT), cut: text.length - PROPOSED_TEXT_LIMIT } : { text, cut: 0 }
  const old = cut(change.oldText)
  const next = cut(change.newText)
  return {
    kind: change.kind,
    oldText: showControls(old.text),
    newText: showControls(next.text),
    replaceAll: change.replaceAll,
    oldLines: lineCount(change.oldText),
    newLines: lineCount(change.newText),
    oldCut: old.cut,
    newCut: next.cut,
  }
}

/** The to-do list a `todo_write` call sets. */
export function todosOf(value: unknown): Todo[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): Todo[] => {
    if (typeof entry !== 'object' || entry === null) return []
    const { content, status } = entry as Record<string, unknown>
    return typeof content === 'string' ? [{ content, status: typeof status === 'string' ? status : 'pending' }] : []
  })
}

/** A path as the panel shows it: relative to the session's folder when it is inside it. */
export function shownPath(path: string, cwd: string | undefined): string {
  if (cwd === undefined || !isAbsolute(path) || !isInside(path, cwd)) return path
  const inside = relative(cwd, path)
  return inside === '' ? path : inside
}

/**
 * A file tool's path as dsh resolves it at the pin (dsh-fs-local's expandHomePrefix and localDisplayPath): a leading
 * `~/` (or `~` alone) is the home folder; a relative path is joined to the agent's working folder; and a path with a
 * `..` part is kept as written, because dsh lets the system walk it, through any link on the way (`l/../config`,
 * where `l` leads into `.git/hooks`, is `.git/config` to dsh, not `config`). Anything else is normalized.
 */
export function resolvedPath(path: string, directory: string | undefined): string {
  if (path === '') return path
  const expanded = path === '~' || path.startsWith('~/') ? `${homedir()}${path.slice(1)}` : path
  if (isAbsolute(expanded)) return hasParentPart(expanded) ? expanded : resolve(expanded)
  if (directory === undefined) return expanded
  const raw = `${directory}/${expanded}`
  return hasParentPart(raw) ? raw : resolve(directory, expanded)
}

/** A path with a `..` part. */
function hasParentPart(path: string): boolean {
  return /(?:^|\/)\.\.(?:\/|$)/.test(path)
}

/**
 * A file tool's path as the model wrote it that the panel cannot name for certain by its spelling: one with a `..`
 * part (the system walks it through links) or one that starts with `~` (the home folder of whoever runs dsh). The
 * card says so, and no rule answers for such a path.
 */
export function isUnclearPath(path: string): boolean {
  return path === '~' || path.startsWith('~') || hasParentPart(path)
}

/** `path` is known, and outside the session's folder. */
export function isOutside(path: string | undefined, folder: string | undefined): boolean {
  return path !== undefined && folder !== undefined && isAbsolute(path) && !isInside(path, folder)
}

/**
 * The one-line title of a call: what happened, once it is done; what is happening, before. What the model wrote in
 * it has its hidden characters named, and a command's every character but printable ASCII shown as its code point:
 * a title is drawn among Fieldbook's own words.
 */
export function titleOf(name: string, detail: ToolDetail, cwd: string | undefined, state: ToolState): string {
  return showControls(rawTitle(name, detail, cwd, state))
}

function rawTitle(name: string, detail: ToolDetail, cwd: string | undefined, state: ToolState): string {
  switch (detail.tool) {
    case 'command': {
      const trimmed = detail.command.trim()
      if (trimmed === '') return 'Command'
      const end = trimmed.indexOf('\n')
      return end === -1 ? `$ ${showCodePoints(trimmed)}` : `$ ${showCodePoints(trimmed.slice(0, end))} …`
    }
    case 'read': {
      if (detail.path === '') return 'Reading a file'
      const what = `${shownPath(detail.path, cwd)}${linesText(detail.lines)}`
      return state === 'failed' ? `Could not read ${what}` : `Read ${what}`
    }
    case 'edit': {
      const path = shownPath(detail.path, cwd)
      if (path === '') return 'Editing a file'
      if (state === 'failed') return `Could not ${name === 'write' ? 'write' : 'edit'} ${path}`
      if (state !== 'done') return `${name === 'write' ? 'Writing' : 'Editing'} ${path}`
      return `${detail.created ? 'Created' : 'Edited'} ${path}`
    }
    case 'search':
      return name === 'glob' ? `Looked for files ${quoted(detail.pattern)}` : `Searched for ${quoted(detail.pattern)}`
    case 'todo':
      return 'Updated the to-do list'
    case 'job':
      return name === 'job_kill' ? 'Stopped a background command' : name === 'job_list' ? 'Listed background commands' : 'Read a background command\'s output'
    case 'web':
      return detail.query !== undefined ? `Searched the web for ${quoted(detail.query)}` : detail.url !== undefined ? `Opened ${detail.url}` : 'Used the web'
    case 'other':
      return otherTitle(name, parseArguments(detail.arguments), state)
  }
}

/** Titles for dsh's tools that have no card of their own. */
function otherTitle(name: string, args: Record<string, unknown> | undefined, state: ToolState): string {
  const said = (key: string): string | undefined => {
    const value = args?.[key]
    return typeof value === 'string' && value.trim() !== '' ? firstLine(value) : undefined
  }
  switch (name) {
    case 'subagent':
    case 'subagent_fork': {
      const what = said('description') ?? said('name')
      return what === undefined ? 'Started a subagent' : `Started a subagent: ${what}`
    }
    case 'wait_agent':
      return 'Waited for a subagent'
    case 'send_message': {
      const to = said('agent')
      return to === undefined ? 'Sent a message to a subagent' : `Sent a message to ${to}`
    }
    case 'list_agents':
      return 'Listed the subagents'
    case 'skill': {
      const skill = said('name')
      return skill === undefined ? 'Used a skill' : `Used the skill ${skill}`
    }
    case 'working_directory': {
      // With `cd`, it moves the agent's working folder: where its commands run from then on.
      const to = said('cd')
      if (to === undefined) return 'Checked the working folder'
      if (state === 'failed') return `Could not change the working folder to ${to}`
      return state === 'done' ? `Changed the working folder to ${to}` : `Changing the working folder to ${to}`
    }
    case 'create_goal':
      return 'Set a goal'
    case 'update_goal':
      return 'Updated the goal'
    case 'get_goal':
      return 'Read the goal'
    case 'workflow':
      return 'Ran a workflow'
    default:
      return name
  }
}

function linesText(lines: LineRange | undefined): string {
  if (lines === undefined) return ''
  return lines.start === lines.end ? `:${lines.start}` : `:${lines.start}–${lines.end}`
}

function quoted(text: string): string {
  const line = firstLine(text)
  return `"${line.length > 80 ? `${line.slice(0, 80)}…` : line}"`
}

function firstLine(text: string): string {
  const trimmed = text.trim()
  const end = trimmed.indexOf('\n')
  return end === -1 ? trimmed : `${trimmed.slice(0, end)} …`
}

function whole(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * A string argument from arguments still being written (`{"command":"npm te`), so that a card being prepared can
 * already say what it is about. Only plain characters are taken; an escape ends it.
 */
export function partialString(raw: string, key: string): string | undefined {
  const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(raw)
  if (match === null) return undefined
  try {
    return JSON.parse(`"${(match[1] ?? '').replace(/\\$/, '')}"`) as string
  } catch {
    return undefined
  }
}

// --- What a result says ---

export interface ResultFacts {
  readonly failed: boolean
  /** The tool's text answer. */
  readonly output: string
  readonly diffs: readonly FileDiff[]
  /** A file tool's path, as dsh reports it (absolute). */
  readonly path: string | undefined
  readonly created: boolean
  /** Matches or files a search found. */
  readonly found: number | undefined
  /** A command's exit code, from the `[exit code: N]` dsh adds to its output. */
  readonly exitCode: number | undefined
  /** dsh's own name for a failure (`FS_EDIT_NOT_FOUND`, `INVALID_ARGS`, …). */
  readonly errorCode: string | undefined
  /** dsh stopped the call with its turn: before it began, or while it ran. */
  readonly aborted: boolean
  /** Where a command ran, as dsh reports it. */
  readonly cwd: string | undefined
}

/** dsh's code for a command that could not run because no sandbox can start on this system. */
export const SANDBOX_UNAVAILABLE = 'SANDBOX_UNAVAILABLE'

/** Read a `tool/result` event's data. */
export function resultFacts(data: Record<string, unknown>): ResultFacts {
  const message = record(data['message'])
  const meta = record(data['meta'])
  const error = record(data['error'])
  const output = textOfContent(message['content'])
  const diffs = Array.isArray(meta['diffs'])
    ? meta['diffs'].flatMap((diff): FileDiff[] => {
        const fields = record(diff)
        const path = fields['path']
        const oldText = fields['oldText']
        const newText = fields['newText']
        return typeof path === 'string' && typeof oldText === 'string' && typeof newText === 'string' ? [{ path, oldText, newText }] : []
      })
    : []
  const total = meta['total']
  const paths = meta['paths']
  const marker = /\[exit code: (-?\d+)\]\s*$/.exec(output)
  return {
    failed: message['isError'] === true,
    output,
    diffs,
    path: typeof meta['path'] === 'string' ? meta['path'] : undefined,
    created: meta['operation'] === 'create',
    found: typeof total === 'number' ? total : Array.isArray(paths) ? paths.length : undefined,
    exitCode: marker === null ? undefined : Number(marker[1]),
    errorCode: typeof error['code'] === 'string' ? error['code'] : undefined,
    aborted: error['code'] === 'ABORTED' || error['code'] === 'ABORTED_BEFORE_DISPATCH',
    cwd: typeof meta['cwd'] === 'string' && isAbsolute(meta['cwd']) ? meta['cwd'] : undefined,
  }
}

/** The text blocks of a message's content, joined. */
export function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.flatMap((block) => (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string' ? [(block as { text: string }).text] : [])).join('')
}

/** Diffs as the model carries them: each side cut short past a limit, with a mark. */
export function shortDiffs(diffs: readonly FileDiff[]): FileDiff[] {
  const cut = (text: string): string => (text.length > DIFF_TEXT_LIMIT ? `${text.slice(0, DIFF_TEXT_LIMIT)}…` : text)
  return diffs.map((diff) => ({ path: diff.path, oldText: cut(diff.oldText), newText: cut(diff.newText) }))
}

/** Lines added and removed between two texts: a longest-common-subsequence diff, by line. */
export function lineChanges(oldText: string, newText: string): { added: number; removed: number } {
  const before = oldText === '' ? [] : oldText.split('\n')
  const after = newText === '' ? [] : newText.split('\n')
  // Lines both begin and end with are the same; the rest is compared.
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1
    endAfter -= 1
  }
  const a = before.slice(start, endBefore)
  const b = after.slice(start, endAfter)
  if (a.length === 0 || b.length === 0 || a.length * b.length > 4_000_000) return { added: b.length, removed: a.length }
  let previous = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    const row = new Array<number>(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j += 1) row[j] = a[i - 1] === b[j - 1] ? (previous[j - 1] ?? 0) + 1 : Math.max(previous[j] ?? 0, row[j - 1] ?? 0)
    previous = row
  }
  const common = previous[b.length] ?? 0
  return { added: b.length - common, removed: a.length - common }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
