import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_MODEL, defaultConfig, fieldbookPaths, parseHealth, parseStatus, SANDBOX_EXEC, saveConfig, writeToken } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closingLine, commandsNetwork, modelOf, sandboxLeftWhy, networkChangeNote, optionsFor, readTokenFile, SETUP_HELP, zprofileCommand } from '../src/commands/setup.ts'
import { EXIT } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { PIN_COPY } from '../src/core.ts'
import { HELP, main } from '../src/main.ts'
import { checkSandbox } from '../src/sandbox.ts'
import type * as Sandbox from '../src/sandbox.ts'
import type { SandboxFinding } from '../src/sandbox.ts'
import { checkSeatbelt } from '../src/seatbelt.ts'
import type * as Seatbelt from '../src/seatbelt.ts'

// Setup's try of the sandbox (step 1): the real one, but where a test says what it finds, so that what that test sees
// does not depend on whether this computer has a bwrap that works (CI's runners have none).
vi.mock('../src/sandbox.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Sandbox>()
  return { ...real, checkSandbox: vi.fn(real.checkSandbox) }
})
const realCheckSandbox = (await vi.importActual<typeof Sandbox>('../src/sandbox.ts')).checkSandbox
// And macOS's (setup tries it in place of bwrap's on a Mac), for the tests that say there is no sandbox.
vi.mock('../src/seatbelt.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Seatbelt>()
  return { ...real, checkSeatbelt: vi.fn(real.checkSeatbelt) }
})
const realCheckSeatbelt = (await vi.importActual<typeof Seatbelt>('../src/seatbelt.ts')).checkSeatbelt

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
const HEALTH = { status: 'ok', service: 'strata', model: 'qwen3.8-flash-next', max_context: 262144, images: true, loaded: true, api_key: true, auth: 'enforced', gateway: '0.1.0' }

const WORKS: SandboxFinding = { kind: 'works', bwrap: '/usr/bin/bwrap', version: '0.9.0', extraSockets: [], socketsComplete: true, unusable: {}, detail: undefined }
const MISSING: SandboxFinding = { ...WORKS, kind: 'bwrap-missing', bwrap: undefined }

