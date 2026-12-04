import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentError, findOrStartAgent } from '../../src/agent/client.ts'
import { clearStoppedOnPurpose, markStoppedOnPurpose, readStoppedOnPurpose, stoppedOnPurposePath } from '../../src/agent/stopped.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'

describe('the agent stopped on purpose', () => {
  let root: string
  let paths: FieldbookPaths

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fb-stopped-'))
    paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'home'), HOME: root })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('is a small file in the runtime folder, only the person can read, until it is cleared', async () => {
    expect(await readStoppedOnPurpose(paths)).toBeUndefined()
    await markStoppedOnPurpose(paths, 'fieldbook agent stop', 1_800_000_000_000)
    expect(stoppedOnPurposePath(paths).startsWith(paths.runDir)).toBe(true)
    expect(await readStoppedOnPurpose(paths)).toEqual({ at: 1_800_000_000_000, by: 'fieldbook agent stop' })
    expect((await stat(stoppedOnPurposePath(paths))).mode & 0o777).toBe(0o600)
    await clearStoppedOnPurpose(paths)
    expect(await readStoppedOnPurpose(paths)).toBeUndefined()
    await clearStoppedOnPurpose(paths)
  })

  it('is never left through a link in place of the runtime folder', async () => {
    const elsewhere = join(root, 'elsewhere')
    await mkdir(elsewhere, { mode: 0o700 })
    await mkdir(join(paths.runDir, '..'), { recursive: true })
    await symlink(elsewhere, paths.runDir)
    await expect(markStoppedOnPurpose(paths, 'fieldbook agent stop')).rejects.toMatchObject({ name: 'RunFolderError' })
    await expect(stat(join(elsewhere, 'stopped-on-purpose.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('still says stopped when the file cannot be read as it should be', async () => {
    await markStoppedOnPurpose(paths, 'x')
    await writeFile(stoppedOnPurposePath(paths), 'not json')
    expect(await readStoppedOnPurpose(paths)).toEqual({ at: 0, by: 'Fieldbook' })
  })

  it('keeps a client that respects it from starting the agent, and says why', async () => {
    await markStoppedOnPurpose(paths, 'fieldbook agent stop')
    const started = findOrStartAgent(paths, { supervisor: { command: '/nonexistent/fieldbook', args: ['agent', 'serve'] }, client: 'vscode', respectStop: true, timeoutMs: 2000 })
    await expect(started).rejects.toMatchObject({ code: 'stopped', message: 'The agent was stopped (fieldbook agent stop), and Fieldbook does not start it again by itself.' })
    await expect(started).rejects.toBeInstanceOf(AgentError)
  })
})
