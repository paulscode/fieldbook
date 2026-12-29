// Fieldbook's own copy of Node: whole, as the bootstrap unpacked it? setup.sh checks the archive's SHA-256 against
// the pin, unpacks it, and writes the SHA-256 of every file it unpacked into NODE_SUMS beside them, in sha256sum's
// format, one line a file, sorted by path (nodeFilesList makes the same text). The pin has the SHA-256 of that list
// for each platform (pin.json, node.files[...].filesSha256, written by scripts/pin-node-files.mjs from the archives),
// built into setup.sh and the core: so the list itself is vouched for by what Fieldbook was built with, not by the
// folder it lists, and so is every file in it. And no file is in bin/ but those listed, or links to them.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, readlink, stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { dirname, isAbsolute, join, normalize, posix, relative } from 'node:path'
import { Worker } from 'node:worker_threads'

/** The list of the copy's files and their SHA-256, in the copy's folder. setup.sh writes it. */
export const NODE_SUMS = '.fieldbook-sha256sums'

/**
 * The list of a folder's files as setup.sh writes it: for each regular file below it (links and folders left out, and
 * `leaveOut`, a list's own name, or the names of the lists kept there), `<SHA-256>  ./<path>`, sorted by path, byte by
 * byte.
 */
export async function filesList(folder: string, leaveOut: string | readonly (string | RegExp)[] = NODE_SUMS): Promise<string> {
  const files = await filesIn(folder, leaveOut)
  const sums = await sha256Of(files.map((file) => join(folder, file)))
  return files.map((file, index) => `${sums[index] ?? ''}  ${file}\n`).join('')
}

/**
 * The regular files below a folder as filesList names them (`./<path>`, sorted by path, byte by byte), but for those
 * left out at its top: by name, or by a pattern a name at the top matches whole.
 */
export async function filesIn(folder: string, leaveOut: string | readonly (string | RegExp)[] = NODE_SUMS): Promise<string[]> {
  const rules = typeof leaveOut === 'string' ? [leaveOut] : leaveOut
  const names = new Set(rules.filter((rule): rule is string => typeof rule === 'string'))
  const patterns = rules.filter((rule): rule is RegExp => typeof rule !== 'string')
  const left = { has: (path: string): boolean => names.has(path) || (!path.includes('/') && patterns.some((pattern) => pattern.test(path))) }
  const files: string[] = []
  const walk = async (inside: string): Promise<void> => {
    for (const entry of await readdir(join(folder, inside), { withFileTypes: true })) {
      const path = inside === '' ? entry.name : posix.join(inside, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && !left.has(path)) files.push(`./${path}`)
    }
  }
  await walk('')
  return files.sort((one, other) => Buffer.compare(Buffer.from(one), Buffer.from(other)))
}

/** A worker's code: the SHA-256 of each file it is given, or '' for one it cannot read. */
const HASH_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
parentPort.postMessage(workerData.map((file) => { try { return createHash('sha256').update(readFileSync(file)).digest('hex') } catch { return '' } }))
`

/**
 * The SHA-256 of each file, in order ('' for one that cannot be read): in a few threads at once where there are many
 * (DeepSeek Harness's install has some 39,000 files, under 1 GB), which hashing in this one would take seconds for.
 */
async function sha256Of(files: readonly string[]): Promise<string[]> {
  if (files.length < 2000) {
    const sums: string[] = []
    for (const file of files) sums.push((await sha256OfFile(file)) ?? '')
    return sums
  }
  const threads = Math.max(1, Math.min(4, availableParallelism()))
  const parts = Array.from({ length: threads }, (_unused, part) => files.filter((_file, index) => index % threads === part))
  const done = await Promise.all(
    parts.map(
      (part) =>
        new Promise<string[]>((resolve, reject) => {
          const worker = new Worker(HASH_WORKER, { eval: true, workerData: part })
          worker.once('message', (sums: string[]) => resolve(sums))
          worker.once('error', reject)
        }),
    ),
  )
  return files.map((_file, index) => done[index % threads]?.[Math.floor(index / threads)] ?? '')
}

/**
 * The pin's key for a platform's Node archive (pin.json, node.files): Node's own name in its archive's file name,
 * `<os>-<arch>`, which is `win` where Node itself says `win32`, and the same as Node's names elsewhere (`linux-x64`,
 * `darwin-arm64`).
 */
export function nodePinKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform === 'win32' ? 'win' : platform}-${arch}`
}

/** The list of a copy of Node's files as setup.sh writes it (filesList). */
export function nodeFilesList(folder: string): Promise<string> {
  return filesList(folder, NODE_SUMS)
}

