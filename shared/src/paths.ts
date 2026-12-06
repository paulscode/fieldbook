// Where Fieldbook keeps its files. Every path is a function of an environment object, so nothing here reads the
// real environment. Read from the disk: whether the runtime folder is the person's own (see PathOptions; tests pass a
// stand-in for that), and, the first time a process names each of Fieldbook's folders, where it is with links followed,
// which Fieldbook then makes its folders by (own-folders.ts).
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, win32 } from 'node:path'
import { noteOwnFolders } from './own-folders.ts'

/** The environment variables that decide where Fieldbook's files live. `process.env` fits. */
export interface PathEnvironment {
  /** The person's home folder. */
  readonly HOME?: string | undefined
  /** When set, everything lives under this one folder. Tests and CI use it. */
  readonly FIELDBOOK_HOME?: string | undefined
  readonly XDG_DATA_HOME?: string | undefined
  readonly XDG_CONFIG_HOME?: string | undefined
  readonly XDG_STATE_HOME?: string | undefined
  readonly XDG_CACHE_HOME?: string | undefined
  /** The person's runtime folder (`/run/user/<uid>`): on this computer's own disk, and emptied at every boot. */
  readonly XDG_RUNTIME_DIR?: string | undefined
  /** On Windows: the person's local application data (`C:\Users\<name>\AppData\Local`), where Fieldbook lives. */
  readonly LOCALAPPDATA?: string | undefined
  /** On Windows: the person's profile folder, which a FIELDBOOK_HOME must be in. */
  readonly USERPROFILE?: string | undefined
}

export interface PathOptions {
  /**
   * Whether a folder belongs to the person running this and only they can enter it (mode 0700), as the XDG rules
   * require of the runtime folder. The runtime folder is used only then. The default looks at the folder on disk.
   */
  readonly isPrivateFolder?: (folder: string) => boolean
  /** The system the layout is for: this process's when left out (tests give another). */
  readonly platform?: NodeJS.Platform
}

/** The name of the `fieldbook` command's file: a .cmd on Windows (WINDOWS_COMMAND_NAME), a sh launcher elsewhere. */
export const WINDOWS_COMMAND_NAME = 'fieldbook.cmd'

/** Every file and folder Fieldbook uses on this computer. */
export interface FieldbookPaths {
  /** The Fieldbook home: Node, dsh, dsh's own home and the run folder. Mode 0700. */
  readonly dataDir: string
  /** `config.json` and the generated patch. */
  readonly configDir: string
  /** Logs, doctor reports and the undo history (checkpoints/). */
  readonly stateDir: string
  /** Downloads and the npm cache. */
  readonly cacheDir: string
  /** What is installed: versions, hashes, when. */
  readonly installJson: string
  /** dsh's home (`DSH_HOME`): sessions, storages, profiles. Never `~/.dsh`. */
  readonly dshHome: string
  /** dsh's credentials file, which holds the Outcrop token. Mode 0600. */
  readonly credentialsFile: string
  /** The list of bundles dsh's `web` profile loads; the lockdown check reads it. */
  readonly profilePackageJson: string
  /** `DSH_AGENTS_HOME`: empty unless the person chooses to use `~/.agents`. */
  readonly agentsHome: string
  /**
   * The runtime folder: where the running agent keeps its files, and the folder dsh is started in (never a
   * project). `$XDG_RUNTIME_DIR/fieldbook-<tag>` when that folder is the person's own, so that it is on this
   * computer's own disk and gone after a reboot, with the tag of this Fieldbook home's data folder (runDirName), so
   * that two homes of one person never share it; otherwise `run` in the Fieldbook home. Mode 0700.
   */
  readonly runDir: string
  /** Where the running agent is: process IDs, versions, state. Never its sign-in URL. Mode 0600. */
  readonly agentJson: string
  /** One lease file for each client while it is open. */
  readonly clientsDir: string
  /** dsh's output and the supervisor's notes, tokens redacted. In the state folder: it outlives a reboot. */
  readonly agentLog: string
  /** The source of truth: the server's address and the options. No secrets. */
  readonly configJson: string
  /** dsh's configuration, generated from `config.json`. Never edited by hand. */
  readonly patchFile: string
  /**
   * The server's own certificate authority, PEM, mode 0600, where config.json's `server.caSha256` names one, in a file
   * named after the start of that fingerprint: a run stopped between writing it and writing config.json leaves
   * config.json naming the file it named before. Fieldbook's requests trust it for the server alone; dsh, for whatever
   * it may sign (server-ca.ts).
   */
  readonly serverCa: (sha256: string) => string
  /** The `fieldbook` command. */
  readonly binLink: string
  /** The private copies of Node, one folder for each version: Node as nodejs.org publishes it. */
  readonly nodeFolder: string
  /** The pinned dsh, one folder for each version: the packages `npm ci` of pin/ installs, nothing of the person's. */
  readonly dshFolder: string
  /** The private copy of Node of one version. */
  nodeDir(version: string): string
  /** The pinned dsh of one version. */
  dshDir(version: string): string
}

