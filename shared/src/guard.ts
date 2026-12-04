// Fieldbook's guard plugin (shared/dsh-plugins/fieldbook-guard.mjs): a module dsh loads by path, from Fieldbook's
// installed core (`<core>/dsh-plugins/fieldbook-guard.mjs`, which install.json names as `core.guard`), so that its own
// file tools ask the person before they change a file other programs run. Its SHA-256 is built into the core
// (guard-digest.ts, written by scripts/guard-digest.mjs), and the installed module must have the same before dsh is
// started: dsh runs it inside its own process, and a changed module could let every change through.
import { createHash } from 'node:crypto'
import { GUARD_PLUGIN_SHA256 } from './guard-digest.ts'
import { NotPlainFileError, readPlainFile } from './plain-file.ts'

export { GUARD_PLUGIN_SHA256 } from './guard-digest.ts'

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
  readonly code: 'guard-plugin'
  readonly message: string
}

/**
 * Check the installed guard plugin: a plain file whose SHA-256 is the one built into this Fieldbook. The supervisor
 * checks it with dsh's copy of the patch: before the dump, and again after it, just before dsh starts.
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
