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
    expect(await checkStartPatch(file, TEXT, (process.getuid?.() ?? 0) + 1)).toEqual([expect.objectContaining({ code: 'patch-copy', message: expect.stringContaining('belongs to another user') })])
  })
})
