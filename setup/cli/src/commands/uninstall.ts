// fieldbook uninstall: remove Fieldbook from this computer (PLAN §3.6). It stops the agent, then removes the command,
// Node, dsh, the core, the configuration and the patch, the logs, the undo history (checkpoints) and the downloads; it
// keeps the sessions (dsh's sessions/ folder) unless --purge. Before that, on a server that can do it (`self-revoke` in
// its /health), it offers to revoke this computer's token, so that no working token is left behind. Afterwards nothing
// of Fieldbook's is left but what it kept, and it says what that is and where.
//
// It removes only what Fieldbook names, in its own folders (OWN_ENTRIES: node/, dsh/, core/, dsh-home/, install.json,
// config.json, the patch, the logs, checkpoints/, ...), never a folder it did not make whole, and nothing through a
// link: anything else in those folders stays, and it says so. It needs install.json, which says setup ran here;
// without it, or with one it cannot read, it removes nothing unless --clean says to remove what it names anyway. It
// asks first, or takes --yes; with no terminal to ask on, it needs --yes.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import {
  agentStatus,
  canRevokeItself,
  clearStoppedOnPurpose,
  CredentialsError,
  getHealth,
  isOwnRunDir,
  isWindowsSandboxRecord,
  keepStdioFromChildren,
  koffiFolderOf,
  loadConfig,
  makeRunFolder,
  markStoppedOnPurpose,
  readInstall,
  readRunFolders,
  readToken,
  readWhere,
  revokeToken,
  serverTrustOf,
  RUN_FOLDERS_FILE,
  runDirName,
  SESSIONS_SEEN_NAME,
  SOCKETS_FILE,
  WINDOWS_SETTINGS_NAME,
  LINKED_FILES_FILE,
  stopAgent,
} from '@fieldbook/shared'
import type { FieldbookConfig, FieldbookPaths, InstallRecord } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { Cancelled, terminalAsker } from '../ask.ts'
import { EXIT, pathsOf } from '../context.ts'
import type { Io } from '../context.ts'
import { coreSource, isOurLauncher, readLauncher, readOwnPin } from '../core.ts'
import { checkDshInstall } from '../install-dsh.ts'
import { TARBALLS } from '../tarball-install.ts'
import { MADE_FOLDERS_FILE, onlyOuter, readMadeFolders, readUserPathNote, removeEmptyFolders, USER_PATH_FILE } from '../folders.ts'
import { processesIn, stopProcesses } from '../processes.ts'
import { dshProjectKey, questionFolder } from '../question.ts'
import { Report, tilde } from '../report.ts'
import { TOKEN_CA_FILE, TOKEN_FOR_FILE, tokenIsFor } from '../token-host.ts'
import { APPARMOR_FILE } from '../sandbox.ts'
import { readSandboxRegistry, removeWindowsSandbox, runProgram } from '../windows-setup.ts'
import { changeUserPath } from '../windows-path.ts'
import { quoted } from '../windows-sandbox.ts'

export const UNINSTALL_HELP = `fieldbook uninstall: remove Fieldbook from this computer

Usage: fieldbook uninstall [--purge] [--revoke-token | --keep-token] [--yes] [--dry-run] [--clean]

It stops the agent, then removes the fieldbook command, Fieldbook's Node, DeepSeek Harness, Fieldbook's core,
config.json, DeepSeek Harness's patch and the server's certificate authority, the logs and the downloads. Your
sessions are kept, unless --purge. It removes only the files and folders Fieldbook names, in its own folders:
anything else there stays.

  --purge         remove the sessions too: nothing of Fieldbook's is left
  --revoke-token  revoke this computer's token on the server first, without asking (on servers that can)
  --keep-token    leave the token working on the server, without asking
  --yes           do not ask before removing (needed when there is no terminal to ask on), and stop a session
                  that is still running
  --dry-run       say what would be removed and kept; remove nothing
  --clean         remove what Fieldbook names even when install.json is missing or cannot be read (a setup that
                  stopped early, or a damaged one)

Exit code 0 when it is done; 1 when it could not be (nothing is removed when the token could not be revoked as
asked, a session is still running, or install.json is missing without --clean); 2 when the command line was not
understood, or it would ask and there is no terminal to ask on (use --yes).
`

