// fieldbook setup from the release bundle, as a person runs it, in a FIELDBOOK_HOME of the test's own, against the
// test server: a first run that stops (as one interrupted after its download, then at the server), a run that sets
// everything up (steps 1 to 7), a run that finds nothing to change though a socket of ssh's came meanwhile, doctor, a
// damaged guard repaired by fieldbook update, and uninstall, which leaves the folders as they were before. Nothing
// is downloaded: Node's archive is put where a download would have left it (FIELDBOOK_TEST_NODE_ARCHIVE), and npm
// installs DeepSeek Harness offline from npm's cache (npm_config_cache).
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentStatus, checkGuardPlugin, fieldbookPaths, readInstall, readStoppedOnPurpose, stopAgent } from '@fieldbook/shared'
import { integrationSettings } from '../../../../shared/test/integration/helpers.ts'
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

  function run(command: string, args: readonly string[]): Promise<Outcome> {
    return new Promise((resolve) => {
      const child = spawn(command, [...args], { cwd: home(), env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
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
  const fieldbook = (args: readonly string[]): Promise<Outcome> => run(join(fb(), 'bin', 'fieldbook'), args)

  beforeAll(() => {
    if (settings === undefined) return
    const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-setup.mjs')], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`the build of the bundle failed: ${built.stderr}`)
    bundle = join(REPO, 'dist', 'fieldbook-setup-0.1.0-linux')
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
    const good = await run(join(bundle, 'setup.sh'), ['--server', settings?.server ?? '', '--token-file', settings?.tokenFile ?? '', '--yes'])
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
    } finally {
      await Promise.all(sockets.map((each) => new Promise((resolve) => each.close(resolve))))
    }
    const doctor = await fieldbook(['doctor'])
    expect(doctor.stdout).toContain('Everything that matters works.')
    expect(doctor.code).toBe(0)
  })

  it('notes the server the token is for again when the same token is given for the same server by another name', async () => {
    const other = (settings?.server ?? '').replace('127.0.0.1', 'localhost')
    const renamed = await fieldbook(['setup', '--server', other, '--token-file', settings?.tokenFile ?? '', '--yes'])
    expect(renamed.code).toBe(0)
    expect(readFileSync(join(paths().dataDir, 'token-for'), 'utf8')).toBe(`${other.replace(/\/$/, '')}\n`)
    // Run again without the file, the token it has goes to that server, and doctor agrees.
    expect((await fieldbook(['setup', '--yes'])).code).toBe(0)
    expect((await fieldbook(['doctor'])).code).toBe(0)
    // And back, for the rest.
    expect((await fieldbook(['setup', '--server', settings?.server ?? '', '--token-file', settings?.tokenFile ?? '', '--yes'])).code).toBe(0)
  })

  it('repairs a damaged guard with fieldbook update, from the module built into the core, and stops the agent on purpose', async () => {
    const guard = join(paths().dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs')
    writeFileSync(guard, 'export default { name: "not the guard" }\n')
    const broken = await fieldbook(['doctor'])
    expect(broken.code).toBe(1)
    expect(broken.stdout).toContain("Run fieldbook update: it installs Fieldbook's core, and its guard, again.")
    const update = await fieldbook(['update'])
    expect(update.code).toBe(0)
    expect(update.stdout).toContain("✓ Repaired Fieldbook's core 0.1.0 and its pin files")
    expect(await checkGuardPlugin(guard)).toEqual([])
    expect(await readStoppedOnPurpose(paths())).toMatchObject({ by: 'fieldbook update' })
    expect((await fieldbook(['doctor'])).code).toBe(0)
    // Setup starts it again, and the supervisor takes the word back.
    const setup = await fieldbook(['setup', '--yes'])
    expect(setup.code).toBe(0)
    expect(await readStoppedOnPurpose(paths())).toBeUndefined()
  })

  it('removes everything with uninstall, and leaves the home and the folder around FIELDBOOK_HOME as they were', async () => {
    const removed = await fieldbook(['uninstall', '--purge', '--keep-token', '--yes'])
    expect(removed.stderr).toBe('')
    expect(removed.code).toBe(0)
    expect(removed.stdout).toContain('✓ Stopped the agent')
    expect(removed.stdout).toContain("None of Fieldbook's files are left.")
    expect(listing(home())).toEqual(before.home)
    expect(listing(place())).toEqual(before.place)
    expect(await processesIn(paths())).toEqual([])
    // The npm cache it was given stays: only the link to it went.
    expect(existsSync(NPM_CACHE ?? '')).toBe(true)
  })
})
