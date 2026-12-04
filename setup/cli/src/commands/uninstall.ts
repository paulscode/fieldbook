// fieldbook uninstall: remove Fieldbook from this computer (PLAN §3.6). It stops the agent, then removes the command,
// Node, dsh, the core, the configuration and the patch, the logs and the downloads; it keeps the sessions (dsh's
// sessions/ folder) unless --purge. Before that, on a server that can do it (`self-revoke` in its /health), it offers
// to revoke this computer's token, so that no working token is left behind. Afterwards nothing of Fieldbook's is left
// but what it kept, and it says what that is and where.
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  agentStatus,
  canRevokeItself,
  clearStoppedOnPurpose,
  getHealth,
  isOwnRunDir,
  loadConfig,
  makeRunFolder,
  markStoppedOnPurpose,
  readInstall,
  readToken,
  readWhere,
  revokeToken,
  stopAgent,
} from '@fieldbook/shared'
import type { FieldbookConfig, FieldbookPaths, InstallRecord } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { Cancelled, terminalAsker } from '../ask.ts'
import { EXIT, pathsOf } from '../context.ts'
import type { Io } from '../context.ts'
import { isOurLauncher, readLauncher } from '../core.ts'
import { removeEmptyFolders } from '../folders.ts'
import { processesIn, stopProcesses } from '../processes.ts'
import { dshProjectKey, questionFolder } from '../question.ts'
import { Report, tilde } from '../report.ts'
import { APPARMOR_FILE } from '../sandbox.ts'

export const UNINSTALL_HELP = `fieldbook uninstall: remove Fieldbook from this computer

Usage: fieldbook uninstall [--purge] [--revoke-token | --keep-token] [--yes] [--dry-run]

It stops the agent, then removes the fieldbook command, Fieldbook's Node, DeepSeek Harness, Fieldbook's core,
config.json and DeepSeek Harness's patch, the logs and the downloads. Your sessions are kept, unless --purge.

  --purge         remove the sessions too: nothing of Fieldbook's is left
  --revoke-token  revoke this computer's token on the server first, without asking (on servers that can)
  --keep-token    leave the token working on the server, without asking
  --yes           do not ask before removing, and stop a session that is still running
  --dry-run       say what would be removed and kept; remove nothing

Exit code 0 when it is done; 1 when it could not be (nothing is removed when the token could not be revoked as
asked); 2 when the command line was not understood.
`

export async function uninstallCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['purge', 'revoke-token', 'keep-token', 'yes', 'dry-run', 'help'])
  if (args.flags.has('help')) {
    io.out(UNINSTALL_HELP)
    return EXIT.ok
  }
  if (args.words.length > 0) throw new UsageError(`fieldbook uninstall takes options only, not "${(args.words[0] ?? '').slice(0, 40)}".`)
  if (args.flags.has('revoke-token') && args.flags.has('keep-token')) throw new UsageError('Give --revoke-token or --keep-token, not both.')
  const options: UninstallOptions = {
    purge: args.flags.has('purge'),
    token: args.flags.has('revoke-token') ? 'revoke' : args.flags.has('keep-token') ? 'keep' : 'ask',
    yes: args.flags.has('yes'),
    dryRun: args.flags.has('dry-run'),
  }
  try {
    return await uninstall(io, options)
  } catch (error) {
    if (error instanceof Cancelled) {
      io.out('\nStopped at a question; nothing was removed.\n')
      return EXIT.cancelled
    }
    throw error
  }
}

interface UninstallOptions {
  readonly purge: boolean
  readonly token: 'revoke' | 'keep' | 'ask'
  readonly yes: boolean
  readonly dryRun: boolean
}

