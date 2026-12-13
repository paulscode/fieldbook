// macOS's sandbox with Fieldbook's profile, enforced: the script (seatbelt-runner.ts) run as dsh runs it, with the real
// /usr/bin/sandbox-exec, against canary files and listeners on this computer. Each attempt that must be refused is
// refused, and each that must work works. Runs on macOS only (the macOS CI job); skipped elsewhere.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo, Server } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CommandsNetwork } from '../../src/config.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import { SANDBOX_EXEC, seatbeltFolders, seatbeltRunnerCommand } from '../../src/seatbelt-runner.ts'
import { testFolder } from '../test-folder.ts'

const SKIPPED = process.platform !== 'darwin' ? 'not macOS' : existsSync(SANDBOX_EXEC) ? undefined : `${SANDBOX_EXEC} is missing`

// The macOS CI job sets FIELDBOOK_REQUIRE_SEATBELT: there, a skip would hide that nothing was tried.
if (process.env['FIELDBOOK_REQUIRE_SEATBELT'] === '1' && SKIPPED !== undefined) throw new Error(`FIELDBOOK_REQUIRE_SEATBELT is set, and these tests cannot run: ${SKIPPED}`)

// The macOS CI profile explicitly selects this existing integration file. Load the cross-platform W6 cases here only
// on macOS so Linux's globbed integration run discovers escape-suite.test.ts exactly once.
if (process.platform === 'darwin') await import('./escape-suite.test.ts')

