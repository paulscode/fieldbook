// fieldbook web: open DeepSeek Harness's own web UI, served by the shared agent, in the browser.
//
// The sign-in URL is a secret: it never goes on a command line, which every user of this computer can read in /proc
// (unless /proc is mounted with hidepid), and neither does any address that leads to it. The browser gets there in
// two steps:
// - xdg-open is given only the path of a page written for it in the runtime folder (mode 0600, in a folder only the
//   person can enter), which sends the browser on, with a meta refresh and, where scripts run, location.replace, to
// - the address of a small server here with a random path, which redirects the first request for that path to the
//   sign-in URL, answers any other with 404, and closes after that first request.
// The page is deleted as soon as that request comes, which shows that the browser has read it; otherwise when xdg-open
// fails, after two minutes, or when the command is stopped (Ctrl-C, SIGTERM, SIGHUP). A page left behind (the command
// killed outright) holds only the address of that server, which closed with the command.
//
// What the browser keeps afterwards, as `fieldbook --help` says: the sign-in URL in its history, and the cookie dsh
// signs it in with, for one day (the patch's connection row; dsh's default is 30). The cookie is for the agent's
// address, whose port is a new one each time the agent starts, and signs in only until dsh starts again (the
// supervisor has dsh sign its cookies with a new secret at each start).
// `--print` prints the sign-in URL instead.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { findOrStartAgent, makeRunFolder } from '@fieldbook/shared'
import { parseArgs } from '../args.ts'
import { describeAgentError, EXIT, exitCodeFor, pathsOf, supervisorCommand } from '../context.ts'
import type { Io } from '../context.ts'
import { processSignals } from '../signals.ts'
import type { Signals } from '../signals.ts'

/** The browser keeps using the agent after this command has ended: it is kept running this long, or until stopped. */
const WEB_LEASE_MS = 8 * 60 * 60_000

/** How long the one-time address waits for the browser. */
const OPEN_WAIT_MS = 120_000

export async function webCommand(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv, ['print'])
  const paths = pathsOf(io)
  let launchUrl: string
  try {
    const agent = await findOrStartAgent(paths, { supervisor: supervisorCommand(io), client: 'web', lease: { expiresInMs: WEB_LEASE_MS } })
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
  return openInBrowser(launchUrl, paths.runDir, io)
}

export interface OpenOptions {
  /** Where Ctrl-C, SIGTERM and SIGHUP come from: the process's own. */
  readonly signals?: Signals
  /** How long to wait for the browser: two minutes. */
  readonly waitMs?: number
}

/**
 * Send the browser to the sign-in URL through a page in the runtime folder and a one-time address, as the top of this
 * file says, with the xdg-open that io.env's PATH finds.
 * @returns the exit code: 0 once the browser has asked for the one-time address.
 */
export async function openInBrowser(launchUrl: string, runDir: string, io: Io, options: OpenOptions = {}): Promise<number> {
  const secretPath = `/${randomBytes(24).toString('base64url')}`
  let answered: () => void = () => undefined
  const asked = new Promise<void>((resolve) => {
    answered = resolve
  })
  let used = false
  const server = createServer((request, response) => {
    if (used || request.method !== 'GET' || request.url !== secretPath) {
      response.writeHead(404, { 'cache-control': 'no-store' }).end()
      return
    }
    used = true
    response.writeHead(303, { location: launchUrl, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
    answered()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}${secretPath}`
  const page = join(runDir, `web-${randomBytes(12).toString('base64url')}.html`)
  let written = false
  let stopListening: () => void = () => undefined
  let timer: NodeJS.Timeout | undefined
  try {
    try {
      // Only in a runtime folder of the person's alone, not a link (run-folder.ts).
      await makeRunFolder(runDir)
      // `wx`: a new file, never one that is there already, nor a link put in its place.
      writeFileSync(page, redirectPage(address), { mode: 0o600, flag: 'wx' })
      written = true
    } catch (error) {
      io.err(`Fieldbook could not write the page that opens the browser, in ${runDir} (${error instanceof Error ? error.message : String(error)}). Try fieldbook web --print.\n`)
      return EXIT.failed
    }
    const opener = spawn('xdg-open', [page], { stdio: 'ignore', detached: true, env: io.env })
    const failed = new Promise<string>((resolve) => {
      opener.once('error', (error) => resolve(error.message))
      opener.once('exit', (code) => {
        if (code !== 0) resolve(`xdg-open ended with exit code ${code ?? '?'}`)
      })
    })
    opener.unref()
    const stopped = new Promise<'stopped'>((resolve) => {
      stopListening = (options.signals ?? processSignals).on(() => resolve('stopped'))
    })
    const outcome = await Promise.race([
      asked.then(() => 'opened' as const),
      failed,
      stopped,
      new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), options.waitMs ?? OPEN_WAIT_MS)
      }),
    ])
    if (outcome === 'opened') {
      io.out("DeepSeek Harness's own web UI is open in your browser. The agent keeps running for it for up to eight hours, or until fieldbook agent stop.\n")
      return EXIT.ok
    }
    if (outcome === 'stopped') return EXIT.cancelled
    io.err(
      outcome === 'late'
        ? 'The browser did not open the page (a browser confined as a snap may not be allowed to read it where Fieldbook keeps it). Try fieldbook web --print.\n'
        : `The browser could not be opened (${outcome}). Try fieldbook web --print.\n`,
    )
    return EXIT.failed
  } finally {
    clearTimeout(timer)
    stopListening()
    if (written) rmSync(page, { force: true })
    server.closeAllConnections()
    server.close()
  }
}

/**
 * The page that sends the browser on to an address: a meta refresh, and location.replace where scripts run, which
 * also leaves the page itself out of the browser's history.
 */
export function redirectPage(address: string): string {
  const attribute = address.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const script = JSON.stringify(address).replace(/</g, '\\u003c')
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${attribute}">`,
    '<title>Fieldbook</title>',
    `<script>location.replace(${script})</script>`,
    '</head>',
    `<body><p>Opening DeepSeek Harness's web UI… <a href="${attribute}">Open it</a>.</p></body>`,
    '</html>',
    '',
  ].join('\n')
}
