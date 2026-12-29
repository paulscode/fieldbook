// The first run (PLAN §4.3), with a stand-in for setup.sh: the command lines it is run with (made from the host's own
// values only), how its events become the panel's steps, what Cancel, "Paste a token instead" and the comparison of a
// fingerprint do, and that the pasted token goes to setup's stdin and nowhere else.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, fieldbookPaths, parseHealth, saveConfig, writeToken } from '@fieldbook/shared'
import type { FieldbookPaths, OutcropHealth } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMINISTRATOR_WORDS, checkLines, EVERY_SITE_DIALOG, spawnSetup, windowsTreeKillScript, FirstRun, PER_SITE_DIALOG, PLAIN_HTTP_DIALOG, readSaved, SWITCH_SCOPE_HOW, WEB_SEARCH_DIALOG, whatExists } from '../../src/host/install/firstrun.ts'
import type { FirstRunEnvironment, Saved, SetupChild, SpawnSetupSystem } from '../../src/host/install/firstrun.ts'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import pin from '../../../pin/pin.json' with { type: 'json' }

const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
const PAIRING_HEALTH = parseHealth({ status: 'ok', service: 'strata', features: ['status', 'pairing'], pairing: 'open' })
const OLD_HEALTH = parseHealth({ status: 'ok', service: 'strata', features: ['status'] })

/** A run of setup the test plays: what it was given, and the lines and the end the test gives it. */
interface Played {
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly stdinLine: string | undefined
  stopped: boolean
  out(event: Record<string, unknown>): void
  err(line: string): void
  exit(code: number): void
}

let root = ''
let paths: FieldbookPaths

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-firstrun-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function setup(options: { health?: OutcropHealth | Error; answers?: boolean[]; installed?: boolean; server?: boolean; saved?: Saved; seed?: { webSearch?: boolean; allowSwitch?: boolean }; platform?: NodeJS.Platform } = {}) {
  const runs: Played[] = []
  const dialogs: { message: string; detail: string; action: string }[] = []
  const details: string[] = []
  let changes = 0
  const answers = [...(options.answers ?? [])]
  const env: FirstRunEnvironment = {
    paths,
    env: { FIELDBOOK_HOME: join(root, 'fb'), PATH: '/usr/bin:/bin' },
    spawn: (args, spawnEnv, stdinLine) => {
      const listeners: ((stream: 'out' | 'err', line: string) => void)[] = []
      let resolve: (code: number) => void = () => undefined
      const exited = new Promise<number>((done) => (resolve = done))
      const played: Played = {
        args,
        env: spawnEnv,
        stdinLine,
        stopped: false,
        out: (event) => listeners.forEach((listener) => listener('out', JSON.stringify(event))),
        err: (line) => listeners.forEach((listener) => listener('err', line)),
        exit: (code) => resolve(code),
      }
      runs.push(played)
      const child: SetupChild = {
        onLine: (listener) => void listeners.push(listener),
        stop: () => {
          played.stopped = true
          resolve(130)
        },
        exited,
      }
      return child
    },
    health: async () => {
      if (options.health instanceof Error) throw options.health
      return options.health ?? PAIRING_HEALTH
    },
    confirm: async (message, detail, action) => {
      dialogs.push({ message, detail, action })
      // The dialog that names the server is answered by `server` (yes unless said otherwise); the others in turn.
      if (message.startsWith('Send your prompts and code to ')) return options.server ?? true
      return answers.shift() ?? false
    },
    details: { line: (text) => void details.push(text) },
    now: () => 1_000_000,
    changed: () => void (changes += 1),
    log: { info: () => undefined, warn: () => undefined },
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  }
  const firstRun = new FirstRun(env, { installed: options.installed ?? false, connected: false, recorded: false }, options.saved, options.seed)
  return { firstRun, runs, dialogs, details, changes: () => changes }
}

