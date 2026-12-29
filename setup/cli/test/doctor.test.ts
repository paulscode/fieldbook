import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import type { AddressInfo, Server as SocketServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig, extraSocketsOf, fieldbookPaths, markStoppedOnPurpose, parseStatus, readInstall, SANDBOX_EXEC, saveConfig, writeInstall, writeToken } from '@fieldbook/shared'
import type { FieldbookConfig, FieldbookPaths, OutcropStatus } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DOCTOR_HELP, runChecks, statusWords, WEB_SCOPE_FIX, webScopeCheck } from '../src/commands/doctor.ts'
import { EXIT } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { PIN_COPY } from '../src/core.ts'
import { main } from '../src/main.ts'
import { dshBwrapArguments, findBwrap } from '../src/sandbox.ts'
import { testFolder } from '../../../shared/test/test-folder.ts'

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
const REPO_GUARD = fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))
// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
let HEALTH: Record<string, unknown> = { status: 'ok', service: 'strata', model: 'qwen3.8-flash-next', max_context: 262144, images: true, loaded: true, api_key: true, auth: 'enforced', gateway: '0.1.0', features: ['status'] }
const STATUS = { engine: { state: 'ready', preset: 'speed' }, speed: { reads_tok_s: 198.4, writes_tok_s: 44 }, you: { token: { name: 'your-laptop', scopes: ['inference'] } } }

/** Whether bwrap can make its sandbox here (not on stock Ubuntu 24.04 without the profile, nor in most containers). */
function bwrapWorks(): boolean {
  const bwrap = findBwrap(process.env)
  if (bwrap === undefined) return false
  const folder = realpathSync(tmpdir())
  return spawnSync(bwrap, [...dshBwrapArguments(folder), '--unshare-net', '--', 'true'], { timeout: 10_000 }).status === 0
}

let server: Server
let url = ''
let root = ''
let paths: FieldbookPaths

