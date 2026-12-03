// Writes into pin/pin.json the digest of the packages pin/package-lock.json installs: each one's path, name,
// version, address and hash (shared/src/pin.ts). A test fails while the two disagree, so that the lockfile cannot
// change without a deliberate move of the pin.
//
// Run it when the pin moves, after `npm install` in pin/ has written the new lockfile, with the Node the pin names:
//
//   node scripts/pin-lockfile.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { lockfileDigest, lockfileEntries } from '../shared/src/pin.ts'

const lockText = readFileSync(new URL('../pin/package-lock.json', import.meta.url), 'utf8')
const pinFile = fileURLToPath(new URL('../pin/pin.json', import.meta.url))
const pin = JSON.parse(readFileSync(pinFile, 'utf8'))
pin.lockfile = { packages: lockfileEntries(lockText).length, sha256: lockfileDigest(lockText) }
writeFileSync(pinFile, `${JSON.stringify(pin, null, 2)}\n`)
process.stdout.write(`pin-lockfile: wrote the digest of ${pin.lockfile.packages} packages to ${pinFile}\n`)
