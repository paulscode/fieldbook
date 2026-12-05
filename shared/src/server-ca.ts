// The server's own certificate authority (PLAN §10 Q9 (d); Outcrop's SECURITY.md, "HTTPS through pairing"): the one
// certificate that signs the server's HTTPS port, kept in `config/server-ca.pem` (mode 0600), its SHA-256 fingerprint
// in config.json's `server.caSha256`. Fieldbook trusts it for that server's origin only: its own requests to the server
// add it to what Node trusts (RequestOptions.trust), and dsh's process alone through Fieldbook's guard, which the patch
// names it to (rows.ts, serverCaFile): never through the environment, which the commands dsh runs inherit. It is never
// put in the computer's store.
//
// A certificate fetched over plain HTTP proves nothing by itself: it is kept only once its fingerprint matches one
// that came another way, the fingerprint a pairing's answer carries, or the one the person compared with the console's.
import { createHash, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isIPv4, isIPv6 } from 'node:net'
import type { FileHandle } from 'node:fs/promises'
import { writeFileAtomic } from './atomic.ts'
import type { FieldbookConfig } from './config.ts'
import { checkWindowsAccess } from './file-access.ts'
import type { FieldbookPaths } from './paths.ts'
import { TLDS } from './tlds.ts'
import { getText, OutcropError, serverOrigin } from './outcrop/http.ts'
import type { RequestOptions, ServerTrust } from './outcrop/http.ts'

/** Where Outcrop serves its CA: `GET /v1/outcrop/ca.crt`, on the API's port, without a token. */
export const CA_PATH = '/v1/outcrop/ca.crt'

/** The most a CA certificate may be for Fieldbook to read it: Outcrop's is under 1 KiB. */
const MAX_CA_BYTES = 64 * 1024

/** A fingerprint as config.json keeps it and `openssl x509 -fingerprint -sha256` prints it: `3F:A2:…:9C`. */
const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/

/** The certificate authority is not one Fieldbook takes. The message says why, plainly. */
export class ServerCaError extends Error {
  override name = 'ServerCaError'
}

/** A certificate authority, checked: one certificate, a CA, valid now. */
export interface ServerCa {
  /** The certificate, PEM, as Node writes it. */
  readonly pem: string
  /** The SHA-256 fingerprint of its DER bytes, upper-case hex pairs separated by colons. */
  readonly sha256: string
  /** Its subject, for a message: `CN=Outcrop local CA (…)`. */
  readonly subject: string
  /** Its DER bytes. */
  readonly der: Uint8Array
}

/** Whether a text is a fingerprint in the form config.json keeps. */
export function isFingerprint(text: string): boolean {
  return FINGERPRINT.test(text)
}

/**
 * A fingerprint as a person may give it, in the one form Fieldbook keeps: the 64 hex digits of a SHA-256, in either
 * case, with or without colons (or spaces), with or without what openssl prints before it (`sha256 Fingerprint=`).
 * @returns `undefined` when it is not one.
 */
export function normalizeFingerprint(text: string): string | undefined {
  const digits = text
    .trim()
    .replace(/^(?:sha-?256\s*)?(?:fingerprint\s*)?[=:]?\s*/i, '')
    .replace(/[:\s]/g, '')
  if (!/^[0-9A-Fa-f]{64}$/.test(digits)) return undefined
  return digits.toUpperCase().replace(/(..)(?!$)/g, '$1:')
}

/** The SHA-256 fingerprint of a certificate's DER bytes, as config.json keeps it. */
export function fingerprintOf(der: Uint8Array): string {
  return createHash('sha256').update(der).digest('hex').toUpperCase().replace(/(..)(?!$)/g, '$1:')
}

/**
 * Check a certificate authority as the server sends it: exactly one PEM certificate and nothing else, a CA by its
 * basic constraints, and valid now.
 * @throws ServerCaError saying which of these it is not.
 */
