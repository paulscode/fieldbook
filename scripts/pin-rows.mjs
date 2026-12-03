// Writes what the pinned dsh ships in its `web` profile, for the lockdown check:
//
// - pin/dump-default-web.yml: dsh's own default composition, exactly as `dsh web --dump-default-config` prints it.
//   The check requires every row that Fieldbook's patch does not state to be as it is here.
// - pin/rows-web.json: every row of it, rows inside groups included, as id and name, sorted. The check refuses a row
//   that is neither in this list nor one of Fieldbook's.
// - pin/optional-modules.json: the modules some package of the install asks for as optional and the install leaves
//   out, which Node would look for above it (shared/src/modules.ts). The check refuses each where Node would find it.
//
// Run it when the pin moves, with the Node the pin names (it runs the TypeScript imports below as they are):
//
//   FIELDBOOK_DSH_ROOT=<the folder `npm ci` installed the pinned dsh into> node scripts/pin-rows.mjs
//
// `--dump-default-config` starts nothing and connects to nothing, and it runs in a throwaway home so that it cannot
// see, or change, anybody's own dsh.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { parsePinnedDefaults, pinnedRowsOf } from '../shared/src/lockdown.ts'
import { optionalModulesOf } from '../shared/src/modules.ts'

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

let rows
try {
  rows = pinnedRowsOf(parsePinnedDefaults(dump.stdout))
} catch (error) {
  fail(error.message)
}

const composition = fileURLToPath(new URL('../pin/dump-default-web.yml', import.meta.url))
writeFileSync(composition, dump.stdout)
// One row to a line, so that a moved pin shows as added and removed lines.
const list = fileURLToPath(new URL('../pin/rows-web.json', import.meta.url))
writeFileSync(list, `[\n${rows.map((row) => `  ${JSON.stringify(row)}`).join(',\n')}\n]\n`)
const modules = optionalModulesOf(root)
const optional = fileURLToPath(new URL('../pin/optional-modules.json', import.meta.url))
writeFileSync(optional, `[\n${modules.map((name) => `  ${JSON.stringify(name)}`).join(',\n')}\n]\n`)
process.stdout.write(`pin-rows: wrote dsh's default composition to ${composition}, its ${rows.length} rows to ${list}, and the ${modules.length} modules its install leaves out to ${optional}\n`)