export async function uninstallCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['purge', 'revoke-token', 'keep-token', 'yes', 'dry-run', 'clean', 'help'])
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
    clean: args.flags.has('clean'),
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
  /** Remove what Fieldbook names even without a readable install.json. */
  readonly clean: boolean
}

async function uninstall(io: Io, options: UninstallOptions): Promise<number> {
  const paths = pathsOf(io)
  const env = io.env
  const report = new Report(io)
  const ask = io.asker ?? terminalAsker()
  report.say(`Removing Fieldbook from this computer${options.dryRun ? ': a dry run, which removes nothing' : ''}.`)

  // install.json says that setup ran here, and so that what Fieldbook names in these folders is its own.
  let install: InstallRecord | undefined
  let unreadable: string | undefined
  try {
    install = await readInstall(paths.installJson)
  } catch (error) {
    unreadable = error instanceof Error ? error.message : String(error)
  }
  if (install === undefined && !options.clean) {
    report.fail(
      unreadable === undefined ? `${tilde(paths.installJson, env)} is not there, so uninstall cannot tell that these folders are Fieldbook's.` : `${unreadable.replace(/ Run fieldbook setup again\.$/, '')} So uninstall cannot tell that these folders are Fieldbook's.`,
      `To remove what Fieldbook names in them anyway (its own files and folders, by name; nothing else), run fieldbook uninstall --clean.`,
    )
    return EXIT.failed
  }
  const homeHeld = holdsHome(env)
  if (install === undefined && homeHeld !== undefined) {
    report.fail(`FIELDBOOK_HOME, ${homeHeld}, holds your home folder, and there is no install.json in it: uninstall removes nothing there.`, "Remove Fieldbook's files from it yourself, if any are there.")
    return EXIT.failed
  }
  // Nothing through a link: Fieldbook's own folders are folders.
  const links = [paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir, paths.dshHome, join(paths.dshHome, 'sessions'), paths.runDir].filter(isLink)
  if (links.length > 0) {
    report.fail(`${links.map((link) => tilde(link, env)).join(' and ')} ${links.length === 1 ? 'is a link' : 'are links'}, and uninstall removes nothing through a link, so nothing was removed.`, "Remove Fieldbook's files there yourself, or put the folder back in place of the link, then run fieldbook uninstall again.")
    return EXIT.failed
  }
  const config = await loadConfig(paths.configJson).catch(() => undefined)
  const sessions = join(paths.dshHome, 'sessions')
  const keepSessions = !options.purge && existsSync(sessions)

  if (!options.dryRun && !options.yes) {
    if (!io.interactive) {
      report.fail('Uninstall asks before it removes anything, and there is no terminal to ask on, so nothing was removed.', 'Run it with --yes to remove without asking.')
      return EXIT.usage
    }
    const what = keepSessions ? `Your sessions are kept, in ${tilde(sessions, env)}.` : 'Your sessions are removed too.'
    if (!(await ask.yesNo(`Remove Fieldbook from this computer? ${what}`, false))) {
      report.say('Nothing was removed.')
      return EXIT.ok
    }
  }

  // A running session first: when it stays, nothing is done, the token included.
  const status = await agentStatus(paths).catch(() => undefined)
  const running = status === undefined ? 0 : status.state === 'ready' ? status.sessionsRunning : 0
  if (running !== 0) {
    const what = running === null ? 'A session may be running in the agent' : running === 1 ? 'A session is running in the agent' : `${running} sessions are running in the agent`
    const force = options.yes || (io.interactive && (await ask.yesNo(`${what}. Stop it, and its turn?`, false)))
    if (!force) {
      report.fail(`${what}, so Fieldbook was not removed.`, 'Run fieldbook uninstall again when it has finished, or with --yes to stop it.')
      return EXIT.failed
    }
  }

  // The token next: revoking it takes the token, which goes with the rest.
  const revoked = await settleToken(io, report, paths, config, options)
  if (revoked === 'stop') return EXIT.failed

  // The agent, and anything of Fieldbook's still running from this home.
  const elsewhere = await readWhere(join(paths.dataDir, 'agent.where')).catch(() => undefined)
  if (!(await stopEverything(report, paths, options, status !== undefined))) return EXIT.failed

  // Windows: the sandbox, while DeepSeek Harness (whose koffi takes back the permissions) is still there; and the
  // command's folder on the person's PATH.
  if ((io.platform ?? process.platform) === 'win32' && !(await removeWindows(io, report, paths, install, options))) return EXIT.failed

  // The files.
  const made = onlyOuter(paths, env, [...(install?.madeFolders ?? []), ...(await readMadeFolders(paths, env))])
  const ownFolders = install !== undefined || env['FIELDBOOK_HOME'] === undefined || env['FIELDBOOK_HOME'] === ''
  if (options.dryRun) {
    const named = (await namedEntries(paths, [...(elsewhere === undefined ? [] : [elsewhere.runDir]), ...(await readRunFolders(paths.dataDir))], keepSessions)).map((entry) => tilde(entry, env))
    report.note(named.length === 0 ? 'Would remove nothing: none of what Fieldbook names is there.' : `Would remove: ${named.join(', ')}.`)
    report.note(keepSessions ? `Would keep your sessions, in ${tilde(sessions, env)}.` : 'Would keep nothing.')
    return EXIT.ok
  }
  const others = [...(elsewhere === undefined ? [] : [elsewhere.runDir]), ...(await readRunFolders(paths.dataDir))]
  const { done, left } = await removeFiles(io, report, paths, others, keepSessions, made, ownFolders)
  for (const line of done) report.ok(line)
  report.say('')
  if (keepSessions) report.say(`Kept: your sessions, in ${tilde(sessions, env)}. fieldbook setup uses them again; to remove them, delete that folder.`)
  else if (left.length === 0) report.say("None of Fieldbook's files are left.")
  if (left.length > 0) report.say(`Left as they are, not being Fieldbook's: ${left.map((entry) => tilde(entry, env)).join(', ')}.`)
  // A change to the system itself, which only sudo can undo: said, not done; and only where setup made it.
  if (install?.apparmorProfile === true && existsSync(APPARMOR_FILE)) {
    report.say(
      `The AppArmor profile for bwrap that fieldbook setup --fix-sandbox added, ${APPARMOR_FILE}, stays: other programs may use bwrap. To remove it: sudo apparmor_parser -R ${APPARMOR_FILE} && sudo rm ${APPARMOR_FILE}`,
    )
  }
  if (revoked === 'kept') report.say("This computer's token still works on the server: revoke it in the Outcrop console (Tokens) if nothing else uses it.")
  return EXIT.ok
}

