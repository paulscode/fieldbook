// The sandbox check on macOS (seatbelt.ts): what it records and says, and that a sandbox-exec that runs commands but
// holds nothing back does not pass. Where macOS's sandbox-exec is there (the macOS CI job), the real one is tried too.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fieldbookPaths, SANDBOX_EXEC } from '@fieldbook/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkSeatbelt, describeSeatbelt, dshRunnerArguments, seatbeltRecordOf } from '../src/seatbelt.ts'

const REAL = process.platform === 'darwin' && existsSync(SANDBOX_EXEC)
// The macOS CI job sets FIELDBOOK_REQUIRE_SEATBELT: there, a skip would hide that nothing was tried.
if (process.env['FIELDBOOK_REQUIRE_SEATBELT'] === '1' && !REAL) throw new Error(`FIELDBOOK_REQUIRE_SEATBELT is set, and there is no ${SANDBOX_EXEC} on macOS here to try`)

let root = ''
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-seatbelt-check-'))
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('the sandbox check on macOS', () => {
  it("gives dsh's arguments for a project as dsh 0.2.2-rc.5 gives them", () => {
    expect(dshRunnerArguments('/p')).toEqual(['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', '/p', '/p'])
  })

  it('says sandbox-exec is missing, and records no script', async () => {
    const found = await checkSeatbelt({ paths: fieldbookPaths({ FIELDBOOK_HOME: join(root, 'missing') }), sandboxExec: join(root, 'no-such-program') })
    expect(found).toEqual({ kind: 'missing', sandboxExec: join(root, 'no-such-program'), unusable: {} })
    expect(describeSeatbelt(found)).toMatchObject({ ok: false, headline: `The sandbox cannot start: ${join(root, 'no-such-program')} is not on this Mac.` })
    expect(seatbeltRecordOf(found, 'why')).toEqual({ sandbox: null, sandboxProblem: { kind: 'refused', message: 'why' } })
    expect((await checkSeatbelt({ paths: fieldbookPaths({ FIELDBOOK_HOME: join(root, 'none') }), sandboxExec: null })).kind).toBe('missing')
  })

  it('does not pass a sandbox-exec that runs the command and holds nothing back: the canaries show it', async () => {
    // Runs whatever follows its "--", as it is.
    const fake = join(root, 'sandbox-exec')
    writeFileSync(fake, '#!/bin/sh\nwhile [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n')
    chmodSync(fake, 0o755)
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'open') })
    const found = await checkSeatbelt({ paths, sandboxExec: fake })
    expect(found.kind).toBe('script')
    for (const network of ['ask', 'allow', 'per-site', 'every-site'] as const) expect(found.unusable[network], network).toMatch(/could write outside its project folder: the profile is not enforced/)
    expect(describeSeatbelt(found)).toMatchObject({ ok: false, headline: expect.stringMatching(/^The sandbox cannot be used: macOS's sandbox did not hold Fieldbook's profile here/) })
    expect(seatbeltRecordOf(found, 'why')).toEqual({ sandbox: null, sandboxProblem: { kind: 'script', message: 'why' } })
    // The data folder it made for its canary, and the folders on the way, are gone again (a dry run writes nothing).
    expect(existsSync(join(root, 'open'))).toBe(false)
  })

  it('leaves a data folder that was there before, and what is in it, but its canary', async () => {
    const fake = join(root, 'sandbox-exec')
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'there') })
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'install.json'), '{}')
    await checkSeatbelt({ paths, sandboxExec: fake })
    expect(readdirSync(paths.dataDir)).toEqual(['install.json'])
  })

  it('records the script where it works, with the settings it failed with', () => {
    expect(seatbeltRecordOf({ kind: 'works', sandboxExec: SANDBOX_EXEC, unusable: {} }, 'x')).toEqual({ sandbox: { seatbelt: SANDBOX_EXEC }, sandboxProblem: undefined })
    expect(seatbeltRecordOf({ kind: 'works', sandboxExec: SANDBOX_EXEC, unusable: { 'per-site': 'no' } }, 'x')).toEqual({ sandbox: { seatbelt: SANDBOX_EXEC, unusable: { 'per-site': 'no' } }, sandboxProblem: undefined })
    const words = describeSeatbelt({ kind: 'works', sandboxExec: SANDBOX_EXEC, unusable: { 'per-site': 'no' } })
    expect(words.ok).toBe(true)
    expect(words.lines.join('\n')).toMatch(/cannot give commands Fieldbook's proxy \(no\)[\s\S]*deprecated/)
  })

  it.skipIf(!REAL)("finds macOS's sandbox enforced with Fieldbook's profile, in every setting", async () => {
    const found = await checkSeatbelt({ paths: fieldbookPaths({ FIELDBOOK_HOME: join(root, 'real') }) })
    expect(found).toEqual({ kind: 'works', sandboxExec: SANDBOX_EXEC, unusable: {} })
    expect(describeSeatbelt(found).ok).toBe(true)
  }, 120_000)
})
