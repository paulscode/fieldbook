// Fieldbook's guard plugin (shared/dsh-plugins/fieldbook-guard.mjs): a module dsh loads by path, from Fieldbook's
// installed core, so that its own file tools ask the person before they change a file other programs run. Its SHA-256
// is built into the core (guard-digest.ts, written by scripts/guard-digest.mjs), and the installed module must have
// the same before dsh is started: dsh runs it inside its own process, and a changed module could let every change
// through.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export { GUARD_PLUGIN_SHA256 } from './guard-digest.ts'

/**
 * The SHA-256, in hex, of a module's bytes: for the installed guard plugin, to compare with GUARD_PLUGIN_SHA256.
 * @throws when the file cannot be read.
 */
export async function guardPluginDigest(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
