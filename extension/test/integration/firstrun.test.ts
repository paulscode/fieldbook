// The first run in the panel (PLAN §4.3), end to end, from an empty throwaway home: the setup the extension carries
// (the release bundle's setup.sh and core, built from this repository) installs Node and DeepSeek Harness, then
// connects, as the panel's first run drives it. Nothing is downloaded: Node's archive is put where a download would have
// left it (FIELDBOOK_TEST_NODE_ARCHIVE, or the pinned archive beside the Node that runs the tests), and npm installs
// offline from npm's cache (npm_config_cache), as setup/cli/test/integration/setup.test.ts does.
//
// The test server (Outcrop's dev stack) opens no pairing window: an Outcrop older than pairing has none at all, and
// one with pairing (the dev stack ci.yml pins) keeps it closed. A stand-in in front of it pairs: it adds pairing to
// /health, answers the pairing requests as Outcrop does (it approves with the test server's own token), and passes
// everything else to the test server, so that the agent's first question is answered by it. Then the same home connects
// to the test server itself with a pasted token (where the server has pairing, after its pairing found the window
// closed, through "Paste a token instead"); a pairing is stopped by Cancel, and another by the end of setup's stdin (the
// window closing); and the privacy panel's check runs against the install.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { canPair, cancelTurn, createSession, fieldbookPaths, findAgent, GatewayClient, loadConfig, promptSession, readStoppedOnPurpose, readToken, sessionState, stopAgent } from '@fieldbook/shared'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import { processesIn, stopProcesses } from '../../../setup/cli/src/processes.ts'
import { AGENT_BUSY_TEXT, directHealth, FirstRun, setupEnvironment, spawnSetup, whatExists } from '../../src/host/install/firstrun.ts'
import type { FirstRunEnvironment } from '../../src/host/install/firstrun.ts'
import { addressReach, APP_VERSION, privacyLines, readPrivacyFiles, runPrivacyCheck } from '../../src/host/privacy.ts'

vi.setConfig({ testTimeout: 900_000, hookTimeout: 600_000 })

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const PIN = JSON.parse(readFileSync(join(REPO, 'pin', 'pin.json'), 'utf8')) as { node: { version: string; files: Record<string, { file: string; sha256: string }> } }
const ARCH = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
const ARCHIVE_NAME = PIN.node.files[ARCH]?.file ?? ''
const ARCHIVE = process.env['FIELDBOOK_TEST_NODE_ARCHIVE'] ?? join(dirname(dirname(dirname(process.execPath))), ARCHIVE_NAME)
const NPM_CACHE = process.env['npm_config_cache']
const settings = integrationSettings()

function why(): string | undefined {
  if (settings === undefined) return 'the integration settings are not there'
  if (process.platform !== 'linux') return "the first run's setup is for Linux"
  if (NPM_CACHE === undefined || NPM_CACHE === '') return "set npm_config_cache to npm's cache, which holds the pin's packages: npm installs from it offline"
  if (!existsSync(ARCHIVE) || createHash('sha256').update(readFileSync(ARCHIVE)).digest('hex') !== PIN.node.files[ARCH]?.sha256) return `set FIELDBOOK_TEST_NODE_ARCHIVE to the pinned Node archive, ${ARCHIVE_NAME}`
  return undefined
}
const SKIPPED = why()

/** The stand-in for an Outcrop that can pair, in front of the test server. */
interface PairingFront {
  readonly url: string
  /** What each request to pair asked for. */
  readonly asked: { name: string; wants: string[] }[]
  /** Whether a collection approves (with the test server's token) or keeps waiting. */
  approve: boolean
  close(): Promise<void>
}

