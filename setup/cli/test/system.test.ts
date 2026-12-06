import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkGuardPlugin, fieldbookPaths, PIN_DIGEST } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { zprofileCommand } from '../src/commands/setup.ts'
import { coreSource, installCore, isOurLauncher, launcherText, PIN_COPY, readOwnPin } from '../src/core.ts'
import { BOOTSTRAP_MADE_VARIABLE, bootstrapMade, missingFolders, outerFolders, readMadeFolders, recordMadeFolders, removeEmptyFolders } from '../src/folders.ts'
import { isFieldbookCommand, isFieldbookCommandLine } from '../src/processes.ts'
import { architectureName, freeSpace, gitVersion, gitWords, undoGitVersion, installCommand, isOnPath, parseOsRelease, proxyVariables, sizeText, systemName, versionAtLeast } from '../src/system.ts'

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
const REPO_GUARD = fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-system-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('this computer', () => {
  it('reads /etc/os-release: quoted and bare values, and the family', () => {
    const os = parseOsRelease('PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n# a comment\nNOT A LINE\n')
    expect(os).toEqual({ name: 'Ubuntu 24.04.1 LTS', id: 'ubuntu', like: ['debian'], versionId: '24.04' })
    expect(parseOsRelease("NAME='Fedora Linux'\nID=fedora\n")).toEqual({ name: 'Fedora Linux', id: 'fedora', like: [], versionId: undefined })
  })

  it('names the command that installs a package on each family, and none for an unknown one', () => {
    expect(installCommand(parseOsRelease('ID=ubuntu\nID_LIKE=debian\n'), 'bubblewrap')).toBe('sudo apt install bubblewrap')
    expect(installCommand(parseOsRelease('ID=debian\n'), 'git')).toBe('sudo apt install git')
    expect(installCommand(parseOsRelease('ID=fedora\n'), 'bubblewrap')).toBe('sudo dnf install bubblewrap')
    expect(installCommand(parseOsRelease('ID=rocky\nID_LIKE="rhel centos fedora"\n'), 'git')).toBe('sudo dnf install git')
    expect(installCommand(parseOsRelease('ID=arch\n'), 'git')).toBe('sudo pacman -S git')
    expect(installCommand(parseOsRelease('ID=opensuse-tumbleweed\nID_LIKE="opensuse suse"\n'), 'git')).toBe('sudo zypper install git')
    expect(installCommand(parseOsRelease('ID=gentoo\n'), 'git')).toBeUndefined()
  })

  it('compares versions part by part', () => {
    expect(versionAtLeast('2.39', '2.28')).toBe(true)
    expect(versionAtLeast('2.28', '2.28')).toBe(true)
    expect(versionAtLeast('2.27', '2.28')).toBe(false)
    expect(versionAtLeast('2.3', '2.28')).toBe(false)
    expect(versionAtLeast('3', '2.28')).toBe(true)
  })

  it('names the proxy variables that are set, in either case, and not the empty ones', () => {
    expect(proxyVariables({ https_proxy: 'http://proxy:3128', HTTP_PROXY: 'http://proxy:3128', ALL_PROXY: '', NO_PROXY: 'x', PATH: '/bin' })).toEqual(['HTTP_PROXY', 'https_proxy'])
  })

  it('finds a folder on PATH as written or through a link', () => {
    mkdirSync(join(root, 'bin'))
    symlinkSync(join(root, 'bin'), join(root, 'link'))
    expect(isOnPath(join(root, 'bin'), { PATH: `/usr/bin:${join(root, 'bin')}` })).toBe(true)
    expect(isOnPath(join(root, 'bin'), { PATH: `/usr/bin:${join(root, 'link')}` })).toBe(true)
    expect(isOnPath(join(root, 'bin'), { PATH: '/usr/bin::/bin' })).toBe(false)
    expect(isOnPath(join(root, 'bin'), {})).toBe(false)
  })

  it('measures free space from the nearest folder that exists, and says sizes plainly', () => {
    const space = freeSpace(join(root, 'not', 'yet'))
    expect(space?.measured).toBe(root)
    expect(space?.bytes).toBeGreaterThan(0)
    expect(sizeText(1_500_000_000)).toBe('1.5 GB')
    expect(sizeText(310_000_000)).toBe('310 MB')
    expect(architectureName('x64')).toBe('x86-64')
    expect(architectureName('arm64')).toBe('arm64')
  })
})

