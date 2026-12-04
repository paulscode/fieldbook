import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { askControl, ControlServer } from '../../src/agent/control.ts'
import { AgentNetwork, networkHandlers } from '../../src/proxy/network.ts'
import { testFolder } from '../test-folder.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve(network: AgentNetwork | undefined): Promise<string> {
  const root = mkdtempSync(join(testFolder(), 'fbn-'))
  const socket = join(root, 'agent.sock')
  const server = await ControlServer.listen(socket, join(root, 'lock'), { ping: () => ({}), ...networkHandlers(network) })
  if (server === 'already-running') throw new Error('already running')
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => server.close())
  return socket
}

describe("the control socket's network requests", () => {
  it('say there is no proxy, at once, when the supervisor has none', async () => {
    const socket = await serve(undefined)
    const started = Date.now()
    expect(await askControl(socket, { type: 'network-questions', after: 0, waitMs: 20_000 })).toMatchObject({ ok: true, mode: 'off', questions: [] })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(await askControl(socket, { type: 'network-answer', questionId: 'x', allow: true })).toMatchObject({ ok: true, outcome: 'gone' })
  })

  it("hand out the questions and take an answer by its questionId, which is not the request's own id", async () => {
    const network = new AgentNetwork({ paths: { dataDir: '/nonexistent' }, mode: 'per-site', log: () => undefined, resolve: async () => ['93.184.216.34'] })
    cleanup.push(() => network.dispose())
    const socket = await serve(network)
    const verdict = network.policy.check('s1', { host: 'registry.example', port: 443 }, new AbortController().signal)
    const asked = await askControl(socket, { type: 'network-questions', after: 0, waitMs: 5000 })
    const questions = asked['questions'] as { id: string; label: string }[]
    expect(questions).toMatchObject([{ label: 'registry.example', sessionId: 's1' }])
    expect(await askControl(socket, { type: 'network-answer', questionId: questions[0]?.id, allow: true })).toMatchObject({ ok: true, outcome: 'allowed' })
    expect(await verdict).toMatchObject({ ok: true })
    expect(await askControl(socket, { type: 'network-sites', sessionId: 's1' })).toMatchObject({ ok: true, mode: 'per-site', sites: [{ label: 'registry.example', allowed: true }] })
    expect(await askControl(socket, { type: 'network-answer', id: 'not the field', allow: true })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })
})