describe('what setup decides', () => {
  it("works the setting out at every run from the person's choice, kept apart, and what the sandbox can do now", () => {
    const noProxy = { ...WORKS, unusable: { 'per-site': 'x', 'every-site': 'x' } }
    // No choice: "Ask per site" where the proxy works, "Off" where only the sandbox does, "Allowed" without it.
    expect(commandsNetwork(undefined, undefined, WORKS)).toBe('per-site')
    expect(commandsNetwork(undefined, undefined, noProxy)).toBe('ask')
    expect(commandsNetwork(undefined, undefined, MISSING)).toBe('allow')
    expect(commandsNetwork(undefined, 'ask', { ...WORKS, unusable: { ask: 'bwrap: x' } })).toBe('allow')
    // Setup's earlier default "Off" moves to "Ask per site"; "Allowed" becomes "Every site"; the proxy's settings stay.
    expect(commandsNetwork(undefined, 'ask', WORKS)).toBe('per-site')
    expect(commandsNetwork(undefined, 'allow', WORKS)).toBe('every-site')
    expect(commandsNetwork(undefined, 'every-site', WORKS)).toBe('every-site')
    expect(commandsNetwork(undefined, 'allow', noProxy)).toBe('ask')
    // A choice gives itself wherever the sandbox can; "Off" otherwise, or "Allowed" without a sandbox.
    for (const chosen of ['per-site', 'every-site', 'ask'] as const) expect(commandsNetwork(chosen, 'allow', WORKS)).toBe(chosen)
    expect(commandsNetwork('every-site', 'per-site', noProxy)).toBe('ask')
    expect(commandsNetwork('ask', 'per-site', MISSING)).toBe('allow')
  })

  it("never turns a chosen setting into what was used meanwhile (the reviewer's sequence)", () => {
    const refused: SandboxFinding = { ...WORKS, kind: 'apparmor', unusable: {} }
    const noProxy = { ...WORKS, unusable: { 'per-site': 'x', 'every-site': 'x' } }
    // --network off where bwrap is refused, then again once it is fixed: "Allowed" while it cannot, then "Off".
    const first = commandsNetwork('ask', undefined, refused)
    expect(first).toBe('allow')
    expect(commandsNetwork('ask', first, WORKS)).toBe('ask')
    // --network every-site where the proxy cannot run, then again once it can: "Off", then "Every site".
    const before = commandsNetwork('every-site', undefined, noProxy)
    expect(before).toBe('ask')
    expect(commandsNetwork('every-site', before, WORKS)).toBe('every-site')
  })

  it('ends by saying what changed, and, once, why the Windows sandbox is not set up where this run tried to set it up', () => {
    const none = { dryRun: false, changes: [], socketsAdded: 0, sandboxLeft: undefined }
    expect(closingLine(none)).toBe('\nNothing changed: Fieldbook was already set up like this.')
    expect(closingLine({ ...none, socketsAdded: 2 })).toBe('\nNothing changed: Fieldbook was already set up like this, but for 2 sockets more that the sandbox hides from the next command on.')
    expect(closingLine({ ...none, dryRun: true, sandboxLeft: 'x' })).toBe('\nA dry run: nothing was written or started.')
    const no = sandboxLeftWhy('the administrator step did not set it up: the administrator prompt was answered no, or not answered in time, so nothing was changed')
    expect(no).toBe('the administrator prompt was answered no, or not answered in time')
    expect(closingLine({ ...none, sandboxLeft: no })).toBe("\nNothing changed. Fieldbook's sandbox is not set up: the administrator prompt was answered no, or not answered in time.")
    expect(closingLine({ ...none, changes: ['wrote install.json'], sandboxLeft: sandboxLeftWhy('you said no to setting up the sandbox now') })).toBe("\nDone. This run wrote install.json. Fieldbook's sandbox is not set up: you said no to setting up the sandbox now.")
    expect(closingLine({ ...none, changes: ['installed the fieldbook command'] })).toBe('\nDone. This run installed the fieldbook command.')
  })

  it('says what changed in the setting, and why', () => {
    expect(networkChangeNote('allow', 'every-site')).toMatch(/"Every site" replaces/)
    expect(networkChangeNote('per-site', 'ask')).toMatch(/proxy cannot run in the sandbox here/)
    // The person's own choice, asked for with --network or kept from before: no reason given, the proxy's least of all.
    expect(networkChangeNote('per-site', 'ask', 'asked')).toBe('"Commands and the network" is now: commands have no network, and ask to run outside the sandbox when they need it ("Off").')
    expect(networkChangeNote('ask', 'per-site', 'asked')).not.toMatch(/new default|To keep "Off"/)
    expect(networkChangeNote('ask', 'per-site', 'kept')).toBe('"Commands and the network" is now the setting you chose, which this computer\'s sandbox can give now: commands reach the network only through Fieldbook\'s proxy, which asks you for each site ("Ask per site").')
    // "Every site" in place of "Allowed" says what it no longer gives, asked for or not.
    for (const chosen of ['asked', 'kept', undefined] as const) expect(networkChangeNote('allow', 'every-site', chosen)).toMatch(/"Every site" replaces: .*desktop session.*ssh/)
    expect(networkChangeNote('ask', 'allow')).toMatch(/now "Allowed"/)
    expect(networkChangeNote('allow', 'ask')).toMatch(/no network again/)
    expect(networkChangeNote('ask', 'per-site')).toBe('"Commands and the network" is now "Ask per site", the new default: commands reach sites through Fieldbook\'s proxy, which asks you for each one. To keep "Off", run fieldbook setup --network off.')
  })

  it("keeps the options the person or the panel chose when it writes config.json again: ~/.agents and web search", () => {
    expect(optionsFor(undefined, 'ask')).toEqual({ commandsNetwork: 'ask', useAgentsHome: false })
    expect(optionsFor({ commandsNetwork: 'allow', useAgentsHome: true, webSearch: true }, 'ask')).toEqual({ commandsNetwork: 'ask', useAgentsHome: true, webSearch: true })
    // Off is left out, as the panel leaves it: the file then hashes as one that never had it.
    expect(optionsFor({ commandsNetwork: 'ask', useAgentsHome: false, webSearch: false }, 'ask')).toEqual({ commandsNetwork: 'ask', useAgentsHome: false })
    // The person's choice of the network, kept apart beside the setting in use.
    expect(optionsFor({ commandsNetwork: 'allow', useAgentsHome: false, webSearch: true }, 'allow', 'ask')).toEqual({ commandsNetwork: 'allow', commandsNetworkChosen: 'ask', useAgentsHome: false, webSearch: true })
    // Switching the model when pairing: kept, set, and left out while off.
    expect(optionsFor({ commandsNetwork: 'ask', useAgentsHome: false, allowSwitch: true }, 'ask')).toEqual({ commandsNetwork: 'ask', useAgentsHome: false, allowSwitch: true })
    expect(optionsFor({ commandsNetwork: 'ask', useAgentsHome: false, allowSwitch: true }, 'ask', undefined, undefined, false)).toEqual({ commandsNetwork: 'ask', useAgentsHome: false })
    expect(optionsFor(undefined, 'ask', undefined, undefined, true)).toEqual({ commandsNetwork: 'ask', useAgentsHome: false, allowSwitch: true })
  })

  it("takes the model from the server: its ID and images from /health, its context the smallest of this model's presets", () => {
    const server = { url: 'http://YOUR-SERVER.local:8080', health: parseHealth(HEALTH), httpNote: undefined }
    expect(modelOf(server, null, DEFAULT_MODEL)).toEqual({ id: 'qwen3.8-flash-next', contextWindow: 262144, images: true })
    const status = parseStatus({
      presets: [
        { name: 'speed', model: 'qwen3.8-flash-next:speed', context: 262144 },
        { name: 'balanced', model: 'qwen3.8-flash-next:balanced', context: 131072 },
        { name: 'other', model: 'another-model:x', context: 8192 },
      ],
    })
    expect(modelOf(server, status, DEFAULT_MODEL).contextWindow).toBe(131072)
    expect(modelOf({ ...server, health: parseHealth({ service: 'strata', gateway: '0.1.0' }) }, null, DEFAULT_MODEL)).toEqual(DEFAULT_MODEL)
  })

  it("keeps the server's own name with the model choice, whatever runs, and counts the dense preset's context among its presets", () => {
    const server = { url: 'http://YOUR-SERVER.local:8080', health: parseHealth(HEALTH), httpNote: undefined }
    // As Outcrop with the model choice answers while dense runs four at once: /health's model stays the server's name.
    const status = parseStatus({
      engine: { model: 'qwen3.8-flash-next', running_model: 'qwen3.8-27b', preset: 'dense', context: 32768 },
      presets: [
        { name: 'speed', model: 'qwen3.8-flash-next:speed', model_id: 'qwen3.8-flash-next', context: 262144 },
        { name: 'dense', model: 'qwen3.8-flash-next:dense', model_id: 'qwen3.8-27b', context: 32768 },
      ],
    })
    expect(modelOf(server, status, DEFAULT_MODEL)).toEqual({ id: 'qwen3.8-flash-next', contextWindow: 32768, images: true })
  })

  it('reads a token file that holds the token alone, and says what is wrong with one that does not, never quoting it', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'fieldbook-token-'))
    try {
      writeFileSync(join(folder, 'ok'), `  ${TOKEN}\n`)
      expect(await readTokenFile(join(folder, 'ok'))).toBe(TOKEN)
      writeFileSync(join(folder, 'two'), `${TOKEN}\nsecond line\n`)
      await expect(readTokenFile(join(folder, 'two'))).rejects.toThrow(/holds more than a token/)
      await expect(readTokenFile(join(folder, 'two'))).rejects.not.toThrow(TOKEN)
      writeFileSync(join(folder, 'empty'), '\n')
      await expect(readTokenFile(join(folder, 'empty'))).rejects.toThrow(/is empty/)
      await expect(readTokenFile(join(folder, 'none'))).rejects.toThrow(/cannot be read: ENOENT/)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('lists every step with its exit code in its help, and in the command\'s', () => {
    for (const code of ['10', '11', '12', '13', '14', '15', '16']) {
      expect(SETUP_HELP).toMatch(new RegExp(`\\n  ${code}  [1-7]\\. `))
      expect(HELP).toMatch(new RegExp(`\\n  ${code}   setup( or update)?: `))
    }
  })
})

