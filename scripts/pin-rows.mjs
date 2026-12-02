// Writes pin/rows-web.json: every row the pinned dsh ships in its `web` profile, as id and name. The lockdown
// check refuses to start dsh when its configuration has a row that is neither in that list nor one of Fieldbook's.
//
// Run it when the pin moves, with the Node the pin names (it runs the TypeScript import below as it is):
//
//   FIELDBOOK_DSH_ROOT=<the folder `npm ci` installed the pinned dsh into> node scripts/pin-rows.mjs
//
// It asks dsh for its default configuration (`dsh web --dump-default-config`). That starts nothing and connects to
// nothing, and it runs in a throwaway home so that it cannot see, or change, anybody's own dsh.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { parseDump } from '../shared/src/dump.ts'

function fail(message) {
  process.stderr.write(`pin-rows: ${message}\n`)
  process.exit(1)
}

const root = process.env.FIELDBOOK_DSH_ROOT
if (root === undefined || root === '') fail('set FIELDBOOK_DSH_ROOT to the folder the pinned dsh is installed in.')

const scratch = mkdtempSync(join(tmpdir(), 'fieldbook-pin-rows-'))
let dump
try {
  for (const folder of ['home', 'agents', 'run']) mkdirSync(join(scratch, folder))
  dump = spawnSync(process.execPath, [join(root, 'node_modules', '.bin', 'dsh'), 'web', '--dump-default-config'], {
    cwd: join(scratch, 'run'),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // Nothing of the caller's environment but the path: no DSH_* variable, no key, no proxy.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: scratch,
      DSH_HOME: join(scratch, 'home'),
      DSH_AGENTS_HOME: join(scratch, 'agents'),
      DSH_TELEMETRY_MODE: 'DISABLED',
      DSH_TELEMETRY_DISABLED: '1',
    },
  })
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
if (dump.error !== undefined) fail(`could not run dsh: ${dump.error.message}`)
if (dump.status !== 0) fail(`dsh ended with status ${dump.status}:\n${dump.stderr}`)
if (dump.stderr !== '') fail(`dsh printed warnings, so its dump is not to be trusted:\n${dump.stderr}`)

const rows = parseDump(dump.stdout).map(({ id, name }) => {
  if (id === undefined || name === undefined) fail('a row of the dump has no id or no name.')
  return { id, name }
})
rows.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
for (let index = 1; index < rows.length; index += 1) {
  if (rows[index].id === rows[index - 1].id) fail(`the dump has two rows called ${rows[index].id}.`)
}

// One row to a line, so that a moved pin shows as added and removed lines.
const text = `[\n${rows.map((row) => `  ${JSON.stringify(row)}`).join(',\n')}\n]\n`
const file = fileURLToPath(new URL('../pin/rows-web.json', import.meta.url))
writeFileSync(file, text)
process.stdout.write(`pin-rows: wrote ${rows.length} rows to ${file}\n`)
