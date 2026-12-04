// `@changes` (PLAN §4.7): the uncommitted changes, as `git diff HEAD` writes them, from VS Code's own Git (Fieldbook
// runs no git of its own on the project: a repository's configuration can make git run commands, and VS Code's Git
// already runs it there). Only files inside the session's folder are sent: a folder inside a larger repository sends
// its own. The changes of files whose names say they hold secrets are not read, and are named; so are the files past
// the size limit. New files git does not track are named, not sent.
import { isSecretName } from './secrets.ts'

/** The most characters of changes one chip carries. */
export const MAX_CHANGES = 60_000

/** The first line of what `@changes` sends. */
export const CHANGES_HEADER = 'The uncommitted changes in this folder (git diff HEAD):'

/** The folder's repository's changes, as VS Code's Git gives them (paths relative to the repository's root). */
export interface Changes {
  /** The folder's path from the repository's root, `''` when it is the root; `/` between its parts. */
  readonly prefix: string
  /** Files that differ from HEAD, staged or not. */
  readonly changed: readonly string[]
  /** New files git does not track. */
  readonly untracked: readonly string[]
  /** One file's `git diff HEAD`. */
  diff(path: string): Promise<string>
}

/** What `@changes` sends. */
export interface ChangesText {
  readonly text: string
  /** Files whose changes are in the text. */
  readonly files: number
}

/**
 * The changes inside the folder, for the message: each file's diff, but those of files whose names say they hold
 * secrets (never read) and those past the size limit, which are named.
 * @returns `undefined` when nothing in the folder changed.
 */
export async function changesText(changes: Changes): Promise<ChangesText | undefined> {
  const under = changes.prefix === '' ? '' : `${changes.prefix.replace(/\/+$/, '')}/`
  const inside = (path: string): boolean => under === '' || path.startsWith(under)
  const secret: string[] = []
  const tooLarge: string[] = []
  const sent: string[] = []
  let size = 0
  for (const path of [...new Set(changes.changed)].filter(inside).sort()) {
    const shown = path.slice(under.length)
    if (isSecretName(path)) {
      secret.push(shown)
      continue
    }
    if (size >= MAX_CHANGES) {
      tooLarge.push(shown)
      continue
    }
    const diff = await changes.diff(path)
    if (diff.trim() === '') continue
    if (size + diff.length > MAX_CHANGES) {
      tooLarge.push(shown)
      continue
    }
    size += diff.length
    sent.push(diff.replace(/\n?$/, '\n'))
  }
  const newFiles = changes.untracked.filter(inside).map((path) => path.slice(under.length))
  if (sent.length === 0 && secret.length === 0 && tooLarge.length === 0 && newFiles.length === 0) return undefined
  const notes: string[] = []
  if (under !== '') notes.push(`Paths are relative to the repository's root; this folder is ${changes.prefix}.`)
  if (secret.length > 0) notes.push(`Left out, as their names say they may hold secrets: ${secret.join(', ')}. Attach one on its own to send it.`)
  if (tooLarge.length > 0) notes.push(`Left out, past ${MAX_CHANGES.toLocaleString('en-US')} characters: ${tooLarge.join(', ')}.`)
  if (newFiles.length > 0) notes.push(`New files git does not track (not shown): ${newFiles.slice(0, 50).join(', ')}${newFiles.length > 50 ? `, and ${newFiles.length - 50} more` : ''}.`)
  let fence = '```'
  while (sent.some((text) => text.includes(fence))) fence += '`'
  const body = sent.length === 0 ? [] : [`${fence}diff`, sent.join('').replace(/\n$/, ''), fence]
  return { text: [CHANGES_HEADER, ...notes, ...body].join('\n'), files: sent.length }
}
