// Which folders a session may be opened in.
//
// A command the agent runs may write anywhere in its session's folder (dsh's sandbox confines writes to that folder
// and nothing more), and so may the agent's own file tools. A session in a folder that holds Fieldbook's own files
// could change what keeps the agent in check: dsh's configuration and home, config.json, the `fieldbook` command. One
// in the home folder could change the person's settings and keys as well, and the system's folders are not projects.
// So such a folder is refused before a session is created in it: `fieldbook run` asks here first, and the extension
// is to. (A session made in dsh's own web UI, which `fieldbook web` opens, is not checked: dsh makes it there without
// asking Fieldbook.)
//
// A folder can be reached by more than one path. Each folder is compared as written and as the kernel finds it, with
// the links in it followed, so that a link to the home folder or to one of Fieldbook's is refused like the folder.
// A bind mount shows a folder at another path with no link to follow: so the folders are also compared by what they
// are (device and inode), the session's folder and those above it with the home folder and Fieldbook's, and its
// device with those of the system's folders that are file systems of their own (/run, /dev, often /tmp). A bind
// mount of a folder inside one of Fieldbook's is not seen: only the mount table would tell.
import { realpathSync, statSync } from 'node:fs'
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
  /** The folder is in /tmp or /var/tmp. */
  | 'temporary-folder'
  /** The folder holds one of Fieldbook's own folders, or is in one. */
  | 'fieldbook-folder'

export type SessionFolderCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: SessionFolderProblem; readonly message: string }

/** Folders of the system that hold no project: a session in one is refused. */
const SYSTEM_FOLDERS = ['/run', '/proc', '/sys', '/dev']

/** Folders every program and user of the computer shares, and that are emptied now and then. */
const TEMPORARY_FOLDERS = ['/tmp', '/var/tmp']

/** Where Fedora's and Arch's desktops mount a removable drive: /run/media/<user>/<drive>. Allowed, though in /run. */
const REMOVABLE_DRIVES = /^\/run\/media\/[^/]+\/[^/]+(\/|$)/

const OPEN_INSTEAD = "Open the project's own folder instead, for example ~/projects/app."

/**
 * Whether a session may be opened in a folder.
 *
 * Refused: the home folder, or a folder that holds it; `/`; anything in /tmp, /var/tmp, /run (but a removable drive's
 * folder, /run/media/<user>/<drive> and below), /proc, /sys or /dev; any folder that holds one of Fieldbook's own
 * folders (data, config, state, cache, run, and the folder of the `fieldbook` command) or is in one. Each is compared
 * as written, after `.` and `..` are taken out; with the links in the longest part of it that exists followed; and,
 * where they exist, by device and inode.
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
    const temporary = TEMPORARY_FOLDERS.find((root) => inside(target, root))
    if (temporary !== undefined) {
      return refuse('temporary-folder', temporaryMessage(through(written, target), temporary))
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
  return mountedFindings(written, targets.at(-1) ?? written, home, own)
}

/**
 * The same checks, by what the folders are rather than by their paths, for what a bind mount shows elsewhere: the
 * session's folder, or one above it, is one of Fieldbook's; the session's folder is the home folder or one of
 * Fieldbook's, or holds it (where it exists already: a folder that is not there yet holds nothing); or it is on the
 * file system of /tmp, /run, /dev and the like, where that is one of its own (or the part of it that exists is).
 */
function mountedFindings(written: string, target: string, home: string | undefined, own: readonly [string, string][]): SessionFolderCheck {
  const existing = existingPart(target)
  const device = identity(existing)?.split(':')[0]
  const self = identity(target)
  const above = lineage(existing)
  for (const root of [...TEMPORARY_FOLDERS, ...SYSTEM_FOLDERS]) {
    if (device === undefined || !isFileSystemOfItsOwn(root) || identity(root)?.split(':')[0] !== device) continue
    if (root === '/run' && REMOVABLE_DRIVES.test(target)) continue
    const where = `${shown(written)}, on the file system of ${root} (through a mount)`
    return TEMPORARY_FOLDERS.includes(root)
      ? refuse('temporary-folder', temporaryMessage(where, root))
      : refuse('system-folder', `${where}, is not a project: ${root} holds the system's own files. ${OPEN_INSTEAD}`)
  }
  if (self !== undefined && home !== undefined && lineage(home).has(self)) {
    return refuse(
      'home-folder',
      `Fieldbook does not open a session in ${shown(written)}: it is your home folder, or holds it, through a mount. Commands the agent runs may change anything in a session's folder, and here that would include your settings, your keys and Fieldbook's own files. ${OPEN_INSTEAD}`,
    )
  }
  for (const [kind, ownFolder] of own) {
    const name = kind === 'command' ? 'the folder of the fieldbook command' : `Fieldbook's own ${kind} folder`
    const fieldbook = identity(ownFolder)
    if (fieldbook !== undefined && above.has(fieldbook)) {
      return refuse('fieldbook-folder', `${shown(written)} is in ${name} (${ownFolder}), through a mount: commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
    }
    if (self !== undefined && lineage(ownFolder).has(self)) {
      return refuse('fieldbook-folder', `${shown(written)} holds ${name} (${ownFolder}), through a mount: commands the agent runs could change it. ${OPEN_INSTEAD}`)
    }
  }
  return { ok: true }
}

function temporaryMessage(where: string, root: string): string {
  return `Fieldbook does not open a session in ${where}: ${root} is shared with every program and user of this computer, and what is in it can be deleted at any time. Copy the project into a folder of your own and open that.`
}

/** What a folder is: its device and inode, as "device:inode"; undefined when it cannot be looked at. */
function identity(path: string): string | undefined {
  try {
    const status = statSync(path)
    return `${status.dev}:${status.ino}`
  } catch {
    return undefined
  }
}

/** What a folder and each folder above it are, of those that can be looked at. */
function lineage(path: string): Set<string> {
  const found = new Set<string>()
  for (let folder = resolved(clean(path)); ; folder = posix.dirname(folder)) {
    const id = identity(folder)
    if (id !== undefined) found.add(id)
    if (folder === '/') return found
  }
}

/** The longest part of a path that can be looked at. */
function existingPart(path: string): string {
  let folder = path
  while (folder !== '/' && identity(folder) === undefined) folder = posix.dirname(folder)
  return folder
}

/** Whether a folder is a file system of its own: on another device than the folder above it. */
function isFileSystemOfItsOwn(folder: string): boolean {
  const own = identity(folder)
  const parent = identity(posix.dirname(folder))
  return own !== undefined && parent !== undefined && own.split(':')[0] !== parent.split(':')[0]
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
