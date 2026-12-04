// Where the evaluation may write its results: outside the repository, or in its internal_docs/ (which git ignores).
// Both paths are taken as the system finds them, links followed, so that neither a link to the repository from
// outside nor a name like internal_docsX or ..r inside it passes.
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** The path with its longest existing beginning resolved by the system, links followed; the rest as it is. */
function physical(path: string): string {
  let existing = resolve(path)
  const rest: string[] = []
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    rest.unshift(existing.slice(parent.length).replace(/^\//, ''))
    existing = parent
  }
  return join(realpathSync(existing), ...rest)
}

/** Why `out` is not a folder for results of the repository at `repo`, or nothing when it is. */
export function resultsFolderProblem(repo: string, out: string): string | undefined {
  const inRepo = relative(realpathSync(repo), physical(out))
  if (inRepo === '..' || inRepo.startsWith(`..${sep}`) || isAbsolute(inRepo)) return undefined
  if (inRepo === 'internal_docs' || inRepo.startsWith(`internal_docs${sep}`)) return undefined
  return `${out} is in the repository: results go to internal_docs/ (ignored by git) or outside it`
}
