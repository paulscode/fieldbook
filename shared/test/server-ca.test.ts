import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { agentConfigHash, dshEnvironment } from '../src/agent/launch.ts'
import { defaultConfig, validateConfig } from '../src/config.ts'
import type { FieldbookConfig } from '../src/config.ts'
import { getHealth } from '../src/outcrop/health.ts'
import { OutcropError } from '../src/outcrop/http.ts'
import { fetchServerCa, fingerprintOf, isFingerprint, isLimitedTo, isPrivateAddress, nameConstraintsOf, normalizeFingerprint, parseServerCa, readServerCa, serverTrustOf, writeServerCa } from '../src/server-ca.ts'

// Certificates of the test's own, made with openssl; the tests that need them are skipped where there is none.
const folder = mkdtempSync(join(tmpdir(), 'fieldbook-server-ca-'))
const at = (name: string): string => join(folder, name)
function openssl(...args: string[]): boolean {
  return spawnSync('openssl', args, { encoding: 'utf8' }).status === 0
}
const made =
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '2', '-subj', '/CN=Fieldbook test authority, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('other.key'), '-out', at('other.pem'), '-days', '2', '-subj', '/CN=Another authority, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('leaf.key'), '-out', at('leaf.pem'), '-days', '2', '-subj', '/CN=not an authority', '-addext', 'basicConstraints=critical,CA:FALSE') &&
  openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('server.key'), '-out', at('server.csr'), '-subj', '/CN=127.0.0.1') &&
  (writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n'), true) &&
  openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('server.pem'), '-days', '1', '-extfile', at('san.cnf')) &&
  openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('other.pem'), '-CAkey', at('other.key'), '-CAcreateserial', '-out', at('public.pem'), '-days', '1', '-extfile', at('san.cnf')) &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('limited.key'), '-out', at('limited.pem'), '-days', '2', '-subj', '/CN=Limited authority, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:your-server.local,permitted;DNS:your-server,permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255,permitted;IP:192.168.1.10/255.255.255.255,permitted;IP:fd00::1/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') &&
  // What a hostile server could send with a pairing (as the adversarial review made them): top-level names and two
  // halves of every IPv4 address; one-bit masks that cover every address; a name with a leading dot.
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('tld.key'), '-out', at('tld.pem'), '-days', '2', '-subj', '/CN=TLD, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:com,permitted;DNS:org,permitted;DNS:net,permitted;DNS:io,permitted;DNS:local,permitted;IP:127.0.0.1/255.255.255.255,permitted;IP:0.0.0.0/128.0.0.0,permitted;IP:128.0.0.0/128.0.0.0') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('oddmask.key'), '-out', at('oddmask.pem'), '-days', '2', '-subj', '/CN=Odd mask, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:outcrop.test,permitted;IP:0.0.0.0/0.0.0.1,permitted;IP:0.0.0.1/0.0.0.1') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('dotted.key'), '-out', at('dotted.pem'), '-days', '2', '-subj', '/CN=Dotted, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:.test,permitted;IP:127.0.0.1/255.255.255.255') &&
  // A server named after a top-level domain (dev.local, app.local), and one beside public addresses.
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('gtld.key'), '-out', at('gtld.pem'), '-days', '2', '-subj', '/CN=gTLD, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:dev.local,permitted;DNS:dev,permitted;IP:192.168.1.5/255.255.255.255') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('appl.key'), '-out', at('appl.pem'), '-days', '2', '-subj', '/CN=app, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:app.local,permitted;DNS:app,permitted;IP:10.0.0.2/255.255.255.255') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('pubip.key'), '-out', at('pubip.pem'), '-days', '2', '-subj', '/CN=Public addresses, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:srv.local,permitted;DNS:localhost,permitted;IP:1.1.1.1/255.255.255.255,permitted;IP:8.8.8.8/255.255.255.255') &&
  // As Outcrop's console makes one for a server called laptop, with its LAN and private addresses.
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('laptop.key'), '-out', at('laptop.pem'), '-days', '2', '-subj', '/CN=laptop, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:laptop.local,permitted;DNS:laptop,permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255,permitted;IP:::1/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,permitted;IP:192.168.1.20/255.255.255.255,permitted;IP:172.16.0.4/255.255.255.255,permitted;IP:100.64.0.9/255.255.255.255,permitted;IP:169.254.3.3/255.255.255.255,permitted;IP:fd12::7/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,permitted;IP:fe80::1/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('wildcard.key'), '-out', at('wildcard.pem'), '-days', '2', '-subj', '/CN=Wider, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:your-server.local,permitted;DNS:lan,permitted;IP:192.0.2.0/255.255.255.0') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('dnsonly.key'), '-out', at('dnsonly.pem'), '-days', '2', '-subj', '/CN=DNS only, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:your-server.local') &&
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('notcritical.key'), '-out', at('notcritical.pem'), '-days', '2', '-subj', '/CN=Not critical, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=permitted;DNS:your-server.local,permitted;IP:192.0.2.10/255.255.255.255')
const read = (name: string): string => readFileSync(at(name), 'utf8')
const opensslFingerprint = (name: string): string => spawnSync('openssl', ['x509', '-in', at(name), '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).stdout.trim().split('=')[1] ?? ''

afterAll(() => {
  rmSync(folder, { recursive: true, force: true })
})

describe('fingerprints', () => {
  it('takes one as a person gives it, in the one form config.json keeps', () => {
    const digits = 'c9422826cdef7029a3d71e0cf35797e393ef2875ffa753759cdc9b7a1e4cd796'
    const kept = 'C9:42:28:26:CD:EF:70:29:A3:D7:1E:0C:F3:57:97:E3:93:EF:28:75:FF:A7:53:75:9C:DC:9B:7A:1E:4C:D7:96'
    for (const given of [digits, kept, kept.toLowerCase(), `sha256 Fingerprint=${kept}`, `SHA256 Fingerprint=${kept}`, ` ${kept.replace(/:/g, ' ')} `]) expect(normalizeFingerprint(given)).toBe(kept)
    expect(isFingerprint(kept)).toBe(true)
    for (const wrong of ['', kept.slice(3), `${kept}:00`, digits.replace('c', 'g'), 'sha1 Fingerprint=AB:CD']) expect(normalizeFingerprint(wrong)).toBeUndefined()
    expect(isFingerprint(kept.toLowerCase())).toBe(false)
  })

  it.skipIf(!made)('is the SHA-256 of the DER bytes, as openssl prints it', () => {
    expect(parseServerCa(read('ca.pem')).sha256).toBe(opensslFingerprint('ca.pem'))
    expect(fingerprintOf(new Uint8Array([1, 2, 3]))).toBe('03:90:58:C6:F2:C0:CB:49:2C:53:3B:0A:4D:14:EF:77:CC:0F:78:AB:CC:CE:D5:28:7D:84:A1:A2:01:1C:FB:81')
  })
})

describe.skipIf(!made)('a certificate authority as the server sends it', () => {
  it('is one certificate of an authority, valid now', () => {
    const ca = parseServerCa(read('ca.pem'))
    expect(ca.subject).toContain('Fieldbook test authority')
    expect(ca.pem).toMatch(/^-----BEGIN CERTIFICATE-----\n[\s\S]+-----END CERTIFICATE-----\n$/)
  })

  it('refuses anything else, saying what it is', () => {
    expect(() => parseServerCa('hello')).toThrow(/not a certificate in PEM/)
    expect(() => parseServerCa(read('ca.pem') + read('other.pem'))).toThrow(/holds 2 PEM blocks/)
    expect(() => parseServerCa(`${read('ca.pem')}\nsomething more`)).toThrow(/more than a certificate/)
    expect(() => parseServerCa(read('ca.key'))).toThrow(/something else than a certificate/)
    expect(() => parseServerCa(read('leaf.pem'))).toThrow(/not that of a certificate authority/)
    expect(() => parseServerCa('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n')).toThrow(/not a certificate Fieldbook can read/)
    expect(() => parseServerCa(read('ca.pem'), new Date(Date.now() + 10 * 86_400_000))).toThrow(/It ended on/)
  })
})

describe.skipIf(!made)('the authority Fieldbook keeps', () => {
  let file = ''
  let sha256 = ''
  beforeAll(async () => {
    file = at('kept.pem')
    const ca = parseServerCa(read('ca.pem'))
    sha256 = ca.sha256
    await writeServerCa(file, ca)
  })

  it('is written 0600, and read back only as the one config.json names', async () => {
    expect((await import('node:fs')).statSync(file).mode & 0o777).toBe(0o600)
    expect(await readServerCa(file, sha256)).toMatchObject({ ok: true, ca: { sha256 } })
    const other = parseServerCa(read('other.pem')).sha256
    expect(await readServerCa(file, other)).toMatchObject({ ok: false, problem: { code: 'server-ca-changed' } })
  })

  it('is refused when others may read or change it, when it is a link, missing, of another owner, or not a certificate', async () => {
    chmodSync(file, 0o644)
    expect(await readServerCa(file, sha256)).toMatchObject({ ok: false, problem: { code: 'server-ca-mode', message: expect.stringMatching(/mode 644; Fieldbook writes it 600\)\. Run fieldbook setup again/) } })
    chmodSync(file, 0o600)
    const link = at('link.pem')
    symlinkSync(file, link)
    expect(await readServerCa(link, sha256)).toMatchObject({ ok: false, problem: { code: 'server-ca-not-plain', message: expect.stringContaining('(it is a link)') } })
    expect(await readServerCa(at('none.pem'), sha256)).toMatchObject({ ok: false, problem: { code: 'server-ca-missing' } })
    expect(await readServerCa(file, sha256, { uid: (process.getuid?.() ?? 0) + 1 })).toMatchObject({ ok: false, problem: { code: 'server-ca-owner' } })
    writeFileSync(at('junk.pem'), 'junk', { mode: 0o600 })
    expect(await readServerCa(at('junk.pem'), sha256)).toMatchObject({ ok: false, problem: { code: 'server-ca-unreadable' } })
  })

  it("on Windows, where the owner and the mode say nothing, reads it with a warning that who may reach it was not checked", async () => {
    chmodSync(file, 0o644)
    try {
      const windows = { platform: 'win32', uid: undefined } as const
      expect(await readServerCa(file, sha256, windows)).toEqual({
        ok: true,
        ca: expect.objectContaining({ sha256 }),
        accessNotChecked: `${file}, the server's certificate authority, was not checked for who else may read or change it: Fieldbook checks that on Windows once DeepSeek Harness is installed.`,
      })
      expect(await readServerCa(file, parseServerCa(read('other.pem')).sha256, windows)).toMatchObject({ ok: false, problem: { code: 'server-ca-changed' } })
      expect(await readServerCa(file, sha256, { platform: 'darwin' })).toMatchObject({ ok: false, problem: { code: 'server-ca-mode' } })
      chmodSync(file, 0o600)
      expect(await readServerCa(file, sha256)).not.toHaveProperty('accessNotChecked')
    } finally {
      chmodSync(file, 0o600)
    }
  })

  it("is what Fieldbook's requests trust, for the server's origin alone, where config.json names it", async () => {
    const config: FieldbookConfig = { ...defaultConfig('https://127.0.0.1:8443'), server: { url: 'https://127.0.0.1:8443', caSha256: sha256 } }
    expect(await serverTrustOf({ serverCa: () => file }, config)).toEqual({ origin: 'https://127.0.0.1:8443', ca: parseServerCa(read('ca.pem')).pem })
    expect(await serverTrustOf({ serverCa: () => file }, defaultConfig('https://127.0.0.1:8443'))).toBeUndefined()
    await expect(serverTrustOf({ serverCa: () => at('none.pem') }, config)).rejects.toThrow(/is not there/)
  })
})

describe.skipIf(!made)('name constraints', () => {
  it("count an authority as limited to the server only where they name the server's own names exactly and single addresses, marked critical", () => {
    const limited = parseServerCa(read('limited.pem'))
    expect(nameConstraintsOf(limited.der)).toMatchObject({ critical: true, dns: ['your-server.local', 'your-server', 'localhost'] })
    // Reached by its name, the names Outcrop's console writes (the name, its first label with and without .local,
    // localhost) are the server's own.
    for (const host of ['your-server.local', 'YOUR-SERVER.local', 'your-server']) expect(isLimitedTo(limited, host), host).toBe(true)
    // Reached as localhost, the authority's other names are not this host's.
    expect(isLimitedTo(limited, 'localhost')).toBe(false)
    for (const host of ['evil.example', 'other.local', 'xyour-server.local', 'box.your-server.local']) expect(isLimitedTo(limited, host), host).toBe(false)
    // Reached by an address, its names cannot be told from the address: only localhost may stand beside it.
    for (const host of ['192.168.1.10', '127.0.0.1', '[fd00::1]']) expect(isLimitedTo(limited, host), host).toBe(false)
    expect(isLimitedTo(parseServerCa(read('ca.pem')), '127.0.0.1')).toBe(false)
  })

  it('refuses top-level names, names with a leading dot, other names, ranges of addresses and odd masks, as hostile servers made them', () => {
    for (const [name, hosts] of [
      ['tld.pem', ['localhost', 'x.local', '127.0.0.1', 'registry.npmjs.org', '8.8.8.8']],
      ['oddmask.pem', ['outcrop.test', '127.0.0.1', '8.8.8.8']],
      ['dotted.pem', ['outcrop.test', 'x.test', '127.0.0.1']],
      ['wildcard.pem', ['your-server.local', '192.0.2.10']],
    ] as const) {
      for (const host of hosts) expect(isLimitedTo(parseServerCa(read(name)), host), `${name} ${host}`).toBe(false)
    }
    expect(nameConstraintsOf(parseServerCa(read('tld.pem')).der)?.dns).toEqual(['com', 'org', 'net', 'io', 'local'])
  })

  it("refuses a first label that is a top-level domain, and public addresses but the server's own", () => {
    for (const host of ['dev.local', 'dev', 'app.local', '192.168.1.5']) expect(isLimitedTo(parseServerCa(read('gtld.pem')), host), `gtld ${host}`).toBe(false)
    for (const host of ['app.local', 'app', '10.0.0.2']) expect(isLimitedTo(parseServerCa(read('appl.pem')), host), `appl ${host}`).toBe(false)
    for (const host of ['srv.local', 'localhost', '1.1.1.1']) expect(isLimitedTo(parseServerCa(read('pubip.pem')), host), `pubip ${host}`).toBe(false)
    // A server called laptop, which is no top-level domain, with private addresses of every kind: limited.
    for (const host of ['laptop.local', 'laptop']) expect(isLimitedTo(parseServerCa(read('laptop.pem')), host), host).toBe(true)
  })

  it('tells private addresses from public ones', () => {
    const v4 = (text: string): Uint8Array => Uint8Array.from(text.split('.').map(Number))
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.255']) expect(isPrivateAddress(v4(address)), address).toBe(true)
    for (const address of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '192.169.0.1', '100.128.0.1', '100.63.255.255', '0.0.0.0']) expect(isPrivateAddress(v4(address)), address).toBe(false)
    const v6 = (first: number[], last = 0): Uint8Array => Uint8Array.from([...first, ...Array<number>(16 - first.length - 1).fill(0), last])
    expect(isPrivateAddress(v6([], 1))).toBe(true)
    expect(isPrivateAddress(v6([0xfd, 0x12]))).toBe(true)
    expect(isPrivateAddress(v6([0xfe, 0x80]))).toBe(true)
    expect(isPrivateAddress(v6([0x20, 0x01], 1))).toBe(false)
    expect(isPrivateAddress(v6([0xfe, 0xc0]))).toBe(false)
  })

  it('counts none limited without constraints, with constraints on names alone, or not marked critical', () => {
    for (const name of ['ca.pem', 'dnsonly.pem', 'notcritical.pem']) expect(isLimitedTo(parseServerCa(read(name)), 'your-server.local'), name).toBe(false)
    expect(nameConstraintsOf(parseServerCa(read('ca.pem')).der)).toBeUndefined()
  })
})

