// Finding Fieldbook's install: the folders (the default ones, or the Fieldbook home a setting names), install.json,
// and the `fieldbook` command that runs the agent's supervisor.
import { access, constants } from 'node:fs/promises'
import { fieldbookPaths, InstallError, readInstall, STARTED_BY_VARIABLE } from '@fieldbook/shared'
import type { FieldbookPaths, InstallRecord, SupervisorCommand } from '@fieldbook/shared'
import { checkVersion } from './versions.ts'

/** What the extension found. */
export type InstallVerdict =
  | { readonly kind: 'ok'; readonly record: InstallRecord; readonly supervisor: SupervisorCommand }
  /** No install.json: setup has not been run (or not with this Fieldbook home). */
  | { readonly kind: 'not-installed' }
  /** Fieldbook's dsh is older than this extension needs. */
  | { readonly kind: 'needs-update'; readonly installed: string; readonly wanted: string }
  /** Fieldbook's dsh is one this extension was not tested with. */
  | { readonly kind: 'untested'; readonly installed: string; readonly wanted: string }
  /** install.json cannot be read, or the `fieldbook` command it needs is missing. */
  | { readonly kind: 'broken'; readonly message: string }

/**
 * The folders, from this process's environment and the `fieldbook.home` setting: the setting, when set, is the
 * Fieldbook home (FIELDBOOK_HOME), as setup was run with it.
 */
export function pathsFor(env: NodeJS.ProcessEnv, home: string): { paths: FieldbookPaths; env: NodeJS.ProcessEnv } {
  const withHome = home.trim() === '' ? env : { ...env, FIELDBOOK_HOME: home.trim() }
  return { paths: fieldbookPaths(withHome), env: withHome }
}

/**
 * Variables of VS Code's own process that are not the person's: the agent's commands get the environment of whoever
 * started it (PLAN A16), and a window's handles (its IPC socket, Electron's switches) are not theirs to have.
 */
const VS_CODE_OWN = /^(VSCODE_|ELECTRON_)|^(APPLICATIONINSIGHTS_CONFIGURATION_CONTENT|CHROME_DESKTOP|GDK_BACKEND|ORIGINAL_XDG_CURRENT_DESKTOP)$/i

/** The environment the agent's supervisor gets when this window starts it: the person's, without VS Code's own. */
export function agentEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || VS_CODE_OWN.test(name) || name === STARTED_BY_VARIABLE) continue
    result[name] = value
  }
  return result
}

/**
 * How this window starts the agent: `fieldbook agent serve`, the command setup installed, with the person's
 * environment. The supervisor finds everything else from the Fieldbook home.
 */
export function supervisorCommand(paths: FieldbookPaths, env: NodeJS.ProcessEnv): SupervisorCommand {
  return { command: paths.binLink, args: ['agent', 'serve'], env: agentEnvironment(env) }
}

/** Read install.json and check it against what this extension supports. */
export async function findInstall(paths: FieldbookPaths, env: NodeJS.ProcessEnv): Promise<InstallVerdict> {
  let record: InstallRecord | undefined
  try {
    record = await readInstall(paths.installJson)
  } catch (error) {
    return { kind: 'broken', message: error instanceof InstallError ? error.message : `${paths.installJson} cannot be read: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (record === undefined) return { kind: 'not-installed' }
  const version = checkVersion(record.dsh.version)
  if (version.kind === 'older') return { kind: 'needs-update', installed: version.installed, wanted: version.wanted }
  if (version.kind === 'untested') return { kind: 'untested', installed: version.installed, wanted: version.wanted }
  try {
    await access(paths.binLink, constants.X_OK)
  } catch {
    return { kind: 'broken', message: `Fieldbook's command is missing from ${paths.binLink}, so the agent cannot be started. Run Fieldbook's setup again.` }
  }
  return { kind: 'ok', record, supervisor: supervisorCommand(paths, env) }
}