/**
 * Windows: the sandbox taken away (windows-setup.ts: the permissions as the person, then the accounts, group and
 * filters with the administrator's prompt) where setup set it up, and the command's folder taken off the person's PATH.
 * @returns false where the sandbox could not be taken away and nothing more is to be removed: its accounts would keep
 * permissions on the person's folders that nothing could then take back.
 */
async function removeWindows(io: Io, report: Report, paths: FieldbookPaths, install: InstallRecord | undefined, options: UninstallOptions): Promise<boolean> {
  const env = io.env
  const run = io.runProgram ?? runProgram
  const systemRoot = env['SystemRoot'] !== undefined && /^[A-Za-z]:\\/.test(env['SystemRoot']) ? env['SystemRoot'] : 'C:\\Windows'
  const sandbox = install?.sandbox !== null && install?.sandbox !== undefined && isWindowsSandboxRecord(install.sandbox) ? install.sandbox : undefined
  const dshDir = await uninstallDshDir(paths, io.script, install, options.clean)
  // Programs this starts (the elevated step, the removal of Node after this ends) are not to hold this process's
  // standard handles: a reader of its output would wait for them (keepStdioFromChildren).
  if (dshDir !== undefined) {
    try {
      keepStdioFromChildren(koffiFolderOf(dshDir))
    } catch {
      // koffi gone: they get them.
    }
  }
  const registry = await readSandboxRegistry(run, systemRoot)
  if (options.dryRun) {
    if (sandbox !== undefined || registry !== undefined) report.note("Would take back the sandbox's permissions on your folders, then remove its accounts, their group and Windows' network filters (one administrator prompt).")
    report.note(`Would take ${tilde(dirname(paths.binLink), env)} off your PATH.`)
    return true
  }
  if (sandbox !== undefined || registry !== undefined || existsSync(join(paths.stateDir, 'windows-access.json'))) {
    const removed = await removeWindowsSandbox({
      paths,
      env,
      run,
      systemRoot,
      dshDir,
      say: { ok: (text) => report.ok(text), warn: (text, ...lines) => report.warn(text, ...lines), note: (text) => report.note(text), detail: (text) => report.detail(text) },
    })
    for (const line of removed.done) report.ok(line)
    if (removed.problems.length > 0) {
      report.fail(`Fieldbook's sandbox was not taken away whole: ${removed.problems.join('; ')}. Nothing else was removed, so that uninstall can take it away when run again.`, 'Run fieldbook uninstall again (it asks an administrator once more); restart Windows first if its report says a profile is in use.')
      return false
    }
  }
  // Only what setup put there (install.json says), the value itself only where setup made it; without install.json,
  // the folder (the value stays).
  // install.json's note, or the one an install without install.json left (the extension's first install).
  const userPath = install?.userPath ?? (await readUserPathNote(paths))
  if (install !== undefined && userPath === undefined) return true
  const path = await changeUserPath(run, systemRoot, dirname(paths.binLink), userPath === 'created' ? 'remove-value' : 'remove')
  if (path === 'changed') report.ok(`Took ${tilde(dirname(paths.binLink), env)} off your PATH`)
  else if (path === 'failed') report.warn(`${tilde(dirname(paths.binLink), env)} could not be taken off your PATH: remove it in Settings (environment variables, your user's Path).`)
  return true
}

