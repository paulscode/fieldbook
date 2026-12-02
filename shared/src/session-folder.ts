// Which folders a session may be opened in.
//
// A command the agent runs may write anywhere in its session's folder (dsh's sandbox confines writes to that folder
// and nothing more), and so may the agent's own file tools. A session in a folder that holds Fieldbook's own files
// could change what keeps the agent in check: dsh's configuration and home, config.json, the `fieldbook` command. One
// in the home folder could change the person's settings and keys as well, and the system's folders are not projects.
// So such a folder is refused before a session is created in it: the command line and the extension both ask here
// first. (A session made in dsh's own web UI is not: Fieldbook does not offer that UI, and does not see it.)
//
// A folder can be reached by more than one path. Each folder is compared as written and as the kernel finds it, with
// the links in it followed, so that a link to the home folder or to one of Fieldbook's is refused like the folder.
import { realpathSync } from 'node:fs'
import { posix } from 'node:path'
import type { FieldbookPaths, PathEnvironment } from './paths.ts'

/** Why a folder is refused. */
export type SessionFolderProblem =
  /** The folder is not given as an absolute path. */
  | 'not-absolute'
  /** The folder is the home folder, or holds it. */
  | 'home-folder'
  /** The folder is `/`, or in /run (but for a removable drive in /run/media), /proc, /sys or /dev. */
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

/** Where Fedora's and Arch's desktops mount a removable drive: /run/media/<user>/<drive>. Allowed, though in /run. */
const REMOVABLE_DRIVES = /^\/run\/media\/[^/]+\/[^/]+(\/|$)/

const OPEN_INSTEAD = "Open the project's own folder instead, for example ~/projects/app."

/**
 * Whether a session may be opened in a folder.
 *
 * Refused: the home folder, or a folder that holds it; `/`; anything in /tmp, /run (but a removable drive's folder,
 * /run/media/<user>/<drive> and below), /proc, /sys or /dev; any folder that holds one of Fieldbook's own folders
 * (data, config, state, cache, run, and the folder of the `fieldbook` command) or is in one. Each is compared both as
 * written, after `.` and `..` are taken out, and with the links in the longest part of it that exists followed.
 * @param folder - the session's folder, as an absolute path.
 * @param paths - where Fieldbook's files are (`fieldbookPaths`).
 * @param env - the environment the paths were worked out from; its HOME is the home folder.
 */
export function checkSessionFolder(folder: string, paths: FieldbookPaths, env: PathEnvironment): SessionFolderCheck {
  if (!posix.isAbsolute(folder)) {
    return refuse('not-absolute', `A session's folder must be given by its full path, from "/": ${shown(folder)} is not.`)
  }
  const written = clean(folder)
  const targets = forms(written)
  for (const target of targets) {
    if (target === '/') {
      return refuse('system-folder', `Fieldbook does not open a session in / (the whole disk): commands the agent runs could write anywhere. ${OPEN_INSTEAD}`)
    }
    if (inside(target, '/tmp')) {
      return refuse(
        'temporary-folder',
        `Fieldbook does not open a session in ${through(written, target)}: /tmp is shared with every program and user of this computer, and what is in it can be deleted at any time. Copy the project into a folder of your own and open that.`,
      )
    }
    const system = SYSTEM_FOLDERS.find((root) => inside(target, root) && !REMOVABLE_DRIVES.test(target))
    if (system !== undefined) {
      return refuse('system-folder', `${through(written, target)} is in ${system}, which holds the system's own files, not projects. ${OPEN_INSTEAD}`)
    }
  }
  const home = env.HOME === undefined || env.HOME === '' || !posix.isAbsolute(env.HOME) ? undefined : clean(env.HOME)
  for (const target of targets) {
    for (const homeForm of home === undefined ? [] : forms(home)) {
      if (!inside(homeForm, target)) continue
      const which = target === homeForm ? 'your home folder itself' : `${through(written, target)}, which holds your home folder`
      return refuse(
        'home-folder',
        `Fieldbook does not open a session in ${which}: commands the agent runs may change anything in a session's folder, and here that would include your settings, your keys and Fieldbook's own files. ${OPEN_INSTEAD}`,
      )
    }
  }
  const own: readonly [string, string][] = [
    ['data', paths.dataDir],
    ['configuration', paths.configDir],
    ['state', paths.stateDir],
    ['cache', paths.cacheDir],
    ['run', paths.runDir],
    ['command', posix.dirname(paths.binLink)],
  ]
  for (const target of targets) {
    for (const [kind, ownFolder] of own) {
      const name = kind === 'command' ? 'the folder of the fieldbook command' : `Fieldbook's own ${kind} folder`
      for (const fieldbook of forms(clean(ownFolder))) {
        if (inside(target, fieldbook)) {
          return refuse('fieldbook-folder', `${through(written, target)} is in ${name} (${fieldbook}), which commands the agent runs must not be able to change. ${OPEN_INSTEAD}`)
        }
        if (inside(fieldbook, target)) {
          return refuse(
            'fieldbook-folder',
            `${through(written, target)} holds ${name} (${fieldbook}): commands the agent runs could change it, and with it the sandbox and dsh's configuration. ${OPEN_INSTEAD}`,
          )
        }
      }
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

/** A cleaned path as written and, where that differs, as the kernel finds it: the two forms to compare. */
function forms(path: string): string[] {
  const real = resolved(path)
  return real === path ? [path] : [path, real]
}

/**
 * A cleaned path with the links in the longest part of it that exists followed (`realpath`), and the rest as
 * written. A part that cannot be looked at counts as missing.
 */
function resolved(path: string): string {
  const rest: string[] = []
  for (let prefix = path; ; prefix = posix.dirname(prefix)) {
    try {
      return clean(posix.join(realpathSync(prefix), ...[...rest].reverse()))
    } catch {
      if (prefix === '/') return path
      rest.push(posix.basename(prefix))
    }
  }
}

/** Whether `path` is `folder` or in it, comparing whole names: /tmpfiles is not in /tmp. */
function inside(path: string, folder: string): boolean {
  return folder === '/' || path === folder || path.startsWith(`${folder}/`)
}

/** The folder for a message: as written, and where the kernel finds it, when that is elsewhere. */
function through(written: string, target: string): string {
  return target === written ? shown(written) : `${shown(written)} (${shown(target)}, through a link)`
}

/** A path for a message: in quotes, on one line. */
function shown(path: string): string {
  return JSON.stringify(path)
}