describe.skipIf(!made)("requests to a server signed by its own authority", () => {
  const servers: Server[] = []
  let https = ''
  let http = ''
  beforeAll(async () => {
    const health = JSON.stringify({ status: 'ok', service: 'strata', gateway: '0.1.0' })
    const secure = createHttpsServer({ key: read('server.key'), cert: read('server.pem') }, (_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(health))
    const plain = createServer((request, response) => {
      if (request.url === '/v1/outcrop/ca.crt') response.writeHead(200, { 'content-type': 'application/x-pem-file' }).end(read('ca.pem'))
      else if (request.url === '/v1/outcrop/two.crt') response.end()
      else response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"no_ca"}}')
    })
    for (const server of [secure, plain]) {
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    }
    https = `https://127.0.0.1:${(secure.address() as AddressInfo).port}`
    http = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    for (const server of servers) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('trusts the authority for its own origin only, and the computer\'s own trust stays as it was', async () => {
    const ca = read('ca.pem')
    expect((await getHealth(https, { trust: { origin: https, ca } })).service).toBe('strata')
    // Not trusted without it, nor for another origin.
    const without = await getHealth(https).catch((error: unknown) => error)
    expect(without).toBeInstanceOf(OutcropError)
    expect((without as OutcropError).code).toBe('certificate')
    const elsewhere = await getHealth(https, { trust: { origin: 'https://127.0.0.1:1', ca } }).catch((error: unknown) => error)
    expect((elsewhere as OutcropError).code).toBe('certificate')
    // Nor by another authority.
    const other = await getHealth(https, { trust: { origin: https, ca: read('other.pem') } }).catch((error: unknown) => error)
    expect((other as OutcropError).code).toBe('certificate')
  })

  it("keeps the computer's own trust beside the server's authority: a server signed by an authority the system trusts still answers", async () => {
    const tls = await import('node:tls')
    const before = tls.getCACertificates('default')
    // The other authority stands in for one in the system's store.
    tls.setDefaultCACertificates([...before, read('other.pem')])
    const publicServer = createHttpsServer({ key: read('server.key'), cert: read('public.pem') }, (_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok","service":"strata"}'))
    await new Promise<void>((resolve) => publicServer.listen(0, '127.0.0.1', resolve))
    try {
      const url = `https://127.0.0.1:${(publicServer.address() as AddressInfo).port}`
      expect((await getHealth(url, { trust: { origin: url, ca: read('ca.pem') } })).service).toBe('strata')
    } finally {
      tls.setDefaultCACertificates(before)
      publicServer.closeAllConnections()
      await new Promise((resolve) => publicServer.close(resolve))
    }
  })

  it('fetches the authority from the CA route, and says when the server has none', async () => {
    expect((await fetchServerCa(http)).sha256).toBe(opensslFingerprint('ca.pem'))
    await expect(fetchServerCa('http://127.0.0.1:1')).rejects.toThrow(OutcropError)
  })
})

describe('config.json and the agent', () => {
  const sha = 'C9:42:28:26:CD:EF:70:29:A3:D7:1E:0C:F3:57:97:E3:93:EF:28:75:FF:A7:53:75:9C:DC:9B:7A:1E:4C:D7:96'

  it("keeps the authority's fingerprint with an https server only, written as Fieldbook writes it", () => {
    const base = { version: 1, server: { url: 'https://YOUR-SERVER.local:8443', caSha256: sha } }
    expect(validateConfig(base)).toMatchObject({ ok: true, config: { server: { url: 'https://YOUR-SERVER.local:8443', caSha256: sha } } })
    expect(validateConfig({ version: 1, server: { url: 'https://YOUR-SERVER.local:8443' } })).toMatchObject({ ok: true, config: { server: { url: 'https://YOUR-SERVER.local:8443' } } })
    expect(validateConfig({ ...base, server: { ...base.server, caSha256: sha.toLowerCase() } })).toMatchObject({ ok: false, problems: [{ field: 'server.caSha256' }] })
    expect(validateConfig({ ...base, server: { url: 'http://YOUR-SERVER.local:8080', caSha256: sha } })).toMatchObject({ ok: false, problems: [{ field: 'server.caSha256', message: expect.stringMatching(/for a server reached over HTTPS/) }] })
  })

  it("never gives dsh the authority through its environment, and leaves the person's NODE_EXTRA_CA_CERTS out", () => {
    const options = { dshHome: '/h/dsh', agentsHome: '/h/agents', serverUrl: 'https://YOUR-SERVER.local:8443' }
    const { env, removed } = dshEnvironment({ NODE_EXTRA_CA_CERTS: '/tmp/theirs.pem', node_extra_ca_certs: '/tmp/x', PATH: '/usr/bin' }, options)
    expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined()
    expect(env['node_extra_ca_certs']).toBeUndefined()
    expect(removed).toEqual(['NODE_EXTRA_CA_CERTS', 'node_extra_ca_certs'])
  })

  it("counts the authority's file in the agent's configuration hash, and leaves the hash of a setup without one as it was", () => {
    const config = defaultConfig('https://YOUR-SERVER.local:8443')
    const facts = { config, dshVersion: '0.2.2-rc.5', nodeVersion: '24.22.3', patch: 'x' }
    const without = agentConfigHash(facts)
    expect(agentConfigHash({ ...facts, serverCaSha256: undefined })).toBe(without)
    expect(agentConfigHash({ ...facts, serverCaSha256: sha })).not.toBe(without)
    expect(agentConfigHash({ ...facts, serverCaSha256: 'not-as-named:server-ca-changed' })).not.toBe(agentConfigHash({ ...facts, serverCaSha256: sha }))
  })
})