async function pairingFront(upstream: string, token: string): Promise<PairingFront> {
  const target = new URL(upstream)
  const requests = new Map<string, { secret: string; name: string; polls: number }>()
  const state = { approve: true, asked: [] as { name: string; wants: string[] }[] }
  const json = (response: ServerResponse, status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  const body = (request: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let text = ''
      request.on('data', (chunk: Buffer) => (text += chunk.toString()))
      request.on('end', () => resolve(JSON.parse(text === '' ? '{}' : text) as Record<string, unknown>))
    })
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (request.url === '/health') {
        const upstreamHealth = await fetch(new URL('/health', upstream)).then((answer) => answer.json() as Promise<Record<string, unknown>>)
        return json(response, 200, { ...upstreamHealth, features: [...((upstreamHealth['features'] as string[] | undefined) ?? []), 'pairing'], pairing: 'open', https: null })
      }
      if (request.url === '/v1/outcrop/pair' && request.method === 'POST') {
        const asked = await body(request)
        const name = String(asked['name'])
        state.asked.push({ name, wants: (asked['wants'] as string[] | undefined) ?? [] })
        const id = randomBytes(8).toString('hex')
        requests.set(id, { secret: randomBytes(16).toString('hex'), name, polls: 0 })
        return json(response, 201, { id, code: 'TEST-0001', secret: requests.get(id)?.secret, name, wants: asked['wants'], expires_in: 600, poll_s: 1 })
      }
      if (request.url === '/v1/outcrop/pair/collect' && request.method === 'POST') {
        const asked = await body(request)
        const pending = requests.get(String(asked['id']))
        if (pending === undefined || pending.secret !== asked['secret']) return json(response, 404, { error: { code: 'not_found' } })
        pending.polls += 1
        if (!state.approve || pending.polls < 2) return json(response, 202, { status: 'pending', expires_in: 590, poll_s: 1 })
        requests.delete(String(asked['id']))
        return json(response, 200, { token, token_id: 't1', name: pending.name, scopes: ['inference', 'web'], networks: [], expires_at: null, replaced: null, https: null })
      }
      // Everything else, as it is, to the test server: the model's answers stream through.
      const forward = httpRequest({ host: target.hostname, port: target.port, path: request.url, method: request.method, headers: { ...request.headers, host: target.host } }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(response)
      })
      forward.on('error', () => response.destroy())
      request.pipe(forward)
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return Object.assign(state, {
    url,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }) as PairingFront
}

