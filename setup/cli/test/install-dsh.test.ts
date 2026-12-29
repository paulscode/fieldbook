import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fieldbookPaths } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkDshInstall, checkReplaceable, DshInstallError, inspectDshInstall, installDsh, removeLeftovers, replace, restoreSpawnHelper, spawnHelperOf, writeDshStats } from '../src/install-dsh.ts'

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
  writeFileSync(join(path, 'index.js'), 'module.exports = 1\\n')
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
    expect(times).toEqual(['npm ci: N s', "the installed packages' versions checked: N s", expect.stringMatching(/^the list of its \d+ files made: N s$/), 'their stats kept: N s', 'moved into place: N s'])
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
    await expect(install()).rejects.toThrow(/the install finished, but is not whole/)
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
    writeFileSync(join(paths.dshFolder, '0.2.2-rc.5', '.fieldbook-stats.0123456789ab.tmp'), 'cut short')
    expect(await removeLeftovers(paths)).toEqual({ removed: ['.0.2.2-rc.5.old-0123456789ab', '.0.2.2-rc.5.partial-0123456789ab', '0.2.2-rc.5/.fieldbook-stats.0123456789ab.tmp'], restored: [], kept: [] })
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
    expect(readdirSync(join(paths.dshFolder, '0.2.2-rc.5'))).toEqual([])
  })

  it("puts back an install set aside whose version's folder is missing, rather than remove it", async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const { renameSync } = await import('node:fs')
    renameSync(target, join(paths.dshFolder, '.0.2.2-rc.5.old-0123456789ab'))
    expect(await removeLeftovers(paths)).toEqual({ removed: [], restored: ['.0.2.2-rc.5.old-0123456789ab'], kept: [] })
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
  })

  it("puts back none, and removes none, where two are set aside and the version's folder is missing", async () => {
    mkdirSync(join(paths.dshFolder, '.0.2.2-rc.5.old-0123456789ab'), { recursive: true })
    mkdirSync(join(paths.dshFolder, '.0.2.2-rc.5.old-aaaaaaaaaaaa'))
    expect(await removeLeftovers(paths)).toEqual({ removed: [], restored: [], kept: ['.0.2.2-rc.5.old-0123456789ab', '.0.2.2-rc.5.old-aaaaaaaaaaaa'] })
    expect(readdirSync(paths.dshFolder).sort()).toEqual(['.0.2.2-rc.5.old-0123456789ab', '.0.2.2-rc.5.old-aaaaaaaaaaaa'])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('leaves a leftover it cannot remove for the next run, without failing', async () => {
    const { chmodSync } = await import('node:fs')
    mkdirSync(join(paths.dshFolder, '0.2.2-rc.5'), { recursive: true })
    mkdirSync(join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab', 'inside'), { recursive: true })
    writeFileSync(join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab', 'inside', 'held'), 'x')
    chmodSync(join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab', 'inside'), 0o555)
    try {
      expect(await removeLeftovers(paths)).toEqual({ removed: [], restored: [], kept: ['.0.2.2-rc.5.partial-0123456789ab'] })
    } finally {
      chmodSync(join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab', 'inside'), 0o755)
    }
  })
})

describe("the stats' write in progress, in the install", () => {
  it('is not a file npm did not install, by the stats or by reading, and a leftover one is removed', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    writeFileSync(join(target, '.fieldbook-stats.0123456789ab.tmp'), 'half a write')
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5', process.platform, { deep: true })).toEqual([])
    // Only that name, at the top: one like it deeper down, or of another name, is still found.
    writeFileSync(join(target, 'node_modules', '.fieldbook-stats.0123456789ab.tmp'), 'x')
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/.fieldbook-stats.0123456789ab.tmp was not part of the install.'])
    rmSync(join(target, 'node_modules', '.fieldbook-stats.0123456789ab.tmp'))
    expect((await removeLeftovers(paths)).removed).toEqual(['0.2.2-rc.5/.fieldbook-stats.0123456789ab.tmp'])
    expect(existsSync(join(target, '.fieldbook-stats.0123456789ab.tmp'))).toBe(false)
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
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/@deepseek-ai/dsh/lib/bin.js was not part of the install.'])
    rmSync(join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
    writeFileSync(join(target, 'node_modules', 'yaml', 'package.json'), JSON.stringify({ version: '2.7.0', main: 'other.js' }))
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual(['node_modules/yaml/package.json is not as it was installed.'])
    rmSync(join(target, '.fieldbook-files'))
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([`${target} has no list of its files (.fieldbook-files), so whether each is as it was installed cannot be told.`])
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

describe('the routine check, by the files\' stats', () => {
  const VERSION = '0.2.2-rc.5'
  const yaml = (target: string): string => join(target, 'node_modules', 'yaml', 'package.json')
  const code = (target: string): string => join(target, 'node_modules', 'yaml', 'index.js')
  /** Rewrite a file in place to other contents of the same size, and set its times back as they were. */
  const rewriteKeepingTimes = (file: string): void => {
    const before = statSync(file)
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, text.replace('1', '2'))
    utimesSync(file, before.atime, before.mtime)
  }

  it('keeps the stats of every listed file beside the list, made for that list', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const stats = readFileSync(join(target, '.fieldbook-stats'), 'utf8').split('\n')
    expect(stats[0]).toMatch(/^fieldbook-stats 1 [0-9a-f]{64}$/)
    expect(stats).toContain(`${statSync(yaml(target), { bigint: true }).size} ${statSync(yaml(target), { bigint: true }).mtimeNs} ${statSync(yaml(target), { bigint: true }).ino} ${statSync(yaml(target), { bigint: true }).ctimeNs}  ./node_modules/yaml/package.json`)
    // Neither list is taken for a file npm did not install, and no file is read again.
    expect(await inspectDshInstall(target, pinDir, VERSION)).toEqual({ problems: [], how: { by: 'stats', readAgain: 0, files: 6 } })
  })

  it('finds a file gone, added or changed, as the full read does', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    writeFileSync(join(target, 'node_modules', 'yaml', 'extra.js'), 'x')
    expect(await checkDshInstall(target, pinDir, VERSION)).toEqual(['node_modules/yaml/extra.js was not part of the install.'])
    rmSync(join(target, 'node_modules', 'yaml', 'extra.js'))
    writeFileSync(yaml(target), JSON.stringify({ version: '2.7.0', main: 'other.js' }))
    expect(await checkDshInstall(target, pinDir, VERSION)).toEqual(['node_modules/yaml/package.json is not as it was installed.'])
    rmSync(join(target, 'node_modules', '@deepseek-ai', 'dsh', 'index.js'))
    expect(await checkDshInstall(target, pinDir, VERSION)).toEqual(['node_modules/@deepseek-ai/dsh/index.js is missing.', 'node_modules/yaml/package.json is not as it was installed.'])
  })

  it('reads again a file whose stats differ, and counts only a change of its contents; the stats then to keep anew', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    // Touched (a copy, a backup's restore): the same contents, other times.
    utimesSync(yaml(target), new Date(2001, 0, 1), new Date(2001, 0, 1))
    const found = await inspectDshInstall(target, pinDir, VERSION)
    expect(found.problems).toEqual([])
    expect(found.how).toEqual({ by: 'stats', readAgain: 1, files: 6 })
    expect(found.stats).toMatch(/^fieldbook-stats 1 /)
    expect(await writeDshStats(target, found.stats ?? '')).toBe(true)
    expect(await inspectDshInstall(target, pinDir, VERSION)).toEqual({ problems: [], how: { by: 'stats', readAgain: 0, files: 6 } })
  })

  it('off Windows, finds a rewrite of the same size whose times were set back, by its change time', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    await new Promise((resolve) => setTimeout(resolve, 20))
    rewriteKeepingTimes(code(target))
    expect(await checkDshInstall(target, pinDir, VERSION, 'linux')).toEqual(['node_modules/yaml/index.js is not as it was installed.'])
  })

  it('on Windows (no change time kept), misses that rewrite, as install-dsh.ts says; the deep check finds it', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    // A time a write can set back exactly (utimes takes no nanoseconds), then the stats as Windows keeps them.
    utimesSync(code(target), new Date(2001, 0, 1), new Date(2001, 0, 1))
    await writeDshStats(target, (await inspectDshInstall(target, pinDir, VERSION, { platform: 'win32', deep: true })).stats ?? '')
    expect(readFileSync(join(target, '.fieldbook-stats'), 'utf8')).toMatch(/ - {2}\.\/node_modules\/yaml\/package\.json\n/)
    rewriteKeepingTimes(code(target))
    expect(await checkDshInstall(target, pinDir, VERSION, 'win32')).toEqual([])
    expect(await checkDshInstall(target, pinDir, VERSION, 'win32', { deep: true })).toEqual(['node_modules/yaml/index.js is not as it was installed.'])
  })

  it('reads every file where the stats are missing (an install of an older Fieldbook) or are of another list', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const kept = readFileSync(join(target, '.fieldbook-stats'), 'utf8')
    rmSync(join(target, '.fieldbook-stats'))
    // Whole, and the stats to keep given back (setup and update write them).
    const old = await inspectDshInstall(target, pinDir, VERSION)
    expect(old).toEqual({ problems: [], stats: kept, how: { by: 'reading' } })
    // Given back, not written: only setup's step 2 and update write them (doctor, which checks the same way, never).
    expect(existsSync(join(target, '.fieldbook-stats'))).toBe(false)
    // Stats of another list count for nothing: a change they would not show is found by reading.
    writeFileSync(join(target, '.fieldbook-stats'), kept.replace(/^fieldbook-stats 1 [0-9a-f]{64}/, `fieldbook-stats 1 ${'0'.repeat(64)}`))
    rewriteKeepingTimes(code(target))
    expect(await checkDshInstall(target, pinDir, VERSION, 'win32')).toEqual(['node_modules/yaml/index.js is not as it was installed.'])
  })
})

describe("the install's folder, prepared before npm writes into it (Windows: the sandbox's read entry)", () => {
  it('is prepared while new and empty, before the pin files are copied in, and its time logged', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const seen: string[][] = []
    const output: string[] = []
    const target = await installDsh({ paths, pinDir, version: '0.2.2-rc.5', nodePath, env: { PATH: process.env['PATH'] }, onOutput: (line) => output.push(line), prepareFolder: async (folder) => {
      seen.push(readdirSync(folder))
      return { done: 'prepared' }
    } })
    expect(seen).toEqual([[]])
    expect(output.some((line) => /^prepared: \d+\.\d s$/.test(line))).toBe(true)
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
  })

  it('is made again, new and under another name, where the preparation says so: nothing it did is kept', async () => {
    fakeNpm(`require('node:fs').writeFileSync(require('node:path').join(process.cwd(), '..', 'npm-ran-in'), process.cwd())\n${NPM_THAT_INSTALLS}`)
    const output: string[] = []
    let prepared = ''
    const target = await installDsh({ paths, pinDir, version: '0.2.2-rc.5', nodePath, env: { PATH: process.env['PATH'] }, onOutput: (line) => output.push(line), prepareFolder: async (folder) => {
      prepared = folder
      writeFileSync(join(folder, 'left-by-the-preparation'), 'x')
      return { remake: 'it could not be checked' }
    } })
    // npm ran in a folder of a new name: anything still at work on the first one's name (a PowerShell past its time)
    // cannot reach it.
    const ranIn = readFileSync(join(paths.dshFolder, 'npm-ran-in'), 'utf8')
    expect(basename(ranIn)).not.toBe(basename(prepared))
    expect(realpathSync(paths.dshFolder)).toBe(realpathSync(join(ranIn, '..')))
    expect(ranIn).toMatch(/\.0\.2\.2-rc\.5\.partial-[0-9a-f]{12}$/)
    expect(existsSync(prepared)).toBe(false)
    expect(existsSync(join(target, 'left-by-the-preparation'))).toBe(false)
    expect(output).toContain("the install's folder made again: it could not be checked")
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
  })
})

