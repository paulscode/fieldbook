// The pure parts of checkpoints: reading what git says about two snapshots, which changed files are protected, whose
// change a file is when sessions overlapped, and what an undo would do. No git and no files here.
import type { ChangedFile, CheckpointProblem, TurnCheckpoint, UndoEntry, UndoPlan } from './types.ts'

/** The most files a turn's record lists; the rest are counted. */
export const MAX_LISTED = 2000

/** Names at the top of a folder whose files other programs run what is in (A11), as Fieldbook's guard has them. */
export const PROTECTED_AT_TOP: readonly string[] = ['.vscode', '.envrc', '.devcontainer', '.devcontainer.json', '.husky']

/**
 * Whether a path in the folder (relative, `/` between parts) is one other programs run what is in: under a top
 * PROTECTED_AT_TOP name, a workspace file at the top, or anything with a `.git` part. Names are compared without
 * regard to case, as the guard compares them.
 */
export function isProtectedRelative(path: string): boolean {
  const parts = path.split('/')
  if (parts.some((part) => part.toLowerCase() === '.git')) return true
  const top = (parts[0] ?? '').toLowerCase()
  return PROTECTED_AT_TOP.includes(top) || (parts.length === 1 && top.endsWith('.code-workspace'))
}

/** One entry of a tree: its mode (`100644`, `100755`, `120000` for a link, `160000` for a repository) and object. */
export interface TreeEntry {
  readonly mode: string
  readonly oid: string
}

/** One change between two trees, from `git diff-tree --raw`. */
export interface RawChange {
  readonly path: string
  readonly before: TreeEntry | undefined
  readonly after: TreeEntry | undefined
  readonly status: ChangedFile['status']
}

const ZERO = /^0+$/

/** Read `git diff-tree -r -z --no-renames` (raw): `:mode mode oid oid status`, then the path, NUL after each. */
export function parseRawDiff(fields: readonly string[]): RawChange[] {
  const changes: RawChange[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const head = fields[index] ?? ''
    const path = fields[index + 1] ?? ''
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(head)
    if (match === null) continue
    const [, fromMode = '', toMode = '', fromOid = '', toOid = '', letter = ''] = match
    const before = ZERO.test(fromMode) ? undefined : { mode: fromMode, oid: fromOid }
    const after = ZERO.test(toMode) ? undefined : { mode: toMode, oid: toOid }
    const status: ChangedFile['status'] = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : letter === 'T' ? 'type' : 'modified'
    changes.push({ path, before, after, status })
  }
  return changes
}

/** Read `git diff-tree -r -z --numstat`: `added<TAB>removed<TAB>path`, `-` for a file that is not text. */
export function parseNumstat(fields: readonly string[]): Map<string, { added: number | null; removed: number | null }> {
  const counts = new Map<string, { added: number | null; removed: number | null }>()
  for (const field of fields) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field)
    if (match === null) continue
    const [, added = '-', removed = '-', path = ''] = match
    counts.set(path, { added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) })
  }
  return counts
}

/** The changed files of a turn, with their line counts, and the totals. */
export function changedFiles(
  raw: readonly RawChange[],
  numstat: ReadonlyMap<string, { added: number | null; removed: number | null }>,
  { skipped = new Set<string>(), protectedPrefixes = [] }: { readonly skipped?: ReadonlySet<string>; readonly protectedPrefixes?: readonly string[] } = {},
): { files: ChangedFile[]; total: number; added: number; removed: number; protected: string[] } {
  let added = 0
  let removed = 0
  let total = 0
  const files: ChangedFile[] = []
  const flagged: string[] = []
  for (const change of raw) {
    // A file left out of either snapshot for its size: its "change" is only that it crossed the limit.
    if (skipped.has(change.path)) continue
    total += 1
    const counts = numstat.get(change.path) ?? { added: null, removed: null }
    added += counts.added ?? 0
    removed += counts.removed ?? 0
    const isProtected = isProtectedRelative(change.path) || isUnderAny(change.path, protectedPrefixes)
    // Every protected change, however many files the turn changed: the list below is cut, this one is not.
    if (isProtected && flagged.length < MAX_LISTED) flagged.push(change.path)
    if (files.length < MAX_LISTED) files.push({ path: change.path, status: change.status, added: counts.added, removed: counts.removed, protected: isProtected })
  }
  return { files, total, added, removed, protected: flagged }
}

/** Whether a path is one of these folders or files, or inside one. */
export function isUnderAny(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => prefix !== '' && (path === prefix || path.startsWith(`${prefix}/`)))
}

/** The project's own .git files whose fingerprint differs between two snapshots, or that came or went. */
export function changedGitFiles(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...names].filter((name) => before[name] !== after[name]).sort()
}

