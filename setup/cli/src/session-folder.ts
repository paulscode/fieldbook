// Which folders a session may work in.
//
// The shared core is gaining checkSessionFolder(folder, paths, env) on another branch: it refuses the home folder,
// system paths, and folders that contain or lie inside Fieldbook's own. Until that is merged and wired in here, this
// stand-in with the same signature refuses only the home folder.
import { resolve } from 'node:path'
import type { FieldbookPaths, PathEnvironment } from '@fieldbook/shared'

export type SessionFolderVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string }

export function checkSessionFolder(folder: string, _paths: FieldbookPaths, env: PathEnvironment): SessionFolderVerdict {
  const home = env.HOME
  if (home !== undefined && home !== '' && resolve(folder) === resolve(home)) {
    return { ok: false, reason: 'Fieldbook does not work on your whole home folder: open a project folder, or name one with --cwd.' }
  }
  return { ok: true }
}
