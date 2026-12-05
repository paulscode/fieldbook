// Fieldbook's guard plugin (shared/dsh-plugins/fieldbook-guard.mjs): a module dsh loads by path, so that its own file
// tools ask the person before they change a file other programs run. Its text and SHA-256 are built into the core
// (guard-digest.ts, written by scripts/guard-digest.mjs). The core installs it with itself
// (`<core>/dsh-plugins/fieldbook-guard.mjs`, which install.json names as `core.guard`) from that text, and the installed
// module must have the digest built in before dsh is started. dsh itself is given a copy of its own for each start,
// written from the text built in, in the runtime folder, which only the person can enter (guardCopyIn), as the copy of
// the patch is (start-patch.ts): the patch names that copy, it is checked just before dsh starts, and nothing can put
// another module at a path between the check and dsh's import of it. dsh runs it inside its own process, and a changed
// module could let every change through.
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic.ts'
import { ACCESS_NOT_CHECKED, checkOwnerOnly } from './file-access.ts'
import type { AccessFacts } from './file-access.ts'
import { GUARD_PLUGIN_SHA256, GUARD_PLUGIN_SOURCE } from './guard-digest.ts'
import { NotPlainFileError, readPlainFile } from './plain-file.ts'

export { GUARD_PLUGIN_SHA256, GUARD_PLUGIN_SOURCE } from './guard-digest.ts'

/** The copy's name in the runtime folder. */
export const GUARD_COPY_NAME = 'fieldbook-guard.mjs'

/** The folder of the guard's copy, in the data folder: mode 0700, the person's, never a link (makeRunFolder). */
export const GUARD_COPY_FOLDER = 'guard'

/** Where the guard's copy for a Fieldbook home is: what the patch names. */
export function guardCopyIn(dataDir: string): string {
  return join(dataDir, GUARD_COPY_FOLDER, GUARD_COPY_NAME)
}

/** Write the copy for a start, from the text built in, mode 0600, in one step. */
export async function writeGuardCopy(file: string): Promise<void> {
  await writeFileAtomic(file, GUARD_PLUGIN_SOURCE, { mode: 0o600 })
}

/** The most the guard plugin's file may hold for Fieldbook to read it: the module is a few kilobytes. */
const GUARD_PLUGIN_LIMIT = 1024 * 1024

/**
 * The SHA-256, in hex, of a module's bytes: for the installed guard plugin, to compare with GUARD_PLUGIN_SHA256. It is
 * read only as a plain file, not a link and nothing else that could hold the read up (plain-file.ts).
 * @throws NotPlainFileError when what is there is not a plain file of at most 1 MiB; an error with the code ENOENT when
 * nothing is there; the file system's error when it cannot be read.
 */
export async function guardPluginDigest(path: string): Promise<string> {
  const bytes = await readPlainFile(path, { maxBytes: GUARD_PLUGIN_LIMIT })
  if (bytes === undefined) throw Object.assign(new Error(`ENOENT: no such file, ${path}`), { code: 'ENOENT', path })
  return createHash('sha256').update(bytes).digest('hex')
}

/** What the check of the installed guard plugin found, as the supervisor's checks give it. */
export interface GuardFinding {
  readonly code: 'guard-plugin' | typeof ACCESS_NOT_CHECKED
  readonly message: string
  /** Something to look at that does not stop the start: a check not made on this system yet. */
  readonly warning?: true
}

/**
 * Check the installed guard plugin: a plain file whose SHA-256 is the one built into this Fieldbook. The supervisor
 * checks it with dsh's copy of the patch: before the dump, and again after it, just before dsh starts. Setup and
 * `fieldbook update` install it again from the text built in.
 * @returns the findings; none when it is the module this Fieldbook was built with.
 */
export async function checkGuardPlugin(path: string, expected: string = GUARD_PLUGIN_SHA256): Promise<GuardFinding[]> {
  const found = (what: string): GuardFinding[] => [
    {
      code: 'guard-plugin',
      message: `Fieldbook's guard, ${path}, ${what}. dsh runs it inside its own process, to ask you before its file tools change .git, .vscode and the like, so Fieldbook does not start dsh with it. Run fieldbook setup again.`,
    },
  ]
  let digest: string
  try {
    digest = await guardPluginDigest(path)
  } catch (error) {
    if (error instanceof NotPlainFileError) return found(error.tooLarge ? `is ${error.found}, more than the guard is` : `is not a plain file: it is ${error.found}`)
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return found('is missing')
    return found(`cannot be read (${error instanceof Error ? error.message : String(error)})`)
  }
  return digest === expected ? [] : found('is not the one this Fieldbook was built with: it was changed')
}

/**
 * Check dsh's copy of the guard for this start (guardCopyIn): a plain file of the person's, mode 0600, holding exactly
 * the module built in. On Windows, who may reach it is not checked yet (file-access.ts): that is a warning, and the
 * module is still checked.
 * @param facts - the person's user ID and the system; this process's when left out.
 * @returns the findings; none when it is as written.
 */
export async function checkGuardCopy(file: string, facts: AccessFacts = {}): Promise<GuardFinding[]> {
  const found = (what: string): GuardFinding[] => [
    { code: 'guard-plugin', message: `dsh's copy of Fieldbook's guard for this start, ${file}, ${what}. dsh runs it inside its own process, so Fieldbook does not start dsh with it.` },
  ]
  let stats
  try {
    stats = await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return found('is missing')
    throw error
  }
  if (!stats.isFile()) return found('is not a plain file')
  const access = checkOwnerOnly(file, stats, 'exact', facts)
  if (access.kind === 'refused') return found(access.what)
  const findings = await checkGuardPlugin(file)
  if (findings.length > 0) return found('is not the module built into this Fieldbook: it was changed')
  return access.kind === 'not-checked' ? [{ code: ACCESS_NOT_CHECKED, message: `dsh's copy of Fieldbook's guard for this start, ${file}, ${access.what}.`, warning: true }] : []
}
