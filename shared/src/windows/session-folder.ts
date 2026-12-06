// Which folders a session may be opened in, on Windows: session-folder.ts's rule with Windows' folders (DESIGN-platforms
// §2.7). Refused: a folder not given as a full path on a drive (C:\…; a share's \\server\… or a device path too); a
// drive's root; the person's profile folder (USERPROFILE), or a folder that holds it; Windows' own folders (SystemRoot,
// Program Files, ProgramData) and the temporary folders (TEMP, TMP, and the profile's AppData\Local\Temp), or anything
// in them; Fieldbook's own folders, in either direction; the profile's folders whose files run as the person or hold
// their keys (.ssh, .gnupg, the Startup folder of the Start menu, PowerShell's profiles in Documents); and a folder
// whose nearest .git, from the folder up, is the profile's or that of a folder holding it (dsh would take the whole
// profile as the project). Windows names are compared without regard to case, as written and with links (junctions,
// symbolic links) followed in the part that exists.
import { realpathSync, statSync } from 'node:fs'
import { win32 } from 'node:path'
import type { FieldbookPaths } from '../paths.ts'

/** The verdict, as session-folder.ts gives it (its SessionFolderCheck; kept apart so that neither imports the other). */
export type WindowsFolderCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: 'not-absolute' | 'home-folder' | 'system-folder' | 'temporary-folder' | 'fieldbook-folder' | 'protected-folder' | 'home-repository'; readonly message: string }

/** How the disk is looked at: Node's by default; tests give a stand-in. */
export interface WindowsFolderFs {
  /** The path with its links followed, as Windows names it; throws where it does not exist. */
  readonly realpath: (path: string) => string
  /** Whether something is at the path (a .git of any kind). */
  readonly exists: (path: string) => boolean
}

const NODE_FS: WindowsFolderFs = {
  realpath: (path) => realpathSync.native(path),
  exists: (path) => {
    try {
      statSync(path)
      return true
    } catch {
      return false
    }
  },
}

const OPEN_INSTEAD = "Open the project's own folder instead, for example C:\\Users\\you\\projects\\app."