describe('the folders setup makes on the way to its own', () => {
  it("are the ones above Fieldbook's folders and the command's, but not the home folder or above it", () => {
    const home = join(root, 'home')
    const paths = fieldbookPaths({ HOME: home }, { isPrivateFolder: () => false })
    expect(outerFolders(paths, { HOME: home })).toEqual([join(home, '.cache'), join(home, '.config'), join(home, '.local'), join(home, '.local', 'bin'), join(home, '.local', 'share'), join(home, '.local', 'state')])
    const moved = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    expect(outerFolders(moved, { HOME: home })).toContain(join(root, 'fb'))
    expect(outerFolders(moved, { HOME: home })).toContain(join(root, 'fb', 'bin'))
    expect(outerFolders(moved, { HOME: home })).not.toContain(join(root, 'fb', 'data'))
  })

  it('notes those not there, takes the bootstrap\'s word only for such folders, and removes them only when empty', async () => {
    const home = join(root, 'home')
    mkdirSync(join(home, '.cache'), { recursive: true })
    const env = { HOME: home }
    const paths = fieldbookPaths(env, { isPrivateFolder: () => false })
    expect(missingFolders(paths, env)).not.toContain(join(home, '.cache'))
    expect(missingFolders(paths, env)).toContain(join(home, '.local', 'bin'))
    const said = [join(home, '.local'), join(home, '.local', 'share'), '/etc', 'relative', home].join('\n')
    expect(bootstrapMade(paths, { ...env, [BOOTSTRAP_MADE_VARIABLE]: said })).toEqual([join(home, '.local'), join(home, '.local', 'share')])
    mkdirSync(join(home, '.local', 'share'), { recursive: true })
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    writeFileSync(join(home, '.local', 'bin', 'theirs'), '')
    const removed = await removeEmptyFolders([join(home, '.local'), join(home, '.local', 'share'), join(home, '.local', 'bin'), join(home, 'not-there')])
    expect(removed).toEqual([join(home, '.local', 'share')])
    expect(statSync(join(home, '.local', 'bin', 'theirs')).isFile()).toBe(true)
  })
})

describe('the note of the folders setup made', () => {
  it('merges what each run adds, and keeps only folders on the way to Fieldbook\'s own, whatever it says', async () => {
    const home = join(root, 'home')
    const env = { HOME: home, FIELDBOOK_HOME: join(root, 'x', 'fb') }
    const paths = fieldbookPaths(env)
    expect(await recordMadeFolders(paths, env, [join(root, 'x')])).toEqual([join(root, 'x')])
    expect(await recordMadeFolders(paths, env, [join(root, 'x', 'fb'), home, join(home, '.ssh'), '/etc', 'relative'])).toEqual([join(root, 'x'), join(root, 'x', 'fb')])
    writeFileSync(join(paths.dataDir, 'made-folders'), `${home}\n/\n${join(root, 'x')}\n`)
    expect(await readMadeFolders(paths, env)).toEqual([join(root, 'x')])
  })
})

describe('macOS, as setup and doctor say it', () => {
  it("runs git on macOS only where Apple's command line tools are there, if it is Apple's stand-in; any other git as it is", () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "git version 9.9.9"\n')
    chmodSync(join(bin, 'git'), 0o755)
    const env = { PATH: bin }
    expect(gitVersion(env, 'darwin', { standIn: () => true, toolsInstalled: () => false })).toBeUndefined()
    expect(gitVersion(env, 'darwin', { standIn: () => true, toolsInstalled: () => true })).toBe('9.9.9')
    expect(gitVersion(env, 'darwin', { standIn: () => false, toolsInstalled: () => false })).toBe('9.9.9')
    expect(gitVersion({ PATH: join(root, 'none') }, 'darwin', { toolsInstalled: () => true })).toBeUndefined()
  })

  it('asks, on macOS, for the git undo will use, and elsewhere for the one on PATH', async () => {
    expect(await undoGitVersion({ PATH: join(root, 'none') }, 'darwin', async () => '2.50.1')).toBe('2.50.1')
    expect(await undoGitVersion({ PATH: join(root, 'none') }, 'darwin', async () => undefined)).toBeUndefined()
    expect(await undoGitVersion({ PATH: join(root, 'none') }, 'linux', async () => '9.9.9')).toBeUndefined()
  })

  it("names the system, and says of git what Fieldbook's undo does with it on each", () => {
    expect(systemName('darwin', parseOsRelease(''), '15.5')).toBe('macOS 15.5')
    expect(systemName('linux', parseOsRelease('PRETTY_NAME="Ubuntu 24.04.1 LTS"\n'))).toBe('Ubuntu 24.04.1 LTS')
    expect(gitWords('2.50.1', 'darwin').headline).toBe("git 2.50.1 (Fieldbook's undo uses it)")
    expect(gitWords('2.43.0', 'linux').headline).toBe("git 2.43.0 (Fieldbook's undo uses it)")
    expect(gitWords(undefined, 'darwin')).toMatchObject({ mark: 'warn', headline: "git is not installed: Fieldbook's undo needs it.", lines: [expect.stringContaining('xcode-select --install')] })
    expect(gitWords(undefined, 'linux', parseOsRelease('ID=ubuntu\n'))).toEqual({ mark: 'warn', headline: "git is not installed: Fieldbook's undo needs it.", lines: ['Install it: sudo apt install git.'] })
  })

  it.each([undefined, "/Users/you/it's $HOME `id` \"x\""])('gives a ~/.zprofile line that puts %s first on PATH, safe to paste', (folder) => {
    const home = join(root, 'home')
    mkdirSync(home)
    const added = spawnSync('/bin/sh', ['-c', zprofileCommand(folder)], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } })
    expect(added.status).toBe(0)
    const path = spawnSync('/bin/sh', ['-c', '. "$HOME/.zprofile" && printf %s "$PATH"'], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } })
    expect(path.stdout).toBe(`${folder ?? join(home, '.local', 'bin')}:/usr/bin:/bin`)
  })
})

