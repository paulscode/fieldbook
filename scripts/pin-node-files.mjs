// Writes into pin/pin.json, for each Linux and macOS platform, the SHA-256 of the list of Node's files that setup.sh
// writes when it unpacks Node (node.files["linux-x64"].filesSha256; setup/cli/src/node-files.ts makes the same list),
// so that setup.sh and the core can tell a whole copy of Node from a changed one by what they were built with, not by
// a list in the folder it lists. It reads each archive from a folder (the last argument, or FIELDBOOK_NODE_ARCHIVES),
// downloading it from the pin's address where it is not there, and checks it against the pin's SHA-256 first.
// Run it when the pin moves to another Node.
//
// Each system's lists are made on that system, with its own tar, as setup.sh unpacks them there: the Linux archives
// on Linux, the macOS archives on macOS (CI's macos job; bsdtar and GNU tar need not unpack an archive into the same
// files), the Windows ones on Windows with .NET's zip, as setup.ps1 unpacks them (CI's windows job). So it does the
// platforms of the system it runs on, or those named with --platform (of that system only).
//
// With --check it writes nothing: it fails if a list's SHA-256 is not the one pin/pin.json has, or pin/pin.json has
// none, printing the one it found (CI's macos job runs it so for macOS, where it may download the other archive).
//
//   node scripts/pin-node-files.mjs [--check] [--platform PLATFORM]... [ARCHIVES-FOLDER]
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
/** The platforms whose lists are made on each system. */
const SYSTEMS = { linux: ['linux-x64', 'linux-arm64'], darwin: ['darwin-x64', 'darwin-arm64'], win32: ['win-x64', 'win-arm64'] }

/**
 * Unpack an archive into a folder as the bootstrap does there: tar on Linux and macOS (setup.sh); on Windows, .NET's
 * ZipFile through Windows PowerShell (setup.ps1), its one folder's content moved up.
 */
function unpack(file, folder) {
  if (process.platform !== 'win32') return spawnSync('tar', ['-xJf', file, '-C', folder, '--strip-components=1'])
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$inner = '${folder.replace(/'/g, "''")}-zip'`,
    `[IO.Compression.ZipFile]::ExtractToDirectory('${file.replace(/'/g, "''")}', $inner)`,
    '$top = @(Get-ChildItem -LiteralPath $inner -Force)',
    `Get-ChildItem -LiteralPath $top[0].FullName -Force | Move-Item -Destination '${folder.replace(/'/g, "''")}'`,
    'Remove-Item -LiteralPath $inner -Recurse -Force',
  ].join('\n')
  return spawnSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
}

function fail(message) {
  process.stderr.write(`pin-node-files: ${message}\n`)
  process.exit(1)
}

const args = process.argv.slice(2)
let check = false
const named = []
const rest = []
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--check') check = true
  else if (arg === '--platform') named.push(args[(index += 1)] ?? fail('--platform needs a platform, such as darwin-arm64.'))
  else if (arg.startsWith('-')) fail(`${arg} is not an option of this script.`)
  else rest.push(arg)
}
const own = SYSTEMS[process.platform]
if (own === undefined) fail(`it makes the lists of Linux's, macOS's and Windows' archives, on those systems; this is ${process.platform}.`)
for (const platform of named) {
  if (!own.includes(platform)) fail(`${platform}'s list is made on its own system, as setup.sh unpacks it there; this is ${process.platform}, for ${own.join(' and ')}.`)
}
const platforms = named.length > 0 ? named : own

const archives = rest[0] ?? process.env['FIELDBOOK_NODE_ARCHIVES'] ?? fileURLToPath(new URL('../dist/node-archives/', import.meta.url))
mkdirSync(archives, { recursive: true })
const pin = JSON.parse(readFileSync(PIN, 'utf8'))
const wrong = []
for (const platform of platforms) {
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
    const unpacked = unpack(file, folder)
    if (unpacked.status !== 0) fail(`${file} could not be unpacked: ${unpacked.stderr.toString()}`)
    const found = createHash('sha256').update(await nodeFilesList(folder)).digest('hex')
    if (check) {
      const said = entry.filesSha256 === undefined ? 'pin/pin.json has none' : entry.filesSha256 === found ? 'as pinned' : `pin/pin.json has ${entry.filesSha256}`
      process.stdout.write(`${platform}: ${found} (${said})\n`)
      if (entry.filesSha256 !== found) wrong.push(platform)
    } else {
      entry.filesSha256 = found
      process.stdout.write(`${platform}: ${found}\n`)
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
if (check && wrong.length > 0) fail(`the list of Node's files for ${wrong.join(' and ')} is not the one pin/pin.json has: run this script without --check on ${process.platform}, and commit pin/pin.json.`)
if (!check) writeFileSync(PIN, `${JSON.stringify(pin, null, 2)}\n`)
