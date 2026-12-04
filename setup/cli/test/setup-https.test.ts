// What setup decides about HTTPS and pairing, in dry runs (steps 3 and 4 run in full, nothing is written) against a
// server of the test's own: plain HTTP, with an HTTPS port signed by a certificate authority of its own, which it
// serves at /v1/outcrop/ca.crt, as Outcrop does. The pairing itself is tested in shared/test/outcrop/pairing.test.ts,
// and from first run to an answer through dsh in test/integration/setup.test.ts.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig, fieldbookPaths, saveConfig, writeToken } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Asker } from '../src/ask.ts'
import { EXIT } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { PIN_COPY } from '../src/core.ts'
import { main } from '../src/main.ts'
import { writeTokenHost } from '../src/token-host.ts'

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

const folder = mkdtempSync(join(tmpdir(), 'fieldbook-setup-https-'))
const at = (name: string): string => join(folder, name)
function openssl(...args: string[]): boolean {
  return spawnSync('openssl', args, { encoding: 'utf8' }).status === 0
}
const made =
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '2', '-subj', '/CN=Fieldbook test authority, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE') &&
  openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('server.key'), '-out', at('server.csr'), '-subj', '/CN=127.0.0.1') &&
  (writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n'), true) &&
  openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('server.pem'), '-days', '1', '-extfile', at('san.cnf'))
