// A supervisor for the integration tests, run by Node as it is: `node serve.ts '<options as JSON>'`. It is what
// `fieldbook agent serve` runs, with a stand-in for the lockdown check (whose real version is not part of these
// tests) and options the tests set: a short idle time, a quicker restart policy.
import { STARTED_BY_VARIABLE } from '../../src/agent/launch.ts'
import { serveAgent } from '../../src/agent/supervisor.ts'
import { fieldbookPaths } from '../../src/paths.ts'

const options = JSON.parse(process.argv[2] ?? '{}') as {
  home: string
  dshRoot: string
  idleMs?: number
  failDumpCheck?: boolean
  restartPolicy?: { firstDelayMs: number; maxDelayMs: number; maxFailures: number; windowMs: number }
}

const outcome = await serveAgent({
  paths: fieldbookPaths({ FIELDBOOK_HOME: options.home }),
  dshRoot: options.dshRoot,
  nodePath: process.execPath,
  startedBy: process.env[STARTED_BY_VARIABLE],
  appVersion: '0.1.0',
  idleMs: options.idleMs,
  restartPolicy: options.restartPolicy,
  handleSignals: true,
  verifyDump: (dump, stderr) => {
    if (options.failDumpCheck === true) return { ok: false, findings: [{ code: 'test-refusal', message: 'The test asked the check to fail.' }] }
    // What can be checked without the lockdown check: a dump came out, and dsh did not complain while making it.
    const findings = [
      ...(dump.includes('llm-pi-ai') ? [] : [{ code: 'no-provider-row', message: 'The dump has no llm-pi-ai row.' }]),
      ...(stderr.trim() === '' ? [] : [{ code: 'dump-warnings', message: `dsh printed: ${stderr.trim().slice(0, 500)}` }]),
    ]
    return { ok: findings.length === 0, findings }
  },
})
process.exitCode = outcome === 'already-running' ? 5 : 0