describe('an install of the same version that is in use (Windows: a VS Code window has loaded its koffi)', () => {
  const inUse = (code: string): Error => Object.assign(new Error(`${code}: operation not permitted, rename`), { code })

  it('is not replaced: the error says what holds it and what to do, and the install there is left as it was', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const fresh = join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab')
    mkdirSync(fresh)
    const before = readdirSync(target).sort()
    const error = await replace(target, fresh, (from) => (from === target ? Promise.reject(inUse('EPERM')) : Promise.reject(new Error('not asked')))).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DshInstallError)
    expect((error as DshInstallError).message).toMatch(/is in use \(EPERM\), so the install there could not be replaced, and is as it was: a VS Code window with Fieldbook's extension loads a part of it \(koffi\), and the agent runs from it\.$/)
    expect((error as DshInstallError).inUseFix).toBe('Close every VS Code window and stop the agent (fieldbook agent stop), then run this again.')
    expect(readdirSync(target).sort()).toEqual(before)
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
  })

  it('puts the install that was there back where the new one could not take its place', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const fresh = join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab')
    mkdirSync(fresh)
    const { rename } = await import('node:fs/promises')
    const error = await replace(target, fresh, (from, to) => (from === fresh ? Promise.reject(inUse('EBUSY')) : rename(from, to))).catch((caught: unknown) => caught)
    expect((error as DshInstallError).inUseFix).toBeDefined()
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    expect(readdirSync(paths.dshFolder).sort()).toEqual(['.0.2.2-rc.5.partial-0123456789ab', '0.2.2-rc.5'])
  })

  it('is told before npm runs, by setting it aside and back; an install that is not there is no fault', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    await expect(checkReplaceable(target, () => Promise.reject(inUse('EPERM')))).rejects.toThrow(/is in use \(EPERM\)/)
    await checkReplaceable(target)
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    await checkReplaceable(join(paths.dshFolder, '9.9.9'))
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
  })

  it('tries the rename back again, and where it still fails names the folder the install is left in', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const { rename } = await import('node:fs/promises')
    let backs = 0
    // Set aside, then held for two tries of the rename back: the third puts it back.
    await checkReplaceable(target, (from, to) => (from === target ? rename(from, to) : ++backs <= 2 ? Promise.reject(inUse('EPERM')) : rename(from, to)), [1, 1, 1])
    expect(backs).toBe(3)
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    // Held for longer than the tries: the error names where it is, and the next run puts it back.
    const error = await checkReplaceable(target, (from, to) => (from === target ? rename(from, to) : Promise.reject(inUse('EPERM'))), [1, 1]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DshInstallError)
    expect((error as DshInstallError).message).toMatch(/^DeepSeek Harness's install was set aside as .*\.0\.2\.2-rc\.5\.old-[0-9a-f]{12} and could not be put back as .*0\.2\.2-rc\.5 \(EPERM\)/)
    expect(existsSync(target)).toBe(false)
    expect((await removeLeftovers(paths)).restored).toHaveLength(1)
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    // replace's own undo, the same way.
    const fresh = join(paths.dshFolder, '.0.2.2-rc.5.partial-0123456789ab')
    mkdirSync(fresh)
    const undo = await replace(target, fresh, (from, to) => (from === target ? rename(from, to) : Promise.reject(inUse('EBUSY'))), [1]).catch((caught: unknown) => caught)
    expect((undo as DshInstallError).message).toMatch(/could not be put back/)
  })

  it('says a folder it may not rename (EACCES) may be held or refused it, and what to do for either', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    const error = (await checkReplaceable(target, () => Promise.reject(inUse('EACCES'))).catch((caught: unknown) => caught)) as DshInstallError
    expect(error.message).toMatch(/could not be renamed \(EACCES\).*a program holds it .*or its permissions do not let you rename it\.$/)
    expect(error.inUseFix).toMatch(/check that you may rename that folder/)
  })

  it('on Windows, is looked for before npm runs: npm never starts, and nothing of the install is left', async () => {
    fakeNpm(NPM_THAT_INSTALLS)
    const target = await install()
    fakeNpm("require('node:fs').writeFileSync(require('node:path').join(process.cwd(), '..', 'npm-ran'), 'x')")
    const running = installDsh({ paths, pinDir, version: '0.2.2-rc.5', nodePath, env: { PATH: process.env['PATH'] }, onOutput: () => undefined, platform: 'win32', renameFolder: () => Promise.reject(inUse('EPERM')) })
    await expect(running).rejects.toThrow(/is in use \(EPERM\)/)
    expect(existsSync(join(paths.dshFolder, 'npm-ran'))).toBe(false)
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
  })
})
