// The dialog that confirms an approval leaving the sandbox (or changing a protected file), and a switch to Full
// access. The host raises it (VS Code's own modal dialog, which no page can answer), with the host's own copy of what
// will run, written so that it cannot look like anything else: every line break marked, the folder it runs in
// named, and every character outside printable ASCII as its code point (a Cyrillic letter in a package name can look
// exactly like a Latin one).
import { isCommandTool } from '../../shared/model.ts'
import type { ApprovalItem } from '../../shared/model.ts'
import { markLineBreaks, showCodePoints } from '../../shared/text.ts'
import { lineCount } from '../sessions/tools.ts'
import type { FileChange } from '../sessions/tools.ts'

/** A text with every line break marked (⏎), and every character but printable ASCII as `⟨U+XXXX⟩`. */
export function plainCommand(text: string): string {
  return markLineBreaks(showCodePoints(text))
}

export interface Confirmation {
  readonly message: string
  readonly detail: string
  /** The one button that confirms; closing the dialog refuses. */
  readonly action: string
}

/** Where a call really acts, with symbolic links followed, when that is not what its path says. */
export interface RealLocation {
  readonly path: string
  /** It is outside the session's folder (both real paths). */
  readonly outside: boolean
}

/** What the card was made from, unaltered: the dialog shows it in its own plain form. */
export interface ApprovalSource {
  readonly reason: string | undefined
  readonly change: FileChange | undefined
}

/** What the model wrote is drawn indented behind this mark: nothing it writes can look like the dialog's own lines. */
const QUOTE = '  \u2502 '

/** The most lines an excerpt keeps: its first ones, and its last ones. */
const COMMAND_HEAD = 12
const COMMAND_TAIL = 4
const CHANGE_HEAD = 5
const CHANGE_TAIL = 2
/** The most characters a line of the model's keeps. */
const LINE_LIMIT = 160
/** The most changed files named one by one. */
const FILES_NAMED = 3

/** A text on one line: every line break marked in place (⏎), every character but printable ASCII as its code point. */
export function inline(text: string, limit = 300): string {
  const shown = showCodePoints(text).replace(/\n/g, '\u23CE')
  return shown.length > limit ? `${shown.slice(0, limit)}\u2026 (${shown.length - limit} more characters)` : shown
}

/**
 * The model's text as the dialog quotes it: each line indented behind a mark, cut at {@link LINE_LIMIT} characters,
 * and, when there are more lines than `head + tail`, the first `head` and the last `tail` with a line saying how
 * many are left out.
 */
export function quoted(text: string, head: number, tail: number): string[] {
  const lines = text.split('\n')
  const line = (one: string, last: boolean): string => {
    const shown = showCodePoints(one) + (last ? '' : '\u23CE')
    return `${QUOTE}${shown.length > LINE_LIMIT ? `${shown.slice(0, LINE_LIMIT)}\u2026 (${shown.length - LINE_LIMIT} more characters)` : shown}`
  }
  const all = lines.map((one, index) => line(one, index === lines.length - 1))
  if (lines.length <= head + tail + 1) return all
  const left = lines.length - head - tail
  return [...all.slice(0, head), `${QUOTE}\u2026 ${left} lines left out here: the card shows every line \u2026`, ...all.slice(-tail)]
}

/**
 * The dialog for "Allow once" on a card that needs one. `source` is what the card was made from, unaltered; `real`
 * is where the command runs, or the file is, with symbolic links followed, when the host found that it differs.
 *
 * It has to fit in VS Code's dialog on a small screen, buttons included: where it acts and Fieldbook's warnings come
 * first, and a long command or change is cut to its first and last lines (the card shows them all). What the model
 * wrote is quoted, indented behind a mark, so that it cannot pass for the dialog's own words.
 */
