// Asking a real Outcrop server how it is: /health, and the status endpoint where it has one (an Outcrop without it
// is asked once, answers 404, and is then left to /health). Needs FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ServerMonitor } from '../../src/host/outcrop/monitor.ts'

const server = process.env['FIELDBOOK_TEST_SERVER']
const tokenFile = process.env['FIELDBOOK_TEST_TOKEN_FILE']

describe.skipIf(!server || !tokenFile)('asking a real Outcrop server how it is', () => {
  it("reads its /health, and its status or the lack of one, while a request is in flight", async () => {
    const monitor = new ServerMonitor({ serverUrl: server ?? '', token: async () => readFileSync(tokenFile ?? '', 'utf8').trim(), statusEveryMs: 200 })
    const changes: number[] = []
    monitor.onChange(() => changes.push(Date.now()))
    await monitor.checkHealth()
    expect(monitor.facts).toMatchObject({ unreachable: false, health: { service: 'strata', status: 'ok' } })
    monitor.setInFlight(['session-none'])
    const deadline = Date.now() + 10_000
    while (monitor.facts.status === undefined && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
    const status = monitor.facts.status
    // Either the endpoint is there and lists no request of this made-up session, or the server has none.
    if (status === null) expect(monitor.statusError).toBeUndefined()
    else expect(status?.you.requests?.some((request) => request.conversation === 'session-none')).toBe(false)
    monitor.setInFlight([])
    monitor.dispose()
    expect(changes.length).toBeGreaterThan(1)
  })
})