beforeAll(async () => {
  server = createServer((request, response) => {
    const json = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const ok = request.headers.authorization === `Bearer ${TOKEN}`
    if (request.url === '/health') return json(200, HEALTH)
    if (request.url === '/v1/models') return ok ? json(200, { data: [{ id: 'qwen3.8-flash-next' }] }) : json(401, { error: { message: 'no' } })
    if (request.url === '/v1/outcrop/status') return ok ? json(200, STATUS) : json(401, {})
    json(404, {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  root = mkdtempSync(join(testFolder(), 'fieldbook-doctor-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
  mkdirSync(join(root, 'home'))
  mkdirSync(join(root, 'bundle', 'pin'), { recursive: true })
  writeFileSync(join(root, 'bundle', 'fieldbook.js'), '// the core\n')
  for (const name of PIN_COPY) writeFileSync(join(root, 'bundle', 'pin', name), readFileSync(join(REPO_PIN, name)))
  mkdirSync(join(root, 'bundle', 'dsh-plugins'))
  writeFileSync(join(root, 'bundle', 'dsh-plugins', 'fieldbook-guard.mjs'), readFileSync(REPO_GUARD))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function io(): Io & { stdout: string; stderr: string } {
  const captured = {
    stdout: '',
    stderr: '',
    out: (text: string) => {
      captured.stdout += text
    },
    err: (text: string) => {
      captured.stderr += text
    },
    env: { FIELDBOOK_HOME: join(root, 'fb'), HOME: join(root, 'home'), PATH: process.env['PATH'], FIELDBOOK_SOCKET_ROOTS: join(root, 'sockets') },
    cwd: root,
    interactive: false,
    sharedTerminal: false,
    script: join(root, 'bundle', 'fieldbook.js'),
  }
  return captured
}

/** A Fieldbook home as setup leaves it, but with a dsh that is not there: its install check fails, and nothing starts. */
async function setUp(sandbox: { bwrap: string; extraSockets: string[] } | { seatbelt: string } | null = null, token = TOKEN): Promise<void> {
  await saveConfig(paths.configJson, defaultConfig(url))
  await writeInstall(paths.installJson, { version: 1, node: { path: join(paths.nodeDir('24.22.3'), 'bin', 'node'), version: '24.22.3' }, dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' }, core: { pin: join(root, 'bundle', 'pin'), guard: join(root, 'bundle', 'dsh-plugins', 'fieldbook-guard.mjs') }, sandbox })
  await writeToken(paths.credentialsFile, token)
}

describe('fieldbook doctor', () => {
  it('says Fieldbook is not set up, with exit code 3, and checks nothing else', async () => {
    const out = io()
    expect(await main(['doctor'], out)).toBe(EXIT.notSetUp)
    expect(out.stdout).toContain("✗ Fieldbook is not set up on this computer.\n     Run setup.sh from Fieldbook's release bundle, or fieldbook setup.\n")
    const help = io()
    expect(await main(['doctor', '--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(DOCTOR_HELP)
    // --deep is one of its options (read every file of DeepSeek Harness), not a mistake on the command line.
    expect(DOCTOR_HELP).toMatch(/\n {2}--deep {6}read every file of DeepSeek Harness again against its list/)
    expect(await main(['doctor', '--deep'], io())).toBe(EXIT.notSetUp)
  })

  it('says Fieldbook is installed and not connected where setup --install-only ran, and checks the rest', async () => {
    await setUp()
    rmSync(paths.configJson)
    rmSync(paths.credentialsFile)
    const out = io()
    expect(await main(['doctor'], out)).toBe(EXIT.failed)
    expect(out.stdout).toContain("✗ Fieldbook is installed, and not connected to a server yet.\n     Connect it to your Outcrop server: Connect in VS Code's Fieldbook panel, or fieldbook setup --server NAME --pair.\n")
    expect(out.stdout).not.toMatch(/config\.json is missing|has no token|not set up on this computer/)
    // The rest is checked as it is: the install, the sandbox, the agent.
    expect(out.stdout).toMatch(/✗ The install is not as Fieldbook put it\./)
    expect(out.stdout).toMatch(/The agent is not running/)
  })

  it("checks the token and the server, with the preset and speeds from the server's status, and fails on what does not work", async () => {
    await setUp()
    const out = io()
    expect(await main(['doctor'], out)).toBe(EXIT.failed)
    expect(out.stdout).toContain(`✓ config.json is valid: server ${url}, commands reach the network only through Fieldbook's proxy, which asks you for each site ("Ask per site")\n`)
    expect(out.stdout).toContain('✓ The server accepts this computer\'s token (it is called "your-laptop" there, and may use: inference)\n')
    expect(out.stdout).toContain(`✓ The server answers: ${url}, Outcrop (gateway 0.1.0, model qwen3.8-flash-next), over plain HTTP; preset speed; it reads about 198 tokens a second and writes about 44\n`)
    // The install is not there: that matters, and says what to do.
    expect(out.stdout).toMatch(/✗ The install is not as Fieldbook put it\.\n.*DeepSeek Harness is not whole.*\n.*Run fieldbook update: it installs it again\./)
    expect(out.stdout).toMatch(/✓ The agent is not running; it starts when VS Code or fieldbook run needs it\n/)
    // Stopped on purpose, windows do not start it: doctor says so, and what does.
    await markStoppedOnPurpose(paths, 'fieldbook agent stop')
    const stopped = io()
    await main(['doctor'], stopped)
    expect(stopped.stdout).toContain('✓ The agent is stopped (fieldbook agent stop): VS Code windows do not start it by themselves; Start the agent there, fieldbook agent start or fieldbook run starts it\n')
    expect(out.stdout).toMatch(/\nSomething that matters is not working: the lines marked ✗ say what to do\.\n$/)
    expect(out.stdout).not.toContain(TOKEN)
  })

  it("says when Fieldbook's guard plugin is missing or not the one built in, and what to do", async () => {
    await setUp()
    const guard = join(root, 'bundle', 'dsh-plugins', 'fieldbook-guard.mjs')
    const first = io()
    await main(['doctor'], first)
    expect(first.stdout).not.toContain("Fieldbook's guard")
    writeFileSync(guard, `${readFileSync(REPO_GUARD, 'utf8')} `)
    const changed = io()
    expect(await main(['doctor'], changed)).toBe(EXIT.failed)
    expect(changed.stdout).toContain(`Fieldbook's guard, ${guard}, is not the one this Fieldbook was built with: it was changed.`)
    expect(changed.stdout).toContain("Run fieldbook update: it installs Fieldbook's core, and its guard, again.")
    rmSync(guard)
    const missing = io()
    expect(await main(['doctor'], missing)).toBe(EXIT.failed)
    expect(missing.stdout).toContain(`Fieldbook's guard, ${guard}, is missing.`)
  })

  it('warns, on a line of its own, when the data folder is on a network file system, as the agent does', async () => {
    await setUp()
    const local = await runChecks(io(), paths, { question: false, fileSystemOf: async () => undefined })
    expect(local.checks.find((entry) => entry.id === 'data-folder')).toMatchObject({ mark: 'ok', headline: expect.stringContaining('is not on a network file system') })
    const shared = await runChecks(io(), paths, { question: false, fileSystemOf: async () => 'NFS' })
    const line = shared.checks.find((entry) => entry.id === 'data-folder')
    expect(line).toMatchObject({ mark: 'warn', headline: expect.stringMatching(new RegExp(`^Fieldbook's data folder, ${paths.dataDir}, is on a network file system \\(NFS\\)\\.`)) })
    // A warning: it does not make doctor fail by itself, and no other line repeats it.
    expect(shared.checks.filter((entry) => [entry.headline, ...entry.lines].some((text) => text.includes('network file system')))).toEqual([line])
  })

  it('says that Fieldbook is not installed when only config.json is there', async () => {
    await saveConfig(paths.configJson, defaultConfig(url))
    const out = io()
    expect(await main(['doctor'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ Fieldbook is not installed here: .*install\.json is missing, so the privacy check and the sandbox cannot be checked\.\n/)
  })

  it('says a refused token is refused, and what to do', async () => {
    await setUp(null, 'lls_TESTTEST_not_the_one')
    const out = io()
    await main(['doctor'], out)
    expect(out.stdout).toMatch(/✗ The server does not take this computer's token: The server does not accept this token.*\n {5}Give it a token that works: fieldbook setup --token-file FILE\.\n/)
    expect(out.stdout).not.toContain('lls_TESTTEST')
  })

  it('does not send the token to a server other than the one it was stored for', async () => {
    await setUp()
    writeFileSync(join(paths.dataDir, 'token-for'), 'your-server.local\n')
    const out = io()
    expect(await main(['doctor'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ This computer's token was stored for http:\/\/your-server\.local, and config\.json names http:\/\/127\.0\.0\.1:\d+: Fieldbook does not send it there\.\n {5}Give it that server's own token: fieldbook setup --server http:\/\/127\.0\.0\.1:\d+ --token-file FILE\./)
    expect(out.stdout).not.toContain('The server accepts')
  })

  it('says what to do about each failure, once: a damaged install.json, and a credentials file it cannot read', async () => {
    await setUp()
    writeFileSync(paths.installJson, '{ not json')
    writeFileSync(paths.credentialsFile, 'not: [a credentials file', { mode: 0o600 })
    const out = io()
    expect(await main(['doctor'], out)).toBe(EXIT.failed)
    expect(out.stdout.split('Run fieldbook setup again').length - 1).toBe(1)
    expect(out.stdout).toMatch(/✗ .*install\.json is not JSON\.\n {5}Run fieldbook setup again: it writes install\.json anew\./)
    expect(out.stdout).toMatch(/✗ .*\n {5}Give it its token again: fieldbook setup --token-file FILE/)
  })

  it('prints the checks as JSON, and writes a report readable by the person alone, neither with the token', async () => {
    await setUp()
    const json = io()
    await main(['doctor', '--json'], json)
    const parsed = JSON.parse(json.stdout) as { ok: boolean; checks: { id: string; mark: string }[] }
    expect(parsed.ok).toBe(false)
    expect(parsed.checks.map((entry) => entry.id)).toEqual(expect.arrayContaining(['install', 'config', 'token', 'server', 'agent', 'proxy', 'data-folder', 'git']))
    const report = io()
    await main(['doctor', '--report'], report)
    const [file] = readdirSync(paths.stateDir).filter((name) => name.startsWith('doctor-'))
    expect(report.stderr).toContain(`The report is in ${join(paths.stateDir, file ?? '')}.`)
    const text = readFileSync(join(paths.stateDir, file ?? ''), 'utf8')
    expect(text).toMatch(/^Fieldbook doctor 0\.1\.0, /)
    expect(text).toContain('✓ The server accepts')
    expect(text).not.toContain(TOKEN)
    expect(statSync(join(paths.stateDir, file ?? '')).mode & 0o777).toBe(0o600)
  })

  it.skipIf(existsSync(SANDBOX_EXEC))("on macOS, tries macOS's sandbox, and fails when the one setup found no longer works", async () => {
    await setUp({ seatbelt: SANDBOX_EXEC })
    const out = io()
    await main(['doctor'], { ...out, platform: 'darwin', undoGit: async () => '2.50.1' })
    // The report says the Mac's system, and no glibc.
    await main(['doctor', '--report'], { ...io(), platform: 'darwin', macosVersion: '15.5' })
    const [report] = readdirSync(paths.stateDir).filter((name) => name.startsWith('doctor-'))
    expect(readFileSync(join(paths.stateDir, report ?? ''), 'utf8')).toMatch(/^System: macOS 15\.5 on (x86-64|arm64); Node /m)
    expect(out.stdout).toContain(`✗ The sandbox worked when setup ran, and does not now: The sandbox cannot start: ${SANDBOX_EXEC} is not on this Mac.`)
    expect(out.stdout).not.toMatch(/bubblewrap|bwrap|sockets/)
    // The git undo will use, as the shared core finds it (not merely the first on PATH).
    expect(out.stdout).toContain("✓ git 2.50.1 (Fieldbook's undo uses it)")
    // No koffi in this install (nor macOS's calls on this computer): undo and attaching say they are off, and why.
    expect(out.stdout).toMatch(/! Undo and attaching a file are off: they need macOS's folder-relative calls, through koffi, and it cannot be loaded from /)
    // Setup records macOS's sandbox: doctor sends the person to it, as on Linux.
    expect(out.stdout).toContain('Run fieldbook setup again: it uses what works here.')
    // None recorded: what it found, and that commands are not kept off the network.
    await setUp(null)
    const none = io()
    await main(['doctor'], { ...none, platform: 'darwin' })
    expect(none.stdout).toContain(`! The sandbox cannot start: ${SANDBOX_EXEC} is not on this Mac.`)
    expect(none.stdout).toContain('but without the sandbox nothing keeps them off it')
  })

  it.skipIf(!bwrapWorks())('looks for the sockets the sandbox hides again, keeps the new list in install.json, and says what changed', async () => {
    const bwrap = findBwrap(process.env) ?? ''
    const sockets: SocketServer[] = []
    const socket = join(root, 'home', 's.sock')
    const listening = createSocketServer()
    sockets.push(listening)
    await new Promise<void>((resolve) => listening.listen(socket, resolve))
    try {
      await setUp({ bwrap, extraSockets: ['/var/lib/gone/socket'] })
      const out = io()
      await main(['doctor'], out)
      expect(out.stdout).toMatch(/! The sockets the sandbox hides from commands have changed; install\.json has the new list\.\n/)
      expect(out.stdout).toContain(`Now hidden: ${socket}`)
      expect(out.stdout).toContain('No longer there: /var/lib/gone/socket')
      expect(extraSocketsOf((await readInstall(paths.installJson))?.sandbox ?? null)).toContain(socket)
      // And in the list the sandbox script reads when each command starts: the running agent hides it at once.
      expect(readFileSync(join(paths.dataDir, 'hidden-sockets'), 'utf8')).toContain(`${socket}\n`)
      // Looked for again, they are as install.json has them: nothing to say.
      const again = io()
      await main(['doctor'], again)
      expect(again.stdout).not.toContain('have changed')
    } finally {
      await Promise.all(sockets.map((each) => new Promise((resolve) => each.close(resolve))))
    }
  })
})

describe('fieldbook doctor and the server\'s own certificate authority', () => {
  const at = (name: string): string => join(root, name)
  function openssl(...args: string[]): boolean {
    return spawnSync('openssl', args, { encoding: 'utf8' }).status === 0
  }
  /** An authority, and a certificate for 127.0.0.1 it signed, in the test's folder; false without openssl. */
  function authority(name: string, constraints?: string): boolean {
    return (
      openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at(`${name}.key`), '-out', at(`${name}.pem`), '-days', '2', '-subj', `/CN=${name}, throwaway`, '-addext', 'basicConstraints=critical,CA:TRUE', ...(constraints === undefined ? [] : ['-addext', `nameConstraints=critical,${constraints}`])) &&
      openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at(`${name}-server.key`), '-out', at(`${name}-server.csr`), '-subj', '/CN=localhost') &&
      (writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n'), true) &&
      openssl('x509', '-req', '-in', at(`${name}-server.csr`), '-CA', at(`${name}.pem`), '-CAkey', at(`${name}.key`), '-CAcreateserial', '-out', at(`${name}-server.pem`), '-days', '1', '-extfile', at('san.cnf'))
    )
  }
  const hasOpenssl = spawnSync('openssl', ['version']).status === 0

  it.skipIf(!hasOpenssl)('checks the file, HTTPS with it, and says what to do when the server is no longer signed by it', async () => {
    const { createServer: createHttpsServer } = await import('node:https')
    const { parseServerCa, writeServerCa } = await import('@fieldbook/shared')
    expect(authority('ours', 'permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255') && authority('theirs')).toBe(true)
    let signer = 'ours'
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      const json = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      const ok = request.headers.authorization === `Bearer ${TOKEN}`
      if (request.url === '/health') return json(200, HEALTH)
      if (request.url === '/v1/models') return ok ? json(200, { data: [] }) : json(401, {})
      json(404, {})
    }
    const servers = ['ours', 'theirs'].map((name) => createHttpsServer({ key: readFileSync(at(`${name}-server.key`)), cert: readFileSync(at(`${name}-server.pem`)) }, handler))
    for (const each of servers) await new Promise<void>((resolve) => each.listen(0, '127.0.0.1', resolve))
    const httpsUrl = (): string => `https://127.0.0.1:${((signer === 'ours' ? servers[0] : servers[1])?.address() as AddressInfo).port}`
    try {
      const ca = parseServerCa(readFileSync(at('ours.pem'), 'utf8'))
      const configure = async (): Promise<void> => saveConfig(paths.configJson, { ...defaultConfig(httpsUrl()), server: { url: httpsUrl(), caSha256: ca.sha256 } })
      await setUp()
      await configure()
      await writeServerCa(paths.serverCa(ca.sha256), ca)
      const line = async (id: string): Promise<string> => {
        const found = await runChecks(io(), paths, { question: false })
        return found.checks
          .filter((entry) => entry.id === id)
          .map((entry) => [`${entry.mark} ${entry.headline}`, ...entry.lines].join('\n'))
          .join('\n')
      }
      expect(await line('https')).toBe(
        `ok HTTPS with the server's own certificate authority (SHA-256 ${ca.sha256}), which Fieldbook's requests trust for 127.0.0.1:${new URL(httpsUrl()).port} alone\nThe agent (dsh) trusts it for whatever it may sign, and its name constraints keep that to this server's names and addresses. The commands it runs do not trust it, in the sandbox or outside it.`,
      )
      expect(await line('server')).toMatch(/^ok The server answers: https:\/\/127\.0\.0\.1:\d+, Outcrop .*over HTTPS/)
      // The server signed by another authority now.
      signer = 'theirs'
      await configure()
      expect(await line('server')).toMatch(/^fail The server's certificate authority changed: its certificate is not signed by the one Fieldbook keeps for it .*\nThe server's certificate authority may have changed\. Run fieldbook setup --server http:\/\/127\.0\.0\.1:PORT \(its plain HTTP address, 8080 unless it says otherwise\): it fetches the authority there and shows its fingerprint to compare/s)
      // The file changed, or open to others.
      signer = 'ours'
      await configure()
      writeFileSync(paths.serverCa(ca.sha256), readFileSync(at('theirs.pem')), { mode: 0o600 })
      expect(await line('https')).toMatch(/^fail .*server-ca-[0-9a-f]{16}\.pem is not the certificate authority config\.json names: its fingerprint is [0-9A-F:]+, and config\.json's is [0-9A-F:]+\.\nRun fieldbook setup again: it fetches the server's certificate authority anew/)
      expect(await line('server')).toBe("fail The server's certificate cannot be checked: the certificate authority Fieldbook keeps for it is not as it should be (below).")
      await writeServerCa(paths.serverCa(ca.sha256), ca)
      const { chmodSync } = await import('node:fs')
      chmodSync(paths.serverCa(ca.sha256), 0o644)
      expect(await line('https')).toMatch(/may be read or changed by others \(mode 644; Fieldbook writes it 600\)\./)
    } finally {
      for (const each of servers) {
        each.closeAllConnections()
        await new Promise((resolve) => each.close(resolve))
      }
    }
  })

  it('over plain HTTP, says when the server offers HTTPS, and how to move to it or keep HTTP', async () => {
    await setUp()
    const found = await runChecks(io(), paths, { question: false })
    expect(found.checks.find((entry) => entry.id === 'https')).toMatchObject({ mark: 'warn', headline: 'Plain HTTP: the server offers no HTTPS that Fieldbook knows of, so the token and your prompts cross the network unencrypted.' })
    const before = HEALTH
    HEALTH = { ...HEALTH, https: { port: 8443, ca: '/v1/outcrop/ca.crt' } }
    try {
      const offered = await runChecks(io(), paths, { question: false })
      expect(offered.checks.find((entry) => entry.id === 'https')).toMatchObject({
        mark: 'warn',
        headline: 'The server offers HTTPS, and Fieldbook uses plain HTTP: the token and your prompts cross the network unencrypted, and a device on it could pose as the server.',
        lines: ["Run fieldbook setup to move to HTTPS (you compare the fingerprint of the server's certificate authority with the console's); fieldbook setup --server NAME --http keeps plain HTTP on purpose."],
      })
    } finally {
      HEALTH = before
    }
  })

  it.skipIf(spawnSync('openssl', ['version']).status !== 0)('says plainly when the authority it keeps is not limited to the server', async () => {
    const { createServer: createHttpsServer } = await import('node:https')
    const { parseServerCa, writeServerCa } = await import('@fieldbook/shared')
    expect(authority('open')).toBe(true)
    const server = createHttpsServer({ key: readFileSync(at('open-server.key')), cert: readFileSync(at('open-server.pem')) }, (_request, response) => void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(HEALTH)))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
      const ca = parseServerCa(readFileSync(at('open.pem'), 'utf8'))
      await setUp()
      await saveConfig(paths.configJson, { ...defaultConfig(url), server: { url, caSha256: ca.sha256 } })
      await writeServerCa(paths.serverCa(ca.sha256), ca)
      const found = await runChecks(io(), paths, { question: false })
      const https = found.checks.find((entry) => entry.id === 'https')
      expect(https?.mark).toBe('warn')
      expect(https?.headline).toContain("This certificate authority is not limited to the server's names")
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe("doctor and web search's scope", () => {
  const config = (webSearch: boolean): FieldbookConfig => ({ ...defaultConfig('http://YOUR-SERVER.local:8080'), options: { commandsNetwork: 'per-site', useAgentsHome: false, ...(webSearch ? { webSearch: true } : {}) } })
  const status = (scopes: string[] | null): OutcropStatus => parseStatus({ you: { token: { name: 'my-laptop', scopes } } })

  it('says, with web search on, when the token may not use the web tools, and that pairing again with web search on fixes it', () => {
    expect(webScopeCheck(config(false), status(['inference']))).toBeUndefined()
    expect(webScopeCheck(config(true), status(null))).toBeUndefined()
    expect(webScopeCheck(config(true), status(['inference', 'web']))?.mark).toBe('ok')
    const missing = webScopeCheck(config(true), status(['inference']))
    expect(missing?.mark).toBe('warn')
    expect(missing?.lines).toEqual([WEB_SCOPE_FIX])
    expect(WEB_SCOPE_FIX).toContain('fieldbook setup --pair --web-search on')
  })
})

describe("doctor and the server's speeds", () => {
  const status = (reads: number | null, writes: number | null): OutcropStatus => parseStatus({ engine: { state: 'ready', preset: 'speed' }, speed: { reads_tok_s: reads, writes_tok_s: writes } })

  it('says only the speeds the server has measured, never "about 0"', () => {
    expect(statusWords(status(198.4, 44))).toBe('; preset speed; it reads about 198 tokens a second and writes about 44')
    expect(statusWords(status(76, null))).toBe('; preset speed; it reads about 76 tokens a second (it has not measured how fast it writes yet)')
    expect(statusWords(status(76, 0))).toBe('; preset speed; it reads about 76 tokens a second (it has not measured how fast it writes yet)')
    expect(statusWords(status(null, 40))).toBe('; preset speed; it writes about 40 tokens a second (it has not measured how fast it reads yet)')
    expect(statusWords(status(0, 0.2))).toBe('; preset speed')
    expect(statusWords(status(null, null))).toBe('; preset speed')
    for (const [reads, writes] of [[76, null], [76, 0], [null, 40], [0, 0]] as const) expect(statusWords(status(reads, writes))).not.toMatch(/about 0\b/)
  })
})
