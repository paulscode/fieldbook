// A supervisor for the integration tests, run by Node as it is: `node serve.ts '<options as JSON>'`. It is what
// `fieldbook agent serve` runs, with the real checks, and options the tests set: a short idle time, a quicker restart
// policy. Its Fieldbook home is the one its environment names (FIELDBOOK_HOME, or HOME and the XDG variables), and
// what is installed there (dsh, and the pin files the checks compare with) comes from that home's install.json.
import { appendFileSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { STARTED_BY_VARIABLE } from '../../src/agent/launch.ts'
import { serveAgent } from '../../src/agent/supervisor.ts'
import { runningElsewhere } from '../../src/agent/where.ts'
import { fieldbookPaths } from '../../src/paths.ts'

const options = JSON.parse(process.argv[2] ?? '{}') as {
  idleMs?: number
  homeCheckDelayMs?: number
  restartPolicy?: { firstDelayMs: number; maxDelayMs: number; maxFailures: number; windowMs: number }
  networkFileSystem?: string
  network?: { dnsFile: string; connectTo: Record<string, string>; noClientMs?: number }
  nestedGit?: { off?: boolean; graceMs?: number; maxFolders?: number }
}

// The network proxy's sites, for the tests (network.test.ts): a stand-in DNS, read from a file at each lookup so that
// a test can change what a name leads to, and the addresses it gives (on the internet, as the proxy judges them)
// each connected to a server of the test's own on this computer (127.0.0.2 and on), on the same port. What the proxy
// judges, and refuses, is as in a real start: only where a connection it allowed then goes is the test's.
const network = options.network
const networkOptions =
  network === undefined
    ? {}
    : {
        network: {
          resolve: async (host: string): Promise<readonly string[]> => {
            // Every name asked, for the tests to see which reached the resolver.
            appendFileSync(`${network.dnsFile}.looked`, `${host}\n`)
            const table = JSON.parse(readFileSync(network.dnsFile, 'utf8')) as Record<string, string[]>
            const found = table[host]
            if (found === undefined) throw new Error(`ENOTFOUND ${host}`)
            return found
          },
          // An address the test did not map goes nowhere (port 1 of this computer, where nothing listens): never out.
          connect: (address: string, port: number) => {
            const local = network.connectTo[address]
            return connect({ host: local ?? '127.0.0.1', port: local === undefined ? 1 : port, allowHalfOpen: true })
          },
          ...(network.noClientMs === undefined ? {} : { noClientMs: network.noClientMs }),
        },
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
  ...networkOptions,
  ...(options.nestedGit === undefined ? {} : { nestedGit: options.nestedGit }),
})
if (outcome === 'running-elsewhere') process.stderr.write(`running elsewhere: ${(await runningElsewhere(paths))?.runDir ?? 'unknown'}\n`)
process.exitCode = outcome === 'already-running' || outcome === 'running-elsewhere' ? 5 : 0