/**
 * Work out where Fieldbook's files live.
 *
 * Without `FIELDBOOK_HOME` the folders follow the XDG base directory rules: `~/.local/share/fieldbook`,
 * `~/.config/fieldbook`, `~/.local/state/fieldbook` and `~/.cache/fieldbook`, each moved by its `XDG_*_HOME`
 * variable; the runtime folder is in `$XDG_RUNTIME_DIR` when that is the person's own. With `FIELDBOOK_HOME`
 * everything is under that folder (`data`, `config`, `state`, `cache`, `bin`), and the person's home folder is not
 * used at all.
 * @param env - the environment to read; pass `process.env`.
 * @throws when the home folder is needed and not known, or `FIELDBOOK_HOME` is not an absolute path.
 */
export function fieldbookPaths(env: PathEnvironment, options: PathOptions = {}): FieldbookPaths {
  const platform = options.platform ?? process.platform
  const root = nonEmpty(env.FIELDBOOK_HOME)
  if (platform === 'win32') return windowsPaths(env, root)
  if (root !== undefined) {
    if (!isAbsolute(root)) throw new Error(`FIELDBOOK_HOME must be an absolute path (found "${root}").`)
    return layout({
      dataDir: join(root, 'data'),
      configDir: join(root, 'config'),
      stateDir: join(root, 'state'),
      cacheDir: join(root, 'cache'),
      binDir: join(root, 'bin'),
      runtimeDir: undefined,
    })
  }
  const home = nonEmpty(env.HOME)
  if (home === undefined || !isAbsolute(home)) {
    throw new Error('Fieldbook cannot tell where your home folder is: the HOME variable is not set to a folder.')
  }
  const runtime = env.XDG_RUNTIME_DIR
  const isPrivate = options.isPrivateFolder ?? isPrivateFolderOnDisk
  const dataDir = join(xdgBase(env.XDG_DATA_HOME, join(home, '.local', 'share')), 'fieldbook')
  return layout({
    dataDir,
    configDir: join(xdgBase(env.XDG_CONFIG_HOME, join(home, '.config')), 'fieldbook'),
    stateDir: join(xdgBase(env.XDG_STATE_HOME, join(home, '.local', 'state')), 'fieldbook'),
    cacheDir: join(xdgBase(env.XDG_CACHE_HOME, join(home, '.cache')), 'fieldbook'),
    binDir: join(home, '.local', 'bin'),
    runtimeDir: runtime !== undefined && isAbsolute(runtime) && isPrivate(runtime) ? join(runtime, runDirName(dataDir)) : undefined,
  })
}

/**
 * Windows (DESIGN-platforms §6.2, decision D5): everything in one folder, `%LOCALAPPDATA%\Fieldbook` (FIELDBOOK_HOME
 * instead, where given), with `data`, `config`, `state`, `cache` and `bin` in it, nothing in the roaming profile; the
 * runtime folder is `run` in the data folder (Windows has no per-boot one of the person's), and the command is
 * `bin\fieldbook.cmd`, which setup puts on the person's own PATH.
 */
