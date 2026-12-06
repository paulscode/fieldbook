// Which folders a session may be opened in.
//
// A command the agent runs may write anywhere in its session's folder (dsh's sandbox confines writes to that folder
// and nothing more), and so may the agent's own file tools. A session in a folder that holds Fieldbook's own files
// could change what keeps the agent in check: dsh's configuration and home, config.json, the `fieldbook` command. One
// in the home folder could change the person's settings and keys as well, and the system's folders are not projects.
// A few folders in the home folder are as bad on their own: what is in them runs as the person, or holds their keys
// (~/.ssh, ~/.gnupg, and where systemd and the desktop find what to start).
//
// dsh also reads more than the session's folder. It takes the nearest folder with a .git, from the session's folder
// up, as the project (the session's folder itself when there is none), reads the instructions in AGENTS.md and
// CLAUDE.md in every folder from there down to the session's, and loads the skills in that folder's .agents/skills
// and .dsh/skills. Where that folder is the home folder, as when the home folder is a git repository of dotfiles,
// those are the person's own ~/.agents/skills and ~/.dsh/skills (which Fieldbook otherwise keeps from dsh), and the
// instructions in the home folder and in each folder down to the session's; above it, more still. So a folder whose
// nearest .git is the home folder's, or that of a folder above it, is refused as well. A folder with a .git of its
// own is its own project, and is not.
//
// Each such folder is refused before a session is created in it: `fieldbook run` asks here first, and so does the
// extension. A session made another way (in dsh's own web UI, which `fieldbook web` opens, or through dsh's API) is
// not asked about when it is made: dsh makes it without asking Fieldbook. So Fieldbook's guard plugin asks before each
// tool call, in every session, with SESSION_FOLDER_REQUEST on the supervisor's control socket, and refuses the call
// where this refuses the folder (sessionFolderAnswer; fieldbook-guard.mjs).
//
// A folder can be reached by more than one path. Each folder is compared as written and as the kernel finds it, with
// the links in it followed, so that a link to the home folder or to one of Fieldbook's is refused like the folder.
// A bind mount shows a folder at another path with no link to follow: so the folders are also compared by what they
// are (device and inode): the session's folder and those above it with the home folder, Fieldbook's folders and the
// protected ones; its device with those of the system's folders that are file systems of their own (/run, /dev, often
// /tmp); and the folder dsh would take as the project with the home folder and those above it. A bind mount of a
// folder inside one of Fieldbook's or the protected ones is not seen: only the mount table would tell.
import { realpathSync, statSync } from 'node:fs'
import { posix } from 'node:path'
import { ControlRefusal } from './agent/control.ts'
import type { ControlHandler } from './agent/control.ts'
import type { FieldbookPaths, PathEnvironment } from './paths.ts'
import { checkWindowsSessionFolder } from './windows/session-folder.ts'

/** The control socket's request the guard plugin sends before each tool call: `{type, folder}` (fieldbook-guard.mjs). */
export const SESSION_FOLDER_REQUEST = 'session-folder'

/** The longest folder SESSION_FOLDER_REQUEST takes, in characters: more than any path the system takes. */
const MAX_FOLDER_LENGTH = 16 * 1024

/**
 * The supervisor's answer to SESSION_FOLDER_REQUEST: `{allowed: true}`, or `{allowed: false, problem, message}` with
 * checkSessionFolder's verdict on the folder; `undefined` when the request names no folder, as a string of at most
 * MAX_FOLDER_LENGTH characters (the guard then refuses the call too).
 */
export function sessionFolderAnswer(request: Readonly<Record<string, unknown>>, paths: FieldbookPaths, env: PathEnvironment): { readonly allowed: boolean; readonly problem?: SessionFolderProblem; readonly message?: string } | undefined {
  const folder = request['folder']
  if (typeof folder !== 'string' || folder === '' || folder.length > MAX_FOLDER_LENGTH) return undefined
  const check = checkSessionFolder(folder, paths, env)
  return check.ok ? { allowed: true } : { allowed: false, problem: check.problem, message: check.message }
}

/**
 * The supervisor's handler of SESSION_FOLDER_REQUEST on its control socket: sessionFolderAnswer for its Fieldbook.
 * @throws ControlRefusal `bad-request` when the request names no folder, or one too long.
 */