async function uninstall(io: Io, options: UninstallOptions): Promise<number> {
  const paths = pathsOf(io)
  const env = io.env
  const report = new Report(io)
  const ask = io.asker ?? terminalAsker()
  report.say(`Removing Fieldbook from this computer${options.dryRun ? ': a dry run, which removes nothing' : ''}.`)
  const install = await readInstall(paths.installJson).catch(() => undefined)
  const config = await loadConfig(paths.configJson).catch(() => undefined)
  const sessions = join(paths.dshHome, 'sessions')
  const keepSessions = !options.purge && existsSync(sessions)

  if (!options.dryRun && !options.yes && io.interactive) {
    const what = keepSessions ? `Your sessions are kept, in ${tilde(sessions, env)}.` : 'Your sessions are removed too.'
    if (!(await ask.yesNo(`Remove Fieldbook from this computer? ${what}`, false))) {
      report.say('Nothing was removed.')
      return EXIT.ok
    }
  }

  // The token first: revoking it takes the token, which goes with the rest.
  const revoked = await settleToken(io, report, paths, config, options)
  if (revoked === 'stop') return EXIT.failed

  // The agent, and anything of Fieldbook's still running from this home.
  const elsewhere = await readWhere(join(paths.dataDir, 'agent.where')).catch(() => undefined)
  if (!(await stopEverything(io, report, paths, options))) return EXIT.failed

  // The files.
  const removed = options.dryRun ? [] : await removeFiles(io, report, paths, install, elsewhere?.runDir, keepSessions)
  if (options.dryRun) {
    report.note(`Would remove: ${describeFolders(paths, env).join(', ')}.`)
    report.note(keepSessions ? `Would keep your sessions, in ${tilde(sessions, env)}.` : 'Would keep nothing.')
    return EXIT.ok
  }
  for (const line of removed) report.ok(line)
  report.say('')
  if (keepSessions) report.say(`Kept: your sessions, in ${tilde(sessions, env)}. fieldbook setup uses them again; to remove them, delete that folder.`)
  else report.say("None of Fieldbook's files are left.")
  // A change to the system itself, which only sudo can undo: said, not done.
  if (existsSync(APPARMOR_FILE)) {
    report.say(
      `The AppArmor profile for bwrap in ${APPARMOR_FILE} stays (fieldbook setup --fix-sandbox adds it, and other programs may use bwrap). To remove it: sudo apparmor_parser -R ${APPARMOR_FILE} && sudo rm ${APPARMOR_FILE}`,
    )
  }
  if (revoked === 'kept') report.say("This computer's token still works on the server: revoke it in the Outcrop console (Tokens) if nothing else uses it.")
  return EXIT.ok
}

/**
 * Revoke the token where the server can and the person wants it, before anything is removed.
 * @returns `revoked`, `kept` (it still works on the server), `none` (there was none), or `stop` when the revocation
 * that was asked for did not happen, and nothing must be removed.
 */
async function settleToken(io: Io, report: Report, paths: FieldbookPaths, config: FieldbookConfig | undefined, options: UninstallOptions): Promise<'revoked' | 'kept' | 'none' | 'stop'> {
  const token = await readToken(paths.credentialsFile).catch(() => undefined)
  if (token === undefined || config === undefined) return 'none'
  if (options.token === 'keep') return 'kept'
  const server = config.server.url
  const health = await getHealth(server, { timeoutMs: 10_000 }).catch(() => undefined)
  if (health === undefined || !canRevokeItself(health)) {
    const why = health === undefined ? `${server} does not answer` : `${server} cannot revoke a token at the token's own request`
    if (options.token === 'revoke') {
      report.fail(`The token was not revoked: ${why}. Nothing was removed.`, 'Revoke it in the Outcrop console (Tokens), then run fieldbook uninstall --keep-token.')
      return 'stop'
    }
    report.note(`The token cannot be revoked from here: ${why}.`)
    return 'kept'
  }
  let revoke = options.token === 'revoke'
  if (options.token === 'ask') {
    if (!io.interactive) {
      report.note('The token was not revoked: there is no terminal to ask on. fieldbook uninstall --revoke-token revokes it.')
      return 'kept'
    }
    revoke = await (io.asker ?? terminalAsker()).yesNo("Revoke this computer's token on the server first, so that no working token is left behind?", true)
  }
  if (!revoke) return 'kept'
  if (options.dryRun) {
    report.note(`Would revoke this computer's token on ${server}.`)
    return 'kept'
  }
  try {
    const { name } = await revokeToken(server, token, { timeoutMs: 15_000 })
    report.ok(`Revoked this computer's token on the server${name === null ? '' : ` ("${name}")`}`)
    return 'revoked'
  } catch (error) {
    report.fail(`The token was not revoked: ${error instanceof Error ? error.message : String(error)} Nothing was removed.`, 'Try again, or revoke it in the Outcrop console (Tokens) and run fieldbook uninstall --keep-token.')
    return 'stop'
  }
}

