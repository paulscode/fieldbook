// What a folder's watch makes of the names that leave it (acl-native.ts watchMoves; project-access.ts acts on it). A
// file or folder moved out of a project keeps the project's permissions (Windows moves them with it), so a move out
// makes the folder due for a renewal (F-R5-ROTATE-1); a delete does not (nothing is left to write), nor does a rename
// inside the folder. Windows' notes (ReadDirectoryChangesExW, extended: each with the object's file ID) say a name
// left, not where the object went: so each object whose name left is looked for by its ID (OpenFileById on the same
// volume). Not found: deleted. Found: every name it has now is looked at (a file can have several, hard links), and
// only where all of them are in the folder is it still the folder's alone. Anything that cannot be told (refused, an
// error, too many to look at) counts as moved out: the safe side, a renewal.
//
// Kept apart from Windows' calls so that it can be tested anywhere.

/** FILE_ACTION_*, as Windows' notes say them. */
export const FILE_ACTION = { added: 1, removed: 2, modified: 3, renamedOld: 4, renamedNew: 5 } as const

/** One of Windows' notes: what happened to which name (relative to the folder), and the object's 64-bit file ID. */
export interface NameChange {
  readonly action: number
  readonly fileId: bigint
  readonly name: string
}

/** What looking for an object by its ID found. */
export type Existence =
  /** No object of that ID on the volume: it was deleted. */
  | { readonly state: 'gone' }
  /** It is there, with these names (absolute paths); none where they could not be read. */
  | { readonly state: 'names'; readonly names: readonly string[] }
  /** It could not be told (refused, deleted but still held open, an error): taken as moved out. */
  | { readonly state: 'unknown'; readonly why: string }

/** The most objects looked for by their IDs in one minute: past it, the rest count as moved out (a renewal). */
export const LOOKUPS_PER_MINUTE = 5000

/** What a batch of Windows' notes comes to: the names of objects moved out, or why it cannot be told. */
export interface Classified {
  readonly moved: readonly string[]
  readonly unknown?: string | undefined
  /** How many objects were looked for (OpenFileById). */
  readonly lookups: number
}

/**
 * The objects a batch of notes says left a name, looked for by ID: those moved out, or why that cannot be told. A
 * removal (or the old name of a rename) whose object comes back into the folder later in the batch (the new name of a
 * rename, a move between its folders) is a move inside it, and is not looked for. `budget` counts the lookups left
 * this minute; more than that at once, and the batch is `unknown` (none looked for).
 */
export function classifyChanges(changes: readonly NameChange[], { exists, inside, budget }: { readonly exists: (fileId: bigint) => Existence; readonly inside: (path: string) => boolean; readonly budget: { left: number } }): Classified {
  const left = new Map<bigint, string>()
  for (const change of changes) {
    if (change.action === FILE_ACTION.removed || change.action === FILE_ACTION.renamedOld) left.set(change.fileId, change.name)
    // Back in the folder after it left a name (a rename's new name, a move between its folders): inside.
    else if ((change.action === FILE_ACTION.renamedNew || change.action === FILE_ACTION.added) && left.has(change.fileId)) left.delete(change.fileId)
  }
  if (left.size === 0) return { moved: [], lookups: 0 }
  if (left.size > budget.left) {
    budget.left = 0
    return { moved: [], unknown: `${String(left.size)} names left the folder at once, more than Fieldbook looks for one by one`, lookups: 0 }
  }
  budget.left -= left.size
  const moved: string[] = []
  for (const [fileId, name] of left) {
    const found = exists(fileId)
    if (found.state === 'gone') continue
    // Every name of it in the folder: a rename there, or one of its hard links' names removed.
    if (found.state === 'names' && found.names.length > 0 && found.names.every(inside)) continue
    moved.push(name)
  }
  return { moved, lookups: left.size }
}

/** Whether a path is a folder's or in it (Windows' terms: no case, either slash). */
export function insideFolder(folder: string, path: string): boolean {
  const normal = (each: string): string => each.replace(/\//g, '\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '').toLowerCase()
  const [root, it] = [normal(folder), normal(path)]
  return it === root || it.startsWith(`${root}\\`)
}
