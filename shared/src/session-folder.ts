// Which folders a session may be opened in.
//
// A command the agent runs may write anywhere in its session's folder (dsh's sandbox confines writes to that folder
// and nothing more), and so may the agent's own file tools. A session in a folder that holds Fieldbook's own files
// could change what keeps the agent in check: the sandbox script, dsh's configuration, config.json. One in the home
// folder could change the person's settings and keys as well, and the system's folders are not projects. So such a
// folder is refused before a session is created in it: the command line and the extension both ask here first.
import { posix } from 'node:path'
import type { FieldbookPaths, PathEnvironment } from './paths.ts'

/** Why a folder is refused. */
export type SessionFolderProblem =
  /** The folder is not given as an absolute path. */
  | 'not-absolute'
  /** The folder is the home folder, or holds it. */
  | 'home-folder'
  /** The folder is `/`, or in /run, /proc, /sys or /dev. */
  | 'system-folder'
  /** The folder is in /tmp. */
  | 'temporary-folder'
  /** The folder holds one of Fieldbook's own folders, or is in one. */
  | 'fieldbook-folder'

export type SessionFolderCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: SessionFolderProblem; readonly message: string }

/** Folders of the system that hold no project: a session in one is refused. */
const SYSTEM_FOLDERS = ['/run', '/proc', '/sys', '/dev']

const OPEN_INSTEAD = "Open the project's own folder instead, for example ~/projects/app."

/**
 * Whether a session may be opened in a folder.
 *
 * Refused: the home folder, or a folder that holds it; `/`; anything in /tmp, /run, /proc, /sys or /dev; any folder
 * that holds one of Fieldbook's own folders (data, config, state, cache, run) or is in one. The folder is compared as written, after
 * `.` and `..` are taken out: pass the canonical path the session will be created with (symbolic links resolved),
 * since that is the folder the sandbox lets commands write in. Nothing on disk is looked at.
 * @param folder - the session's folder, as an absolute path.
 * @param paths - where Fieldbook's files are (`fieldbookPaths`).
 * @param env - the environment the paths were worked out from; its HOME is the home folder.
 */
export function checkSessionFolder(folder: string, paths: FieldbookPaths, env: PathEnvironment): SessionFolderCheck {
  if (!posix.isAbsolute(folder)) {
    return refuse('not-absolute', `A session's folder must be given by its full path, from "/": ${shown(folder)} is not.`)
  }
  const target = clean(folder)
  if (target === '/') {
    return refuse('system-folder', `Fieldbook does not open a session in / (the whole disk): commands the agent runs could write anywhere. ${OPEN_INSTEAD}`)
  }
  if (inside(target, '/tmp')) {
    return refuse(
      'temporary-folder',
      `Fieldbook does not open a session in ${shown(target)}: /tmp is shared with every program and user of this computer, and what is in it can be deleted at any time. Copy the project into a folder of your own and open that.`,
    )
  }
  const system = SYSTEM_FOLDERS.find((root) => inside(target, root))
  if (system !== undefined) {
    return refuse('system-folder', `${shown(target)} is in ${system}, which holds the system's own files, not projects. ${OPEN_INSTEAD}`)
  }
  const home = env.HOME === undefined || env.HOME === '' || !posix.isAbsolute(env.HOME) ? undefined : clean(env.HOME)
  if (home !== undefined && inside(home, target)) {
    const which = target === home ? 'your home folder itself' : `${shown(target)}, which holds your home folder`
    return refuse(
      'home-folder',
      `Fieldbook does not open a session in ${which}: commands the agent runs may change anything in a session's folder, and here that would include your settings, your keys and Fieldbook's own files. ${OPEN_INSTEAD}`,
    )
  }
  const own: readonly [string, string][] = [
    ['data', paths.dataDir],
    ['configuration', paths.configDir],
    ['state', paths.stateDir],
    ['cache', paths.cacheDir],
    ['run', paths.runDir],
  ]
  for (const [kind, ownFolder] of own) {
    const fieldbook = clean(ownFolder)
    if (inside(target, fieldbook)) {
      return refuse('fieldbook-folder', `${shown(target)} is in Fieldbook's own ${kind} folder (${fieldbook}), which commands the agent runs must not be able to change. ${OPEN_INSTEAD}`)
    }
    if (inside(fieldbook, target)) {
      return refuse(
        'fieldbook-folder',
        `${shown(target)} holds Fieldbook's own ${kind} folder (${fieldbook}): commands the agent runs could change it, and with it the sandbox and dsh's configuration. ${OPEN_INSTEAD}`,
      )
    }
  }
  return { ok: true }
}

function refuse(problem: SessionFolderProblem, message: string): SessionFolderCheck {
  return { ok: false, problem, message }
}

/** An absolute path with `.`, `..`, repeated and trailing slashes taken out. */
function clean(path: string): string {
  const normalized = posix.normalize(path)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

/** Whether `path` is `folder` or in it, comparing whole names: /tmpfiles is not in /tmp. */
function inside(path: string, folder: string): boolean {
  return folder === '/' || path === folder || path.startsWith(`${folder}/`)
}

/** A path for a message: in quotes, on one line. */
function shown(path: string): string {
  return JSON.stringify(path)
}
