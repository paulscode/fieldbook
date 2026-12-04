// Writes into pin/pin.json, for each Linux platform, the SHA-256 of the list of Node's files that setup.sh writes
// when it unpacks Node (node.files["linux-x64"].filesSha256; setup/cli/src/node-files.ts makes the same list), so
// that setup.sh and the core can tell a whole copy of Node from a changed one by what they were built with, not by a
// list in the folder it lists. It reads each archive from a folder (the first argument, or FIELDBOOK_NODE_ARCHIVES),
// downloading it from the pin's address where it is not there, and checks it against the pin's SHA-256 first.
// Run it when the pin moves to another Node.
//
//   node scripts/pin-node-files.mjs [ARCHIVES-FOLDER]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { nodeFilesList } from '../setup/cli/src/node-files.ts'

const PIN = fileURLToPath(new URL('../pin/pin.json', import.meta.url))
const PLATFORMS = ['linux-x64', 'linux-arm64']

function fail(message) {
  process.stderr.write(`pin-node-files: ${message}\n`)
  process.exit(1)
}

const archives = process.argv[2] ?? process.env['FIELDBOOK_NODE_ARCHIVES'] ?? fileURLToPath(new URL('../dist/node-archives/', import.meta.url))
mkdirSync(archives, { recursive: true })
const pin = JSON.parse(readFileSync(PIN, 'utf8'))
for (const platform of PLATFORMS) {
  const entry = pin.node.files[platform]
  if (entry === undefined) fail(`pin/pin.json has no Node archive for ${platform}.`)
  const file = join(archives, entry.file)
  if (!existsSync(file)) {
    process.stdout.write(`downloading ${pin.node.baseUrl}${entry.file}\n`)
    const response = await globalThis.fetch(`${pin.node.baseUrl}${entry.file}`)
    if (!response.ok) fail(`the download of ${entry.file} failed: ${response.status}`)
    writeFileSync(file, Buffer.from(await response.arrayBuffer()))
  }
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== entry.sha256) fail(`${file} is not the archive pin/pin.json pins.`)
  const folder = mkdtempSync(join(tmpdir(), 'fieldbook-node-files-'))
  try {
    const unpacked = spawnSync('tar', ['-xJf', file, '-C', folder, '--strip-components=1'])
    if (unpacked.status !== 0) fail(`${file} could not be unpacked: ${unpacked.stderr.toString()}`)
    entry.filesSha256 = createHash('sha256').update(await nodeFilesList(folder)).digest('hex')
    process.stdout.write(`${platform}: ${entry.filesSha256}\n`)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
writeFileSync(PIN, `${JSON.stringify(pin, null, 2)}\n`)
