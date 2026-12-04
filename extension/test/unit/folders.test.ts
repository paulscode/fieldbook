// Workspaces of several folders (PLAN §6, multi-root): the folder a new session starts in is chosen, each session
// keeps its own, and nothing attached for one folder is offered or sent with a session of another.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HostEnvironment } from '../../src/host/host.ts'
import { harness, until } from './host-harness.ts'

let root = ''
let a = ''
let b = ''
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-roots-'))
  a = join(root, 'app')
  b = join(root, 'docs')
  for (const folder of [a, b]) await mkdir(folder, { recursive: true })
  await writeFile(join(a, 'main.ts'), 'export const app = 1\n')
  await writeFile(join(b, 'main.ts'), 'secret of another folder\n')
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const several = (path: string): ReturnType<HostEnvironment['folder']> => ({ kind: 'ok', path, several: true, roots: [a, b] })

describe('several folders', () => {
  it('names the workspace\'s folders, starts a new session in the one chosen, and opens none of its old sessions then', async () => {
    const h = harness({ folder: a })
    h.folder = several(a)
    const old = h.backend.addSession({ cwd: b, title: 'Docs work', updatedAt: 10 })
    await h.host.start()
    expect(h.host.state.folder).toEqual({ path: a, name: 'app', several: true, roots: [{ path: a, name: 'app' }, { path: b, name: 'docs' }] })
    await h.host.send('In app.', [])
    const inA = h.host.state.conversation?.sessionId
    await h.host.handle({ type: 'newSessionIn', path: b })
    await until(() => h.host.state.folder?.path === b && h.host.state.conversation === undefined, 'the move to docs')
    expect(h.host.state.conversation).toBeUndefined()
    await h.host.send('In docs.', [])
    await until(() => h.host.state.conversation !== undefined && h.host.state.conversation.sessionId !== old, 'the new session')
    expect(h.backend.created.map((made) => made.cwd)).toEqual([a, b])
    // The first session kept its folder, and goes on in the agent.
    expect(h.backend.prompts.map((prompt) => prompt.sessionId)).toEqual([inA, h.host.state.conversation?.sessionId])
    await h.host.dispose()
  })

  it('takes only a folder of the workspace', async () => {
    const h = harness({ folder: a })
    h.folder = several(a)
    await h.host.start()
    await h.host.handle({ type: 'newSessionIn', path: '/etc' })
    expect(h.host.state.folder?.path).toBe(a)
    expect(h.warnings.at(-1)).toContain('not one of the workspace')
    await h.host.dispose()
  })

  it('opens a session of another folder of the workspace in this window, moving there', async () => {
    const h = harness({ folder: a })
    h.folder = several(a)
    const docs = h.backend.addSession({ cwd: b, title: 'Docs work', updatedAt: 10 })
    await h.host.start()
    await h.host.handle({ type: 'openSession', id: docs })
    await until(() => h.host.state.conversation?.sessionId === docs, 'the session of docs')
    expect(h.host.state.folder?.path).toBe(b)
    expect(h.dialogs).toEqual([])
    await h.host.dispose()
  })

  it('never offers or sends what was attached for one folder with a session of another', async () => {
    const h = harness({ folder: a })
    h.folder = several(a)
    await h.host.start()
    await h.host.attachFile(join(a, 'main.ts'))
    const attached = h.host.state.composer.offered
    expect(attached).toEqual([{ kind: 'file', path: 'main.ts' }])
    // A file of the other folder cannot be attached here.
    await h.host.attachFile(join(b, 'main.ts'))
    expect(h.host.state.composer.offered).toEqual(attached)
    await h.host.handle({ type: 'newSessionIn', path: b })
    await until(() => h.host.state.folder?.path === b, 'the move')
    expect(h.host.state.composer.offered).toEqual([])
    // The page still sends app's chip: the same name in docs is not sent.
    await h.host.send('Read it.', attached)
    expect(h.backend.prompts.at(-1)?.parts).toEqual([{ type: 'text', text: 'Read it.' }])
    expect(JSON.stringify(h.backend.prompts)).not.toContain('secret of another folder')
    // Back in app, what was attached there is still offered for it.
    await h.host.handle({ type: 'newSessionIn', path: a })
    await until(() => h.host.state.folder?.path === a, 'back')
    expect(h.host.state.composer.offered).toEqual(attached)
    await h.host.dispose()
  })

  it('says so when no folder is open', async () => {
    const h = harness()
    h.folder = { kind: 'none' }
    await h.host.start()
    expect(h.host.state.blocker).toMatchObject({ kind: 'no-folder', title: expect.stringContaining('Open a folder') })
    await h.host.dispose()
  })
})