const FINGERPRINT = made ? (spawnSync('openssl', ['x509', '-in', at('ca.pem'), '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).stdout.trim().split('=')[1] ?? '') : ''
const OTHER = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF'

afterAll(() => rmSync(folder, { recursive: true, force: true }))

describe.skipIf(!made)(`fieldbook setup, with a server that offers HTTPS with its own certificate authority${made ? '' : ' (skipped: openssl is not installed)'}`, () => {
  const servers: Server[] = []
  let http = ''
  let https = ''
  let httpsPort = 0
  let pairing = true
  /** Each request: where it came, and with which token. */
  const seen: { scheme: string; path: string; authorization: string }[] = []

  const handler = (scheme: string) => (request: IncomingMessage, response: ServerResponse) => {
    seen.push({ scheme, path: request.url ?? '', authorization: request.headers.authorization ?? '-' })
    const json = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (request.url === '/health') {
      return json(200, { status: 'ok', service: 'strata', model: 'qwen3.8-flash-next', max_context: 262144, images: true, loaded: true, gateway: '0.1.0', features: ['status', 'self-revoke', ...(pairing ? ['pairing'] : []), 'ca'], pairing: 'open', https: { port: httpsPort, ca: '/v1/outcrop/ca.crt' } })
    }
    if (request.url === '/v1/outcrop/ca.crt') return void response.writeHead(200, { 'content-type': 'application/x-pem-file' }).end(readFileSync(at('ca.pem')))
    if (request.url === '/v1/models') return request.headers.authorization === `Bearer ${TOKEN}` ? json(200, { data: [{ id: 'qwen3.8-flash-next' }] }) : json(401, {})
    json(404, {})
  }

  beforeAll(async () => {
    const plain = createServer(handler('http'))
    const secure = createHttpsServer({ key: readFileSync(at('server.key')), cert: readFileSync(at('server.pem')) }, handler('https'))
    for (const server of [plain, secure]) {
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    }
    http = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`
    httpsPort = (secure.address() as AddressInfo).port
    https = `https://127.0.0.1:${httpsPort}`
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
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** The paths of a Fieldbook home an earlier setup made: its note of the folders it made says they are its own. */
  function earlier(): ReturnType<typeof fieldbookPaths> {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'made-folders'), '')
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
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token', '--ca-sha256', FINGERPRINT.toLowerCase().replace(/:/g, '')], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain(`✓ HTTPS: ${https} answers, signed by the server's own certificate authority (SHA-256 ${FINGERPRINT}), which Fieldbook and the agent trust for this server alone, never in the system's store`)
    expect(out.stdout).toContain('The commands the agent runs inherit that trust (NODE_EXTRA_CA_CERTS)')
    expect(out.stdout).toMatch(/✓ The server accepts the token\. Would store it in /)
    expect(out.stdout).toContain(`Would write the server's certificate authority: SHA-256 ${FINGERPRINT}, trusted for 127.0.0.1:${httpsPort} alone`)
    expect(out.stdout).toContain(`Would write config.json: server ${https}`)
    expect(seen.filter((entry) => entry.authorization !== '-').every((entry) => entry.scheme === 'https')).toBe(true)
    expect(out.stdout).not.toContain(TOKEN)
  })

  it('refuses an authority whose fingerprint is not the one given, and trusts nothing it sent', async () => {
    const out = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token', '--ca-sha256', OTHER], out)).toBe(EXIT.server)
    expect(out.stdout).toContain(`✗ The certificate authority 127.0.0.1 sent is not the one the fingerprint given with --ca-sha256 names: its fingerprint is ${FINGERPRINT}, and ${OTHER} was expected.`)
    expect(seen.every((entry) => entry.authorization === '-')).toBe(true)
  })

  it('without a terminal or a fingerprint, stops on a first setup, and keeps plain HTTP on one set up before, saying how to move', async () => {
    const first = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--token-file', 'token'], first)).toBe(EXIT.server)
    expect(first.stdout).toMatch(/✗ 127\.0\.0\.1 offers HTTPS with a certificate authority of its own, and Fieldbook trusts it only once its fingerprint is compared with .*There is no terminal to compare it on\.\n {5}Give the fingerprint the console shows: --ca-sha256 FINGERPRINT; or pair this computer \(--pair\), which brings it; or use plain HTTP: --http\./)
    // Its fingerprint is never offered as the answer: that would be trusting what came over plain HTTP.
    expect(first.stdout).not.toContain(FINGERPRINT)
    const paths = earlier()
    await saveConfig(paths.configJson, defaultConfig(http))
    const again = io()
    expect(await main(['setup', '--dry-run', '--token-file', 'token'], again)).toBe(EXIT.ok)
    expect(again.stdout).toMatch(/! 127\.0\.0\.1 offers HTTPS now, with a certificate authority of its own; Fieldbook stays on plain HTTP until its fingerprint is compared/)
    expect(again.stdout).toMatch(/config\.json is as it should be/)
    // --http keeps it so on purpose, without a word about moving.
    const plain = io()
    expect(await main(['setup', '--dry-run', '--http', '--token-file', 'token'], plain)).toBe(EXIT.ok)
    expect(plain.stdout).toContain('Using plain HTTP, as asked (--http)')
  })

  it('at a terminal, shows the fingerprint to compare with the console\'s, and moves only when the person says it is the same', async () => {
    // An earlier setup over HTTP, whose token is for that server: the stored one is used, over HTTPS now.
    const paths = earlier()
    await saveConfig(paths.configJson, defaultConfig(http))
    await writeToken(paths.credentialsFile, TOKEN)
    await writeTokenHost(paths, http)
    const moved = io([true])
    expect(await main(['setup', '--dry-run'], moved)).toBe(EXIT.ok)
    expect(moved.asked).toEqual(['Is it the same fingerprint?'])
    expect(moved.stdout).toMatch(/127\.0\.0\.1 offers HTTPS with a certificate authority of its own\. Before Fieldbook trusts it, compare its fingerprint with the one the Outcrop console shows \(Connect → HTTPS for apps\), or that `outcrop console ca` prints on the server:\n\n {5}SHA-256 {2}[0-9A-F:]{95}\n/)
    expect(moved.stdout).toContain(`✓ The server accepts this computer's token over HTTPS`)
    const refused = io([false])
    expect(await main(['setup', '--dry-run'], refused)).toBe(EXIT.server)
    expect(refused.stdout).toContain('✗ The fingerprints differ, or were not compared, so Fieldbook trusts nothing the server sent, and wrote nothing.')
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
    expect(out.asked).toEqual(['Pair this computer with the server? You approve it in the Outcrop console. (No: paste a token made there instead.)', 'Is it the same fingerprint?', `Paste this computer's token for https://127.0.0.1:${httpsPort} (made in its Outcrop console, under Tokens; it is not shown): `])
    expect(seen.filter((entry) => entry.authorization !== '-').every((entry) => entry.scheme === 'https')).toBe(true)
  })

  it('pairs without a terminal only with --pair, and says so when there is no token', async () => {
    const none = io()
    // A fingerprint given, so that step 3 moves to HTTPS and step 4 is reached.
    expect(await main(['setup', '--dry-run', '--server', http, '--ca-sha256', FINGERPRINT], none)).toBe(EXIT.token)
    expect(none.stdout).toMatch(/✗ This computer has no token for the server\.\n {5}Give one: --pair \(setup prints a code to approve in the Outcrop console\), or --token-file FILE/)
    const paired = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--pair'], paired)).toBe(EXIT.ok)
    expect(paired.stdout).toContain('Would pair this computer with 127.0.0.1')
    // A server that cannot pair: pasting, as before.
    pairing = false
    const older = io()
    expect(await main(['setup', '--dry-run', '--server', http, '--ca-sha256', FINGERPRINT], older)).toBe(EXIT.token)
    expect(older.stdout).toMatch(/Give one: --token-file FILE/)
  })

  it('refuses --pair with --token-file, a fingerprint that is not one, and --ca-sha256 with --http', async () => {
    for (const argv of [['--pair', '--token-file', 'x'], ['--ca-sha256', 'AB:CD'], ['--ca-sha256', FINGERPRINT, '--http']]) {
      const out = io()
      expect(await main(['setup', ...argv], out)).toBe(EXIT.usage)
    }
  })

  it('keeps using the authority it keeps for the server, and says when the server is no longer signed by it', async () => {
    const paths = earlier()
    const { parseServerCa, writeServerCa } = await import('@fieldbook/shared')
    await writeServerCa(paths.serverCa, parseServerCa(readFileSync(at('ca.pem'), 'utf8')))
    await saveConfig(paths.configJson, { ...defaultConfig(https), server: { url: https, caSha256: FINGERPRINT } })
    await writeToken(paths.credentialsFile, TOKEN)
    await writeTokenHost(paths, https)
    const kept = io()
    expect(await main(['setup', '--dry-run'], kept)).toBe(EXIT.ok)
    expect(kept.stdout).toContain(`✓ ${https} is an Outcrop server (gateway 0.1.0, model qwen3.8-flash-next, 262,144 tokens of context), over HTTPS with the server's own certificate authority, which Fieldbook keeps for it`)
    expect(kept.stdout).toContain("the server's certificate authority is as it should be")
    // Another authority kept under the same name: the server's certificate is not signed by it.
    spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(root, 'o.key'), '-out', join(root, 'o.pem'), '-days', '2', '-subj', '/CN=other', '-addext', 'basicConstraints=critical,CA:TRUE'])
    const other = parseServerCa(readFileSync(join(root, 'o.pem'), 'utf8'))
    await writeServerCa(paths.serverCa, other)
    await saveConfig(paths.configJson, { ...defaultConfig(https), server: { url: https, caSha256: other.sha256 } })
    const changed = io()
    expect(await main(['setup', '--dry-run'], changed)).toBe(EXIT.server)
    expect(changed.stdout).toMatch(/certificate is not one this computer trusts for it.*Fieldbook trusts the certificate authority it keeps for 127\.0\.0\.1:\d+, and the server's certificate is not signed by it\.\n {5}The server's certificate authority may have changed\. Compare the fingerprint on the console's Connect page/s)
    // Given its plain HTTP address, setup fetches the authority again; it differs from the one kept, so it is compared.
    const again = io()
    expect(await main(['setup', '--dry-run', '--server', http], again)).toBe(EXIT.server)
    expect(again.stdout).toContain(`! The server's certificate authority has changed: Fieldbook kept one with the fingerprint ${other.sha256}, and 127.0.0.1 now gives ${FINGERPRINT}.`)
  })
})