/** Stop the agent, and whatever else still runs Fieldbook's programs from this home. @returns false to stop here. */
async function stopEverything(io: Io, report: Report, paths: FieldbookPaths, options: UninstallOptions): Promise<boolean> {
  const status = await agentStatus(paths).catch(() => undefined)
  if (status !== undefined) {
    const running = status.state === 'ready' ? status.sessionsRunning : 0
    let force = false
    if (running !== 0) {
      const what = running === null ? 'A session may be running in the agent' : running === 1 ? 'A session is running in the agent' : `${running} sessions are running in the agent`
      if (options.yes) force = true
      else if (io.interactive) force = await (io.asker ?? terminalAsker()).yesNo(`${what}. Stop it, and its turn?`, false)
      if (!force) {
        report.fail(`${what}, so Fieldbook was not removed.`, 'Run fieldbook uninstall again when it has finished, or with --yes to stop it.')
        return false
      }
    }
    if (options.dryRun) report.note('Would stop the agent.')
    else {
      // Word that it was stopped on purpose first (stopped.ts), so that no VS Code window starts it again while its
      // files are removed; taken back if the stop fails. The runtime folder, the word with it, goes at the end.
      await makeRunFolder(paths.runDir)
      await markStoppedOnPurpose(paths, 'fieldbook uninstall')
      try {
        await stopAgent(paths, { force: true, timeoutMs: 0 })
        report.ok('Stopped the agent')
      } catch (error) {
        await clearStoppedOnPurpose(paths)
        report.warn(`The agent did not stop when asked: ${error instanceof Error ? error.message : String(error)}`, "What is left of it is stopped with Fieldbook's other processes, next.")
      }
    }
  }
  if (options.dryRun) return true
  const left = await processesIn([paths.nodeFolder, paths.dshFolder, join(paths.dataDir, 'core')])
  if (left.length > 0) {
    const stubborn = await stopProcesses(left.map((entry) => entry.pid))
    report.ok(`Stopped ${left.length === 1 ? "a process that ran Fieldbook's programs" : `${left.length} processes that ran Fieldbook's programs`}`)
    if (stubborn.length > 0) {
      report.fail(`Process ${stubborn.join(', ')} would not stop, so Fieldbook was not removed.`, 'Stop it yourself (kill -9), then run fieldbook uninstall again.')
      return false
    }
  }
  return true
}

/** Remove Fieldbook's files, keeping the sessions where asked; then the folders setup made that are empty now. */
async function removeFiles(io: Io, report: Report, paths: FieldbookPaths, install: InstallRecord | undefined, otherRunDir: string | undefined, keepSessions: boolean): Promise<string[]> {
  const env = io.env
  const done: string[] = []
  const launcher = readLauncher(paths.binLink)
  if (launcher !== undefined && isOurLauncher(launcher)) {
    await rm(paths.binLink, { force: true })
    done.push(`Removed the fieldbook command (${tilde(paths.binLink, env)})`)
  } else if (launcher !== undefined) {
    report.warn(`${tilde(paths.binLink, env)} is not Fieldbook's, and was left as it is.`)
  }
  if (keepSessions) {
    // Everything in the data folder but the sessions in dsh's home: the token, Node, dsh, the core, install.json.
    for (const entry of await readdir(paths.dataDir)) {
      if (entry !== 'dsh-home') await rm(join(paths.dataDir, entry), { recursive: true, force: true })
    }
    for (const entry of await readdir(paths.dshHome).catch(() => [] as string[])) {
      if (entry !== 'sessions') await rm(join(paths.dshHome, entry), { recursive: true, force: true })
    }
    // The sessions of setup's and doctor's test questions are Fieldbook's, not the person's.
    await rm(join(paths.dshHome, 'sessions', dshProjectKey(questionFolder(paths))), { recursive: true, force: true })
    done.push(`Removed Node, DeepSeek Harness, Fieldbook's core and this computer's token (in ${tilde(paths.dataDir, env)})`)
  } else {
    await rm(paths.dataDir, { recursive: true, force: true })
    done.push(`Removed Node, DeepSeek Harness, Fieldbook's core, this computer's token and your sessions (${tilde(paths.dataDir, env)})`)
  }
  for (const [folder, what] of [
    [paths.configDir, "config.json and DeepSeek Harness's patch"],
    [paths.stateDir, 'the logs and doctor reports'],
    [paths.cacheDir, 'the downloads'],
  ] as const) {
    if (!existsSync(folder)) continue
    await rm(folder, { recursive: true, force: true })
    done.push(`Removed ${what} (${tilde(folder, env)})`)
  }
  // The runtime folders: this one, and the one the agent ran in if that was another, only when it is a runtime folder of
  // this home (fieldbook-<16 hex>, from its data folder: isOwnRunDir), since agent.where could name any folder.
  for (const folder of new Set([paths.runDir, ...(otherRunDir !== undefined && isOwnRunDir(paths, otherRunDir) ? [otherRunDir] : [])])) {
    if (existsSync(folder)) await rm(folder, { recursive: true, force: true })
  }
  // Those that hold something now (the sessions, the person's own files) stay.
  const made = await removeEmptyFolders(install?.madeFolders ?? [])
  if (made.length > 0) done.push(`Removed the empty folders setup had made (${made.map((folder) => tilde(folder, env)).join(', ')})`)
  return done
}

function describeFolders(paths: FieldbookPaths, env: NodeJS.ProcessEnv): string[] {
  return [paths.binLink, paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir].map((path) => tilde(path, env))
}
