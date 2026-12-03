// The window's connection to the shared agent, against the pinned dsh: it starts the agent, signs in and holds a
// lease; when dsh is killed, the supervisor starts it again and the window connects again, knowing dsh was restarted;
// when the window closes, its lease goes and the agent keeps running. Needs FIELDBOOK_DSH_ROOT,
// FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE (test/README.md); skipped without them.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentStatus, clearStoppedOnPurpose, markStoppedOnPurpose, readStoppedOnPurpose, stopAgent } from '@fieldbook/shared'
import { eventually, integrationSettings, makeHome, supervisorFor } from '../../../shared/test/integration/helpers.ts'
import type { TestHome } from '../../../shared/test/integration/helpers.ts'
import { AgentConnection, openAgent } from '../../src/host/backend/connection.ts'
import type { ConnectionState } from '../../src/host/backend/connection.ts'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)("a window's connection to the shared agent, against the pinned dsh", () => {
  let home: TestHome
  let connection: AgentConnection
  const states: ConnectionState[] = []

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    connection = new AgentConnection({
      open: (signal) => openAgent(home.paths, supervisorFor(home, { restartPolicy: { firstDelayMs: 200, maxDelayMs: 1000, maxFailures: 5, windowMs: 60_000 } }), signal),
      events: {},
      delays: [500, 1000],
    })
    connection.onState((state) => states.push(state))
  })

  afterAll(async () => {
    await connection?.dispose()
    await home?.remove()
  })

  it('starts the agent, signs in, opens the event stream and holds a lease', async () => {
    await connection.start()
    expect(connection.state).toEqual({ kind: 'ready', dshVersion: '0.2.2-rc.5', restarted: false })
    expect(existsSync(join(home.paths.clientsDir, `${process.pid}.json`))).toBe(true)
    expect((await agentStatus(home.paths))?.startedBy).toBe('vscode')
  })

  it('connects again when dsh stops and its supervisor starts it again, and says so', async () => {
    const before = connection.live?.status.dshPid
    process.kill(before ?? 0, 'SIGKILL')
    await eventually(() => connection.state.kind === 'ready' && connection.live?.status.dshPid !== before, 60_000, 'the new connection')
    expect(connection.state).toMatchObject({ kind: 'ready', restarted: true })
    expect(states.some((state) => state.kind === 'reconnecting')).toBe(true)
    expect(existsSync(join(home.paths.clientsDir, `${process.pid}.json`))).toBe(true)
  })

  it('gives its lease up when the window closes, and leaves the agent running', async () => {
    await connection.dispose()
    expect(existsSync(join(home.paths.clientsDir, `${process.pid}.json`))).toBe(false)
    const status = await agentStatus(home.paths)
    expect(status?.state).toBe('ready')
    expect(status?.leases).toBe(0)
  })

  it('does not start an agent stopped on purpose, and starts it once that word is taken away', async () => {
    await stopAgent(home.paths, { force: true, timeoutMs: 60_000 })
    await markStoppedOnPurpose(home.paths, 'fieldbook agent stop')
    const window = new AgentConnection({ open: (signal) => openAgent(home.paths, supervisorFor(home), signal), events: {}, delays: [500] })
    try {
      await window.start()
      expect(window.state).toMatchObject({ kind: 'failed', code: 'stopped', message: 'The agent was stopped (fieldbook agent stop), and Fieldbook does not start it again by itself.' })
      expect(await agentStatus(home.paths)).toBeUndefined()
      await clearStoppedOnPurpose(home.paths)
      window.retryNow()
      await eventually(() => window.state.kind === 'ready', 120_000, 'the agent to start')
      // A supervisor that serves takes the word away itself.
      expect(await readStoppedOnPurpose(home.paths)).toBeUndefined()
    } finally {
      await window.dispose()
    }
  })
})
