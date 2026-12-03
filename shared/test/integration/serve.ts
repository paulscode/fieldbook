// A supervisor for the integration tests, run by Node as it is: `node serve.ts '<options as JSON>'`. It is what
// `fieldbook agent serve` runs, with the real checks, and options the tests set: a short idle time, a quicker restart
// policy. Its Fieldbook home is the one its environment names (FIELDBOOK_HOME, or HOME and the XDG variables), and
// what is installed there (dsh, and the pin files the checks compare with) comes from that home's install.json.
import { STARTED_BY_VARIABLE } from '../../src/agent/launch.ts'
import { serveAgent } from '../../src/agent/supervisor.ts'
import { runningElsewhere } from '../../src/agent/where.ts'
import { fieldbookPaths } from '../../src/paths.ts'

const options = JSON.parse(process.argv[2] ?? '{}') as {
  idleMs?: number
  homeCheckDelayMs?: number
  restartPolicy?: { firstDelayMs: number; maxDelayMs: number; maxFailures: number; windowMs: number }
  networkFileSystem?: string
}

const paths = fieldbookPaths(process.env)
const outcome = await serveAgent({
  paths,
  startedBy: process.env[STARTED_BY_VARIABLE],
  appVersion: '0.1.0',
  idleMs: options.idleMs,
  homeCheckDelayMs: options.homeCheckDelayMs,
  restartPolicy: options.restartPolicy,
  ...(options.networkFileSystem === undefined ? {} : { fileSystemOf: async () => options.networkFileSystem }),
  handleSignals: true,
})
if (outcome === 'running-elsewhere') process.stderr.write(`running elsewhere: ${(await runningElsewhere(paths))?.runDir ?? 'unknown'}\n`)
process.exitCode = outcome === 'already-running' || outcome === 'running-elsewhere' ? 5 : 0
