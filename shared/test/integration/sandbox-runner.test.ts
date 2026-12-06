// The sandbox script under the real bwrap, called the way dsh calls its runner. It runs only where bwrap can make
// its namespaces (not on stock Ubuntu 24.04 without the AppArmor profile, for example), and is skipped elsewhere.
// Nothing here changes the system: it reads, writes in its own folder, and connects to a port it opens itself.
import { spawn, spawnSync } from 'node:child_process'
import type { StdioOptions } from 'node:child_process'
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'
import { socketsFileText } from '../../src/agent/install.ts'
import { FOLDER_LINE, sandboxFolders, sandboxRunnerCommand } from '../../src/sandbox-runner.ts'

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
// Sockets of services in /run that run what they are asked to, or reach other machines: none may be in reach.
const SERVICE_SOCKETS = [
  '/run/docker.sock',
  '/run/containerd/containerd.sock',
  '/run/podman/podman.sock',
  '/run/snapd.socket',
  '/run/snapd-snap.socket',
  '/run/dbus/system_bus_socket',
  '/run/libvirt/libvirt-sock',
  '/run/libvirt/libvirt-sock-ro',
  '/run/tailscale/tailscaled.sock',
  '/run/systemd/private',
]
// The Outcrop test server, when the tests are given it (FIELDBOOK_TEST_SERVER, test/README.md): a server on this
// computer, for a fetch from inside.
const TEST_SERVER = process.env['FIELDBOOK_TEST_SERVER']
// The variables the script removes: the desktop's and the agents' sockets, and a certificate authority of the
// person's that Node in a command would otherwise trust (dsh is given Fieldbook's own, for the server alone).
const VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO', 'NODE_EXTRA_CA_CERTS']

/** Wait for a file to appear, for at most ten seconds. */
async function appears(path: string): Promise<void> {
  for (let waited = 0; !existsSync(path); waited += 20) {
    if (waited > 10_000) throw new Error(`${path} did not appear`)
    await sleep(20)
  }
}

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
 * system's temporary folder, so that a relative path in a command never means a file of this repository. `extra` is
 * a file descriptor of this process to give it as its descriptor 7, as dsh gives some programs a control channel.
 */
/**
 * Run a program, with `extra` on descriptor 7 as dsh gives it, and with `stray` two more descriptors that the program
 * is given without meaning to: pipes on 9 and on 12, as whatever started dsh may leave open without close-on-exec.
 */
