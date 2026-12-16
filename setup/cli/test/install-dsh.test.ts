import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fieldbookPaths } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkDshInstall, DshInstallError, installDsh, removeLeftovers, restoreSpawnHelper, spawnHelperOf } from '../src/install-dsh.ts'

// A pin of the test's own: dsh and one dependency, and an optional package for another system.
const LOCK = {
  name: 'fieldbook-dsh',
  lockfileVersion: 3,
  packages: {
    '': { name: 'fieldbook-dsh', dependencies: { '@deepseek-ai/dsh': '0.2.2-rc.5' } },
    'node_modules/@deepseek-ai/dsh': { version: '0.2.2-rc.5', resolved: 'https://registry.npmjs.org/x', integrity: 'sha512-x' },
    'node_modules/yaml': { version: '2.7.0', resolved: 'https://registry.npmjs.org/y', integrity: 'sha512-y' },
    'node_modules/@koromix/koffi-darwin-arm64': { version: '2.9.0', optional: true, os: ['darwin'] },
  },
}

let root = ''
let pinDir = ''
let paths: FieldbookPaths
let nodePath = ''

/**
 * A stand-in for the private Node's npm: `ci` writes the lockfile's packages into node_modules, as npm would; or does
 * what `body` says.
 */
function fakeNpm(body: string): void {
  const npm = join(root, 'node', 'lib', 'node_modules', 'npm', 'bin')
  mkdirSync(npm, { recursive: true })
  writeFileSync(join(npm, 'npm-cli.js'), body)
}

const NPM_THAT_INSTALLS = `
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
if (!process.argv.includes('--ignore-scripts') || process.argv[2] !== 'ci') process.exit(9)
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path === '' || entry.optional) continue
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'package.json'), JSON.stringify({ version: entry.version, bin: path.endsWith('/dsh') ? { dsh: 'lib/bin.js' } : undefined }))
}
console.log('added 2 packages')
`

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-install-'))
  pinDir = join(root, 'pin')
  mkdirSync(pinDir)
  writeFileSync(join(pinDir, 'package.json'), JSON.stringify({ name: 'fieldbook-dsh', dependencies: { '@deepseek-ai/dsh': '0.2.2-rc.5' } }))
  writeFileSync(join(pinDir, 'package-lock.json'), JSON.stringify(LOCK, null, 2))
  paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
  mkdirSync(join(root, 'node', 'bin'), { recursive: true })
  nodePath = join(root, 'node', 'bin', 'node')
  symlinkSync(process.execPath, nodePath)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function install(output: string[] = []): ReturnType<typeof installDsh> {
  return installDsh({ paths, pinDir, version: '0.2.2-rc.5', nodePath, env: { PATH: process.env['PATH'] }, onOutput: (line) => output.push(line) })
}

describe('installing the pinned dsh', () => {
  it('runs npm ci without install scripts into a folder beside the version, which takes its name once it is whole', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    expect(target).toBe(paths.dshDir('0.2.2-rc.5'))
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    // Nothing of the install is left beside it.
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
  })

  it('says in its output how long each part took: npm, the check of the versions, the list of files, the move', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const output: string[] = []
    await install(output)
    const times = output.filter((line) => / \d+\.\d s$/.test(line)).map((line) => line.replace(/\d+\.\d s$/, 'N s'))
    expect(times).toEqual(['npm ci: N s', "the installed packages' versions checked: N s", expect.stringMatching(/^the list of its \d+ files made: N s$/), 'moved into place: N s'])
  })

  it('leaves nothing when npm fails, and says how it ended', async () => {
    fakeNpm("console.error('npm error network request failed'); process.exit(1)")
    await expect(install()).rejects.toThrow(new DshInstallError('npm ci ended with exit code 1: npm error network request failed'))
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })

  it('stops npm when it is told to, and keeps nothing of the install', async () => {
    fakeNpm("setInterval(() => undefined, 1000); console.log('npm started')")
    const stop = new AbortController()
    const lines: string[] = []
    const running = installDsh({ paths, pinDir, version: '0.2.2-rc.5', nodePath, env: process.env, signal: stop.signal, onOutput: (line) => {
      lines.push(line)
      if (line === 'npm started') stop.abort()
    } })
    await expect(running).rejects.toThrow(/npm ci ended with signal SIGTERM/)
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })

  it('refuses what npm left that is not whole, and replaces a damaged install with a whole one', async () => {
    fakeNpm('process.exit(0)')
    await expect(install()).rejects.toThrow(/npm finished, but the install is not whole/)
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    rmSync(join(target, 'node_modules', 'yaml'), { recursive: true })
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/yaml is missing.'])
    await install()
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
  })

  it('removes what a stopped install left beside the versions, and nothing else', async () => {
    mkdirSync(join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab'), { recursive: true })
    mkdirSync(join(paths.dshFolder, '.0.2.2-rc.5.old-0123456789ab'))
    mkdirSync(join(paths.dshFolder, '0.2.2-rc.5'))
    expect((await removeLeftovers(paths)).sort()).toEqual(['.0.2.2-rc.5.old-0123456789ab', '.0.2.2-rc.5.partial-0123456789ab'])
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
  })
})

