// Fieldbook's own copy of Node: whole, as the bootstrap unpacked it? setup.sh checks the archive's SHA-256 against
// the pin, unpacks it, and writes the SHA-256 of every file it unpacked into NODE_SUMS beside them (in sha256sum's
// format), so that a damaged copy can be told from a whole one later, without the archive.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'

/** The list of the copy's files and their SHA-256, in the copy's folder. setup.sh writes it. */
export const NODE_SUMS = '.fieldbook-sha256sums'

/**
 * Check a copy of Node against its list.
 * @param nodeDir - the copy's folder: node/<version>/.
 * @returns what is wrong, nothing when every file listed is there with its SHA-256; or `undefined` when the copy has
 * no list (it was not unpacked by setup.sh), and whether it is whole cannot be told.
 */
export async function checkNodeFiles(nodeDir: string): Promise<string[] | undefined> {
  let list: string
  try {
    list = await readFile(join(nodeDir, NODE_SUMS), 'utf8')
  } catch {
    return undefined
  }
  const problems: string[] = []
  const lines = list.split('\n').filter((line) => line.trim() !== '')
  if (lines.length === 0) return [`${join(nodeDir, NODE_SUMS)} lists no files.`]
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line)
    const path = match?.[2] === undefined ? undefined : normalize(match[2])
    if (match === null || path === undefined || isAbsolute(path) || path.startsWith('..')) {
      problems.push(`${join(nodeDir, NODE_SUMS)} has a line that is not a file and its SHA-256.`)
      break
    }
    const actual = await sha256Of(join(nodeDir, path))
    if (actual === undefined) problems.push(`${path} is missing.`)
    else if (actual !== match[1]) problems.push(`${path} is not as it was unpacked.`)
    if (problems.length >= 5) {
      problems.push('(and maybe more)')
      break
    }
  }
  return problems
}

function sha256Of(file: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', () => resolve(undefined))
  })
}