/**
 * The DeepSeek Harness whose koffi takes back the sandbox's permissions on Windows: install.json's; with --clean and no
 * install.json, this Fieldbook's own (its pin's version in the data folder), where it is there and whole.
 */
export async function uninstallDshDir(paths: FieldbookPaths, script: string, install: InstallRecord | undefined, clean: boolean, check: typeof checkDshInstall = checkDshInstall): Promise<string | undefined> {
  if (install !== undefined) return install.dsh.root
  if (!clean) return undefined
  try {
    const source = coreSource(script)
    const pin = await readOwnPin(source.pinDir)
    const dir = paths.dshDir(pin.dsh.version)
    return existsSync(dir) && (await check(dir, source.pinDir, pin.dsh.version)).length === 0 ? dir : undefined
  } catch {
    return undefined
  }
}

/**
 * Revoke the token where the server can and the person wants it, before anything is removed.
 * @returns `revoked`, `kept` (it still works on the server, or may), `none` (there was none), or `stop` when the
 * revocation that was asked for did not happen, and nothing must be removed.
 */
async function settleToken(io: Io, report: Report, paths: FieldbookPaths, config: FieldbookConfig | undefined, options: UninstallOptions): Promise<'revoked' | 'kept' | 'none' | 'stop'> {
  let token: string | undefined
  let unreadable: string | undefined
  try {
    token = await readToken(paths.credentialsFile)
  } catch (error) {
    if (!(error instanceof CredentialsError)) throw error
    unreadable = error.message
  }
  if (token === undefined && unreadable === undefined) return 'none'
  if (options.token === 'keep') return 'kept'
  // A token that cannot be read, or no server to send it to: it cannot be revoked from here.
  const why = unreadable !== undefined ? `this computer's token cannot be read (${unreadable})` : config === undefined ? `config.json cannot be read, so the server is not known` : undefined
  if (token === undefined || config === undefined) {
    if (options.token === 'revoke') {
      report.fail(`The token was not revoked: ${why ?? 'it cannot be read'}. Nothing was removed.`, 'Revoke it in the Outcrop console (Tokens), then run fieldbook uninstall --keep-token.')
      return 'stop'
    }
    report.note(`The token cannot be revoked from here: ${why ?? 'it cannot be read'}.`)
    return 'kept'
  }
  const server = config.server.url
  // The token goes only to the server it was stored for (token-host.ts).
  const fits = await tokenIsFor(paths, server, server)
  if (!fits.ok) {
    const elsewhere = `this computer's token was stored for ${fits.storedFor ?? 'another server'}, and config.json names ${server}`
    if (options.token === 'revoke') {
      report.fail(`The token was not revoked: ${elsewhere}. Nothing was removed.`, 'Revoke it in the Outcrop console (Tokens) of the server it is for, then run fieldbook uninstall --keep-token.')
      return 'stop'
    }
    report.note(`The token cannot be revoked from here: ${elsewhere}.`)
    return 'kept'
  }
  // The server's own certificate authority, for its origin alone, where config.json names one.
  const trust = await serverTrustOf(paths, config).catch(() => undefined)
  const health = await getHealth(server, { timeoutMs: 10_000, trust }).catch(() => undefined)
  if (health === undefined || !canRevokeItself(health)) {
    const cannot = health === undefined ? `${server} does not answer` : `${server} cannot revoke a token at the token's own request`
    if (options.token === 'revoke') {
      report.fail(`The token was not revoked: ${cannot}. Nothing was removed.`, 'Revoke it in the Outcrop console (Tokens), then run fieldbook uninstall --keep-token.')
      return 'stop'
    }
    report.note(`The token cannot be revoked from here: ${cannot}.`)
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
    const { name } = await revokeToken(server, token, { timeoutMs: 15_000, trust })
    report.ok(`Revoked this computer's token on the server${name === null ? '' : ` ("${name}")`}`)
    return 'revoked'
  } catch (error) {
    report.fail(`The token was not revoked: ${error instanceof Error ? error.message : String(error)} Nothing was removed.`, 'Try again, or revoke it in the Outcrop console (Tokens) and run fieldbook uninstall --keep-token.')
    return 'stop'
  }
}