/** A full path on a drive, cleaned: `.` and `..` taken out, one backslash between names, none at the end but a root's. */
function clean(path: string): string | undefined {
  if (!/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')) return undefined
  const normal = win32.normalize(path)
  return normal.length > 3 ? normal.replace(/\\+$/, '') : normal
}

/** A path as Windows compares it: without regard to case. */
function key(path: string): string {
  return path.toLowerCase()
}

/** Whether `path` is `folder` or in it, by whole names, without regard to case. */
function inside(path: string, folder: string): boolean {
  const p = key(path)
  const f = key(folder)
  return p === f || p.startsWith(f.endsWith('\\') ? f : `${f}\\`)
}

/** The path with links followed in the longest part of it that exists, and the rest as written. */
function resolved(path: string, fs: WindowsFolderFs): string {
  const rest: string[] = []
  for (let prefix = path; ; prefix = win32.dirname(prefix)) {
    try {
      const real = fs.realpath(prefix).replace(/^\\\\\?\\/, '')
      return clean(win32.join(real, ...[...rest].reverse())) ?? path
    } catch {
      if (prefix === win32.dirname(prefix)) return path
      rest.push(win32.basename(prefix))
    }
  }
}

/** A path as written and, where it differs, as Windows finds it. */
function forms(path: string, fs: WindowsFolderFs): string[] {
  const real = resolved(path, fs)
  return key(real) === key(path) ? [path] : [path, real]
}

function shown(path: string): string {
  return JSON.stringify(path)
}

function through(written: string, target: string): string {
  return key(target) === key(written) ? shown(written) : `${shown(written)} (${shown(target)}, through a link)`
}

/** A variable's folder, cleaned, where it holds a full path on a drive. */
function folderOf(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = env[name]
  return value === undefined || value === '' ? undefined : clean(value)
}

/**
 * Whether a session may be opened in a folder on Windows (see the top of this file).
 * @param env - the environment: USERPROFILE (the profile), SystemRoot, ProgramFiles, ProgramFiles(x86), ProgramW6432,
 *   ProgramData, TEMP, TMP, LOCALAPPDATA; those not set are left out of the rule.
 */
export function checkWindowsSessionFolder(folder: string, paths: FieldbookPaths, env: Readonly<Record<string, string | undefined>>, fs: WindowsFolderFs = NODE_FS): WindowsFolderCheck {
  const refuse = (problem: Exclude<WindowsFolderCheck, { ok: true }>['problem'], message: string): WindowsFolderCheck => ({ ok: false, problem, message })
  const written = clean(folder)
  if (written === undefined) {
    return refuse('not-absolute', `A session's folder must be given by its full path on a drive, such as C:\\Users\\you\\projects\\app: ${shown(folder)} is not.`)
  }
  const targets = forms(written, fs)
  const profile = folderOf(env, 'USERPROFILE')
  const local = folderOf(env, 'LOCALAPPDATA') ?? (profile === undefined ? undefined : win32.join(profile, 'AppData', 'Local'))
  const system = ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'].map((name) => folderOf(env, name)).filter((each): each is string => each !== undefined)
  const temporary = [folderOf(env, 'TEMP'), folderOf(env, 'TMP'), local === undefined ? undefined : win32.join(local, 'Temp')].filter((each): each is string => each !== undefined)
  for (const target of targets) {
    if (/^[A-Za-z]:\\$/.test(target)) {
      return refuse('system-folder', `Fieldbook does not open a session in ${shown(target)} (a whole drive): commands the agent runs could write anywhere on it. ${OPEN_INSTEAD}`)
    }
    for (const root of temporary.flatMap((each) => forms(each, fs))) {
      if (inside(target, root)) {
        return refuse('temporary-folder', `Fieldbook does not open a session in ${through(written, target)}: it is in a temporary folder (${root}), whose files any program may delete at any time. Copy the project into a folder of your own and open that.`)
      }
    }
    for (const root of system.flatMap((each) => forms(each, fs))) {
      if (inside(target, root) || inside(root, target)) {
        return refuse('system-folder', `${through(written, target)} ${inside(target, root) ? 'is in' : 'holds'} ${root}, which holds Windows' or programs' own files, not projects. ${OPEN_INSTEAD}`)
      }
    }
  }
  const homeForms = profile === undefined ? [] : forms(profile, fs)
  for (const target of targets) {
    for (const home of homeForms) {
      if (!inside(home, target)) continue
      const which = key(target) === key(home) ? 'your profile folder itself' : `${through(written, target)}, which holds your profile folder`
      return refuse('home-folder', `Fieldbook does not open a session in ${which}: commands the agent runs may change anything in a session's folder, and here that would include your settings, your keys and Fieldbook's own files. ${OPEN_INSTEAD}`)
    }
  }
  const own: readonly [string, string][] = [
    ['data', paths.dataDir],
    ['configuration', paths.configDir],
    ['state', paths.stateDir],
    ['cache', paths.cacheDir],
    ['run', paths.runDir],
    ['command', win32.dirname(paths.binLink)],
  ]
  for (const target of targets) {
    for (const [kind, ownFolder] of own) {
      const name = kind === 'command' ? 'the folder of the fieldbook command' : `Fieldbook's own ${kind} folder`
      const cleaned = clean(ownFolder)
      if (cleaned === undefined) continue
      for (const fieldbook of forms(cleaned, fs)) {
        if (inside(target, fieldbook)) return refuse('fieldbook-folder', `${through(written, target)} is in ${name} (${fieldbook}), which commands the agent runs must not be able to change. ${OPEN_INSTEAD}`)
        if (inside(fieldbook, target)) return refuse('fieldbook-folder', `${through(written, target)} holds ${name} (${fieldbook}): commands the agent runs could change it, and with it the sandbox and dsh's configuration. ${OPEN_INSTEAD}`)
      }
    }
  }
  if (profile !== undefined) {
    const roaming = folderOf(env, 'APPDATA') ?? win32.join(profile, 'AppData', 'Roaming')
    const keep = [
      { folder: win32.join(profile, '.ssh'), name: 'your SSH folder', why: 'it holds your keys and says who may log in as you' },
      { folder: win32.join(profile, '.gnupg'), name: 'your GnuPG folder', why: 'it holds your keys' },
      { folder: win32.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'), name: 'your Startup folder', why: 'Windows starts what it finds there when you sign in' },
      { folder: win32.join(profile, 'Documents', 'WindowsPowerShell'), name: "Windows PowerShell's folder of your profiles", why: 'PowerShell runs your profile in it each time it starts' },
      { folder: win32.join(profile, 'Documents', 'PowerShell'), name: "PowerShell's folder of your profiles", why: 'PowerShell runs your profile in it each time it starts' },
    ]
    for (const target of targets) {
      for (const { folder: kept, name, why } of keep) {
        for (const form of forms(kept, fs)) {
          if (inside(target, form)) return refuse('protected-folder', `${through(written, target)} is in ${name} (${form}): ${why}, so commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
          if (inside(form, target)) return refuse('protected-folder', `${through(written, target)} holds ${name} (${form}): ${why}, so commands the agent runs must not be able to change it. ${OPEN_INSTEAD}`)
        }
      }
    }
    for (const target of targets) {
      const root = projectRoot(target, fs)
      if (root === undefined || !homeForms.some((home) => inside(home, root))) continue
      const isHome = homeForms.some((home) => key(home) === key(root))
      const git = shown(win32.join(root, '.git'))
      return refuse(
        'home-repository',
        `Fieldbook does not open a session in ${through(written, target)}: the nearest .git above it is ${isHome ? `your profile folder's (${git})` : `${git}, and ${shown(root)} holds your profile folder`}, so dsh would take ${isHome ? 'your whole profile folder' : `all of ${shown(root)}`} as the project, and give the session the instructions and skills it finds there. Make the project a git repository of its own (git init in its folder), and open that.`,
      )
    }
  }
  return { ok: true }
}

/** The nearest folder, from `folder` up, with a .git of any kind in it; undefined when there is none. */
function projectRoot(folder: string, fs: WindowsFolderFs): string | undefined {
  for (let current = folder; ; current = win32.dirname(current)) {
    if (fs.exists(win32.join(current, '.git'))) return current
    if (current === win32.dirname(current)) return undefined
  }
}
