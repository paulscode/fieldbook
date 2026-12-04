// A file read for the message while a command swaps a folder on its way for a link out of the folder, again and
// again (the agent's background job can do that): what was opened is checked where the kernel has it, so nothing of
// the outside file is ever read. From the adversarial review's read.mjs and swap.py.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { readForMessage } from '../../src/host/context/files.ts'

const root = mkdtempSync(join(tmpdir(), 'fieldbook-race-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Swaps `proj/a` between a folder of the project and a link to `outside`, as fast as it can, until killed. */
const SWAPPER = `
const { renameSync } = require('node:fs')
const { join } = require('node:path')
const proj = process.argv[1]
for (;;) {
  try {
    renameSync(join(proj, 'a'), join(proj, 'dir'))
    renameSync(join(proj, 'lnk'), join(proj, 'a'))
    renameSync(join(proj, 'a'), join(proj, 'lnk'))
    renameSync(join(proj, 'dir'), join(proj, 'a'))
  } catch {}
}
`

describe('a file of the folder, read while a folder on its way is swapped for a link out of it', () => {
  it('never reads the outside file', async () => {
    const proj = join(root, 'proj')
    const outside = join(root, 'outside')
    mkdirSync(join(proj, 'a', 'b'), { recursive: true })
    mkdirSync(join(outside, 'b'), { recursive: true })
    writeFileSync(join(proj, 'a', 'b', 'f.txt'), 'inside\n')
    writeFileSync(join(outside, 'b', 'f.txt'), 'SECRET outside\n')
    symlinkSync(outside, join(proj, 'lnk'))
    const swapper = spawn(process.execPath, ['-e', SWAPPER, proj], { stdio: 'ignore' })
    try {
      const kinds: Record<string, number> = {}
      let leaks = 0
      for (let attempt = 0; attempt < 4000; attempt += 1) {
        const read = await readForMessage(proj, 'a/b/f.txt')
        kinds[read.kind] = (kinds[read.kind] ?? 0) + 1
        if (read.kind === 'text' && read.text.includes('SECRET')) leaks += 1
      }
      expect(leaks).toBe(0)
      // The swap did happen while it read: some reads found the link, and were refused.
      expect(kinds['text'] ?? 0).toBeGreaterThan(0)
    } finally {
      swapper.kill('SIGKILL')
    }
  }, 120_000)
})
