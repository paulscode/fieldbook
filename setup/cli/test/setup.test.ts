import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_MODEL, fieldbookPaths, parseHealth, parseStatus, writeToken } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { commandsNetwork, modelOf, networkChangeNote, optionsFor, readTokenFile, SETUP_HELP } from '../src/commands/setup.ts'
import { EXIT } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { PIN_COPY } from '../src/core.ts'
import { HELP, main } from '../src/main.ts'
import type { SandboxFinding } from '../src/sandbox.ts'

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

  it('says what changed in the setting, and why', () => {
    expect(networkChangeNote('allow', 'every-site')).toMatch(/"Every site" replaces/)
    expect(networkChangeNote('per-site', 'ask')).toMatch(/proxy cannot run in the sandbox here/)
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

  beforeAll(async () => {
    server = createServer((request, response) => {
      authorizations.push(request.headers.authorization ?? '-')
      if (request.url === '/health') return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(health))
      if (request.url === '/v1/models') {
        const ok = request.headers.authorization === `Bearer ${TOKEN}`
        return void response.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }).end(ok ? '{"data":[{"id":"qwen3.8-flash-next"}]}' : '{}')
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
    const off = io()
    expect(await main(['setup', '--dry-run', '--server', url, '--token-file', 'token', '--network', 'off'], off)).toBe(EXIT.ok)
    expect(off.stdout).toMatch(/Would write config\.json: server http:\/\/127\.0\.0\.1:\d+, commands have no network/)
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
