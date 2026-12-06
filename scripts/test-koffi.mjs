// koffi for the tests of the handle-relative calls (shared/test/held), on a CI runner: koffi and its binary for this
// system, at the versions the pinned dsh installs, downloaded from the registry pin/package-lock.json names and each
// checked against the integrity (SHA-512) pinned there before it is unpacked, into <folder>/node_modules. Prints
// koffi's folder (what FIELDBOOK_TEST_KOFFI names).
//
//   node scripts/test-koffi.mjs <folder>
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const folder = process.argv[2]
if (folder === undefined) {
  console.error('usage: node scripts/test-koffi.mjs <folder>')
  process.exit(2)
}
const lock = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('../pin/package-lock.json')), 'utf8'))
const wanted = ['node_modules/koffi', `node_modules/@koromix/koffi-${process.platform}-${process.arch}`]
for (const path of wanted) {
  const entry = lock.packages?.[path]
  if (entry === undefined || typeof entry.resolved !== 'string' || typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-')) throw new Error(`pin/package-lock.json has no ${path} with a SHA-512 integrity`)
  if (!entry.resolved.startsWith('https://registry.npmjs.org/')) throw new Error(`${path} is not from registry.npmjs.org: ${entry.resolved}`)
  const response = await globalThis.fetch(entry.resolved)
  if (!response.ok) throw new Error(`${entry.resolved}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (digest !== entry.integrity) throw new Error(`${path}: the download's SHA-512 is not the pinned one`)
  const target = join(folder, path)
  mkdirSync(target, { recursive: true })
  const archive = join(folder, `${path.replaceAll('/', '_')}.tgz`)
  writeFileSync(archive, bytes)
  // On Windows its own tar (bsdtar), which takes a drive's path, wherever PATH puts Git's GNU tar.
  const tar = process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  const unpacked = spawnSync(tar, ['-xzf', archive, '-C', target, '--strip-components', '1'], { stdio: 'inherit' })
  if (unpacked.status !== 0) throw new Error(`tar could not unpack ${path}`)
  console.error(`${path} ${entry.version}: checked against pin/package-lock.json, unpacked`)
}
console.log(join(folder, 'node_modules', 'koffi'))
