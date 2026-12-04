// What the supervisor tells a client about checkpoints (PLAN §4.6), on its control socket: plain JSON, read back with
// the parsers in changes.ts. Paths are relative to the session's folder, with `/` between parts, as git names them.

/** One file a turn changed, however it was changed. */
export interface ChangedFile {
  readonly path: string
  /** `added`: the turn created it; `deleted`: it removed it; `modified`; `type`: a file became a link or the reverse. */
  readonly status: 'added' | 'modified' | 'deleted' | 'type'
  /** Lines added and removed; `null` for a file that is not text. */
  readonly added: number | null
  readonly removed: number | null
  /** A file other programs run what is in (A11): .vscode, .envrc, .devcontainer, .husky, a workspace file. */
  readonly protected: boolean
}

/**
 * Why a turn has no checkpoint, or only part of one.
 * - `no-git`: git is not installed (or is older than 2.25).
 * - `off`: checkpoints are turned off in Fieldbook's configuration.
 * - `folder-refused`: a folder Fieldbook does not open sessions in (the home folder, a system folder, ...).
 * - `too-many-files`: more files than a snapshot takes (MAX_FILES), .gitignore's left out.
 * - `failed`: a snapshot failed (`message` says how).
 * - `missed`: the agent was not watching when the turn began (it started meanwhile).
 */
export type CheckpointProblem = 'no-git' | 'off' | 'folder-refused' | 'too-many-files' | 'failed' | 'missed'

/** What a turn changed in its session's folder, from the snapshots taken when it began and when it ended. */
export interface TurnCheckpoint {
  readonly sessionId: string
  /** dsh's turn number. */
  readonly turn: number
  /** `running`: no snapshot of its end yet. `done`: both snapshots exist. `unavailable`: see `problem`. */
  readonly state: 'running' | 'done' | 'unavailable'
  readonly problem: CheckpointProblem | null
  /** More about the problem, in words. */
  readonly message: string | null
  readonly startedAt: number
  readonly endedAt: number | null
  /** The files it changed, in git's order; at most MAX_LISTED (`filesTotal` counts them all). */
  readonly files: readonly ChangedFile[]
  readonly filesTotal: number
  /** Lines, over every text file. */
  readonly added: number
  readonly removed: number
  /**
   * Every file it changed that other programs run what is in (not cut short as `files` is): under .vscode, .envrc, a
   * workspace file, or a folder the project's git configuration names for its hooks or includes.
   */
  readonly protectedFiles: readonly string[]
  /** Files of the project's own .git it changed: `.git/config`, `.git/hooks/pre-commit`. Undo leaves these. */
  readonly protectedGit: readonly string[]
  /** Folders that became repositories of their own (a new `.git`) during the turn. */
  readonly newRepos: readonly string[]
  /** Files left out of a snapshot for their size: their changes are not shown, and not undone. */
  readonly skipped: readonly string[]
  /**
   * The snapshot of the turn's start finished after its first tool call began, or the agent began watching the turn
   * late: changes of its first moments may be in it, and so not undone.
   */
  readonly late: boolean
  /**
   * Another session, or a subagent of one, ran in the same folder while this turn did, or a background command of
   * another session was still running when it ended: a change a command made cannot be told apart. `sessions` counts
   * the other sessions.
   */
  readonly overlap: { readonly sessions: number; readonly backgroundCommands: boolean } | null
  /** When its changes were undone, if they were. */
  readonly undoneAt: number | null
}

/** One file an undo would put back. */
export interface UndoEntry {
  readonly path: string
  /** `restore`: write the content it had before the turn. `delete`: the turn created it. */
  readonly action: 'restore' | 'delete'
  /**
   * Whose change it is.
   * - `turn`: this turn's (no other session ran meanwhile, or this session's file tools made it).
   * - `uncertain`: made while another session ran, not by a file tool: a command of either.
   * - `other`: another session's file tools made it, and this one's did not.
   */
  readonly owner: 'turn' | 'uncertain' | 'other'
  /** It changed again after the turn ended: undo discards that change too. */
  readonly changedSince: boolean
  readonly protected: boolean
}

/** What an undo of one turn would do, worked out against the folder as it is now. */
export interface UndoPlan {
  readonly sessionId: string
  readonly turn: number
  /** Names the folder's state this plan was made against: the undo is refused when the files it touches changed since. */
  readonly token: string
  readonly entries: readonly UndoEntry[]
  /** What it cannot put back, and why: a file too large to keep, a path outside the folder or through a link, ... */
  readonly notRestorable: readonly { readonly path: string; readonly why: string }[]
  /** The project's own .git files the turn changed: undo never writes into .git. */
  readonly protectedGit: readonly string[]
  readonly newRepos: readonly string[]
  readonly late: boolean
  readonly overlap: TurnCheckpoint['overlap']
}

/** What an undo did. */
export interface UndoOutcome {
  readonly restored: readonly string[]
  readonly deleted: readonly string[]
  readonly failed: readonly { readonly path: string; readonly why: string }[]
}

/** Whether checkpoints work for a folder now, and why not. */
export interface CheckpointAvailability {
  readonly available: boolean
  readonly problem: CheckpointProblem | null
  readonly message: string | null
}
