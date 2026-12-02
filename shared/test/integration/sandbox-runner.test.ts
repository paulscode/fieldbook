// The sandbox script under the real bwrap, called the way dsh calls its runner. It runs only where bwrap can make
// its namespaces (not on stock Ubuntu 24.04 without the AppArmor profile, for example), and is skipped elsewhere.
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sandboxRunnerScript } from '../../src/sandbox-runner.ts'

/** bwrap's own arguments as dsh 0.2.2-rc.5 builds them for a project folder (dsh-sandbox-local, bwrapProfileArgs). */
function dshArguments(project: string): string[] {
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', project, project]
}

function findBwrap(): string | undefined {
  for (const folder of (process.env['PATH'] ?? '').split(delimiter)) {
    if (folder === '') continue
    try {
      accessSync(join(folder, 'bwrap'), constants.X_OK)
      return join(folder, 'bwrap')
    } catch {
      // not in this folder
    }
  }
  return undefined
}

/** Why the real sandbox cannot be tried here, or nothing when it can: bwrap with dsh's arguments and no network. */
function whyNot(bwrap: string | undefined): string | undefined {
  if (process.platform !== 'linux') return 'bwrap is a Linux program'
  if (bwrap === undefined) return 'bwrap is not installed'
  // dsh's own arguments put an empty /tmp in the sandbox, which would hide this test's files whatever the script did.
  const temporary = realpathSync(tmpdir())
  if (temporary === '/tmp' || temporary.startsWith('/tmp/')) return 'the temporary folder is under /tmp, which dsh\'s own arguments hide; set TMPDIR to another folder'
  const probe = spawnSync(bwrap, [...dshArguments(temporary), '--unshare-net', '--', 'true'], { encoding: 'utf8', timeout: 10_000 })
  if (probe.status === 0) return undefined
  return `bwrap cannot make its sandbox here (${(probe.stderr || String(probe.error ?? probe.status)).trim().split('\n')[0] ?? ''})`
}

const BWRAP = findBwrap()
const SKIPPED = whyNot(BWRAP)

interface Run {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Run a program to its end without blocking this process, so a server in it can answer meanwhile. */
function run(program: string, args: readonly string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

describe.skipIf(SKIPPED !== undefined)(`the sandbox script under the real bwrap${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let root = ''
  let server: Server | undefined
  let port = 0
  // Fieldbook's home as setup lays it out, and a project folder beside it.
  const home = (): string => join(root, 'fieldbook')
  const credentialsFile = (): string => join(home(), 'dsh-home', '.credentials.yaml')
  const runDir = (): string => join(home(), 'run')
  const emptyFile = (): string => join(home(), 'empty')
  const project = (): string => join(root, 'my project')

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-sandbox-'))
    mkdirSync(join(home(), 'dsh-home'), { recursive: true, mode: 0o700 })
    writeFileSync(credentialsFile(), 'version: 1\nrefs:\n  OUTCROP_API_KEY: lls_TESTTEST_0123456789\n', { mode: 0o600 })
    mkdirSync(runDir(), { mode: 0o700 })
    writeFileSync(join(runDir(), 'agent.json'), '{"url":"http://127.0.0.1:1/?token=TESTTEST"}\n', { mode: 0o600 })
    writeFileSync(emptyFile(), '', { mode: 0o644 })
    mkdirSync(project())
    for (const network of ['ask', 'allow'] as const) {
      const script = join(home(), 'bin', `fieldbook-sandbox-${network}`)
      mkdirSync(join(home(), 'bin'), { recursive: true })
      writeFileSync(script, sandboxRunnerScript({ bwrapPath: String(BWRAP), credentialsFile: credentialsFile(), runDir: runDir(), emptyFile: emptyFile(), network }))
      chmodSync(script, 0o755)
    }
    // A port on this computer's loopback to try to reach from inside: nothing outside this test is contacted.
    server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    port = typeof address === 'object' && address !== null ? address.port : 0
  })

  afterAll(async () => {
    await new Promise((resolve) => (server === undefined ? resolve(undefined) : server.close(resolve)))
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  /** A command in the sandbox for `folder`, through the script, as dsh would run it. */
  function sandboxed(network: 'ask' | 'allow', folder: string, command: readonly string[]): Promise<Run> {
    return run(join(home(), 'bin', `fieldbook-sandbox-${network}`), [...dshArguments(folder), '--', ...command])
  }

  /** The same command in dsh's own sandbox, without the script: what the script is there to change. */
  function plain(folder: string, command: readonly string[]): Promise<Run> {
    return run(String(BWRAP), [...dshArguments(folder), '--', ...command])
  }

  /** Connect to the test's port from inside, with this same Node; print "connected" or the error's code. */
  const CONNECT = [
    process.execPath,
    '-e',
    "const s = require('net').connect(Number(process.argv[1]), '127.0.0.1'); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })",
  ]

  it.each(['ask', 'allow'] as const)('%s: the credentials file reads as empty, where dsh\'s own sandbox shows the token', async (network) => {
    const read = ['sh', '-c', 'wc -c < "$1"; cat "$1"', 'sh', credentialsFile()]
    const unhidden = await plain(project(), read)
    expect(unhidden.status).toBe(0)
    expect(unhidden.stdout).toContain('lls_TESTTEST_0123456789')
    expect(await sandboxed(network, project(), read)).toEqual({ status: 0, stdout: '0\n', stderr: '' })
  })

  it.each(['ask', 'allow'] as const)('%s: the run folder is empty, where dsh\'s own sandbox shows the sign-in file', async (network) => {
    const list = ['sh', '-c', 'ls -A "$1"', 'sh', runDir()]
    expect(await plain(project(), list)).toEqual({ status: 0, stdout: 'agent.json\n', stderr: '' })
    expect(await sandboxed(network, project(), list)).toEqual({ status: 0, stdout: '', stderr: '' })
  })

  it.each(['ask', 'allow'] as const)('%s: a write in the project folder works, and one outside it does not', async (network) => {
    const inside = join(project(), `written-${network}`)
    const result = await sandboxed(network, project(), ['sh', '-c', 'echo inside > "$1" && cat "$1"', 'sh', inside])
    expect(result).toEqual({ status: 0, stdout: 'inside\n', stderr: '' })
    expect(readFileSync(inside, 'utf8')).toBe('inside\n')
    const outside = await sandboxed(network, project(), ['sh', '-c', 'echo outside > "$1"', 'sh', join(root, `outside-${network}`)])
    expect(outside.status).not.toBe(0)
  })

  it('ask: a connection to a port on this computer fails', async () => {
    const result = await sandboxed('ask', project(), [...CONNECT, String(port)])
    expect(result.status).toBe(3)
    expect(result.stdout).not.toContain('connected')
  })

  it('allow: the same connection works, as it does in dsh\'s own sandbox, so the test above can tell the two apart', async () => {
    expect(await plain(project(), [...CONNECT, String(port)])).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
    expect(await sandboxed('allow', project(), [...CONNECT, String(port)])).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
  })

  it('hides both even when the project folder holds them, because its own mounts come after dsh\'s', async () => {
    // A session opened on a folder that contains Fieldbook's home, such as the home folder itself.
    const result = await sandboxed('ask', root, ['sh', '-c', 'wc -c < "$1"; ls -A "$2"; echo ok > "$3/written"', 'sh', credentialsFile(), runDir(), root])
    expect(result).toEqual({ status: 0, stdout: '0\n', stderr: '' })
    expect(readFileSync(join(root, 'written'), 'utf8')).toBe('ok\n')
  })
})
