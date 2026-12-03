// The fieldbook command starts here: the real process's input and output, then main.
import { main } from './main.ts'

// A terminal that has been closed (SIGHUP) or a pipe whose reader has gone makes writes fail. What is left to say is
// lost, but the command carries on to its end (fieldbook run stops its turn first) instead of dying on the error.
process.stdout.on('error', () => undefined)
process.stderr.on('error', () => undefined)

const code = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
  sharedTerminal: process.stdout.isTTY === true && process.stderr.isTTY === true,
  script: process.argv[1] ?? '',
})
process.exitCode = code
// Whatever is left (a socket closing, a timer) must not keep a finished command waiting.
setTimeout(() => process.exit(code), 500).unref()
