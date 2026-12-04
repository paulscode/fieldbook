// Files that other programs run on their own, outside the sandbox (PLAN A11): the whole `.git` (hooks, config),
// `.vscode`, `.envrc`, `.devcontainer`, `.devcontainer.json`, `.husky` and workspace files. A change to one of them is
// confirmed in VS Code's own dialog before it is allowed, wherever in the project it is.
import { isAbsolute, relative } from 'node:path'

const FOLDERS = new Set(['.git', '.vscode', '.devcontainer', '.husky'])
const FILES = new Set(['.envrc', '.devcontainer.json'])

/** Whether a path (absolute, or relative to the session's folder) is, or is inside, one of the protected names. */
export function isProtectedPath(path: string, folder: string | undefined): boolean {
  const inside = folder !== undefined && isAbsolute(path) ? relative(folder, path) : path
  const parts = inside.split(/[\\/]+/).filter((part) => part !== '' && part !== '.')
  return parts.some((part, index) => FOLDERS.has(part) || (index === parts.length - 1 && (FILES.has(part) || part.endsWith('.code-workspace'))))
}
