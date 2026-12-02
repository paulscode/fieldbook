// The sandbox script under the real bwrap, called the way dsh calls its runner. It runs only where bwrap can make
// its namespaces (not on stock Ubuntu 24.04 without the AppArmor profile, for example), and is skipped elsewhere.
// Nothing here changes the system: it reads, writes in its own folder, and connects to a port it opens itself.
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sandboxRunnerScript } from '../../src/sandbox-runner.ts'

/**
 * bwrap's own arguments as dsh 0.2.2-rc.5 builds them (dsh-sandbox-local, bwrapProfileArgs): with a project folder
 * for `workspace-write`, without one for `read-only`. `mountAt` mounts the project elsewhere, as dsh would for a
 * project whose folder is there.
 */
function dshArguments(project?: string, mountAt = project): string[] {
  const readOnly = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  return project === undefined ? readOnly : [...readOnly, '--tmpfs', '/tmp', '--bind', project, mountAt ?? project]
}

function onPath(program: string): string | undefined {
  for (const folder of (process.env['PATH'] ?? '').split(delimiter)) {
    if (folder === '') continue
    try {
      accessSync(join(folder, program), constants.X_OK)
      return join(folder, program)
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

const BWRAP = onPath('bwrap')
const SKIPPED = whyNot(BWRAP)
const SYSTEMD_RUN = onPath('systemd-run')
const SERVICE_SOCKETS = ['/run/docker.sock', '/run/containerd/containerd.sock', '/run/podman/podman.sock', '/run/snapd.socket', '/run/snapd-snap.socket', '/run/dbus/system_bus_socket']
const VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO']

function isSocket(path: string): boolean {
  return existsSync(path) && statSync(path).isSocket()
}

interface Run {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run a program to its end without blocking this process, so a server in it can answer meanwhile. It starts in the
 * system's temporary folder, so that a relative path in a command never means a file of this repository.
 */
function run(program: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], env, cwd: tmpdir() })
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
    mkdirSync(join(home(), 'bin'), { recursive: true })
    for (const network of ['ask', 'allow'] as const) {
      const script = join(home(), 'bin', `fieldbook-sandbox-${network}`)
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

  /** A command in dsh's sandbox through the script, as dsh would run it. */
  function sandboxed(network: 'ask' | 'allow', dsh: readonly string[], command: readonly string[], env?: NodeJS.ProcessEnv): Promise<Run> {
    return run(join(home(), 'bin', `fieldbook-sandbox-${network}`), [...dsh, '--', ...command], env)
  }

  /** The same command in dsh's own sandbox, without the script: what the script is there to change. */
  function plain(dsh: readonly string[], command: readonly string[], env?: NodeJS.ProcessEnv): Promise<Run> {
    return run(String(BWRAP), [...dsh, '--', ...command], env)
  }

  /** Connect to the test's port from inside, with this same Node; print "connected" or the error's code. */
  const CONNECT = [
    process.execPath,
    '-e',
    "const s = require('net').connect(Number(process.argv[1]), '127.0.0.1'); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })",
  ]

  it.each(['ask', 'allow'] as const)('%s: the credentials file reads as empty, where dsh\'s own sandbox shows the token', async (network) => {
    const read = ['sh', '-c', 'wc -c < "$1"; cat "$1"', 'sh', credentialsFile()]
    const unhidden = await plain(dshArguments(project()), read)
    expect(unhidden.status).toBe(0)
    expect(unhidden.stdout).toContain('lls_TESTTEST_0123456789')
    expect(await sandboxed(network, dshArguments(project()), read)).toEqual({ status: 0, stdout: '0\n', stderr: '' })
  })

  it.each(['ask', 'allow'] as const)('%s: the run folder is empty, where dsh\'s own sandbox shows the sign-in file', async (network) => {
    const list = ['sh', '-c', 'ls -A "$1"', 'sh', runDir()]
    expect(await plain(dshArguments(project()), list)).toEqual({ status: 0, stdout: 'agent.json\n', stderr: '' })
    expect(await sandboxed(network, dshArguments(project()), list)).toEqual({ status: 0, stdout: '', stderr: '' })
  })

  it.each(['ask', 'allow'] as const)('%s: a write in the project folder works, and one outside it does not', async (network) => {
    const inside = join(project(), `written-${network}`)
    const result = await sandboxed(network, dshArguments(project()), ['sh', '-c', 'echo inside > "$1" && cat "$1"', 'sh', inside])
    expect(result).toEqual({ status: 0, stdout: 'inside\n', stderr: '' })
    expect(readFileSync(inside, 'utf8')).toBe('inside\n')
    const outside = await sandboxed(network, dshArguments(project()), ['sh', '-c', 'echo outside > "$1"', 'sh', join(root, `outside-${network}`)])
    expect(outside.status).not.toBe(0)
    expect(existsSync(join(root, `outside-${network}`))).toBe(false)
  })

  it.each(['ask', 'allow'] as const)('%s: a project that dsh mounts under /tmp stays there and writable after the script empties /tmp', async (network) => {
    const source = join(root, `under-tmp-${network}`)
    mkdirSync(source)
    const result = await sandboxed(network, dshArguments(source, '/tmp/fieldbook-test-project'), ['sh', '-c', 'echo inside > /tmp/fieldbook-test-project/written && ls -A /tmp'])
    expect(result).toEqual({ status: 0, stdout: 'fieldbook-test-project\n', stderr: '' })
    expect(readFileSync(join(source, 'written'), 'utf8')).toBe('inside\n')
  })

  it.each(['ask', 'allow'] as const)('%s: the desktop\'s and the agents\' variables are not there', async (network) => {
    const env = { ...process.env, ...Object.fromEntries(VARIABLES.map((name) => [name, `fieldbook-test-${name}`])) }
    const listed = ['sh', '-c', 'env | grep fieldbook-test- | cut -d= -f1 | sort']
    expect((await plain(dshArguments(project()), listed, env)).stdout.trim().split('\n')).toEqual([...VARIABLES].sort())
    expect(await sandboxed(network, dshArguments(project()), listed, env)).toEqual({ status: 0, stdout: '', stderr: '' })
  })

  it.each(['ask', 'allow'] as const)('%s: /tmp is empty even where dsh leaves the real one, in its read-only mode', async (network) => {
    const list = ['sh', '-c', 'ls -A /tmp']
    if (existsSync('/tmp/.X11-unix')) expect((await plain(dshArguments(), list)).stdout).toContain('.X11-unix')
    expect(await sandboxed(network, dshArguments(), list)).toEqual({ status: 0, stdout: '', stderr: '' })
  })

  it('ask: /run is empty: no user session, no service sockets, no name resolver', async () => {
    const userRun = `/run/user/${userInfo().uid}`
    if (existsSync(userRun)) expect((await plain(dshArguments(project()), ['test', '-e', userRun])).status).toBe(0)
    expect(await sandboxed('ask', dshArguments(project()), ['sh', '-c', 'ls -A /run'])).toEqual({ status: 0, stdout: '', stderr: '' })
    for (const socket of [...SERVICE_SOCKETS, `${userRun}/bus`, '/run/systemd/resolve/io.systemd.Resolve']) {
      expect((await sandboxed('ask', dshArguments(project()), ['test', '-e', socket])).status, socket).not.toBe(0)
    }
    // Without the network or the resolver's socket a name cannot be looked up, so this asks nothing of anyone.
    expect((await sandboxed('ask', dshArguments(project()), ['getent', 'hosts', 'example.com'])).status).not.toBe(0)
  })

  it('allow: /run/user is empty and each service socket is an empty file', async () => {
    expect(await sandboxed('allow', dshArguments(project()), ['sh', '-c', 'ls -A /run/user'])).toEqual({ status: 0, stdout: '', stderr: '' })
    for (const socket of SERVICE_SOCKETS.filter(isSocket)) {
      expect((await plain(dshArguments(project()), ['test', '-S', socket])).status, socket).toBe(0)
      expect(await sandboxed('allow', dshArguments(project()), ['sh', '-c', 'test ! -S "$1" && wc -c < "$1"', 'sh', socket]), socket).toEqual({ status: 0, stdout: '0\n', stderr: '' })
    }
  })

  it.skipIf(SYSTEMD_RUN === undefined || !isSocket(`/run/user/${userInfo().uid}/systemd/private`))(
    'neither setting lets a command ask the user\'s systemd to run something outside the sandbox',
    async () => {
      for (const network of ['ask', 'allow'] as const) {
        const result = await sandboxed(network, dshArguments(project()), [String(SYSTEMD_RUN), '--user', '--wait', '--pipe', '--quiet', 'true'])
        expect(result.status, network).not.toBe(0)
      }
    },
  )

  describe.skipIf(onPath('git') === undefined)('a git repository as the project', () => {
    // git with no settings of this computer's, and a name for commits.
    const GIT_ENV = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fieldbook test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Fieldbook test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    }
    const repository = (network: string): string => join(root, `repository ${network}`)

    beforeAll(() => {
      for (const network of ['ask', 'allow']) {
        const result = spawnSync('git', ['init', '-q', repository(network)], { env: GIT_ENV, encoding: 'utf8' })
        expect(result.status, result.stderr).toBe(0)
        writeFileSync(join(repository(network), 'file.txt'), 'one\n')
      }
    })

    it.each(['ask', 'allow'] as const)('%s: a command cannot change .git/config or add a hook', async (network) => {
      const config = readFileSync(join(repository(network), '.git', 'config'), 'utf8')
      const changeConfig = await sandboxed(network, dshArguments(repository(network)), ['sh', '-c', 'cd "$1" && printf "[core]\\n\\tfsmonitor = true\\n" >> .git/config', 'sh', repository(network)], GIT_ENV)
      expect(changeConfig.status).not.toBe(0)
      expect(changeConfig.stderr).toContain('Read-only file system')
      expect(readFileSync(join(repository(network), '.git', 'config'), 'utf8')).toBe(config)
      // The same file in dsh's own sandbox, to show that it is the script that keeps it read-only.
      const unprotected = await plain(dshArguments(repository(network)), ['sh', '-c', 'cd "$1" && touch .git/config', 'sh', repository(network)], GIT_ENV)
      expect(unprotected.status).toBe(0)
      const addHook = await sandboxed(network, dshArguments(repository(network)), ['sh', '-c', 'cd "$1" && echo "#!/bin/sh" > .git/hooks/post-commit', 'sh', repository(network)], GIT_ENV)
      expect(addHook.status).not.toBe(0)
      expect(addHook.stderr).toContain('Read-only file system')
      expect(existsSync(join(repository(network), '.git', 'hooks', 'post-commit'))).toBe(false)
    })

    it.each(['ask', 'allow'] as const)('%s: a command can still add and commit', async (network) => {
      const commit = await sandboxed(network, dshArguments(repository(network)), ['sh', '-c', 'cd "$1" && git add file.txt && git commit -q -m "From the sandbox"', 'sh', repository(network)], GIT_ENV)
      expect(commit).toEqual({ status: 0, stdout: '', stderr: '' })
      const log = spawnSync('git', ['-C', repository(network), 'log', '--format=%s'], { env: GIT_ENV, encoding: 'utf8' })
      expect(log.stdout).toBe('From the sandbox\n')
    })

    it('keeps an existing .vscode read-only, and creates none of the protected files where they are missing', async () => {
      const project = repository('ask')
      mkdirSync(join(project, '.vscode'))
      writeFileSync(join(project, '.vscode', 'settings.json'), '{}\n')
      const write = await sandboxed('ask', dshArguments(project), ['sh', '-c', 'echo "{\\"x\\": 1}" > "$1/.vscode/settings.json"', 'sh', project])
      expect(write.status).not.toBe(0)
      expect(write.stderr).toContain('Read-only file system')
      expect(readFileSync(join(project, '.vscode', 'settings.json'), 'utf8')).toBe('{}\n')
      expect(await sandboxed('ask', dshArguments(project), ['true'])).toEqual({ status: 0, stdout: '', stderr: '' })
      for (const missing of ['.envrc', '.devcontainer', join('.git', 'modules')]) expect(existsSync(join(project, missing)), missing).toBe(false)
    })
  })

  it('ask: a connection to a port on this computer fails', async () => {
    const result = await sandboxed('ask', dshArguments(project()), [...CONNECT, String(port)])
    expect(result.status).toBe(3)
    expect(result.stdout).not.toContain('connected')
  })

  it('allow: the same connection works, as it does in dsh\'s own sandbox, so the test above can tell the two apart', async () => {
    expect(await plain(dshArguments(project()), [...CONNECT, String(port)])).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
    expect(await sandboxed('allow', dshArguments(project()), [...CONNECT, String(port)])).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
  })

  it('hides both even when the project folder holds them, because its own mounts come after dsh\'s', async () => {
    // A session on a folder that contains Fieldbook's home. Commands could then change Fieldbook's own files, the
    // script included, so checkSessionFolder refuses such a folder; this is only the script's part.
    const result = await sandboxed('ask', dshArguments(root), ['sh', '-c', 'wc -c < "$1"; ls -A "$2"; echo ok > "$3/written"', 'sh', credentialsFile(), runDir(), root])
    expect(result).toEqual({ status: 0, stdout: '0\n', stderr: '' })
    expect(readFileSync(join(root, 'written'), 'utf8')).toBe('ok\n')
  })
})
