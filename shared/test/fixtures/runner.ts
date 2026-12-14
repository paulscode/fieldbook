// What the sandbox script of the fixtures is made for: a person whose home folder is /home/YOU, as the fixture's dump
// has it. The dump test writes the fixture with it, and the unit tests check the fixture with it.
import { fieldbookPaths } from '../../src/paths.ts'
import type { PatchOptions } from '../../src/rows.ts'
import { sandboxFolders } from '../../src/sandbox-runner.ts'
import { seatbeltFolders } from '../../src/seatbelt-runner.ts'

/** Fieldbook's guard plugin, where the core would install it for that person. */
export const FIXTURE_GUARD = '/home/YOU/.local/share/fieldbook/core/dsh-plugins/fieldbook-guard.mjs'

export const FIXTURE_RUNNER: NonNullable<PatchOptions['sandboxRunner']> = {
  bwrapPath: '/usr/bin/bwrap',
  ...sandboxFolders(fieldbookPaths({ HOME: '/home/YOU' }, { isPrivateFolder: () => false })),
  home: '/home/YOU',
  // The plan of each folder's hard-linked files (linkedFilesFileOf), as the agent's script reads it.
  linkedFile: '/home/YOU/.local/share/fieldbook/linked-files',
}

/** The same, with the network proxy's folder and the Node its forwarder runs with: for "Ask per site" and "Every site". */
export const FIXTURE_PROXY_RUNNER: NonNullable<PatchOptions['sandboxRunner']> = {
  ...FIXTURE_RUNNER,
  proxy: { socketsDir: '/home/YOU/.local/share/fieldbook/proxy', nodePath: '/home/YOU/.local/share/fieldbook/node/24.22.3/bin/node' },
}

/** macOS's sandbox script (seatbelt-runner.ts), for a person whose home folder is /Users/YOU. */
export const FIXTURE_SEATBELT_RUNNER: NonNullable<PatchOptions['sandboxRunner']> = {
  kind: 'seatbelt',
  sandboxExecPath: '/usr/bin/sandbox-exec',
  ...seatbeltFolders(fieldbookPaths({ HOME: '/Users/YOU' }, { isPrivateFolder: () => false })),
  linkedFile: '/Users/YOU/.local/share/fieldbook/linked-files',
}

/** The same, with the folder of the proxy's ports: for "Ask per site" and "Every site". */
export const FIXTURE_SEATBELT_PROXY_RUNNER: NonNullable<PatchOptions['sandboxRunner']> = {
  ...FIXTURE_SEATBELT_RUNNER,
  proxy: { portsDir: '/Users/YOU/.local/share/fieldbook/proxy' },
}