/** Folders that are repositories of their own after a turn and were not before it. */
export function newRepositories(before: readonly string[], after: readonly string[]): string[] {
  const known = new Set(before)
  return after.filter((folder) => !known.has(folder)).sort()
}

/** A turn's record with no snapshots: why it has none. */
export function unavailableTurn(sessionId: string, turn: number, startedAt: number, problem: CheckpointProblem, message: string | null): TurnCheckpoint {
  return {
    sessionId,
    turn,
    state: 'unavailable',
    problem,
    message,
    startedAt,
    endedAt: null,
    files: [],
    filesTotal: 0,
    added: 0,
    removed: 0,
    protectedFiles: [],
    protectedGit: [],
    newRepos: [],
    skipped: [],
    late: false,
    overlap: null,
    undoneAt: null,
  }
}

/** Who else was in the folder while a turn ran, and which paths each side's file tools changed. */
export interface Attribution {
  /** Other sessions (each with its subagents) that ran in the folder during the turn. */
  readonly otherSessions: number
  /** A background command of another session was still running at the turn's end. */
  readonly backgroundCommands: boolean
  /** Paths (relative) this session's file tools, or its subagents', changed during the turn. */
  readonly own: ReadonlySet<string>
  /** Paths other sessions' file tools changed during the turn. */
  readonly others: ReadonlySet<string>
}

/** Whose change a file is: the turn's, unless others ran meanwhile; then by the file tools, or uncertain. */
export function ownerOf(path: string, attribution: Attribution): UndoEntry['owner'] {
  const overlapped = attribution.otherSessions > 0 || attribution.backgroundCommands
  if (!overlapped) return 'turn'
  const own = attribution.own.has(path)
  const others = attribution.others.has(path)
  // Both sessions' file tools changed it: neither alone can be said to have.
  if (own && others) return 'uncertain'
  if (own) return 'turn'
  return others ? 'other' : 'uncertain'
}

/**
 * What an undo would do: for each file the turn changed, put back what it was before the turn (or remove it, when the
 * turn created it). A file changed since the turn ended (its entry now differs from the end's) is marked so; one whose
 * content cannot be had (too large to keep, at either end) or that is the project's own .git, is listed apart.
 */
export function undoPlan(input: {
  readonly sessionId: string
  readonly turn: number
  readonly token: string
  readonly changes: readonly RawChange[]
  /** The entries now, for the changed paths; a path absent from the map is absent now. */
  readonly now: ReadonlyMap<string, TreeEntry>
  /** Paths left out of either snapshot for their size. */
  readonly skipped: ReadonlySet<string>
  readonly attribution: Attribution
  readonly protectedGit: readonly string[]
  readonly newRepos: readonly string[]
  readonly late: boolean
  /** Folders or files the project's git configuration names for hooks or includes, in the folder. */
  readonly protectedPrefixes?: readonly string[]
}): UndoPlan {
  const entries: UndoEntry[] = []
  const notRestorable: { path: string; why: string }[] = []
  for (const change of input.changes) {
    const { path } = change
    if (input.skipped.has(path)) {
      notRestorable.push({ path, why: 'It is larger than the size checkpoints keep.' })
      continue
    }
    if (!isSafeRelative(path)) {
      notRestorable.push({ path, why: 'Its name is not one Fieldbook writes: a path with a .git part, or one it cannot read back.' })
      continue
    }
    if (change.before?.mode === '160000' || change.after?.mode === '160000') {
      notRestorable.push({ path, why: 'It is a repository of its own.' })
      continue
    }
    const now = input.now.get(path)
    const changedSince = !sameEntry(now, change.after)
    entries.push({
      path,
      action: change.before === undefined ? 'delete' : 'restore',
      owner: ownerOf(path, input.attribution),
      changedSince,
      protected: isProtectedRelative(path) || isUnderAny(path, input.protectedPrefixes ?? []),
    })
  }
  const overlap = input.attribution.otherSessions > 0 || input.attribution.backgroundCommands ? { sessions: input.attribution.otherSessions, backgroundCommands: input.attribution.backgroundCommands } : null
  return { sessionId: input.sessionId, turn: input.turn, token: input.token, entries, notRestorable, protectedGit: input.protectedGit, newRepos: input.newRepos, late: input.late, overlap }
}

function sameEntry(one: TreeEntry | undefined, other: TreeEntry | undefined): boolean {
  if (one === undefined || other === undefined) return one === other
  return one.mode === other.mode && one.oid === other.oid
}

/**
 * Whether a relative path is one undo may write: not empty, not absolute, no `.` or `..` part, no `.git` part (in any
 * case), no NUL, and no replacement character (a name that was not UTF-8, which cannot be written back as it was).
 */
export function isSafeRelative(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\0') || path.includes('�')) return false
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}
