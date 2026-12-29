// fieldbook update: check that what is installed is what this Fieldbook's pin says, and put right what is missing or
// damaged (PLAN §3.7): DeepSeek Harness, Fieldbook's core and its pin files, the fieldbook command, and dsh's patch,
// which carries the sandbox script. Node cannot be put right from here (it runs this): setup.sh installs it again.
//
// With one pin, that is all an update is. Everything is installed by version (node/<version>, dsh/<version>,
// core/<version>), and install.json names the versions in use, so that a later pin can be installed beside the one in
// use and switched to in one write of install.json. What a move to a new pin still needs, and is not built:
//   1. telling that this core's pin is newer than install.json's (the extension's list of supported versions, §3.7);
//   2. installing dsh/<new> beside the old one (installDsh does that already) and core/<new> (installCore does);
//   3. the lockdown check of the new versions before the switch: planStart with the new dshRoot, pinDir and nodePath;
//   4. the switch, only while no session runs (agentStatus), or a note that it waits, and then the agent stopped so
//      that its next start uses the new versions;
//   5. removing the old versions once nothing uses them, and a new Node, which today only setup.sh can install.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { agentStatus, canonicalJson, clearStoppedOnPurpose, isWindowsSandboxRecord, makeRunFolder, markStoppedOnPurpose, planStart, readInstall, stopAgentIfIdle, supervisorAlive, windowsKoffiFolder, writeFileAtomic, writeInstall } from '@fieldbook/shared'
import type { FieldbookPaths, InstallRecord } from '@fieldbook/shared'
import { parseArgs, UsageError } from '../args.ts'
import { EXIT, overrides, pathsOf, VERSION } from '../context.ts'
import type { Io } from '../context.ts'
import { coreSource, installCore, isOurLauncher, launcherText, nodeFilesSha256, readLauncher, readOwnPin } from '../core.ts'
import { DshInstallError, inspectDshInstall, installDsh, removeLeftovers, writeDshStats } from '../install-dsh.ts'
import type { DshInstaller } from '../install-dsh.ts'
import { checkNodeFiles, nodeDirOf } from '../node-files.ts'
import { ACCESS_SKIPPED_BUSY, ACCESS_SKIPPED_FIX, ACCESS_SKIPPED_LOCKED, grantDshReadAhead, grantWindowsReadsAgain, installRunner, recordReadAhead, runProgram } from '../windows-setup.ts'
import { LockPathError, setupRunningMessage, takeSetupLock } from '../setup-lock.ts'
import { processSignals } from '../signals.ts'
import { Report, tilde } from '../report.ts'


/** The bootstrap a person runs from the release bundle: setup.cmd on Windows, setup.sh elsewhere. */
const BOOTSTRAP = process.platform === 'win32' ? 'setup.cmd' : 'setup.sh'

export const UPDATE_HELP = `fieldbook update: check that what is installed is what this Fieldbook's pin says, and repair it

Usage: fieldbook update [--dry-run]

It checks Fieldbook's Node, DeepSeek Harness, Fieldbook's core, pin files and guard, the fieldbook command and
DeepSeek Harness's patch, and installs again what is missing or changed: every file of Node and of DeepSeek Harness
against the lists of them made when they were installed (Node's, the one Fieldbook was built with), the rest against
what is built into Fieldbook. The agent is stopped first if what it runs is replaced and no session is running.
The lists find damage, not a change made by a program running as you, which could change a list too.

  --dry-run   say what would be repaired; change nothing

Exit code 0 when everything is as the pin says (now); 3 when Fieldbook is not set up; 11 when Node is damaged
(run setup.sh, or setup.cmd on Windows, from the release bundle again) or DeepSeek Harness could not be
installed; 16 when the fieldbook command could not be written; 1 for anything else.
`

export async function updateCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['dry-run', 'help'])
  if (args.flags.has('help')) {
    io.out(UPDATE_HELP)
    return EXIT.ok
  }
  if (args.words.length > 0) throw new UsageError(`fieldbook update takes options only, not "${(args.words[0] ?? '').slice(0, 40)}".`)
  const dryRun = args.flags.has('dry-run')
  // One setup or update at a time in this home (setup-lock.ts): a dry run changes nothing, and takes none.
  const paths = pathsOf(io)
  let lock
  try {
    lock = dryRun || (await readInstall(paths.installJson).catch(() => undefined)) === undefined ? undefined : await takeSetupLock(paths)
  } catch (error) {
    if (!(error instanceof LockPathError)) throw error
    new Report(io).fail(error.message)
    return EXIT.failed
  }
  if (lock !== undefined && !lock.held) {
    new Report(io).fail(setupRunningMessage(lock.holder, paths))
    return EXIT.setupRunning
  }
  // A stop signal lets go of the lock at once.
  const held = lock
  const unlisten = held?.held === true ? (io.signals ?? processSignals).on(() => {
    held.releaseNow()
    ;(io.exit ?? ((code: number) => process.exit(code)))(EXIT.cancelled)
  }) : undefined
  try {
    return await update(io, dryRun)
  } finally {
    unlisten?.()
    if (lock?.held === true) await lock.release()
  }
}

