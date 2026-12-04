// The privacy test (PLAN §7, "Privacy"): a scripted session, the agent and everything it starts under a trace, must
// reach no address but the test server's. The supervisor is started under `strace -f`, so the trace holds every
// network call, every program started and every process made (with its network namespace) of the supervisor, the
// pinned dsh, its workers, the sandbox script, bwrap and the commands the model runs in the sandbox, from the start of
// the agent to its stop. The session has a turn with tool calls, one of them a command in the sandbox.
//
// Each address in the trace must be the test server's (FIELDBOOK_TEST_SERVER), a socket of the traced processes' own
// in the same network namespace, or one of the few Unix sockets of this computer's that connection-trace.ts allows,
// each with its reason; nothing may ask systemd to start a unit, and no ring of io_uring may be set up but Node's.
// Anything else fails the test, with the trace's lines for it; a name lookup through a resolver is anything else.
//
// Needs the integration settings (helpers.ts), strace, and a bwrap that can make its sandbox here (for the command in
// the sandbox); skipped otherwise. ptrace of the test's own children needs no privilege (Yama's scope 1 allows it).
// It is one of the two gates for moving the dsh pin, with the contract test (test/README.md).
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findOrStartAgent, stopAgent } from '../../src/agent/client.ts'
import type { AgentConnection } from '../../src/agent/client.ts'
import { writeInstall } from '../../src/agent/install.ts'
import { createSession, promptSession, sessionEvents, sessionState } from '../../src/gateway/api.ts'
import { GatewayClient } from '../../src/gateway/client.ts'
import { eventually, integrationSettings, makeHome, scripted, supervisorFor, testInstall } from './helpers.ts'
import { judgeTrace, TRACE_OPTIONS } from './connection-trace.ts'
import type { TestHome } from './helpers.ts'

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 })

function onPath(program: string): string | undefined {
  for (const folder of (process.env['PATH'] ?? '').split(delimiter)) {
    if (folder === '') continue
    try {
      accessSync(join(folder, program), constants.X_OK)
      return join(folder, program)
    } catch {
      // not here
    }
  }
  return undefined
}

function usableBwrap(): string | undefined {
  if (process.platform !== 'linux') return undefined
  const bwrap = onPath('bwrap')
  if (bwrap === undefined) return undefined
  const probe = spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--unshare-net', '--', 'true'], { encoding: 'utf8', timeout: 10_000 })
  return probe.status === 0 ? bwrap : undefined
}

/** strace, when it can trace a child of this process here (not in a container that forbids ptrace, say). */
function usableStrace(): string | undefined {
  if (process.platform !== 'linux') return undefined
  const strace = onPath('strace')
  if (strace === undefined) return undefined
  const probe = spawnSync(strace, ['-f', '-qq', '-e', 'trace=connect', '-o', '/dev/null', '--', 'true'], { encoding: 'utf8', timeout: 10_000 })
  return probe.status === 0 ? strace : undefined
}

const settings = integrationSettings()
const STRACE = usableStrace()
const BWRAP = usableBwrap()
const SKIPPED =
  settings === undefined
    ? 'no integration settings'
    : STRACE === undefined
      ? 'strace is not installed, or cannot trace here'
      : BWRAP === undefined
        ? 'bwrap cannot make its sandbox here'
        : undefined