describe("Fieldbook's processes", () => {
  it("are its Node running its core or dsh, and nothing else that names its folders", () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: '/f' })
    const node = '/f/data/node/24.22.3/bin/node'
    expect(isFieldbookCommand(paths, [node, '/f/data/core/0.1.0/fieldbook.js', 'agent', 'serve'])).toBe(true)
    expect(isFieldbookCommand(paths, [node, '--use-system-ca', '/f/data/dsh/0.2.2-rc.5/node_modules/@deepseek-ai/dsh/dist/cli.js', 'web'])).toBe(true)
    expect(isFieldbookCommand(paths, ['vim', '/f/data/core/0.1.0/fieldbook.js'])).toBe(false)
    expect(isFieldbookCommand(paths, ['/usr/bin/tail', '-f', '/f/data/node/24.22.3/bin/node'])).toBe(false)
    expect(isFieldbookCommand(paths, [node, '/home/you/script.js'])).toBe(false)
    expect(isFieldbookCommand(paths, [node, '/f/data/dsh/0.2.2-rc.5/node_modules/../../../../../home/you/x.js'])).toBe(false)
    expect(isFieldbookCommand(paths, ['/usr/bin/node', '/f/data/core/0.1.0/fieldbook.js'])).toBe(false)
  })

  it('are the same as ps shows them on macOS, their arguments joined by spaces, folders with spaces in them too', () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: '/Users/you/My Fieldbook' })
    const node = '/Users/you/My Fieldbook/data/node/24.22.3/bin/node'
    expect(isFieldbookCommandLine(paths, `${node} /Users/you/My Fieldbook/data/core/0.1.0/fieldbook.js agent serve`)).toBe(true)
    expect(isFieldbookCommandLine(paths, `${node} --use-system-ca /Users/you/My Fieldbook/data/dsh/0.2.2-rc.5/node_modules/@deepseek-ai/dsh/dist/cli.js web`)).toBe(true)
    expect(isFieldbookCommandLine(paths, `vim /Users/you/My Fieldbook/data/core/0.1.0/fieldbook.js`)).toBe(false)
    expect(isFieldbookCommandLine(paths, `${node} /Users/you/script.js /Users/you/My Fieldbook/data/core/0.1.0/fieldbook.js`)).toBe(false)
    expect(isFieldbookCommandLine(paths, `${node} /Users/you/My Fieldbook/data/dsh/0.2.2-rc.5/node_modules/../../../../x.js`)).toBe(false)
    expect(isFieldbookCommandLine(paths, `${node} /Users/you/My Fieldbook/data/core/0.1.0/fieldbook.jsx`)).toBe(false)
  })
})

