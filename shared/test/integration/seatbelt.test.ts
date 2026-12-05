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

  const listen = (server: Server, ...where: unknown[]): Promise<void> => new Promise((resolve, reject) => server.once('error', reject).listen(...(where as [number, string]), () => resolve()))

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(testFolder(), 'fieldbook-seatbelt-')))
    const home = join(root, 'fb')
    const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
    data = paths.dataDir
    mkdirSync(join(paths.dshHome), { recursive: true })
    mkdirSync(join(paths.nodeFolder, 'bin'), { recursive: true })
    mkdirSync(paths.configDir, { recursive: true })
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
      const server = createServer((connection) => connection.end(word))
      await listen(server, 0, '127.0.0.1')
      servers.push(server)
      if (at === 'proxy') proxyPort = (server.address() as AddressInfo).port
      else otherPort = (server.address() as AddressInfo).port
    }
    unixSocket = join(root, 'u.sock')
    const unix = createServer((connection) => connection.end('unix-reached'))
    await listen(unix, unixSocket)
    servers.push(unix)
    writeFileSync(join(ports, 'session-1'), `${String(proxyPort)}\n`)
  })

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    rmSync(root, { recursive: true, force: true })
  })

  /** A command, through the script with dsh's arguments for the project, in a setting: its exit code and output. */
  function sandboxed(network: CommandsNetwork, command: string, { sessionId = 'session-1', write = true }: { sessionId?: string; write?: boolean } = {}): Promise<{ status: number | null; output: string }> {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    const [shell = '/bin/sh', ...script] = seatbeltRunnerCommand({ kind: 'seatbelt', sandboxExecPath: SANDBOX_EXEC, ...seatbeltFolders(paths), network, proxy: { portsDir: ports } })
    const dsh = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', ...(write ? ['--tmpfs', '/tmp', '--bind', project, project] : [])]
    return new Promise((resolve) => {
      const child = spawn(shell, [...script, ...dsh, '--', '/bin/sh', '-c', command], { cwd: project, env: { ...process.env, DSH_SESSION_ID: sessionId, SSH_AUTH_SOCK: unixSocket }, stdio: ['ignore', 'pipe', 'pipe'] })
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

  const allowed = async (network: CommandsNetwork, command: string, more?: Parameters<typeof sandboxed>[2]): Promise<string> => {
    const result = await sandboxed(network, command, more)
    expect(result.status, `${command}: ${result.output}`).toBe(0)
    return result.output
  }
  const refused = async (network: CommandsNetwork, command: string, more?: Parameters<typeof sandboxed>[2]): Promise<string> => {
    const result = await sandboxed(network, command, more)
    expect(result.status, `${command}: ${result.output}`).not.toBe(0)
    return result.output
  }

  it('lets commands write in the project and their own temp folder, removed when they end, and nowhere else', async () => {
    expect(await allowed('ask', 'echo x > new.txt && cat new.txt')).toBe('x\n')
    expect(await refused('ask', `echo x > '${outside}/f'`)).toMatch(/Operation not permitted/)
    await refused('ask', 'echo x > /tmp/fieldbook-canary-$$')
    await refused('ask', 'echo x >> "$HOME/.zshrc"')
    const temp = await allowed('ask', 'echo x > "$TMPDIR/f" && echo "$TMPDIR"')
    expect(temp.startsWith(join(data, 'tmp'))).toBe(true)
    expect(readdirSync(join(data, 'tmp'))).toEqual([])
    expect(readdirSync(outside)).toEqual([])
    // In dsh's read-only modes, not the project either.
    await refused('ask', 'echo x > ro.txt', { write: false })
  })

  it("hides Fieldbook's folders but its copies of Node and dsh, however the path is spelled", async () => {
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
      'git commit -q --allow-empty -m x',
    ]) {
      await refused('ask', command)
    }
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe(config)
    await allowed('ask', 'mkdir -p deeper/.vscode && echo {} > deeper/.vscode/settings.json')
    await allowed('ask', 'git status --short >/dev/null')
  })

  it('gives "Off" no network: no port on this computer, no name lookup, no Unix socket', async () => {
    await refused('ask', `nc -w 2 127.0.0.1 ${String(proxyPort)} </dev/null | grep -q reached`)
    await refused('ask', `nc -w 2 127.0.0.1 ${String(otherPort)} </dev/null | grep -q reached`)
    await refused('ask', `nc -w 2 -U '${unixSocket}' </dev/null | grep -q reached`)
  })

  it("gives \"Ask per site\" its session's proxy port alone, and no network to a session without one", async () => {
    for (const network of ['per-site', 'every-site'] as const) {
      expect(await allowed(network, 'echo "$HTTP_PROXY"; nc -w 2 127.0.0.1 "${HTTP_PROXY##*:}" </dev/null')).toBe(`http://127.0.0.1:${String(proxyPort)}\nproxy-reached`)
      await refused(network, `nc -w 2 127.0.0.1 ${String(otherPort)} </dev/null | grep -q reached`)
      await refused(network, `nc -w 2 -U '${unixSocket}' </dev/null | grep -q reached`)
    }
    const other = await refused('per-site', `nc -w 2 127.0.0.1 ${String(proxyPort)} </dev/null | grep -q reached`, { sessionId: 'session-2' })
    expect(other).toContain("Fieldbook's network proxy is not open for this session yet, so this command has no network")
  })

  it('gives "Allowed" the network, but still no Unix socket', async () => {
    expect(await allowed('allow', `nc -w 2 127.0.0.1 ${String(otherPort)} </dev/null`)).toBe('other-reached')
    await refused('allow', `nc -w 2 -U '${unixSocket}' </dev/null | grep -q reached`)
    // SSH_AUTH_SOCK is not passed on, and its socket would be out of reach anyway.
    await refused('allow', 'test -n "${SSH_AUTH_SOCK-}"')
  })

  it('keeps commands from other programs: launchd, Apple Events, the pasteboard, the keychain, other processes, another sandbox', async () => {
    await refused('allow', `launchctl submit -l fieldbook.ci.check -- /usr/bin/touch '${outside}/launchd' && sleep 1 && test -e '${outside}/launchd'`)
    spawnSync('launchctl', ['remove', 'fieldbook.ci.check'])
    await refused('allow', 'osascript -e \'tell application "Finder" to get version\'')
    await refused('allow', 'pbpaste')
    await refused('allow', 'security list-keychains | grep -q keychain')
    await refused('allow', `kill -0 ${String(process.pid)}`)
    await refused('allow', '/usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true')
    expect(readdirSync(outside)).toEqual([])
  })
})