export function sessionFolderHandler(paths: FieldbookPaths, env: PathEnvironment): ControlHandler {
  return (request) => {
    const answer = sessionFolderAnswer(request, paths, env)
    if (answer === undefined) throw new ControlRefusal('bad-request', 'The request names no folder, or one too long.')
    return answer
  }
}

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
  /**
   * The folder holds, or is in, a folder of the home folder whose files run as the person or hold their keys: ~/.ssh,
   * ~/.gnupg, and systemd's and the desktop's folders in ~/.config and ~/.local/share (see protectedFolders).
   */
  | 'protected-folder'
  /** The nearest folder with a .git, from the folder up, is the home folder or holds it: dsh would take it as the project. */
  | 'home-repository'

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

/** A folder of the home folder that commands must not change, what it is called in a message, and why. */
interface ProtectedFolder {
  readonly folder: string
  readonly name: string
  readonly why: string
}

/**
 * The folders of the home folder whose files run as the person or hold their keys, beyond those that hold Fieldbook's.
 * systemd reads the person's units from both the configuration and the data folder. Those are XDG_CONFIG_HOME and
 * XDG_DATA_HOME where they are set (to an absolute path), and ~/.config and ~/.local/share otherwise: both are kept, in
 * case the systemd and desktop of the person's session see other values than this environment.
 */
function protectedFolders(home: string, env: PathEnvironment): ProtectedFolder[] {
  const configs = unique([posix.join(home, '.config'), xdgFolder(env.XDG_CONFIG_HOME)])
  const datas = unique([posix.join(home, '.local', 'share'), xdgFolder(env.XDG_DATA_HOME)])
  const services = { name: "systemd's folder of your services", why: 'systemd starts what it finds there as you' }
  return [
    { folder: posix.join(home, '.ssh'), name: 'your SSH folder', why: 'it holds your keys and says who may log in as you' },
    { folder: posix.join(home, '.gnupg'), name: 'your GnuPG folder', why: 'it holds your keys' },
    ...configs.flatMap((config) => [
      { folder: posix.join(config, 'systemd'), ...services },
      { folder: posix.join(config, 'autostart'), name: "your desktop's autostart folder", why: 'your desktop starts what it finds there when you log in' },
      { folder: posix.join(config, 'environment.d'), name: "systemd's environment.d folder", why: "systemd sets your session's environment from it" },
    ]),
    ...datas.flatMap((data) => [
      { folder: posix.join(data, 'applications'), name: "your desktop's applications folder", why: 'your desktop starts what it finds there to open files and addresses' },
      { folder: posix.join(data, 'systemd'), ...services },
    ]),
  ]
}

/**
 * Whether a session may be opened in a folder.
 *
 * Refused: the home folder, or a folder that holds it; `/`; anything in /tmp, /var/tmp, /run (but a removable drive's
 * folder, /run/media/<user>/<drive> and below), /proc, /sys or /dev; any folder that holds one of Fieldbook's own
 * folders (data, config, state, cache, run, and the folder of the `fieldbook` command) or is in one; any folder that
 * holds or is in ~/.ssh, ~/.gnupg, ~/.config/systemd, ~/.config/autostart, ~/.config/environment.d,
 * ~/.local/share/applications or ~/.local/share/systemd (and the same in XDG_CONFIG_HOME and XDG_DATA_HOME, where
 * they are set); and any folder whose nearest .git, from the folder itself up, is the home folder's or that of a folder
 * that holds the home folder. Each folder is compared as written, after `.` and `..` are taken out; with the links in
 * the longest part of it that exists followed; and, where they exist, by device and inode.
 *
 * It looks at the disk: it follows links, reads device and inode numbers, and looks for a .git in the session's folder
 * and each folder above it, as written and as the kernel finds it (any .git that is there, a link to one followed, as
 * dsh looks for it). Without a home folder in the environment, the rules about the home folder are left out.
 * @param folder - the session's folder, as an absolute path.
 * @param paths - where Fieldbook's files are (`fieldbookPaths`).
 * @param env - the environment the paths were worked out from; its HOME is the home folder, its XDG_CONFIG_HOME and
 *   XDG_DATA_HOME say where systemd and the desktop look.
 */
