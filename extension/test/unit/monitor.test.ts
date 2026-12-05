import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OutcropError, parseHealth, parseStatus } from '@fieldbook/shared'
import type { OutcropHealth, OutcropStatus } from '@fieldbook/shared'
import { hostOf, ServerMonitor } from '../../src/host/outcrop/monitor.ts'

describe('asking the server how it is', () => {
  let health: OutcropHealth | Error
  let status: OutcropStatus | null | Error
  let healthAsked = 0
  let statusAsked = 0
  let tokensSent: string[] = []
  let monitor: ServerMonitor

  beforeEach(() => {
    vi.useFakeTimers()
    health = parseHealth({ status: 'ok', service: 'strata', features: ['status'] })
    status = parseStatus({ you: { requests: [{ conversation: 'session-1', phase: 'queued', ahead: 1 }] } })
    healthAsked = 0
    statusAsked = 0
    tokensSent = []
    monitor = new ServerMonitor({
      serverUrl: 'http://YOUR-SERVER.local:8080',
      token: async () => 'lls_TESTTEST_token',
      getHealth: async () => {
        healthAsked += 1
        if (health instanceof Error) throw health
        return health
      },
      getStatus: async (_url, token) => {
        statusAsked += 1
        tokensSent.push(token)
        if (status instanceof Error) throw status
        return status
      },
      now: () => Date.now(),
    })
  })

  afterEach(() => {
    monitor.dispose()
    vi.useRealTimers()
  })

  it("passes the server's own certificate authority with each request, read anew each time, and counts the server not reached when it cannot be read", async () => {
    const trusts: unknown[] = []
    const trust = { origin: 'https://YOUR-SERVER.local:8443', ca: '-----BEGIN CERTIFICATE-----' }
    let readable = true
    const logged: string[] = []
    const secure = new ServerMonitor({
      serverUrl: 'https://YOUR-SERVER.local:8443',
      token: async () => 'lls_TESTTEST_token',
      trust: async () => {
        if (!readable) throw new Error('server-ca.pem is not the certificate authority config.json names')
        return trust
      },
      log: (line) => logged.push(line),
      getHealth: async (_url, options) => {
        trusts.push(options?.trust)
        return parseHealth({ status: 'ok', service: 'strata' })
      },
      now: () => Date.now(),
    })
    try {
      await secure.checkHealth()
      expect(trusts).toEqual([trust])
      readable = false
      await secure.checkHealth()
      expect(trusts).toHaveLength(1)
      expect(secure.facts.unreachable).toBe(true)
      expect(logged.at(-1)).toContain('server-ca.pem is not the certificate authority config.json names')
    } finally {
      secure.dispose()
    }
  })

  it('asks /health every ten seconds while the panel is shown, and not while it is hidden', async () => {
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(healthAsked).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(healthAsked).toBe(2)
    monitor.setVisible(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(healthAsked).toBe(2)
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(healthAsked).toBe(3)
  })

  it('says when the server cannot be reached, and when it will try again', async () => {
    health = new OutcropError('unreachable', "Can't reach YOUR-SERVER.local:8080")
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.facts).toMatchObject({ host: 'YOUR-SERVER.local', unreachable: true, nextCheckAt: Date.now() + 10_000 })
  })

  it('asks the status endpoint once a second only while a request is in flight, with the token in the header alone', async () => {
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(statusAsked).toBe(0)
    monitor.setInFlight(['session-1'])
    await vi.advanceTimersByTimeAsync(3000)
    expect(statusAsked).toBe(4)
    expect(tokensSent.every((token) => token === 'lls_TESTTEST_token')).toBe(true)
    monitor.setInFlight([])
    await vi.advanceTimersByTimeAsync(5000)
    expect(statusAsked).toBe(4)
  })

  it('never asks a server whose /health does not list the status endpoint', async () => {
    health = parseHealth({ status: 'ok', features: ['self-revoke'] })
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    monitor.setInFlight(['session-1'])
    await vi.advanceTimersByTimeAsync(3000)
    expect(statusAsked).toBe(0)
    expect(monitor.facts.status).toBeNull()
  })

  it('notes since when the status has shown no request of a session in flight', async () => {
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    monitor.setInFlight(['session-1'])
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.missingSince('session-1')).toBeUndefined()
    status = parseStatus({ you: { requests: [] } })
    const lost = Date.now() + 1000
    await vi.advanceTimersByTimeAsync(5000)
    expect(monitor.missingSince('session-1')).toBe(lost)
    status = parseStatus({ you: { requests: [{ conversation: 'session-1', phase: 'reading' }] } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(monitor.missingSince('session-1')).toBeUndefined()
  })

  it('keeps the refusal of the token, for the panel to say so', async () => {
    status = new OutcropError('unauthorized', "The server no longer accepts this computer's token. It may have been revoked.", 401)
    monitor.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    monitor.setInFlight(['session-1'])
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.statusError?.code).toBe('unauthorized')
  })

  it("asks the status once with the server's own certificate authority too, as every other request", async () => {
    const trust = { origin: 'https://YOUR-SERVER.local:8443', ca: '-----BEGIN CERTIFICATE-----' }
    const trusts: unknown[] = []
    const secure = new ServerMonitor({
      serverUrl: 'https://YOUR-SERVER.local:8443',
      token: async () => 'lls_TESTTEST_token',
      trust: async () => trust,
      getHealth: async () => parseHealth({ status: 'ok', service: 'strata', features: ['status'] }),
      getStatus: async (_url, _token, options) => {
        trusts.push(options?.trust)
        return parseStatus({})
      },
      now: () => Date.now(),
    })
    try {
      await secure.refreshStatus()
      expect(trusts).toEqual([trust])
    } finally {
      secure.dispose()
    }
  })

  const SWITCHING = parseStatus({ engine: { state: 'switching', preset: 'speed', switch: { to: 'dense', from: 'speed', started_at: 1, estimate_s: 30, phase: 'load', by: 'another app' } } })

  it('follows a switch the status shows, whoever asked for it, once a second until it has ended, with nothing in flight', async () => {
    status = SWITCHING
    await monitor.refreshStatus()
    expect(statusAsked).toBe(1)
    expect(monitor.watchingSwitch).toBe(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(statusAsked).toBe(4)
    status = parseStatus({ engine: { state: 'ready', preset: 'dense' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(monitor.watchingSwitch).toBe(false)
    const asked = statusAsked
    await vi.advanceTimersByTimeAsync(10_000)
    expect(statusAsked).toBe(asked)
  })

  it('stops following a switch once the server refuses the token, and keeps the refusal', async () => {
    status = SWITCHING
    await monitor.refreshStatus()
    await vi.advanceTimersByTimeAsync(1000)
    status = new OutcropError('unauthorized', "The server no longer accepts this computer's token. It may have been revoked.", 401)
    await vi.advanceTimersByTimeAsync(1000)
    expect(monitor.statusError?.code).toBe('unauthorized')
    expect(monitor.watchingSwitch).toBe(false)
    const asked = statusAsked
    await vi.advanceTimersByTimeAsync(30_000)
    expect(statusAsked).toBe(asked)
  })

  it('follows a switch it asked for, and stops on a token refused when asking', async () => {
    let answer: () => Promise<never> | Promise<{ kind: 'started'; to: null; from: null; startedAt: null; estimateS: null; requestId: null }> = async () => ({ kind: 'started', to: null, from: null, startedAt: null, estimateS: null, requestId: null })
    const asking = new ServerMonitor({
      serverUrl: 'http://YOUR-SERVER.local:8080',
      token: async () => 'lls_TESTTEST_token',
      getStatus: async () => {
        statusAsked += 1
        return SWITCHING
      },
      requestSwitch: async () => answer(),
      now: () => Date.now(),
    })
    try {
      await asking.requestSwitch('dense')
      expect(asking.watchingSwitch).toBe(true)
      answer = async () => Promise.reject(new OutcropError('unauthorized', 'refused', 401))
      await expect(asking.requestSwitch('dense')).rejects.toMatchObject({ code: 'unauthorized' })
      expect(asking.statusError?.code).toBe('unauthorized')
      expect(asking.watchingSwitch).toBe(false)
    } finally {
      asking.dispose()
    }
  })

  it("names the server as the person knows it", () => {
    expect(hostOf('http://YOUR-SERVER.local:8080')).toBe('YOUR-SERVER.local')
    expect(hostOf('https://[fd00::1]:8443')).toBe('fd00::1')
  })
})