function windowsPaths(env: PathEnvironment, home: string | undefined): FieldbookPaths {
  const onDrive = (path: string): boolean => /^[A-Za-z]:\\/.test(path) && win32.isAbsolute(path)
  let root = home
  if (root !== undefined) {
    if (!onDrive(root)) throw new Error(`FIELDBOOK_HOME must be an absolute path on a drive, such as C:\\Users\\you\\fieldbook (found "${root}").`)
    // Inside the person's profile only, for now: a folder elsewhere (C:\fieldbook, D:\...) takes the permissions of
    // the folder it is made in, which commonly let every account of the computer read it, and change what is in it.
    const profile = env.USERPROFILE
    const inside = (path: string, folder: string): boolean => path.toLowerCase().startsWith(`${win32.normalize(folder).replace(/\\+$/, '').toLowerCase()}\\`)
    // Either may be written with 8.3 short names (C:\Users\RUNNER~1): compared as written, and by their long names.
    const within = (path: string, folder: string): boolean => inside(path, folder) || inside(longName(path), longName(folder))
    if (profile === undefined || !onDrive(profile) || !within(win32.normalize(root), profile)) {
      throw new Error(`FIELDBOOK_HOME must be a folder in your profile folder (${profile ?? '%USERPROFILE%'}), such as ${profile === undefined ? 'C:\\Users\\you' : profile}\\fieldbook, on Windows: a folder elsewhere would let other accounts of this computer read Fieldbook's files (found "${root}").`)
    }
  } else {
    const local = nonEmpty(env.LOCALAPPDATA)
    if (local === undefined || !onDrive(local)) throw new Error('Fieldbook cannot tell where your local application data is: the LOCALAPPDATA variable is not set to a folder on a drive.')
    root = win32.join(local, 'Fieldbook')
  }
  root = win32.normalize(root).replace(/(?<=.{3})\\+$/, '')
  return layout(
    {
      dataDir: win32.join(root, 'data'),
      configDir: win32.join(root, 'config'),
      stateDir: win32.join(root, 'state'),
      cacheDir: win32.join(root, 'cache'),
      binDir: win32.join(root, 'bin'),
      runtimeDir: undefined,
    },
    win32.join,
    WINDOWS_COMMAND_NAME,
  )
}

/**
 * The name of a Fieldbook home's runtime folder in `$XDG_RUNTIME_DIR`: `fieldbook-` and the first 16 hex digits of
 * the SHA-256 of its data folder, as written (no link resolved: the name is worked out without looking at the disk).
 * One person's homes then each have their own folder there, and so their own agent: 16 hex digits are 64 bits, so
 * that two folders of one person never get the same name by chance, and the agent's socket path stays well inside
 * the limit of a socket's path (`/run/user/1000/fieldbook-0123456789abcdef/agent.sock` is 52 bytes).
 */
export function runDirName(dataDir: string): string {
  return `fieldbook-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`
}

/**
 * Whether a folder is one that fieldbookPaths gives for this Fieldbook home, whatever the XDG_RUNTIME_DIR: `run` in
 * its data folder, or a folder named runDirName of its data folder in a runtime folder of the person's: the one this
 * process uses, `/run/user/<their user ID>` (systemd's, which every session of theirs has as its XDG_RUNTIME_DIR), or
 * another that is a runtime folder by the XDG rules (the person's own, mode 0700, not a link), as another session's
 * XDG_RUNTIME_DIR may be. A folder that a record names is trusted only then.
 * @param uid - the person's user ID; this process's when left out.
 */
