// Builds the Linux release bundle: dist/fieldbook-setup-<version>-linux.tar.gz, holding the setup folder
// (scripts/setup-folder.mjs: setup.sh, fieldbook.js, pin/, the licences and the README), and beside it its SHA-256, in
// sha256sum's format.
//
//   npm run build:setup
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { makeSetupFolder, setupVersion } from './setup-folder.mjs'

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
