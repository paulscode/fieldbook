// One setup at a time in a home: the lock fieldbook setup and update hold for a whole run, as setup.sh takes it too.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setupLockFile, setupRunningMessage, takeSetupLock } from '../src/setup-lock.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-setup-lock-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('the setup lock', () => {
  const paths = () => ({ dataDir: root })
  const alive = (pids: number[]) => (pid: number) => pids.includes(pid)

  it('is taken by one run, refused to another while the first runs, and let go only by its holder', async () => {
    const first = await takeSetupLock(paths(), 100, alive([100, 200]))
    expect(first.held).toBe(true)
    expect(readFileSync(setupLockFile(paths()), 'utf8')).toBe('100\n')
    expect(await takeSetupLock(paths(), 200, alive([100, 200]))).toEqual({ held: false, holder: 100 })
    // Its own lock, handed over by setup.sh under the same process ID, is held already.
    expect((await takeSetupLock(paths(), 100, alive([100]))).held).toBe(true)
    if (first.held) await first.release()
    expect(existsSync(setupLockFile(paths()))).toBe(false)
    expect((await takeSetupLock(paths(), 200, alive([200]))).held).toBe(true)
  })

  it("takes over the lock of a run that is gone, and never lets go of another's", async () => {
    writeFileSync(setupLockFile(paths()), '300\n')
    const taken = await takeSetupLock(paths(), 400, alive([400]))
    expect(taken.held).toBe(true)
    expect(readFileSync(setupLockFile(paths()), 'utf8')).toBe('400\n')
    // A run whose lock was taken over lets go of nothing.
    writeFileSync(setupLockFile(paths()), '500\n')
    if (taken.held) await taken.release()
    expect(readFileSync(setupLockFile(paths()), 'utf8')).toBe('500\n')
    expect(existsSync(`${setupLockFile(paths())}.claim`)).toBe(false)
  })

  it("waits for another run's claim on a dead lock, and clears a claim whose holder is gone", async () => {
    writeFileSync(setupLockFile(paths()), '300\n')
    writeFileSync(`${setupLockFile(paths())}.claim`, '600\n')
    expect(await takeSetupLock(paths(), 400, alive([400, 600]))).toEqual({ held: false, holder: 600 })
    expect((await takeSetupLock(paths(), 400, alive([400]))).held).toBe(true)
    expect(setupRunningMessage(600)).toBe("Fieldbook's setup is running already (process 600), in another window or a terminal. Wait for it to end, then run setup again.")
  })
})
