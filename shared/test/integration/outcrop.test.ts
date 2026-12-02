import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { getHealth } from '../../src/outcrop/health.ts'
import { OutcropError } from '../../src/outcrop/http.ts'
import { capacityFromStatus, subagentLimit } from '../../src/outcrop/limit.ts'
import { getStatus } from '../../src/outcrop/status.ts'
import { integrationSettings } from './helpers.ts'

const settings = integrationSettings()

describe.skipIf(settings === undefined)('the Outcrop client, against the test server', () => {
  it("reads the server's health", async () => {
    const health = await getHealth(settings?.server ?? '')
    expect(health.service).toBe('strata')
    expect(health.gateway).toMatch(/^\d+\.\d+/)
    expect(['ok', 'loading', 'switching', 'unavailable']).toContain(health.status)
    expect(health.features === null || Array.isArray(health.features)).toBe(true)
  })

  it('reads its status for the token, or null where the server does not offer it, and works out the subagent limit from that', async () => {
    const server = settings?.server ?? ''
    const health = await getHealth(server)
    const status = await getStatus(server, readFileSync(settings?.tokenFile ?? '', 'utf8').trim(), { health })
    if (status !== null) expect(status.conversations).toBeDefined()
    const decision = subagentLimit({ setting: 'auto', server: capacityFromStatus(status), sessionsRunning: 1 })
    expect(decision.depth === 0 || decision.atOnce > 0).toBe(true)
    expect(decision.reason.length).toBeGreaterThan(0)
  })

  it('refuses a token the server does not know, without repeating it', async () => {
    const server = settings?.server ?? ''
    const fake = 'lls_TESTTEST_not_a_token_0123456789'
    const outcome = await getStatus(server, fake).catch((error: unknown) => error)
    // A server without the endpoint answers 404 before it looks at the token.
    if (outcome === null) return
    expect(outcome).toBeInstanceOf(OutcropError)
    expect((outcome as OutcropError).code).toBe('unauthorized')
    expect((outcome as OutcropError).message).not.toContain(fake)
  })
})