export function parseServerCa(text: string, now: Date = new Date()): ServerCa {
  const blocks = text.match(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g) ?? []
  const rest = blocks.reduce((left, block) => left.replace(block, ''), text).trim()
  if (blocks.length === 0) throw new ServerCaError('It is not a certificate in PEM.')
  if (blocks.length > 1) throw new ServerCaError(`It holds ${blocks.length} PEM blocks; a certificate authority is one certificate.`)
  if (rest !== '') throw new ServerCaError('It holds more than a certificate.')
  if (!/^-----BEGIN CERTIFICATE-----/.test(blocks[0] ?? '')) throw new ServerCaError('It holds something else than a certificate.')
  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(blocks[0] ?? '')
  } catch {
    throw new ServerCaError('It is not a certificate Fieldbook can read.')
  }
  if (!certificate.ca) throw new ServerCaError('It is a certificate, but not that of a certificate authority (its basic constraints do not say CA).')
  if (certificate.validToDate.getTime() <= now.getTime()) throw new ServerCaError(`It ended on ${certificate.validToDate.toISOString().slice(0, 10)}.`)
  if (certificate.validFromDate.getTime() > now.getTime()) throw new ServerCaError(`It begins only on ${certificate.validFromDate.toISOString().slice(0, 10)}.`)
  return { pem: certificate.toString(), sha256: fingerprintOf(certificate.raw), subject: certificate.subject.replace(/\n/g, ', '), der: new Uint8Array(certificate.raw) }
}

/**
 * Fetch the server's certificate authority from its CA route, and check it (parseServerCa). What came is not trusted
 * yet: its fingerprint must still match one that came another way.
 * @param serverUrl - the address it is fetched from: the server's HTTP address, before HTTPS can be checked.
 * @throws OutcropError when the server cannot be reached or has no CA to give (404 `no_ca`); ServerCaError when what
 * it gives is not one.
 */
export async function fetchServerCa(serverUrl: string, options: RequestOptions = {}): Promise<ServerCa> {
  const origin = serverOrigin(serverUrl)
  const { status, text } = await getText(new URL(CA_PATH, origin), options, MAX_CA_BYTES)
  if (status === 404) throw new OutcropError('http', `${origin.host} has no certificate authority to give (its API has no HTTPS port, or the server could not read the authority that signs it).`, status)
  if (status !== 200) throw new OutcropError('http', `${origin.host} answered ${CA_PATH} with HTTP ${status}.`, status)
  return parseServerCa(text)
}

/** Write the certificate authority, mode 0600, replacing the file in one step. */
export async function writeServerCa(file: string, ca: ServerCa): Promise<void> {
  await writeFileAtomic(file, ca.pem, { mode: 0o600, dirMode: 0o700 })
}

/** What is wrong with the kept certificate authority, in a sentence, with what to do. */
export interface ServerCaProblem {
  readonly code: 'server-ca-missing' | 'server-ca-not-plain' | 'server-ca-owner' | 'server-ca-mode' | 'server-ca-unreadable' | 'server-ca-changed'
  readonly message: string
}

/**
 * The kept authority, read and checked; or what is wrong with it. `accessNotChecked`, where it is there, says that who
 * may read or change the file could not be checked on this system yet (Windows: file-access.ts), after the file's
 * name: a warning to show, not a failure.
 */
export type ServerCaRead = { readonly ok: true; readonly ca: ServerCa; readonly accessNotChecked?: string } | { readonly ok: false; readonly problem: ServerCaProblem }

/**
 * Read the kept certificate authority and check that it is the one config.json names: a plain file (not a link), the
 * person's own, that only they can read or change (no permission bits beyond the owner's), one CA certificate, valid
 * now, whose fingerprint is `expected`. On Windows, who may read or change it is not checked yet (`accessNotChecked`).
 * @param uid - the person's user id; the process's when left out.
 * @param platform - the system; this process's when left out.
 */