function run(program: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, extra?: number, stray = false): Promise<Run> {
  return new Promise((resolve, reject) => {
    const stdio: StdioOptions = ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', extra ?? 'ignore', ...(stray ? (['ignore', 'pipe', 'ignore', 'ignore', 'pipe'] as const) : [])]
    const child = spawn(program, args, { stdio, env, cwd: tmpdir() })
    if (child.stdout === null || child.stderr === null) throw new Error('spawn gave no pipes')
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
  // Sockets of services outside /run and /tmp, each with a server of the test's own: one found on this computer
  // (install.json's extraSockets) and Docker Desktop's in a home folder. Short paths: a socket's must fit in 108 bytes.
  const sockets: Server[] = []
  const foundSocket = (): string => join(root, 'svc.sock')
  const homeFolder = (): string => join(root, 'h')
  const dockerSocket = (): string => join(homeFolder(), '.docker', 'run', 'docker.sock')
  // ssh's shared connection and gpg's agent, in the home: hidden by the rule for those folders, not by a list.
  const sshSocket = (): string => join(homeFolder(), '.ssh', 'cm-you@host:22')
  const sshDeeper = (): string => join(homeFolder(), '.ssh', 'cm', 'abc')
  const gpgSocket = (): string => join(homeFolder(), '.gnupg', 'S.gpg-agent')
  // And those whose names, or their folders', begin with a dot.
  const dotted = (): string[] => [join(homeFolder(), '.ssh', '.m2'), join(homeFolder(), '.ssh', 'cm', '.m4'), join(homeFolder(), '.ssh', '.cm', 'm5'), join(homeFolder(), '.gnupg', '.x')]
  // Fieldbook's home as setup lays it out (in one folder, as with FIELDBOOK_HOME), and a project folder beside it.
  let paths: FieldbookPaths
  const project = (): string => join(root, 'my project')
  // What each of Fieldbook's folders holds here: a file with a secret in each, and Node's and dsh's copies.
  const TOKEN = 'lls_TESTTEST_0123456789'
  const NODE_FILE = (): string => join(paths.nodeDir('24.0.0'), 'bin', 'node')
  const DSH_FILE = (): string => join(paths.dshDir('0.2.2-rc.5'), 'package.json')

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-sandbox-'))
    paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fieldbook') })
    const files: [string, string][] = [
      [paths.credentialsFile, `version: 1\nrefs:\n  OUTCROP_API_KEY: ${TOKEN}\n`],
      [paths.agentJson, '{"url":"http://127.0.0.1:1/?token=TESTTEST"}\n'],
      [paths.configJson, '{"server":{"url":"http://YOUR-SERVER.local"}}\n'],
      [paths.agentLog, 'a log\n'],
      [join(paths.cacheDir, 'download'), 'a download\n'],
      [NODE_FILE(), 'Node as nodejs.org publishes it\n'],
      [DSH_FILE(), '{"name":"dsh"}\n'],
      [join(root, 'empty'), ''],
    ]
    for (const [file, text] of files) {
      mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(file, text, { mode: 0o600 })
    }
    mkdirSync(project())
    for (const path of [dockerSocket(), sshSocket(), sshDeeper(), gpgSocket(), ...dotted()]) mkdirSync(dirname(path), { recursive: true })
    for (const path of [foundSocket(), dockerSocket(), sshSocket(), sshDeeper(), gpgSocket(), ...dotted()]) {
      const listening = createServer((socket) => socket.end())
      sockets.push(listening)
      await new Promise<void>((resolve) => listening.listen(path, resolve))
    }
    // A port on this computer's loopback to try to reach from inside: nothing outside this test is contacted.
    server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    port = typeof address === 'object' && address !== null ? address.port : 0
  })

  afterAll(async () => {
    await new Promise((resolve) => (server === undefined ? resolve(undefined) : server.close(resolve)))
    await Promise.all(sockets.map((listening) => new Promise((resolve) => listening.close(resolve))))
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  /** A command in dsh's sandbox through the script, as dsh runs it: its runnerCommand, then bwrap's arguments. */
  function sandboxed(network: 'ask' | 'allow', dsh: readonly string[], command: readonly string[], env?: NodeJS.ProcessEnv, extra?: number, stray = false): Promise<Run> {
    const [shell = '', ...rest] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...sandboxFolders(paths), home: homeFolder(), extraSockets: [foundSocket()], network })
    return run(shell, [...rest, ...dsh, '--', ...command], env, extra, stray)
  }

  /** The same command in dsh's own sandbox, without the script: what the script is there to change. */
  function plain(dsh: readonly string[], command: readonly string[], env?: NodeJS.ProcessEnv, stray = false): Promise<Run> {
    return run(String(BWRAP), [...dsh, '--', ...command], env, undefined, stray)
  }

  /** Connect to the test's port from inside, with this same Node; print "connected" or the error's code. */
  const CONNECT = [
    process.execPath,
    '-e',
    "const s = require('net').connect(Number(process.argv[1]), '127.0.0.1'); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })",
  ]

  /** Print each file that a command can read, with what it holds. */
  const READ_ALL = ['sh', '-c', 'for f do if [ -e "$f" ]; then echo "$f: $(cat "$f")"; fi; done', 'sh']
  const secrets = (): string[] => [paths.credentialsFile, paths.agentJson, paths.configJson, paths.agentLog, join(paths.cacheDir, 'download')]

  it.each(['ask', 'allow'] as const)("%s: none of Fieldbook's files is there, where dsh's own sandbox shows them all, the token too", async (network) => {
    const unhidden = await plain(dshArguments(project()), [...READ_ALL, ...secrets()])
    expect(unhidden.stdout).toContain(TOKEN)
    for (const file of secrets()) expect(unhidden.stdout).toContain(`${file}: `)
    expect(await sandboxed(network, dshArguments(project()), [...READ_ALL, ...secrets()])).toEqual({ status: 0, stdout: '', stderr: '' })
  })

  it.each(['ask', 'allow'] as const)("%s: Fieldbook's folders are empty but for its copies of Node and dsh, which commands can read and not change", async (network) => {
    const { dataDir, configDir, stateDir, cacheDir } = paths
    const look = [
      'sh',
      '-c',
      'for d in "$1" "$2" "$3" "$4" "$1/node" "$1/dsh"; do echo "[$d]"; ls -A "$d"; done; cat "$5" "$6"; echo changed >> "$5"',
      'sh',
      dataDir,
      configDir,
      stateDir,
      cacheDir,
      NODE_FILE(),
      DSH_FILE(),
    ]
    const result = await sandboxed(network, dshArguments(project()), look)
    expect(result.stdout).toBe(
      `[${dataDir}]\ndsh\nnode\n[${configDir}]\n[${stateDir}]\n[${cacheDir}]\n[${dataDir}/node]\n24.0.0\n[${dataDir}/dsh]\n0.2.2-rc.5\nNode as nodejs.org publishes it\n{"name":"dsh"}\n`,
    )
    expect(result.stderr).toContain('Read-only file system')
    expect(readFileSync(NODE_FILE(), 'utf8')).toBe('Node as nodejs.org publishes it\n')
  })

  it("ask: a credentials file the host puts in place while a command runs does not show, as it did with the file alone mounted empty", async () => {
    // The host replaces the file by renaming a new one over it, as Fieldbook and dsh write it. A file mounted alone
    // comes loose, and the command sees the new one; under an empty folder there is nothing to come loose.
    const ready = join(project(), 'ready')
    const go = join(project(), 'go')
    const replace = (): void => {
      writeFileSync(`${paths.credentialsFile}.new`, `version: 1\nrefs:\n  OUTCROP_API_KEY: ${TOKEN}\n`, { mode: 0o600 })
      renameSync(`${paths.credentialsFile}.new`, paths.credentialsFile)
      writeFileSync(go, '')
    }
    const wait = ['sh', '-c', 'cd "$1" && touch ready; i=0; while [ ! -e go ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done; cat "$2"', 'sh', project(), paths.credentialsFile]
    for (const [how, start] of [
      ['the script', () => sandboxed('ask', dshArguments(project()), wait)],
      ['the file alone', () => run(String(BWRAP), [...dshArguments(project()), '--ro-bind', join(root, 'empty'), paths.credentialsFile, '--', ...wait])],
    ] as const) {
      const running = start()
      await appears(ready)
      replace()
      const result = await running
      rmSync(ready)
      rmSync(go)
      if (how === 'the script') {
        expect(result.stdout, how).toBe('')
        expect(result.stderr, how).toContain('No such file or directory')
      } else {
        expect(result.stdout, how).toContain(TOKEN)
      }
    }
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

  it.each(['ask', 'allow'] as const)("%s: the desktop's and the agents' variables are not there, nor NODE_EXTRA_CA_CERTS", async (network) => {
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

  it("ask: /run is empty but for NixOS's and Guix's program folders: no user session, no service sockets, no name resolver", async () => {
    const userRun = `/run/user/${userInfo().uid}`
    if (existsSync(userRun)) expect((await plain(dshArguments(project()), ['test', '-e', userRun])).status).toBe(0)
    // Those of them this computer has (none but on NixOS and Guix System), as folders, read-only.
    const programs = ['current-system', 'opengl-driver', 'setuid-programs', 'wrappers'].filter((name) => existsSync(join('/run', name)))
    expect(await sandboxed('ask', dshArguments(project()), ['sh', '-c', 'ls -A /run'])).toEqual({ status: 0, stdout: programs.map((name) => `${name}\n`).join(''), stderr: '' })
    for (const socket of [...SERVICE_SOCKETS, `${userRun}/bus`, '/run/systemd/resolve/io.systemd.Resolve']) {
      expect(await sandboxed('ask', dshArguments(project()), ['sh', '-c', 'test -e "$0" && echo present || echo absent', socket]), socket).toEqual({ status: 0, stdout: 'absent\n', stderr: '' })
    }
    // Without the network or the resolver's socket a name cannot be looked up, so this asks nothing of anyone.
    expect(await sandboxed('ask', dshArguments(project()), ['getent', 'hosts', 'example.com'])).toEqual({ status: 2, stdout: '', stderr: '' })
  })

  it('allow: /run is empty too, but for what looking up a name takes and the program folders: no user session, no service', async () => {
    const userRun = `/run/user/${userInfo().uid}`
    const resolvConf = realpathSync('/etc/resolv.conf')
    // What this computer has of what the script keeps, by its first name in /run.
    const kept = new Set(
      ['/run/current-system', '/run/opengl-driver', '/run/setuid-programs', '/run/wrappers', '/run/systemd/resolve', '/run/avahi-daemon/socket', ...(resolvConf.startsWith('/run/') ? [resolvConf] : [])]
        .filter((path) => existsSync(path))
        .map((path) => path.split('/')[2]),
    )
    const listed = await sandboxed('allow', dshArguments(project()), ['sh', '-c', 'ls -A /run'])
    expect(listed).toEqual({ status: 0, stdout: [...kept].sort().map((name) => `${name}\n`).join(''), stderr: '' })
    if (existsSync('/run/systemd/resolve')) expect((await sandboxed('allow', dshArguments(project()), ['ls', '-A', '/run/systemd'])).stdout).toBe('resolve\n')
    for (const socket of [...SERVICE_SOCKETS, `${userRun}/bus`, `${userRun}/systemd/private`]) {
      expect(await sandboxed('allow', dshArguments(project()), ['sh', '-c', 'test -e "$0" && echo present || echo absent', socket]), socket).toEqual({ status: 0, stdout: 'absent\n', stderr: '' })
    }
  })

  it.skipIf(!/^nameserver 127\.0\.0\.53$/m.test(readFileSync('/etc/resolv.conf', 'utf8')))(
    "allow: a name is looked up through the system's resolver (systemd-resolved's stub here, which answers localhost itself)",
    async () => {
      // dns.resolve4 asks the name server /etc/resolv.conf names, as a program does that brings its own resolver.
      const lookup = [process.execPath, '-e', "require('dns').resolve4('localhost', (e, a) => console.log(e ? e.code : a.join(',')))"]
      expect(await sandboxed('allow', dshArguments(project()), lookup)).toEqual({ status: 0, stdout: '127.0.0.1\n', stderr: '' })
      expect((await sandboxed('ask', dshArguments(project()), lookup)).stdout).not.toBe('127.0.0.1\n')
    },
  )

  it.skipIf(TEST_SERVER === undefined)('allow: an HTTP request to a server on this computer works, and with ask it does not', async () => {
    const fetchHealth = [process.execPath, '-e', 'fetch(process.argv[1]).then((r) => console.log(r.status), (e) => console.log(e.cause?.code ?? e.message))', `${TEST_SERVER}/health`]
    expect(await sandboxed('allow', dshArguments(project()), fetchHealth)).toEqual({ status: 0, stdout: '200\n', stderr: '' })
    expect((await sandboxed('ask', dshArguments(project()), fetchHealth)).stdout).not.toBe('200\n')
  })

  it.skipIf(SYSTEMD_RUN === undefined || !isSocket(`/run/user/${userInfo().uid}/systemd/private`))(
    'neither setting lets a command ask the user\'s systemd to run something outside the sandbox',
    async () => {
      for (const network of ['ask', 'allow'] as const) {
        const result = await sandboxed(network, dshArguments(project()), [String(SYSTEMD_RUN), '--user', '--wait', '--pipe', '--quiet', 'true'])
        expect(result, network).toEqual({ status: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory\n' })
      }
    },
  )

  it.each(['ask', 'allow'] as const)("%s: tmux's server, whose socket is in a folder of /tmp, is out of reach, even with $TMUX naming it", async (network) => {
    // A server where tmux puts its own (/tmp/tmux-UID/default), made by the test in a folder of its own in /tmp, which
    // dsh's read-only mode leaves in reach.
    const folder = mkdtempSync('/tmp/fieldbook-tmux-')
    const socket = join(folder, 'default')
    const listening = createServer((connection) => connection.end())
    await new Promise<void>((resolve) => listening.listen(socket, resolve))
    try {
      const env = { ...process.env, TMUX: `${socket},1234,0` }
      const reach = [process.execPath, '-e', "const s = require('net').connect(process.env.TMUX.split(',')[0]); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })"]
      expect(await plain(dshArguments(), reach, env)).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
      for (const dsh of [dshArguments(), dshArguments(project())]) expect(await sandboxed(network, dsh, reach, env)).toEqual({ status: 3, stdout: 'ENOENT\n', stderr: '' })
    } finally {
      await new Promise((resolve) => listening.close(resolve))
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it("keeps abstract sockets, X11's and a session bus's way, out of reach with ask, and in reach with allow, as its words say", async () => {
    // An abstract socket has no file to hide: only a network namespace of its own keeps a command from it. X11 listens
    // on one (@/tmp/.X11-unix/X0) as well as on its file, and a session bus may (unix:abstract=). This one is the test's.
    const name = `fieldbook-test-abstract-${process.pid}`
    const listening = createServer((connection) => connection.end())
    await new Promise<void>((resolve) => listening.listen(`\0${name}`, resolve))
    try {
      const reach = [process.execPath, '-e', "const s = require('net').connect('\\0' + process.argv[1]); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })", name]
      expect(await plain(dshArguments(project()), reach)).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
      expect(await sandboxed('ask', dshArguments(project()), reach)).toEqual({ status: 3, stdout: 'ECONNREFUSED\n', stderr: '' })
      // Allowed keeps the network, and with it this: the cost "Allowed" names (config.ts, and the script's own words).
      expect(await sandboxed('allow', dshArguments(project()), reach)).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
    } finally {
      await new Promise((resolve) => listening.close(resolve))
    }
  })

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
    function git(args: readonly string[]): string {
      const result = spawnSync('git', args, { env: GIT_ENV, encoding: 'utf8', cwd: tmpdir() })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout
    }
    /** A repository with one commit and a change not yet staged, made outside the sandbox. */
    function repository(name: string): string {
      const path = join(root, `repository ${name}`)
      git(['init', '-q', path])
      writeFileSync(join(path, 'file.txt'), 'one\n')
      git(['-C', path, 'add', 'file.txt'])
      git(['-C', path, 'commit', '-q', '-m', 'First'])
      writeFileSync(join(path, 'file.txt'), 'two\n')
      return path
    }
    /** A command in the repository, in the sandbox. */
    const inside = (network: 'ask' | 'allow', project: string, script: string): Promise<Run> =>
      sandboxed(network, dshArguments(project), ['sh', '-c', `cd "$1" && ${script}`, 'sh', project], GIT_ENV)

    it.each(['ask', 'allow'] as const)('%s: git commands that only read work: status, diff, log, show', async (network) => {
      const project = repository(`reading ${network}`)
      const read = await inside(network, project, 'git status --short && git diff --stat && git log --format=%s && git show --format=%s --stat HEAD')
      expect(read.stderr).toBe('')
      expect(read.status).toBe(0)
      expect(read.stdout).toContain(' M file.txt\n')
      expect(read.stdout).toContain(' file.txt | 2 +-\n')
      expect(read.stdout).toContain('First\n')
    })

    it.each(['ask', 'allow'] as const)('%s: a commit, a new branch and a stash fail with a read-only error, and change nothing', async (network) => {
      const project = repository(`writing ${network}`)
      for (const command of ['git commit -q -am Second', 'git checkout -q -b other', 'git add file.txt']) {
        const result = await inside(network, project, command)
        expect(result.status, command).not.toBe(0)
        expect(result.stderr, command).toContain('Read-only file system')
      }
      // git stash fails without a word on a read-only repository (git 2.43).
      expect((await inside(network, project, 'git stash')).status).not.toBe(0)
      expect(git(['-C', project, 'log', '--format=%s'])).toBe('First\n')
      expect(git(['-C', project, 'branch', '--format=%(refname:short)']).trim().split('\n')).toHaveLength(1)
      expect(git(['-C', project, 'stash', 'list'])).toBe('')
      expect(readFileSync(join(project, 'file.txt'), 'utf8')).toBe('two\n')
    })

    it.each(['ask', 'allow'] as const)('%s: a command can neither change .git/config, add a hook, nor point git elsewhere with .git/commondir', async (network) => {
      const project = repository(`settings ${network}`)
      const config = readFileSync(join(project, '.git', 'config'), 'utf8')
      for (const command of ['printf "[fieldbook]\\n\\tchanged = yes\\n" >> .git/config', 'echo "#!/bin/sh" > .git/hooks/post-commit', 'echo ../elsewhere > .git/commondir']) {
        const result = await inside(network, project, command)
        expect(result.status, command).not.toBe(0)
        expect(result.stderr, command).toContain('Read-only file system')
      }
      expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe(config)
      expect(existsSync(join(project, '.git', 'hooks', 'post-commit'))).toBe(false)
      expect(existsSync(join(project, '.git', 'commondir'))).toBe(false)
      // The same in dsh's own sandbox, to show that it is the script that keeps .git read-only.
      const unprotected = await plain(dshArguments(project), ['sh', '-c', 'cd "$1" && touch .git/config', 'sh', project], GIT_ENV)
      expect(unprotected.status).toBe(0)
    })

    it.each(['ask', 'allow'] as const)('%s: nor move .git aside to put a copy it can change in its place', async (network) => {
      const project = repository(`moved ${network}`)
      const moved = await inside(network, project, 'mv .git .git.moved')
      expect(moved.status).not.toBe(0)
      expect(moved.stderr).toContain('Device or resource busy')
      const removed = await inside(network, project, 'cp -a .git .git.copy && rm -rf .git')
      expect(removed.status).not.toBe(0)
      expect(git(['-C', project, 'log', '--format=%s'])).toBe('First\n')
      expect(existsSync(join(project, '.git.moved'))).toBe(false)
      // In dsh's own sandbox the same move works.
      expect((await plain(dshArguments(project), ['sh', '-c', 'cd "$1" && mv .git .git.moved && mv .git.moved .git', 'sh', project])).status).toBe(0)
    })

    it('keeps .git read-only while the host replaces .git/config, as git itself does, under a command that is running', async () => {
      // A file mounted alone is the file the host had: once the host puts another in its place, a command that is
      // running sees the new one, writable. The script mounts the whole folder, which stays mounted.
      const project = repository('replaced')
      const ready = join(project, 'ready')
      const go = join(project, 'go')
      const replace = (): void => {
        const config = join(project, '.git', 'config')
        writeFileSync(`${config}.lock`, readFileSync(config, 'utf8'))
        renameSync(`${config}.lock`, config)
        writeFileSync(go, '')
      }
      const wait = 'touch ready; i=0; while [ ! -e go ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done; printf "[fieldbook]\\n\\tchanged = yes\\n" >> .git/config'
      const running = inside('ask', project, wait)
      await appears(ready)
      replace()
      const result = await running
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('Read-only file system')
      expect(readFileSync(join(project, '.git', 'config'), 'utf8')).not.toContain('changed = yes')
      // The file alone, mounted the way the script used to: the same replacement gives the command the file.
      rmSync(ready)
      rmSync(go)
      const config = join(project, '.git', 'config')
      const alone = run(String(BWRAP), [...dshArguments(project), '--ro-bind', config, config, '--', 'sh', '-c', `cd "$1" && ${wait}`, 'sh', project], GIT_ENV)
      await appears(ready)
      replace()
      expect((await alone).status).toBe(0)
      expect(readFileSync(config, 'utf8')).toContain('changed = yes')
    })

    it.each(['ask', 'allow'] as const)("%s: a worktree's .git file is read-only too, and git still reads the worktree", async (network) => {
      const main = repository(`main ${network}`)
      const worktree = join(root, `worktree ${network}`)
      git(['-C', main, 'worktree', 'add', '-q', '--detach', worktree])
      expect(lstatSync(join(worktree, '.git')).isFile()).toBe(true)
      const gitFile = readFileSync(join(worktree, '.git'), 'utf8')
      const status = await inside(network, worktree, 'git status --short && git log --format=%s')
      expect(status).toEqual({ status: 0, stdout: 'First\n', stderr: '' })
      const changed = await inside(network, worktree, 'echo "gitdir: /elsewhere" > .git')
      expect(changed.stderr).toContain('Read-only file system')
      expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe(gitFile)
    })
  })

  it.each(['ask', 'allow'] as const)("%s: keeps VS Code's, direnv's, the dev containers' and husky's files read-only, and creates none that is missing", async (network) => {
    const project = join(root, `editors ${network}`)
    mkdirSync(project)
    // Six, the most the script keeps: a seventh would stop every command (see the unit tests).
    const files = ['.vscode/settings.json', '.envrc', '.devcontainer/devcontainer.json', '.devcontainer.json', '.husky/pre-commit', '.team.code-workspace']
    for (const file of files) {
      mkdirSync(join(project, file, '..'), { recursive: true })
      writeFileSync(join(project, file), 'as it was\n')
    }
    for (const file of files) {
      const write = await sandboxed(network, dshArguments(project), ['sh', '-c', 'echo changed > "$1"', 'sh', join(project, file)])
      expect(write.status, file).not.toBe(0)
      expect(write.stderr, file).toContain('Read-only file system')
      expect(readFileSync(join(project, file), 'utf8'), file).toBe('as it was\n')
    }
    // Everything else in the folder stays writable.
    expect(await sandboxed(network, dshArguments(project), ['sh', '-c', 'echo new > "$1/notes.txt" && cat "$1/notes.txt"', 'sh', project])).toEqual({ status: 0, stdout: 'new\n', stderr: '' })
    const empty = join(root, `nothing to keep ${network}`)
    mkdirSync(empty)
    expect(await sandboxed(network, dshArguments(empty), ['true'])).toEqual({ status: 0, stdout: '', stderr: '' })
    expect(readdirSync(empty)).toEqual([])
  })

  it.each(['ask', 'allow'] as const)('%s: a link a command leaves at a protected name shows none of what the sandbox hides', async (network) => {
    // A command could leave these for the next one: links that lead from the project to /run and to Fieldbook's
    // home. Mounted as paths, they would show the user's services and the token to every command after.
    const project = join(root, `links ${network}`)
    mkdirSync(project)
    const up = relative(project, '/')
    symlinkSync(join(up, 'run'), join(project, '.devcontainer'))
    symlinkSync(relative(project, paths.dataDir), join(project, '.vscode'))
    symlinkSync(join(up, 'tmp'), join(project, '.husky'))
    const userRun = `/run/user/${userInfo().uid}`
    const look = [
      'sh',
      '-c',
      'cd "$1" && test -L .devcontainer && test -L .vscode && ! test -e .vscode/dsh-home && ls -A .vscode && ls -A "$2" 2>/dev/null; ls -A .husky',
      'sh',
      project,
      userRun,
    ]
    expect(await sandboxed(network, dshArguments(project), look)).toEqual({ status: 0, stdout: 'dsh\nnode\n', stderr: '' })
    for (const link of ['.devcontainer', '.vscode', '.husky']) expect(lstatSync(join(project, link)).isSymbolicLink(), link).toBe(true)
  })

  it.each(['ask', 'allow'] as const)("%s: the command gets none of the script's descriptors, and keeps dsh's on 7", async (network) => {
    const project = join(root, `descriptors ${network}`)
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.vscode'))
    // ls is a process of its own, so what it lists are the descriptors of the shell, the command.
    const list = ['sh', '-c', 'ls /proc/$$/fd']
    expect(await sandboxed(network, dshArguments(project), list)).toEqual({ status: 0, stdout: '0\n1\n2\n', stderr: '' })
    const channel = join(root, `channel ${network}`)
    writeFileSync(channel, '')
    const fd = openSync(channel, 'r')
    try {
      expect(await sandboxed(network, dshArguments(project), list, process.env, fd)).toEqual({ status: 0, stdout: '0\n1\n2\n7\n', stderr: '' })
      expect(await sandboxed(network, dshArguments(project), ['sh', '-c', 'readlink /proc/$$/fd/7'], process.env, fd)).toEqual({ status: 0, stdout: `${channel}\n`, stderr: '' })
      // Descriptors the script is given without meaning to, on 9 (which sh closes) and 12 (which bash closes): none
      // reaches the command, with dsh's 7 or without it. That they are there outside, the plain bwrap shows.
      expect((await plain(dshArguments(project), list, process.env, true)).stdout.split('\n')).toEqual(expect.arrayContaining(['9', '12']))
      expect(await sandboxed(network, dshArguments(project), list, process.env, fd, true)).toEqual({ status: 0, stdout: '0\n1\n2\n7\n', stderr: '' })
      expect(await sandboxed(network, dshArguments(project), list, process.env, undefined, true)).toEqual({ status: 0, stdout: '0\n1\n2\n', stderr: '' })
    } finally {
      closeSync(fd)
    }
  })

  it.each(['ask', 'allow'] as const)("%s: the sockets of services outside /run and /tmp are /dev/null, where dsh's own sandbox reaches them", async (network) => {
    const reach = [process.execPath, '-e', "const s = require('net').connect(process.argv[1]); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })"]
    for (const socket of [foundSocket(), dockerSocket(), sshSocket(), sshDeeper(), gpgSocket(), ...dotted()]) {
      expect(await plain(dshArguments(project()), [...reach, socket]), socket).toEqual({ status: 0, stdout: 'connected\n', stderr: '' })
      // A socket in a folder of ~/.ssh, or in ~/.gnupg: the folder is empty in the sandbox. Any other: /dev/null.
      const inSshFolder = dirname(dirname(socket)) === join(homeFolder(), '.ssh') || dirname(socket) === join(homeFolder(), '.gnupg')
      expect(await sandboxed(network, dshArguments(project()), [...reach, socket]), socket).toEqual({ status: 3, stdout: inSshFolder ? 'ENOENT\n' : 'ECONNREFUSED\n', stderr: '' })
      const shape = inSshFolder ? '! test -e "$1"' : 'test -c "$1" && ! test -S "$1"'
      expect(await sandboxed(network, dshArguments(project()), ['sh', '-c', shape, 'sh', socket]), socket).toEqual({ status: 0, stdout: '', stderr: '' })
    }
    // The built-in ones this computer has (here, the Guix daemon's), without connecting to them.
    for (const socket of ['/var/snap/lxd/common/lxd/unix.socket', '/var/lib/incus/unix.socket', '/var/guix/daemon-socket/socket', '/nix/var/nix/daemon-socket/socket'].filter(isSocket)) {
      expect(await sandboxed(network, dshArguments(project()), ['sh', '-c', 'test -S "$0" && echo present || echo absent', socket]), socket).toEqual({ status: 0, stdout: 'absent\n', stderr: '' })
    }
  })

  it("ask: a socket made, while a command runs, in a folder of ~/.ssh that held one when it started is hidden too", async () => {
    const later = join(homeFolder(), '.ssh', 'cm', 'later')
    const script = "sleep 1; node -e \"const s = require('net').connect(process.argv[1]); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code) })\" \"$1\""
    const running = sandboxed('ask', dshArguments(project()), ['sh', '-c', script.replace('node', process.execPath), 'sh', later])
    await new Promise((resolve) => setTimeout(resolve, 300))
    const listening = createServer((socket) => socket.end())
    sockets.push(listening)
    await new Promise<void>((resolve) => listening.listen(later, resolve))
    expect((await running).stdout).toBe('ENOENT\n')
  })

  it("runs commands, Fieldbook's folders hidden, where FIELDBOOK_HOME is reached through a link", async () => {
    const link = join(root, 'linked-fb')
    symlinkSync(join(root, 'fieldbook'), link)
    const linked = fieldbookPaths({ FIELDBOOK_HOME: link })
    const [shell = '', ...rest] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...sandboxFolders(linked), home: homeFolder(), network: 'ask' })
    const result = await run(shell, [...rest, ...dshArguments(project()), '--', ...READ_ALL, join(link, 'data', 'dsh-home', '.credentials.yaml'), paths.credentialsFile])
    expect(result).toEqual({ status: 0, stdout: '', stderr: '' })
  })

  it("hides the sockets in the list the script reads when each command starts, as the list is then, and runs nothing without it", async () => {
    const list = join(root, 'hidden-sockets')
    const [shell = '', ...rest] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...sandboxFolders(paths), home: homeFolder(), socketsFile: list, network: 'ask' })
    const reach = [process.execPath, '-e', "const s = require('net').connect(process.argv[1]); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => { console.log(e.code) })"]
    const tryIt = (): Promise<Run> => run(shell, [...rest, ...dshArguments(project()), '--', ...reach, foundSocket()])
    // Not in the list (nor the script): reached. Then added to the list, with the script as it was: hidden.
    writeFileSync(list, '', { mode: 0o600 })
    expect((await tryIt()).stdout).toBe('connected\n')
    writeFileSync(list, `/nowhere/gone.sock\n${foundSocket()}`, { mode: 0o600 })
    expect((await tryIt()).stdout).toBe('ECONNREFUSED\n')
    // Without the list as a plain file it can read, no command runs: missing, a link, or unreadable.
    const refused = { status: 126, stdout: '', stderr: 'fieldbook-sandbox: the list of sockets to hide from commands is missing or cannot be read, so the command was not run: run fieldbook doctor\n' }
    rmSync(list)
    expect(await tryIt()).toEqual(refused)
    writeFileSync(join(root, 'elsewhere-list'), `${foundSocket()}\n`)
    symlinkSync(join(root, 'elsewhere-list'), list)
    expect(await tryIt()).toEqual(refused)
    rmSync(list)
    writeFileSync(list, `${foundSocket()}\n`, { mode: 0o600 })
    chmodSync(list, 0o000)
    if (process.getuid?.() !== 0) expect(await tryIt()).toEqual(refused)
    rmSync(list)
  })

  describe('a long list of sockets', () => {
    /** Listen on `count` sockets, each in a folder of its own in `folder`; they close with the others after the tests. */
    const make = async (folder: string, count: number): Promise<string[]> => {
      const made: string[] = []
      for (let i = 0; i < count; i += 1) {
        const socket = join(folder, String(i), 's')
        mkdirSync(dirname(socket), { recursive: true })
        const listening = createServer((connection) => connection.end())
        sockets.push(listening)
        await new Promise<void>((resolve) => listening.listen(socket, resolve))
        made.push(socket)
      }
      return made
    }
    const reach = [process.execPath, '-e', "for (const p of process.argv.slice(1)) { const s = require('net').connect(p); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => console.log(e.code)) }"]
    /** The script reading `list`, with `home` as the home folder; a command run in `projectFolder`. */
    const withList = (list: string, home = homeFolder()) => {
      const [shell = '', ...rest] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...sandboxFolders(paths), home, socketsFile: list, network: 'ask' })
      return (projectFolder: string, command: readonly string[]): Promise<Run> => run(shell, [...rest, ...dshArguments(projectFolder), '--', ...command])
    }
    /** A list naming `folder` to hide whole, with its sockets, as socketsFileText writes one. */
    const listOf = (name: string, made: readonly string[], folder: string): string => {
      const list = join(root, name)
      writeFileSync(list, [...made, `${FOLDER_LINE}${folder}`].map((line) => `${line}\n`).join(''), { mode: 0o600 })
      return list
    }

    it('is hidden folder by folder: one by one, 3,100 sockets would pass the 9,000 arguments bwrap takes', async () => {
      const many = join(root, 'many')
      const lots = await make(many, 3100)
      writeFileSync(join(many, 'note'), 'a file beside the sockets\n')
      const list = join(root, 'long-list')
      writeFileSync(list, socketsFileText([...lots, foundSocket()]), { mode: 0o600 })
      expect(readFileSync(list, 'utf8').split('\n').filter((line) => line.startsWith(FOLDER_LINE))).toEqual([`${FOLDER_LINE}${many}`])
      const tryIt = withList(list)
      // Nothing in the folder is there, its other files neither; the socket on its own is /dev/null as before.
      const started = Date.now()
      expect(await tryIt(project(), [...reach, lots[0] ?? '', lots[3099] ?? '', foundSocket()])).toEqual({ status: 0, stdout: 'ENOENT\nENOENT\nECONNREFUSED\n', stderr: '' })
      expect(Date.now() - started).toBeLessThan(30_000)
      expect(await tryIt(project(), ['sh', '-c', 'ls -A "$1"; test -e "$2" || echo gone', 'sh', many, join(many, 'note')])).toEqual({ status: 0, stdout: 'gone\n', stderr: '' })
    }, 240_000)

    it('keeps a folder that holds the project, or is in it, and hides its sockets one by one', async () => {
      const few = join(root, 'few')
      const some = await make(few, 20)
      const tryIt = withList(listOf('few-list', some, few))
      const inside = join(few, 'project')
      mkdirSync(inside)
      expect(await tryIt(inside, [...reach, some[0] ?? '', some[19] ?? ''])).toEqual({ status: 0, stdout: 'ECONNREFUSED\nECONNREFUSED\n', stderr: '' })
      expect(await tryIt(inside, ['sh', '-c', 'echo written > "$1/f" && cat "$1/f"', 'sh', inside])).toEqual({ status: 0, stdout: 'written\n', stderr: '' })
      // In the project: commands keep its files. Elsewhere, the same folder is hidden whole.
      const other = join(root, 'other project')
      const inOther = await make(join(other, 'sockets'), 20)
      const otherList = withList(listOf('other-list', inOther, join(other, 'sockets')))
      expect(await otherList(other, [...reach, inOther[0] ?? ''])).toEqual({ status: 0, stdout: 'ECONNREFUSED\n', stderr: '' })
      expect(await otherList(project(), [...reach, inOther[0] ?? ''])).toEqual({ status: 0, stdout: 'ENOENT\n', stderr: '' })
    })

    it('compares where links lead: a project, or the home folder, reached through a link into the folder keeps it', async () => {
      // /x/lnk/proj, with lnk a link into the folder of sockets: the project is really in it.
      const folder = join(root, 'data', 'w')
      const made = await make(folder, 20)
      mkdirSync(join(folder, 'inner', 'proj'), { recursive: true })
      mkdirSync(join(root, 'x'))
      // Relative: bwrap does not follow an absolute link on the way to a mount's destination at all.
      symlinkSync(join('..', 'data', 'w', 'inner'), join(root, 'x', 'lnk'))
      const linked = join(root, 'x', 'lnk', 'proj')
      const tryIt = withList(listOf('linked-list', made, folder))
      expect(await tryIt(linked, [...reach, made[0] ?? ''])).toEqual({ status: 0, stdout: 'ECONNREFUSED\n', stderr: '' })
      expect(await tryIt(linked, ['sh', '-c', 'echo written > "$1/f" && cat "$1/f"', 'sh', linked])).toEqual({ status: 0, stdout: 'written\n', stderr: '' })
      // The home folder given through a link into another folder of sockets: not hidden with it.
      const homes = join(root, 'homes')
      const inHomes = await make(homes, 20)
      mkdirSync(join(homes, 'you'))
      writeFileSync(join(homes, 'you', 'kept'), 'still here\n')
      symlinkSync(join('homes', 'you'), join(root, 'home-link'))
      const homeTry = withList(listOf('home-list', inHomes, homes), join(root, 'home-link'))
      expect(await homeTry(project(), ['sh', '-c', 'cat "$1"', 'sh', join(root, 'home-link', 'kept')])).toEqual({ status: 0, stdout: 'still here\n', stderr: '' })
      expect(await homeTry(project(), [...reach, inHomes[0] ?? ''])).toEqual({ status: 0, stdout: 'ECONNREFUSED\n', stderr: '' })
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

  describe('per-site and every-site: the proxy branch of the script', () => {
    // Two sessions' sockets of the proxy, where the supervisor keeps them; each answers its own session's name.
    const proxies: Server[] = []
    const proxyDir = (): string => join(paths.dataDir, 'proxy')
    beforeAll(async () => {
      mkdirSync(proxyDir(), { recursive: true, mode: 0o700 })
      for (const session of ['session-a', 'session-b']) {
        const listening = createServer((socket) => socket.end(`I am ${session}\n`))
        proxies.push(listening)
        await new Promise<void>((resolve) => listening.listen(join(proxyDir(), session), resolve))
      }
    })
    afterAll(async () => {
      await Promise.all(proxies.map((listening) => new Promise((resolve) => listening.close(resolve))))
    })

    function proxied(network: 'per-site' | 'every-site', command: readonly string[], sessionId: string | undefined, extra?: number, stray = false, dsh: readonly string[] = dshArguments(project())): Promise<Run> {
      const [shell = '', ...rest] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...sandboxFolders(paths), home: homeFolder(), extraSockets: [foundSocket()], network, proxy: { socketsDir: proxyDir(), nodePath: process.execPath } })
      const env = { ...process.env, DSH_SESSION_ID: sessionId }
      if (sessionId === undefined) delete env['DSH_SESSION_ID']
      return run(shell, [...rest, ...dsh, '--', ...command], env, extra, stray)
    }

    const READ_PORT = [process.execPath, '-e', "const s = require('net').connect(3128, '127.0.0.1'); s.on('data', (d) => process.stdout.write(d)); s.on('error', (e) => { console.log(e.code); process.exitCode = 3 })"]

    it.each(['per-site', 'every-site'] as const)('%s: reaches its own session\'s socket through the forwarder and directly, and nothing else of the proxy', async (network) => {
      expect(await proxied(network, READ_PORT, 'session-a')).toEqual({ status: 0, stdout: 'I am session-a\n', stderr: '' })
      expect(await proxied(network, READ_PORT, 'session-b')).toEqual({ status: 0, stdout: 'I am session-b\n', stderr: '' })
      const look = ['sh', '-c', 'ls -A /run; ls -A "$1" 2>&1 | head -1; echo "$HTTPS_PROXY $NO_PROXY"', 'sh', proxyDir()]
      const seen = await proxied(network, look, 'session-a')
      expect(seen.stdout).toContain('fieldbook-proxy.sock')
      expect(seen.stdout).not.toContain('session-b')
      expect(seen.stdout).toContain('http://127.0.0.1:3128 localhost,127.0.0.1,::1')
      // No network of its own: this computer's port is out of reach.
      expect((await proxied(network, [...CONNECT, String(port)], 'session-a')).status).toBe(3)
    })

    // The user's systemd and bus, the resolver, the system bus and Docker's socket: each tried where this computer has it.
    const userRun = `/run/user/${userInfo().uid}`
    const PRESENT = ['sh', '-c', 'test -e "$0" && echo present || echo absent']
    for (const network of ['per-site', 'every-site'] as const) {
      for (const socket of [`${userRun}/bus`, `${userRun}/systemd/private`, '/run/systemd/resolve/io.systemd.Resolve', '/run/dbus/system_bus_socket', '/run/docker.sock']) {
        const here = existsSync(socket)
        it.skipIf(!here)(`${network}: ${socket} is not there${here ? '' : ' (skipped: this computer has none)'}`, async () => {
          expect(await proxied(network, [...PRESENT, socket], 'session-a')).toEqual({ status: 0, stdout: 'absent\n', stderr: '' })
        })
      }
    }

    it.each(['per-site', 'every-site'] as const)('%s: no name is looked up, with the system\'s resolver or a command\'s own', async (network) => {
      // Names are the proxy's to look up, once allowed. getent says 2: not found, as nothing answered.
      expect(await proxied(network, ['getent', 'hosts', 'example.com'], 'session-a')).toEqual({ status: 2, stdout: '', stderr: '' })
      const resolve = [process.execPath, '-e', "require('dns').resolve4('example.com', (e, a) => console.log(e ? 'refused' : a.join(',')))"]
      expect(await proxied(network, resolve, 'session-a')).toEqual({ status: 0, stdout: 'refused\n', stderr: '' })
    })

    const userSystemd = SYSTEMD_RUN !== undefined && isSocket(`${userRun}/systemd/private`)
    it.skipIf(!userSystemd)(`per-site and every-site: systemd-run --user finds no systemd to ask${userSystemd ? '' : ' (skipped: no user systemd here)'}`, async () => {
      for (const network of ['per-site', 'every-site'] as const) {
        const result = await proxied(network, [String(SYSTEMD_RUN), '--user', '--wait', '--pipe', '--quiet', 'true'], 'session-a')
        expect(result, network).toEqual({ status: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory\n' })
      }
    })

    it.each(['per-site', 'every-site'] as const)('%s: no abstract socket in reach', async (network) => {
      const name = `fieldbook-test-abstract-proxied-${process.pid}-${network}`
      const listening = createServer((connection) => connection.end())
      await new Promise<void>((resolve) => listening.listen(`\0${name}`, resolve))
      try {
        const reach = [process.execPath, '-e', "const s = require('net').connect('\\0' + process.argv[1]); s.on('connect', () => { console.log('connected'); s.destroy() }); s.on('error', (e) => console.log(e.code))", name]
        expect(await proxied(network, reach, 'session-a')).toEqual({ status: 0, stdout: 'ECONNREFUSED\n', stderr: '' })
      } finally {
        await new Promise((resolve) => listening.close(resolve))
      }
    })

    it("cannot reach another session's socket by running the script again from inside with that session's ID", async () => {
      const [, , script = ''] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...sandboxFolders(paths), home: homeFolder(), network: 'per-site', proxy: { socketsDir: proxyDir(), nodePath: process.execPath } })
      const nested = ['sh', '-c', 'DSH_SESSION_ID=session-b /bin/sh -c "$1" fieldbook-sandbox --ro-bind / / --dev /dev -- "$2" -e "require(\'net\').connect(\'/run/fieldbook-proxy.sock\').on(\'data\', (d) => process.stdout.write(d)).on(\'error\', (e) => console.log(e.code))" 2>&1', 'sh', script, process.execPath]
      const result = await proxied('per-site', nested, 'session-a')
      expect(result.stdout).not.toContain('I am session-b')
    })

    it('without its session\'s socket, or with a session ID that is not a name, runs the command with no network and no proxy', async () => {
      for (const sessionId of ['session-none', '../proxy/session-b', undefined]) {
        const result = await proxied('per-site', ['sh', '-c', 'ls -A /run; echo "proxy=${HTTPS_PROXY-}"'], sessionId)
        expect(result.status, String(sessionId)).toBe(0)
        expect(result.stdout, String(sessionId)).not.toContain('fieldbook-proxy.sock')
        expect(result.stdout, String(sessionId)).toContain('proxy=\n')
      }
    })

    it("gives the command none of the script's descriptors, keeps dsh's on 7, and gives the forwarder neither", async () => {
      const folder = join(root, 'descriptors proxied')
      mkdirSync(join(folder, '.git'), { recursive: true })
      mkdirSync(join(folder, '.vscode'))
      const dsh = dshArguments(folder)
      const list = ['sh', '-c', 'ls /proc/$$/fd']
      expect(await proxied('per-site', list, 'session-a', undefined, false, dsh)).toEqual({ status: 0, stdout: '0\n1\n2\n', stderr: '' })
      const channel = join(root, 'channel proxied')
      writeFileSync(channel, '')
      const fd = openSync(channel, 'r')
      try {
        expect(await proxied('per-site', list, 'session-a', fd, true, dsh)).toEqual({ status: 0, stdout: '0\n1\n2\n7\n', stderr: '' })
        expect(await proxied('per-site', list, 'session-a', undefined, true, dsh)).toEqual({ status: 0, stdout: '0\n1\n2\n', stderr: '' })
        // The forwarder: what its descriptors lead to, none of them the channel, the stray pipes or the project's files.
        const forwarder = ['sh', '-c', 'n=0; for p in /proc/[0-9]*; do case "$(tr "\\0" " " < "$p/cmdline" 2>/dev/null)" in "$1 -e const fs"*) n=$((n + 1)); for f in "$p"/fd/*; do echo "${f##*/}=$(readlink "$f")"; done ;; esac; done; echo "forwarders: $n"', 'sh', process.execPath]
        const held = await proxied('per-site', forwarder, 'session-a', fd, true, dsh)
        expect(held.status).toBe(0)
        const lines = held.stdout.split('\n')
        expect(held.stdout).not.toContain(channel)
        expect(held.stdout).not.toContain(folder)
        // Its output went where the shell's "ready" was read: let go of, /dev/null now, as its input and errors are.
        expect(lines).toEqual(expect.arrayContaining(['0=/dev/null', '1=/dev/null', '2=/dev/null']))
        // dsh's channel on 7 is not among its own (Node's pipes and sockets take whatever numbers are free); the
        // descriptors given without meaning to are closed before bwrap starts, as the command's list above shows.
        expect(lines.filter((line) => line.endsWith(channel))).toEqual([])
        expect(held.stdout).toContain('socket:')
        expect(held.stdout).toContain('forwarders: 1')
      } finally {
        closeSync(fd)
      }
    })
  })

  it("runs no command in a project folder that holds Fieldbook's folders: commands could change Fieldbook's own files, the script's included", async () => {
    // checkSessionFolder refuses such a folder, and the guard any tool call in one; this is the script's own part.
    const result = await sandboxed('ask', dshArguments(root), ['sh', '-c', '"$@" && echo ok > "$0/written"', root, ...READ_ALL, ...secrets()])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toMatch(/^fieldbook-sandbox: commands would be able to write in /)
    expect(existsSync(join(root, 'written'))).toBe(false)
  })

  describe("a session in a home folder that holds Fieldbook's folders", () => {
    // Fieldbook in its usual places in a home folder, and a session in the home folder itself: checkSessionFolder
    // refuses one, and Fieldbook's guard any tool call in one, by its folder as written; the script holds on its own,
    // by what the folders dsh lets commands write in are when each command starts (a link renamed on the way to the
    // session's folder after the guard looked gets nowhere). Commands there could write in ~/.config and
    // ~/.local/share, which hold Fieldbook's configuration and data folders.
    interface Home {
      readonly home: string
      readonly paths: FieldbookPaths
      /** A command through the script, made when the home was (as when the agent starts), the session in the home unless `dsh` says otherwise. */
      readonly script: (command: readonly string[], dsh?: readonly string[]) => Promise<Run>
      /** The same with only what the script mounted on Fieldbook's folders before: an empty folder on each that is there. */
      readonly before: (command: readonly string[]) => Promise<Run>
    }

    function makeHome(name: string, { state = true, more = {} }: { state?: boolean; more?: { socketsFile?: string; extraSockets?: string[] } } = {}): Home {
      const home = join(root, name)
      const homePaths = fieldbookPaths({ HOME: home }, { isPrivateFolder: () => false })
      const files: [string, string][] = [
        [homePaths.credentialsFile, `version: 1\nrefs:\n  OUTCROP_API_KEY: ${TOKEN}\n`],
        [homePaths.configJson, `{"token":"${TOKEN}"}\n`],
        [join(homePaths.nodeDir('24.0.0'), 'bin', 'node'), 'Node as nodejs.org publishes it\n'],
        [join(home, '.cache', 'other', 'file'), "not Fieldbook's\n"],
      ]
      if (state) files.push([join(homePaths.stateDir, 'state.json'), `{"token":"${TOKEN}"}\n`])
      for (const [file, text] of files) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(file, text, { mode: 0o600 })
      }
      const folders = sandboxFolders(homePaths)
      const [shell = '', ...rest] = sandboxRunnerCommand({ bwrapPath: String(BWRAP), ...folders, home, network: 'ask', ...more })
      return {
        home,
        paths: homePaths,
        script: (command, dsh = dshArguments(home)) => run(shell, [...rest, ...dsh, '--', ...command]),
        before: (command) => run(String(BWRAP), [...dshArguments(home), '--unshare-net', ...folders.hiddenFolders.filter((folder) => existsSync(folder)).flatMap((folder) => ['--tmpfs', folder]), '--', ...command]),
      }
    }

    /** Print each file in a folder that holds the token, as a command looking for it after moving a folder would. */
    const findToken = (folder: string): string[] => ['sh', '-c', 'grep -rl "$1" "$2" 2>/dev/null; true', 'sh', TOKEN, folder]

    it('without the folders on the way kept in place, a command moves ~/.config aside, and the next one reads the token in it', async () => {
      const { home, paths: homePaths, before } = makeHome('home-before')
      expect((await before(findToken(home))).stdout).toBe('')
      expect((await before(['mv', join(home, '.config'), join(home, '.cfg2')])).status).toBe(0)
      expect((await before(findToken(home))).stdout).toBe(`${join(home, '.cfg2', 'fieldbook', 'config.json')}\n`)
      renameSync(join(home, '.cfg2'), join(home, '.config'))
      expect(existsSync(homePaths.configJson)).toBe(true)
    })

    it("runs no command that could write in the home folder, in one that holds Fieldbook's folders, or in one above the home, wherever dsh mounts it", async () => {
      const { home, paths: homePaths, script } = makeHome('home-refused')
      const elsewhere = join(root, 'home-refused-mount')
      mkdirSync(elsewhere)
      const linked = join(root, 'home-refused-link')
      symlinkSync(home, linked)
      for (const dsh of [dshArguments(home), dshArguments(home, elsewhere), dshArguments(linked), dshArguments(join(home, '.config')), dshArguments(join(home, '.local')), dshArguments(join(home, '.local', 'share')), dshArguments(root)]) {
        const result = await script(['sh', '-c', 'mv "$1/.config" "$1/.cfg2"; echo ran', 'sh', home], dsh)
        expect(result.status, dsh.join(' ')).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toMatch(/^fieldbook-sandbox: commands would be able to write in .*, so the command was not run: open a session in the folder of the project itself\n$/)
      }
      expect(readFileSync(homePaths.configJson, 'utf8')).toContain(TOKEN)
      // A project in the home folder runs, and finds the token nowhere.
      const project = join(home, 'projects', 'app')
      mkdirSync(project, { recursive: true })
      expect(await script(findToken(home), dshArguments(project))).toEqual({ status: 0, stdout: '', stderr: '' })
      expect(await script(['sh', '-c', 'echo x > "$1/note" && cat "$1/note"', 'sh', project], dshArguments(project))).toEqual({ status: 0, stdout: 'x\n', stderr: '' })
    })

    it("runs no command where a folder on the way to one of Fieldbook's, or the folder itself, is a link that was not there when the agent started", async () => {
      const { home, paths: homePaths, script, before } = makeHome('home-swapped')
      const project = join(home, 'projects', 'app')
      mkdirSync(project, { recursive: true })
      // Anything outside the sandbox: ~/.config moved aside, and in its place a link to a decoy with a fieldbook folder
      // of its own, so that the empty folder would go on the decoy. A relative link: bwrap cannot mount through an
      // absolute one, and so would not have run the command.
      const decoy = join(home, 'decoy')
      mkdirSync(join(decoy, 'fieldbook'), { recursive: true })
      renameSync(join(home, '.config'), join(home, '.cfg-real'))
      symlinkSync('decoy', join(home, '.config'))
      const read = [...READ_ALL, join(home, '.cfg-real', 'fieldbook', 'config.json')]
      expect((await before(read)).stdout).toContain(TOKEN)
      const refused = await script(read, dshArguments(project))
      expect(refused.status).toBe(1)
      expect(refused.stdout).toBe('')
      expect(refused.stderr).toContain(`fieldbook-sandbox: ${homePaths.configDir} is reached through a link`)
      // A link at the folder's own name, to a folder elsewhere: the same.
      rmSync(join(home, '.config'))
      mkdirSync(join(home, '.config'))
      symlinkSync('../decoy/fieldbook', homePaths.configDir)
      const atTheName = await script(read, dshArguments(project))
      expect(atTheName.status).toBe(1)
      expect(atTheName.stdout).toBe('')
      expect(atTheName.stderr).toContain(`fieldbook-sandbox: ${homePaths.configDir} is reached through a link`)
    })

    it('keeps the folders of the sockets it hides in place, so no command can move one aside to reach a socket in the next', async () => {
      // Sockets Fieldbook hides (found on this computer, listed, and named), in a project's folders. Short names: a
      // socket's path must fit in 108 bytes.
      const project = join(root, 'hp')
      const listed = join(project, 'svc', 'svc.sock')
      const extra = [join(project, '.docker', 'run', 'docker.sock'), join(project, 'x', 'extra.sock')]
      const all = [listed, ...extra]
      for (const socket of all) mkdirSync(dirname(socket), { recursive: true, mode: 0o700 })
      const list = join(root, 'hp-list')
      writeFileSync(list, `${listed}\n`, { mode: 0o600 })
      const { script } = makeHome('hp-home', { more: { socketsFile: list, extraSockets: extra } })
      for (const socket of all) {
        const listening = createServer((connection) => connection.end())
        sockets.push(listening)
        await new Promise<void>((resolve) => listening.listen(socket, resolve))
      }
      // Every socket a command finds in the project, and whether it connects to it.
      const reachAll = [
        'sh',
        '-c',
        `find "$1" -type s | while read -r s; do "$2" -e "require('net').connect(process.argv[1]).on('connect', () => { console.log(process.argv[1] + ': connected'); process.exit(0) }).on('error', () => {})" "$s"; done`,
        'sh',
        project,
        process.execPath,
      ]
      const dsh = dshArguments(project)
      expect(await script(reachAll, dsh)).toEqual({ status: 0, stdout: '', stderr: '' })
      const tries = ['mv .docker .d2', 'mv .docker/run .docker/r2', 'mv svc v2', 'mv x x2']
      const moved = await script(['sh', '-c', 'cd "$1" || exit 9; shift; for t do $t 2>&1 && echo "$t: done"; done; true', 'sh', project, ...tries], dsh)
      expect(await script(reachAll, dsh)).toEqual({ status: 0, stdout: '', stderr: '' })
      expect(moved.stdout).not.toContain(': done')
      expect(moved.stdout).not.toContain('No such file')
      for (const socket of all) expect(isSocket(socket), socket).toBe(true)
    })
  })
})
