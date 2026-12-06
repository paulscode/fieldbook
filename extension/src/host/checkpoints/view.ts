// What each turn changed, from the agent's checkpoints (PLAN §4.6), in the panel's words: the turn summary's line and
// its warnings and limits, the undo dialog's text, and the note the next message carries about an undo. Pure: the host
// gives it what the agent said.
import type { CheckpointAvailability, TurnCheckpoint, UndoEntry, UndoOutcome, UndoPlan } from '@fieldbook/shared'
import type { CheckpointsView, TurnChanges } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'
export { changedText } from '../../shared/summary.ts'

/** The most files a turn summary lists; the rest are counted. */
export const LISTED_FILES = 50

/** The most file names a dialog names in one list. */
const NAMED = 12

/** A path as the panel and VS Code's dialogs show it: every hidden character named, line breaks too. */
export function shownPath(path: string): string {
  return showControls(path).replace(/\n/g, '⟨LF⟩')
}

/** Why checkpoints are off for a folder, in the panel's words (PLAN §4.12); `undefined` when they work. */
export function offText(availability: CheckpointAvailability): string | undefined {
  if (availability.available) return undefined
  switch (availability.problem) {
    case 'no-git':
      return process.platform === 'win32'
        ? 'Undo is off: it needs Git for Windows, installed for everyone (in Program Files) or in your own Programs folder. Install it, then open the panel again.'
        : "Undo is off: it needs git. Install it with your system's package manager, then open the panel again."
    case 'off':
      return 'Undo is off: checkpoints are turned off in Fieldbook\'s configuration ("checkpoints" in config.json).'
    case 'folder-refused':
      return 'Undo is off in this folder: Fieldbook takes no snapshots of a folder it opens no session in.'
    default:
      return `Undo is off in this folder: ${availability.message ?? 'its checkpoints could not be read.'}`
  }
}

/** The view of one turn's checkpoint. `canBranch`: an earlier turn's end exists to branch from. */
export function turnChanges(record: TurnCheckpoint, canBranch: boolean, maxFileMB: number): TurnChanges {
  const notes: string[] = []
  if (record.state === 'unavailable') notes.push(problemText(record))
  if (record.late) notes.push("The snapshot before this turn was finished after its first tool had begun: what it changed first may not show here, and may not be undone.")
  if (record.skipped.length > 0) {
    const names = record.skipped.slice(0, 3).map(shownPath).join(', ')
    notes.push(`${record.skipped.length === 1 ? 'A file' : `${record.skipped.length} files`} larger than ${maxFileMB} MB ${record.skipped.length === 1 ? 'is' : 'are'} not covered: ${names}${record.skipped.length > 3 ? ', …' : ''}.`)
  }
  if (record.overlap !== null) {
    const who = record.overlap.sessions > 0 ? (record.overlap.sessions === 1 ? 'Another session ran in this folder meanwhile' : `${record.overlap.sessions} other sessions ran in this folder meanwhile`) : 'A background command of another session was still running'
    notes.push(`${who}: a change a command made cannot be told apart, so undo asks about those files.`)
  }
  // Every protected change, of the whole turn (not only the files listed), shown up to a screenful.
  const allProtected = [...record.protectedFiles, ...record.protectedGit, ...record.newRepos.map((folder) => `${folder}/.git`)]
  const protectedFiles = allProtected.slice(0, LISTED_FILES).map(shownPath)
  if (allProtected.length > LISTED_FILES) protectedFiles.push(`and ${allProtected.length - LISTED_FILES} more`)
  return {
    turn: record.turn,
    state: record.state,
    files: record.files.slice(0, LISTED_FILES).map((file) => ({ path: shownPath(file.path), status: file.status, added: file.added ?? undefined, removed: file.removed ?? undefined, protected: file.protected })),
    filesTotal: record.filesTotal,
    added: record.added,
    removed: record.removed,
    protected: protectedFiles,
    notes,
    undone: record.undoneAt !== null,
    canBranch,
  }
}

function problemText(record: TurnCheckpoint): string {
  switch (record.problem) {
    case 'too-many-files':
      return 'No checkpoint: this folder has more files than snapshots take (200,000, leaving out what .gitignore does).'
    case 'no-git':
      return 'No checkpoint: undo needs git.'
    case 'off':
      return 'No checkpoint: checkpoints are turned off.'
    case 'folder-refused':
      return 'No checkpoint: Fieldbook takes no snapshots of this folder.'
    case 'missed':
      return 'No checkpoint: the agent was not watching when this turn began.'
    default:
      return `No checkpoint: ${record.message ?? 'the snapshot failed.'}`
  }
}

/** The panel's view of the open session's checkpoints. */
export function checkpointsView(availability: CheckpointAvailability, turns: readonly TurnCheckpoint[], branchable: (turn: number) => boolean, maxFileMB: number): CheckpointsView {
  return { off: offText(availability), turns: turns.map((record) => turnChanges(record, branchable(record.turn), maxFileMB)) }
}