/** Stop the agent, and whatever else still runs Fieldbook's programs from this home. @returns false to stop here. */
async function stopEverything(report: Report, paths: FieldbookPaths, options: UninstallOptions, agentRuns: boolean): Promise<boolean> {
  if (agentRuns) {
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
  const left = await processesIn(paths)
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

/**
 * What Fieldbook names in each of its folders: the only entries uninstall removes. A name ending in "*" stands for
 * those that begin with it. Files Fieldbook writes are written beside themselves first (writeFileAtomic): what a
 * write that was stopped left (`<name>.<hex>.tmp`) goes too. `tmp` in the data folder is the folder of the commands'
 * own temp folders on macOS (seatbelt-runner.ts, sandboxTempFolder); LINKED_FILES_FILE the supervisor's plan of
 * hard-linked files (linked-protection.ts).
 */
const OWN_ENTRIES = {
  data: ['node', 'dsh', 'core', 'dsh-home', 'agents-home', 'run', 'guard', 'proxy', 'tmp', 'windows', 'install.json', MADE_FOLDERS_FILE, USER_PATH_FILE, TOKEN_FOR_FILE, TOKEN_CA_FILE, RUN_FOLDERS_FILE, SOCKETS_FILE, LINKED_FILES_FILE, 'agent.where', 'agent.where.lock'],
  config: ['config.json', 'dsh.patch.yml', 'server-ca-*', 'fieldbook-sandbox.dpapi', 'fieldbook-sandboxnet.dpapi'],
  state: ['setup.log', 'agent.log', 'agent.log.1', 'doctor-*', 'checkpoints', 'windows-access.json', 'windows-access', SESSIONS_SEEN_NAME, WINDOWS_SETTINGS_NAME],
  // npm's cache (npm ci's --cache), and the tarballs Fieldbook's own installer keeps (tarball-install.ts TARBALLS).
  cache: ['npm', TARBALLS, 'first-question', 'node-v*'],
} as const

/** Whether a name in one of Fieldbook's folders is one Fieldbook names there. */
function isOwnName(names: readonly string[], name: string): boolean {
  const base = name.replace(/\.[0-9a-f]{12}\.tmp$/, '')
  return names.some((own) => (own.endsWith('*') ? base.startsWith(own.slice(0, -1)) : base === own))
}

/** The entries uninstall would remove, as paths: those of OWN_ENTRIES that are there, and the runtime folders. */
async function namedEntries(paths: FieldbookPaths, otherRunDirs: readonly string[], keepSessions: boolean): Promise<string[]> {
  const found: string[] = []
  const launcher = readLauncher(paths.binLink)
  if (launcher !== undefined && isOurLauncher(launcher)) found.push(paths.binLink)
  for (const [folder, names] of folderEntries(paths)) {
    for (const name of await namesIn(folder)) {
      if (!isOwnName(names, name)) continue
      found.push(name === 'dsh-home' && folder === paths.dataDir && keepSessions ? `${join(folder, name)} (but for the sessions)` : join(folder, name))
    }
  }
  for (const folder of runFolders(paths, otherRunDirs)) if (existsSync(folder) && !found.includes(folder)) found.push(folder)
  return found
}

function folderEntries(paths: FieldbookPaths): (readonly [string, readonly string[]])[] {
  return [
    [paths.dataDir, OWN_ENTRIES.data],
    [paths.configDir, OWN_ENTRIES.config],
    [paths.stateDir, OWN_ENTRIES.state],
    [paths.cacheDir, OWN_ENTRIES.cache],
  ]
}

/**
 * The runtime folders: this one; the one the agent ran in if that was another; this home's in /run/user/<uid>; and
 * every one an agent of this home noted it used (RUN_FOLDERS_FILE), from a terminal with another XDG_RUNTIME_DIR. Each
 * only when it is a runtime folder of this home (isOwnRunDir), since a record could name any folder.
 */
function runFolders(paths: FieldbookPaths, others: readonly string[]): string[] {
  const uid = process.getuid?.()
  const candidates = [...others, ...(uid === undefined ? [] : [join(`/run/user/${uid}`, runDirName(paths.dataDir))])]
  return [...new Set([paths.runDir, ...candidates.filter((folder) => isOwnRunDir(paths, folder))])]
}

/**
 * Remove what Fieldbook names in its folders, keeping the sessions where asked; then its folders where they are empty
 * now, and the folders setup made on the way to them that are empty now.
 * @param ownFolders - whether Fieldbook's folders themselves are its own (install.json is there, or they are the XDG
 * folders named fieldbook): only then is one that is empty removed.
 * @returns what was done, a line each; and what was left, not being Fieldbook's.
 */
async function removeFiles(
  io: Io,
  report: Report,
  paths: FieldbookPaths,
  otherRunDirs: readonly string[],
  keepSessions: boolean,
  made: readonly string[],
  ownFolders: boolean,
): Promise<{ done: string[]; left: string[] }> {
  const env = io.env
  const done: string[] = []
  const left: string[] = []
  // Windows: the Node this command runs on cannot be removed while it runs, nor a DLL it loaded (koffi's); and cmd.exe
  // reads fieldbook.cmd, which may be what runs this, a line at a time. They go once this ends (removeAfterExit).
  const windows = process.platform === 'win32'
  const deferred: string[] = []
  const launcher = readLauncher(paths.binLink)
  if (launcher !== undefined && isOurLauncher(launcher)) {
    if (windows) deferred.push(paths.binLink)
    else await rm(paths.binLink, { force: true })
    done.push(`Removed the fieldbook command (${tilde(paths.binLink, env)})`)
  } else if (launcher !== undefined) {
    report.warn(`${tilde(paths.binLink, env)} is not Fieldbook's, and was left as it is.`)
  }
  // The runtime folders first: one may be in the data folder (run), and the stopped-on-purpose word goes with them.
  for (const folder of runFolders(paths, otherRunDirs)) {
    if (existsSync(folder) && !isLink(folder)) await rm(folder, { recursive: true, force: true })
  }
  const what: Record<string, string> = {
    [paths.dataDir]: keepSessions ? "Node, DeepSeek Harness, Fieldbook's core and this computer's token" : "Node, DeepSeek Harness, Fieldbook's core, this computer's token and your sessions",
    [paths.configDir]: "config.json, DeepSeek Harness's patch and the server's certificate authority",
    [paths.stateDir]: 'the logs, doctor reports and undo history',
    [paths.cacheDir]: 'the downloads',
  }
  for (const [folder, names] of folderEntries(paths)) {
    let removedHere = false
    for (const name of await namesIn(folder)) {
      const entry = join(folder, name)
      if (!isOwnName(names, name)) {
        if (!left.includes(entry)) left.push(entry)
        continue
      }
      if (windows && folder === paths.dataDir && name === 'node' && isInsideFolder(process.execPath, entry)) {
        deferred.push(entry)
      } else if (folder === paths.dataDir && name === 'dsh-home' && keepSessions) {
        // dsh's home but its sessions; and of those, the sessions of setup's and doctor's test questions, which are
        // Fieldbook's, not the person's.
        for (const inside of await namesIn(paths.dshHome)) {
          if (inside !== 'sessions') await rm(join(paths.dshHome, inside), { recursive: true, force: true })
        }
        await rm(join(paths.dshHome, 'sessions', dshProjectKey(questionFolder(paths))), { recursive: true, force: true })
      } else {
        // rm does not follow a link: one in place of an entry goes, and what it leads to stays. On Windows, what this
        // process holds open (a DLL it loaded) goes after it.
        try {
          await rm(entry, { recursive: true, force: true })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (!windows || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY')) throw error
          deferred.push(entry)
        }
      }
      removedHere = true
    }
    if (removedHere) done.push(`Removed ${what[folder] ?? 'what Fieldbook had there'} (${tilde(folder, env)})`)
    if (ownFolders) await rmdir(folder).catch(() => undefined)
  }
  // The folders setup made on the way: those that hold something now (the sessions, the person's own files) stay.
  const removed = await removeEmptyFolders(made)
  if (removed.length > 0) done.push(`Removed the empty folders setup had made (${removed.map((folder) => tilde(folder, env)).join(', ')})`)
  if (deferred.length > 0) {
    const folders = ownFolders ? folderEntries(paths).map(([folder]) => folder) : []
    removeAfterExit(deferred, [...folders, dirname(paths.binLink), ...[...made].sort((a, b) => b.length - a.length)])
    const late = deferred.filter((entry) => entry !== paths.binLink)
    if (late.length > 0) done.push(`What this command runs on goes as soon as it ends (${late.map((entry) => tilde(entry, env)).join(', ')})`)
  }
  return { done, left }
}

/** Whether a path is in a folder (any case, as Windows compares). */
function isInsideFolder(path: string, folder: string): boolean {
  const p = path.toLowerCase()
  const f = folder.toLowerCase()
  return p === f || p.startsWith(`${f}\\`) || p.startsWith(`${f}/`)
}

/**
 * Windows: remove what this process runs from once it has ended (a program that runs, or a DLL it loaded, cannot be
 * removed there; nor should fieldbook.cmd while cmd.exe reads it), then each folder of `thenIfEmpty` that is empty by
 * then: a Windows PowerShell of its own, detached, which waits for this process and its parent (a minute at most).
 */
function removeAfterExit(paths: readonly string[], thenIfEmpty: readonly string[]): void {
  // The paths go in a file of their own (JSON, in the person's temp folder), not on the command line: cmd.exe takes
  // at most 8191 characters, and the command is base64 of UTF-16. The script removes that file first.
  const listFile = join(tmpdir(), `fieldbook-uninstall-${randomBytes(8).toString('hex')}.json`)
  writeFileSync(listFile, JSON.stringify({ paths, thenIfEmpty }), { encoding: 'utf8', mode: 0o600 })
  const script = [
    `$list = Get-Content -LiteralPath ${quoted(listFile)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
    `Remove-Item -LiteralPath ${quoted(listFile)} -Force -ErrorAction SilentlyContinue`,
    // This process, and the cmd.exe of fieldbook.cmd where that started it (it reads the file after this ends); a minute
    // at most each.
    `foreach ($id in @(${String(process.pid)}, ${String(process.ppid)})) { try { $p = Get-Process -Id $id -ErrorAction Stop; if ($id -eq ${String(process.pid)} -or $p.ProcessName -eq 'cmd') { [void]$p.WaitForExit(60000) } } catch { } }`,
    'Start-Sleep -Milliseconds 500',
    'foreach ($f in @($list.paths)) { Remove-Item -LiteralPath $f -Recurse -Force -ErrorAction SilentlyContinue }',
    'foreach ($f in @($list.thenIfEmpty)) { if ((Test-Path -LiteralPath $f) -and -not (Get-ChildItem -LiteralPath $f -Force)) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }',
  ].join('\n')
  const powershell = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Through cmd's start: a Windows PowerShell started detached straight from Node does not run at all (seen on the VM).
  const cmd = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe')
  spawn(cmd, ['/d', '/c', 'start', '""', '/b', powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

/** The names in a folder, sorted; none when it is not there, or is not a folder. */
async function namesIn(folder: string): Promise<string[]> {
  if (isLink(folder)) return []
  try {
    return (await readdir(folder)).sort()
  } catch {
    return []
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** FIELDBOOK_HOME, where it is the home folder or holds it; `undefined` otherwise. */
function holdsHome(env: NodeJS.ProcessEnv): string | undefined {
  const root = env['FIELDBOOK_HOME']
  const home = env['HOME']
  if (root === undefined || root === '' || home === undefined || home === '' || !root.startsWith('/') || !home.startsWith('/')) return undefined
  const r = posix.normalize(root).replace(/(.)\/$/, '$1')
  const h = posix.normalize(home).replace(/(.)\/$/, '$1')
  return h === r || h.startsWith(r === '/' ? '/' : `${r}/`) ? r : undefined
}