async function update(io: Io, dryRun: boolean): Promise<number> {
  const paths = pathsOf(io)
  const env = io.env
  const report = new Report(io)
  report.say(`Checking what is installed against Fieldbook ${VERSION}'s pin${dryRun ? ' (a dry run, which changes nothing)' : ''}.`)
  const install = await readInstall(paths.installJson).catch((error: unknown) => {
    report.fail(error instanceof Error ? error.message : String(error))
    return null
  })
  if (install === null) return EXIT.failed
  if (install === undefined) {
    report.fail('Fieldbook is not set up on this computer.', `Run ${BOOTSTRAP} from Fieldbook's release bundle.`)
    return EXIT.notSetUp
  }
  const source = coreSource(io.script)
  let pin
  try {
    pin = await readOwnPin(source.pinDir)
  } catch (error) {
    report.fail(error instanceof Error ? error.message : String(error))
    return EXIT.install
  }
  if (install.core.version !== undefined && install.core.version !== VERSION) {
    report.fail(`Fieldbook ${install.core.version} is installed, and this is Fieldbook ${VERSION}.`, `To use ${VERSION}, run ${BOOTSTRAP} from its release bundle: it installs it beside the other.`)
    return EXIT.failed
  }
  const repaired: string[] = []

  // Node: it runs npm here, so only Fieldbook's own copy of it, where setup.sh puts it.
  let ownNode = false
  try {
    ownNode = install.node.path === (process.platform === 'win32' ? join(paths.nodeDir(install.node.version), 'node.exe') : join(paths.nodeDir(install.node.version), 'bin', 'node'))
  } catch {
    // A version that is no folder's name: no copy of Fieldbook's.
  }
  if (!ownNode) {
    report.fail(`install.json names a Node that is not Fieldbook's own copy (${install.node.path}), so update runs nothing with it.`, `Run ${BOOTSTRAP} from Fieldbook's release bundle again: it writes install.json anew.`)
    return EXIT.install
  }
  // Node: it runs this, so it cannot be put right from here.
  const nodeProblems = install.node.version === pin.node.version ? await checkNodeFiles(nodeDirOf(install.node.path), nodeFilesSha256(pin)) : [`it is ${install.node.version}, and the pin says ${pin.node.version}`]
  if (nodeProblems !== undefined && nodeProblems.length > 0) {
    report.fail(`Fieldbook's copy of Node is not as the pin says: ${nodeProblems.join(' ')}`, `Run ${BOOTSTRAP} from Fieldbook's release bundle again: it installs Node anew, then everything else.`)
    return EXIT.install
  }
  if (nodeProblems === undefined) {
    report.warn(`Whether Node ${install.node.version} is whole cannot be told: it has no list of its files.`, `Run ${BOOTSTRAP} from Fieldbook's release bundle again: it unpacks Node anew, with the list.`)
  } else report.ok(`Node ${install.node.version}, whole`)

  // The core and its pin files, exactly as built.
  let core
  try {
    core = await installCore(paths, source, VERSION, { dryRun })
  } catch (error) {
    report.fail(`Fieldbook's core could not be installed: ${error instanceof Error ? error.message : String(error)}`, `Run ${BOOTSTRAP} from Fieldbook's release bundle again.`)
    return EXIT.install
  }
  if (core.changed) say(report, dryRun, `Fieldbook's core ${VERSION} and its pin files`, repaired)
  else report.ok(`Fieldbook's core ${VERSION} and its pin files`)

  // DeepSeek Harness.
  const root = paths.dshDir(pin.dsh.version)
  // What a stopped install left, first: an install a failed rename back left set aside is put back before the check.
  if (!dryRun) await removeLeftovers(paths)
  // Every file read again (the deep check), not only their stats: update is what doctor says to run where an install
  // is not whole, doctor --deep's finding included.
  const dshCheck = await inspectDshInstall(root, core.pinDir, pin.dsh.version, { deep: true })
  const dshProblems = dshCheck.problems
  if (dshProblems.length === 0) {
    // The stats for the routine checks, where they are not kept yet (an install of an older Fieldbook) or no longer fit.
    if (dshCheck.stats !== undefined && !dryRun) await writeDshStats(root, dshCheck.stats)
    report.ok(`DeepSeek Harness ${pin.dsh.version}, whole`)
  } else if (dryRun) {
    report.note(`Would install DeepSeek Harness ${pin.dsh.version} again: ${dshProblems.join(' ')}`)
  } else {
    report.note(`DeepSeek Harness is not whole (${dshProblems.join(' ')}); installing it again...`)
    if (!(await stopIfIdle(paths, report))) {
      report.fail('A session is running in the agent, which runs DeepSeek Harness, so it was not replaced.', 'Run fieldbook update again when the session has finished.')
      return EXIT.failed
    }
    // Windows: the new folder given the sandbox group's read entry before npm writes into it, as setup does (setup.ts
    // #readAhead), and so not written into each of its files after.
    const windowsSandbox = install.sandbox !== null && isWindowsSandboxRecord(install.sandbox)
    let readAheadSid: string | undefined
    const prepareFolder = async (folder: string): Promise<{ readonly done: string } | { readonly remake: string }> => {
      const systemRoot = env['SystemRoot'] !== undefined && /^[A-Za-z]:\\/.test(env['SystemRoot']) ? env['SystemRoot'] : 'C:\\Windows'
      const given = await grantDshReadAhead(io.runProgram ?? runProgram, systemRoot, folder, { record: (sid) => recordReadAhead(paths, root, sid, { lockWaitMs: io.accessLockWaitMs }) })
      if ('failed' in given) return { remake: given.failed }
      readAheadSid = given.sid
      return { done: "the sandbox's read entry given to its folder ahead" }
    }
    let installer: DshInstaller | undefined
    try {
      await installDsh({ paths, pinDir: core.pinDir, version: pin.dsh.version, nodePath: install.node.path, env, onOutput: () => undefined, onInstaller: (how) => (installer = how), ...(windowsSandbox ? { prepareFolder } : {}) })
    } catch (error) {
      if (!(error instanceof DshInstallError)) throw error
      report.fail(`DeepSeek Harness could not be installed: ${error.message}`, error.inUseFix ?? error.fix ?? 'Check the network connection to registry.npmjs.org, then run fieldbook update again.')
      return EXIT.install
    }
    say(report, false, `DeepSeek Harness ${pin.dsh.version}`, repaired)
    if (installer?.by === 'npm' && installer.why !== undefined) report.note(`npm ci did the install, as Fieldbook's own installer could not: ${installer.why}.`)
    // Windows: the sandbox's group read DeepSeek Harness through an entry on its folder, which went with the old
    // install: given again (with the rest of the sandbox's permissions, as setup gives them each run). The agent was
    // stopped before the install, and is stopped again, or found not running, right before: the person may have
    // started it meanwhile, and its supervisor changes the same permissions and record (StopAgentFirst).
    if (windowsSandbox) {
      // A supervisor that did not answer (busy giving a big folder its permissions, say) is not taken for none.
      const stopAgent = async (): Promise<'stopped' | 'busy'> => ((await stopIfIdle(paths, report)) && !(await supervisorAlive(paths).catch(() => true)) ? 'stopped' : 'busy')
      const regranted = await grantWindowsReadsAgain(paths, env, { nodeDir: paths.nodeDir(install.node.version), dshDir: root }, { stopAgent, native: io.windowsNative?.(windowsKoffiFolder(root)), lockWaitMs: io.accessLockWaitMs, readAheadSid })
      // Where its read entry was given with the install (recorded then), the sandbox may read it whatever came after.
      const readable = readAheadSid !== undefined
      if (regranted === 'done') report.ok("The sandbox may read DeepSeek Harness again")
      else if (regranted === 'busy' || regranted === 'locked') report.warn(`${regranted === 'busy' ? ACCESS_SKIPPED_BUSY : ACCESS_SKIPPED_LOCKED} ${readable ? 'The sandbox may read the DeepSeek Harness just installed (its read was given with the install); the rest waits.' : 'Until they are, the sandbox may not read the DeepSeek Harness just installed.'}`, ACCESS_SKIPPED_FIX)
      else report.warn(readable ? `Some of the sandbox's permissions were not given again (it may read the DeepSeek Harness just installed: its read was given with the install): ${regranted.failed}` : `The sandbox may not read the DeepSeek Harness just installed: ${regranted.failed}`, 'Run fieldbook setup again: it gives the sandbox its permissions anew.')
    }
  }

  // install.json, where it names other files than these.
  const record: InstallRecord = { ...install, dsh: { root, version: pin.dsh.version }, core: { pin: core.pinDir, guard: core.guard, file: core.file, version: VERSION } }
  if (canonicalJson(record) !== canonicalJson(install)) {
    if (!dryRun) await writeInstall(paths.installJson, record)
    say(report, dryRun, 'install.json', repaired)
  }

  // The fieldbook command.
  const home = env['FIELDBOOK_HOME']
  const text = launcherText(install.node.path, core.file, home === undefined || home === '' ? undefined : home, io.platform ?? process.platform)
  const existing = readLauncher(paths.binLink)
  if (existing === text) report.ok(`The fieldbook command (${tilde(paths.binLink, env)})`)
  else if (existing !== undefined && !isOurLauncher(existing)) {
    report.fail(`${tilde(paths.binLink, env)} is not Fieldbook's, so it was left as it is.`, 'Move it elsewhere, then run fieldbook update again.')
    return EXIT.command
  } else {
    if (!dryRun) {
      try {
        await writeFileAtomic(paths.binLink, text, { mode: 0o755 })
      } catch (error) {
        report.fail(`The fieldbook command could not be written: ${error instanceof Error ? error.message : String(error)}`)
        return EXIT.command
      }
    }
    say(report, dryRun, `the fieldbook command (${tilde(paths.binLink, env)})`, repaired)
  }

  // Windows: Fieldbook's sandbox runner, exactly as built.
  if (install.sandbox !== null && isWindowsSandboxRecord(install.sandbox)) {
    const runner = await installRunner(paths, { dryRun })
    if (runner.changed) say(report, dryRun, `Fieldbook's sandbox runner (${tilde(runner.path, env)})`, repaired)
    else report.ok(`Fieldbook's sandbox runner (${tilde(runner.path, env)})`)
  }

  // dsh's patch, which carries the sandbox script: generated again from config.json, with the installed pin files,
  // which a dry run has not repaired.
  if (dryRun && core.changed) {
    report.note("Would generate DeepSeek Harness's patch again, once the pin files are repaired.")
  } else {
    try {
      const { dshRoot, nodePath } = overrides(env)
      const plan = await planStart({ paths, appVersion: VERSION, env, dshRoot, nodePath })
      const current = await readFile(paths.patchFile, 'utf8').catch(() => undefined)
      if (current === plan.patch) report.ok("DeepSeek Harness's patch, with the sandbox script in it")
      else {
        if (!dryRun) await writeFileAtomic(paths.patchFile, plan.patch, { mode: 0o600, dirMode: 0o700 })
        say(report, dryRun, "DeepSeek Harness's patch, generated again from config.json", repaired)
      }
    } catch (error) {
      report.fail(`DeepSeek Harness's patch could not be made: ${error instanceof Error ? error.message : String(error)}`, 'Run fieldbook doctor: it says what is wrong.')
      return EXIT.failed
    }
  }

  if (repaired.length === 0) report.say('\nEverything is as the pin says; nothing was repaired.')
  else if (dryRun) report.say(`\nA dry run: it would repair ${repaired.join(', ')}.`)
  else {
    // The agent picks the repaired files up at its next start; now, if nothing runs in it.
    const stopped = await stopIfIdle(paths, report)
    report.say(`\nRepaired: ${repaired.join(', ')}.${stopped ? '' : ' The agent keeps running as it was until its sessions end: then, fieldbook agent stop.'}`)
  }
  return EXIT.ok
}

function say(report: Report, dryRun: boolean, what: string, repaired: string[]): void {
  repaired.push(what)
  if (dryRun) report.note(`Would repair ${what}.`)
  else report.ok(`Repaired ${what}`)
}

/**
 * Stop the agent where no session runs in it, as its supervisor decides (stopAgentIfIdle: a turn that starts between a
 * look and the stop keeps it running), leaving word that it was stopped on purpose (stopped.ts) before the stop, so
 * that no VS Code window starts it again by itself with what is being repaired; the word is taken back where it was not
 * stopped.
 * @returns whether it is stopped (or was not running).
 */
async function stopIfIdle(paths: FieldbookPaths, report: Report): Promise<boolean> {
  const status = await agentStatus(paths).catch(() => undefined)
  if (status === undefined) return true
  await makeRunFolder(paths.runDir)
  await markStoppedOnPurpose(paths, 'fieldbook update')
  const outcome = await stopAgentIfIdle(paths).catch((): 'busy' => 'busy')
  if (outcome !== 'stopped') {
    await clearStoppedOnPurpose(paths)
    return outcome === 'not-running'
  }
  report.note('Stopped the agent. VS Code windows do not start it again by themselves: Start the agent there, or fieldbook run, starts it with the repaired files.')
  return true
}
