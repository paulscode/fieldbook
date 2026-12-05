// The server's own certificate authority, given to the pinned dsh by Fieldbook's guard alone, against the dev stack
// behind a proxy of the test's own that serves HTTPS with a certificate an authority of the test's own signed (the
// Rig, model-proxy.ts). config.json names that authority as setup keeps it; nothing else on this computer trusts it.
// A turn works over HTTPS, and the web tools connect at dsh's start without a refused handshake (their row waits for
// the guard); a subagent's own requests work too; a Node program the agent runs outside the sandbox has no
// NODE_EXTRA_CA_CERTS and does not trust the authority. And a guard that finds another authority than the one named
// stops dsh: dsh reports its row as not activated, which the check after a start refuses.
//
// Needs FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE (helpers.ts), and openssl. Skipped,
// saying why, without them.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setAgentSubagentLimit } from '../../src/agent/client.ts'
import { planStart, webProgram, writePlanCopies } from '../../src/agent/plan.ts'
import { saveConfig } from '../../src/config.ts'
import { turnEndOf } from '../../src/gateway/wire.ts'
import { checkRunning } from '../../src/lockdown.ts'
import { parseServerCa } from '../../src/server-ca.ts'
import { eventually, integrationSettings, makeHome } from './helpers.ts'
import { Rig, toolResults } from './model-proxy.ts'

const SETTINGS = integrationSettings()
const folder = mkdtempSync(join(tmpdir(), 'fieldbook-it-ca-'))
const at = (name: string): string => join(folder, name)
const openssl = (...args: string[]): boolean => spawnSync('openssl', args, { encoding: 'utf8' }).status === 0
/** An authority, and a certificate for 127.0.0.1 it signed: what the proxy serves. */
const MADE =
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '2', '-subj', '/CN=Fieldbook integration authority, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE') &&
  openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('server.key'), '-out', at('server.csr'), '-subj', '/CN=127.0.0.1') &&
  (writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n'), true) &&
  openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('server.pem'), '-days', '1', '-extfile', at('san.cnf'))
const HTTPS = MADE ? { key: readFileSync(at('server.key')), cert: readFileSync(at('server.pem')), ca: readFileSync(at('ca.pem'), 'utf8') } : undefined
const SKIPPED = SETTINGS === undefined ? 'the integration settings are not all there' : MADE ? undefined : 'openssl could not make a certificate authority'

afterAll(() => rmSync(folder, { recursive: true, force: true }))