describe.skipIf(SKIPPED !== undefined)(`the first run in the panel, from an empty home${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let root = ''
  let bundle = ''
  let front: PairingFront
  let token = ''
  /** Whether the test server has pairing (with its window closed): Outcrop's dev stack from a commit with pairing. */
  let serverPairs = false
  const fb = (): string => join(root, 'fb')
  const paths = () => fieldbookPaths({ FIELDBOOK_HOME: fb() })
  const env = (): NodeJS.ProcessEnv => setupEnvironment({ PATH: '/usr/bin:/bin', HOME: join(root, 'home'), FIELDBOOK_HOME: fb(), TMPDIR: tmpdir(), LANG: 'C.UTF-8', npm_config_offline: 'true' })
  const details: string[] = []
  const dialogs: string[] = []

  function firstRun(answers: boolean[] = []): FirstRun {
    const environment: FirstRunEnvironment = {
      paths: paths(),
      env: env(),
      spawn: spawnSetup(join(bundle, 'setup.sh')),
      health: directHealth,
      confirm: async (message) => {
        dialogs.push(message)
        // Where the prompts go: yes, the server the test named. The other dialogs are answered in turn.
        if (message.startsWith('Send your prompts and code to ')) return true
        return answers.shift() ?? false
      },
      details: { line: (text) => void details.push(text) },
      now: () => Date.now(),
      changed: () => undefined,
      log: { info: () => undefined, warn: () => undefined },
    }
    return new FirstRun(environment, { installed: existsSync(paths().binLink), connected: false, recorded: false })
  }

  beforeAll(async () => {
    if (settings === undefined) return
    const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-setup.mjs')], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`the build of the bundle failed: ${built.stderr}`)
    bundle = join(REPO, 'dist', `fieldbook-setup-${APP_VERSION}-unix`)
    // The extension's own copy of setup, built from its folder as `npm run build --workspace extension` builds it, is
    // the release bundle's, byte for byte.
    const extension = spawnSync(process.execPath, [join(REPO, 'extension', 'build.mjs')], { cwd: join(REPO, 'extension'), encoding: 'utf8' })
    if (extension.status !== 0) throw new Error(`the build of the extension failed: ${extension.stderr}`)
    const differ = spawnSync('diff', ['-r', bundle, join(REPO, 'extension', 'dist', 'setup')], { encoding: 'utf8' })
    if (differ.status !== 0) throw new Error(`the extension's copy of setup is not the release bundle's: ${differ.stdout}`)
    mkdirSync(join(tmpdir(), 's66'), { recursive: true })
    root = mkdtempSync(join(tmpdir(), 's66', 'firstrun-'))
    mkdirSync(join(root, 'home'))
    // Where setup.sh would have left its download, in a home an earlier run of setup made; and npm's cache.
    mkdirSync(join(fb(), 'data'), { recursive: true, mode: 0o700 })
    mkdirSync(join(fb(), 'cache'), { mode: 0o700 })
    writeFileSync(join(fb(), 'data', 'made-folders'), `${fb()}\n`, { mode: 0o600 })
    copyFileSync(ARCHIVE, join(fb(), 'cache', ARCHIVE_NAME))
    // A copy of npm's cache of the home's own: two setups run at once here, and must not touch the shared one.
    const copied = spawnSync('cp', ['-a', NPM_CACHE ?? '', join(fb(), 'cache', 'npm')])
    if (copied.status !== 0) throw new Error("npm's cache could not be copied")
    token = readFileSync(settings.tokenFile, 'utf8').trim()
    front = await pairingFront(settings.server, token)
    const health = await directHealth(settings.server)
    serverPairs = canPair(health)
    if (serverPairs && health.pairing !== 'closed') throw new Error(`the test server's pairing is ${String(health.pairing)}: these tests need it closed`)
  })

  /**
   * Connect `run` to the test server itself, where this home holds a token for it already; resolves when setup's run
   * ends. An Outcrop older than pairing asks for the token, pasted; one with pairing has setup's --pair keep the one
   * stored.
   */
  async function connectToTestServer(run: FirstRun, network: 'ask' | 'per-site'): Promise<void> {
    await run.connect(settings?.server ?? '', network, false)
    if (serverPairs) {
      expect(run.view().connect.how).toBe('pair')
      return
    }
    expect(run.view().connect).toMatchObject({ how: 'paste', state: 'todo' })
    await run.token(token)
  }

  afterAll(async () => {
    await front?.close()
    if (root === '') return
    await stopAgent(paths(), { force: true }).catch(() => undefined)
    await stopProcesses((await processesIn(paths())).map((entry) => entry.pid))
    rmSync(root, { recursive: true, force: true })
  })

  it("installs the agent with setup's own steps, and ticks the step; a second window's install at once is told another runs", async () => {
    const run = firstRun()
    const other = firstRun()
    expect(run.view().install.state).toBe('todo')
    const first = run.install()
    // The second window's starts once the first holds the lock (it took it before it touched Node).
    for (let tries = 0; tries < 300 && !existsSync(join(fb(), 'data', 'setup.lock')); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    await other.install()
    expect(other.view().install).toMatchObject({ state: 'failed', problem: { text: expect.stringMatching(/^Fieldbook's setup is running already \(process \d+\), in another window or a terminal\./) } })
    await first
    expect(run.view().install).toMatchObject({ state: 'done' })
    expect(existsSync(join(fb(), 'data', 'setup.lock'))).toBe(false)
    // Installed, not connected: install.json says what was installed (uninstall reads it), and there is no config.json.
    expect(await whatExists(paths())).toEqual({ installed: true, connected: false, recorded: true })
    expect(details.join('\n')).toMatch(/Using the Node archive downloaded before/)
    expect(details.join('\n')).toMatch(/✓ Installed DeepSeek Harness 0\.2\.2-rc\.5/)
    expect(existsSync(paths().configJson)).toBe(false)
  })

  it('pairs through the server named, asking for the web tools with web search on, and the server answers the first question', async () => {
    const run = firstRun([true])
    expect(run.view().install).toMatchObject({ state: 'done' })
    let code: string | undefined
    const connecting = run.connect(front.url, 'per-site', true)
    // The code the host shows comes from setup, as Outcrop gave it. A first connection may look for sockets for up to
    // a minute before it reaches the server (setup's step 1, where install.json from the install has no sandbox).
    for (let tries = 0; tries < 3000 && code === undefined; tries += 1) {
      code = run.view().connect.pairing?.code
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(code, `${JSON.stringify(run.view())}\n${details.slice(-40).join('\n')}`).toBe('TEST-0001')
    await connecting
    expect(dialogs).toContain("Turn on web search for Fieldbook's agent?")
    expect(dialogs).toContain('Send your prompts and code to 127.0.0.1?')
    expect(front.asked.at(-1)?.wants).toEqual(['inference', 'web'])
    const view = run.view()
    expect(view.check.lines.filter((line) => line.mark === 'fail')).toEqual([])
    expect(view).toMatchObject({ ready: true, connect: { state: 'done' }, check: { state: 'done' } })
    expect(view.check.lines.map((line) => line.text)).toContain('Nothing is configured to leave your network')
    expect(view.check.lines.some((line) => /^A test question was answered in \d+ s/.test(line.text))).toBe(true)
    const config = await loadConfig(paths().configJson)
    expect(config?.server.url).toBe(front.url)
    expect(config?.options.webSearch).toBe(true)
    expect(await readToken(paths().credentialsFile)).toBe(token)
    expect(details.join('\n')).not.toContain(token)
  })

  it("connects to the test server itself with a pasted token, which goes only to setup's stdin", async () => {
    const run = firstRun()
    const before = details.length
    await run.connect(settings?.server ?? '', 'ask', false)
    if (serverPairs) {
      // Its pairing window is closed: setup stops at once, having stored nothing, and the page offers a token instead.
      expect(run.view().connect).toMatchObject({ state: 'failed', how: 'pair', problem: { text: expect.stringMatching(/^Pairing is not open on /), actions: expect.arrayContaining([{ id: 'pasteToken', label: 'Paste a token instead' }]) } })
      expect((await loadConfig(paths().configJson))?.server.url).toBe(front.url)
      await run.paste()
    }
    expect(run.view().connect).toMatchObject({ how: 'paste', state: 'todo' })
    await run.token(token)
    const view = run.view()
    expect(view.check.lines.filter((line) => line.mark === 'fail')).toEqual([])
    expect(view.ready).toBe(true)
    expect(JSON.stringify(view)).not.toContain(token)
    const config = await loadConfig(paths().configJson)
    expect(config?.server.url).toBe(new URL(settings?.server ?? '').origin)
    expect(config?.options.commandsNetworkChosen).toBe('ask')
    expect(config?.options.webSearch).toBeUndefined()
    expect(details.join('\n')).not.toContain(token)
    // The agent the pairing left running, idle, was stopped before setup wrote its home, and started again after.
    expect(details.slice(before).join('\n')).toContain('Stopped the agent, which nothing used, while setup writes its configuration and checks it')
  })

  it('changes nothing while a session runs in the agent, and says so; and leaves a session alone that a run without changes meets', async () => {
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    const connection = await findAgent(paths(), { client: 'test', lease: 'none' })
    if (connection === undefined) throw new Error('the agent setup started is not running')
    const gw = await GatewayClient.signIn(connection.launchUrl)
    try {
      const { sessionId } = await createSession(gw, { cwd: project })
      await promptSession(gw, { sessionId, content: `Wait. ${scripted('bash', { description: 'Wait', command: 'sleep 120' })}` })
      await eventually(async () => (await sessionState(gw, sessionId)).running, 60_000, 'the turn to run')
      const before = readFileSync(paths().configJson, 'utf8')
      // A change ("Ask per site" for "Off"): refused, nothing written, the session goes on.
      const run = firstRun()
      await connectToTestServer(run, 'per-site')
      expect(run.view().connect).toMatchObject({ state: 'failed', problem: { text: AGENT_BUSY_TEXT } })
      expect(readFileSync(paths().configJson, 'utf8')).toBe(before)
      expect((await sessionState(gw, sessionId)).running).toBe(true)
      // No change: setup writes nothing, checks nothing under the session, and the session goes on.
      const same = firstRun()
      await connectToTestServer(same, 'ask')
      expect(same.view().check.lines.filter((line) => line.mark === 'fail')).toEqual([])
      expect((await sessionState(gw, sessionId)).running).toBe(true)
      await cancelTurn(gw, sessionId)
      await eventually(async () => !(await sessionState(gw, sessionId)).running, 60_000, 'the turn to end')
    } finally {
      gw.close()
      await connection.dispose()
    }
  })

  it('says, after a Cancel during the check, that the token and configuration are stored, and leaves no word that the agent was stopped on purpose', async () => {
    // First a Cancel as soon as the configuration step begins: while setup is stopping the agent before its first
    // write (the word that it was stopped on purpose written, the stop under way), which is where the word was left
    // behind once. The connection changes the network setting each time, so that setup writes, and stops the agent.
    const early = firstRun()
    const earlyConnecting = connectToTestServer(early, 'per-site')
    // Setup starts once the server has answered /health (and, where it has no pairing, the token is pasted).
    for (let tries = 0; tries < 3000 && !early.running; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(early.running).toBe(true)
    // The moment setup has left its word and the agent's stop is under way: the Cancel lands there.
    for (let tries = 0; tries < 30_000 && (await readStoppedOnPurpose(paths())) === undefined && early.running; tries += 1) await new Promise((resolve) => setTimeout(resolve, 2))
    expect(await readStoppedOnPurpose(paths())).toMatchObject({ by: 'fieldbook setup' })
    early.cancel()
    await earlyConnecting
    expect(early.view().check.lines.at(-1)?.text, `${JSON.stringify(early.view())}\n${details.slice(-30).join('\n')}`).toMatch(/^Stopped while (checking|writing the configuration)\./)
    expect(await readStoppedOnPurpose(paths())).toBeUndefined()
    await early.retry('connect')
    expect(early.view().ready).toBe(true)

    const run = firstRun()
    const from = details.length
    const connecting = connectToTestServer(run, 'ask')
    for (let tries = 0; tries < 3000 && run.view().check.state !== 'running'; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    // Into this run's step 6: the configuration is written.
    for (let tries = 0; tries < 3000 && !details.slice(from).some((line) => line === '6. The check'); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    run.cancel()
    await connecting
    expect(run.view().check.lines.at(-1)?.text).toMatch(/^Stopped (while checking\. The token and configuration are stored; Try again checks them|while writing the configuration\. The token is stored)/)
    expect(await readStoppedOnPurpose(paths())).toBeUndefined()
    // Try again: checked, and done.
    await run.retry('connect')
    expect(run.view().check.lines.filter((line) => line.mark === 'fail')).toEqual([])
    expect(run.view().ready).toBe(true)
  })

  it('stops a pairing on Cancel, and stores nothing', async () => {
    front.approve = false
    const run = firstRun()
    const connecting = run.connect(front.url, 'per-site', false)
    for (let tries = 0; tries < 3000 && run.view().connect.pairing === undefined; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(run.view().connect.pairing?.code).toBe('TEST-0001')
    run.cancel()
    await connecting
    expect(run.view().connect).toMatchObject({ state: 'todo', problem: { text: expect.stringMatching(/^Stopped\. Nothing was stored/) } })
    // What the last connection wrote is as it was.
    expect((await loadConfig(paths().configJson))?.server.url).toBe(new URL(settings?.server ?? '').origin)
  })

  it('stops a pairing when the window goes: the end of its stdin', async () => {
    front.approve = false
    const child = spawn('/bin/sh', [join(bundle, 'setup.sh'), '--server', front.url, '--pair', '--yes', '--events'], { env: env(), stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()))
    child.stderr.resume()
    for (let tries = 0; tries < 3000 && !out.includes('"type":"pairing"'); tries += 1) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(out).toContain('"code":"TEST-0001"')
    child.stdin.end()
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    expect(code).toBe(130)
    expect(out).toContain('{"type":"done","code":130}')
  })

  it("passes the privacy panel's check against the install, and says where the server is", async () => {
    const files = await readPrivacyFiles(paths())
    const check = await runPrivacyCheck(paths(), env())
    expect(check.state).toBe('passed')
    const host = new URL(files.config?.server.url ?? '').hostname
    const lines = privacyLines({ ...files, address: await addressReach(host), check, webFolders: 0, webHere: false, fullAccessOffered: false, vscodeProxy: undefined })
    expect(lines.find((line) => line.id === 'model')?.value).toBe(`${host} (this computer) · plain HTTP`)
    for (const id of ['reports', 'upload']) expect(lines.find((line) => line.id === id)).toMatchObject({ value: 'off', tone: 'plain' })
    expect(lines.find((line) => line.id === 'providers')).toMatchObject({ value: 'none', tone: 'plain' })
  })
})
