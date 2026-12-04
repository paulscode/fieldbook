// The fieldbook command starts here: the real process's input and output, then main.
import * as tls from 'node:tls'
import { withoutNodeTrust } from './context.ts'
import { main } from './main.ts'

// No variable of the person's decides what this process, or anything it starts, trusts over HTTPS (context.ts).
withoutNodeTrust(process.env)

// A terminal that has been closed (SIGHUP) or a pipe whose reader has gone makes writes fail. What is left to say is
// lost, but the command carries on to its end (fieldbook run stops its turn first) instead of dying on the error.
process.stdout.on('error', () => undefined)
process.stderr.on('error', () => undefined)

// What this process trusts over HTTPS is what dsh does: Node's own certificates and the system's (dsh runs with
// --use-system-ca, and without NODE_EXTRA_CA_CERTS), so that a server setup finds usable over HTTPS is one dsh can use.
// The pinned Node has both functions; an older one, used in development, keeps its own default.
if (typeof tls.setDefaultCACertificates === 'function' && typeof tls.getCACertificates === 'function') {
  tls.setDefaultCACertificates([...tls.getCACertificates('bundled'), ...tls.getCACertificates('system')])
}

const code = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
  sharedTerminal: process.stdout.isTTY === true && process.stderr.isTTY === true,
  script: process.argv[1] ?? '',
  colour: process.stdout.isTTY === true && (process.env['NO_COLOR'] ?? '') === '' && process.env['TERM'] !== 'dumb',
})
process.exitCode = code
// Whatever is left (a socket closing, a timer) must not keep a finished command waiting.
setTimeout(() => process.exit(code), 500).unref()
