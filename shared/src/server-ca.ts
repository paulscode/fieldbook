// The server's own certificate authority (PLAN §10 Q9 (d); Outcrop's SECURITY.md, "HTTPS through pairing"): the one
// certificate that signs the server's HTTPS port, kept in `config/server-ca.pem` (mode 0600), its SHA-256 fingerprint
// in config.json's `server.caSha256`. Fieldbook trusts it for that server's origin only: its own requests to the server
// add it to what Node trusts (RequestOptions.trust), and dsh gets it as NODE_EXTRA_CA_CERTS (launch.ts). It is never
// put in the computer's store.
//
// A certificate fetched over plain HTTP proves nothing by itself: it is kept only once its fingerprint matches one
// that came another way, the fingerprint a pairing's answer carries, or the one the person compared with the console's.
import { createHash, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { writeFileAtomic } from './atomic.ts'
import type { FieldbookConfig } from './config.ts'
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
  return { pem: certificate.toString(), sha256: fingerprintOf(certificate.raw), subject: certificate.subject.replace(/\n/g, ', ') }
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

export type ServerCaRead = { readonly ok: true; readonly ca: ServerCa } | { readonly ok: false; readonly problem: ServerCaProblem }

/**
 * Read the kept certificate authority and check that it is the one config.json names: a plain file (not a link), the
 * person's own, that only they can read or change (no permission bits beyond the owner's), one CA certificate, valid
 * now, whose fingerprint is `expected`.
 * @param uid - the person's user id; the process's when left out.
 */
export async function readServerCa(file: string, expected: string, { uid = process.getuid?.() }: { uid?: number | undefined } = {}): Promise<ServerCaRead> {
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
    if (uid !== undefined && opened.uid !== uid) return fail('server-ca-owner', `${file}, the server's certificate authority, belongs to another user.`)
    if ((opened.mode & 0o077) !== 0) return fail('server-ca-mode', `${file}, the server's certificate authority, may be read or changed by others (mode ${(opened.mode & 0o777).toString(8)}; Fieldbook writes it 600).`)
    if (opened.size > MAX_CA_BYTES) return fail('server-ca-unreadable', `${file} is larger than a certificate authority is.`)
    const text = (await handle.readFile()).toString('utf8')
    let ca: ServerCa
    try {
      ca = parseServerCa(text)
    } catch (error) {
      return fail('server-ca-unreadable', `${file} is not the server's certificate authority: ${(error as Error).message}`)
    }
    if (ca.sha256 !== expected) return fail('server-ca-changed', `${file} is not the certificate authority config.json names: its fingerprint is ${ca.sha256}, and config.json's is ${expected}.`)
    return { ok: true, ca }
  } catch (error) {
    return fail('server-ca-unreadable', `${file}, the server's certificate authority, cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}.`)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * What Fieldbook's own requests to the server trust: the kept certificate authority, for the server's origin, where
 * config.json names one; nothing more where it does not.
 * @throws ServerCaError when config.json names one and the file is not it (readServerCa's message).
 */
export async function serverTrustOf(file: string, config: FieldbookConfig): Promise<ServerTrust | undefined> {
  const expected = config.server.caSha256
  if (expected === undefined) return undefined
  const read = await readServerCa(file, expected)
  if (!read.ok) throw new ServerCaError(read.problem.message)
  return { origin: new URL(config.server.url).origin, ca: read.ca.pem }
}
