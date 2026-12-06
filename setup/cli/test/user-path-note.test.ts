// Windows: what setup did to the person's Path, noted where install.json is not there yet (the extension's first run
// installs with --install-only before it connects), so that install.json and uninstall still know it.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fieldbookPaths } from '@fieldbook/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { readUserPathNote, userPathFile, writeUserPathNote } from '../src/folders.ts'

let root = ''
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("the note of what setup did to the person's Path", () => {
  it('says added or created, as written, and nothing where there is none or it says something else', async () => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-user-path-'))
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root })
    expect(await readUserPathNote(paths)).toBeUndefined()
    await writeUserPathNote(paths, 'created')
    expect(await readUserPathNote(paths)).toBe('created')
    await writeUserPathNote(paths, 'added')
    expect(await readUserPathNote(paths)).toBe('added')
    writeFileSync(userPathFile(paths), 'something\n')
    expect(await readUserPathNote(paths)).toBeUndefined()
  })
})
