import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentStatus, AgentError, findOrStartAgent, stopAgent } from '../../src/agent/client.ts'
import { ControlServer } from '../../src/agent/control.ts'
import type { ControlHandler } from '../../src/agent/control.ts'
import { agentFiles } from '../../src/agent/files.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'

let root = ''
let paths: FieldbookPaths
const servers: ControlServer[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-client-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: root })
  await mkdir(paths.runDir, { recursive: true, mode: 0o700 })
})
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  await rm(root, { recursive: true, force: true })
})

/** A stand-in supervisor on this home's socket, whose status says it serves the home with data folder `dataDir`. */
async function supervisorOf(dataDir: string | undefined): Promise<{ stops: number }> {
  const seen = { stops: 0 }
  const status = { state: 'ready', supervisorPid: 4242, startedAt: '2026-12-02T14:00:00.000Z', ...(dataDir === undefined ? {} : { dataDir }) }
  const handlers: Record<string, ControlHandler> = {
    ping: () => ({ supervisorPid: 4242 }),
    status: () => status,
    signin: () => ({ launchUrl: 'http://127.0.0.1:9/?token=TESTTEST' }),
    stop: () => {
      seen.stops += 1
      return { stopping: true }
    },
  }
  const files = agentFiles(paths)
  const server = await ControlServer.listen(files.socket, files.socketLock, handlers)
  if (server === 'already-running') throw new Error('a supervisor already listens')
  servers.push(server)
  return seen
}

describe("a client and a supervisor of another Fieldbook home", () => {
  it('uses a supervisor of its own home', async () => {
    await supervisorOf(paths.dataDir)
    await expect(agentStatus(paths)).resolves.toMatchObject({ state: 'ready', dataDir: paths.dataDir })
  })

  it('refuses one whose data folder is another, or not said, with a plain message, and neither starts nor stops anything', async () => {
    const other = join(root, 'other', 'data')
    const seen = await supervisorOf(other)
    const message = `The agent that answers in ${paths.runDir} (supervisor 4242) serves another Fieldbook home, whose data folder is ${other}; this one's is ${paths.dataDir}. Fieldbook does not use another home's agent. Stop that agent with that home's fieldbook agent stop, then try again.`
    await expect(agentStatus(paths)).rejects.toThrow(new AgentError('other-home', message))
    await expect(stopAgent(paths, { force: true })).rejects.toMatchObject({ code: 'other-home' })
    expect(seen.stops).toBe(0)
    // A program that would fail the test if it ran: the client must not start a supervisor.
    const refused = findOrStartAgent(paths, { supervisor: { command: '/nonexistent/supervisor', args: [] }, client: 'cli', lease: 'none', timeoutMs: 5000 })
    await expect(refused).rejects.toMatchObject({ code: 'other-home', message })
  })

  it('refuses one that does not say which home it serves', async () => {
    await supervisorOf(undefined)
    await expect(agentStatus(paths)).rejects.toMatchObject({ code: 'other-home', message: expect.stringContaining('whose data folder is not said') })
  })
})
