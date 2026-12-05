// What setup decides about HTTPS and pairing, in dry runs (steps 3 and 4 run in full, nothing is written) against a
// server of the test's own: plain HTTP, with an HTTPS port signed by a certificate authority of its own, which it
// serves at /v1/outcrop/ca.crt, as Outcrop does. The authority is either name-constrained to the server, as Outcrop's
// console makes its own, or open, as a StartOS root is. The pairing itself is tested in
// shared/test/outcrop/pairing.test.ts, and from first run to an answer through dsh in test/integration/setup.test.ts.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig, fieldbookPaths, parseServerCa, saveConfig, writeServerCa, writeToken } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asker } from '../src/ask.ts'
import { EXIT } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { PIN_COPY } from '../src/core.ts'
import { staleServerCas } from '../src/commands/setup.ts'
import { main } from '../src/main.ts'
import { checkSandbox } from '../src/sandbox.ts'
import type * as Sandbox from '../src/sandbox.ts'
import type { SandboxFinding } from '../src/sandbox.ts'
import { UNLIMITED_NOTE } from '../src/server.ts'
import { writeTokenCa, writeTokenHost } from '../src/token-host.ts'

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

// Setup's try of the sandbox (step 1): the real one, but where a test says what it finds, so that what that test sees
// does not depend on whether this computer has a bwrap that works (CI's runners have none).
vi.mock('../src/sandbox.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Sandbox>()
  return { ...real, checkSandbox: vi.fn(real.checkSandbox) }
})
const realCheckSandbox = (await vi.importActual<typeof Sandbox>('../src/sandbox.ts')).checkSandbox
const WORKS: SandboxFinding = { kind: 'works', bwrap: '/usr/bin/bwrap', version: '0.9.0', extraSockets: [], socketsComplete: true, unusable: {}, detail: undefined }
const MISSING: SandboxFinding = { ...WORKS, kind: 'bwrap-missing', bwrap: undefined }

const folder = mkdtempSync(join(tmpdir(), 'fieldbook-setup-https-'))
const at = (name: string): string => join(folder, name)
function openssl(...args: string[]): boolean {
  return spawnSync('openssl', args, { encoding: 'utf8' }).status === 0
}
/** An authority (with `constraints`, name constraints marked critical) and a certificate for 127.0.0.1 it signed. */
function authority(name: string, constraints: string | undefined): boolean {
  return (
    openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at(`${name}.key`), '-out', at(`${name}.pem`), '-days', '2', '-subj', `/CN=${name} authority, throwaway`, '-addext', 'basicConstraints=critical,CA:TRUE', ...(constraints === undefined ? [] : ['-addext', `nameConstraints=critical,${constraints}`])) &&
    openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at(`${name}-server.key`), '-out', at(`${name}-server.csr`), '-subj', '/CN=localhost') &&
    (writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n'), true) &&
    openssl('x509', '-req', '-in', at(`${name}-server.csr`), '-CA', at(`${name}.pem`), '-CAkey', at(`${name}.key`), '-CAcreateserial', '-out', at(`${name}-server.pem`), '-days', '1', '-extfile', at('san.cnf'))
  )
}
const made = authority('limited', 'permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255') && authority('open', undefined)
const fingerprint = (name: string): string => (made ? parseServerCa(readFileSync(at(`${name}.pem`), 'utf8')).sha256 : '')
const OTHER = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF'

afterAll(() => rmSync(folder, { recursive: true, force: true }))