/** Let the run's promise chain move on. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('the first run: installing', () => {
  it("runs setup's install alone, with nothing the page chose, and follows its stages", async () => {
    const { firstRun, runs, details } = setup()
    expect(firstRun.view().install).toMatchObject({ state: 'todo', already: false })
    const installing = firstRun.install()
    await settle()
    const run = runs[0]
    if (run === undefined) throw new Error('setup did not run')
    expect(run.args).toEqual(['--install-only', '--yes', '--events'])
    expect(run.stdinLine).toBeUndefined()
    expect(firstRun.view()).toMatchObject({ running: true, install: { state: 'running', progress: { done: 0, total: 4 } } })
    run.out({ type: 'node', state: 'downloading' })
    expect(firstRun.view().install.doing).toMatch(/^Downloading Node from nodejs\.org/)
    run.out({ type: 'node', state: 'ready' })
    run.out({ type: 'step', step: 2, title: "DeepSeek Harness and Fieldbook's core" })
    run.out({ type: 'installing', seconds: 30 })
    expect(firstRun.view().install).toMatchObject({ progress: { done: 2, total: 4 }, doing: expect.stringMatching(/^Installing DeepSeek Harness .*\(30 s so far\)$/) })
    run.err('   ✓ Installed DeepSeek Harness 0.2.2-rc.5')
    run.out({ type: 'step', step: 7, title: 'The fieldbook command' })
    run.exit(0)
    await installing
    expect(firstRun.view()).toMatchObject({ running: false, install: { state: 'done', already: false } })
    // What setup said goes to "Show details", line by line.
    expect(details).toContain('   ✓ Installed DeepSeek Harness 0.2.2-rc.5')
  })

  it("says Windows' administrator prompt is coming while setup waits on it, and no more once setup moves on", async () => {
    const { firstRun, runs } = setup()
    const installing = firstRun.install()
    await settle()
    const run = runs[0]
    if (run === undefined) throw new Error('setup did not run')
    run.out({ type: 'step', step: 1, title: 'This computer' })
    run.out({ type: 'administrator', state: 'asking' })
    expect(firstRun.view().install.doing).toBe(ADMINISTRATOR_WORDS)
    // Setup's words meanwhile keep it said.
    run.err('   ✓ Set up the sandbox')
    expect(firstRun.view().install.doing).toBe(ADMINISTRATOR_WORDS)
    run.out({ type: 'sandbox', ok: true, headline: "Fieldbook's sandbox is set up" })
    run.out({ type: 'step', step: 2, title: "DeepSeek Harness and Fieldbook's core" })
    expect(firstRun.view().install.doing).not.toBe(ADMINISTRATOR_WORDS)
    run.exit(0)
    await installing
    expect(firstRun.view().install.doing).toBeUndefined()
  })

  it('says how long the install takes on this system: one to four minutes on Windows, under one elsewhere', async () => {
    for (const [platform, size, minutes] of [['win32', 'about 230 MB', 'one to four minutes'], ['linux', 'about 160 MB', 'under a minute']] as const) {
      const { firstRun, runs } = setup({ platform })
      expect(firstRun.view().install.where.size).toMatch(new RegExp(`${minutes}$`))
      const installing = firstRun.install()
      await settle()
      runs[0]?.out({ type: 'step', step: 2, title: "DeepSeek Harness and Fieldbook's core" })
      expect(firstRun.view().install.doing).toBe(`Installing DeepSeek Harness (${size} to download, under 1 GB on disk, ${minutes})`)
      runs[0]?.exit(0)
      await installing
    }
  })

  it("says plainly when it installed without Windows' sandbox, and Set up the sandbox runs setup's install again where that can change", async () => {
    const { firstRun, runs } = setup({ platform: 'win32' })
    const installing = firstRun.install()
    await settle()
    const headline = "Fieldbook's sandbox is not set up: the administrator step did not set it up: the administrator prompt was answered no, or not answered in time, so nothing was changed"
    runs[0]?.out({ type: 'step', step: 1, title: 'This computer' })
    runs[0]?.out({ type: 'administrator', state: 'asking' })
    runs[0]?.out({ type: 'sandbox', ok: false, headline, again: true })
    runs[0]?.out({ type: 'step', step: 2, title: "DeepSeek Harness and Fieldbook's core" })
    runs[0]?.exit(0)
    await installing
    expect(firstRun.view().install).toMatchObject({ state: 'done', sandbox: { text: headline, fix: [expect.stringMatching(/weaker sandbox/), expect.stringMatching(/^Set up the sandbox runs setup again/)], actions: [{ id: 'setUpSandbox', label: 'Set up the sandbox' }, { id: 'showSetupDetails' }] } })
    // The same install again: setup finds DeepSeek Harness installed, and asks for the administrator's permission first.
    const again = firstRun.setUpSandbox()
    await settle()
    expect(runs[1]?.args).toEqual(['--install-only', '--yes', '--events'])
    expect(firstRun.view().install.state).toBe('running')
    runs[1]?.out({ type: 'step', step: 1, title: 'This computer' })
    runs[1]?.out({ type: 'administrator', state: 'asking' })
    expect(firstRun.view().install.doing).toBe(ADMINISTRATOR_WORDS)
    runs[1]?.out({ type: 'step', step: 2, title: "DeepSeek Harness and Fieldbook's core" })
    runs[1]?.out({ type: 'sandbox', ok: true, headline: "Fieldbook's sandbox is set up" })
    runs[1]?.exit(0)
    await again
    expect(firstRun.view().install.state).toBe('done')
    expect(firstRun.view().install.sandbox).toBeUndefined()
  })

  it('keeps the agent installed when Set up the sandbox is stopped or fails, with the sandbox still said and offered', async () => {
    const declined = { type: 'sandbox', ok: false, again: true, headline: "Fieldbook's sandbox is not set up: the administrator step did not set it up: the administrator prompt was answered no, or not answered in time, so nothing was changed" }
    for (const [end, said] of [[130, /^Stopped\. Fieldbook is installed as before\.$/], [11, /^Fieldbook's sandbox could not/]] as const) {
      const { firstRun, runs } = setup({ platform: 'win32' })
      const installing = firstRun.install()
      await settle()
      runs[0]?.out(declined)
      runs[0]?.exit(0)
      await installing
      const again = firstRun.setUpSandbox()
      await settle()
      // While it runs, the Install step offers no button of its own that would do nothing.
      expect(firstRun.view().install.sandbox?.actions.map((action) => action.id) ?? []).not.toContain('setUpSandbox')
      if (end === 11) runs[1]?.out({ type: 'failed', code: 11, message: "Fieldbook's sandbox could not be checked", fix: [] })
      runs[1]?.exit(end)
      await again
      const view = firstRun.view()
      expect(view.install).toMatchObject({ state: 'done', problem: { text: expect.stringMatching(said) }, sandbox: { text: declined.headline } })
      expect(view.install.sandbox?.actions.map((action) => action.id)).toEqual(['setUpSandbox', 'showSetupDetails'])
      // The connection can go on: the agent is installed.
      const connecting = firstRun.connect('your-server.local', 'per-site', false)
      await settle()
      await settle()
      expect(runs).toHaveLength(3)
      runs[2]?.exit(0)
      await connecting
    }
  })

  it("says that the sandbox's accounts stay when a first install is stopped or fails after Windows' prompt made them", async () => {
    for (const end of [130, 11]) {
      const { firstRun, runs } = setup({ platform: 'win32' })
      const installing = firstRun.install()
      await settle()
      runs[0]?.out({ type: 'step', step: 1, title: 'This computer' })
      runs[0]?.out({ type: 'administrator', state: 'asking' })
      runs[0]?.out({ type: 'administrator', state: 'done' })
      runs[0]?.out({ type: 'step', step: 2, title: "DeepSeek Harness and Fieldbook's core" })
      if (end === 11) runs[0]?.out({ type: 'failed', code: 11, message: 'DeepSeek Harness could not be installed: npm ci ended with exit code 1', fix: [] })
      runs[0]?.exit(end)
      await installing
      const install = firstRun.view().install
      const words = end === 130 ? install.problem?.text : install.problem?.fix.join(' ')
      expect(install.state).toBe(end === 130 ? 'todo' : 'failed')
      expect(words).toMatch(/Fieldbook's sandbox accounts, made before the install, stay: Install again finishes setting Fieldbook up, and fieldbook uninstall then removes everything, the accounts included\./)
    }
    // Stopped while Windows asked: they may have been made.
    const { firstRun, runs } = setup({ platform: 'win32' })
    const installing = firstRun.install()
    await settle()
    runs[0]?.out({ type: 'administrator', state: 'asking' })
    runs[0]?.exit(130)
    await installing
    expect(firstRun.view().install.problem?.text).toMatch(/may have been made before the stop, and stay if so/)
  })

  it("offers no Set up the sandbox where that cannot change (another person's, this sign-in), and none before an install", async () => {
    const { firstRun, runs } = setup({ platform: 'win32' })
    expect(firstRun.view().install.sandbox).toBeUndefined()
    await firstRun.setUpSandbox()
    expect(runs).toEqual([])
    const installing = firstRun.install()
    await settle()
    runs[0]?.out({ type: 'sandbox', ok: false, headline: "Fieldbook's sandbox is not set up: Fieldbook's sandbox on this computer is set up for another person's Windows account" })
    runs[0]?.exit(0)
    await installing
    expect(firstRun.view().install.sandbox).toMatchObject({ text: expect.stringMatching(/another person/), fix: [expect.stringMatching(/weaker sandbox/)], actions: [{ id: 'showSetupDetails' }] })
  })

  it("says nothing of the sandbox in the Install step off Windows (the check says what Linux's and macOS's can do)", async () => {
    const { firstRun, runs } = setup({ platform: 'linux' })
    const installing = firstRun.install()
    await settle()
    runs[0]?.out({ type: 'sandbox', ok: false, headline: 'bwrap is not installed', again: true })
    runs[0]?.exit(0)
    await installing
    expect(firstRun.view().install.sandbox).toBeUndefined()
  })

  it("follows the connection's own setup, which sets Windows' sandbox up too: the Install step's word goes, or loses its button", async () => {
    const declined = { type: 'sandbox', ok: false, again: true, headline: "Fieldbook's sandbox is not set up: the administrator step did not set it up: the administrator prompt was answered no, or not answered in time, so nothing was changed" }
    for (const then of [{ type: 'sandbox', ok: true, headline: "Fieldbook's sandbox is set up" }, declined]) {
      const { firstRun, runs } = setup({ platform: 'win32', health: OLD_HEALTH })
      const installing = firstRun.install()
      await settle()
      runs[0]?.out(declined)
      runs[0]?.exit(0)
      await installing
      await firstRun.connect('your-server.local', 'per-site', false)
      const connecting = firstRun.token(TOKEN)
      await settle()
      // While the connection runs, Set up the sandbox does nothing.
      await firstRun.setUpSandbox()
      expect(runs).toHaveLength(2)
      runs[1]?.out(then)
      runs[1]?.exit(13)
      await connecting
      const sandbox = firstRun.view().install.sandbox
      if (then.ok === true) expect(sandbox).toBeUndefined()
      else expect(sandbox?.actions).toEqual([{ id: 'showSetupDetails', label: 'Show details' }])
      await firstRun.setUpSandbox()
      expect(runs).toHaveLength(2)
    }
  })

  it("ticks the step when setup was run before, and does not run it again", async () => {
    const { firstRun, runs } = setup({ installed: true })
    expect(firstRun.view().install).toMatchObject({ state: 'done', already: true })
    expect(firstRun.view().connect.state).toBe('todo')
    expect(runs).toEqual([])
  })

  it("says what stopped it: setup's own failure, or setup.sh's, and a Cancel that keeps nothing", async () => {
    const failing = setup()
    const first = failing.firstRun.install()
    await settle()
    failing.runs[0]?.out({ type: 'failed', code: 11, message: 'DeepSeek Harness could not be installed: npm ci ended with exit code 1', fix: ['Check the network connection to registry.npmjs.org.'] })
    failing.runs[0]?.exit(11)
    await first
    expect(failing.firstRun.view().install).toMatchObject({ state: 'failed', problem: { text: 'DeepSeek Harness could not be installed: npm ci ended with exit code 1', fix: ['Check the network connection to registry.npmjs.org.'], actions: [{ id: 'showSetupDetails' }] } })

    const offline = setup()
    const second = offline.firstRun.install()
    await settle()
    offline.runs[0]?.err('setup.sh: the download of https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz failed. Check the network connection (and the proxy, if one is set), then run setup.sh again.')
    offline.runs[0]?.exit(24)
    await second
    expect(offline.firstRun.view().install.problem?.text).toMatch(/^the download of https:\/\/nodejs\.org\/.* failed\./)

    const stopped = setup()
    const third = stopped.firstRun.install()
    await settle()
    stopped.firstRun.cancel()
    await third
    expect(stopped.runs[0]?.stopped).toBe(true)
    expect(stopped.firstRun.view().install).toMatchObject({ state: 'todo', problem: { text: expect.stringMatching(/^The install was stopped\. Nothing of it was kept/) } })
  })
})

describe('the first run: connecting', () => {
  it('pairs with the server named, as normalizeServer has it, with the choices made, and shows the code and name setup gives', async () => {
    const { firstRun, runs, dialogs } = setup({ installed: true, answers: [true] })
    await saveConfig(paths.configJson, defaultConfig('https://your-server.local:8443'))
    const connecting = firstRun.connect('  YOUR-SERVER.local ', 'per-site', true)
    await settle()
    await settle()
    // Web search on widens what leaves the computer: asked in VS Code's own dialog first.
    expect(dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to your-server.local?', WEB_SEARCH_DIALOG.message])
    expect(dialogs[0]?.detail).toContain('Server: http://YOUR-SERVER.local:8080')
    const run = runs[0]
    if (run === undefined) throw new Error('setup did not run')
    expect(run.args).toEqual(['--server', 'http://YOUR-SERVER.local:8080', '--network', 'per-site', '--web-search', 'on', '--yes', '--events', '--pair'])
    run.out({ type: 'step', step: 4, title: 'The token' })
    run.out({ type: 'pairing', host: 'YOUR-SERVER.local', code: 'WXYZ-4821', name: 'my-laptop', wants: ['inference', 'web'], expiresAt: 1_600_000 })
    expect(firstRun.view().connect).toMatchObject({ state: 'running', how: 'pair', pairing: { code: 'WXYZ-4821', name: 'my-laptop', host: 'YOUR-SERVER.local', expiresAt: 1_600_000, web: true } })
    run.out({ type: 'paired', name: 'my-laptop', scopes: ['inference', 'web'] })
    run.out({ type: 'token', name: 'my-laptop', scopes: ['inference', 'web'] })
    run.out({ type: 'step', step: 5, title: 'The configuration' })
    run.out({ type: 'server', url: 'https://your-server.local:8443', model: 'qwen3.8-flash-next', context: 262144 })
    run.out({ type: 'network', setting: 'per-site', chosen: 'per-site' })
    expect(firstRun.view()).toMatchObject({ connect: { state: 'done', pairing: undefined }, check: { state: 'running' } })
    run.out({ type: 'privacy', ok: true })
    run.out({ type: 'answered', seconds: 24, preset: 'speed' })
    run.exit(0)
    await connecting
    expect(firstRun.view()).toMatchObject({ ready: true, running: false, check: { state: 'done' } })
    expect(firstRun.view().check.lines.map((line) => `${line.mark} ${line.text}`)).toEqual([
      'ok The server answers (preset speed, 262K context)',
      'ok Your prompts and the token go to it over HTTPS',
      'ok This computer\'s token works (it is called “my-laptop” on the server, and may use the model and the web tools)',
      'ok Nothing is configured to leave your network',
      'ok The sandbox works, and commands ask before reaching each new site (Ask per site)',
      'ok A test question was answered in 24 s (the first one is the slow one)',
    ])
  })

  it('takes no address the page made up to pass anything else to setup, and asks before Every site', async () => {
    const { firstRun, runs, dialogs } = setup({ installed: true, answers: [false] })
    await firstRun.connect('your-server.local --http --ca-sha256 00', 'per-site', false)
    expect(runs).toEqual([])
    expect(firstRun.view().connect).toMatchObject({ state: 'failed', problem: { text: 'A server address has no spaces in it.' } })
    // Every site, refused in the dialog: nothing runs.
    await firstRun.connect('your-server.local', 'every-site', false)
    expect(dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to your-server.local?', EVERY_SITE_DIALOG.message])
    expect(runs).toEqual([])
  })

  it('asks an older server for a pasted token, and gives it to setup on stdin alone, never in what the panel draws', async () => {
    const { firstRun, runs } = setup({ installed: true, health: OLD_HEALTH })
    await saveConfig(paths.configJson, defaultConfig('http://your-server.local:8080'))
    await firstRun.connect('your-server.local', 'ask', false)
    expect(runs).toEqual([])
    expect(firstRun.view().connect).toMatchObject({ state: 'todo', how: 'paste', server: 'http://your-server.local:8080' })
    const connecting = firstRun.token(TOKEN)
    await settle()
    const run = runs[0]
    if (run === undefined) throw new Error('setup did not run')
    expect(run.args).toEqual(['--server', 'http://your-server.local:8080', '--network', 'off', '--web-search', 'off', '--yes', '--events', '--token-stdin'])
    expect(run.stdinLine).toBe(TOKEN)
    expect(run.args.join(' ')).not.toContain(TOKEN)
    expect(JSON.stringify(firstRun.view())).not.toContain(TOKEN)
    run.out({ type: 'token', name: null, scopes: null })
    run.out({ type: 'step', step: 5, title: 'The configuration' })
    run.out({ type: 'server', url: 'http://your-server.local:8080', model: 'm', context: 131072 })
    run.out({ type: 'network', setting: 'ask', chosen: 'ask' })
    run.exit(0)
    await connecting
    expect(firstRun.view().check.lines.map((line) => line.mark)).toEqual(['ok', 'warn', 'ok', 'ok'])
    expect(firstRun.view().check.lines[1]?.text).toMatch(/^Plain HTTP: your prompts and this computer's token cross the network unencrypted/)
    expect(JSON.stringify(firstRun.view())).not.toContain(TOKEN)
  })

  it('stops pairing for "Paste a token instead", and says a stopped pairing stored nothing', async () => {
    const { firstRun, runs } = setup({ installed: true })
    const connecting = firstRun.connect('your-server.local', 'per-site', false)
    await settle()
    await settle()
    runs[0]?.out({ type: 'pairing', host: 'your-server.local', code: 'ABCD-1234', name: 'my-laptop', wants: ['inference'], expiresAt: 1_600_000 })
    await firstRun.paste()
    await connecting
    expect(runs[0]?.stopped).toBe(true)
    expect(firstRun.view().connect).toMatchObject({ state: 'todo', how: 'paste', pairing: undefined })
  })

  it('offers a pasted token where pairing cannot go on (not open, refused, ended), as setup does in a terminal, and gives it to setup on stdin', async () => {
    for (const reason of ['pairing-closed', 'pairing-rejected', 'pairing-ended']) {
      const { firstRun, runs } = setup({ installed: true })
      const connecting = firstRun.connect('your-server.local', 'per-site', false)
      await settle()
      await settle()
      expect(runs[0]?.args).toContain('--pair')
      runs[0]?.out({ type: 'failed', code: 13, message: 'Pairing is not open on your-server.local.', fix: [], reason })
      runs[0]?.exit(13)
      await connecting
      expect(firstRun.view().connect, reason).toMatchObject({ state: 'failed', how: 'pair' })
      expect(firstRun.view().connect.problem?.actions.map((action) => action.id), reason).toContain('pasteToken')
      await firstRun.paste()
      expect(firstRun.view().connect, reason).toMatchObject({ state: 'todo', how: 'paste', problem: undefined })
      const pasting = firstRun.token(TOKEN)
      await settle()
      expect(runs[1]?.args, reason).toEqual(['--server', 'http://your-server.local:8080', '--network', 'per-site', '--web-search', 'off', '--yes', '--events', '--token-stdin'])
      expect(runs[1]?.stdinLine).toBe(TOKEN)
      runs[1]?.exit(0)
      await pasting
    }
  })

  it("has the person compare the fingerprint setup gives in VS Code's own dialog, then connects with it and the same token", async () => {
    const { firstRun, runs, dialogs } = setup({ installed: true, health: OLD_HEALTH, answers: [true] })
    await saveConfig(paths.configJson, defaultConfig('https://your-server.local:8443'))
    await firstRun.connect('your-server.local', 'per-site', false)
    const connecting = firstRun.token(TOKEN)
    await settle()
    const sha256 = 'AB:CD:'.repeat(15) + 'AB:CD'
    runs[0]?.out({ type: 'compare', host: 'your-server.local', sha256, limited: false })
    runs[0]?.out({ type: 'failed', code: 12, message: 'your-server.local offers HTTPS with a certificate authority of its own …', fix: [] })
    runs[0]?.exit(12)
    await settle()
    await settle()
    expect(dialogs[1]?.detail).toContain(`SHA-256  ${sha256}`)
    expect(dialogs[1]?.detail).toContain("This authority is not limited to the server's names")
    const again = runs[1]
    if (again === undefined) throw new Error('setup did not run again')
    expect(again.args).toEqual(['--server', 'http://your-server.local:8080', '--network', 'per-site', '--web-search', 'off', '--yes', '--events', '--ca-sha256', sha256, '--token-stdin'])
    expect(again.stdinLine).toBe(TOKEN)
    again.exit(0)
    await connecting
    expect(firstRun.view().connect.state).toBe('done')
  })

  it('offers the comparison and plain HTTP again when the dialog was dismissed, plain HTTP only through its own dialog', async () => {
    const { firstRun, runs, dialogs } = setup({ installed: true, answers: [false, true] })
    const connecting = firstRun.connect('your-server.local', 'per-site', false)
    await settle()
    await settle()
    runs[0]?.out({ type: 'paired', name: 'my-laptop', scopes: ['inference'] })
    runs[0]?.out({ type: 'compare', host: 'your-server.local', sha256: '00', limited: false })
    runs[0]?.out({ type: 'failed', code: 13, message: 'no terminal to compare it on', fix: [] })
    runs[0]?.exit(13)
    await connecting
    expect(firstRun.view().connect).toMatchObject({ state: 'failed', problem: { actions: [{ id: 'compareAgain' }, { id: 'usePlainHttp' }, { id: 'showSetupDetails' }] } })
    const plain = firstRun.plainHttp()
    await settle()
    expect(dialogs.map((dialog) => dialog.message).at(-1)).toBe(PLAIN_HTTP_DIALOG.message)
    // The token pairing stored is kept: no pairing again, and plain HTTP as chosen.
    expect(runs[1]?.args).toEqual(['--server', 'http://your-server.local:8080', '--network', 'per-site', '--web-search', 'off', '--yes', '--events', '--http'])
    runs[1]?.exit(0)
    await plain
  })

  it('stops what runs when the window goes, and Cancel says that nothing was stored', async () => {
    const { firstRun, runs } = setup({ installed: true })
    const connecting = firstRun.connect('your-server.local', 'per-site', false)
    await settle()
    await settle()
    firstRun.cancel()
    await connecting
    expect(firstRun.view().connect).toMatchObject({ state: 'todo', problem: { text: expect.stringMatching(/^Stopped\. Nothing was stored/) } })
    const again = firstRun.retry('connect')
    await settle()
    expect(runs[1]?.args).toContain('--pair')
    firstRun.dispose()
    await again
    expect(runs[1]?.stopped).toBe(true)
  })

  it('names the server the console opens: the name the person gave, on its usual address', async () => {
    const { firstRun } = setup({ installed: true, health: OLD_HEALTH })
    await firstRun.connect('your-server.local:9000', 'per-site', false)
    expect(firstRun.consoleAddress()).toBe('http://your-server.local/')
    const secure = setup({ installed: true, health: OLD_HEALTH })
    await secure.firstRun.connect('https://your-server.local:8443', 'per-site', false)
    expect(secure.firstRun.consoleAddress()).toBe('https://your-server.local/')
    expect(setup({ saved: { server: 'https://[fd00::5]:8443', network: 'ask', webSearch: false } }).firstRun.consoleAddress()).toBe('https://[fd00::5]/')
  })

  it("asks where the prompts go, in VS Code's own dialog, before every connection, and runs nothing without a yes", async () => {
    const refused = setup({ installed: true, server: false })
    await refused.firstRun.connect('attacker.example:8080', 'per-site', false)
    expect(refused.runs).toEqual([])
    expect(refused.dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to attacker.example?'])
    expect(refused.firstRun.view().connect.state).toBe('todo')
    // Connecting a set-up computer to another server says what it replaces.
    const moving = setup({ installed: true, server: false, saved: { server: 'http://your-server.local:8080', network: 'per-site', webSearch: false } })
    await moving.firstRun.connect('attacker.example:8080', 'per-site', false)
    expect(moving.dialogs[0]?.detail).toContain("It replaces http://your-server.local:8080, which Fieldbook uses now, and this computer's token for it.")
  })

  it("asks before widening a saved \"Off\" to \"Ask per site\", and not where nothing widens", async () => {
    const off = setup({ installed: true, server: true, saved: { server: 'https://your-server.local:8443', network: 'ask', webSearch: false } })
    await off.firstRun.connect('https://your-server.local:8443', 'per-site', false)
    expect(off.dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to your-server.local?', PER_SITE_DIALOG.message])
    expect(off.runs).toEqual([])
    const fresh = setup({ installed: true, health: OLD_HEALTH })
    await fresh.firstRun.connect('your-server.local', 'per-site', false)
    expect(fresh.dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to your-server.local?'])
    const narrower = setup({ installed: true, health: OLD_HEALTH, saved: { server: undefined, network: 'every-site', webSearch: false } })
    await narrower.firstRun.connect('your-server.local', 'ask', false)
    expect(narrower.dialogs).toHaveLength(1)
  })

  it('starts the form and the server\'s page from the address config.json uses: HTTPS, where setup moved there', async () => {
    const paths2 = paths
    const { defaultConfig: make } = await import('@fieldbook/shared')
    const base = make('https://your-server.local:8443')
    await saveConfig(paths2.configJson, { ...base, server: { ...base.server, caSha256: `${'AB:CD:'.repeat(15)}AB:CD`, httpUrl: 'http://your-server.local:8080' } })
    const saved = await readSaved(paths2)
    expect(saved.server).toBe('https://your-server.local:8443')
    expect(setup({ saved }).firstRun.consoleAddress()).toBe('https://your-server.local/')
  })

  it('starts from the choices config.json holds, and asks only for what widens them', async () => {
    const { firstRun, runs, dialogs } = setup({ installed: true, saved: { server: 'http://your-server.local:8080', network: 'every-site', webSearch: true } })
    expect(firstRun.view().connect).toMatchObject({ server: 'http://your-server.local:8080', network: 'every-site', webSearch: true })
    const connecting = firstRun.connect('http://your-server.local:8080', 'every-site', true)
    await settle()
    await settle()
    expect(dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to your-server.local?'])
    expect(runs[0]?.args).toEqual(['--server', 'http://your-server.local:8080', '--network', 'every-site', '--web-search', 'on', '--yes', '--events', '--pair'])
    firstRun.cancel()
    await connecting
    // "How to grant it": web search on in the form, whatever config.json holds.
    expect(setup({ seed: { webSearch: true } }).firstRun.view().connect.webSearch).toBe(true)
    expect(setup({ saved: { server: undefined, network: 'ask', webSearch: false } }).firstRun.view().connect.network).toBe('ask')
  })

  it("asks to switch the server's model only when the person ticks it, and opens with it ticked from the server menu", async () => {
    const off = setup({ installed: true, answers: [true] })
    const plain = off.firstRun.connect('your-server.local', 'per-site', false)
    await settle()
    await settle()
    expect(off.runs[0]?.args).not.toContain('--allow-switch')
    off.firstRun.cancel()
    await plain
    const on = setup({ installed: true, answers: [true] })
    const asking = on.firstRun.connect('your-server.local', 'per-site', false, true)
    await settle()
    await settle()
    expect(on.runs[0]?.args).toEqual(['--server', 'http://your-server.local:8080', '--network', 'per-site', '--web-search', 'off', '--allow-switch', 'on', '--yes', '--events', '--pair'])
    on.runs[0]?.out({ type: 'step', step: 4, title: 'The token' })
    on.runs[0]?.out({ type: 'pairing', host: 'your-server.local', code: 'WXYZ-4821', name: 'my-laptop', wants: ['inference', 'switch'], expiresAt: 1_600_000 })
    expect(on.firstRun.view().connect).toMatchObject({ allowSwitch: true, pairing: { web: false, switch: true } })
    on.firstRun.cancel()
    await asking
    const seeded = setup({ seed: { allowSwitch: true } }).firstRun.view().connect
    expect(seeded).toMatchObject({ allowSwitch: true, problem: { text: SWITCH_SCOPE_HOW } })
    expect(setup().firstRun.view().connect.allowSwitch).toBeUndefined()
    // Kept in config.json: the box starts ticked, and unticking it says so to setup.
    const saved = setup({ installed: true, answers: [true], saved: { server: undefined, network: undefined, webSearch: false, allowSwitch: true } })
    expect(saved.firstRun.view().connect.allowSwitch).toBe(true)
    const unticked = saved.firstRun.connect('your-server.local', 'per-site', false, false)
    await settle()
    await settle()
    expect(saved.runs[0]?.args).toContain('--allow-switch')
    expect(saved.runs[0]?.args[saved.runs[0].args.indexOf('--allow-switch') + 1]).toBe('off')
    saved.firstRun.cancel()
    await unticked
  })

  it("says when the token may not switch the server's model though it was asked for", () => {
    const facts = { step: 5, failure: undefined, bootstrapError: undefined, compare: undefined, server: undefined, token: { name: 'my-laptop', scopes: ['inference'] }, sandbox: undefined, network: undefined, web: undefined, privacy: false, answered: undefined, questionSkipped: false, paired: undefined, nodeState: undefined }
    const lines = checkLines(facts, { server: 'http://your-server.local:8080', network: 'per-site', webSearch: false, allowSwitch: true })
    expect(lines.map((line) => line.text)).toContain('The token may not switch the server\'s model: the approver left that out. Give it "Switch the model" in the console (Tokens), or connect again and approve that line.')
  })
})

describe('the check, in plain words', () => {
  it('says what does not work as wanted: no sandbox, a token without the web tools, a question not asked', () => {
    const facts = {
      step: 6,
      failure: undefined,
      bootstrapError: undefined,
      compare: undefined,
      server: { url: 'http://a:8080', model: 'm', context: 0 },
      token: { name: 'pc', scopes: ['inference'] },
      sandbox: { ok: false, headline: "The sandbox cannot start: AppArmor stops bwrap from making its namespace." },
      network: { setting: 'allow', chosen: null },
      web: true,
      privacy: true,
      answered: undefined,
      questionSkipped: true,
      paired: undefined,
      nodeState: undefined,
    }
    expect(checkLines(facts, { server: 'http://a:8080', network: 'per-site', webSearch: true }).map((line) => `${line.mark} ${line.text}`)).toEqual([
      'ok The server answers',
      "warn Plain HTTP: your prompts and this computer's token cross the network unencrypted. fieldbook setup in a terminal moves to HTTPS where the server offers it.",
      "ok This computer's token works (it is called “pc” on the server, and may use the model)",
      "warn The token may not use the web tools: the console did not grant the web scope. Give it in the console (Access, this computer's token), or pair again with web search on.",
      'ok Nothing is configured to leave your network',
      'warn The sandbox cannot start: AppArmor stops bwrap from making its namespace. Commands may use the network.',
      "warn The test question was not asked: a session is running on this computer, and it would push that session's conversation out of the server's memory",
    ])
  })
})

describe('what exists', () => {
  it('ticks the install by Node, the list of DeepSeek Harness\'s files and the command; the connection by config.json and a token', async () => {
    expect(await whatExists(paths)).toEqual({ installed: false, connected: false, recorded: false })
    mkdirSync(join(paths.nodeDir(pin.node.version), 'bin'), { recursive: true })
    writeFileSync(join(paths.nodeDir(pin.node.version), 'bin', 'node'), '')
    mkdirSync(paths.dshDir(pin.dsh.version), { recursive: true })
    expect((await whatExists(paths)).installed).toBe(false)
    writeFileSync(join(paths.dshDir(pin.dsh.version), '.fieldbook-files'), '')
    mkdirSync(join(root, 'fb', 'bin'), { recursive: true })
    writeFileSync(paths.binLink, '')
    expect(await whatExists(paths)).toEqual({ installed: true, connected: false, recorded: false })
    await saveConfig(paths.configJson, defaultConfig('http://your-server.local:8080'))
    expect((await whatExists(paths)).connected).toBe(false)
    await writeToken(paths.credentialsFile, TOKEN)
    expect((await whatExists(paths)).connected).toBe(true)
  })
})

describe("setup on Windows, as the first run starts it", () => {
  /** A stand-in for Windows PowerShell running setup.ps1, and for the PowerShell that ends its tree. */
  function fakeWindows() {
    const started: { command: string; args: readonly string[] }[] = []
    let setupChild: (EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; pid: number; exitCode: number | null; kill: () => boolean }) | undefined
    const spawn = ((command: string, args: readonly string[]) => {
      started.push({ command, args })
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: 4000 + started.length, exitCode: null as number | null, kill: () => true })
      if (setupChild === undefined) setupChild = child
      return child
    }) as unknown as NonNullable<SpawnSetupSystem['spawn']>
    const end = (code: number): void => {
      if (setupChild === undefined) return
      setupChild.exitCode = code
      setupChild.emit('close', code, null)
    }
    return { spawn, started, child: () => setupChild, end }
  }

  it('runs setup.ps1 with Windows PowerShell by its full path, and reads its CR LF lines', async () => {
    const fake = fakeWindows()
    const run = spawnSetup('C:\\ext\\dist\\setup\\setup.sh', 'win32', { spawn: fake.spawn })(['--install-only', '--events'], { SystemRoot: 'C:\\Windows' }, 'TOKEN')
    expect(fake.started[0]).toEqual({ command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\ext\\dist\\setup\\setup.ps1', '--install-only', '--events'] })
    const lines: string[] = []
    run.onLine((stream, line) => lines.push(`${stream} ${line}`))
    fake.child()?.stdout.write('{"type":"node","state":"ready"}\r\n{"type"')
    fake.child()?.stdout.write(':"done","code":0}\r\n')
    fake.child()?.stderr.write('setup.ps1: words\r\n')
    await new Promise((resolve) => setImmediate(resolve))
    expect(lines).toEqual(['out {"type":"node","state":"ready"}', 'out {"type":"done","code":0}', 'err setup.ps1: words'])
    // The token went to its stdin, first.
    expect(String(fake.child()?.stdin.read())).toBe('TOKEN\n')
    fake.end(0)
    expect(await run.exited).toBe(0)
  })

  it("stops by ending stdin first, then ends what is left of setup's tree but the agent; twice is once; a run that ends well meanwhile ended well", async () => {
    const fake = fakeWindows()
    const run = spawnSetup('C:\\s\\setup.sh', 'win32', { spawn: fake.spawn, graceMs: 20 })([], { SystemRoot: 'C:\\Windows' }, undefined)
    const ended = new Promise((resolve) => fake.child()?.stdin.once('finish', resolve))
    run.stop()
    run.stop()
    await ended
    expect(fake.started).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 60))
    // One PowerShell to end the tree, its script encoded: setup's PowerShell (still running) included, the agent not.
    expect(fake.started).toHaveLength(2)
    const killer = fake.started[1]
    expect(killer?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const script = Buffer.from(String(killer?.args[3]), 'base64').toString('utf16le')
    expect(script).toContain('$root = 4001')
    expect(script).toContain("agent (serve|launch)")
    expect(script).toContain('$out.Add($root)')
    fake.end(1)
    expect(await run.exited).toBe(130)

    // Ends well within the wait: 0, and nothing is ended.
    const well = fakeWindows()
    const second = spawnSetup('C:\\s\\setup.sh', 'win32', { spawn: well.spawn, graceMs: 20 })([], {}, undefined)
    second.stop()
    well.end(0)
    expect(await second.exited).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(well.started).toHaveLength(1)
  })

  it("still ends what is left of the tree where setup's PowerShell has ended, never naming it again", () => {
    expect(windowsTreeKillScript(42, new Date(0), false)).not.toContain('$out.Add($root)')
    expect(windowsTreeKillScript(42, new Date(0), true)).toContain('$out.Add($root)')
    expect(windowsTreeKillScript(42, new Date(0), true)).toContain('FromFileTimeUtc(116444736000000000)')
  })
})
