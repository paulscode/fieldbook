// The sandbox script on disk, checked before each start of dsh where install.json says it is in use. dsh runs every
// sandboxed command through it, so it decides what a command can reach: it must be exactly the script Fieldbook
// would write now, for this home's paths and the person's settings, and nobody else may be able to change it.
// Fieldbook does not write it again here: `fieldbook setup` does, and the finding says so.
import { lstat, readFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { dirname } from 'node:path'
import type { CommandsNetwork } from '../config.ts'
import type { FieldbookPaths } from '../paths.ts'
import { sandboxFolders, sandboxRunnerScript } from '../sandbox-runner.ts'
import type { CheckFinding } from './files.ts'

export interface SandboxScriptCheck {
  readonly paths: FieldbookPaths
  /** The bwrap the script runs, as install.json has it. */
  readonly bwrapPath: string
  /** The setting for commands' network, from config.json. */
  readonly network: CommandsNetwork
  /** The person's user ID, which the script and its folder must belong to. This process's when left out. */
  readonly uid?: number
}

/** The code of every finding of this check. */
const CODE = 'sandbox-script'

const REPAIR = 'Run fieldbook setup again: it writes the script anew.'

/**
 * Check the script at `paths.sandboxRunner`: a plain file, not a link; owned by the person, mode 0700, in a folder
 * that is theirs and that nobody else can write in; and exactly `sandboxRunnerScript` for this home and these
 * settings. Also the empty file it shows commands in place of each service socket: it must be there and empty.
 * @returns the findings; none when all is as it should be.
 */
export async function checkSandboxScript(input: SandboxScriptCheck): Promise<CheckFinding[]> {
  const { paths } = input
  const uid = input.uid ?? process.getuid?.() ?? -1
  const script = paths.sandboxRunner
  const found = (message: string): CheckFinding => ({ code: CODE, message: `${message} ${REPAIR}` })
  let expected: string
  try {
    expected = sandboxRunnerScript({ bwrapPath: input.bwrapPath, ...sandboxFolders(paths), emptyFile: paths.emptyFile, network: input.network })
  } catch (error) {
    return [found(`Fieldbook cannot make its sandbox script for this home: ${error instanceof Error ? error.message : String(error)}`)]
  }

  const findings: CheckFinding[] = []
  const folder = dirname(script)
  const folderStats = await lstatOf(folder)
  if (folderStats !== undefined && (!folderStats.isDirectory() || folderStats.uid !== uid || (folderStats.mode & 0o022) !== 0)) {
    findings.push(found(`${folder}, the folder of the sandbox script, is not a folder of yours that only you can write in, so someone else could put another script in its place.`))
  }
  const stats = await lstatOf(script)
  if (stats === undefined) {
    findings.push(found(`The sandbox script ${script} is missing, and dsh would run every sandboxed command through it.`))
  } else if (!stats.isFile()) {
    findings.push(found(`The sandbox script ${script} is not a plain file (it is a link, or a folder), so Fieldbook cannot tell what dsh would run each command through.`))
  } else {
    if (stats.uid !== uid) findings.push(found(`The sandbox script ${script} belongs to another user, who could change what it lets commands reach.`))
    const mode = stats.mode & 0o7777
    if (mode !== 0o700) findings.push(found(`The sandbox script ${script} has mode ${mode.toString(8).padStart(4, '0')}; Fieldbook writes it with mode 0700, so that only you can read, change or run it.`))
    if ((await readFile(script, 'utf8')) !== expected) {
      findings.push(
        found(
          `The sandbox script ${script} is not the one Fieldbook writes for this home and your settings (commands' network: ${input.network}): it was changed, or written for other settings. dsh runs every sandboxed command through it, so it decides what commands can reach.`,
        ),
      )
    }
  }
  const empty = await lstatOf(paths.emptyFile)
  if (empty === undefined) {
    findings.push(found(`${paths.emptyFile} is missing: the sandbox script shows it to commands in place of each service socket when their network is allowed, and bwrap refuses those commands without it.`))
  } else if (!empty.isFile() || empty.size !== 0) {
    findings.push(found(`${paths.emptyFile} is not an empty file: the sandbox script shows it to commands in place of each service socket, so it must be empty.`))
  }
  return findings
}

async function lstatOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