describe.skipIf(!made)(`fieldbook setup, with a server that offers HTTPS with its own certificate authority${made ? '' : ' (skipped: openssl is not installed)'}`, () => {
  const servers: Server[] = []
  let http = ''
  const httpsPort: Record<string, number> = {}
  let pairing = true
  /** Which authority signs the server's HTTPS, and which it gives at its CA route. */
  let signer: 'limited' | 'open' = 'limited'
  const https = (): string => `https://127.0.0.1:${httpsPort[signer] ?? 0}`
  /** Each request: where it came, and with which token. */
  const seen: { scheme: string; path: string; authorization: string }[] = []

  const handler = (scheme: string) => (request: IncomingMessage, response: ServerResponse) => {
    seen.push({ scheme, path: request.url ?? '', authorization: request.headers.authorization ?? '-' })
    const json = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (request.url === '/health') {
      return json(200, { status: 'ok', service: 'strata', model: 'qwen3.8-flash-next', max_context: 262144, images: true, loaded: true, gateway: '0.1.0', features: ['status', 'self-revoke', ...(pairing ? ['pairing'] : []), 'ca'], pairing: 'open', https: { port: httpsPort[signer], ca: '/v1/outcrop/ca.crt' } })
    }
    if (request.url === '/v1/outcrop/ca.crt') return void response.writeHead(200, { 'content-type': 'application/x-pem-file' }).end(readFileSync(at(`${signer}.pem`)))
    if (request.url === '/v1/models') return request.headers.authorization === `Bearer ${TOKEN}` ? json(200, { data: [{ id: 'qwen3.8-flash-next' }] }) : json(401, {})
    json(404, {})
  }

  beforeAll(async () => {
    const plain = createServer(handler('http'))
    servers.push(plain)
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve))
    http = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`
    for (const name of ['limited', 'open']) {
      const secure = createHttpsServer({ key: readFileSync(at(`${name}-server.key`)), cert: readFileSync(at(`${name}-server.pem`)) }, handler('https'))
      servers.push(secure)
      await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve))
      httpsPort[name] = (secure.address() as AddressInfo).port
    }
  })
  afterAll(async () => {
    for (const server of servers) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  let root = ''
  let bundle = ''
  beforeEach(() => {
    seen.length = 0
    pairing = true
    signer = 'limited'
    root = mkdtempSync(join(tmpdir(), 'fieldbook-setup-https-'))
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
    rmSync(root, { recursive: true, force: true })
  })

  /** The paths of a Fieldbook home an earlier setup made: its note of the folders it made says they are its own. */
  function earlier(): ReturnType<typeof fieldbookPaths> {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
    return paths
  }

  /** An earlier setup that paired, and kept the token with the fingerprint pairing gave, but did not move to HTTPS. */
  async function pairedEarlier(sha256: string): Promise<ReturnType<typeof fieldbookPaths>> {
    const paths = earlier()
    await saveConfig(paths.configJson, defaultConfig(http))
    await writeToken(paths.credentialsFile, TOKEN)
    await writeTokenHost(paths, http)
    await writeTokenCa(paths, sha256)
    return paths
  }

  /** A run's input and output; with `answers`, a terminal whose person gives them, in order. */
  function io(answers?: (string | boolean)[]): Io & { stdout: string; stderr: string; asked: string[] } {
    const asked: string[] = []
    const next = (question: string): string | boolean => {
      asked.push(question)
      const answer = answers?.shift()
      if (answer === undefined) throw new Error(`no answer for: ${question}`)
      return answer
    }
    const asker: Asker = { yesNo: async (question) => next(question) === true, line: async (question) => String(next(question)), hidden: async (question) => String(next(question)) }
    const captured = {
      stdout: '',
      stderr: '',
      asked,
      out: (text: string) => {
        captured.stdout += text
      },
      err: (text: string) => {
        captured.stderr += text
      },
      env: { FIELDBOOK_HOME: join(root, 'fb'), HOME: join(root, 'home'), PATH: process.env['PATH'], FIELDBOOK_SOCKET_ROOTS: join(root, 'sockets') },
      cwd: root,
      interactive: answers !== undefined,
      sharedTerminal: false,
      script: join(bundle, 'fieldbook.js'),
      asker,
      hostName: 'test-laptop',
    }
    return captured
  }

  it('moves to HTTPS with --ca-sha256 when the authority the server gives has that fingerprint, and sends the token over HTTPS alone', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token', '--ca-sha256', fingerprint('limited').toLowerCase().replace(/:/g, '')], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain(`✓ HTTPS: ${https()} answers, signed by the server's own certificate authority (SHA-256 ${fingerprint('limited')}), which Fieldbook's own requests trust for this server alone, never in the system's store`)
    // What it means, said as it is: dsh trusts it for what it may sign; the sandbox's commands not at all.
    expect(out.stdout).toContain("The agent (dsh) trusts it for whatever it may sign, and its name constraints keep that to this server's names and addresses. The commands it runs do not trust it, in the sandbox or outside it.")
    expect(out.stdout).toMatch(/✓ The server accepts the token\. Would store it in /)
    expect(out.stdout).toContain(`Would write the server's certificate authority: SHA-256 ${fingerprint('limited')}, which its name constraints keep to 127.0.0.1`)
    expect(out.stdout).toContain(`Would write config.json: server ${https()}`)
    expect(seen.filter((entry) => entry.authorization !== '-').every((entry) => entry.scheme === 'https')).toBe(true)
    expect(out.stdout).not.toContain(TOKEN)
  })

  it('says plainly when the authority is not limited to the server, and takes it then only as given or compared', async () => {
    signer = 'open'
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token', '--ca-sha256', fingerprint('open')], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain(`! ${UNLIMITED_NOTE}`)
    expect(out.stdout).toContain('The agent (dsh) trusts it for every site it may sign. The commands it runs do not trust it, in the sandbox or outside it.')
    expect(out.stdout).toContain("not limited to the server's names (")
  })

  it('takes the fingerprint pairing gave alone only for an authority limited to the server', async () => {
    // Limited: the fingerprint kept with the token is enough.
    await pairedEarlier(fingerprint('limited'))
    const limited = io()
    expect(await main(['setup', '--dry-run'], limited)).toBe(EXIT.ok)
    expect(limited.stdout).toContain(`✓ HTTPS: ${https()} answers`)
    // Open, with the same word of pairing for it: compared at a terminal, or refused without one.
    rmSync(join(root, 'fb'), { recursive: true, force: true })
    signer = 'open'
    await pairedEarlier(fingerprint('open'))
    const refused = io()
    expect(await main(['setup', '--dry-run'], refused)).toBe(EXIT.server)
    expect(refused.stdout).toContain("has the fingerprint pairing gave, but it is not limited to this server's names: it can sign for any site. Fieldbook takes it only once you compare it with the console's.")
    expect(refused.stdout).toMatch(/There is no terminal to compare it on\.\n {5}Give the fingerprint the console shows: --ca-sha256 FINGERPRINT; or keep plain HTTP: --server 127\.0\.0\.1 --http\./)
    const compared = io([true])
    expect(await main(['setup', '--dry-run'], compared)).toBe(EXIT.ok)
    expect(compared.asked).toEqual(['Is it the same fingerprint?'])
  })

  it('checks the authority against the fingerprint pairing gave with the stored token, and pairs again with --pair', async () => {
    // The server gives another authority than the one pairing named: refused.
    await pairedEarlier(OTHER)
    const mismatch = io()
    expect(await main(['setup', '--dry-run'], mismatch)).toBe(EXIT.server)
    expect(mismatch.stdout).toContain(`✗ The certificate authority 127.0.0.1 sent is not the one the fingerprint pairing gave names: its fingerprint is ${fingerprint('limited')}, and ${OTHER} was expected.`)
    expect(mismatch.stdout).toContain('then run fieldbook setup again with --pair (to pair again)')
    // A run that paired and stopped before config.json leaves the token's own note of its server: checked the same.
    rmSync(join(root, 'fb', 'config', 'config.json'))
    const noConfig = io()
    expect(await main(['setup', '--dry-run', '--server', http], noConfig)).toBe(EXIT.server)
    expect(noConfig.stdout).toContain('is not the one the fingerprint pairing gave names')
    // --pair: pairs again, for a new token and the server's word on its authority.
    const again = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--pair'], again)).toBe(EXIT.ok)
    expect(again.stdout).toContain("--pair: Fieldbook knows no fingerprint of the server's certificate authority but one pairing gave, so it pairs again")
    expect(again.stdout).toContain('Would pair this computer with 127.0.0.1')
  })

  it('says plainly that --pair keeps a stored token when the fingerprint came another way', async () => {
    const paths = earlier()
    await writeToken(paths.credentialsFile, TOKEN)
    await writeTokenHost(paths, http)
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--pair', '--ca-sha256', fingerprint('limited')], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain('--pair: this computer has a token for this server already, and the fingerprint of its certificate authority came another way, so the token is kept and no new one is asked for.')
    expect(out.stdout).not.toContain('Would pair')
  })

  it('refuses an authority whose fingerprint is not the one given, and trusts nothing it sent', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token', '--ca-sha256', OTHER], out)).toBe(EXIT.server)
    expect(out.stdout).toContain(`✗ The certificate authority 127.0.0.1 sent is not the one the fingerprint given with --ca-sha256 names: its fingerprint is ${fingerprint('limited')}, and ${OTHER} was expected.`)
    expect(out.stdout).toContain('Fieldbook trusts nothing it sent, and wrote nothing.')
    expect(seen.every((entry) => entry.authorization === '-')).toBe(true)
  })

  it('without a terminal or a fingerprint, stops on a first setup, and keeps plain HTTP on one set up before, saying how to move', async () => {
    const first = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token'], first)).toBe(EXIT.server)
    expect(first.stdout).toMatch(/✗ 127\.0\.0\.1 offers HTTPS with a certificate authority of its own, and Fieldbook trusts it only once its fingerprint is compared with .*There is no terminal to compare it on\.\n {5}Give the fingerprint the console shows: --ca-sha256 FINGERPRINT; or pair this computer \(--pair\), which brings it; or keep plain HTTP: --server 127\.0\.0\.1 --http\./)
    // Its fingerprint is never offered as the answer: that would be trusting what came over plain HTTP.
    expect(first.stdout).not.toContain(fingerprint('limited'))
    const paths = earlier()
    await saveConfig(paths.configJson, defaultConfig(http))
    // With a sandbox that gives the setting config.json has, config.json stays as it is.
    vi.mocked(checkSandbox).mockResolvedValue(WORKS)
    const again = io()
    expect(await main(['setup', '--dry-run', '--token-file', 'token'], again)).toBe(EXIT.ok)
    expect(again.stdout).toMatch(/! 127\.0\.0\.1 offers HTTPS now, with a certificate authority of its own; Fieldbook stays on plain HTTP until its fingerprint is compared/)
    expect(again.stdout).toMatch(/config\.json is as it should be/)
    // Without one, config.json is written again for the network ("Allowed"), still with the server on plain HTTP.
    vi.mocked(checkSandbox).mockResolvedValue(MISSING)
    const unsandboxed = io()
    expect(await main(['setup', '--dry-run', '--token-file', 'token'], unsandboxed)).toBe(EXIT.ok)
    expect(unsandboxed.stdout).toMatch(/! 127\.0\.0\.1 offers HTTPS now, with a certificate authority of its own; Fieldbook stays on plain HTTP until its fingerprint is compared/)
    expect(unsandboxed.stdout).toMatch(/Would write config\.json: server http:\/\/127\.0\.0\.1:\d+, commands may use the network \("Allowed"\)/)
    const plain = io()
    expect(await main(['setup', '--dry-run', '--http', '--token-file', 'token'], plain)).toBe(EXIT.ok)
    expect(plain.stdout).toContain('Using plain HTTP, as asked (--http)')
  })

  it('with --events, gives the fingerprint for the program that runs it to have the person compare, and moves once given it', async () => {
    const lines = (stdout: string): Record<string, unknown>[] => stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
    for (const which of ['limited', 'open'] as const) {
      signer = which
      seen.length = 0
      const first = io()
      expect(await main(['setup', '--dry-run', '--events', '--server', http, '--token-file', 'token'], first)).toBe(EXIT.server)
      expect(lines(first.stdout)).toContainEqual({ type: 'compare', host: '127.0.0.1', sha256: fingerprint(which), limited: which === 'limited' })
      // Nothing was sent the token before the fingerprint was compared.
      expect(seen.filter((entry) => entry.authorization !== '-')).toEqual([])
      const compared = io()
      expect(await main(['setup', '--dry-run', '--events', '--server', http, '--token-file', 'token', '--ca-sha256', fingerprint(which)], compared)).toBe(EXIT.ok)
      expect(lines(compared.stdout)).toContainEqual(expect.objectContaining({ type: 'server', url: https() }))
    }
  })

  it("at a terminal, shows the fingerprint to compare with the console's, and moves only when the person says it is the same", async () => {
    const paths = earlier()
    await saveConfig(paths.configJson, defaultConfig(http))
    await writeToken(paths.credentialsFile, TOKEN)
    await writeTokenHost(paths, http)
    const moved = io([true])
    expect(await main(['setup', '--dry-run'], moved)).toBe(EXIT.ok)
    expect(moved.asked).toEqual(['Is it the same fingerprint?'])
    expect(moved.stdout).toMatch(/127\.0\.0\.1 offers HTTPS with a certificate authority of its own\. Before Fieldbook trusts it, compare its fingerprint with the one from the console's Connect page \(HTTPS for apps\), or `outcrop console ca` on the server \(with an older Outcrop on StartOS: StartOS's root certificate authority, from StartOS's own settings\):\n\n {5}SHA-256 {2}[0-9A-F:]{95}\n/)
    expect(moved.stdout).toContain("✓ The server accepts this computer's token over HTTPS")
    const refused = io([false])
    expect(await main(['setup', '--dry-run'], refused)).toBe(EXIT.server)
    expect(refused.stdout).toContain('✗ The fingerprints differ, or were not compared. Fieldbook trusts nothing it sent, and wrote nothing.')
  })

  it('offers pairing first at a terminal, and waits with the move to HTTPS for the fingerprint pairing gives', async () => {
    const out = io([true])
    expect(await main(['setup', '--dry-run', '--server', http], out)).toBe(EXIT.ok)
    expect(out.asked).toEqual(['Pair this computer with the server? You approve it in the Outcrop console. (No: paste a token made there instead.)'])
    expect(out.stdout).toContain('It offers HTTPS with a certificate authority of its own: Fieldbook moves to it once this computer is paired')
    expect(out.stdout).toContain('Would pair this computer with 127.0.0.1: ask for a token under its name, show the code to approve in the Outcrop console, and store the token once approved.')
  })

  it('pastes instead when the person says no to pairing, comparing the fingerprint before the token is sent', async () => {
    const out = io([false, true, TOKEN])
    expect(await main(['setup', '--dry-run', '--server', http], out)).toBe(EXIT.ok)
    expect(out.asked).toEqual(['Pair this computer with the server? You approve it in the Outcrop console. (No: paste a token made there instead.)', 'Is it the same fingerprint?', `Paste this computer's token for ${https()} (made in its Outcrop console, under Tokens; it is not shown): `])
    expect(seen.filter((entry) => entry.authorization !== '-').every((entry) => entry.scheme === 'https')).toBe(true)
  })

  it('pairs without a terminal only with --pair, and says so when there is no token', async () => {
    const none = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--ca-sha256', fingerprint('limited')], none)).toBe(EXIT.token)
    expect(none.stdout).toMatch(/✗ This computer has no token for the server\.\n {5}Give one: --pair \(setup prints a code to approve in the Outcrop console\), or --token-file FILE/)
    const paired = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--pair'], paired)).toBe(EXIT.ok)
    expect(paired.stdout).toContain('Would pair this computer with 127.0.0.1')
    pairing = false
    const older = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--ca-sha256', fingerprint('limited')], older)).toBe(EXIT.token)
    expect(older.stdout).toMatch(/Give one: --token-file FILE/)
  })

  it('refuses --pair with --token-file, a fingerprint that is not one, and --ca-sha256 with --http', async () => {
    for (const argv of [['--pair', '--token-file', 'x'], ['--ca-sha256', 'AB:CD'], ['--ca-sha256', fingerprint('limited'), '--http']]) {
      expect(await main(['setup', ...argv], io())).toBe(EXIT.usage)
    }
  })

  it('keeps using the authority it keeps for the server, and fetches it again from the plain HTTP address it remembers when that no longer works', async () => {
    const paths = earlier()
    const ca = parseServerCa(readFileSync(at('limited.pem'), 'utf8'))
    await writeServerCa(paths.serverCa(ca.sha256), ca)
    await saveConfig(paths.configJson, { ...defaultConfig(https()), server: { url: https(), caSha256: ca.sha256, httpUrl: http } })
    await writeToken(paths.credentialsFile, TOKEN)
    await writeTokenHost(paths, https())
    const kept = io()
    expect(await main(['setup', '--dry-run'], kept)).toBe(EXIT.ok)
    expect(kept.stdout).toContain(`✓ ${https()} is an Outcrop server (gateway 0.1.0, model qwen3.8-flash-next, 262,144 tokens of context), over HTTPS with the server's own certificate authority, which Fieldbook keeps for it`)
    expect(kept.stdout).toContain("the server's certificate authority is as it should be")
    // The file open to others: fetched again over plain HTTP, compared with the fingerprint kept, and the same.
    chmodSync(paths.serverCa(ca.sha256), 0o644)
    const repaired = io()
    expect(await main(['setup', '--dry-run'], repaired)).toBe(EXIT.ok)
    expect(repaired.stdout).toContain(`Fetching the server's certificate authority again from ${http}, to compare it with the one Fieldbook kept.`)
    expect(repaired.stdout).toContain(`Would write the server's certificate authority: SHA-256 ${ca.sha256}`)
    // The server signed by another authority now: the certificate is refused, fetched again, and the change is said.
    chmodSync(paths.serverCa(ca.sha256), 0o600)
    const open = parseServerCa(readFileSync(at('open.pem'), 'utf8'))
    await writeServerCa(paths.serverCa(open.sha256), open)
    await saveConfig(paths.configJson, { ...defaultConfig(https()), server: { url: https(), caSha256: open.sha256, httpUrl: http } })
    const changed = io()
    expect(await main(['setup', '--dry-run'], changed)).toBe(EXIT.server)
    expect(changed.stdout).toMatch(/! .*certificate is not one this computer trusts for it.*Fieldbook trusts the certificate authority it keeps for 127\.0\.0\.1:\d+, and the server's certificate is not signed by it\./)
    expect(changed.stdout).toContain(`! The server's certificate authority has changed: Fieldbook kept one with the fingerprint ${open.sha256}, and 127.0.0.1 now gives ${ca.sha256}.`)
  })

  it('without the plain HTTP address, says how to give it; never the system store', async () => {
    const paths = earlier()
    const open = parseServerCa(readFileSync(at('open.pem'), 'utf8'))
    await writeServerCa(paths.serverCa(open.sha256), open)
    await saveConfig(paths.configJson, { ...defaultConfig(https()), server: { url: https(), caSha256: open.sha256 } })
    const out = io()
    expect(await main(['setup', '--dry-run'], out)).toBe(EXIT.server)
    expect(out.stdout).toMatch(/Run fieldbook setup --server http:\/\/127\.0\.0\.1:PORT \(its plain HTTP address, 8080 unless it says otherwise\): it fetches the authority there/)
    expect(out.stdout).toContain('Or keep plain HTTP: --server 127.0.0.1 --http.')
    expect(out.stdout).not.toMatch(/system('s)? store|trust it \(/)
  })

  it('removes the file of an authority config.json no longer names', async () => {
    const paths = earlier()
    await saveConfig(paths.configJson, defaultConfig(http))
    writeFileSync(join(paths.configDir, 'server-ca.pem'), 'left by an earlier run\n')
    // A folder of that name is not Fieldbook's file: left alone.
    mkdirSync(join(paths.configDir, 'server-ca-0123456789abcdef.pem'))
    symlinkSync('/nonexistent', join(paths.configDir, 'server-ca-fedcba9876543210.pem'))
    expect((await staleServerCas(paths.configDir, undefined)).sort()).toEqual([join(paths.configDir, 'server-ca-fedcba9876543210.pem'), join(paths.configDir, 'server-ca.pem')].sort())
    const out = io()
    expect(await main(['setup', '--dry-run', '--http', '--token-file', 'token'], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain(`Would remove ${join(paths.configDir, 'server-ca.pem')}: that certificate authority is no longer used.`)
    expect(existsSync(join(paths.configDir, 'server-ca.pem'))).toBe(true)
    expect(out.stdout).not.toContain('server-ca-0123456789abcdef.pem')
  })
})
