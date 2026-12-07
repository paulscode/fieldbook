// Windows: what setup did to the person's Path, as an install of this version before install.json was written by
// --install-only noted it; still read, so that install.json and uninstall know it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fieldbookPaths } from '@fieldbook/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { readUserPathNote, userPathFile } from '../src/folders.ts'

let root = ''
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("the note of what setup did to the person's Path", () => {
  it('says added or created, as written, and nothing where there is none or it says something else', async () => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-user-path-'))
    const paths = fieldbookPaths({ FIELDBOOK_HOME: root })
    expect(await readUserPathNote(paths)).toBeUndefined()
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(userPathFile(paths), 'created\n')
    expect(await readUserPathNote(paths)).toBe('created')
    writeFileSync(userPathFile(paths), 'added\n')
    expect(await readUserPathNote(paths)).toBe('added')
    writeFileSync(userPathFile(paths), 'something\n')
    expect(await readUserPathNote(paths)).toBeUndefined()
  })
})
