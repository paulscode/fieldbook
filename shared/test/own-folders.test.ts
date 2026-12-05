import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentLog } from '../src/agent/log.ts'
import { writeFileAtomic } from '../src/atomic.ts'
import { writeToken } from '../src/credentials.ts'
import { forgetOwnFolders, makeOwnFolder, makeOwnFolderSync, openOwnFile, openOwnFileSync, OwnFolderError, writeOwnFile } from '../src/own-folders.ts'
import { fieldbookPaths } from '../src/paths.ts'
import type { FieldbookPaths } from '../src/paths.ts'
import { testFolder } from './test-folder.ts'

/** What every refusal ends with: it may have been the person, who then starts Fieldbook again. */
const WHAT_NOW = 'A command the agent ran may have made that change, or you may have: if it was you, start Fieldbook again'

describe("makeOwnFolder and openOwnFile: Fieldbook's folders and files, not through a link put there since", () => {
  let root = ''
  // A home folder with ~/.local/share and ~/.config, but no ~/.local/state yet, and a folder a command could write in.
  const home = (): string => join(root, 'home')
  const mine = (): string => join(home(), 'project')
  // Fieldbook's paths, noted now as a process notes them when it starts; then a moment, so that a link made after has
  // a later ctime even with the file system's coarse clock.
  async function started(): Promise<FieldbookPaths> {
    const paths = fieldbookPaths({ HOME: home() }, { isPrivateFolder: () => false })
    await sleep(30)
    return paths
  }
  beforeEach(() => {
    forgetOwnFolders()
    root = realpathSync(mkdtempSync(join(testFolder(), 'fieldbook-own-')))
    for (const folder of ['.local/share', '.config', 'project']) mkdirSync(join(home(), folder), { recursive: true })
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    forgetOwnFolders()
  })

  it('makes them, folders in them and files, where nothing has changed', async () => {
    const paths = await started()
    await makeOwnFolder(join(paths.stateDir, 'deeper'))
    makeOwnFolderSync(paths.cacheDir)
    await writeFileAtomic(paths.configJson, '{}\n', { mode: 0o600, dirMode: 0o700 })
    await writeOwnFile(join(paths.dataDir, 'a'), 'first\n')
    await writeOwnFile(join(paths.dataDir, 'a'), 'new\n')
    const handle = await openOwnFile(join(paths.dataDir, 'a'), 'append')
    await handle.writeFile('more\n')
    await handle.close()
    expect(existsSync(join(home(), '.local', 'state', 'fieldbook', 'deeper'))).toBe(true)
    expect(existsSync(join(home(), '.cache', 'fieldbook'))).toBe(true)
    expect(readFileSync(paths.configJson, 'utf8')).toBe('{}\n')
    expect(readFileSync(join(paths.dataDir, 'a'), 'utf8')).toBe('new\nmore\n')
  })

  it('makes none through a link put on the way since, nor writes a file there, and says which link and what to do', async () => {
    const paths = await started()
    // A command makes the missing ~/.local/state a link to a folder of its own.
    symlinkSync(mine(), join(home(), '.local', 'state'))
    const which = `${join(home(), '.local', 'state')} is a link to ${mine()}`
    await expect(makeOwnFolder(paths.stateDir)).rejects.toThrow(OwnFolderError)
    await expect(makeOwnFolder(paths.stateDir)).rejects.toThrow(which)
    await expect(makeOwnFolder(paths.stateDir)).rejects.toThrow(WHAT_NOW)
    expect(() => makeOwnFolderSync(join(paths.stateDir, 'logs'))).toThrow(which)
    await expect(writeFileAtomic(paths.agentLog, 'secret\n', { mode: 0o600 })).rejects.toThrow(which)
    expect(existsSync(join(mine(), 'fieldbook'))).toBe(false)
    // And the data folder's: the token is not written where the link leads.
    rmSync(join(home(), '.local', 'share'), { recursive: true })
    symlinkSync('../project', join(home(), '.local', 'share'))
    await expect(writeToken(paths.credentialsFile, 'lls_TESTTEST_0123456789')).rejects.toThrow(OwnFolderError)
    expect(existsSync(join(mine(), 'fieldbook'))).toBe(false)
  })

  it('makes none where a link is put at the folder itself, or in it, since', async () => {
    const paths = await started()
    symlinkSync(mine(), paths.configDir)
    await expect(writeFileAtomic(paths.configJson, '{}\n', { mode: 0o600 })).rejects.toThrow(`${paths.configDir} is a link to ${mine()}`)
    expect(existsSync(join(mine(), 'config.json'))).toBe(false)
    // In the data folder: nothing made where it leads either.
    mkdirSync(paths.dataDir, { recursive: true })
    symlinkSync(mine(), paths.dshHome)
    await expect(makeOwnFolder(join(paths.dshHome, 'profiles'))).rejects.toThrow(`${paths.dshHome} is a link to ${mine()}, made after this Fieldbook process started`)
    await expect(makeOwnFolder(join(paths.dshHome, 'profiles'))).rejects.toThrow(WHAT_NOW)
    expect(existsSync(join(mine(), 'profiles'))).toBe(false)
  })

  it("takes the links there when Fieldbook started as the person's, at any depth: a home, ~/.config, FIELDBOOK_HOME, dsh's home or the checkpoints on another disk", async () => {
    const elsewhere = join(root, 'other-disk')
    for (const folder of ['config', 'dsh-home', 'checkpoints']) mkdirSync(join(elsewhere, folder), { recursive: true })
    rmSync(join(home(), '.config'), { recursive: true })
    symlinkSync(join(elsewhere, 'config'), join(home(), '.config'))
    mkdirSync(join(home(), '.local', 'share', 'fieldbook'), { recursive: true })
    symlinkSync(join(elsewhere, 'dsh-home'), join(home(), '.local', 'share', 'fieldbook', 'dsh-home'))
    mkdirSync(join(home(), '.local', 'state', 'fieldbook'), { recursive: true })
    symlinkSync(join(elsewhere, 'checkpoints'), join(home(), '.local', 'state', 'fieldbook', 'checkpoints'))
    const linkedHome = join(root, 'linked-home')
    symlinkSync(home(), linkedHome)
    // The links' ctimes before the folders are noted, even with the file system's coarse clock.
    await sleep(30)
    const paths = fieldbookPaths({ HOME: linkedHome }, { isPrivateFolder: () => false })
    await writeFileAtomic(paths.configJson, '{}\n', { mode: 0o600 })
    await writeToken(paths.credentialsFile, 'lls_TESTTEST_0123456789')
    await makeOwnFolder(join(paths.stateDir, 'checkpoints', 'repo', 'info'))
    await writeOwnFile(join(paths.stateDir, 'checkpoints', 'repo', 'config'), '[core]\n')
    expect(readFileSync(join(elsewhere, 'config', 'fieldbook', 'config.json'), 'utf8')).toBe('{}\n')
    expect(existsSync(join(elsewhere, 'dsh-home', '.credentials.yaml'))).toBe(true)
    expect(readFileSync(join(elsewhere, 'checkpoints', 'repo', 'config'), 'utf8')).toBe('[core]\n')
    const linkedFieldbook = join(root, 'fb-link')
    mkdirSync(join(root, 'fb'))
    symlinkSync(join(root, 'fb'), linkedFieldbook)
    await makeOwnFolder(fieldbookPaths({ FIELDBOOK_HOME: linkedFieldbook }).dshHome)
    expect(existsSync(join(root, 'fb', 'data', 'dsh-home'))).toBe(true)
  })

  it("says how to go on after the person's own change while Fieldbook runs: a folder moved and linked back", async () => {
    const paths = await started()
    await makeOwnFolder(paths.stateDir)
    const moved = join(root, 'moved-state')
    expect(spawnSync('mv', [join(home(), '.local', 'state'), moved]).status).toBe(0)
    symlinkSync(moved, join(home(), '.local', 'state'))
    await expect(makeOwnFolder(join(paths.stateDir, 'logs'))).rejects.toThrow(`${paths.stateDir} now leads to ${join(moved, 'fieldbook')}`)
    await expect(makeOwnFolder(paths.stateDir)).rejects.toThrow('if it was you, start Fieldbook again (reload the VS Code window, or run the fieldbook command again) so that it takes it')
  })

  it('writes no file through a link at its own name, into a file with a second name, or into one that is not a plain file', async () => {
    const paths = await started()
    mkdirSync(paths.stateDir, { recursive: true })
    // A command made the state folder itself before Fieldbook did, with the log a link into the project.
    const leak = join(mine(), 'leak')
    symlinkSync(leak, paths.agentLog)
    expect(() => openOwnFileSync(paths.agentLog, 'append')).toThrow(`Fieldbook did not write ${paths.agentLog}: it is a link.`)
    await expect(openOwnFile(paths.agentLog, 'append')).rejects.toThrow(OwnFolderError)
    await expect(writeOwnFile(paths.agentLog, 'secret\n')).rejects.toThrow('it is a link')
    // The agent's own log goes on without it, and writes nothing there.
    new AgentLog(paths.agentLog).note('a line with a secret in it')
    expect(existsSync(leak)).toBe(false)
    // A second name of a file of the project's.
    rmSync(paths.agentLog)
    writeFileSync(leak, "the project's\n")
    linkSync(leak, paths.agentLog)
    await expect(writeOwnFile(paths.agentLog, 'secret\n')).rejects.toThrow('it has another name somewhere else (a hard link)')
    expect(readFileSync(leak, 'utf8')).toBe("the project's\n")
    // A folder, or a named pipe (which would keep a writer waiting): refused, not waited on.
    rmSync(paths.agentLog)
    mkdirSync(paths.agentLog)
    await expect(writeOwnFile(paths.agentLog, 'x')).rejects.toThrow()
    rmSync(paths.agentLog, { recursive: true })
    expect(spawnSync('mkfifo', [paths.agentLog]).status).toBe(0)
    await expect(writeOwnFile(paths.agentLog, 'x')).rejects.toThrow()
  })

  it("makes a folder in none of Fieldbook's as mkdir -p does", async () => {
    await started()
    symlinkSync(mine(), join(root, 'elsewhere'))
    await makeOwnFolder(join(root, 'elsewhere', 'a', 'b'))
    expect(existsSync(join(mine(), 'a', 'b'))).toBe(true)
  })
})
