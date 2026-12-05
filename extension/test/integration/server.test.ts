// Asking a real Outcrop server how it is: /health, and the status endpoint where it has one (an Outcrop without it
// is asked once, answers 404, and is then left to /health). Needs FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ServerLinkStore, serverPageGuess } from '../../src/host/outcrop/links.ts'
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

  it("keeps the console's and StartOS's addresses its /health gives, each on its own host, or knows none and guesses", async () => {
    const monitor = new ServerMonitor({ serverUrl: server ?? '', token: async () => undefined })
    await monitor.checkHealth()
    const health = monitor.facts.health
    expect(health).toBeDefined()
    if (health === undefined) return
    const memory = new Map<string, string | undefined>()
    const said: string[] = []
    const links = new ServerLinkStore({ recall: (key) => memory.get(key), remember: async (key, value) => void memory.set(key, value) }, (line) => void said.push(line))
    await links.seen(monitor.serverUrl, health)
    const known = links.known(monitor.serverUrl)
    // The dev stack's Outcrop says neither yet: nothing is kept, and the console command guesses the server's page.
    // A newer one says where its console is, on the server's own host: kept, and nothing refused.
    if (health.console === null) expect(known.console).toBeUndefined()
    else expect(known.console).toBeDefined()
    if (health.startos === null) expect(known.startos).toBeUndefined()
    expect(said).toEqual([])
    expect(serverPageGuess(monitor.serverUrl)).toBe(`${new URL(server ?? '').protocol}//${new URL(server ?? '').hostname}/`)
    monitor.dispose()
  })
})
