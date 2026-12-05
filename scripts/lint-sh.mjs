// npm run lint:sh: shellcheck on Fieldbook's shell scripts, setup/linux/setup.sh and scripts/ci-local.sh as POSIX sh
// (setup.sh runs on any Linux's and macOS's /bin/sh), test/vm/run.sh, test/vm/image.sh and test/macos/run.sh.
// shellcheck is the one from PATH, or the file SHELLCHECK names; without either, this says how to get it, and fails,
// rather than pass without checking.
import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

const REPO = fileURLToPath(new URL('..', import.meta.url))

function findShellcheck() {
  const named = process.env['SHELLCHECK']
  const candidates = [...(named === undefined || named === '' ? [] : [named]), ...(process.env['PATH'] ?? '').split(delimiter).filter((folder) => folder !== '').map((folder) => join(folder, 'shellcheck'))]
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // not there
    }
  }
  return undefined
}

const shellcheck = findShellcheck()
if (shellcheck === undefined) {
  process.stderr.write(
    'lint:sh: shellcheck is not on PATH. Install it (sudo apt install shellcheck, sudo dnf install ShellCheck), or download a release from https://github.com/koalaman/shellcheck/releases and put its folder on PATH, or name the program: SHELLCHECK=/path/to/shellcheck npm run lint:sh.\n',
  )
  process.exit(1)
}
let failed = false
for (const [file, shell] of [
  ['setup/linux/setup.sh', 'sh'],
  ['scripts/ci-local.sh', 'sh'],
  ['test/vm/run.sh', undefined],
  ['test/vm/image.sh', undefined],
  ['test/macos/run.sh', undefined],
]) {
  const run = spawnSync(shellcheck, [...(shell === undefined ? [] : [`--shell=${shell}`]), join(REPO, file)], { stdio: 'inherit' })
  if (run.status !== 0) failed = true
}
process.exit(failed ? 1 : 0)
