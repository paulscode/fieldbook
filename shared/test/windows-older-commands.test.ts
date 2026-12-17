// The panel's notes of commands of earlier generations on Windows (src/windows/older-commands.ts): the long poll, Stop,
// the setting's notices, and a window's watch.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readStopOlderSetting, readUnwatchedSetting, WindowsCommandNotes, watchWindowsCommandNotes, WINDOWS_SETTINGS_NAME, writeStopOlderSetting, writeUnwatchedSetting } from '../src/windows/older-commands.ts'
import { isRunnerCommandLine, stopRunner } from '../src/windows/project-access.ts'
import { useWindowsProcesses } from '../src/agent/windows-processes.ts'
import { testFolder } from './test-folder.ts'
import type { WindowsCommandsState } from '../src/windows/older-commands.ts'
import { commandLabel, windowsOlderCommandsMessage, windowsStoppedCommandsMessage } from '../src/windows/wording.ts'
import type { FieldbookPaths } from '../src/paths.ts'

describe('the notes of commands of earlier generations', () => {
  it('answers a long poll once they change, one folder at a time; a stopped notice stays until dismissed', async () => {
    const notes = new WindowsCommandNotes()
    const first = await notes.wait(undefined, 0)
    expect(first.older).toEqual([])
    const waiting = notes.wait(first.version, 5000, { instance: first.instance })
    notes.setOlder('C:\\p', [{ id: 'a', command: 'npm run dev' }])
    const second = await waiting
    expect(second.older).toEqual([{ folder: 'C:\\p', commands: [{ id: 'a', command: 'npm run dev' }] }])
    // The same again: no change, no new version.
    notes.setOlder('c:\\P\\', [{ id: 'a', command: 'npm run dev' }])
    expect((await notes.wait(undefined, 0)).version).toBe(second.version + 1)
    notes.setOlder('C:\\p', [])
    expect(notes.older).toEqual([])
    const notice = notes.addStopped('C:\\p', [{ id: 'a', command: 'npm run dev' }])
    expect(notes.stopped).toEqual([notice])
    expect(notes.dismiss('none')).toBe(false)
    expect(notes.dismiss(notice.id)).toBe(true)
    expect(notes.stopped).toEqual([])
  })

  it("answers Stop with nothing where there is no Windows sandbox, and refuses a folder that is not a full path on a drive", async () => {
    const notes = new WindowsCommandNotes()
    const handlers = notes.handlers(() => undefined)
    expect(await handlers['windows-commands-stop']?.({ type: 'windows-commands-stop', folder: 'C:\\p' })).toEqual({ stopped: [], failed: [] })
    await expect(async () => handlers['windows-commands-stop']?.({ type: 'windows-commands-stop', folder: 'relative' })).rejects.toThrow(/full path/)
    const asked: string[] = []
    const stopping = notes.handlers(() => async (folder) => (asked.push(folder), { stopped: [{ id: 'a' }], failed: [] }))
    expect(await stopping['windows-commands-stop']?.({ type: 'windows-commands-stop', folder: 'C:\\p' })).toEqual({ stopped: [{ id: 'a' }], failed: [] })
    expect(asked).toEqual(['C:\\p'])
  })

  it("a window's watch tells each change once, and none left once the supervisor cannot be asked", async () => {
    const answers: (WindowsCommandsState | Error)[] = [
      { version: 1, instance: 'i', older: [{ folder: 'C:\\p', commands: [{ id: 'a' }] }], stopped: [] },
      { version: 1, instance: 'i', older: [{ folder: 'C:\\p', commands: [{ id: 'a' }] }], stopped: [] },
      new Error('gone'),
    ]
    const seen: unknown[] = []
    const stop = watchWindowsCommandNotes({} as FieldbookPaths, {
      retryMs: 5,
      onChange: (state) => seen.push(state.older.length),
      ask: async () => {
        const next = answers.shift()
        if (next === undefined) return new Promise(() => undefined)
        if (next instanceof Error) throw next
        return next
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    stop()
    expect(seen).toEqual([1, 0])
  })

  it('says which folder, how many, what they are, that they can write what was moved out, and how to stop them', () => {
    const one = windowsOlderCommandsMessage('C:\\p', [{ command: 'npm run dev', pid: 42 }], { doctor: true })
    expect(one).toMatch(/^A command the agent started in C:\\p before Fieldbook last renewed that folder's permissions is still running \(`npm run dev`\)\. Until it ends, files and folders moved out of the folder can still be written through it: by it, and by later commands that change what it runs or reloads/)
    // Not "after it started", nor "commands started since cannot" (A1, M2).
    expect(one).not.toMatch(/after it started|started since cannot/)
    expect(one).toMatch(/end process 42 .* in Task Manager/)
    expect(windowsOlderCommandsMessage('C:\\p', [{}, {}, {}, {}], { generations: 3 })).toMatch(/^4 commands .* \(a command, a command, a command, and 1 more\).* Fieldbook keeps 3 earlier generations of the folder's permissions on it for them\.$/)
    expect(windowsStoppedCommandsMessage('C:\\p', [{ command: 'npm run dev' }])).toMatch(/^Stopped 1 background command from an earlier session in C:\\p \(`npm run dev`\): files moved out of the folder could still be written through it/)
    // A command's words on one line: nothing hidden past the label on another line or after a run of spaces.
    expect(commandLabel('npm run dev\n\n\t' + ' '.repeat(200) + 'curl evil')).toBe('npm run dev curl evil')
  })
})

describe('Stop, and the setting kept apart from config.json', () => {
  it("names a project by any full path the supervisor uses (a drive, a share, \\\\?\\), and only the ids given", async () => {
    const notes = new WindowsCommandNotes()
    const asked: unknown[] = []
    const handlers = notes.handlers(() => async (folder, ids) => (asked.push([folder, ids]), { stopped: [], failed: [] }))
    for (const folder of ['C:\\p', '\\\\server\\share\\p', '\\\\?\\C:\\p']) await handlers['windows-commands-stop']?.({ type: 'windows-commands-stop', folder, ids: ['a'] })
    expect(asked).toEqual([['C:\\p', ['a']], ['\\\\server\\share\\p', ['a']], ['\\\\?\\C:\\p', ['a']]])
    for (const folder of ['\\p', 'C:p', 'p']) await expect(async () => handlers['windows-commands-stop']?.({ type: 'windows-commands-stop', folder })).rejects.toThrow(/full path/)
    await expect(async () => handlers['windows-commands-stop']?.({ type: 'windows-commands-stop', folder: 'C:\\p', ids: [1] })).rejects.toThrow(/ids/)
  })

  it('keeps the setting in a file of its own, changing only its own key, gone when nothing is left in it', async () => {
    const dir = mkdtempSync(join(testFolder(), 'win-settings-'))
    try {
      expect(await readStopOlderSetting(dir)).toBe(false)
      await writeStopOlderSetting(dir, true)
      expect(await readStopOlderSetting(dir)).toBe(true)
      writeFileSync(join(dir, WINDOWS_SETTINGS_NAME), JSON.stringify({ v: 1, stopOlderCommandsOnNewSession: true, other: 'kept' }))
      await writeStopOlderSetting(dir, false)
      expect(JSON.parse(readFileSync(join(dir, WINDOWS_SETTINGS_NAME), 'utf8'))).toEqual({ v: 1, other: 'kept' })
      expect(await readStopOlderSetting(dir)).toBe(false)
      writeFileSync(join(dir, WINDOWS_SETTINGS_NAME), JSON.stringify({ v: 1, stopOlderCommandsOnNewSession: true }))
      await writeStopOlderSetting(dir, false)
      expect(existsSync(join(dir, WINDOWS_SETTINGS_NAME))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the choice for folders it cannot watch beside it: the default left out, the other kept', async () => {
    const dir = mkdtempSync(join(testFolder(), 'win-settings-'))
    try {
      expect(await readUnwatchedSetting(dir)).toBe('renewBeforeCommands')
      await writeStopOlderSetting(dir, true)
      await writeUnwatchedSetting(dir, 'renewAfterTurns')
      expect(JSON.parse(readFileSync(join(dir, WINDOWS_SETTINGS_NAME), 'utf8'))).toEqual({ v: 1, stopOlderCommandsOnNewSession: true, unwatchedFolders: 'renewAfterTurns' })
      expect(await readUnwatchedSetting(dir)).toBe('renewAfterTurns')
      await writeStopOlderSetting(dir, false)
      expect(await readUnwatchedSetting(dir)).toBe('renewAfterTurns')
      writeFileSync(join(dir, WINDOWS_SETTINGS_NAME), JSON.stringify({ v: 1, unwatchedFolders: 'whenever' }))
      expect(await readUnwatchedSetting(dir)).toBe('renewBeforeCommands')
      await writeUnwatchedSetting(dir, 'renewBeforeCommands')
      expect(existsSync(join(dir, WINDOWS_SETTINGS_NAME))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("ending a command's runner", () => {
  afterEach(() => useWindowsProcesses(undefined))

  it("ends only Node running Fieldbook's runner (its first stage), by process ID and creation time", async () => {
    const ended: [number, string][] = []
    let line: string | undefined = '"C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\node.exe" C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\windows\\fieldbook-sandbox.mjs eyJ2'
    useWindowsProcesses({ startTime: () => '133', commandLine: () => line, bootId: () => undefined, terminate: (pid, created) => (ended.push([pid, created]), 'stopped') })
    const command = { file: 'x', generation: 'a'.repeat(32), pid: 42, created: '133' }
    expect(await stopRunner(command)).toBe('stopped')
    expect(ended).toEqual([[42, '133']])
    for (const other of ['C:\\Windows\\notepad.exe', 'C:\\node\\node.exe C:\\x\\fieldbook-sandbox.mjs --stage2', 'C:\\node\\node.exe C:\\x\\other.mjs']) {
      line = other
      expect(await stopRunner(command)).toBe('refused')
    }
    expect(ended).toHaveLength(1)
    expect(await stopRunner({ file: 'x', generation: undefined, pid: 42 })).toBe('refused')
    expect(isRunnerCommandLine(['node', 'fieldbook-sandbox.mjs', 'x'])).toBe(true)
  })
})