/**
 * Check a copy of Node against its list, and the list against the pin's SHA-256 of it.
 * @param nodeDir - the copy's folder: node/<version>/.
 * @param listSha256 - the pin's SHA-256 of the list, for this platform; `undefined` where the pin has none.
 * @returns what is wrong, nothing when it is whole; or `undefined` when the copy has no list (it was not unpacked by
 * setup.sh), and whether it is whole cannot be told.
 */
export async function checkNodeFiles(nodeDir: string, listSha256: string | undefined, platform: NodeJS.Platform = process.platform): Promise<string[] | undefined> {
  let list: string
  try {
    list = await readFile(join(nodeDir, NODE_SUMS), 'utf8')
  } catch {
    return undefined
  }
  const problems: string[] = []
  if (listSha256 === undefined) problems.push(`this Fieldbook knows no list of Node's files for ${nodePinKey()}, so it cannot tell that ${join(nodeDir, NODE_SUMS)} is Node's.`)
  else if (createHash('sha256').update(list).digest('hex') !== listSha256) problems.push(`${join(nodeDir, NODE_SUMS)} is not the list of the files of the Node that Fieldbook pins: it was changed.`)
  const lines = list.split('\n').filter((line) => line.trim() !== '')
  if (lines.length === 0) return [...problems, `${join(nodeDir, NODE_SUMS)} lists no files.`]
  const listed = new Set<string>()
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line)
    const path = match?.[2] === undefined ? undefined : normalize(match[2])
    if (match === null || path === undefined || isAbsolute(path) || path.startsWith('..')) {
      problems.push(`${join(nodeDir, NODE_SUMS)} has a line that is not a file and its SHA-256.`)
      break
    }
    listed.add(path)
    if (problems.length >= 5) continue
    const actual = await sha256OfFile(join(nodeDir, path))
    if (actual === undefined) problems.push(`${path} is missing.`)
    else if (actual !== match[1]) problems.push(`${path} is not as it was unpacked.`)
  }
  problems.push(...(platform === 'win32' ? await unlistedAtTop(nodeDir, listed) : await unlistedInBin(nodeDir, listed)))
  if (problems.length > 5) return [...problems.slice(0, 5), '(and maybe more)']
  return problems
}

/**
 * What is in bin/ and is neither a file of the list nor a link to one: where a program run as `node`, `npm` or `npx`
 * would come from.
 */
async function unlistedInBin(nodeDir: string, listed: ReadonlySet<string>): Promise<string[]> {
  const problems: string[] = []
  let names: string[]
  try {
    names = await readdir(join(nodeDir, 'bin'))
  } catch {
    return [`${join(nodeDir, 'bin')} cannot be read.`]
  }
  for (const name of names.sort()) {
    const path = join('bin', name)
    const stats = await lstat(join(nodeDir, path))
    if (stats.isSymbolicLink()) {
      const target = normalize(join(dirname(path), await readlink(join(nodeDir, path))))
      if (isAbsolute(target) || target.startsWith('..') || !listed.has(target)) problems.push(`${path} leads to ${relative(nodeDir, join(nodeDir, target))}, which is not one of Node's files.`)
    } else if (!stats.isFile() || !listed.has(path)) {
      problems.push(`${path} is not one of Node's files.`)
    }
  }
  return problems
}

/**
 * Windows: what is beside node.exe and is not a file of the list (a program run as node, npm or npx comes from there,
 * and a DLL there is loaded by node.exe), nor one of its folders.
 */
async function unlistedAtTop(nodeDir: string, listed: ReadonlySet<string>): Promise<string[]> {
  const problems: string[] = []
  let entries
  try {
    entries = await readdir(nodeDir, { withFileTypes: true })
  } catch {
    return [`${nodeDir} cannot be read.`]
  }
  const folders = new Set([...listed].map((path) => path.split(/[\\/]/)[0]).filter((first) => first !== undefined))
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === NODE_SUMS) continue
    if (entry.isSymbolicLink() || (entry.isFile() && !listed.has(entry.name)) || (entry.isDirectory() && !folders.has(entry.name)) || (!entry.isFile() && !entry.isDirectory())) problems.push(`${entry.name} is not one of Node's files.`)
  }
  return problems
}

/** The folder of a copy of Node, from its program: node/<version>/ (bin/node there, or node.exe at its top on Windows). */
export function nodeDirOf(nodePath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? dirname(nodePath) : dirname(dirname(nodePath))
}

/** A file's SHA-256: read whole when small, as most are, and streamed otherwise. `undefined` when it cannot be read. */
export async function sha256OfFile(file: string): Promise<string | undefined> {
  try {
    const { size } = await stat(file)
    if (size <= 4 * 1024 * 1024) return createHash('sha256').update(await readFile(file)).digest('hex')
  } catch {
    return undefined
  }
  return new Promise((resolve) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', () => resolve(undefined))
  })
}