export async function readServerCa(file: string, expected: string, { uid = process.getuid?.(), platform = process.platform }: { uid?: number | undefined; platform?: NodeJS.Platform } = {}): Promise<ServerCaRead> {
  const again = 'Run fieldbook setup again: it fetches the server\'s certificate authority anew and asks you to compare its fingerprint.'
  const fail = (code: ServerCaProblem['code'], message: string): ServerCaRead => ({ ok: false, problem: { code, message: `${message} ${again}` } })
  let handle: FileHandle | undefined
  try {
    const seen = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (seen === undefined) return fail('server-ca-missing', `config.json says the server's certificate authority is kept in ${file}, and it is not there.`)
    if (!seen.isFile()) return fail('server-ca-not-plain', `${file}, the server's certificate authority, is not a plain file${seen.isSymbolicLink() ? ' (it is a link)' : ''}.`)
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== seen.ino || opened.dev !== seen.dev) return fail('server-ca-not-plain', `${file}, the server's certificate authority, changed while Fieldbook read it.`)
    // Windows has no user ID, and its mode bits say nothing of who may reach a file: the seam, which does not check yet.
    const windows = platform === 'win32' ? checkWindowsAccess(file) : undefined
    if (windows?.kind === 'refused') return fail('server-ca-owner', `${file}, the server's certificate authority, ${windows.what}.`)
    if (windows === undefined) {
      if (uid !== undefined && opened.uid !== uid) return fail('server-ca-owner', `${file}, the server's certificate authority, belongs to another user.`)
      if ((opened.mode & 0o077) !== 0) return fail('server-ca-mode', `${file}, the server's certificate authority, may be read or changed by others (mode ${(opened.mode & 0o777).toString(8)}; Fieldbook writes it 600).`)
    }
    if (opened.size > MAX_CA_BYTES) return fail('server-ca-unreadable', `${file} is larger than a certificate authority is.`)
    const text = (await handle.readFile()).toString('utf8')
    let ca: ServerCa
    try {
      ca = parseServerCa(text)
    } catch (error) {
      return fail('server-ca-unreadable', `${file} is not the server's certificate authority: ${(error as Error).message}`)
    }
    if (ca.sha256 !== expected) return fail('server-ca-changed', `${file} is not the certificate authority config.json names: its fingerprint is ${ca.sha256}, and config.json's is ${expected}.`)
    return windows?.kind === 'not-checked' ? { ok: true, ca, accessNotChecked: `${file}, the server's certificate authority, ${windows.what}.` } : { ok: true, ca }
  } catch (error) {
    return fail('server-ca-unreadable', `${file}, the server's certificate authority, cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}.`)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * What Fieldbook's own requests to the server trust: the kept certificate authority, for the server's origin, where
 * config.json names one; nothing more where it does not. Who may read or change the file, where that cannot be
 * checked yet (Windows: `accessNotChecked`), is not this function's to say: doctor, setup and the privacy check before
 * each start of the agent warn of it.
 * @throws ServerCaError when config.json names one and the file is not it (readServerCa's message).
 */
export async function serverTrustOf(paths: Pick<FieldbookPaths, 'serverCa'>, config: FieldbookConfig): Promise<ServerTrust | undefined> {
  const expected = config.server.caSha256
  if (expected === undefined) return undefined
  const read = await readServerCa(paths.serverCa(expected), expected)
  if (!read.ok) throw new ServerCaError(read.problem.message)
  return { origin: new URL(config.server.url).origin, ca: read.ca.pem }
}

// --- Name constraints ---

/** What a certificate authority's name constraints permit, as far as a server's certificate goes: names and addresses. */
export interface NameConstraints {
  /** The extension is marked critical: a verifier that does not understand it must refuse the certificate. */
  readonly critical: boolean
  /** The DNS names permitted, and the names below them; none when the extension permits no DNS name subtree. */
  readonly dns: readonly string[]
  /** The address ranges permitted: the address and its mask, as bytes (4 for IPv4, 16 for IPv6). */
  readonly ips: readonly { readonly address: Uint8Array; readonly mask: Uint8Array }[]
}

/** The OID of name constraints, 2.5.29.30, as DER. */
const NAME_CONSTRAINTS_OID = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e])

