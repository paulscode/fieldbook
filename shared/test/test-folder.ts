// The folder unit tests make their files in when Fieldbook treats those files' place as any other: not /tmp, /var/tmp or
// /run, which the sandbox script empties (and so mounts a project there again), the socket search never looks in, and
// a session may not be opened in. The temporary folder (TMPDIR) when it is elsewhere, as the tests' README asks; on a
// computer where it is /tmp, as it is by default and on CI runners, out/test-tmp in this repository (gitignored).
import { mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'

const SPECIAL = ['/tmp', '/var/tmp', '/run']

/** Whether a folder, as the kernel names it, is one of those the sandbox and the session check treat specially. */
export function inSpecialFolder(folder: string): boolean {
  return SPECIAL.some((special) => folder === special || folder.startsWith(`${special}/`))
}

let chosen: string | undefined

/** The folder to make a test's own folder in (with mkdtempSync), as the kernel names it. */
export function testFolder(): string {
  if (chosen !== undefined) return chosen
  const temporary = realpathSync(tmpdir())
  if (!inSpecialFolder(temporary)) return (chosen = temporary)
  const inRepository = fileURLToPath(new URL('../../out/test-tmp', import.meta.url))
  mkdirSync(inRepository, { recursive: true })
  return (chosen = realpathSync(inRepository))
}
