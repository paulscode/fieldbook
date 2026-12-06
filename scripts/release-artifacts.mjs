// Builds what a release carries, twice, and checks that both builds are the same bytes:
//   fieldbook-setup-<version>-unix.tar.gz   the setup bundle for Linux and macOS (scripts/build-setup.mjs)
//   fieldbook-setup-<version>-windows.zip    the same setup folder, for Windows
//   fieldbook-<version>.vsix                 the extension (npm run package in extension/)
//   SHA256SUMS                               the three, in sha256sum's format: sha256sum -c SHA256SUMS checks them
// into dist/release/ (or --out DIR). Every copy of the version must agree first (scripts/version.mjs), and with --tag
// the tag must be v<version>, with what a release needs besides (scripts/version.mjs --release). The .vsix's
// dist/setup/ must be the bundle's folder, file for file.
//
//   npm run release:artifacts [-- --out DIR] [-- --tag v0.1.0] [-- --once]
//
// --once builds once and skips the comparison (to rebuild what a SHA256SUMS already names, and check it with
// sha256sum -c). The same bytes from the same sources: the bundle as build-setup.mjs makes it (names in order, no
// owner, the pin's date); the .vsix with vsce's own way to the same bytes (SOURCE_DATE_EPOCH, the pin's date again,
// which also puts its entries in order), files written with umask 022, every mode in the .vsix made 644 or 755
// (scripts/zip-modes.mjs; the checkout is left as it is), and the C locale for vsce's ordering. Exit 0 when built
// (and the same), 1 when not, 2 for a wrong option.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { sourceVersion, versionProblems } from './version.mjs'
import { normaliseZipModes } from './zip-modes.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const at = (...parts) => join(REPO, ...parts)

function fail(message, code = 1) {
  process.stderr.write(`release-artifacts: ${message}\n`)
  process.exit(code)
}

const args = process.argv.slice(2)
let out = at('dist', 'release')
let tag
let once = false
for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === '--once') once = true
  else if (arg === '--out' && args[i + 1] !== undefined) out = resolve(args[++i])
  else if (arg === '--tag' && args[i + 1] !== undefined) tag = args[++i]
  else fail(`unknown option ${arg} (usage: node scripts/release-artifacts.mjs [--out DIR] [--tag vX.Y.Z] [--once])`, 2)
}

const problems = versionProblems(REPO, { release: tag !== undefined })
if (problems.length > 0) fail(`the version disagrees:\n  ${problems.join('\n  ')}`)
const version = sourceVersion()
if (tag !== undefined && tag !== `v${version}`) fail(`the tag is ${tag}, and the version ${version}: a release's tag is v<version>.`)

const BUNDLE = `fieldbook-setup-${version}-unix.tar.gz`
const WINDOWS_BUNDLE = `fieldbook-setup-${version}-windows.zip`
const VSIX = `fieldbook-${version}.vsix`
const pinned = JSON.parse(readFileSync(at('pin', 'pin.json'), 'utf8')).pinned
const epoch = Date.parse(`${pinned}T00:00:00Z`) / 1000
if (!Number.isInteger(epoch)) fail(`pin/pin.json's date is not one: ${pinned}`)

// Files this process and its children write get no group or other write bit, whatever the shell's umask.
process.umask(0o022)
const environment = { ...process.env, SOURCE_DATE_EPOCH: String(epoch), LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: REPO, env: environment, stdio: ['ignore', 'inherit', 'inherit'], ...options })
  if (result.status !== 0) fail(`${command} ${commandArgs.join(' ')} failed (${result.status ?? result.signal}).`)
}

/** Every file under a folder, by its path from there. */
function filesIn(folder) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    .sort()
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** One build of the three into `folder`. */
function build(folder) {
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  run(process.execPath, [at('scripts', 'build-setup.mjs')])
  copyFileSync(at('dist', BUNDLE), join(folder, BUNDLE))
  copyFileSync(at('dist', WINDOWS_BUNDLE), join(folder, WINDOWS_BUNDLE))
  run('npm', ['run', 'package', '--workspace', 'extension', '--', '--out', join(folder, VSIX)])
  writeFileSync(join(folder, VSIX), normaliseZipModes(readFileSync(join(folder, VSIX))))
  // The extension runs the bundle's setup: its copy must be the same, file for file.
  const bundled = at('dist', `fieldbook-setup-${version}-unix`)
  const carried = at('extension', 'dist', 'setup')
  const names = filesIn(bundled)
  const differ = [...new Set([...names, ...filesIn(carried)])].filter((path) => {
    try {
      return sha256(join(bundled, path)) !== sha256(join(carried, path))
    } catch {
      return true
    }
  })
  if (differ.length > 0) fail(`the .vsix's setup is not the bundle's: ${differ.join(', ')}`)
}

mkdirSync(out, { recursive: true })
const scratch = join(out, '.first')
if (once) {
  build(scratch)
} else {
  build(scratch)
  const first = Object.fromEntries([BUNDLE, WINDOWS_BUNDLE, VSIX].map((name) => [name, sha256(join(scratch, name))]))
  const second = join(out, '.second')
  build(second)
  const differ = [BUNDLE, WINDOWS_BUNDLE, VSIX].filter((name) => sha256(join(second, name)) !== first[name])
  rmSync(second, { recursive: true, force: true })
  if (differ.length > 0) {
    fail(`two builds of the same sources are not the same bytes: ${differ.join(', ')} (the first build is kept in ${scratch})`)
  }
}

const sums = [BUNDLE, WINDOWS_BUNDLE, VSIX].sort().map((name) => `${sha256(join(scratch, name))}  ${name}\n`)
for (const name of [BUNDLE, WINDOWS_BUNDLE, VSIX]) {
  rmSync(join(out, name), { force: true })
  copyFileSync(join(scratch, name), join(out, name))
}
rmSync(scratch, { recursive: true, force: true })
writeFileSync(join(out, 'SHA256SUMS'), sums.join(''))
process.stdout.write(`\n${out}\n${sums.join('')}${once ? 'built once\n' : 'both builds are the same bytes\n'}`)