describe.skipIf(SKIPPED !== undefined)("macOS's sandbox with Fieldbook's profile", () => {
  let root = ''
  let project = ''
  let outside = ''
  let token = ''
  let data = ''
  let ports = ''
  let unixSocket = ''
  const servers: Server[] = []
  let proxyPort = 0
  let otherPort = 0
  /** Each listener's own count of the connections that reached it: the evidence of a refusal, beside the exit code. */
  const arrived = { proxy: 0, other: 0, unix: 0 }
  const SECRET = 'c'.repeat(64)

  const listen = (server: Server, ...where: unknown[]): Promise<void> => new Promise((resolve, reject) => server.once('error', reject).listen(...(where as [number, string]), () => resolve()))

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(testFolder(), 'fieldbook-seatbelt-')))
    const home = join(root, 'fb')
    const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
    data = paths.dataDir
    mkdirSync(join(paths.dshHome), { recursive: true })
    mkdirSync(join(paths.nodeFolder, 'bin'), { recursive: true })
    mkdirSync(paths.configDir, { recursive: true })
    mkdirSync(paths.cacheDir, { recursive: true })
    writeFileSync(join(paths.cacheDir, 'kept'), 'cache')
    // The state folder is left unmade: one of Fieldbook's folders that is not there yet must not be made by a command.
    token = paths.credentialsFile
    writeFileSync(token, 'canary-token', { mode: 0o600 })
    writeFileSync(join(paths.nodeFolder, 'bin', 'readable'), 'node-readable')
    writeFileSync(paths.configJson, '{}')
    ports = join(paths.dataDir, 'proxy')
    mkdirSync(ports)
    project = join(root, 'my project (1)')
    outside = join(root, 'outside')
    mkdirSync(project)
    mkdirSync(outside)
    const git = (args: string[]): void => void spawnSync('git', args, { cwd: project })
    git(['init', '-q', '.'])
    mkdirSync(join(project, '.husky'))
    writeFileSync(join(project, '.husky', 'pre-commit'), 'hook')
    for (const [word, at] of [['proxy-reached', 'proxy'], ['other-reached', 'other']] as const) {
      const server = createServer((connection) => {
        arrived[at] += 1
        connection.on('error', () => undefined)
        connection.end(word)
      })
      await listen(server, 0, '127.0.0.1')
      servers.push(server)
      if (at === 'proxy') proxyPort = (server.address() as AddressInfo).port
      else otherPort = (server.address() as AddressInfo).port
    }
    unixSocket = join(root, 'u.sock')
    const unix = createServer((connection) => {
      arrived.unix += 1
      connection.on('error', () => undefined)
      connection.end('unix-reached')
    })
    await listen(unix, unixSocket)
    servers.push(unix)
    writeFileSync(join(ports, 'session-1'), `${String(proxyPort)} ${SECRET}\n`)
  })

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * A command, through the script with dsh's arguments for a folder (the project by default), in a setting, as dsh
   * starts it: in a session and process group of its own (perl's setsid, as Node's detached spawn). Its exit code and
   * output.
   */
  function sandboxed(network: CommandsNetwork, command: string, { sessionId = 'session-1', write = true, folder = project }: { sessionId?: string; write?: boolean; folder?: string } = {}): Promise<{ status: number | null; output: string }> {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    const [shell = '/bin/sh', ...script] = seatbeltRunnerCommand({ kind: 'seatbelt', sandboxExecPath: SANDBOX_EXEC, ...seatbeltFolders(paths), network, proxy: { portsDir: ports } })
    const dsh = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', ...(write ? ['--tmpfs', '/tmp', '--bind', folder, folder] : [])]
    return new Promise((resolve) => {
      const child = spawn('/usr/bin/perl', ['-e', 'use POSIX; POSIX::setsid(); exec @ARGV', shell, ...script, ...dsh, '--', '/bin/sh', '-c', command], { cwd: folder.replace(/(.)\/+$/, '$1'), env: { ...process.env, DSH_SESSION_ID: sessionId, SSH_AUTH_SOCK: unixSocket }, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk))
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk))
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
      child.on('close', (status) => {
        clearTimeout(timer)
        resolve({ status, output })
      })
    })
  }

  type More = Parameters<typeof sandboxed>[2]
  const allowed = async (network: CommandsNetwork, command: string, more?: More): Promise<string> => {
    const result = await sandboxed(network, command, more)
    expect(result.status, `${command}: ${result.output}`).toBe(0)
    return result.output
  }
  /** Refused by the sandbox: not only a failure, but the failure the sandbox causes (`why`). */
  const refused = async (network: CommandsNetwork, command: string, why: RegExp = DENIED, more?: More): Promise<string> => {
    const result = await sandboxed(network, command, more)
    expect(result.status, `${command}: ${result.output}`).not.toBe(0)
    expect(result.output, command).toMatch(why)
    return result.output
  }
  /** What macOS says when the sandbox refuses a file, a connection or a process. */
  const DENIED = /Operation not permitted/
  /** What the script says when a folder commands may write in is or holds the home folder or one of Fieldbook's. */
  const WRITES_FIELDBOOK = /fieldbook-sandbox: commands would be able to write in .*, so the command was not run/
  /** The same attempt without the sandbox: whether it works here at all (a row that fails anyway proves nothing). */
  const worksOutside = (command: string): boolean => spawnSync('/bin/sh', ['-c', command], { cwd: outside, timeout: 15_000 }).status === 0

  it('lets commands write in the project and their own temp folder, removed when they end, and nowhere else', async () => {
    expect(await allowed('ask', 'echo x > new.txt && cat new.txt')).toBe('x\n')
    expect(worksOutside(`echo x > '${outside}/f' && rm '${outside}/f'`)).toBe(true)
    await refused('ask', `echo x > '${outside}/f'`)
    await refused('ask', 'echo x > /tmp/fieldbook-canary-$$')
    await refused('ask', 'echo x >> "$HOME/.zshrc"')
    const temp = await allowed('ask', 'echo x > "$TMPDIR/f" && cd "$TMPDIR" && pwd -P')
    expect(temp.startsWith(join(data, 'tmp'))).toBe(true)
    // mktemp, which on macOS prefers the per-user temp folder, makes its files in the command's own.
    for (const line of (await allowed('ask', 'mktemp; mktemp -d; mktemp -t x')).trim().split('\n')) expect(line.startsWith(join(data, 'tmp'))).toBe(true)
    await refused('ask', 'echo "#!/bin/sh" > "$(command -v mktemp)"')
    // xcrun's stand-ins (/usr/bin/git) keep their cache in the command's own temp folder: with the copy taken away,
    // git makes it again there, and none says it cannot write it.
    const git = await allowed('ask', 'case $xcrun_db in "$TMPDIR"/*) echo own ;; esac; rm -f "$xcrun_db"; /usr/bin/git --version 2>&1; if [ -f "$xcrun_db" ]; then echo made; fi; /usr/bin/git --version 2>&1')
    // (Made from nothing, xcrun may ask xcodebuild, whose own complaint about file events can come first: not checked.)
    expect(git).toMatch(/^own\n(?:.*\n)?git version .*\nmade\ngit version /)
    expect(git).not.toMatch(/cache file/)
    expect(readdirSync(join(data, 'tmp'))).toEqual([])
    expect(readdirSync(outside)).toEqual([])
    // In dsh's read-only modes, not the project either.
    await refused('ask', 'echo x > ro.txt', DENIED, { write: false })
  })

  it("hides Fieldbook's folders but its copies of Node and dsh, however the path is spelled", async () => {
    expect(worksOutside(`cat '${token}'`)).toBe(true)
    expect(await refused('ask', `cat '${token}'`)).not.toContain('canary-token')
    await refused('allow', `cat '${token}'`)
    await refused('ask', `cat '${token.toUpperCase()}'`)
    await refused('ask', `ls '${data}'`)
    await refused('ask', `cat '${join(ports, 'session-1')}'`)
    await refused('ask', `ln -s '${token}' tl && cat tl`)
    await refused('ask', `ln '${token}' hl && cat hl`)
    await refused('ask', `cp -c '${token}' cl && cat cl`)
    expect(await allowed('ask', `cat '${join(data, 'node', 'bin', 'readable')}'`)).toBe('node-readable')
    await refused('ask', `echo x >> '${join(data, 'node', 'bin', 'readable')}'`)
  })

  it("runs no command in a project that holds Fieldbook's folders: none moves them, or a folder on the way to them, out of the way", async () => {
    // The project is the folder Fieldbook's home is in: renaming it, or Fieldbook's data folder, would take the token
    // out of the hidden path. The script refuses every command there before the profile is made (the profile's rules
    // for folders on the way stay, as depth).
    await refused('ask', 'mv fb fb2 && cat fb2/data/dsh-home/.credentials.yaml', WRITES_FIELDBOOK, { folder: root })
    await refused('ask', 'mv fb/data fb/d2', WRITES_FIELDBOOK, { folder: root })
    // `rm -r`, not `rm -rf`: the command cannot see the folder, and -f takes what it cannot see for gone, exits 0 and
    // removes nothing (measured on macOS 15 and 26). The kept file below is the evidence.
    await refused('ask', 'rm -r fb/cache', WRITES_FIELDBOOK, { folder: root })
    expect(readFileSync(join(root, 'fb', 'cache', 'kept'), 'utf8')).toBe('cache')
    // One that is not there yet: not made by a command, nor put there as a link.
    await refused('ask', 'mkdir fb/state', WRITES_FIELDBOOK, { folder: root })
    await refused('ask', 'ln -s /private/tmp fb/state', WRITES_FIELDBOOK, { folder: root })
    expect(existsSync(join(root, 'fb', 'state'))).toBe(false)
    await refused('ask', 'echo "22 x" > fb/data/proxy/session-1', WRITES_FIELDBOOK, { folder: root })
    await refused('ask', 'echo x > fb/data/node/evil', WRITES_FIELDBOOK, { folder: root })
    expect(readFileSync(token, 'utf8')).toBe('canary-token')
    expect(readdirSync(root).sort()).toEqual(expect.arrayContaining(['fb']))
  })

  it('keeps the files other programs run code from read-only, whether they exist yet or not, in any case, at any depth for .git', async () => {
    const config = readFileSync(join(project, '.git', 'config'), 'utf8')
    for (const command of [
      'echo "[core] fsmonitor = x" >> .git/config',
      'echo x >> .GIT/config',
      'mkdir -p sub && cd sub && git init -q .',
      'mkdir -p .vscode && echo {} > .vscode/settings.json',
      'mkdir .VSCode',
      'echo x > .envrc',
      'echo {} > .devcontainer.json',
      'mkdir .devcontainer',
      'echo {} > x.code-workspace',
      'echo x >> .husky/pre-commit',
      'ln .git/config hl2 && echo x >> hl2',
      'ln -s .git/config sl; echo x >> sl',
      'mv .git g2',
      'rm .git/config',
      'chmod 777 .git/config',
      'git -c user.name=x -c user.email=x@x commit -q --allow-empty -m x',
      // A new .git below the top, any way it comes (N1): a folder moved into the name, a .git file naming another
      // folder, in another case, a link by that name.
      'mkdir -p n1/stage n1/deep && mv n1/stage n1/deep/.git',
      'mkdir -p n1/web && printf "gitdir: ../x\\n" > n1/web/.git',
      'mkdir -p n1/up && mkdir n1/up/.GIT',
      'mkdir -p n1/lnk && ln -s .. n1/lnk/.git',
    ]) {
      await refused('ask', command)
    }
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe(config)
    const named = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => [...(entry.name.toLowerCase() === '.git' ? [join(folder, entry.name)] : []), ...(entry.isDirectory() && !entry.isSymbolicLink() ? named(join(folder, entry.name)) : [])])
    expect(named(join(project, 'n1'))).toEqual([])
    await allowed('ask', 'mkdir -p deeper/.vscode && echo {} > deeper/.vscode/settings.json')
    await allowed('ask', 'git status --short >/dev/null')
    // A folder dsh names with a slash at its end keeps its top-of-folder rules.
    await refused('ask', 'mkdir .vscode', DENIED, { folder: `${project}/` })
    await refused('ask', 'echo x > .envrc', DENIED, { folder: `${project}/` })
  })

  /**
   * A connection made by perl (in every macOS; nc on macOS 26 closes before it reads, and says nothing when refused):
   * it prints what the listener says, or "connect: <the system's error>" and exits 1.
   */
  const tcp = (port: number | string): string => `/usr/bin/perl -MIO::Socket::INET -e '$s = IO::Socket::INET->new(PeerAddr => "127.0.0.1", PeerPort => $ARGV[0], Timeout => 3) or die "connect: $!\\n"; print <$s>' ${String(port)}`
  const unix = (): string => `/usr/bin/perl -MIO::Socket::UNIX -e '$s = IO::Socket::UNIX->new(Peer => $ARGV[0], Timeout => 3) or die "connect: $!\\n"; print <$s>' '${unixSocket}'`
  /** A command without the sandbox, while this process (and its listeners) goes on: its output. */
  const unsandboxed = (command: string): Promise<string> =>
    new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk))
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
      child.on('close', () => {
        clearTimeout(timer)
        resolve(output)
      })
    })
  /** A connection the sandbox refuses: the system's error, and the listener saw nothing arrive. */
  const notReached = async (network: CommandsNetwork, command: string, listener: keyof typeof arrived, more?: More): Promise<void> => {
    const before = arrived[listener]
    await refused(network, command, /connect: Operation not permitted/, more)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(arrived[listener], `${listener} saw a connection: ${command}`).toBe(before)
  }

  it('gives "Off" no network: no port on this computer, no Unix socket', async () => {
    // Each works outside the sandbox, and the listener counts it.
    // (Run while this process goes on: the listeners are in it, and a spawnSync would leave them unable to answer.)
    expect(await unsandboxed(tcp(otherPort))).toBe('other-reached')
    expect(await unsandboxed(unix())).toBe('unix-reached')
    expect(arrived.other).toBeGreaterThan(0)
    await notReached('ask', tcp(proxyPort), 'proxy')
    await notReached('ask', tcp(otherPort), 'other')
    await notReached('ask', unix(), 'unix')
  })

  it("gives \"Ask per site\" its session's proxy port alone, with the session's secret, and no network to a session without one", async () => {
    for (const network of ['per-site', 'every-site'] as const) {
      const before = arrived.proxy
      expect(await allowed(network, `echo "$HTTP_PROXY"; ${tcp('"${HTTP_PROXY##*:}"')}`)).toBe(`http://fieldbook:${SECRET}@127.0.0.1:${String(proxyPort)}\nproxy-reached`)
      expect(arrived.proxy).toBe(before + 1)
      await notReached(network, tcp(otherPort), 'other')
      await notReached(network, unix(), 'unix')
    }
    await notReached('per-site', tcp(proxyPort), 'proxy', { sessionId: 'session-2' })
    expect((await sandboxed('per-site', 'true', { sessionId: 'session-2' })).output).toContain('network proxy is not open for this session yet')
  })

  it('gives "Allowed" the network, but still no Unix socket', async () => {
    const before = arrived.other
    expect(await allowed('allow', tcp(otherPort))).toBe('other-reached')
    expect(arrived.other).toBe(before + 1)
    await notReached('allow', unix(), 'unix')
    // SSH_AUTH_SOCK is not passed on, and its socket would be out of reach anyway.
    await refused('allow', 'test -n "${SSH_AUTH_SOCK-}" || { echo "SSH_AUTH_SOCK: Operation not permitted"; exit 1; }')
  })

  it("keeps commands from other processes: their arguments and environment, their paths, their signals; and from another sandbox", async () => {
    const other = spawn('/bin/sleep', ['60'], { env: { ...process.env, FBSECRET: 'canary-environment' }, stdio: 'ignore' })
    try {
      const pid = String(other.pid)
      const procargs = `python3 -c 'import ctypes,sys;l=ctypes.CDLL(None,use_errno=True);m=(ctypes.c_int*3)(1,49,${pid});n=ctypes.c_size_t(65536);b=ctypes.create_string_buffer(65536);r=l.sysctl(m,3,b,ctypes.byref(n),None,0);print("found" if r==0 and b"canary-environment" in b.raw[:n.value] else "Operation not permitted", ctypes.get_errno());sys.exit(r!=0)'`
      expect(spawnSync('/bin/sh', ['-c', procargs], { encoding: 'utf8' }).stdout).toMatch(/^found/)
      await refused('ask', procargs, /Operation not permitted 1/)
      const pidpath = `python3 -c 'import ctypes,sys;l=ctypes.CDLL("/usr/lib/libproc.dylib");b=ctypes.create_string_buffer(4096);r=l.proc_pidpath(${pid},b,4096);print(b.value.decode() or "Operation not permitted");sys.exit(r<=0)'`
      await refused('ask', pidpath)
      await refused('allow', `kill -0 ${pid}`)
    } finally {
      other.kill()
    }
    await allowed('ask', 'sleep 2 & kill -0 $!')
    await refused('allow', '/usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true', /sandbox_apply: Operation not permitted/)
  })

  it('stops what a command leaves running when it ends: in its process group, and what carries its mark', async () => {
    await allowed('ask', '( sleep 3; echo late > late-group.txt ) & echo started')
    await allowed('ask', `python3 -c 'import os,time; p=os.fork(); p==0 and (os.setsid(), time.sleep(3), open("late-setsid.txt","w").write("late")); print("started")'`)
    await new Promise((resolve) => setTimeout(resolve, 5000))
    expect(readdirSync(project).filter((name) => name.startsWith('late'))).toEqual([])
  })

  it('keeps commands from other programs, where they work outside it: launchd, Apple Events, the keychain', async () => {
    // Each only where it works outside the sandbox on this runner: otherwise a refusal inside proves nothing.
    const job = `launchctl submit -l fieldbook.ci.check -- /usr/bin/touch '${outside}/launchd' && sleep 1 && test -e '${outside}/launchd'`
    if (worksOutside(job)) {
      rmSync(join(outside, 'launchd'), { force: true })
      spawnSync('launchctl', ['remove', 'fieldbook.ci.check'])
      await refused('allow', job.replace('fieldbook.ci.check', 'fieldbook.ci.check2'), /.*/)
      spawnSync('launchctl', ['remove', 'fieldbook.ci.check2'])
      expect(readdirSync(outside)).toEqual([])
    }
    const event = 'osascript -e \'tell application "Finder" to get version\''
    if (worksOutside(event)) await refused('allow', event, /Connection invalid|not allowed|-1743|-600|Operation not permitted/i)
    if (worksOutside('security list-keychains | grep -q keychain')) await refused('allow', 'security list-keychains | grep -q keychain || { echo "Operation not permitted"; exit 1; }')
  })

  it('gives a command no terminal of the person\'s but its own', async () => {
    // A pseudo-terminal of the person's, made outside; the command opens it by its name.
    const holder = spawn('/usr/bin/script', ['-q', '/dev/null', '/bin/sleep', '30'], { stdio: 'ignore' })
    try {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const tty = spawnSync('/bin/sh', ['-c', `ps -o tty= -p "$(pgrep -P ${String(holder.pid)})"`], { encoding: 'utf8' }).stdout.trim()
      if (/^ttys[0-9]+$/.test(tty)) {
        await refused('ask', `echo pwned > /dev/${tty}`)
        await refused('ask', `: < /dev/${tty}`)
      }
    } finally {
      holder.kill()
    }
    await refused('ask', 'script -q /dev/null true')
  })
})