describe("Fieldbook's core in the home, and the launcher", () => {
  function bundle(): string {
    const folder = join(root, 'bundle')
    mkdirSync(join(folder, 'pin'), { recursive: true })
    writeFileSync(join(folder, 'fieldbook.js'), '// the core\n')
    for (const name of PIN_COPY) writeFileSync(join(folder, 'pin', name), readFileSync(join(REPO_PIN, name)))
    mkdirSync(join(folder, 'dsh-plugins'))
    writeFileSync(join(folder, 'dsh-plugins', 'fieldbook-guard.mjs'), readFileSync(REPO_GUARD))
    return folder
  }

  it("reads the pin beside the core only when it is the one built in", async () => {
    const folder = bundle()
    const source = coreSource(join(folder, 'fieldbook.js'))
    expect(source).toEqual({ file: join(folder, 'fieldbook.js'), pinDir: join(folder, 'pin') })
    expect((await readOwnPin(source.pinDir)).dsh.version).toBe('0.2.2-rc.5')
    writeFileSync(join(folder, 'pin', 'rows-web.json'), '[]')
    await expect(readOwnPin(source.pinDir)).rejects.toThrow(/not the ones this Fieldbook was built with/)
    rmSync(join(folder, 'pin', 'rows-web.json'))
    await expect(readOwnPin(source.pinDir)).rejects.toThrow(/not complete/)
    expect(PIN_DIGEST).toMatch(/^[0-9a-f]{64}$/)
  })

  it('copies the core and its pin into core/<version>, writes the guard from the module built in, and nothing when they are there already', async () => {
    const source = coreSource(join(bundle(), 'fieldbook.js'))
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    const dry = await installCore(paths, source, '0.1.0', { dryRun: true })
    expect(dry.changed).toBe(true)
    expect(() => statSync(dry.file)).toThrow()
    const first = await installCore(paths, source, '0.1.0', { dryRun: false })
    expect(first).toEqual({
      file: join(paths.dataDir, 'core', '0.1.0', 'fieldbook.js'),
      pinDir: join(paths.dataDir, 'core', '0.1.0', 'pin'),
      guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs'),
      changed: true,
    })
    for (const name of PIN_COPY) expect(readFileSync(join(first.pinDir, name))).toEqual(readFileSync(join(source.pinDir, name)))
    expect(readFileSync(first.guard)).toEqual(readFileSync(REPO_GUARD))
    expect(await checkGuardPlugin(first.guard)).toEqual([])
    expect((statSync(first.file).mode & 0o777).toString(8)).toBe('600')
    expect((await installCore(paths, source, '0.1.0', { dryRun: false })).changed).toBe(false)
    // Run from where it is installed, it is already there.
    expect((await installCore(paths, { file: first.file, pinDir: first.pinDir }, '0.1.0', { dryRun: false })).changed).toBe(false)
    // A damaged guard, or none, is written again from the module built into the core.
    writeFileSync(first.guard, `${readFileSync(REPO_GUARD, 'utf8')} `)
    expect((await installCore(paths, source, '0.1.0', { dryRun: false })).changed).toBe(true)
    expect(await checkGuardPlugin(first.guard)).toEqual([])
    rmSync(first.guard)
    expect((await installCore(paths, source, '0.1.0', { dryRun: false })).changed).toBe(true)
    expect(readFileSync(first.guard)).toEqual(readFileSync(REPO_GUARD))
  })

  it("runs the core with the private Node, without Node's trust variables, sets FIELDBOOK_HOME where it is used, and is known by its first lines", () => {
    const plain = launcherText('/home/you/.local/share/fieldbook/node/24.22.3/bin/node', '/home/you/.local/share/fieldbook/core/0.1.0/fieldbook.js', undefined)
    expect(plain).toBe(
      [
        '#!/bin/sh',
        "# Fieldbook's command, written by fieldbook setup.",
        "# It runs Fieldbook's core with Fieldbook's own copy of Node. fieldbook uninstall removes it.",
        '# Node reads these when it starts: none of them is to change what Fieldbook trusts or runs.',
        'unset NODE_TLS_REJECT_UNAUTHORIZED NODE_OPTIONS NODE_EXTRA_CA_CERTS',
        "exec '/home/you/.local/share/fieldbook/node/24.22.3/bin/node' '/home/you/.local/share/fieldbook/core/0.1.0/fieldbook.js' \"$@\"",
        '',
      ].join('\n'),
    )
    const moved = launcherText('/fb/data/node/24.22.3/bin/node', "/fb/it's/fieldbook.js", '/fb')
    expect(moved).toContain("FIELDBOOK_HOME='/fb'\nexport FIELDBOOK_HOME\n")
    expect(moved).toContain(`'/fb/it'\\''s/fieldbook.js'`)
    expect(isOurLauncher(plain)).toBe(true)
    expect(isOurLauncher('#!/bin/sh\nexec something-else\n')).toBe(false)
  })
})
