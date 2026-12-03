// checkSessionFolder and bind mounts: a folder shown at another path, with no link to follow. bwrap makes the mounts
// in a mount namespace of the test's own, and the check runs there, in a Node of its own; nothing else sees them.
// Skipped where bwrap cannot make its namespaces, or where the temporary folder is in /tmp, which the check refuses.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

function bwrapHere(): string | undefined {
  if (process.platform !== 'linux') return undefined
  for (const folder of (process.env['PATH'] ?? '').split(delimiter)) {
    try {
      accessSync(join(folder, 'bwrap'), constants.X_OK)
      return join(folder, 'bwrap')
    } catch {
      // not in this folder
    }
  }
  return undefined
}

const BWRAP = bwrapHere()
const TEMPORARY = realpathSync(tmpdir())
const PROBE = BWRAP === undefined ? undefined : spawnSync(BWRAP, ['--ro-bind', '/', '/', '--dev', '/dev', '--', 'true'], { timeout: 10_000 })
const SKIPPED =
  BWRAP === undefined
    ? 'bwrap is not installed'
    : PROBE?.status !== 0
      ? 'bwrap cannot make its namespaces here'
      : TEMPORARY === '/tmp' || TEMPORARY.startsWith('/tmp/')
        ? 'the temporary folder is in /tmp'
        : undefined
const SOURCE = fileURLToPath(new URL('../../src/', import.meta.url))

describe.skipIf(SKIPPED !== undefined)(`checkSessionFolder through bind mounts${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let root = ''
  const at = (...parts: string[]): string => join(root, ...parts)
  const home = (): string => at('home', 'you')

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-mounts-')))
    // The folder of projects is a git repository: dsh takes it as the project, whatever is above the test's folder.
    for (const folder of [[home(), '.local', 'share', 'fieldbook', 'dsh-home'], [home(), '.local', 'bin'], [home(), 'projects', 'app'], [home(), 'projects', '.git']]) mkdirSync(join(...folder), { recursive: true })
    // The places the mounts go: bwrap needs them there, in a tree it shows read-only.
    for (const alias of ['alias-data', 'alias-home', 'alias-local', 'alias-projects', 'alias-run']) mkdirSync(at(alias))
    writeFileSync(
      at('check.mts'),
      [
        `import { checkSessionFolder } from ${JSON.stringify(join(SOURCE, 'session-folder.ts'))}`,
        `import { fieldbookPaths } from ${JSON.stringify(join(SOURCE, 'paths.ts'))}`,
        'const [home, ...folders] = process.argv.slice(2)',
        'const env = { HOME: home }',
        'const paths = fieldbookPaths(env, { isPrivateFolder: () => false })',
        "console.log(JSON.stringify(folders.map((folder) => { const result = checkSessionFolder(folder, paths, env); return result.ok ? 'ok' : result.problem })))",
        '',
      ].join('\n'),
    )
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("refuses the home folder and Fieldbook's folders shown elsewhere, and /run's file system, and accepts a project", () => {
    const mounts = [
      ['--bind', join(home(), '.local', 'share', 'fieldbook'), at('alias-data')],
      ['--bind', home(), at('alias-home')],
      ['--bind', join(home(), '.local'), at('alias-local')],
      ['--bind', join(home(), 'projects'), at('alias-projects')],
      ['--bind', '/run', at('alias-run')],
    ].flat()
    const folders = [at('alias-data', 'not-made-yet'), at('alias-home'), at('alias-local'), at('alias-projects', 'app'), at('alias-run', 'x')]
    const result = spawnSync(String(BWRAP), ['--ro-bind', '/', '/', '--dev', '/dev', ...mounts, '--', process.execPath, at('check.mts'), home(), ...folders], { encoding: 'utf8', timeout: 30_000 })
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual(['fieldbook-folder', 'home-folder', 'fieldbook-folder', 'ok', 'system-folder'])
  })

  it("refuses a folder in the home folder's repository and the SSH folder, shown elsewhere, and accepts a project with a .git of its own", () => {
    // A second home folder, a git repository of dotfiles, with an SSH folder, notes, and a project of its own.
    const dotfiles = at('dotfiles')
    for (const folder of [['.git'], ['.ssh'], ['notes'], ['projects', 'app', '.git']]) mkdirSync(join(dotfiles, ...folder), { recursive: true })
    for (const alias of ['alias-dotfiles', 'alias-ssh']) mkdirSync(at(alias))
    const mounts = [
      ['--bind', dotfiles, at('alias-dotfiles')],
      ['--bind', join(dotfiles, '.ssh'), at('alias-ssh')],
    ].flat()
    const folders = [at('alias-dotfiles', 'notes'), at('alias-ssh'), at('alias-dotfiles', 'projects', 'app')]
    const result = spawnSync(String(BWRAP), ['--ro-bind', '/', '/', '--dev', '/dev', ...mounts, '--', process.execPath, at('check.mts'), dotfiles, ...folders], { encoding: 'utf8', timeout: 30_000 })
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual(['home-repository', 'protected-folder', 'ok'])
  })
})