/** One DER element: its tag, and where its content is. */
interface Element {
  readonly tag: number
  readonly start: number
  readonly end: number
}

function element(der: Uint8Array, at: number, limit: number): Element {
  if (at + 2 > limit) throw new ServerCaError('Its DER is cut short.')
  const tag = der[at] ?? 0
  let length = der[at + 1] ?? 0
  let start = at + 2
  if (length & 0x80) {
    const bytes = length & 0x7f
    if (bytes === 0 || bytes > 4 || start + bytes > limit) throw new ServerCaError('Its DER has a length Fieldbook cannot read.')
    length = 0
    for (let index = 0; index < bytes; index += 1) length = length * 256 + (der[start + index] ?? 0)
    start += bytes
  }
  if (start + length > limit) throw new ServerCaError('Its DER is cut short.')
  return { tag, start, end: start + length }
}

function children(der: Uint8Array, parent: Element): Element[] {
  const found: Element[] = []
  for (let at = parent.start; at < parent.end; ) {
    const child = element(der, at, parent.end)
    found.push(child)
    at = child.end
  }
  return found
}

/**
 * The name constraints of a certificate, from its DER: `undefined` when it has none.
 * @throws ServerCaError when its DER cannot be read.
 */
export function nameConstraintsOf(der: Uint8Array): NameConstraints | undefined {
  const certificate = element(der, 0, der.length)
  const [tbs] = children(der, certificate)
  if (tbs === undefined) throw new ServerCaError('It is not a certificate Fieldbook can read.')
  // The extensions are the [3] element at the end of the TBSCertificate.
  const extensions = children(der, tbs).find((child) => child.tag === 0xa3)
  if (extensions === undefined) return undefined
  const [list] = children(der, extensions)
  if (list === undefined) return undefined
  for (const extension of children(der, list)) {
    const parts = children(der, extension)
    const oid = parts[0]
    if (oid === undefined || !Buffer.from(der.subarray(oid.start - 2, oid.end)).equals(NAME_CONSTRAINTS_OID)) continue
    const critical = parts.length === 3 && parts[1]?.tag === 0x01 && der[parts[1].start] !== 0
    const value = parts[parts.length - 1]
    if (value === undefined || value.tag !== 0x04) throw new ServerCaError('Its name constraints cannot be read.')
    const inner = element(der, value.start, value.end)
    const dns: string[] = []
    const ips: { address: Uint8Array; mask: Uint8Array }[] = []
    // Only the permitted subtrees ([0]); excluded ones ([1]) narrow it further, which only makes it safer.
    for (const subtrees of children(der, inner).filter((child) => child.tag === 0xa0)) {
      for (const subtree of children(der, subtrees)) {
        const [base] = children(der, subtree)
        if (base === undefined) continue
        const bytes = der.subarray(base.start, base.end)
        if (base.tag === 0x82) dns.push(Buffer.from(bytes).toString('latin1').toLowerCase())
        else if (base.tag === 0x87 && (bytes.length === 8 || bytes.length === 32)) ips.push({ address: bytes.subarray(0, bytes.length / 2), mask: bytes.subarray(bytes.length / 2) })
      }
    }
    return { critical, dns, ips }
  }
  return undefined
}

/**
 * Whether a certificate authority can sign for nothing but this server: name constraints marked critical, permitting
 * both names and addresses (so that neither kind is left open), in which every address is a single one (a /32 or a
 * /128) and every name is one of the server's own, exactly as Outcrop's console writes them: the host itself, its
 * first label, that label with `.local`, or `localhost`; never a name with a leading dot or a wildcard, nor any other
 * name, a domain (a top-level one such as `com` among them) covering every name below it. The host must be among them.
 * A single label that is a top-level domain of the DNS root zone (tlds.ts: a server called dev.local) is not the
 * server's own, it is every site below it. Every address must be of a private network, or the very address the server
 * is reached at. Reached by an address, the server's names cannot be told from its address, so only `localhost` may
 * be named beside the addresses. A StartOS root, or anything wider, is not limited: the person compares its fingerprint instead.
 * @param host - the server's host as a URL gives it: a name, an IPv4 address, or an IPv6 address in brackets.
 */
