import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkStartPatch, startPatchIn, writeStartPatch } from '../../src/agent/start-patch.ts'

let runDir = ''
beforeEach(async () => {
  runDir = await mkdtemp(join(tmpdir(), 'fieldbook-start-patch-'))
})
afterEach(async () => {
  await rm(runDir, { recursive: true, force: true })
})

const TEXT = '- id: timer\n  disabled: true\n'

describe("dsh's copy of the patch for a start", () => {
  it('is written in the runtime folder, mode 0600, and passes its check as written', async () => {
    const file = startPatchIn(runDir)
    expect(file).toBe(join(runDir, 'dsh.patch.yml'))
    await writeStartPatch(file, TEXT)
    await expect(checkStartPatch(file, TEXT)).resolves.toEqual([])
  })

  it('is refused when changed, opened up, replaced by a link, or gone', async () => {
    const file = startPatchIn(runDir)
    const codes = async (): Promise<string[]> =>
      (await checkStartPatch(file, TEXT)).map((finding) => `${finding.code}: ${finding.message.replace(`dsh's copy of the patch for this start, ${file}, `, '')}`)
    await writeStartPatch(file, `${TEXT}- id: session-title\n  config: {}\n`)
    expect(await codes()).toEqual([expect.stringMatching(/^patch-copy: is not what Fieldbook wrote for this start: it was changed\. dsh composes/)])
    await writeStartPatch(file, TEXT)
    await chmod(file, 0o644)
    expect(await codes()).toEqual([expect.stringContaining('has mode 0644, not 0600')])
    await rm(file)
    await writeFile(join(runDir, 'elsewhere.yml'), TEXT, { mode: 0o600 })
    await symlink(join(runDir, 'elsewhere.yml'), file)
    expect(await codes()).toEqual([expect.stringContaining('is not a plain file')])
    await rm(file)
    expect(await codes()).toEqual([expect.stringContaining('is missing')])
    // A named pipe: never read, so never waited on.
    execFileSync('mkfifo', ['-m', '600', file])
    expect(await codes()).toEqual([expect.stringContaining('is not a plain file')])
    await rm(file)
    await writeStartPatch(file, TEXT)
    expect(await checkStartPatch(file, TEXT, { uid: (process.getuid?.() ?? 0) + 1 })).toEqual([expect.objectContaining({ code: 'patch-copy', message: expect.stringContaining('belongs to another user') })])
  })

  it('on Windows, where mode bits mean nothing, says who may reach it was not checked, as a warning, and still checks the text', async () => {
    const file = startPatchIn(runDir)
    await writeStartPatch(file, TEXT)
    await chmod(file, 0o644)
    const windows = { platform: 'win32', uid: undefined } as const
    expect(await checkStartPatch(file, TEXT, windows)).toEqual([
      { code: 'access-not-checked', message: `dsh's copy of the patch for this start, ${file}, was not checked for who else may read or change it: Fieldbook checks that on Windows once DeepSeek Harness is installed.`, warning: true },
    ])
    expect(await checkStartPatch(file, `${TEXT}# more\n`, windows)).toEqual([expect.objectContaining({ code: 'patch-copy', message: expect.stringContaining('it was changed') })])
    // macOS is held to the owner and the mode, as Linux is.
    expect(await checkStartPatch(file, TEXT, { platform: 'darwin' })).toEqual([expect.objectContaining({ code: 'patch-copy', message: expect.stringContaining('has mode 0644, not 0600') })])
  })
})
