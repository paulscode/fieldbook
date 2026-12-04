// Where things are, as the host judges it: by the names alone (pure, for the projector), and by the real paths, with
// symbolic links followed (for anything the host does on the strength of it: opening a file, attaching one, the
// folder named in a confirmation).
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** `path` is `folder` itself or inside it, by the names alone. Both absolute. */
export function isInside(path: string, folder: string): boolean {
  const inside = relative(folder, path)
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
}

/**
 * Where a command runs, as dsh works it out (its bash tool at the pinned version): the call's `workdir` when it is
 * absolute; otherwise joined to the session's working folder (which the agent's `cd` moves); that folder when there is
 * no `workdir`. Written without `..`, as the system resolves it when there are no symbolic links on the way.
 */
export function resolveWorkdir(workdir: string | undefined, sessionDirectory: string | undefined): string | undefined {
  if (workdir === undefined) return sessionDirectory
  if (isAbsolute(workdir)) return resolve(workdir)
  return sessionDirectory === undefined ? undefined : resolve(sessionDirectory, workdir)
}

/**
 * The real path of `path`, symbolic links followed, as the system finds it (`realpath`, Node's native one). For a path that does not exist yet (a file about to be written),
 * the real path of its nearest existing parent with the rest added; `undefined` when not even `/` resolves.
 */
export async function realPathOf(path: string): Promise<string | undefined> {
  const rest: string[] = []
  // The spelling as given, as dsh hands it to the system (realpath.native): a `..` after a link is walked from where the
  // link leads (`l/../config`, with `l` a link into `.git/hooks`, is `.git/config`), never taken off by its name first.
  let current = isAbsolute(path) ? path : resolve(path)
  for (;;) {
    try {
      const real = await realpath(current)
      return rest.length === 0 ? real : join(real, ...rest.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      rest.push(basename(current))
      current = parent
    }
  }
}

/** `path` is really inside `folder`: both with their symbolic links followed. */
export async function reallyInside(path: string, folder: string): Promise<boolean> {
  return (await underFolder(path, folder)) !== undefined
}

/**
 * Where `path` really is, named under `folder` as the person knows it, when it really is inside it (both with their
 * symbolic links followed); `undefined` when it is not. A link inside the folder to a file outside it is outside; a
 * path through the folder's real name (dsh works with real paths) is inside.
 */
export async function underFolder(path: string, folder: string): Promise<string | undefined> {
  const [real, realFolder] = await Promise.all([realPathOf(path), realPathOf(folder)])
  if (real === undefined || realFolder === undefined || !isInside(real, realFolder)) return undefined
  const inside = relative(realFolder, real)
  return inside === '' ? folder : join(folder, inside)
}
