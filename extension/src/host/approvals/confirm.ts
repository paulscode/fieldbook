// The dialog that confirms an approval leaving the sandbox (or changing a protected file), and a switch to Full
// access. The host raises it (VS Code's own modal dialog, which no page can answer), with the host's own copy of what
// will run, written so that it cannot look like anything else: every line break marked, the folder it runs in
// named, and every character outside printable ASCII as its code point (a Cyrillic letter in a package name can look
// exactly like a Latin one).
import type { ApprovalItem } from '../../shared/model.ts'
import { lineCount } from '../sessions/tools.ts'
import type { FileChange } from '../sessions/tools.ts'

/** A text with every line break marked (⏎), and every character but printable ASCII as `⟨U+XXXX⟩`. */
export function plainCommand(text: string): string {
  let out = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\n') out += '⏎\n'
    else if (code >= 0x20 && code <= 0x7e) out += character
    else if (character === '\t') out += '⟨TAB⟩'
    else out += `⟨U+${code.toString(16).toUpperCase().padStart(4, '0')}⟩`
  }
  return out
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

/**
 * The dialog for "Allow once" on a card that needs one. `source` is what the card was made from, unaltered; `real`
 * is where the command runs, or the file is, with symbolic links followed, when the host found that it differs.
 */
export function approvalConfirmation(item: ApprovalItem, sessionFolder: string | undefined, source: ApprovalSource, real?: RealLocation): Confirmation {
  const lines = item.subject.split('\n').length
  const command = item.toolName === 'bash'
  const parts: string[] = []
  if (item.confirmation === 'protected-file') {
    parts.push('Other programs run what is in this file on their own (git, VS Code, direnv and the like), outside the sandbox.')
  } else {
    parts.push(command ? 'It runs outside the sandbox: with the network, and with every file you can change.' : 'It acts outside the sandbox: on every file you can change.')
  }
  parts.push('')
  parts.push(command ? `Command${lines > 1 ? ` (${lines} lines)` : ''}:` : 'File:')
  parts.push(plainCommand(command ? item.subject : (item.path ?? item.subject)))
  if (!command && real !== undefined) parts.push(`(really ${plainCommand(real.path)})`)
  parts.push('')
  const folder = command ? (item.runsIn ?? sessionFolder) : undefined
  if (folder !== undefined) parts.push(`In: ${plainCommand(folder)}${real === undefined ? '' : ` (really ${plainCommand(real.path)})`}`)
  if (item.outsideFolder || real?.outside === true) {
    const within = sessionFolder === undefined ? '' : ` (${plainCommand(sessionFolder)})`
    parts.push(`\u26A0 ${command ? 'It runs' : 'The file is'} outside this session's folder${within}.`)
  }
  if (item.background) parts.push('It keeps running in the background after you allow it.')
  if (source.change !== undefined) parts.push('', ...changeLines(source.change))
  for (const path of item.changedFilesItRuns) parts.push(`⚠ This session changed ${plainCommand(path)}, which this command runs.`)
  if (source.reason !== undefined) parts.push(`The agent says: "${plainCommand(source.reason)}"`)
  return {
    message: item.confirmation === 'protected-file' ? 'Allow the agent to change this file?' : command ? 'Allow this command to run outside the sandbox?' : 'Allow this change outside the sandbox?',
    detail: parts.join('\n').trim(),
    action: 'Allow once',
  }
}

/** The longest part of each text of a change the dialog shows. */
const DIALOG_CHANGE_LIMIT = 1500

/** A file change, in the dialog's plain form. */
function changeLines(change: FileChange): string[] {
  const lines = (text: string): string => (lineCount(text) === 1 ? '1 line' : `${lineCount(text)} lines`)
  const part = (text: string): string[] => {
    const left = text.length - DIALOG_CHANGE_LIMIT
    return [plainCommand(text.slice(0, DIALOG_CHANGE_LIMIT)), ...(left > 0 ? [`(and ${left} more characters, not shown here)`] : [])]
  }
  if (change.kind === 'write') return [`The whole file becomes (${lines(change.newText)}):`, ...part(change.newText)]
  return [`Replace${change.replaceAll ? ' every match of' : ''} (${lines(change.oldText)}):`, ...part(change.oldText), `With (${lines(change.newText)}):`, ...part(change.newText)]
}

/** The dialog for switching a session, or starting one, in Full access. */
export function fullAccessConfirmation(folder: string | undefined, starting: boolean): Confirmation {
  return {
    message: starting ? 'Start a session in Full access?' : 'Switch this session to Full access?',
    detail: [
      'In Full access the agent works without the sandbox and never asks: its commands use the network and can change every file you can, and so can its own file tools.',
      ...(folder === undefined ? [] : ['', `Folder: ${plainCommand(folder)}`]),
    ].join('\n'),
    action: starting ? 'Start in Full access' : 'Switch to Full access',
  }
}
