// What identifies the pin (pin/): the exact packages it installs, and its files as a whole.
//
// package-lock.json says what `npm ci` installs: each package's version, where it is downloaded from and the hash npm
// checks it against. pin.json carries a digest of exactly those, so that a lockfile changed without a deliberate move
// of the pin (pin.json's `lockfile`) fails a test: that keeps the pin itself consistent.
//
// pinDigest is one value for all of the pin's files, and the one check of an installed pin: the build of the
// fieldbook command writes the digest of the pin it is built from into the core (scripts/pin-digest.mjs,
// agent/pin-digest.ts), and the supervisor compares the installed pin/ with it before it reads a file of it
// (readPinFiles), from the very bytes it then uses. It covers pin.json, and so the lockfile digest in it, and the
// lockfile itself.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readPlainFile } from './plain-file.ts'

/** One package a lockfile installs. */
export interface LockfileEntry {
  /** Where it goes: `node_modules/<name>`, nested for a package of a package. */
  readonly path: string
  /** Its name: the last part of its path, or the name the lockfile gives an alias. */
  readonly name: string
  readonly version: string | null
  /** The address npm downloads it from. */
  readonly resolved: string | null
  /** The hash npm checks the download against. */
  readonly integrity: string | null
}

/** The pin's files that pinDigest covers, in the order it reads them. */
export const PIN_FILES = ['pin.json', 'package-lock.json', 'rows-web.json', 'dump-default-web.yml', 'optional-modules.json'] as const

/**
 * The packages of a lockfile (version 2 or 3), sorted by path; the project itself is left out.
 * @throws when the text is not such a lockfile.
 */
export function lockfileEntries(lockText: string): LockfileEntry[] {
  const lock: unknown = JSON.parse(lockText)
  const packages = isObject(lock) && isObject(lock['packages']) ? lock['packages'] : undefined
  if (packages === undefined) throw new Error('lockfileEntries: not a package-lock.json with a "packages" list (lockfile version 2 or 3).')
  return Object.entries(packages)
    .filter(([path]) => path !== '')
    .map(([path, entry]) => {
      const fields = isObject(entry) ? entry : {}
      const text = (key: string): string | null => (typeof fields[key] === 'string' ? fields[key] : null)
      return { path, name: text('name') ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length), version: text('version'), resolved: text('resolved'), integrity: text('integrity') }
    })
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

/** The SHA-256, in hex, of a lockfile's packages: each one's path, name, version, address and hash, in order. */
export function lockfileDigest(lockText: string): string {
  const canonical = JSON.stringify(lockfileEntries(lockText).map((entry) => [entry.path, entry.name, entry.version, entry.resolved, entry.integrity]))
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * One SHA-256, in hex, for the pin's files (PIN_FILES): each one's name, its length in bytes, then its bytes, in that
 * order, so that no two sets of files give the same input.
 * @throws when one of them cannot be read.
 */
export async function pinDigest(pinDir: string): Promise<string> {
  return pinDigestOf(await readPinBytes(pinDir))
}

/** The most one of the pin's files may hold for Fieldbook to read it: the largest, the lockfile, is under 1 MiB. */
export const PIN_FILE_LIMIT = 16 * 1024 * 1024

/**
 * Read each of the pin's files once, for a caller that checks them with pinDigestOf and then uses the same bytes.
 * Each is read only as a plain file of at most PIN_FILE_LIMIT bytes (a link to one included), without waiting on
 * anything else at its path (plain-file.ts).
 * @throws when one of them is missing (code ENOENT) or cannot be read (the error names its path); NotPlainFileError
 * when one is not a plain file, or is larger than that.
 */
export async function readPinBytes(pinDir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>()
  for (const name of PIN_FILES) {
    const path = join(pinDir, name)
    const bytes = await readPlainFile(path, { maxBytes: PIN_FILE_LIMIT, followLink: true })
    if (bytes === undefined) throw Object.assign(new Error(`ENOENT: no such file, ${path}`), { code: 'ENOENT', path })
    files.set(name, bytes)
  }
  return files
}

/**
 * pinDigest of files already read, by name.
 * @throws when one of PIN_FILES is not among them.
 */
export function pinDigestOf(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash('sha256')
  for (const name of PIN_FILES) {
    const bytes = files.get(name)
    if (bytes === undefined) throw new Error(`pinDigestOf: ${name} is not among the files.`)
    hash.update(`${name}\n${bytes.length}\n`)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
