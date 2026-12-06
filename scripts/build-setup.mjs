// Builds the release bundles: dist/fieldbook-setup-<version>-linux.tar.gz (for Linux and macOS) and
// dist/fieldbook-setup-<version>-windows.zip, each holding the setup folder (scripts/setup-folder.mjs: setup.sh,
// setup.ps1 and setup.cmd, fieldbook.js, pin/, the licences and the README), and beside each its SHA-256, in
// sha256sum's format. The folder is the same in both; the archive is the one each system unpacks by itself.
//
//   npm run build:setup
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { makeSetupFolder, setupVersion } from './setup-folder.mjs'
import { zipFolder } from './zip-folder.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const at = (...parts) => join(REPO, ...parts)

function fail(message) {
  process.stderr.write(`build-setup: ${message}\n`)
  process.exit(1)
}

let version
let pin
const name = () => `fieldbook-setup-${version}-linux`
try {
  version = setupVersion()
  ;({ pin } = makeSetupFolder(at('dist', `fieldbook-setup-${version}-linux`)))
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

// The same bytes from the same sources: names in order, no owner, one date.
const archive = at('dist', `${name()}.tar.gz`)
const tar = spawnSync('tar', ['--sort=name', '--owner=0', '--group=0', '--numeric-owner', '--mode=a+rX,u+w,go-w', `--mtime=${pin.pinned} 00:00Z`, '-C', at('dist'), '-cf', '-', name()], { maxBuffer: 512 * 1024 * 1024 })
if (tar.status !== 0) fail(`tar failed: ${tar.stderr.toString()}`)
const gzip = spawnSync('gzip', ['-n', '-9'], { input: tar.stdout, maxBuffer: 512 * 1024 * 1024 })
if (gzip.status !== 0) fail(`gzip failed: ${gzip.stderr.toString()}`)
writeFileSync(archive, gzip.stdout)
const sha256 = createHash('sha256').update(gzip.stdout).digest('hex')
writeFileSync(`${archive}.sha256`, `${sha256}  ${name()}.tar.gz\n`)
process.stdout.write(`${archive}\n${sha256}\n`)

// Windows': the same folder, in a zip (Explorer and PowerShell unpack it), its entries named under the Windows name.
const windowsName = `fieldbook-setup-${version}-windows`
const zip = zipFolder(at('dist', name()), windowsName, new Date(`${pin.pinned}T00:00:00Z`))
const zipFile = at('dist', `${windowsName}.zip`)
writeFileSync(zipFile, zip)
const zipSha256 = createHash('sha256').update(zip).digest('hex')
writeFileSync(`${zipFile}.sha256`, `${zipSha256}  ${windowsName}.zip\n`)
process.stdout.write(`${zipFile}\n${zipSha256}\n`)