describe('fieldbook setup, run with a server of the test\'s own', () => {
  let server: Server
  let url = ''
  let root = ''
  let bundle = ''
  /** The Authorization header of each request the server had, or "-". */
  const authorizations: string[] = []
  let health: Record<string, unknown> = HEALTH
  /** What the status says the token may use. */
  let scopes = ['inference']

  beforeAll(async () => {
    server = createServer((request, response) => {
      authorizations.push(request.headers.authorization ?? '-')
      if (request.url === '/health') return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(health))
      if (request.url === '/v1/models') {
        const ok = request.headers.authorization === `Bearer ${TOKEN}`
        return void response.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }).end(ok ? '{"data":[{"id":"qwen3.8-flash-next"}]}' : '{}')
      }
      if (request.url === '/v1/outcrop/status' && request.headers.authorization === `Bearer ${TOKEN}` && Array.isArray(health['features'])) {
        return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ you: { token: { name: 'pc', scopes } } }))
      }
      response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    authorizations.length = 0
    health = HEALTH
    scopes = ['inference']
    root = mkdtempSync(join(tmpdir(), 'fieldbook-setup-'))
    // The release bundle as setup.sh runs it: the core, with its pin and Fieldbook's guard plugin beside it.
    bundle = join(root, 'bundle')
    mkdirSync(join(bundle, 'pin'), { recursive: true })
    mkdirSync(join(bundle, 'dsh-plugins'))
    writeFileSync(join(bundle, 'fieldbook.js'), '// the core\n')
    for (const name of PIN_COPY) writeFileSync(join(bundle, 'pin', name), readFileSync(join(REPO_PIN, name)))
    writeFileSync(join(bundle, 'dsh-plugins', 'fieldbook-guard.mjs'), readFileSync(fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))))
    mkdirSync(join(root, 'home'))
    writeFileSync(join(root, 'token'), `${TOKEN}\n`)
  })

  afterEach(() => {
    vi.mocked(checkSandbox).mockImplementation(realCheckSandbox)
    vi.mocked(checkSeatbelt).mockImplementation(realCheckSeatbelt)
    rmSync(root, { recursive: true, force: true })
  })

  function io(env: NodeJS.ProcessEnv = {}): Io & { stdout: string; stderr: string } {
    const captured = {
      stdout: '',
      stderr: '',
      out: (text: string) => {
        captured.stdout += text
      },
      err: (text: string) => {
        captured.stderr += text
      },
      env: { FIELDBOOK_HOME: join(root, 'fb'), HOME: join(root, 'home'), PATH: process.env['PATH'], FIELDBOOK_SOCKET_ROOTS: join(root, 'sockets'), ...env },
      cwd: root,
      interactive: false,
      sharedTerminal: false,
      script: join(bundle, 'fieldbook.js'),
    }
    return captured
  }

  it('takes --network per-site, every-site or off, and refuses anything else', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--network', 'sometimes'], out)).toBe(EXIT.usage)
    expect(out.stderr).toContain('--network is per-site, every-site or off.')
    vi.mocked(checkSandbox).mockResolvedValue(WORKS)
    const off = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token', '--network', 'off'], off)).toBe(EXIT.ok)
    expect(off.stdout).toMatch(/Would write config\.json: server http:\/\/127\.0\.0\.1:\d+, commands have no network/)
    // Without a sandbox, commands may use the network whatever was chosen, and setup says so; the choice is kept.
    vi.mocked(checkSandbox).mockResolvedValue(MISSING)
    vi.mocked(checkSeatbelt).mockResolvedValue({ kind: 'missing', sandboxExec: undefined, unusable: {} })
    const none = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token', '--network', 'off'], none)).toBe(EXIT.ok)
    expect(none.stdout).toMatch(/Would write config\.json: server http:\/\/127\.0\.0\.1:\d+, commands may use the network \("Allowed"\)/)
    expect(none.stdout).toContain('This computer\'s sandbox cannot give the setting you chose (off), which is kept for when it can; until then commands may use the network ("Allowed").')
  })

  it('says a setting asked for with --network as it is, with no reason of its own', async () => {
    vi.mocked(checkSandbox).mockResolvedValue(WORKS)
    // A setup of before, with "Ask per site" (the default), in a home of Fieldbook's.
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    await saveConfig(paths.configJson, defaultConfig(url))
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
    const off = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token', '--network', 'off'], off)).toBe(EXIT.ok)
    expect(off.stdout).toContain('"Commands and the network" is now: commands have no network, and ask to run outside the sandbox when they need it ("Off").')
    expect(off.stdout).not.toMatch(/proxy cannot run in the sandbox here/)
  })

  /** The events a run with --events wrote on its stdout: every line one JSON object. */
  function events(stdout: string): Record<string, unknown>[] {
    return stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  it('with --events, says where it is in JSON on stdout and what a person reads on stderr, never the token', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--events', '--server', url, '--token-file', 'token', '--web-search', 'on', '--network', 'every-site'], out)).toBe(EXIT.ok)
    const said = events(out.stdout)
    expect(said.filter((event) => event['type'] === 'step').map((event) => event['step'])).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(said).toContainEqual({ type: 'token', name: null, scopes: null })
    expect(said).toContainEqual(expect.objectContaining({ type: 'server', url, model: 'qwen3.8-flash-next', context: 262144 }))
    expect(said).toContainEqual({ type: 'web', on: true })
    expect(said).toContainEqual(expect.objectContaining({ type: 'network', chosen: 'every-site' }))
    expect(said).toContainEqual(expect.objectContaining({ type: 'sandbox' }))
    expect(said.at(-1)).toEqual({ type: 'done', code: 0 })
    expect(out.stderr).toMatch(/^Fieldbook setup 0\.1\.0: a dry run/)
    expect(out.stderr).toMatch(/Would write config\.json/)
    expect(out.stdout + out.stderr).not.toContain(TOKEN)
  })

  it('takes the token from stdin with --token-stdin and --events, and from nowhere else', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--events', '--server', url, '--token-stdin'], { ...out, stdinLine: async () => `${TOKEN}\r` })).toBe(EXIT.ok)
    expect(out.stderr).toMatch(/✓ The server accepts the token\. Would store it in /)
    expect(authorizations).toContain(`Bearer ${TOKEN}`)
    expect(out.stdout + out.stderr).not.toContain(TOKEN)
    const none = io()
    expect(await main(['setup', '--dry-run', '--events', '--server', url, '--token-stdin'], { ...none, stdinLine: async () => '' })).toBe(EXIT.token)
    expect(events(none.stdout)).toContainEqual({ type: 'failed', code: EXIT.token, message: 'No token came on stdin.', fix: [] })
    const plain = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-stdin'], plain)).toBe(EXIT.usage)
    expect(plain.stderr).toContain('--token-stdin is for a program that runs setup with --events')
  })

  it('installs alone with --install-only: steps 1, 2 and 7, no server, and refuses what connects to one', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--events', '--install-only'], out)).toBe(EXIT.ok)
    expect(events(out.stdout).filter((event) => event['type'] === 'step').map((event) => event['step'])).toEqual([1, 2, 7])
    expect(authorizations).toEqual([])
    for (const extra of [['--server', url], ['--pair'], ['--web-search', 'on'], ['--network', 'off'], ['--http']]) {
      const refused = io()
      expect(await main(['setup', '--dry-run', '--install-only', ...extra], refused)).toBe(EXIT.usage)
      expect(refused.stderr).toContain('--install-only installs and connects to no server')
    }
  })

  it('takes --web-search on or off, keeps what config.json has when it is not given, and refuses anything else', async () => {
    const wrong = io()
    expect(await main(['setup', '--dry-run', '--events', '--server', url, '--token-file', 'token', '--web-search', 'yes'], wrong)).toBe(EXIT.usage)
    expect(events(wrong.stdout)).toEqual([{ type: 'failed', code: EXIT.usage, message: '--web-search is on or off.', fix: [] }, { type: 'done', code: EXIT.usage }])
    const off = io()
    expect(await main(['setup', '--dry-run', '--events', '--server', url, '--token-file', 'token'], off)).toBe(EXIT.ok)
    expect(events(off.stdout)).toContainEqual({ type: 'web', on: false })
    expect(optionsFor({ commandsNetwork: 'ask', useAgentsHome: false, webSearch: true }, 'ask', undefined, false)).toEqual({ commandsNetwork: 'ask', useAgentsHome: false })
    expect(optionsFor({ commandsNetwork: 'ask', useAgentsHome: false }, 'ask', undefined, true)).toEqual({ commandsNetwork: 'ask', useAgentsHome: false, webSearch: true })
  })

  it('with --dry-run, says what it would do in every step, and writes nothing at all', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token'], out)).toBe(EXIT.ok)
    expect(out.stdout).toMatch(/^Fieldbook setup 0\.1\.0: a dry run, which writes nothing and starts nothing\n/)
    expect(out.stdout).toMatch(/Node 24\.22\.3 is not in .* yet: setup\.sh puts it there before it runs this\./)
    expect(out.stdout).toMatch(/Would install DeepSeek Harness 0\.2\.2-rc\.5 in .* with npm, from Fieldbook's lockfile/)
    expect(out.stdout).toContain(`✓ ${url} is an Outcrop server (gateway 0.1.0, model qwen3.8-flash-next, 262,144 tokens of context)`)
    expect(out.stdout).toMatch(/✓ The server accepts the token\. Would store it in /)
    expect(out.stdout).toMatch(/Would write config\.json: server http:\/\/127\.0\.0\.1:\d+, commands (reach the network only through Fieldbook's proxy, which asks you for each site \("Ask per site"\)|have no network, and ask to run outside the sandbox when they need it \("Off"\)|may use the network \("Allowed"\))/)
    expect(out.stdout).toMatch(/Would check DeepSeek Harness's configuration/)
    expect(out.stdout).toMatch(/Would install the fieldbook command/)
    expect(out.stdout).toMatch(/A dry run: nothing was written or started\.\n/)
    expect(out.stdout).not.toContain(TOKEN)
    expect(existsSync(join(root, 'fb'))).toBe(false)
    expect(readdirSync(join(root, 'home'))).toEqual([])
  })

  it.skipIf(existsSync(SANDBOX_EXEC))("on macOS, says the Mac's system, tries macOS's sandbox rather than bwrap, and offers Apple's git", async () => {
    // A PATH of the test's own, with no git on it: what this computer has does not count.
    mkdirSync(join(root, 'empty-bin'))
    const out = io({ PATH: join(root, 'empty-bin') })
    expect(await main(['setup', '--dry-run', '--fix-sandbox', '--server', url, '--token-file', 'token'], { ...out, platform: 'darwin', macosVersion: '15.5', undoGit: async () => undefined })).toBe(EXIT.ok)
    expect(out.stdout).toMatch(/✓ macOS 15\.5 on (x86-64|arm64)\n/)
    expect(out.stdout).toContain("git is not installed: Fieldbook's undo needs it.")
    // The fieldbook command's folder, FIELDBOOK_HOME's here: how to add it in ~/.zprofile, quoted.
    expect(out.stdout).toContain(zprofileCommand(join(root, 'fb', 'bin')))
    expect(out.stdout).not.toMatch(/glibc|bwrap|bubblewrap|AppArmor stops/)
    expect(out.stdout).toContain("--fix-sandbox is for Linux's AppArmor; macOS's sandbox needs nothing added.")
    expect(out.stdout).toContain(`! The sandbox cannot start: ${SANDBOX_EXEC} is not on this Mac.`)
    expect(out.stdout).toContain('xcode-select --install')
    expect(existsSync(join(root, 'fb'))).toBe(false)
  })

  it('refuses a macOS older than 13.5 at step 1, as setup.sh does before Node runs', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token'], { ...out, platform: 'darwin', macosVersion: '13.4' })).toBe(EXIT.system)
    expect(out.stdout).toContain('This Mac has macOS 13.4; the Node that Fieldbook runs on needs macOS 13.5 or newer.')
  })

  it.each([
    ['without a server, and no terminal to ask on', ['setup', '--dry-run', '--token-file', 'token'], EXIT.server, /No server was given\.\n.*--server YOUR-SERVER\.local/s],
    ['with a server that does not answer', ['setup', '--dry-run', '--server', 'http://127.0.0.1:9', '--token-file', 'token'], EXIT.server, /Can't reach 127\.0\.0\.1:9/],
    ['with a token the server refuses', ['setup', '--dry-run', '--server', '%URL%', '--token-file', 'bad'], EXIT.token, /The token did not work: The server does not accept this token/],
    ['without a token, and no terminal to ask on', ['setup', '--dry-run', '--server', '%URL%'], EXIT.token, /This computer has no token for the server\.\n.*--token-file FILE/s],
  ])('stops %s, with the step\'s exit code and what to do', async (_what, argv, code, said) => {
    writeFileSync(join(root, 'bad'), 'lls_TESTTEST_not_this_one\n')
    const out = io()
    expect(await main(argv.map((arg) => (arg === '%URL%' ? url : arg)), out)).toBe(code)
    expect(out.stdout).toMatch(said)
    expect(out.stdout).toMatch(/✗ /)
    expect(out.stdout).not.toContain('lls_TESTTEST')
  })

  it('stops at once while another setup runs in the home, says so, and lets go of no lock but its own', async () => {
    const other = spawn('sleep', ['60'], { stdio: 'ignore' })
    try {
      mkdirSync(join(root, 'fb', 'data'), { recursive: true })
      writeFileSync(join(root, 'fb', 'data', 'made-folders'), '')
      writeFileSync(join(root, 'fb', 'data', 'setup.lock'), `${other.pid}\n`)
      const out = io()
      expect(await main(['setup', '--events', '--server', url, '--token-file', 'token', '--yes'], out)).toBe(EXIT.setupRunning)
      expect(events(out.stdout)).toContainEqual({ type: 'failed', code: 17, reason: 'setup-running', message: `Fieldbook's setup is running already (process ${other.pid}), in another window or a terminal. Wait for it to end, then run setup again. If no setup is running (one was stopped by force, and another program has its process ID now), remove ${join(root, 'fb', 'data', 'setup.lock')}, then run setup again.`, fix: [] })
      expect(readFileSync(join(root, 'fb', 'data', 'setup.lock'), 'utf8')).toBe(`${other.pid}\n`)
    } finally {
      const gone = new Promise((resolve) => other.once('exit', resolve))
      other.kill()
      await gone
    }
    // Once it is gone, a run takes the lock, and lets it go as it ends.
    const out = io()
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], out)).toBe(EXIT.system)
    expect(existsSync(join(root, 'fb', 'data', 'setup.lock'))).toBe(false)
  })

  it('lets go of its lock at once on a stop signal while no step stops by itself, and ends with 130', async () => {
    const lock = join(root, 'fb', 'data', 'setup.lock')
    const ended: { code: number; lockThere: boolean }[] = []
    // A stop signal as soon as the run listens for one: it holds its lock then.
    const signals = { on: (listener: (signal: 'SIGTERM') => void) => (queueMicrotask(() => listener('SIGTERM')), () => undefined) }
    const out = io()
    await main(['setup', '--server', url, '--token-file', 'token', '--yes'], { ...out, signals, exit: (code) => void ended.push({ code, lockThere: existsSync(lock) }) })
    expect(ended).toEqual([{ code: EXIT.cancelled, lockThere: false }])
  })

  it('stops at step 1 when Node is not where setup.sh puts it', async () => {
    const out = io()
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], out)).toBe(EXIT.system)
    expect(out.stdout).toMatch(/✗ Node 24\.22\.3 is not installed in .*\n {5}Run setup\.sh from Fieldbook's release bundle/)
    // The run's log, with what it printed.
    expect(readFileSync(join(root, 'fb', 'state', 'setup.log'), 'utf8')).toMatch(/--- fieldbook setup 0\.1\.0, .*, options: --server http:\/\/127\.0\.0\.1:\d+ --token-file .*token --yes\n/)
  })

  it('notes the folders it is about to make before it makes any, so that a run that stops early loses none', async () => {
    const fb = join(root, 'a', 'b', 'fb')
    const out = io({ FIELDBOOK_HOME: fb })
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], out)).toBe(EXIT.system)
    expect(readFileSync(join(fb, 'data', 'made-folders'), 'utf8')).toBe([join(root, 'a'), join(root, 'a', 'b'), fb, join(fb, 'bin')].map((folder) => `${folder}\n`).join(''))
    // A second run adds to the note, and keeps what it named.
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], io({ FIELDBOOK_HOME: fb }))).toBe(EXIT.system)
    expect(readFileSync(join(fb, 'data', 'made-folders'), 'utf8')).toContain(`${join(root, 'a')}\n`)
  })

  it.each([
    ['the home folder', (home: string) => home, /FIELDBOOK_HOME is .*home, your home folder\./],
    ['a folder that holds the home folder', (home: string) => dirname(home), /FIELDBOOK_HOME is .*, a folder that holds your home folder\./],
    ['a link to the home folder', (home: string) => { const link = join(dirname(home), 'link-home'); if (!existsSync(link)) symlinkSync(home, link); return link }, /FIELDBOOK_HOME is .*link-home, your home folder\./],
  ])('refuses a FIELDBOOK_HOME that is %s, and writes nothing', async (_what, choose, said) => {
    const home = join(root, 'home')
    const before = readdirSync(home)
    const out = io({ FIELDBOOK_HOME: choose(home) })
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], out)).toBe(EXIT.system)
    expect(out.stdout).toMatch(said)
    expect(out.stdout).toMatch(/Give it a new folder of its own, such as FIELDBOOK_HOME=.*\/fieldbook\./)
    expect(readdirSync(home)).toEqual(before)
    expect(existsSync(join(home, 'state'))).toBe(false)
  })

  it("refuses a FIELDBOOK_HOME that holds data, config, state or cache that are not Fieldbook's, and takes one an earlier run made", async () => {
    const fb = join(root, 'fb')
    mkdirSync(join(fb, 'state'), { recursive: true })
    writeFileSync(join(fb, 'state', 'mine.log'), 'mine')
    const out = io()
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], out)).toBe(EXIT.system)
    expect(out.stdout).toMatch(/FIELDBOOK_HOME, .*fb, already holds state, and they are not Fieldbook's/)
    expect(existsSync(join(fb, 'data'))).toBe(false)
    // An earlier run's note of what it made says the folders are Fieldbook's.
    mkdirSync(join(fb, 'data'))
    writeFileSync(join(fb, 'data', 'made-folders'), '')
    const again = io()
    expect(await main(['setup', '--server', url, '--token-file', 'token', '--yes'], again)).toBe(EXIT.system)
    expect(again.stdout).toMatch(/✗ Node 24\.22\.3 is not installed/)
  })

  it('sends the stored token only to the server it was stored for, and asks for that one\'s own otherwise', async () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    await writeToken(paths.credentialsFile, TOKEN)
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'token-for'), 'your-server.local\n')
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', url], out)).toBe(EXIT.token)
    expect(out.stdout).toMatch(/✗ This computer's token was stored for http:\/\/your-server\.local, so Fieldbook does not send it to http:\/\/127\.0\.0\.1:\d+\.\n {5}Give the token for http:\/\/127\.0\.0\.1:\d+: --token-file FILE/)
    expect(authorizations.every((header) => header === '-')).toBe(true)
    // Stored for this one, it is used.
    writeFileSync(join(paths.dataDir, 'token-for'), '127.0.0.1\n')
    const again = io()
    expect(await main(['setup', '--dry-run', '--server', url], again)).toBe(EXIT.ok)
    expect(again.stdout).toContain("✓ The server accepts this computer's token; it is stored in")
  })

  /** A home whose stored token is for the test server: as a setup that ran before left it. */
  async function storedToken(token: string): Promise<void> {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    await writeToken(paths.credentialsFile, token)
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'token-for'), '127.0.0.1\n')
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
  }

  it('pairs again with --pair --web-search on where the server says the stored token may not use the web tools, and not where it may', async () => {
    health = { ...HEALTH, features: ['status', 'pairing'], pairing: 'open' }
    await storedToken(TOKEN)
    const lacking = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--web-search', 'on'], lacking)).toBe(EXIT.ok)
    expect(lacking.stdout).toContain("--pair with web search on: the server says this computer's token may not use the web tools, so Fieldbook pairs again, asking for them too.")
    expect(lacking.stdout).toContain('Would pair this computer with 127.0.0.1')
    scopes = ['inference', 'web']
    const having = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--web-search', 'on'], having)).toBe(EXIT.ok)
    expect(having.stdout).not.toContain('Would pair')
    expect(having.stdout).toContain("✓ The server accepts this computer's token")
    // Without web search on, a stored token that fits is kept.
    scopes = ['inference']
    const plain = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair'], plain)).toBe(EXIT.ok)
    expect(plain.stdout).not.toContain('Would pair')
  })

  it('pairs again with --pair --allow-switch on where the stored token may not switch the model, only on a server that offers it', async () => {
    health = { ...HEALTH, features: ['status', 'pairing', 'switch'], pairing: 'open' }
    await storedToken(TOKEN)
    scopes = ['inference']
    const lacking = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--allow-switch', 'on'], lacking)).toBe(EXIT.ok)
    expect(lacking.stdout).toContain("--pair, with switching the model allowed: the server says this computer's token may not switch its model, so Fieldbook pairs again, asking for that too.")
    expect(lacking.stdout).toContain("Would pair this computer with 127.0.0.1: ask for a token under its name, asking that it may switch the server's model too,")
    scopes = ['inference', 'switch']
    const having = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--allow-switch', 'on'], having)).toBe(EXIT.ok)
    expect(having.stdout).not.toContain('Would pair')
    // Not asked for by default.
    scopes = ['inference']
    const plain = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair'], plain)).toBe(EXIT.ok)
    expect(plain.stdout).not.toContain('Would pair')
  })

  it('keeps switching the model asked for when config.json says so, and says when the server cannot be asked', async () => {
    health = { ...HEALTH, features: ['status', 'pairing', 'switch'], pairing: 'open' }
    await storedToken(TOKEN)
    scopes = ['inference']
    // Chosen once and kept in config.json: asked for again without the option, and not with it off.
    const config = defaultConfig(url)
    await saveConfig(fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') }).configJson, { ...config, options: { ...config.options, allowSwitch: true } })
    const kept = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair'], kept)).toBe(EXIT.ok)
    expect(kept.stdout).toContain('Would pair this computer with 127.0.0.1: ask for a token under its name, asking that it may switch')
    const off = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--allow-switch', 'off'], off)).toBe(EXIT.ok)
    expect(off.stdout).not.toContain('Would pair')
    // An older server, without the switch: not asked for, and said so when pairing.
    health = { ...HEALTH, features: ['status', 'pairing'], pairing: 'open' }
    const older = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--allow-switch', 'on'], older)).toBe(EXIT.ok)
    expect(older.stdout).not.toContain('Would pair')
    rmSync(join(root, 'fb'), { recursive: true, force: true })
    const fresh = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair', '--allow-switch', 'on'], fresh)).toBe(EXIT.ok)
    expect(fresh.stdout).toContain("Switching the model: 127.0.0.1 cannot be asked to switch its model (its Outcrop is older than that), so the token is not asked for it.")
    expect(fresh.stdout).toContain('Would pair this computer with 127.0.0.1: ask for a token under its name, show the code')
  })

  it('pairs anew with --pair, without a terminal, where the server refuses the stored token', async () => {
    health = { ...HEALTH, features: ['status', 'pairing'], pairing: 'open' }
    await storedToken('lls_TESTTEST_refused_token_000000000000000')
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--pair'], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain('The server does not accept the token this computer has')
    expect(out.stdout).toContain('Would pair this computer with 127.0.0.1')
    // Without --pair and no terminal, it says what to do instead.
    const without = io()
    expect(await main(['setup', '--dry-run', '--server', url], without)).toBe(EXIT.token)
    expect(without.stdout).toMatch(/✗ The token this computer has did not work/)
  })

  it("shows none of the control characters the server's answers hold", async () => {
    health = { ...HEALTH, model: 'qwen\u001b]0;TITLE\u0007\u001b[2K\rFAKE‮LINE' }
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token'], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain('model qwen]0;TITLE[2KFAKE<U+202E>LINE')
    // eslint-disable-next-line no-control-regex -- the characters that must not be there
    expect(out.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‮]/)
  })

  it('stops when the pin beside the core is not the one it was built with', async () => {
    writeFileSync(join(bundle, 'pin', 'rows-web.json'), '[]')
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', url], out)).toBe(EXIT.install)
    expect(out.stdout).toMatch(/not the ones this Fieldbook was built with\. Download Fieldbook's release bundle again\./)
  })

  it('refuses options it does not take, and --https with --http', async () => {
    expect(await main(['setup', '--https', '--http'], io())).toBe(EXIT.usage)
    expect(await main(['setup', 'now'], io())).toBe(EXIT.usage)
    const help = io()
    expect(await main(['setup', '--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(SETUP_HELP)
  })
})
