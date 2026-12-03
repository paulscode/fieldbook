// Why the supervisor could not prepare a start of dsh (read config.json and install.json, write the patch and its
// copy, make dsh's folders), in the person's words, with a finding code of its own for each kind, so that the
// fieldbook command can give each its own exit code. A failed privacy check is not one of these.
import { ConfigError } from '../config.ts'
import { redactSecrets } from '../redact.ts'
import { InstallError } from './install.ts'
import type { CheckFinding } from './files.ts'

/** Fieldbook is not set up: config.json, or what install.json names, is missing. */
export class NotSetUp extends Error {
  override name = 'NotSetUp'
}

/**
 * The finding codes, one for each kind of failure:
 * - `not-set-up`: Fieldbook is not set up (no config.json, nothing installed).
 * - `disk-full`: a file could not be written: no space left on the disk, or the disk quota is used up.
 * - `no-permission`: a file or folder could not be read or written: permissions, or a read-only file system.
 * - `setup-damaged`: config.json, install.json or the install it names is not as setup writes it.
 * - `prepare-failed`: anything else.
 */
export type PrepareFailureCode = 'not-set-up' | 'disk-full' | 'no-permission' | 'setup-damaged' | 'prepare-failed'

const DISK_FULL = ['ENOSPC', 'EDQUOT']
const NO_PERMISSION = ['EACCES', 'EPERM', 'EROFS']

/** What to say for a failure to prepare a start: the headline, and the one finding that says what and what to do. */
export function prepareFailure(error: unknown): { readonly headline: string; readonly finding: CheckFinding & { code: PrepareFailureCode } } {
  const said = redactSecrets(error instanceof Error ? error.message : String(error))
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const path = (error as NodeJS.ErrnoException | undefined)?.path
  const where = typeof path === 'string' ? ` (${path})` : ''
  if (error instanceof NotSetUp) return { headline: said, finding: { code: 'not-set-up', message: said } }
  if (typeof code === 'string' && DISK_FULL.includes(code)) {
    return {
      headline: "Fieldbook could not start the agent: the disk is full.",
      finding: {
        code: 'disk-full',
        message: `Fieldbook could not write its files${where}: ${code === 'EDQUOT' ? 'your disk quota is used up' : 'there is no space left on the disk'}. Free some space, then start the agent again.`,
      },
    }
  }
  if (typeof code === 'string' && NO_PERMISSION.includes(code)) {
    return {
      headline: "Fieldbook could not start the agent: it may not read or write one of its own files.",
      finding: {
        code: 'no-permission',
        message: `Fieldbook may not read or write${where === '' ? ' one of its files' : ` ${path ?? ''}`}${code === 'EROFS' ? ': the file system is read-only' : ''} (${code}). Fieldbook's folders must be yours and writable by you: check their owner and permissions, then start the agent again.`,
      },
    }
  }
  if (error instanceof InstallError || error instanceof ConfigError) {
    return {
      headline: "Fieldbook could not start the agent: its setup files are damaged.",
      finding: { code: 'setup-damaged', message: /setup/.test(said) ? said : `${said} Run fieldbook setup again.` },
    }
  }
  return { headline: `Fieldbook could not prepare the start of the agent: ${said}`, finding: { code: 'prepare-failed', message: `Fieldbook could not prepare the start of the agent: ${said}` } }
}
