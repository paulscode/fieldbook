import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFileAtomic } from '../src/atomic.ts'
import { writeToken } from '../src/credentials.ts'
import { forgetOwnFolders, makeOwnFolder, makeOwnFolderSync, OwnFolderError } from '../src/own-folders.ts'
import { fieldbookPaths } from '../src/paths.ts'
import { testFolder } from './test-folder.ts'

describe("makeOwnFolder: Fieldbook's folders made only where they were when Fieldbook started", () => {
  let root = ''
  // A home folder with ~/.local and ~/.config, but no ~/.local/state yet, and a folder a command could write in.
  const home = (): string => join(root, 'home')
  const mine = (): string => join(home(), 'project')
  beforeEach(() => {
    forgetOwnFolders()
    root = realpathSync(mkdtempSync(join(testFolder(), 'fieldbook-own-')))
    for (const folder of ['.local/share', '.config', 'project']) mkdirSync(join(home(), folder), { recursive: true })
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    forgetOwnFolders()
  })

  it('makes them, and folders in them, where nothing has changed', async () => {
    const paths = fieldbookPaths({ HOME: home() }, { isPrivateFolder: () => false })
    await makeOwnFolder(join(paths.stateDir, 'deeper'))
    makeOwnFolderSync(paths.cacheDir)
    await writeFileAtomic(paths.configJson, '{}\n', { mode: 0o600, dirMode: 0o700 })
    expect(existsSync(join(home(), '.local', 'state', 'fieldbook', 'deeper'))).toBe(true)
    expect(existsSync(join(home(), '.cache', 'fieldbook'))).toBe(true)
    expect(readFileSync(join(home(), '.config', 'fieldbook', 'config.json'), 'utf8')).toBe('{}\n')
  })

  it('makes none through a link put on the way since, nor writes a file there, and says which link', async () => {
    const paths = fieldbookPaths({ HOME: home() }, { isPrivateFolder: () => false })
    // A command makes the missing ~/.local/state a link to a folder of its own.
    symlinkSync(mine(), join(home(), '.local', 'state'))
    const message = `${join(home(), '.local', 'state')} is a link to ${mine()}, which it did not when Fieldbook started`
    await expect(makeOwnFolder(paths.stateDir)).rejects.toThrow(OwnFolderError)
    await expect(makeOwnFolder(paths.stateDir)).rejects.toThrow(message)
    expect(() => makeOwnFolderSync(join(paths.stateDir, 'logs'))).toThrow(message)
    await expect(writeFileAtomic(paths.agentLog, 'secret\n', { mode: 0o600 })).rejects.toThrow(message)
    expect(existsSync(join(mine(), 'fieldbook'))).toBe(false)
    // And the data folder's: the token is not written where the link leads.
    rmSync(join(home(), '.local', 'share'), { recursive: true })
    symlinkSync('../project', join(home(), '.local', 'share'))
    await expect(writeToken(paths.credentialsFile, 'lls_TESTTEST_0123456789')).rejects.toThrow(OwnFolderError)
    expect(existsSync(join(mine(), 'fieldbook'))).toBe(false)
  })

  it('makes none where a link is put at the folder itself, or in it', async () => {
    const paths = fieldbookPaths({ HOME: home() }, { isPrivateFolder: () => false })
    symlinkSync(mine(), paths.configDir)
    await expect(writeFileAtomic(paths.configJson, '{}\n', { mode: 0o600 })).rejects.toThrow(`${paths.configDir} is a link to ${mine()}`)
    expect(existsSync(join(mine(), 'config.json'))).toBe(false)
    // In the data folder: nothing made where it leads either.
    mkdirSync(paths.dataDir, { recursive: true })
    symlinkSync(mine(), paths.dshHome)
    await expect(makeOwnFolder(join(paths.dshHome, 'profiles'))).rejects.toThrow(`${paths.dshHome} is a link to ${mine()}`)
    expect(existsSync(join(mine(), 'profiles'))).toBe(false)
  })

  it('takes the links that were there when Fieldbook started as they are: a home, a ~/.config or a FIELDBOOK_HOME reached through one', async () => {
    const real = join(root, 'real-config')
    mkdirSync(real)
    rmSync(join(home(), '.config'), { recursive: true })
    symlinkSync(real, join(home(), '.config'))
    const linkedHome = join(root, 'linked-home')
    symlinkSync(home(), linkedHome)
    const paths = fieldbookPaths({ HOME: linkedHome }, { isPrivateFolder: () => false })
    await writeFileAtomic(paths.configJson, '{}\n', { mode: 0o600 })
    expect(readFileSync(join(real, 'fieldbook', 'config.json'), 'utf8')).toBe('{}\n')
    const linkedFieldbook = join(root, 'fb-link')
    mkdirSync(join(root, 'fb'))
    symlinkSync(join(root, 'fb'), linkedFieldbook)
    await makeOwnFolder(fieldbookPaths({ FIELDBOOK_HOME: linkedFieldbook }).dshHome)
    expect(existsSync(join(root, 'fb', 'data', 'dsh-home'))).toBe(true)
  })

  it("makes a folder in none of Fieldbook's as mkdir -p does", async () => {
    fieldbookPaths({ HOME: home() }, { isPrivateFolder: () => false })
    symlinkSync(mine(), join(root, 'elsewhere'))
    await makeOwnFolder(join(root, 'elsewhere', 'a', 'b'))
    expect(existsSync(join(mine(), 'a', 'b'))).toBe(true)
  })
})
