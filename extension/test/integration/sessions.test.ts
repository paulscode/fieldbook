// The sessions list's contract, against the pinned dsh and Outcrop's dev stack: the list, and what is done to a
// session (rename, search, branch, archive, delete, its whole history), through the gateway adapter; then end to end
// through the host. Skipped without the integration variables (test/README.md).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@fieldbook/shared'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import { emptyProjection, projectAll } from '../../src/host/sessions/projector.ts'
import { items, of, useAgent, useHost } from './agent-suite.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('the sessions list, against the pinned dsh and the dev stack', () => {
  const agent = useAgent(settings)

  it('claims branches, search, archive and delete, which these tests show', () => {
    expect(agent.backend.capabilities).toMatchObject({ fork: true, search: true, archive: true, deleteSessions: true })
  })

  it('lists, renames, finds, branches, archives, restores and deletes a session, and reads its whole history', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: 'Tell me about zebras.' }])
    await agent.turnEnds(session)
    await session.handle.prompt([{ type: 'text', text: 'And about okapis.' }])
    const before = await agent.turnEnds(session, 2)
    const id = session.handle.sessionId
    const listed = (await agent.backend.listSessions({ cwd: agent.home.project })).find((summary) => summary.sessionId === id)
    expect(listed).toMatchObject({ running: false, blank: false, title: 'Tell me about zebras.' })

    expect(await agent.backend.renameSession(id, '  Zebras and okapis  ')).toBe('Zebras and okapis')
    expect((await agent.backend.listSessions()).find((summary) => summary.sessionId === id)?.title).toBe('Zebras and okapis')
    expect((await agent.backend.searchSessions('okapis')).matches).toEqual([expect.objectContaining({ sessionId: id })])

    // A branch from the end of the first turn: its history stops there.
    const firstEnd = session.projection().memory.events.find((event) => event.type === 'turn/end')?.seq
    const branch = await agent.backend.forkSession(id, firstEnd)
    const branchHistory = await agent.backend.readHistory(branch)
    const typed = (events: readonly SessionEvent[]): string[] => events.flatMap((event) => (event.type === 'user/message' && (event.data as { source?: { kind?: string } }).source?.kind === 'user' ? [JSON.stringify((event.data as { content: unknown }).content)] : []))
    expect(typed(branchHistory)).toEqual([expect.stringContaining('zebras')])
    // The whole history, page by page: the same as the conversation followed.
    const whole = await agent.backend.readHistory(id)
    expect(typed(whole)).toHaveLength(2)
    const read = projectAll(emptyProjection({ sessionId: id, cwd: agent.home.project }), [{ kind: 'older', events: whole, hasMore: false }])
    expect(of(read.conversation, 'user').map((user) => user.text)).toEqual(of(before, 'user').map((user) => user.text))

    // Archived: still listed by dsh, and named in its workspace's archived set; then restored.
    await agent.backend.setArchived(branch, true)
    expect(await agent.backend.archivedSessions()).toContain(branch)
    expect((await agent.backend.listSessions()).some((summary) => summary.sessionId === branch)).toBe(true)
    await agent.backend.setArchived(branch, false)
    expect(await agent.backend.archivedSessions()).not.toContain(branch)

    // Deleted: archived first (as the host does), then its folder in dsh's home goes; dsh still lists it until it starts again.
    await agent.backend.setArchived(branch, true, { stopActivity: true })
    const where = (sessionId: string): string[] => readdirSync(join(agent.home.paths.dshHome, 'sessions')).filter((folder) => existsSync(join(agent.home.paths.dshHome, 'sessions', folder, sessionId)))
    expect(where(branch)).toHaveLength(1)
    // Its projection cache (which holds its words too) goes with it: written by dsh when it likes, so one is put
    // there for the branch if dsh has not written it yet.
    const cache = join(agent.home.paths.dshHome, 'storages', 'session_projcache', 'sessions')
    mkdirSync(cache, { recursive: true })
    if (!existsSync(join(cache, `${branch}.json`))) writeFileSync(join(cache, `${branch}.json`), '{}')
    expect(await agent.backend.deleteSessionFiles(branch)).toBe(true)
    expect(where(branch)).toEqual([])
    expect(existsSync(join(cache, `${branch}.json`))).toBe(false)
    // A subagent's session is named by a bare UUID: that name is deleted too (here there is none by it).
    expect(await agent.backend.deleteSessionFiles('0b8f6f3e-6a77-4a1c-9b9d-2c1d4e5f6a7b')).toBe(false)
    expect(await agent.backend.deleteSessionFiles(branch)).toBe(false)
    await expect(agent.backend.deleteSessionFiles('../../etc')).rejects.toThrow(/not the name of one of dsh's sessions/)
    expect(where(id)).toHaveLength(1)
    session.handle.close()
  })

  it('refuses to archive a running session unless told to stop it', async () => {
    const session = await agent.newSession()
    await session.handle.prompt([{ type: 'text', text: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 20' })}` }])
    await eventually(() => session.projection().activity.runningTool !== undefined, 60_000, 'the command to run')
    await expect(agent.backend.setArchived(session.handle.sessionId, true)).rejects.toThrow()
    await agent.backend.setArchived(session.handle.sessionId, true, { stopActivity: true })
    const ended = await agent.turnEnds(session)
    expect(of(ended, 'summary')[0]?.outcome).not.toBe('completed')
    session.handle.close()
  })
})

describe.skipIf(settings === undefined)('end to end: the sessions list, through the host', () => {
  const suite = useHost(settings)

  it('lists the session a message started, then exports, branches and deletes from the list; another window reopens the folder at its last session', async () => {
    const host = suite.host
    await host.handle({ type: 'send', text: 'Tell me about the retry test.', chips: [], how: 'queue' })
    await eventually(() => items(host.state).some((item) => item.kind === 'summary'), 120_000, 'the turn to end')
    const current = host.state.conversation?.sessionId ?? ''
    await host.handle({ type: 'showSessions', show: true })
    expect(host.state.sessions.rows.find((row) => row.id === current)).toMatchObject({ status: 'finished', current: true })
    await host.handle({ type: 'exportSession', id: current })
    expect(suite.documents.at(-1)).toMatch(/^# /)
    expect(suite.documents.at(-1)).toContain('Tell me about the retry test.')
    await host.handle({ type: 'branchSession', id: current })
    const branch = host.state.conversation?.sessionId ?? ''
    expect(branch).not.toBe(current)
    expect(host.state.sessions.rows.find((row) => row.id === branch)?.title).toMatch(/\(branch\)$/)
    await host.handle({ type: 'deleteSession', id: branch })
    expect(host.state.conversation).toBeUndefined()
    expect(host.state.sessions.rows.some((row) => row.id === branch)).toBe(false)
    // dsh still finds its words until it next starts: the list does not.
    await host.handle({ type: 'searchSessions', query: 'retry test' })
    expect(host.state.sessions.search?.matches.map((match) => match.id)).not.toContain(branch)
    // Nor can anything be asked of it: a page that names it gets nothing.
    await host.handle({ type: 'openSession', id: branch })
    expect(host.state.conversation).toBeUndefined()
    await host.handle({ type: 'openSession', id: current })
    expect(host.state.conversation?.sessionId).toBe(current)
    // A window opened later on the same folder: the session it last had.
    const later = suite.makeHost()
    later.setVisible(true)
    await eventually(() => later.state.conversation !== undefined, 120_000, 'the session reopened')
    expect(later.state.conversation?.sessionId).toBe(current)
    expect(later.state.sessions.rows.some((row) => row.id === branch)).toBe(false)
    await later.dispose()
  })
})
