// "Forget this folder": the supervisor's windows-forget handler (src/windows/forget.ts) and the window's request to
// it, over the control socket: what it refuses, when it says not ready, and how it says what it did.
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { askControl, ControlServer } from '../src/agent/control.ts'
import { agentFiles } from '../src/agent/files.ts'
import { fieldbookPaths } from '../src/paths.ts'
import type { FieldbookPaths } from '../src/paths.ts'
import { ForgetError, forgetWindowsFolder, windowsForgetHandler } from '../src/windows/forget.ts'
import { WINDOWS_FORGET_REQUEST } from '../src/windows/project-access.ts'
import type { ForgetResult } from '../src/windows/project-access.ts'

let root = ''
let paths: FieldbookPaths
let server: ControlServer | undefined
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-forget-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: root })
  await mkdir(paths.runDir, { recursive: true, mode: 0o700 })
})
afterEach(async () => {
  await server?.close()
  server = undefined
  await rm(root, { recursive: true, force: true })
})

async function serve(access: { forgetUnlessRunning(folder: string): Promise<ForgetResult | 'busy'> } | undefined, hasWindowsSandbox = true): Promise<string[]> {
  const asked: string[] = []
  const files = agentFiles(paths)
  const listening = await ControlServer.listen(files.socket, files.socketLock, {
    [WINDOWS_FORGET_REQUEST]: windowsForgetHandler({
      access: () =>
        access === undefined
          ? undefined
          : {
              forgetUnlessRunning: async (folder) => {
                asked.push(folder)
                return access.forgetUnlessRunning(folder)
              },
            },
      hasWindowsSandbox: async () => hasWindowsSandbox,
    }),
  })
  if (listening === 'already-running') throw new Error('a supervisor already listens')
  server = listening
  return asked
}

describe('windows-forget', () => {
  it('refuses a folder not named by its full Windows path, and asks nothing', async () => {
    const asked = await serve({ forgetUnlessRunning: async () => ({ folders: [], failed: [] }) })
    const socket = agentFiles(paths).socket
    for (const folder of [undefined, '', 'project', '\\\\server\\share\\x'.slice(1), 'C:\\x\0y', 'C:\\'.padEnd(40_000, 'a')]) {
      expect(await askControl(socket, { type: WINDOWS_FORGET_REQUEST, folder }), String(folder).slice(0, 20)).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    }
    expect(asked).toEqual([])
  })

  it('says none only where there is no Windows sandbox; not ready where there is one and its record is not read', async () => {
    await serve(undefined, false)
    await expect(forgetWindowsFolder(paths, 'C:\\p')).resolves.toEqual({ kind: 'none' })
    await server?.close()
    await serve(undefined, true)
    await expect(forgetWindowsFolder(paths, 'C:\\p')).rejects.toMatchObject({ name: 'ForgetError', code: 'not-ready' })
  })

  it('says what was taken back, what could not be, nothing recorded, and busy', async () => {
    let next: ForgetResult | 'busy' = { folders: ['C:\\p'], failed: [] }
    const asked = await serve({ forgetUnlessRunning: async () => next })
    await expect(forgetWindowsFolder(paths, 'C:\\p\\app')).resolves.toEqual({ kind: 'forgotten', folders: ['C:\\p'] })
    expect(asked).toEqual(['C:\\p\\app'])
    next = { folders: ['C:\\p'], failed: ['C:\\p: the disk went away'] }
    await expect(forgetWindowsFolder(paths, 'C:\\p')).resolves.toEqual({ kind: 'incomplete', folders: ['C:\\p'], problems: ['C:\\p: the disk went away'] })
    next = { folders: [], failed: [] }
    await expect(forgetWindowsFolder(paths, 'C:\\p')).resolves.toEqual({ kind: 'none' })
    next = 'busy'
    const busy = await forgetWindowsFolder(paths, 'C:\\p').catch((error: unknown) => error)
    expect(busy).toBeInstanceOf(ForgetError)
    expect(busy).toMatchObject({ code: 'busy' })
  })

  it('says the agent is not running where nothing answers', async () => {
    await expect(forgetWindowsFolder(paths, 'C:\\p')).rejects.toMatchObject({ code: 'not-running' })
  })
})