describe.skipIf(SKIPPED !== undefined)(`the agent's connections, traced${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let home: TestHome | undefined
  let connection: AgentConnection | undefined
  let gw: GatewayClient | undefined
  let trace = ''
  let traceFile = ''
  let doneFile = ''

  beforeAll(async () => {
    if (settings === undefined || STRACE === undefined || BWRAP === undefined) throw new Error('unreachable: the suite is skipped')
    home = await makeHome(settings)
    // The sandbox script, as setup installs it where bwrap works, and Fieldbook's default setting: Ask per site.
    await writeInstall(home.paths.installJson, await testInstall(settings, BWRAP))
    traceFile = join(home.root, 'connections.trace')
    doneFile = join(home.root, 'trace.done')
    const plain = supervisorFor(home)
    // strace starts the supervisor and follows it and every process it starts, to the end of the last; the shell
    // around it says when that is.
    const traced = [STRACE, ...TRACE_OPTIONS, '-o', traceFile, '--', plain.command, ...plain.args]
    connection = await findOrStartAgent(home.paths, {
      supervisor: { command: '/bin/sh', args: ['-c', '"$@"; echo "$?" > "$0"', doneFile, ...traced], env: plain.env },
      client: 'cli',
    })
    gw = await GatewayClient.signIn(connection.launchUrl)
  })

  afterAll(async () => {
    gw?.close()
    await connection?.dispose()
    await home?.remove()
  })

  it('reaches only the test server through a session with tool calls and a command in the sandbox, from the start to the stop', async () => {
    if (home === undefined || gw === undefined || connection === undefined || settings === undefined) throw new Error('not started')
    const { sessionId } = await createSession(gw, { cwd: home.project })
    // A turn with tool calls: a file read, and a command, which dsh runs in the sandbox through Fieldbook's script.
    const calls = [
      scripted('read', { file_path: join(home.project, 'math.js') }),
      scripted('bash', { description: 'Look around', command: 'ls -A /run; ls -A /tmp; cat math.js; echo "in-the-sandbox-$((6 * 7))"', timeoutMs: 60_000 }),
    ].join(' ')
    await promptSession(gw, { sessionId, content: `Read it, then look around. ${calls}` })
    await eventually(async () => !(await sessionState(gw as GatewayClient, sessionId)).running, 90_000, 'the turn to end')
    // And a second turn that only talks, with the server's answer read back in full.
    await promptSession(gw, { sessionId, content: 'Thanks. Say goodbye.' })
    await eventually(async () => !(await sessionState(gw as GatewayClient, sessionId)).running, 90_000, 'the second turn to end')
    const events = (await sessionEvents(gw, sessionId, { maxMessages: 400 })).events
    const results = events.filter((event) => event.type === 'tool/result').map((event) => JSON.stringify(event.data))
    expect(results.length).toBeGreaterThanOrEqual(2)
    // The command ran, in the sandbox: its /run holds the session's socket of the proxy and nothing of this computer's.
    const ran = results.find((result) => result.includes('in-the-sandbox-42'))
    expect(ran, results.join('\n')).toBeDefined()
    expect(ran).toContain('fieldbook-proxy.sock')
    expect(ran).not.toContain('agent.sock')

    // Stop the agent: the trace ends when the last process it followed has.
    gw.close()
    gw = undefined
    await connection.dispose()
    connection = undefined
    await stopAgent(home.paths, { force: true })
    await eventually(() => existsSync(doneFile), 60_000, 'strace to end with the last process it followed')
    trace = readFileSync(traceFile, 'utf8')

    const url = new URL(settings.server)
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    const name = url.hostname.replace(/^\[|\]$/g, '')
    const hosts = [name, ...(await lookup(name, { all: true })).map((found) => found.address)]
    // The Node the install names, which the supervisor runs dsh and the sandbox's forwarder with: this test's own.
    const install = JSON.parse(readFileSync(home.paths.installJson, 'utf8')) as { node?: { path?: string } }
    const judged = judgeTrace(trace, { hosts, port }, home.root, { nodePaths: [process.execPath, ...(install.node?.path === undefined ? [] : [install.node.path])] })
    // The whole trace, for a look when it fails, in the temporary folder: the home goes with the test.
    if (judged.refused.length > 0) writeFileSync(join(home.root, '..', `privacy-trace-${process.pid}.txt`), trace)
    expect(judged.refused.map((contact) => contact.line)).toEqual([])
    // Not a pass of nothing: the server was reached, the processes reached their own ports (the supervisor dsh's web
    // server), and the trace followed into the sandbox, where the proxy's forwarder opened its port for the command.
    expect(judged.toServer).toBeGreaterThan(0)
    expect(judged.allowed.some((contact) => contact.call === 'connect' && contact.kind === 'inet' && contact.port !== port && contact.host?.startsWith('127.') === true)).toBe(true)
    expect(judged.allowed.some((contact) => contact.call === 'bind' && contact.kind === 'inet' && contact.port === 3128 && contact.netns !== 'host')).toBe(true)
  })
})