export function checkSessionFolder(folder: string, paths: FieldbookPaths, env: PathEnvironment, platform: NodeJS.Platform = process.platform): SessionFolderCheck {
  // Windows' folders, names and cases: its own rule (windows/session-folder.ts).
  if (platform === 'win32') return checkWindowsSessionFolder(folder, paths, env as Readonly<Record<string, string | undefined>>)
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
  const keep = home === undefined ? [] : protectedFolders(home, env)
  for (const target of targets) {
    for (const { folder: kept, name, why } of keep) {
      for (const form of forms(kept)) {
        if (inside(target, form)) {
          return refuse('protected-folder', `${through(written, target)} is in ${name} (${form}): ${why}, so commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
        }
        if (inside(form, target)) {
          return refuse('protected-folder', `${through(written, target)} holds ${name} (${form}): ${why}, so commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
        }
      }
    }
  }
  const mounted = mountedFindings(written, targets.at(-1) ?? written, home, own, keep)
  if (!mounted.ok) return mounted
  return repositoryFindings(written, targets, home)
}

/**
 * The same checks, by what the folders are rather than by their paths, for what a bind mount shows elsewhere: the
 * session's folder, or one above it, is one of Fieldbook's or a protected one; the session's folder is the home folder,
 * one of Fieldbook's or a protected one, or holds it (where it exists already: a folder that is not there yet holds
 * nothing); or it is on the file system of /tmp, /run, /dev and the like, where that is one of its own (or the part of
 * it that exists is).
 */
function mountedFindings(
  written: string,
  target: string,
  home: string | undefined,
  own: readonly [string, string][],
  keep: readonly ProtectedFolder[],
): SessionFolderCheck {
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
  for (const { folder: kept, name, why } of keep) {
    const protectedOne = identity(kept)
    if (protectedOne !== undefined && above.has(protectedOne)) {
      return refuse('protected-folder', `${shown(written)} is in ${name} (${kept}), through a mount: ${why}, so commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
    }
    if (self !== undefined && lineage(kept).has(self)) {
      return refuse('protected-folder', `${shown(written)} holds ${name} (${kept}), through a mount: ${why}, so commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
    }
  }
  return { ok: true }
}

/**
 * Where dsh would take the project to be, for each way of writing the session's folder: refused where that is the
 * home folder or holds it, by path or by device and inode. Without a home folder in the environment, nothing is.
 */
function repositoryFindings(written: string, targets: readonly string[], home: string | undefined): SessionFolderCheck {
  if (home === undefined) return { ok: true }
  const homeForms = forms(home)
  const homeItself = identity(home)
  const homeAndAbove = lineage(home)
  for (const target of targets) {
    const root = projectRoot(target)
    if (root === undefined) continue
    const found = identity(root)
    const isHome = homeForms.includes(root) || (found !== undefined && found === homeItself)
    const holdsHome = isHome || homeForms.some((homeForm) => inside(homeForm, root)) || (found !== undefined && homeAndAbove.has(found))
    if (!holdsHome) continue
    const git = shown(posix.join(root, '.git'))
    const repository = isHome ? `your home folder's (${git})` : `${git}, and ${shown(root)} holds your home folder`
    return refuse(
      'home-repository',
      `Fieldbook does not open a session in ${through(written, target)}: the nearest .git above it is ${repository}, so dsh would take ${isHome ? 'your whole home folder' : `all of ${shown(root)}`} as the project, and give the session the instructions and skills it finds there (AGENTS.md and CLAUDE.md in every folder from there down to this one, and the skills in its .agents and .dsh folders). Make the project a git repository of its own (git init in its folder), and open that.`,
    )
  }
  return { ok: true }
}

/**
 * The folder dsh takes as a session's project: the nearest one, from the session's folder up, with a .git in it, of
 * any kind (a folder, a worktree's file, a link to either; a link to nothing is not one). `undefined` when there is
 * none: dsh then takes the session's folder itself. A .git that cannot be looked at counts as missing, as it does for
 * dsh's skills, which then go on looking further up.
 */
function projectRoot(folder: string): string | undefined {
  for (let current = folder; ; current = posix.dirname(current)) {
    if (identity(posix.join(current, '.git')) !== undefined) return current
    if (current === '/') return undefined
  }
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

/** An XDG variable's folder, cleaned, when it holds an absolute path; the specification says to ignore anything else. */
function xdgFolder(value: string | undefined): string | undefined {
  return value !== undefined && posix.isAbsolute(value) ? clean(value) : undefined
}

/** The folders given, each once, leaving out the missing. */
function unique(folders: readonly (string | undefined)[]): string[] {
  return [...new Set(folders.filter((folder): folder is string => folder !== undefined))]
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
