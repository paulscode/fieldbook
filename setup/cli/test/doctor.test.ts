import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import type { AddressInfo, Server as SocketServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig, fieldbookPaths, markStoppedOnPurpose, readInstall, saveConfig, writeInstall, writeToken } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DOCTOR_HELP, runChecks } from '../src/commands/doctor.ts'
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
const HEALTH = { status: 'ok', service: 'strata', model: 'qwen3.8-flash-next', max_context: 262144, images: true, loaded: true, api_key: true, auth: 'enforced', gateway: '0.1.0', features: ['status'] }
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
async function setUp(sandbox: { bwrap: string; extraSockets: string[] } | null = null, token = TOKEN): Promise<void> {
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
      expect((await readInstall(paths.installJson))?.sandbox?.extraSockets).toContain(socket)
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