describe('whether an install is whole', () => {
  it('names what is missing or of another version, but not a package for another system', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    writeFileSync(join(target, 'node_modules', 'yaml', 'package.json'), JSON.stringify({ version: '2.8.0' }))
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/yaml is 2.8.0, not 2.7.0.'])
    expect(await checkDshInstall(target, pinDir, '0.2.3')).toEqual(['DeepSeek Harness in ' + target + ' is 0.2.2-rc.5, not 0.2.3.', 'node_modules/yaml is 2.8.0, not 2.7.0.'])
    expect(existsSync(join(target, 'node_modules', '@koromix'))).toBe(false)
  })

  it('reads every file again against the list made when npm had installed them, and finds one changed, gone or added', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    expect(readFileSync(join(target, '.fieldbook-files'), 'utf8')).toMatch(/^[0-9a-f]{64} {2}\.\/node_modules\/@deepseek-ai\/dsh\/package\.json\n/m)
    // As the adversarial review did: dsh's code replaced, its version left as it was.
    mkdirSync(join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
    writeFileSync(join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'console.log("not dsh")\n')
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/@deepseek-ai/dsh/lib/bin.js was not installed by npm.'])
    rmSync(join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
    writeFileSync(join(target, 'node_modules', 'yaml', 'package.json'), JSON.stringify({ version: '2.7.0', main: 'other.js' }))
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/yaml/package.json is not as npm installed it.'])
    rmSync(join(target, '.fieldbook-files'))
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([`${target} has no list of its files (.fieldbook-files), so whether each is as npm installed it cannot be told.`])
  })

  it("on macOS, gives node-pty's spawn-helper the executable bit npm's skipped install script would, and finds one without it", async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const helper = spawnHelperOf(target, 'darwin', 'arm64') ?? ''
    expect(helper).toBe(join(target, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'))
    expect(spawnHelperOf(target, 'linux')).toBeUndefined()
    mkdirSync(join(helper, '..'), { recursive: true })
    writeFileSync(helper, 'helper')
    chmodSync(helper, 0o644)
    // Not on Linux: nothing there to restore, and nothing checked.
    await restoreSpawnHelper(target, 'linux')
    expect(statSync(helper).mode & 0o777).toBe(0o644)
    const mac = spawnHelperOf(target, 'darwin') ?? ''
    mkdirSync(join(mac, '..'), { recursive: true })
    if (mac !== helper) writeFileSync(mac, 'helper')
    chmodSync(mac, 0o644)
    expect((await checkDshInstall(target, pinDir, '0.2.2-rc.5', 'darwin'))[0]).toMatch(/spawn-helper may not be run, so DeepSeek Harness's terminal cannot start commands\.$/)
    await restoreSpawnHelper(target, 'darwin')
    expect(statSync(mac).mode & 0o777).toBe(0o755)
  })

  it('is not an install of this pin when its lockfile is another, or it has none', async () => {
    expect(await checkDshInstall(join(root, 'nowhere'), pinDir, '0.2.2-rc.5')).toEqual([`${join(root, 'nowhere')} is not an install of DeepSeek Harness: it has no package-lock.json.`])
    mkdirSync(join(root, 'other'))
    writeFileSync(join(root, 'other', 'package-lock.json'), '{}')
    expect(await checkDshInstall(join(root, 'other'), pinDir, '0.2.2-rc.5')).toEqual([`${join(root, 'other')} was installed from another lockfile than this Fieldbook's pin.`])
  })
})
