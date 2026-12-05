// Fieldbook's leftover processes, as uninstall finds them: a real process of a home's Node running its core, found by
// /proc on Linux and by ps on macOS (CI's macos job runs this file).
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fieldbookPaths } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { processesIn } from '../src/processes.ts'

let root = ''
let child: ChildProcess | undefined
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-processes-')))
})
afterEach(() => {
  child?.kill('SIGKILL')
  child = undefined
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')("Fieldbook's leftover processes", () => {
  it(`finds the home's Node running its core, and no process of another home (${process.platform})`, async () => {
    // A home in a folder with a space in its name: ps shows the arguments joined by spaces.
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'my home') })
    const node = join(paths.nodeDir('24.22.3'), 'bin', 'node')
    const core = join(paths.dataDir, 'core', '0.1.0', 'fieldbook.js')
    mkdirSync(dirname(node), { recursive: true })
    mkdirSync(dirname(core), { recursive: true })
    symlinkSync(process.execPath, node)
    writeFileSync(core, 'setTimeout(() => {}, 60_000)\n')
    child = spawn(node, [core, 'agent', 'serve'], { stdio: 'ignore' })
    const other = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'other') })
    let found: Awaited<ReturnType<typeof processesIn>> = []
    for (let tries = 0; tries < 50 && !found.some((each) => each.pid === child?.pid); tries += 1) {
      await sleep(100)
      found = await processesIn(paths, process.platform)
    }
    expect(found.map((each) => each.pid)).toContain(child.pid)
    expect(found.find((each) => each.pid === child?.pid)?.command).toContain(core)
    expect((await processesIn(other, process.platform)).map((each) => each.pid)).not.toContain(child.pid)
  })
})
