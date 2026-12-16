// The panel's notes of commands of earlier generations on Windows (src/windows/older-commands.ts): the long poll, Stop,
// the setting's notices, and a window's watch.
import { describe, expect, it } from 'vitest'
import { WindowsCommandNotes, watchWindowsCommandNotes } from '../src/windows/older-commands.ts'
import type { WindowsCommandsState } from '../src/windows/older-commands.ts'
import { windowsOlderCommandsMessage, windowsStoppedCommandsMessage } from '../src/windows/wording.ts'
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
    expect(one).toMatch(/^A command the agent started in C:\\p before Fieldbook last renewed that folder's permissions is still running \(`npm run dev`\)\. Until it ends, it can still write files and folders you moved out of the folder after it started/)
    expect(one).toMatch(/end process 42 .* in Task Manager/)
    expect(windowsOlderCommandsMessage('C:\\p', [{}, {}, {}, {}])).toMatch(/^4 commands .* \(a command, a command, a command, and 1 more\)/)
    expect(windowsStoppedCommandsMessage('C:\\p', [{ command: 'npm run dev' }])).toMatch(/^Stopped 1 background command from an earlier session in C:\\p \(`npm run dev`\): it could still write files you moved out of the folder/)
  })
})