/** Names for a dialog, each quoted so that where one ends is plain whatever its characters. */
function names(paths: readonly string[]): string {
  const shown = paths.slice(0, NAMED).map((path) => `“${shownPath(path)}”`)
  return paths.length > NAMED ? `${shown.join(', ')} and ${paths.length - NAMED} more` : shown.join(', ')
}

/** What the person ticks in the undo's list: the files whose owner is not the turn, none ticked to begin with. */
export function undecidedEntries(plan: UndoPlan): UndoEntry[] {
  return plan.entries.filter((entry) => entry.owner !== 'turn')
}

/** One line of the list of files to tick: why it is asked about. */
export function undecidedReason(entry: UndoEntry): string {
  const what = entry.action === 'delete' ? 'made' : 'changed'
  return entry.owner === 'other' ? `${what} by another session's file tools` : `${what} while another session ran: a command of either could have done it`
}

/**
 * The undo dialog: its message and its detail, saying what will happen before it does (PLAN §4.6): what changed since
 * first ("You changed retry.ts after this turn. Undo will discard that too."), then what is put back and what is
 * removed, what is left, what undo never touches, and its limits.
 */
export function undoDialog(plan: UndoPlan, ticked: ReadonlySet<string>, options: { readonly branch: boolean; readonly maxFileMB: number }): { readonly message: string; readonly detail: string } {
  const chosen = plan.entries.filter((entry) => entry.owner === 'turn' || ticked.has(entry.path))
  const left = plan.entries.filter((entry) => entry.owner !== 'turn' && !ticked.has(entry.path))
  const lines: string[] = []
  const since = chosen.filter((entry) => entry.changedSince).map((entry) => entry.path)
  if (since.length > 0) lines.push(`${since.length === 1 ? `You changed ${names(since)}` : `${names(since)} changed`} after this turn. Undo will discard that too.`)
  const restore = chosen.filter((entry) => entry.action === 'restore').map((entry) => entry.path)
  const remove = chosen.filter((entry) => entry.action === 'delete').map((entry) => entry.path)
  if (restore.length > 0) lines.push(`Put back as before the turn: ${names(restore)}.`)
  if (remove.length > 0) lines.push(`Removed, as the turn made ${remove.length === 1 ? 'it' : 'them'}: ${names(remove)}.`)
  const protectedChosen = chosen.filter((entry) => entry.protected).map((entry) => entry.path)
  if (protectedChosen.length > 0) lines.push(`Among them, files whose contents other programs run: ${names(protectedChosen)}.`)
  if (left.length > 0) lines.push(`Left as they are (not ticked): ${names(left.map((entry) => entry.path))}.`)
  if (plan.notRestorable.length > 0) lines.push(`Not put back: ${plan.notRestorable.slice(0, NAMED).map((item) => `“${shownPath(item.path)}” (${item.why.replace(/\.$/, '')})`).join('; ')}.`)
  if (plan.protectedGit.length > 0) lines.push(`The turn changed ${names(plan.protectedGit)}. Undo never writes into .git: look at ${plan.protectedGit.length === 1 ? 'it' : 'them'} yourself.`)
  if (plan.newRepos.length > 0) lines.push(`It made ${plan.newRepos.length === 1 ? 'a repository' : 'repositories'} of ${plan.newRepos.length === 1 ? 'its' : 'their'} own (a .git folder): ${names(plan.newRepos)}. Undo leaves ${plan.newRepos.length === 1 ? 'it' : 'them'}.`)
  if (plan.late) lines.push('The snapshot before this turn was finished after its first tool had begun: what it changed first may not be undone.')
  lines.push(`Files .gitignore leaves out, and files over ${options.maxFileMB} MB, are not covered. The conversation is not rewound: your next message tells the agent what was undone.`)
  if (options.branch) lines.push('Then a new session starts from the conversation as it was before this turn.')
  const count = chosen.length
  const message = count === 0 ? 'Nothing of this turn would be undone.' : `Undo ${count === 1 ? 'the change' : `the ${count} changes`} this turn made to files?`
  return { message, detail: lines.join('\n\n') }
}

/**
 * The note the next message to the session carries, so that the agent knows its files are not as the conversation
 * left them (the conversation is not rewound). Plain words; paths as they are, each quoted.
 */
export function undoNote(turn: number, outcome: UndoOutcome): string | undefined {
  if (outcome.restored.length === 0 && outcome.deleted.length === 0) return undefined
  const quoted = (paths: readonly string[]): string => paths.slice(0, 40).map((path) => JSON.stringify(path)).join(', ') + (paths.length > 40 ? `, and ${paths.length - 40} more` : '')
  const parts: string[] = []
  if (outcome.restored.length > 0) parts.push(`put back as they were before that turn: ${quoted(outcome.restored)}`)
  if (outcome.deleted.length > 0) parts.push(`removed, as that turn made them: ${quoted(outcome.deleted)}`)
  return `(Fieldbook: I undid the file changes of an earlier turn of this conversation, turn ${turn}. Files ${parts.join("; files ")}. The conversation above still shows those changes; the files no longer have them.)`
}
