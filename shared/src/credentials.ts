// dsh's credentials file, `dsh-home/.credentials.yaml`, where the Outcrop token lives.
//
// The file is dsh's, not ours. At the pinned version it is `version: 1`, with the token under
// `refs: { OUTCROP_API_KEY: <token> }`, and dsh keeps entries of its own beside it (a `records:` section that holds,
// among other things, the secret it signs its sign-in cookies with). So the file is edited, never overwritten:
// every key we do not own, and every comment, comes through a write unchanged. That secret is read too, for the
// agent's log to keep it out (readCookieSecret), and its record is removed before each start of dsh, so that dsh makes
// a new one (removeCookieSecret).
//
// A token never appears in an error message here. That is why YAML errors are reported by code and position only:
// the parser's own message quotes the line, and the line is the secret.
import { createHash } from 'node:crypto'
import { open, readFile, rm, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Document, isMap, isScalar, parseDocument } from 'yaml'
import type { YAMLError } from 'yaml'
import { writeFileAtomic } from './atomic.ts'
import { shellQuote } from './shell.ts'
import { makeOwnFolder } from './own-folders.ts'

/** The name the token is stored under. The generated patch names the same one as the provider's `apiKeyEnv`. */
export const TOKEN_REF = 'OUTCROP_API_KEY'

/**
 * The record, in the file's `records:` section, that dsh keeps the secret it signs its sign-in cookies with under:
 * `{ kind: grant, payload: { version: 1, secret } }` at the pin. dsh makes one, with a new secret, when it starts and
 * finds none.
 */
export const COOKIE_SECRET_RECORD = 'client-connection/browser-session'

/** The layout of the credentials file that the pinned dsh reads and writes. */
const DOCUMENT_VERSION = 1

/** Permission bits beyond the owner's. A credentials file must have none of them; dsh refuses one that has. */
const GROUP_AND_OTHERS = 0o077

/** How long a write waits for another writer of the file (dsh, or a second Fieldbook) to finish. */
const DEFAULT_LOCK_WAIT_MS = 5000

export type CredentialsErrorCode =
  /** Other users of the computer can read the file. */
  | 'readable-by-others'
  /** The file is not a credentials file this code understands. It was not changed. */
  | 'not-understood'
  /** Another program held the file's writer lock for too long. */
  | 'locked'
  /** The token offered for writing cannot be a token. */
  | 'bad-token'

/** Something wrong with the credentials file or with a token. The message never contains a token. */
export class CredentialsError extends Error {
  override name = 'CredentialsError'
  readonly code: CredentialsErrorCode

