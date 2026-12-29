// Compare two installed trees, entry by entry: every path (files, folders and links), each file's SHA-256, each
// link's target, and off Windows each file's and folder's mode (the executable bits included). The pin gate uses it to
// hold Fieldbook's own installer of DeepSeek Harness (setup/cli/src/tarball-install.ts) to the tree npm ci makes from
// the same lockfile (setup/cli/test/integration/tarball-install.test.ts).
//
//   node scripts/compare-trees.mjs <tree A> <tree B>
//
// Prints a count and every difference (up to 200); exits 1 where there is one.
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join, posix } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

/**
 * A tree's entries, by path (with `/`): `file <sha256> <mode>`, `folder <mode>`, `link -> <target>`, or `other`.
 * Modes are left out on Windows, where Node makes them up.
 * @param {string} root
 * @param {{ modes?: boolean }} [options]
 * @returns {Promise<Map<string, string>>}
 */
export async function treeEntries(root, { modes = process.platform !== 'win32' } = {}) {
  const out = new Map()
  const mode = (info) => (modes ? ` ${(info.mode & 0o7777).toString(8).padStart(4, '0')}` : '')
  // The folders one at a time, then the files' hashes some at a time: all at once runs out of handles on Windows.
  const files = []
  const folders = ['']
  while (folders.length > 0) {
    const inside = folders.pop()
    for (const entry of await readdir(join(root, inside), { withFileTypes: true })) {
      const path = inside === '' ? entry.name : posix.join(inside, entry.name)
      const full = join(root, path)
      const info = await lstat(full)
      if (info.isSymbolicLink()) out.set(path, `link -> ${await readlink(full)}`)
      else if (info.isDirectory()) {
        out.set(path, `folder${mode(info)}`)
        folders.push(path)
      } else if (info.isFile()) files.push([path, info])
      else out.set(path, 'other')
    }
  }
  for (let start = 0; start < files.length; start += 64) {
    await Promise.all(
      files.slice(start, start + 64).map(async ([path, info]) => {
        out.set(path, `file ${createHash('sha256').update(await readFile(join(root, path))).digest('hex')}${mode(info)}`)
      }),
    )
  }
  return out
}

/**
 * The differences between two trees, a line each, sorted.
 * @param {string} a
 * @param {string} b
 * @param {{ modes?: boolean }} [options]
 * @returns {Promise<{ a: number, b: number, differences: string[] }>}
 */
export async function compareTrees(a, b, options) {
  const [left, right] = await Promise.all([treeEntries(a, options), treeEntries(b, options)])
  const differences = []
  for (const [path, value] of left) {
    if (!right.has(path)) differences.push(`only in A: ${path} (${value})`)
    else if (right.get(path) !== value) differences.push(`differs: ${path}: A ${value} / B ${right.get(path)}`)
  }
  for (const [path, value] of right) if (!left.has(path)) differences.push(`only in B: ${path} (${value})`)
  return { a: left.size, b: right.size, differences: differences.sort() }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [a, b] = process.argv.slice(2)
  if (a === undefined || b === undefined) {
    process.stderr.write('usage: node scripts/compare-trees.mjs <tree A> <tree B>\n')
    process.exit(2)
  }
  const { a: countA, b: countB, differences } = await compareTrees(a, b)
  process.stdout.write(`compare: A ${countA} entries, B ${countB} entries, ${differences.length} differences\n`)
  for (const line of differences.slice(0, 200)) process.stdout.write(`  ${line}\n`)
  process.exitCode = differences.length === 0 ? 0 : 1
}