describe.skipIf(SKIPPED !== undefined)(`the server's own certificate authority, given to dsh by the guard alone${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  const rig = new Rig('stand-in')

  beforeAll(async () => {
    if (SETTINGS === undefined || HTTPS === undefined) return
    await rig.start(SETTINGS, { webSearch: true, https: HTTPS })
  }, 120_000)

  afterAll(async () => {
    await rig.stop()
  })

  it('gives dsh nothing of it in its environment, and answers a turn over HTTPS', async () => {
    const plan = await planStart({ paths: rig.home.paths, appVersion: '0.1.0', env: rig.home.env })
    expect(plan.config.server.url.startsWith('https://127.0.0.1:')).toBe(true)
    expect(plan.serverCa?.sha256).toMatch(/^[0-9A-F:]{95}$/)
    expect(Object.keys(plan.dshEnv).filter((name) => name.toUpperCase().startsWith('NODE_'))).toEqual([])
    const { sessionId, events } = await rig.run('fieldbook', ['Say hello.'])
    expect(rig.requestsOf(sessionId).length).toBeGreaterThan(0)
    expect(events.flatMap((event) => turnEndOf(event)?.kind ?? [])).toEqual(['completed'])
  }, 180_000)

  it("connects the web tools at dsh's start, with no refused handshake at start", async () => {
    // dsh connects to the MCP endpoint while its rows start, all at once. Since dsh started, no handshake has failed
    // at all. This shows the order held in this run; that it always holds is the row's wait for the guard (presets.ts),
    // which this test cannot tell from luck.
    await eventually(() => rig.mcp.some((request) => request.method === 'initialize'), 30_000, "the web tools' first request")
    expect(rig.mcp.find((request) => request.method === 'initialize')).toMatchObject({ status: 200, tokenIsOurs: true })
    expect(rig.tlsErrors).toEqual([])
    const { events } = await rig.run('fieldbook-x', [`Search. [[call mcp__web__web_search ${JSON.stringify({ query: 'fieldbook ca' })}]]`])
    expect(toolResults(events).join('\n')).toContain('Stand-in result for web_search')
  }, 180_000)

  it("answers a subagent's own requests to the server", async () => {
    await setAgentSubagentLimit(rig.home.paths, { depth: 1, atOnce: 1 })
    const before = rig.model.length
    // The child's call inside the parent's, its closing brackets escaped (as checkpoints.test.ts does).
    const child = `Write it. [[call write ${JSON.stringify({ file_path: 'from-subagent.txt', content: 'child\n' })}]]`.replace(/\]\]$/, 'CLOSE')
    const parent = `[[call subagent ${JSON.stringify({ description: 'Write a file', prompt: child })}]]`.replace('CLOSE', '\\u005d\\u005d')
    await rig.run('fieldbook-s', [`Delegate. ${parent}`])
    // The subagent's write comes from the model's answer to the subagent's own request, over HTTPS.
    await eventually(() => readdirSync(rig.home.project).includes('from-subagent.txt'), 120_000, "the subagent's file")
    const sessions = new Set(rig.model.slice(before).map((request) => request.session))
    expect(sessions.size).toBeGreaterThanOrEqual(2)
  }, 240_000)

  it('leaves a Node program the agent runs outside the sandbox without the authority: no NODE_EXTRA_CA_CERTS, and the server not trusted', async () => {
    const url = `${(await planStart({ paths: rig.home.paths, appVersion: '0.1.0', env: rig.home.env })).config.server.url}/health`
    const script = `fetch(${JSON.stringify(url)}).then((r) => 'trusted ' + r.status, (e) => 'refused ' + (e.cause?.code ?? e.message)).then((said) => console.log('RESULT ' + JSON.stringify({ said, extra: process.env.NODE_EXTRA_CA_CERTS ?? null })))`
    const command = `${JSON.stringify(process.execPath)} -e ${shellQuote(script)}`
    const approvals = rig.approvals.length
    const { events } = await rig.run('fieldbook', [`Run it. [[call bash ${JSON.stringify({ description: 'Fetch', command, sandbox_permissions: 'danger-full-access', justification: 'A test of what such a command trusts.' })}]]`])
    // It asked to run outside the sandbox, and was allowed (the rig allows once).
    expect(rig.approvals.length).toBe(approvals + 1)
    const said = /RESULT (\{.*?\})/.exec(toolResults(events).join('\n').replace(/\\"/g, '"'))
    expect(said?.[1] === undefined ? undefined : JSON.parse(said[1])).toEqual({ said: 'refused UNABLE_TO_VERIFY_LEAF_SIGNATURE', extra: null })
  }, 180_000)
})

describe.skipIf(SKIPPED !== undefined)(`a guard that finds another authority than the one named${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  it('stops before dsh trusts it: dsh reports the row as not activated, and the check after a start refuses that', async () => {
    if (SETTINGS === undefined || HTTPS === undefined) return
    // An HTTPS address and the authority as config.json names them; dsh is started here, without the supervisor, whose
    // check before a start would refuse the file first.
    const home = await makeHome({ ...SETTINGS, server: 'https://127.0.0.1:9' })
    try {
      const ca = parseServerCa(HTTPS.ca)
      const config = JSON.parse(readFileSync(home.paths.configJson, 'utf8')) as Parameters<typeof saveConfig>[1]
      await saveConfig(home.paths.configJson, { ...config, server: { ...config.server, caSha256: ca.sha256 } })
      // Another certificate in the file config.json names: the server's own, which is no authority's.
      writeFileSync(home.paths.serverCa(ca.sha256), readFileSync(at('server.pem')), { mode: 0o600 })
      const plan = await planStart({ paths: home.paths, appVersion: '0.1.0', env: home.env })
      mkdirSync(plan.cwd, { recursive: true })
      mkdirSync(home.paths.dshHome, { recursive: true })
      const patchFile = join(plan.cwd, 'start.patch.yml')
      await writePlanCopies(plan, patchFile)
      const program = webProgram(plan, patchFile)
      const child = spawn(program.command, [...program.args], { cwd: program.cwd, env: program.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
      try {
        await eventually(() => output.includes('did not activate') || /^dsh web: /m.test(output) || child.exitCode !== null, 60_000, "dsh's start")
        await eventually(() => /^dsh web: /m.test(output) || child.exitCode !== null, 30_000, "dsh's ready line")
      } finally {
        child.kill('SIGKILL')
      }
      expect(output).toContain('did not activate')
      expect(output).toMatch(/fieldbook-guard \(file:\/\/[^)]*\): .*Fieldbook's guard does not trust the server's certificate authority: .* is not a certificate authority's\./)
      const findings = checkRunning({ presets: { presets: [] }, providers: {}, output }).findings.map((finding) => finding.code)
      expect(findings).toContain('did-not-activate')
    } finally {
      await home.remove()
    }
  }, 120_000)
})

/** A text as one word for the shell, in single quotes. */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}