export function isLimitedTo(ca: { readonly der: Uint8Array }, host: string): boolean {
  let constraints: NameConstraints | undefined
  try {
    constraints = nameConstraintsOf(ca.der)
  } catch {
    return false
  }
  if (constraints === undefined || !constraints.critical || constraints.dns.length === 0 || constraints.ips.length === 0) return false
  // Every address range a single address.
  if (!constraints.ips.every((range) => (range.mask.length === 4 || range.mask.length === 16) && range.mask.length === range.address.length && range.mask.every((byte) => byte === 0xff))) return false
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  const address = addressBytes(bare)
  // Every address one of a private network (loopback, RFC 1918, link-local, CGNAT, IPv6 ULA); a public one only as
  // the address the server is reached at.
  if (!constraints.ips.every((range) => isPrivateAddress(range.address) || (address !== undefined && range.address.length === address.length && range.address.every((byte, index) => byte === address[index])))) return false
  const first = bare.split('.')[0] ?? ''
  const own = address !== undefined ? new Set(['localhost']) : new Set([bare, first, `${first}.local`, 'localhost'])
  // Every name one of the server's own, exactly; a single label never a top-level domain (`dev` permits every *.dev).
  if (!constraints.dns.every((name) => /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name) && own.has(name) && (name.includes('.') || name === 'localhost' || !TLDS.has(name)))) return false
  if (address !== undefined) return constraints.ips.some((range) => range.address.length === address.length && address.every((byte, index) => byte === range.address[index]))
  return constraints.dns.includes(bare)
}

/**
 * Whether an address (4 or 16 bytes) is of a network no one is given on the Internet: loopback, RFC 1918, link-local,
 * CGNAT (100.64.0.0/10); IPv6 loopback, unique local (fc00::/7), link-local (fe80::/10).
 */
export function isPrivateAddress(address: Uint8Array): boolean {
  const [a = 0, b = 0] = address
  if (address.length === 4) return a === 127 || a === 10 || (a === 172 && (b & 0xf0) === 16) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && (b & 0xc0) === 64)
  if (address.length !== 16) return false
  const loopback = address.subarray(0, 15).every((byte) => byte === 0) && address[15] === 1
  return loopback || (a & 0xfe) === 0xfc || (a === 0xfe && (b & 0xc0) === 0x80)
}

/** An IPv4 or IPv6 address as bytes; `undefined` for a name. */
function addressBytes(host: string): Uint8Array | undefined {
  if (isIPv4(host)) return Uint8Array.from(host.split('.').map(Number))
  if (!isIPv6(host)) return undefined
  const [head = '', tail = ''] = host.includes('::') ? host.split('::') : [host, '']
  const groups = (part: string): string[] => (part === '' ? [] : part.split(':'))
  let left = groups(head)
  let right = groups(tail)
  const last = (right.length > 0 ? right : left).at(-1) ?? ''
  if (isIPv4(last)) {
    const [a = 0, b = 0, c = 0, d = 0] = last.split('.').map(Number)
    const replace = [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)]
    if (right.length > 0) right = [...right.slice(0, -1), ...replace]
    else left = [...left.slice(0, -1), ...replace]
  }
  const all = host.includes('::') ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left
  const bytes = new Uint8Array(16)
  all.forEach((group, index) => {
    const value = Number.parseInt(group, 16)
    bytes[index * 2] = value >> 8
    bytes[index * 2 + 1] = value & 0xff
  })
  return bytes
}
