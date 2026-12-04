// Which server this computer's token is for. The token goes only to the server it was stored for: a run of setup
// with another --server, or a config.json that names another, does not send it there (and so never over plain HTTP to
// a server it was not made for), but asks for that server's own token. Setup notes the server's origin (scheme, host
// and port) in the data folder (TOKEN_FOR_FILE) once the server has accepted the token, whenever the note says
// otherwise. The one move allowed without a new token is from HTTP to HTTPS on the same host, to any port (Outcrop's
// HTTPS is on its own port, 8443 beside 8080): the token then goes encrypted to the very host it was made for. A note
// of a host alone (written before origins were) counts as that host over HTTP; a home with no note takes config.json's
// server.
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { readPlainFile, writeFileAtomic } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'

/** The note, in the data folder: the origin, alone on a line. */
export const TOKEN_FOR_FILE = 'token-for'

/** A server address's origin, as compared: `scheme://host:port`, host in lower case, the port always written. */
export function originOf(address: string): string | undefined {
  try {
    const url = new URL(address.includes('://') ? address : `http://${address}`)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80'
    return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`
  } catch {
    return undefined
  }
}

/** A server address's host name, in lower case: what the messages name. */
export function hostOf(address: string): string | undefined {
  const origin = originOf(address)
  return origin === undefined ? undefined : new URL(origin).hostname
}

/** The origin the stored token is for, as noted; `undefined` when there is no note. A host alone is that host on HTTP. */
export async function readTokenHost(paths: FieldbookPaths): Promise<string | undefined> {
  let noted: string | undefined
  try {
    noted = (await readPlainFile(join(paths.dataDir, TOKEN_FOR_FILE), { maxBytes: 1024 }))?.toString('utf8').trim()
  } catch {
    return undefined
  }
  if (noted === undefined || noted === '') return undefined
  return noted.includes('://') ? originOf(noted) : `http://${noted.toLowerCase()}:*`
}

/** Note the origin of the server the stored token is for. */
export async function writeTokenHost(paths: FieldbookPaths, serverUrl: string): Promise<void> {
  const origin = originOf(serverUrl)
  if (origin !== undefined) await writeFileAtomic(join(paths.dataDir, TOKEN_FOR_FILE), `${origin}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** Whether a token stored for `stored` may go to `target`: the same origin, or HTTPS on the same host as an HTTP one. */
export function mayGo(stored: string, target: string): boolean {
  const [from, to] = [new URL(stored.replace(/:\*$/, '')), new URL(target)]
  const anyPort = stored.endsWith(':*')
  if (from.hostname !== to.hostname) return false
  if (to.protocol === 'https:' && from.protocol === 'http:') return true
  return from.protocol === to.protocol && (anyPort || stored === target)
}

/**
 * Whether the stored token may be sent to a server: the one it was noted for (mayGo), or, without a note, the one
 * config.json names (`configured`); never when neither is known.
 */
export async function tokenIsFor(paths: FieldbookPaths, serverUrl: string, configured: string | undefined): Promise<{ readonly ok: boolean; readonly storedFor: string | undefined }> {
  const storedFor = (await readTokenHost(paths)) ?? (configured === undefined ? undefined : originOf(configured))
  const target = originOf(serverUrl)
  return { ok: storedFor !== undefined && target !== undefined && mayGo(storedFor, target), storedFor: storedFor?.replace(/:\*$/, '') }
}

/**
 * The note, in the data folder, of the fingerprint of the certificate authority pairing gave with the stored token:
 * kept with the token, so that a run that could not move to HTTPS (the server gave another authority) checks the next
 * one against it, rather than against nothing.
 */
export const TOKEN_CA_FILE = 'token-ca'

/** The fingerprint pairing gave with the stored token; `undefined` when there is none, or the note is not one. */
export async function readTokenCa(paths: FieldbookPaths): Promise<string | undefined> {
  try {
    const noted = (await readPlainFile(join(paths.dataDir, TOKEN_CA_FILE), { maxBytes: 1024 }))?.toString('utf8').trim()
    return noted !== undefined && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(noted) ? noted : undefined
  } catch {
    return undefined
  }
}

/** Note the fingerprint pairing gave with the token just stored; or, with none, take away a note of an earlier one. */
export async function writeTokenCa(paths: FieldbookPaths, sha256: string | undefined): Promise<void> {
  if (sha256 === undefined) await rm(join(paths.dataDir, TOKEN_CA_FILE), { force: true })
  else await writeFileAtomic(join(paths.dataDir, TOKEN_CA_FILE), `${sha256}\n`, { mode: 0o600, dirMode: 0o700 })
}
