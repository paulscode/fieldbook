// Which folders a session may work in.
//
// The shared core has checkSessionFolder(folder, paths, env) on the main branch: it refuses the home folder, system
// paths, and folders that contain or lie inside Fieldbook's own. Until the branches are merged and `fieldbook run`
// imports that one instead, this stand-in, with the same signature and result, refuses only what it can say without
// it: a folder that is not absolute, and the home folder.
import { posix } from 'node:path'
import type { FieldbookPaths, PathEnvironment } from '@fieldbook/shared'

/** Why a folder is refused: the subset of the shared check's reasons that this stand-in knows. */
export type SessionFolderProblem = 'not-absolute' | 'home-folder'

export type SessionFolderCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: SessionFolderProblem; readonly message: string }

export function checkSessionFolder(folder: string, _paths: FieldbookPaths, env: PathEnvironment): SessionFolderCheck {
  if (!posix.isAbsolute(folder)) return { ok: false, problem: 'not-absolute', message: `${folder} is not an absolute path.` }
  const home = env.HOME
  if (home !== undefined && home !== '' && posix.normalize(`${folder}/`) === posix.normalize(`${home}/`)) {
    return { ok: false, problem: 'home-folder', message: "Fieldbook does not work on your whole home folder. Open the project's own folder instead, for example ~/projects/app." }
  }
  return { ok: true }
}
