import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentError, GatewayClient } from '@fieldbook/shared'
import type { AgentStatus } from '@fieldbook/shared'
import { FakeGateway } from '../../../shared/test/gateway/fake-gateway.ts'
import { AgentConnection } from '../../src/host/backend/connection.ts'
import type { ConnectionState, OpenedAgent } from '../../src/host/backend/connection.ts'

function status(dshPid: number, restarts = 0): AgentStatus {
  return {
    state: 'ready',
    supervisorPid: 100,
    dshPid,
    startedBy: 'vscode',
    environment: null,
    dataDir: '/home/you/.local/share/fieldbook',
    versions: { fieldbook: '0.1.0', dsh: '0.2.2-rc.5', node: '24.22.3' },
    configHash: null,
    startedAt: '2026-12-02T10:00:00Z',
    readyAt: '2026-12-02T10:00:03Z',
    sessionsRunning: 0,
    jobsRunning: 0,
    leases: 1,
    lastError: null,
    warnings: [],
    restarts,
    idleSince: null,
  }
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('the connection to the agent', () => {
  let gateway: FakeGateway
  let opened = 0
  let released = 0
  let dshPid = 501
  let failWith: Error | undefined
  const states: ConnectionState[] = []
  let connection: AgentConnection

  beforeEach(async () => {
    gateway = await FakeGateway.start()
    gateway.onOpen = (frame, socket) => {
      if (frame.endpoint === '$events') gateway.item(frame.streamId, { type: 'ready', clientId: `client-${opened}`, host: { home: '/home/you' } }, socket)
    }
    opened = 0
    released = 0
    dshPid = 501
    failWith = undefined
    states.length = 0
    const open = async (): Promise<OpenedAgent> => {
      if (failWith !== undefined) throw failWith
      opened += 1
      const client = await GatewayClient.signIn(gateway.launchUrl, { pingIntervalMs: 50, staleAfterMs: 2000 })
      return { client, status: status(dshPid), release: async () => void (released += 1) }
    }
    connection = new AgentConnection({ open, events: {}, delays: [20, 40] })
    connection.onState((state) => states.push(state))
  })

  afterEach(async () => {
    await connection.dispose()
    await gateway.close()
  })

  it('signs in, opens the event stream, and is ready', async () => {
    await connection.start()
    expect(connection.state).toEqual({ kind: 'ready', dshVersion: '0.2.2-rc.5', restarted: false })
    expect(connection.live?.events.clientId).toBe('client-1')
    expect(gateway.framesOfType('open').map((frame) => frame['endpoint'])).toEqual(['$events'])
  })

  it('connects again when the connection drops, and says whether dsh was started again', async () => {
    await connection.start()
    gateway.dropSockets()
    await until(() => opened === 2 && connection.state.kind === 'ready', 'the second connection')
    expect(connection.state).toMatchObject({ kind: 'ready', restarted: false })
    // The first connection's lease is given up once the second holds one.
    expect(released).toBe(1)
    dshPid = 777
    gateway.dropSockets()
    await until(() => opened === 3 && connection.state.kind === 'ready', 'the third connection')
    expect(connection.state).toMatchObject({ kind: 'ready', restarted: true })
    expect(states.some((state) => state.kind === 'reconnecting')).toBe(true)
  })

  it('waits longer each time it cannot connect, and tries at once when asked', async () => {
    failWith = new Error('connect ECONNREFUSED')
    void connection.start()
    await until(() => states.filter((state) => state.kind === 'reconnecting').length >= 2, 'two attempts')
    failWith = undefined
    connection.retryNow()
    await until(() => connection.state.kind === 'ready', 'the connection')
  })

  it('stops trying when the agent cannot start until something is fixed, and says why', async () => {
    failWith = new AgentError('failed', "Fieldbook won't start the agent: a privacy check failed.", [{ code: 'provider-added', message: 'Another model provider is configured.' }])
    await connection.start()
    expect(connection.state).toMatchObject({ kind: 'failed', findings: [{ code: 'provider-added' }] })
    failWith = undefined
    connection.retryNow()
    await until(() => connection.state.kind === 'ready', 'the connection after the fix')
  })

  it('reconnects when a call finds the sign-in no longer accepted', async () => {
    await connection.start()
    const { GatewayError } = await import('@fieldbook/shared')
    connection.report(new GatewayError('client/unauthorized', 'The agent no longer accepts this sign-in.'))
    await until(() => opened === 2 && connection.state.kind === 'ready', 'the new sign-in')
  })

  it('gives the lease up when the window closes, and leaves the agent running', async () => {
    await connection.start()
    await connection.dispose()
    expect(connection.state).toEqual({ kind: 'closed' })
    expect(released).toBe(1)
  })
})
