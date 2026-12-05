// One setup at a time in a home: the lock fieldbook setup and update hold for a whole run, as setup.sh takes it too.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LockPathError, PROC, selfHolder, setupLockFile, setupRunningMessage, startFromPs, takeSetupLock } from '../src/setup-lock.ts'
import type { LockHolder, ProcessProbe } from '../src/setup-lock.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-setup-lock-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Processes that run, by ID, each with its start time. */
function probe(running: Record<number, string>): ProcessProbe {
  return { exists: (pid) => pid in running, startOf: (pid) => running[pid] }
}
const at = (pid: number, start = `${pid}0`): LockHolder => ({ pid, start })

describe('the setup lock', () => {
  const paths = () => ({ dataDir: root })
  const file = () => setupLockFile(paths())

  it('is taken by one run, with its start time, refused to another while the first runs, and let go only by its holder', async () => {
    const running = probe({ 100: '1000', 200: '2000' })
    const first = await takeSetupLock(paths(), at(100), running)
    expect(first.held).toBe(true)
    expect(readFileSync(file(), 'utf8')).toBe('100 1000\n')
    expect(await takeSetupLock(paths(), at(200), running)).toEqual({ held: false, holder: 100 })
    // Its own lock, handed over by setup.sh to the same process, is held already.
    expect((await takeSetupLock(paths(), at(100), running)).held).toBe(true)
    if (first.held) await first.release()
    expect(existsSync(file())).toBe(false)
    expect((await takeSetupLock(paths(), at(200), running)).held).toBe(true)
  })

  it("takes over the lock of a run that is gone, or whose process ID another process has since, and never lets go of another's", async () => {
    writeFileSync(file(), '300 3000\n')
    // 300 runs, but started at another time: not the holder.
    const taken = await takeSetupLock(paths(), at(400), probe({ 300: '9999', 400: '4000' }))
    expect(taken.held).toBe(true)
    expect(readFileSync(file(), 'utf8')).toBe('400 4000\n')
    writeFileSync(file(), '500 5000\n')
    if (taken.held) {
      await taken.release()
      taken.releaseNow()
    }
    expect(readFileSync(file(), 'utf8')).toBe('500 5000\n')
    expect(existsSync(`${file()}.claim`)).toBe(false)
    // A lock of the process ID alone (an older setup.sh's) counts while that process runs.
    writeFileSync(file(), '600\n')
    expect(await takeSetupLock(paths(), at(700), probe({ 600: '6000', 700: '7000' }))).toEqual({ held: false, holder: 600 })
  })

  it("waits for another run's claim on a dead lock, and clears a claim whose holder is gone", async () => {
    writeFileSync(file(), '300 3000\n')
    writeFileSync(`${file()}.claim`, '600 6000\n')
    expect(await takeSetupLock(paths(), at(400), probe({ 400: '4000', 600: '6000' }))).toEqual({ held: false, holder: 600 })
    expect((await takeSetupLock(paths(), at(400), probe({ 400: '4000' }))).held).toBe(true)
    expect(setupRunningMessage(600, paths())).toBe(`Fieldbook's setup is running already (process 600), in another window or a terminal. Wait for it to end, then run setup again. If no setup is running (one was stopped by force, and another program has its process ID now), remove ${file()}, then run setup again.`)
  })

  it("reads when a process started from ps where there is no /proc (macOS), as YYYYMMDDHHMMSS, as setup.sh writes it", () => {
    expect(startFromPs('Sat Dec  5 21:27:18 2026\n')).toBe('20261205212718')
    expect(startFromPs('Mon Nov 30 09:05:00 2026')).toBe('20261130090500')
    for (const said of [undefined, '', 'Sat Dec 5 2026', 'Sat Dez  5 21:27:18 2026', 'Sat Dec  5 21:27 2026', 'Sat Dec 123 21:27:18 2026', 'Sat Dec  5 21:27:18 26']) expect(startFromPs(said), String(said)).toBeUndefined()
  })

  it('refuses a lock path that is a link or a folder, and writes nothing through it', async () => {
    const target = join(root, 'elsewhere')
    symlinkSync(target, file())
    await expect(takeSetupLock(paths(), at(100), probe({ 100: '1000' }))).rejects.toBeInstanceOf(LockPathError)
    expect(existsSync(target)).toBe(false)
    rmSync(file())
    mkdirSync(file())
    await expect(takeSetupLock(paths(), at(100), probe({ 100: '1000' }))).rejects.toThrow(/is not a plain file/)
  })

  it('lets go at once for a stop signal, only of its own lock', async () => {
    const lock = await takeSetupLock(paths(), selfHolder(), PROC)
    expect(readFileSync(file(), 'utf8')).toMatch(new RegExp(`^${process.pid} \\d+\\n$`))
    if (lock.held) lock.releaseNow()
    expect(existsSync(file())).toBe(false)
    // Another process's process, as /proc has it: there (this test's own parent, say), whoever's it is.
    expect(PROC.exists(1)).toBe(true)
  })
})
