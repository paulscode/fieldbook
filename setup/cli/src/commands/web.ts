// fieldbook web: open DeepSeek Harness's own web UI, served by the shared agent, in the browser.
//
// The sign-in URL is a secret, and it never goes on a command line, which every user of this computer can read in
// /proc (unless /proc is mounted with hidepid). The browser is opened instead on the address of a small server here,
// with a random path: it redirects the first request for that path to the sign-in URL and answers any other with
// 404, and it closes after that first request, when xdg-open fails, or after two minutes. That address does go on
// xdg-open's command line (and on the browser's, when xdg-open starts it): another user of this computer who reads it
// there and asks before the browser does gets the redirect instead. `--print` prints the sign-in URL instead.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { findOrStartAgent } from '@fieldbook/shared'
import { parseArgs } from '../args.ts'
import { describeAgentError, EXIT, exitCodeFor, pathsOf, supervisorCommand } from '../context.ts'
import type { Io } from '../context.ts'

/** The browser keeps using the agent after this command has ended: it is kept running this long, or until stopped. */
const WEB_LEASE_MS = 8 * 60 * 60_000

/** How long the one-time address waits for the browser. */
const OPEN_WAIT_MS = 120_000

export async function webCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['print'])
  let launchUrl: string
  try {
    const agent = await findOrStartAgent(pathsOf(io), { supervisor: supervisorCommand(io), client: 'web', lease: { expiresInMs: WEB_LEASE_MS } })
    launchUrl = agent.launchUrl
  } catch (error) {
    io.err(`${describeAgentError(error)}\n`)
    return exitCodeFor(error)
  }
  if (args.flags.has('print')) {
    io.err('Anyone who has this address can use the agent as you, until it stops. Keep it to yourself.\n')
    io.out(`${launchUrl}\n`)
    return EXIT.ok
  }
  return openInBrowser(launchUrl, io)
}

async function openInBrowser(launchUrl: string, io: Io): Promise<number> {
  const secretPath = `/${randomBytes(24).toString('base64url')}`
  let answered: () => void = () => undefined
  const done = new Promise<void>((resolve) => {
    answered = resolve
  })
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== secretPath) {
      response.writeHead(404, { 'cache-control': 'no-store' }).end()
      return
    }
    response.writeHead(303, { location: launchUrl, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
    answered()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}${secretPath}`
  const opener = spawn('xdg-open', [address], { stdio: 'ignore', detached: true })
  const failed = new Promise<string>((resolve) => {
    opener.once('error', (error) => resolve(error.message))
    opener.once('exit', (code) => {
      if (code !== 0) resolve(`xdg-open ended with exit code ${code ?? '?'}`)
    })
  })
  opener.unref()
  let timer: NodeJS.Timeout | undefined
  const outcome = await Promise.race([
    done.then(() => 'opened' as const),
    failed,
    new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), OPEN_WAIT_MS)
    }),
  ])
  clearTimeout(timer)
  server.closeAllConnections()
  server.close()
  if (outcome === 'opened') {
    io.out("DeepSeek Harness's own web UI is open in your browser. The agent keeps running for it for up to eight hours, or until fieldbook agent stop.\n")
    return EXIT.ok
  }
  io.err(
    outcome === 'late'
      ? 'The browser did not open the page. Try fieldbook web --print.\n'
      : `The browser could not be opened (${outcome}). Try fieldbook web --print.\n`,
  )
  return EXIT.failed
}
