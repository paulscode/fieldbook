// Which server this computer's token is for. The token goes only to the server it was stored for: a run of setup
// with another --server, or a config.json that names another, does not send it there (and so never over plain HTTP to
// a host it was not made for), but asks for that server's own token. Setup notes the server's host name when it
// stores a token, in the data folder (TOKEN_FOR_FILE); a home set up before that note was kept takes config.json's.
import { join } from 'node:path'
import { readPlainFile, writeFileAtomic } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'

/** The note, in the data folder: the host name, alone on a line. */
export const TOKEN_FOR_FILE = 'token-for'

/** A server address's host name, as compared: in lower case, whatever its scheme and port. `undefined` for no URL. */
export function hostOf(address: string): string | undefined {
  try {
    return new URL(address.includes('://') ? address : `http://${address}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/** The host name the stored token is for; `undefined` when there is no note. */
export async function readTokenHost(paths: FieldbookPaths): Promise<string | undefined> {
  try {
    const host = (await readPlainFile(join(paths.dataDir, TOKEN_FOR_FILE), { maxBytes: 1024 }))?.toString('utf8').trim().toLowerCase()
    return host === undefined || host === '' ? undefined : host
  } catch {
    return undefined
  }
}

/** Note the host name of the server the stored token is for. */
export async function writeTokenHost(paths: FieldbookPaths, serverUrl: string): Promise<void> {
  const host = hostOf(serverUrl)
  if (host !== undefined) await writeFileAtomic(join(paths.dataDir, TOKEN_FOR_FILE), `${host}\n`, { mode: 0o600, dirMode: 0o700 })
}

/**
 * Whether the stored token may be sent to a server: the one it was noted for, or, without a note, the one config.json
 * names (`configured`); never when neither is known.
 */
export async function tokenIsFor(paths: FieldbookPaths, serverUrl: string, configured: string | undefined): Promise<{ readonly ok: boolean; readonly storedFor: string | undefined }> {
  const storedFor = (await readTokenHost(paths)) ?? (configured === undefined ? undefined : hostOf(configured))
  const host = hostOf(serverUrl)
  return { ok: storedFor !== undefined && host !== undefined && storedFor === host, storedFor }
}
