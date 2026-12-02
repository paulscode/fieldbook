// Where Fieldbook keeps its files. Every path is a pure function of an environment object, so nothing here reads
// the real environment or touches the disk.
import { isAbsolute, join } from 'node:path'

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
}

/** Every file and folder Fieldbook uses on this computer. */
export interface FieldbookPaths {
  /** The Fieldbook home: Node, dsh, dsh's own home and the run folder. Mode 0700. */
  readonly dataDir: string
  /** `config.json` and the generated patch. */
  readonly configDir: string
  /** Logs and doctor reports. */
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
  /** The folder dsh is started in. Never a project. */
  readonly runDir: string
  /** Where the running agent is: process ID, sign-in URL, versions. Mode 0600. */
  readonly agentJson: string
  /** One lease file for each open window. */
  readonly clientsDir: string
  readonly agentLog: string
  /** The script dsh runs every sandboxed command through. */
  readonly sandboxRunner: string
  /** An empty file the sandbox shows in place of the credentials file. */
  readonly emptyFile: string
  /** The source of truth: the server's address and the options. No secrets. */
  readonly configJson: string
  /** dsh's configuration, generated from `config.json`. Never edited by hand. */
  readonly patchFile: string
  /** The `fieldbook` command. */
  readonly binLink: string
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
 * variable. With `FIELDBOOK_HOME` everything is under that folder (`data`, `config`, `state`, `cache`, `bin`), and
 * the person's home folder is not used at all.
 * @param env - the environment to read; pass `process.env`.
 * @throws when the home folder is needed and not known, or `FIELDBOOK_HOME` is not an absolute path.
 */
export function fieldbookPaths(env: PathEnvironment): FieldbookPaths {
  const root = nonEmpty(env.FIELDBOOK_HOME)
  if (root !== undefined) {
    if (!isAbsolute(root)) throw new Error(`FIELDBOOK_HOME must be an absolute path (found "${root}").`)
    return layout({
      dataDir: join(root, 'data'),
      configDir: join(root, 'config'),
      stateDir: join(root, 'state'),
      cacheDir: join(root, 'cache'),
      binDir: join(root, 'bin'),
    })
  }
  const home = nonEmpty(env.HOME)
  if (home === undefined || !isAbsolute(home)) {
    throw new Error('Fieldbook cannot tell where your home folder is: the HOME variable is not set to a folder.')
  }
  return layout({
    dataDir: join(xdgBase(env.XDG_DATA_HOME, join(home, '.local', 'share')), 'fieldbook'),
    configDir: join(xdgBase(env.XDG_CONFIG_HOME, join(home, '.config')), 'fieldbook'),
    stateDir: join(xdgBase(env.XDG_STATE_HOME, join(home, '.local', 'state')), 'fieldbook'),
    cacheDir: join(xdgBase(env.XDG_CACHE_HOME, join(home, '.cache')), 'fieldbook'),
    binDir: join(home, '.local', 'bin'),
  })
}

interface BaseFolders {
  dataDir: string
  configDir: string
  stateDir: string
  cacheDir: string
  binDir: string
}

function layout({ dataDir, configDir, stateDir, cacheDir, binDir }: BaseFolders): FieldbookPaths {
  const dshHome = join(dataDir, 'dsh-home')
  const runDir = join(dataDir, 'run')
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
    agentLog: join(runDir, 'agent.log'),
    sandboxRunner: join(dataDir, 'bin', 'fieldbook-sandbox'),
    emptyFile: join(dataDir, 'empty'),
    configJson: join(configDir, 'config.json'),
    patchFile: join(configDir, 'dsh.patch.yml'),
    binLink: join(binDir, 'fieldbook'),
    nodeDir: (version) => join(dataDir, 'node', versionFolder(version)),
    dshDir: (version) => join(dataDir, 'dsh', versionFolder(version)),
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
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