export function isOwnRunDir(paths: Pick<FieldbookPaths, 'dataDir' | 'runDir'>, folder: string, { uid = process.getuid?.(), isPrivateFolder = isPrivateFolderOnDisk }: { uid?: number | undefined; isPrivateFolder?: (folder: string) => boolean } = {}): boolean {
  if (!isAbsolute(folder) || folder !== join(folder, '.')) return false
  if (folder === join(paths.dataDir, 'run')) return true
  if (basename(folder) !== runDirName(paths.dataDir)) return false
  const parent = dirname(folder)
  if (paths.runDir !== join(paths.dataDir, 'run') && parent === dirname(paths.runDir)) return true
  if (uid !== undefined && parent === `/run/user/${uid}`) return true
  return isPrivateFolder(parent)
}

interface BaseFolders {
  dataDir: string
  configDir: string
  stateDir: string
  cacheDir: string
  binDir: string
  /** The runtime folder, when there is a usable one; `run` in the Fieldbook home otherwise. */
  runtimeDir: string | undefined
}

function layout({ dataDir, configDir, stateDir, cacheDir, binDir, runtimeDir }: BaseFolders, join: (...parts: string[]) => string = defaultJoin, command = 'fieldbook'): FieldbookPaths {
  const dshHome = join(dataDir, 'dsh-home')
  const runDir = runtimeDir ?? join(dataDir, 'run')
  const nodeFolder = join(dataDir, 'node')
  const dshFolder = join(dataDir, 'dsh')
  // Where each is now, links followed, the first time this process names it: what Fieldbook makes its folders by.
  noteOwnFolders([dataDir, configDir, stateDir, cacheDir, runDir, binDir])
  return {
    dataDir,
    configDir,
    stateDir,
    cacheDir,
    installJson: join(dataDir, 'install.json'),
    dshHome,
    credentialsFile: join(dshHome, '.credentials.yaml'),
    profilePackageJson: join(dshHome, 'profiles', 'web', 'package.json'),
    agentsHome: join(dataDir, 'agents-home'),
    runDir,
    agentJson: join(runDir, 'agent.json'),
    clientsDir: join(runDir, 'clients'),
    agentLog: join(stateDir, 'agent.log'),
    configJson: join(configDir, 'config.json'),
    patchFile: join(configDir, 'dsh.patch.yml'),
    serverCa: (sha256) => join(configDir, `server-ca-${sha256.replace(/:/g, '').slice(0, 16).toLowerCase()}.pem`),
    binLink: join(binDir, command),
    nodeFolder,
    dshFolder,
    nodeDir: (version) => join(nodeFolder, versionFolder(version)),
    dshDir: (version) => join(dshFolder, versionFolder(version)),
  }
}

const defaultJoin = join

/**
 * A Windows path by its long names, as far as it exists (Windows' own realpath expands 8.3 short names); as written
 * where nothing of it can be looked at, or on another system.
 */
function longName(path: string): string {
  if (process.platform !== 'win32') return path
  const rest: string[] = []
  for (let at = win32.normalize(path); ; at = win32.dirname(at)) {
    try {
      return win32.join(realpathSync.native(at), ...rest.reverse())
    } catch {
      if (at === win32.dirname(at)) return path
      rest.push(win32.basename(at))
    }
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

/**
 * A folder that belongs to the person running this, mode 0700 exactly, and not a link to one. Anything unclear counts
 * as not private.
 */
function isPrivateFolderOnDisk(folder: string): boolean {
  try {
    const status = lstatSync(folder)
    return status.isDirectory() && typeof process.getuid === 'function' && status.uid === process.getuid() && (status.mode & 0o777) === 0o700
  } catch {
    return false
  }
}

/** An XDG variable counts only when it holds an absolute path; the specification says to ignore anything else. */
function xdgBase(value: string | undefined, fallback: string): string {
  return value !== undefined && isAbsolute(value) ? value : fallback
}

/**
 * A version is used as a folder name, so it must not be able to name any other folder: no separators, and it
 * starts with a letter or a digit.
 */
function versionFolder(version: string): string {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) throw new Error(`"${version}" is not a version number.`)
  return version
}