  constructor(code: CredentialsErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export interface CredentialsWriteOptions {
  /** How long to wait for another writer of the file, in milliseconds. Five seconds when left out. */
  readonly lockWaitMs?: number
}

/**
 * Read the Outcrop token.
 * @returns the token, or `undefined` when the file does not exist or holds no token.
 * @throws CredentialsError when others can read the file (the message says how to fix it), or when it is not a
 * credentials file.
 */
export async function readToken(file: string): Promise<string | undefined> {
  const text = await readOwnerOnly(file)
  if (text === undefined) return undefined
  return tokenIn(checkedFields(text, file), file)
}

/**
 * Read the secret dsh signs its sign-in cookies with (COOKIE_SECRET_RECORD), for the agent's log to keep it out.
 * @returns the secret, or `undefined` when the file does not exist, or holds no such record or no secret in it.
 * @throws CredentialsError as readToken does: when others can read the file, or when it is not a credentials file.
 */
export async function readCookieSecret(file: string): Promise<string | undefined> {
  const text = await readOwnerOnly(file)
  if (text === undefined) return undefined
  return cookieSecretIn(checkedFields(text, file))
}

/**
 * Store the Outcrop token, keeping everything else in the file.
 *
 * The folder is created with mode 0700 if it does not exist. The file is replaced in one step by one with mode
 * 0600, whatever mode it had. The write takes dsh's own writer lock, so it cannot undo a change dsh is making at
 * the same moment.
 * @throws CredentialsError when the token cannot be a token, the file is not one this code understands (it is then
 * left as it is), or another writer holds the lock for too long.
 */
export async function writeToken(file: string, token: string, options: CredentialsWriteOptions = {}): Promise<void> {
  if (typeof token !== 'string' || token === '') throw new CredentialsError('bad-token', 'The token is empty.')
  if (!/^[\x21-\x7E]{1,4096}$/.test(token)) {
    throw new CredentialsError('bad-token', 'That cannot be a token: it has a space, a line break or another character no token contains.')
  }
  await makeOwnFolder(dirname(file))
  await withWriterLock(file, options, async () => {
    const text = await readIfPresent(file)
    // Refuse to edit what is not understood, rather than write into it.
    const fields = text === undefined ? {} : checkedFields(text, file)
    const document = text === undefined ? new Document({}) : editable(text)
    // `refs:` with nothing after it is an empty section, but not one an entry can be added to.
    if (fields['refs'] === null) document.delete('refs')
    document.setIn(['version'], DOCUMENT_VERSION)
    document.setIn(['refs', TOKEN_REF], token)
    await writeFileAtomic(file, written(document), { mode: 0o600, dirMode: 0o700 })
  })
}

/**
 * Remove the Outcrop token, keeping everything else in the file.
 * @returns whether there was a token to remove.
 * @throws CredentialsError when the file is not one this code understands (it is then left as it is), or another
 * writer holds the lock for too long.
 */
export async function removeToken(file: string, options: CredentialsWriteOptions = {}): Promise<boolean> {
  // Nothing to remove, and no folder to put a lock in.
  if ((await readIfPresent(file)) === undefined) return false
  return withWriterLock(file, options, async () => {
    const text = await readIfPresent(file)
    if (text === undefined) return false
    if (tokenIn(checkedFields(text, file), file) === undefined) return false
    const document = editable(text)
    document.deleteIn(['refs', TOKEN_REF])
    await writeFileAtomic(file, written(document), { mode: 0o600, dirMode: 0o700 })
    return true
  })
}

/**
 * Remove dsh's cookie secret (COOKIE_SECRET_RECORD), keeping everything else in the file: dsh makes a new secret when
 * it next starts, and no cookie signed with the old one signs in again. For a dsh that is stopped: a running one keeps
 * the secret it read. The write takes dsh's own writer lock, as writeToken's does.
 * @returns whether there was a record to remove.
 * @throws CredentialsError when the file is not one this code understands (it is then left as it is), or another
 * writer holds the lock for too long.
 */
export async function removeCookieSecret(file: string, options: CredentialsWriteOptions = {}): Promise<boolean> {
  // Nothing to remove, and no folder to put a lock in.
  if ((await readIfPresent(file)) === undefined) return false
  return withWriterLock(file, options, async () => {
    const text = await readIfPresent(file)
    if (text === undefined) return false
    const records = checkedFields(text, file)['records']
    if (!isRecord(records) || !Object.hasOwn(records, COOKIE_SECRET_RECORD)) return false
    const document = editable(text)
    // As dsh removes a record: a comment above the section's first entry is that entry's, though the parser gives it
    // to the section, where it would end up above the next one.
    const section = document.get('records', true)
    const first = isMap(section) ? section.items[0] : undefined
    if (isMap(section) && isScalar(first?.key) && first.key.value === COOKIE_SECRET_RECORD) section.commentBefore = null
    document.deleteIn(['records', COOKIE_SECRET_RECORD])
    await writeFileAtomic(file, written(document), { mode: 0o600, dirMode: 0o700 })
    return true
  })
}

// --- Reading ---

async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Read the file, but only after seeing that nobody else can: the check and the read are of the same open file. */
async function readOwnerOnly(file: string): Promise<string | undefined> {
  let handle: FileHandle
  try {
    handle = await open(file, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const mode = (await handle.stat()).mode & 0o777
    // Windows has no such bits to look at; the file's protection there is its folder's.
    if (process.platform !== 'win32' && (mode & GROUP_AND_OTHERS) !== 0) {
      throw new CredentialsError(
        'readable-by-others',
        `${file} holds your server's token, and other users of this computer can read it (its mode is ${mode.toString(8).padStart(3, '0')}). ${howToFix(file)}`,
      )
    }
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

function howToFix(file: string): string {
  try {
    return `Fix it with: chmod 600 ${shellQuote(file)}`
  } catch {
    return 'Fix it by making the file readable and writable by you alone (mode 600).'
  }
}

/**
 * Parse the file and check that it is a version 1 credentials file whose `refs` section, if any, is a mapping.
 * @returns its top-level fields; none for an empty file, which is an empty store.
 */
function checkedFields(text: string, file: string): Record<string, unknown> {
  const document = parseDocument(text, { prettyErrors: true, uniqueKeys: true })
  if (document.errors.length > 0) {
    throw notUnderstood(file, `it is not valid YAML (${document.errors.map(whereAndWhat).join('; ')})`)
  }
  let root: unknown
  try {
    root = document.toJS() ?? {}
  } catch {
    throw notUnderstood(file, 'it is not valid YAML')
  }
  if (!isRecord(root)) throw notUnderstood(file, 'it is not a mapping')
  if (Object.keys(root).length === 0) return {}
  if (root['version'] !== DOCUMENT_VERSION) throw notUnderstood(file, `it is not a version ${DOCUMENT_VERSION} credentials file`)
  const refs = root['refs']
  if (refs !== undefined && refs !== null && !isRecord(refs)) throw notUnderstood(file, 'its "refs" section is not a mapping')
  return root
}

function tokenIn(fields: Record<string, unknown>, file: string): string | undefined {
  const refs = fields['refs']
  if (!isRecord(refs)) return undefined
  const token = refs[TOKEN_REF]
  if (token === undefined) return undefined
  if (typeof token !== 'string' || token === '') throw notUnderstood(file, `its ${TOKEN_REF} entry is not text`)
  return token
}

/** The secret in dsh's cookie record, as dsh writes it; `undefined` for anything else. */
function cookieSecretIn(fields: Record<string, unknown>): string | undefined {
  const records = fields['records']
  const record = isRecord(records) ? records[COOKIE_SECRET_RECORD] : undefined
  const payload = isRecord(record) ? record['payload'] : undefined
  const secret = isRecord(payload) ? payload['secret'] : undefined
  return typeof secret === 'string' && secret !== '' ? secret : undefined
}

/** The file as a tree that keeps comments and the spelling of everything it is not asked to change. */
function editable(text: string): Document {
  // The text has already parsed without errors. Whole numbers are read exactly, so a large one in an entry that
  // is not ours is written back as it was.
  return parseDocument(text, { intAsBigInt: true })
}

/** The tree as text. Long lines stay long: wrapping them would respell entries nobody asked to change. */
function written(document: Document): string {
  return document.toString({ lineWidth: 0 })
}

function notUnderstood(file: string, why: string): CredentialsError {
  return new CredentialsError('not-understood', `${file} was left as it is: ${why}.`)
}

/** A YAML error by code and position. Its own message quotes the line it is on, which may be the token. */
function whereAndWhat(error: YAMLError): string {
  const at = error.linePos?.[0]
  return at === undefined ? error.code : `${error.code} at line ${at.line}, column ${at.col}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// --- The writer lock ---
//
// This is dsh's own protocol (its package dsh-atomic-write), followed exactly so that dsh and Fieldbook exclude each
// other: the lock is the file `<file>.lock`, created exclusively, holding the writer's process ID and a line break,
// and removed when the write is done. Readers take no lock, because a write is one rename.
//
// A lock whose process no longer exists is taken over, again as dsh does it: whoever wants to remove it first
// creates a claim file named after the lock's content, looks at the lock again, and only then removes it. Without
// the claim, two programs could each remove "the dead lock", the second one removing the live lock of the first.

async function withWriterLock<T>(file: string, options: CredentialsWriteOptions, operation: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  const deadline = Date.now() + (options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS)
  let delay = 20
  for (;;) {
    try {
      await writeFile(lock, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (await removeLockOfExitedHolder(lock)) continue
    }
    if (Date.now() >= deadline) {
      throw new CredentialsError(
        'locked',
        `Another program is changing ${file} and has not finished (it holds ${lock}). Try again; if nothing else is running, delete that lock file.`,
      )
    }
    await sleep(delay)
    delay = Math.min(delay * 2, 200)
  }
  try {
    return await operation()
  } finally {
    await rm(lock, { force: true })
  }
}

/** Remove the lock when the process it names is gone. @returns whether this call removed it. */
async function removeLockOfExitedHolder(lock: string): Promise<boolean> {
  const record = await readIfPresent(lock)
  if (record === undefined || !holderExited(record)) return false
  const claim = `${lock}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    await writeFile(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    // Someone else is taking this lock over.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    // Under the claim: still the same lock, and its holder still gone?
    if ((await readIfPresent(lock)) !== record || !holderExited(record)) return false
    await rm(lock, { force: true })
    return true
  } finally {
    // A claim left behind names a lock that is gone, so it is in nobody's way.
    await rm(claim, { force: true }).catch(() => undefined)
  }
}

/** Whether a lock's content names a process that no longer exists. Anything unclear counts as still running. */
function holderExited(record: string): boolean {
  // Any other content is half-written, which says nothing about who wrote it.
  if (!/^\d+\n$/.test(record)) return false
  const pid = Number(record.trim())
  if (pid === 0 || pid > 0x7fffffff || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // EPERM means the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}