export function approvalConfirmation(item: ApprovalItem, sessionFolder: string | undefined, source: ApprovalSource, real?: RealLocation): Confirmation {
  const lines = item.subject.split('\n').length
  const command = isCommandTool(item.toolName)
  const parts: string[] = []
  if (item.confirmation === 'protected-file') {
    parts.push('Other programs run what is in this file on their own (git, VS Code, direnv and the like), outside the sandbox.')
    if (item.guardReason !== undefined) parts.push(`Fieldbook's guard: ${inline(item.guardReason)}`)
  } else {
    parts.push(command ? 'It runs outside the sandbox: with the network, and with every file you can change.' : 'It acts outside the sandbox: on every file you can change.')
  }
  // Where it acts, and Fieldbook's warnings: first, so that they are in sight whatever follows.
  const folder = command ? (item.runsIn ?? sessionFolder) : undefined
  if (folder !== undefined) parts.push(`In: ${inline(folder)}${real === undefined ? '' : ` (really ${inline(real.path)})`}`)
  if (!command) parts.push(`File: ${inline(item.path ?? item.subject)}${real === undefined ? '' : ` (really ${inline(real.path)})`}`)
  if (item.outsideFolder || real?.outside === true) {
    const within = sessionFolder === undefined ? '' : ` (${inline(sessionFolder)})`
    parts.push(`\u26A0 ${command ? 'It runs' : 'The file is'} outside this session's folder${within}.`)
  }
  if (item.background) parts.push('It keeps running in the background after you allow it.')
  const changed = item.changedFilesItRuns
  for (const path of changed.slice(0, FILES_NAMED)) parts.push(`\u26A0 This session changed ${inline(path)}, which this command runs.`)
  if (changed.length > FILES_NAMED) parts.push(`\u26A0 And ${changed.length - FILES_NAMED} more files this session changed, which this command runs (the card names them).`)
  parts.push('')
  if (command) parts.push(`The command${lines > 1 ? ` (${lines} lines)` : ''}, as the agent wrote it:`, ...quoted(item.subject, COMMAND_HEAD, COMMAND_TAIL))
  if (source.change !== undefined) parts.push(...changeLines(source.change))
  if (source.reason !== undefined) parts.push('The agent says:', `${QUOTE}${inline(source.reason)}`)
  return {
    message: item.confirmation === 'protected-file' ? 'Allow the agent to change this file?' : command ? 'Allow this command to run outside the sandbox?' : 'Allow this change outside the sandbox?',
    detail: parts.join('\n').trim(),
    action: 'Allow once',
  }
}

/** A file change, in the dialog's plain form: each text cut to its first and last lines. */
function changeLines(change: FileChange): string[] {
  const lines = (text: string): string => (lineCount(text) === 1 ? '1 line' : `${lineCount(text)} lines`)
  if (change.kind === 'write') return [`The whole file becomes (${lines(change.newText)}):`, ...quoted(change.newText, CHANGE_HEAD * 2, CHANGE_TAIL)]
  return [
    `Replace${change.replaceAll ? ' every match of' : ''} (${lines(change.oldText)}):`,
    ...quoted(change.oldText, CHANGE_HEAD, CHANGE_TAIL),
    `With (${lines(change.newText)}):`,
    ...quoted(change.newText, CHANGE_HEAD, CHANGE_TAIL),
  ]
}

/**
 * The dialog for switching a session, or starting one, in Full access (dsh's `danger-full-access`: no sandbox, and an
 * approval policy of `never`), naming what it allows, as it is at the pinned dsh.
 */
export function fullAccessConfirmation(folder: string | undefined, starting: boolean): Confirmation {
  return {
    message: starting ? 'Start a session in Full access?' : 'Switch this session to Full access?',
    detail: [
      'In Full access the agent works without the sandbox and never asks you:',
      '• every command it runs can use the network, reach your desktop session, and read or change every file you can, anywhere;',
      "• its file tools can change any file you can, but for the files other programs run (.git, .vscode, .envrc and the like), which it then may not change at all, since nobody is asked;",
      "• Undo covers this folder only, and Fieldbook's always-allow rules do not apply.",
      '',
      `It holds for this ${starting ? 'new ' : ''}session alone, until you choose another mode for it; other sessions keep their own. The panel shows it in red all the while.`,
      ...(folder === undefined ? [] : ['', `Folder: ${inline(folder)}`]),
    ].join('\n'),
    action: starting ? 'Start in Full access' : 'Switch to Full access',
  }
}
