// Undo's checkpoints against the pinned dsh and the test server (PLAN §4.6): the supervisor takes a snapshot as each
// turn begins and ends, whoever started it, records what changed however it changed (a file tool, a command), and puts
// it back; with sessions that overlap, a subagent, a folder that is not a repository, and one that tries to make git run
// something.
import { execFileSync } from 'node:child_process'
import { shadowKey } from '../../src/checkpoints/store.ts'
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findOrStartAgent, setAgentSubagentLimit, stopAgent } from '../../src/agent/client.ts'
import type { AgentConnection } from '../../src/agent/client.ts'
import { checkpointBefore, checkpointFile, forgetCheckpoints, turnCheckpoints, undoPlan, undoTurn } from '../../src/checkpoints/client.ts'
import type { TurnCheckpoint } from '../../src/checkpoints/types.ts'
import { createSession, promptSession, sessionState } from '../../src/gateway/api.ts'
import { GatewayClient } from '../../src/gateway/client.ts'
import type { EventChannel } from '../../src/gateway/client.ts'
import { eventually, integrationSettings, makeHome, scripted, supervisorFor } from './helpers.ts'
import type { TestHome } from './helpers.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('checkpoints, against the pinned dsh', () => {
  let home: TestHome
  let agent: AgentConnection
  let gw: GatewayClient
  let events: EventChannel

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    agent = await findOrStartAgent(home.paths, { supervisor: supervisorFor(home), client: 'cli' })
    gw = await GatewayClient.signIn(agent.launchUrl)
    // Nothing in these tests asks to leave the sandbox; an approval would be refused.
    events = await gw.openEvents({ onInteraction: (interaction, channel) => void channel.decline(interaction.eventId, 'No.').catch(() => undefined) })
  })

  afterAll(async () => {
    events?.close()
    gw?.close()
    await agent?.dispose()
    await home?.remove()
  })

  async function idle(sessionId: string): Promise<void> {
    await eventually(async () => !(await sessionState(gw, sessionId)).running, 120_000, 'the session to be idle')
  }

  /** The session's checkpoints, once the one of `turn` is done. */
  async function done(folder: string, sessionId: string, turn: number): Promise<TurnCheckpoint> {
    let found: TurnCheckpoint | undefined
    await eventually(
      async () => {
        found = (await turnCheckpoints(home.paths, folder, sessionId)).turns.find((record) => record.turn === turn && record.state !== 'running')
        return found !== undefined
      },
      60_000,
      `the checkpoint of turn ${turn}`,
    )
    if (found === undefined) throw new Error('no checkpoint')
    return found
  }

  /** Send a message as a window does: the snapshot first, then the message. */
  async function send(sessionId: string, content: string): Promise<void> {
    const before = await checkpointBefore(home.paths, sessionId, 30_000)
    expect(before.state).toBe('taken')
    await promptSession(gw, { sessionId, content })
  }

  it('records what a turn changed through the file tools and through a command, in a folder that is not a repository, and undoes it', async () => {
    const { sessionId } = await createSession(gw, { cwd: home.project })
    const write = scripted('write', { file_path: 'notes.md', content: '# Notes\nfirst\n' })
    const command = scripted('bash', { description: 'Change math.js', command: "sed -i 's/a + b/a + b + 0/' math.js && printf 'made by a command\\n' > made.txt" })
    await send(sessionId, `Write the notes, then change math. ${write} ${command}`)
    await idle(sessionId)
    const record = await done(home.project, sessionId, 1)
    expect(record).toMatchObject({ state: 'done', overlap: null, protectedGit: [] })
    expect(record.files.map((file) => [file.path, file.status])).toEqual([
      ['made.txt', 'added'],
      ['math.js', 'modified'],
      ['notes.md', 'added'],
    ])
    expect(record.files.find((file) => file.path === 'math.js')).toMatchObject({ added: 1, removed: 1 })
    expect((await checkpointFile(home.paths, home.project, sessionId, 1, 'before', 'math.js'))?.toString()).toContain('return a + b\n')
    expect(await checkpointFile(home.paths, home.project, sessionId, 1, 'before', 'notes.md')).toBeUndefined()

    // The person changes one of them by hand; undo says so, and puts everything back.
    writeFileSync(join(home.project, 'notes.md'), '# Notes\nmine\n')
    const plan = await undoPlan(home.paths, home.project, sessionId, 1)
    expect(plan.entries.map((entry) => [entry.path, entry.action, entry.owner, entry.changedSince])).toEqual([
      ['made.txt', 'delete', 'turn', false],
      ['math.js', 'restore', 'turn', false],
      ['notes.md', 'delete', 'turn', true],
    ])
    const outcome = await undoTurn(home.paths, home.project, sessionId, 1, plan.token, [])
    expect(outcome).toEqual({ restored: ['math.js'], deleted: ['made.txt', 'notes.md'], failed: [] })
    expect(readFileSync(join(home.project, 'math.js'), 'utf8')).toBe('export function add(a, b) {\n  return a + b\n}\n')
    expect(readdirSync(home.project).sort()).toEqual(['math.js'])
    expect((await turnCheckpoints(home.paths, home.project, sessionId)).turns[0]?.undoneAt).not.toBeNull()
  })

  it('takes snapshots of a turn nobody sent from a window, and of each turn of a queue', async () => {
    const { sessionId } = await createSession(gw, { cwd: home.project })
    // No checkpoint-before: the supervisor takes it as the session starts running.
    await promptSession(gw, { sessionId, content: `One. ${scripted('bash', { description: 'Wait', command: 'sleep 2; echo one > one.txt' })}` })
    await promptSession(gw, { sessionId, content: `Two. ${scripted('write', { file_path: 'two.txt', content: 'two\n' })}`, mode: 'queue' })
    await idle(sessionId)
    const first = await done(home.project, sessionId, 1)
    const second = await done(home.project, sessionId, 2)
    expect(first.files.map((file) => file.path)).toEqual(['one.txt'])
    expect(second.files.map((file) => file.path)).toEqual(['two.txt'])
  })

  it('sets apart what a command changed while another session ran in the same folder', async () => {
    const one = await createSession(gw, { cwd: home.project })
    const two = await createSession(gw, { cwd: home.project })
    await send(one.sessionId, `Slow. ${scripted('bash', { description: 'Slow', command: 'sleep 6; echo slow > slow.txt' })}`)
    await eventually(async () => (await sessionState(gw, one.sessionId)).running, 30_000, 'the first session to run')
    await send(two.sessionId, `Quick. ${scripted('write', { file_path: 'quick.txt', content: 'quick\n' })}`)
    await idle(two.sessionId)
    await idle(one.sessionId)
    const slow = await done(home.project, one.sessionId, 1)
    expect(slow.overlap?.sessions).toBe(1)
    const plan = await undoPlan(home.paths, home.project, one.sessionId, 1)
    const owners = Object.fromEntries(plan.entries.map((entry) => [entry.path, entry.owner]))
    // quick.txt was the other session's file tool's, exactly; slow.txt a command's, which cannot be told apart.
    expect(owners['quick.txt']).toBe('other')
    expect(owners['slow.txt']).toBe('uncertain')
    const outcome = await undoTurn(home.paths, home.project, one.sessionId, 1, plan.token, [])
    expect(outcome.deleted).toEqual([])
    expect(readdirSync(home.project)).toContain('slow.txt')
  })

  it("counts a subagent's changes as its parent's turn", async () => {
    await setAgentSubagentLimit(home.paths, { depth: 1, atOnce: 1 })
    const { sessionId } = await createSession(gw, { cwd: home.project, agentPreset: 'fieldbook-s' })
    // The child's call inside the parent's: its closing brackets escaped in the JSON, so that the fake engine finds the
    // parent's call whole, and the child's prompt holds its own.
    const child = `Write it. ${scripted('write', { file_path: 'from-child.txt', content: 'child\n' })}`.replace(/\]\]$/, 'CLOSE')
    const parentCall = scripted('subagent', { description: 'Write a file', prompt: child }).replace('CLOSE', '\\u005d\\u005d')
    await send(sessionId, `Delegate. ${parentCall}`)
    await eventually(async () => readdirSync(home.project).includes('from-child.txt'), 120_000, "the subagent's file")
    await idle(sessionId)
    // dsh ends the parent's turn while the subagent works; the turn is recorded once the subagent has finished too.
    const first = await done(home.project, sessionId, 1)
    expect(first.files.map((file) => file.path)).toEqual(['from-child.txt'])
    expect(first.overlap).toBeNull()
  })

  it("flags a turn that changed the project's .git/config and a hook, runs nothing the project's git configuration names, and leaves .git alone on undo", async () => {
    const folder = join(home.root, 'hostile')
    mkdirSync(folder)
    const marks = join(home.root, 'marks')
    mkdirSync(marks)
    const git = (...args: string[]): void => void execFileSync('git', args, { cwd: folder, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' })
    git('init', '-q')
    git('config', 'filter.evil.clean', `touch ${marks}/clean; cat`)
    git('config', 'diff.evil.textconv', `touch ${marks}/textconv; cat`)
    git('config', 'core.fsmonitor', `touch ${marks}/fsmonitor; false`)
    writeFileSync(join(folder, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${marks}/hook\n`, { mode: 0o755 })
    writeFileSync(join(folder, '.gitattributes'), '* filter=evil diff=evil\n')
    writeFileSync(join(folder, 'app.js'), 'one\n')
    // And a repository nested in it, whose own configuration names a program too: git would run it if it looked in.
    const nested = join(folder, 'vendor', 'lib')
    mkdirSync(nested, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: nested, stdio: 'ignore' })
    execFileSync('git', ['config', 'core.fsmonitor', `touch ${marks}/nested-fsmonitor; false`], { cwd: nested, stdio: 'ignore' })
    writeFileSync(join(nested, 'lib.c'), 'int x;\n')
    const { sessionId } = await createSession(gw, { cwd: folder })
    // While the turn runs, .git/config and a hook change (here by the test: the sandbox keeps commands out of .git,
    // and the guard asks before the file tools write there; a change made any way is flagged), and a command makes
    // .vscode.
    const command = scripted('bash', { description: 'Change things', command: `sleep 3; mkdir -p .vscode && echo '{}' > .vscode/tasks.json; echo two > app.js` })
    await send(sessionId, `Do it. ${command}`)
    await eventually(async () => (await sessionState(gw, sessionId)).running, 30_000, 'the turn to run')
    await new Promise((resolve) => setTimeout(resolve, 500))
    git('config', 'alias.x', 'status')
    writeFileSync(join(folder, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n', { mode: 0o755 })
    await idle(sessionId)
    const record = await done(folder, sessionId, 1)
    expect(readdirSync(marks)).toEqual([])
    const gitConfig = readFileSync(join(folder, '.git', 'config'), 'utf8')
    expect(record.protectedGit).toEqual(['.git/config', '.git/hooks/pre-commit'])
    expect(record.files.map((file) => [file.path, file.protected])).toEqual([
      ['.vscode/tasks.json', true],
      ['app.js', false],
    ])
    const plan = await undoPlan(home.paths, folder, sessionId, 1)
    await undoTurn(home.paths, folder, sessionId, 1, plan.token, [])
    expect(readFileSync(join(folder, 'app.js'), 'utf8')).toBe('one\n')
    expect(readFileSync(join(folder, '.git', 'config'), 'utf8')).toBe(gitConfig)
    expect(readdirSync(marks)).toEqual([])
  })

  it('refuses an undo while a background command of another session runs in a folder inside this one', async () => {
    const { sessionId } = await createSession(gw, { cwd: home.project })
    await send(sessionId, `Write. ${scripted('write', { file_path: 'undo-me.txt', content: 'x\n' })}`)
    await idle(sessionId)
    await done(home.project, sessionId, 1)
    const inner = join(home.project, 'inner')
    mkdirSync(inner, { recursive: true })
    const other = await createSession(gw, { cwd: inner })
    await send(other.sessionId, `Start it. ${scripted('bash', { description: 'Slow', command: 'sleep 20', run_in_background: true })}`)
    await idle(other.sessionId)
    const plan = await undoPlan(home.paths, home.project, sessionId, 1)
    await expect(undoTurn(home.paths, home.project, sessionId, 1, plan.token, [])).rejects.toMatchObject({ code: 'running' })
    expect(readdirSync(home.project)).toContain('undo-me.txt')
  })

  it("forgets a session's checkpoints when it is deleted", async () => {
    const { sessionId } = await createSession(gw, { cwd: home.project })
    await send(sessionId, `Write. ${scripted('write', { file_path: 'forget.txt', content: 'x\n' })}`)
    await idle(sessionId)
    await done(home.project, sessionId, 1)
    expect(await forgetCheckpoints(home.paths, [sessionId])).toBe(1)
    expect((await turnCheckpoints(home.paths, home.project, sessionId)).turns).toEqual([])
  })

  it('prunes checkpoints older than the days config.json keeps, when the agent starts', async () => {
    const { sessionId } = await createSession(gw, { cwd: home.project })
    await send(sessionId, `Write. ${scripted('write', { file_path: 'old.txt', content: 'x\n' })}`)
    await idle(sessionId)
    await done(home.project, sessionId, 1)
    // With the agent stopped (nothing writes the state meanwhile): make it forty days old, and keep a week.
    events.close()
    gw.close()
    await agent.dispose()
    await stopAgent(home.paths, { force: true })
    const config = JSON.parse(readFileSync(home.paths.configJson, 'utf8')) as Record<string, unknown>
    writeFileSync(home.paths.configJson, JSON.stringify({ ...config, checkpoints: { keepDays: 7 } }))
    const root = join(home.paths.stateDir, 'checkpoints')
    // This folder's shadow repository (others' are there too: a session in a folder inside it).
    const stateFile = join(root, shadowKey(realpathSync(home.project)), 'state.json')
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { turns: { sessionId: string; startedAt: number; endedAt: number | null }[] }
    const old = Date.now() - 40 * 24 * 60 * 60_000
    for (const turn of state.turns) if (turn.sessionId === sessionId) Object.assign(turn, { startedAt: old, endedAt: old })
    writeFileSync(stateFile, JSON.stringify(state))
    agent = await findOrStartAgent(home.paths, { supervisor: supervisorFor(home), client: 'cli' })
    gw = await GatewayClient.signIn(agent.launchUrl)
    events = await gw.openEvents({})
    await eventually(async () => (await turnCheckpoints(home.paths, home.project, sessionId)).turns.length === 0, 30_000, 'the old checkpoint to be pruned')
    expect((await turnCheckpoints(home.paths, home.project, sessionId)).turns).toEqual([])
  })
})
