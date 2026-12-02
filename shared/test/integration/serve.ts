// A supervisor for the integration tests, run by Node as it is: `node serve.ts '<options as JSON>'`. It is what
// `fieldbook agent serve` runs, with the real checks, and options the tests set: a short idle time, a quicker restart
// policy. What is installed (dsh, and the pin files the checks compare with) comes from the home's install.json.
import { STARTED_BY_VARIABLE } from '../../src/agent/launch.ts'
import { serveAgent } from '../../src/agent/supervisor.ts'
import { fieldbookPaths } from '../../src/paths.ts'

const options = JSON.parse(process.argv[2] ?? '{}') as {
  home: string
  idleMs?: number
  restartPolicy?: { firstDelayMs: number; maxDelayMs: number; maxFailures: number; windowMs: number }
}

const outcome = await serveAgent({
  paths: fieldbookPaths({ FIELDBOOK_HOME: options.home }),
  startedBy: process.env[STARTED_BY_VARIABLE],
  appVersion: '0.1.0',
  idleMs: options.idleMs,
  restartPolicy: options.restartPolicy,
  handleSignals: true,
})
process.exitCode = outcome === 'already-running' ? 5 : 0
