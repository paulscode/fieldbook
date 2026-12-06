// Makes the folder of Fieldbook's setup, as the release bundles and the VS Code extension carry it:
//   setup.sh          setup/linux/setup.sh (Linux and macOS), with the pinned Node's version, address and SHA-256
//                     written in, and the SHA-256 of the list of its files
//   setup.ps1         setup/windows/setup.ps1 (Windows), with the same written in for Windows' archives
//   setup.cmd         runs setup.ps1 with Windows PowerShell, the execution policy set aside for that one run
//   fieldbook.js      the core, built into one file (setup/cli/build.mjs), with the pin's digest and Fieldbook's
//                     guard plugin built in
//   pin/              the pin files the core checks and installs from, exactly as in pin/
//   LICENSE, THIRD_PARTY_NOTICES.md (with the licences of the packages built into fieldbook.js), README.md
// build-setup.mjs packs it into the release bundle; the extension's build puts it in dist/setup/, from where its first
// run runs setup.sh: the same setup, not a copy of its logic.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const at = (...parts) => join(REPO, ...parts)

/** The pin files the core needs beside it (setup/cli/src/core.ts, PIN_COPY). */
export const PIN_COPY = ['pin.json', 'package.json', 'package-lock.json', 'rows-web.json', 'dump-default-web.yml', 'optional-modules.json']

/**
 * setup.cmd: setup.ps1 run with Windows PowerShell from this folder, the execution policy set aside for that one run
 * (Windows refuses .ps1 files by default), every option passed on, and its exit code.
 */
const SETUP_CMD = [
  '@echo off',
  "rem Fieldbook's setup for Windows: runs setup.ps1, beside this file, with Windows PowerShell.",
  '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n')

/** Packages the core is built with, whose licences ask to go with every copy. */
const BUNDLED = ['ws', 'yaml']

function fail(message) {
  throw new Error(`setup folder: ${message}`)
}

/** Fieldbook's version, which the core reports and the bundle is named by: package.json's and the core's must agree. */
export function setupVersion() {
  const version = JSON.parse(readFileSync(at('package.json'), 'utf8')).version
  const coreVersion = /export const VERSION = '([^']+)'/.exec(readFileSync(at('setup', 'cli', 'src', 'context.ts'), 'utf8'))?.[1]
  if (coreVersion !== version) fail(`package.json says ${version} and setup/cli/src/context.ts says ${coreVersion ?? 'nothing'}.`)
  return version
}

/** Build the core, and make the setup folder at `folder` (replacing what is there). */
export function makeSetupFolder(folder) {
  setupVersion()
  // The core, built into one file with the pin's digest.
  const built = spawnSync(process.execPath, [at('setup', 'cli', 'build.mjs')], { stdio: 'inherit' })
  if (built.status !== 0) fail('the build of the core failed.')

  // setup.sh, with the pinned Node written in.
  const pin = JSON.parse(readFileSync(at('pin', 'pin.json'), 'utf8'))
  const values = {
    NODE_VERSION: pin.node.version,
    NODE_BASE_URL: pin.node.baseUrl,
    NODE_SHA256_LINUX_X64: pin.node.files['linux-x64']?.sha256,
    NODE_SHA256_LINUX_ARM64: pin.node.files['linux-arm64']?.sha256,
    NODE_SHA256_DARWIN_X64: pin.node.files['darwin-x64']?.sha256,
    NODE_SHA256_DARWIN_ARM64: pin.node.files['darwin-arm64']?.sha256,
    // The SHA-256 of the list of Node's files setup.sh writes when it unpacks it (scripts/pin-node-files.mjs).
    NODE_FILES_SHA256_LINUX_X64: pin.node.files['linux-x64']?.filesSha256,
    NODE_FILES_SHA256_LINUX_ARM64: pin.node.files['linux-arm64']?.filesSha256,
    NODE_FILES_SHA256_DARWIN_X64: pin.node.files['darwin-x64']?.filesSha256,
    NODE_FILES_SHA256_DARWIN_ARM64: pin.node.files['darwin-arm64']?.filesSha256,
    NODE_SHA256_WIN_X64: pin.node.files['win-x64']?.sha256,
    NODE_SHA256_WIN_ARM64: pin.node.files['win-arm64']?.sha256,
    NODE_FILES_SHA256_WIN_X64: pin.node.files['win-x64']?.filesSha256,
    NODE_FILES_SHA256_WIN_ARM64: pin.node.files['win-arm64']?.filesSha256,
  }
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !/^[0-9A-Za-z.:/_-]+$/.test(value)) fail(`pin/pin.json gives no usable ${name}.`)
  }
  if (!/^https:\/\/nodejs\.org\/dist\/v[0-9.]+\/$/.test(values.NODE_BASE_URL)) fail(`pin/pin.json's Node address is not nodejs.org's: ${values.NODE_BASE_URL}`)
  let script = readFileSync(at('setup', 'linux', 'setup.sh'), 'utf8')
  for (const [name, value] of Object.entries(values)) script = script.replaceAll(`@${name}@`, value)
  if (/@[A-Z0-9_]+@/.test(script)) fail('setup/linux/setup.sh has a value the build does not write in.')
  // Windows PowerShell reads a script without a byte order mark as the system's code page: it is kept to ASCII.
  let windowsScript = readFileSync(at('setup', 'windows', 'setup.ps1'), 'utf8')
  for (const [name, value] of Object.entries(values)) windowsScript = windowsScript.replaceAll(`@${name}@`, value)
  if (/@[A-Z0-9_]+@/.test(windowsScript)) fail('setup/windows/setup.ps1 has a value the build does not write in.')
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(windowsScript)) fail('setup/windows/setup.ps1 must be ASCII: Windows PowerShell 5.1 reads it in the system\'s code page.')

  rmSync(folder, { recursive: true, force: true })
  mkdirSync(join(folder, 'pin'), { recursive: true })
  writeFileSync(join(folder, 'setup.sh'), script)
  chmodSync(join(folder, 'setup.sh'), 0o755)
  // Windows reads both with CRLF line ends.
  writeFileSync(join(folder, 'setup.ps1'), windowsScript.replace(/\r?\n/g, '\r\n'))
  writeFileSync(join(folder, 'setup.cmd'), SETUP_CMD)
  copyFileSync(at('setup', 'cli', 'dist', 'fieldbook.js'), join(folder, 'fieldbook.js'))
  chmodSync(join(folder, 'fieldbook.js'), 0o644)
  for (const file of PIN_COPY) copyFileSync(at('pin', file), join(folder, 'pin', file))
  copyFileSync(at('LICENSE'), join(folder, 'LICENSE'))
  copyFileSync(at('setup', 'linux', 'bundle-README.md'), join(folder, 'README.md'))
  const notices = [readFileSync(at('THIRD_PARTY_NOTICES.md'), 'utf8').trimEnd(), '', '## Packages built into fieldbook.js', '']
  for (const pkg of BUNDLED) {
    const manifest = JSON.parse(readFileSync(at('node_modules', pkg, 'package.json'), 'utf8'))
    notices.push(`### ${pkg} ${manifest.version} (${manifest.license})`, '', '```text', readFileSync(at('node_modules', pkg, 'LICENSE'), 'utf8').trimEnd(), '```', '')
  }
  writeFileSync(join(folder, 'THIRD_PARTY_NOTICES.md'), notices.join('\n'))
  return { pin }
}
