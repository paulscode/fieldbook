// What the sandbox script of the fixtures is made for: a person whose home folder is /home/YOU, as the fixture's dump
// has it. The dump test writes the fixture with it, and the unit tests check the fixture with it.
import { fieldbookPaths } from '../../src/paths.ts'
import type { PatchOptions } from '../../src/rows.ts'
import { sandboxFolders } from '../../src/sandbox-runner.ts'

/** Fieldbook's guard plugin, where the core would install it for that person. */
export const FIXTURE_GUARD = '/home/YOU/.local/share/fieldbook/core/dsh-plugins/fieldbook-guard.mjs'

export const FIXTURE_RUNNER: NonNullable<PatchOptions['sandboxRunner']> = {
  bwrapPath: '/usr/bin/bwrap',
  ...sandboxFolders(fieldbookPaths({ HOME: '/home/YOU' }, { isPrivateFolder: () => false })),
  home: '/home/YOU',
}
