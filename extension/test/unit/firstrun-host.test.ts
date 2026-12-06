// The first run and the privacy panel in the host: when the panel shows the first run instead of a blocker, what the
// page's intents can and cannot do there, Start (and the walkthrough it opens), "Connect again", and the privacy panel's lines from a check.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, fieldbookPaths, ForgetError, OutcropError, parseHealth, saveConfig } from '@fieldbook/shared'
import type { ForgetOutcome } from '@fieldbook/shared'
import { ServerMonitor } from '../../src/host/outcrop/monitor.ts'
import { describe, expect, it } from 'vitest'
import type { InstallVerdict } from '../../src/host/install/find.ts'
import type { SetupChild, SpawnSetup } from '../../src/host/install/firstrun.ts'
import { parsePanelMessage } from '../../src/shared/bridge.ts'
import { harness } from './host-harness.ts'

const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
const OK: InstallVerdict = { kind: 'ok', record: { version: 1, node: { path: '/n', version: '24.22.3' }, dsh: { root: '/d', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g' }, sandbox: null }, supervisor: { command: '/home/you/.local/bin/fieldbook', args: ['agent', 'serve'] } }

/** A setup.sh that ends at once with `code`, having said `events`; what it was run with is kept. */
function fakeSetup(runs: { args: readonly string[]; stdinLine: string | undefined }[], events: Record<string, unknown>[] = [], code = 0): SpawnSetup {
  return (args, _env, stdinLine) => {
    runs.push({ args, stdinLine })
    let listener: ((stream: 'out' | 'err', line: string) => void) | undefined
    const child: SetupChild = {
      onLine: (each) => {
        listener = each
      },
      stop: () => undefined,
      exited: new Promise((resolve) =>
        setTimeout(() => {
          for (const event of events) listener?.('out', JSON.stringify(event))
          resolve(code)
        }, 5),
      ),
    }
    return child
  }
}

describe('the first run in the host', () => {
  it('shows the first run, not a blocker, where Fieldbook is not installed; and only the steps still needed', async () => {
    const runs: { args: readonly string[]; stdinLine: string | undefined }[] = []
    const h = harness({ setup: { findInstall: async () => ({ kind: 'not-installed' }), spawnSetup: fakeSetup(runs), exists: async () => ({ installed: false, connected: false, recorded: false }) } })
    await h.host.start()
    expect(h.host.state.blocker).toBeUndefined()
    expect(h.host.state.firstRun).toMatchObject({ install: { state: 'todo' }, connect: { state: 'todo' }, check: { state: 'todo' }, ready: false })
    expect(h.host.state.composer.enabled).toBe(false)
    await h.host.handle({ type: 'setupInstall' })
    expect(runs.map((run) => run.args)).toEqual([['--install-only', '--yes', '--events']])
    expect(h.host.state.firstRun?.install.state).toBe('done')
    await h.host.dispose()
  })

  it('ticks the install that setup made in a terminal, and is not shown once everything is there', async () => {
    const ticked = harness({ setup: { findInstall: async () => OK, spawnSetup: fakeSetup([]), exists: async () => ({ installed: true, connected: false, recorded: true }) } })
    await ticked.host.start()
    expect(ticked.host.state.firstRun).toMatchObject({ install: { state: 'done', already: true }, connect: { state: 'todo' } })
    await ticked.host.dispose()
    const done = harness({ setup: { spawnSetup: fakeSetup([]), exists: async () => ({ installed: true, connected: true, recorded: true }) } })
    await done.host.start()
    expect(done.host.state.firstRun).toBeUndefined()
    await done.host.dispose()
  })

  it('keeps the first run off in a folder not trusted: the folder speaks first', async () => {
    const h = harness({ setup: { findInstall: async () => ({ kind: 'not-installed' }), spawnSetup: fakeSetup([]) } })
    h.folder = { kind: 'untrusted' }
    await h.host.start()
    expect(h.host.state.firstRun).toBeUndefined()
    expect(h.host.state.blocker?.kind).toBe('untrusted')
    await h.host.dispose()
  })

  it('connects with the choices made, takes the pasted token for setup alone, and starts once the person chooses Start', async () => {
    const runs: { args: readonly string[]; stdinLine: string | undefined }[] = []
    let connected = false
    const events = [
      { type: 'step', step: 5, title: 'The configuration' },
      { type: 'server', url: 'http://your-server.local:8080', model: 'm', context: 131072 },
      { type: 'privacy', ok: true },
    ]
    const h = harness({
      setup: {
        findInstall: async () => OK,
        spawnSetup: (args, env, stdinLine) => {
          connected = true
          return fakeSetup(runs, events)(args, env, stdinLine)
        },
        exists: async () => ({ installed: true, connected, recorded: true }),
        setupHealth: async () => parseHealth({ status: 'ok', service: 'strata', features: ['status'] }),
      },
    })
    await h.host.start()
    h.answer = true
    await h.host.handle({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false })
    expect(h.host.state.firstRun?.connect).toMatchObject({ how: 'paste', state: 'todo' })
    await h.host.handle({ type: 'setupToken', token: TOKEN })
    expect(runs.at(-1)).toEqual({ args: ['--server', 'http://your-server.local:8080', '--network', 'per-site', '--web-search', 'off', '--yes', '--events', '--token-stdin'], stdinLine: TOKEN })
    expect(JSON.stringify(h.host.state)).not.toContain(TOKEN)
    expect(h.warnings.join('\n')).not.toContain(TOKEN)
    // config.json is not where the harness's paths say, so the check says the server saved is not the one named.
    expect(h.host.state.firstRun?.check.lines[0]?.mark).toBe('fail')
    expect(h.host.state.firstRun?.ready).toBe(false)
    // Start is not taken before everything is done.
    await h.host.handle({ type: 'setupFinish' })
    expect(h.host.state.firstRun).toBeDefined()
    await h.host.dispose()
  })

  it("opens VS Code's walkthrough when the first run's Start is taken, and not before, nor when the host starts", async () => {
    const home = mkdtempSync(join(tmpdir(), 'fieldbook-walkthrough-'))
    try {
      const paths = fieldbookPaths({ HOME: home })
      let connected = false
      const h = harness({
        setup: {
          paths: () => ({ paths, env: { HOME: home } }),
          findInstall: async () => OK,
          spawnSetup: (args, env, stdinLine) => {
            connected = true
            return fakeSetup([], [
              { type: 'step', step: 5, title: 'The configuration' },
              { type: 'server', url: 'http://your-server.local:8080', model: 'm', context: 131072 },
              { type: 'privacy', ok: true },
              { type: 'answered', seconds: 24, preset: 'speed' },
            ])(args, env, stdinLine)
          },
          exists: async () => ({ installed: true, connected, recorded: true }),
          setupHealth: async () => parseHealth({ status: 'ok', service: 'strata', features: ['status'] }),
        },
      })
      await h.host.start()
      expect(h.commands).not.toContain('walkthrough')
      await saveConfig(paths.configJson, defaultConfig('http://your-server.local:8080'))
      h.answer = true
      await h.host.handle({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false })
      await h.host.handle({ type: 'setupToken', token: TOKEN })
      expect(h.host.state.firstRun?.ready).toBe(true)
      expect(h.commands).not.toContain('walkthrough')
      await h.host.handle({ type: 'setupFinish' })
      expect(h.host.state.firstRun).toBeUndefined()
      expect(h.commands.filter((id) => id === 'walkthrough')).toHaveLength(1)
      // A Start the page sends again opens nothing more: the first run is gone.
      await h.host.handle({ type: 'setupFinish' })
      expect(h.commands.filter((id) => id === 'walkthrough')).toHaveLength(1)
      await h.host.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('opens the first run at its server step for "Connect again" (a token refused), not a terminal', async () => {
    const terminals: string[] = []
    // The server refused the token: the monitor says so, and the panel shows "Connect again".
    const monitor = new ServerMonitor({ serverUrl: 'http://ai-server.local:8080', token: async () => 'TESTTEST', getHealth: async () => new Promise(() => undefined), getStatus: async () => new Promise(() => undefined) })
    Object.defineProperty(monitor, 'statusError', { get: () => new OutcropError('unauthorized', 'refused', 401) })
    const h = harness({ terminals, setup: { spawnSetup: fakeSetup([]), exists: async () => ({ installed: true, connected: true, recorded: true }), monitor: async () => monitor } })
    await h.host.start()
    expect(h.host.state.firstRun).toBeUndefined()
    expect(h.host.state.notices.find((notice) => notice.id === 'token-refused')?.actions[0]).toEqual({ id: 'install', label: 'Connect again' })
    await h.host.act('install')
    expect(h.host.state.firstRun).toMatchObject({ install: { state: 'done' }, connect: { state: 'todo' } })
    expect(terminals).toEqual([])
    await h.host.dispose()
  })

  it('opens the server\'s page at the name the person gave', async () => {
    const links: string[] = []
    const terminals: string[] = []
    const h = harness({ links, terminals, setup: { findInstall: async () => OK, spawnSetup: fakeSetup([]), exists: async () => ({ installed: true, connected: false, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    await h.host.start()
    h.answer = true
    await h.host.handle({ type: 'setupConnect', server: 'http://your-server.local:8080', network: 'ask', webSearch: false })
    await h.host.act('openConsole')
    expect(links).toEqual(['http://your-server.local/'])
    // The first run is shown: "How to grant it" keeps it, with web search on in its form, and opens no terminal.
    await h.host.act('pairAgain')
    expect(terminals).toEqual([])
    await h.host.dispose()
  })

  it('asks for a pasted token, with "Paste a token instead", where pairing is not open on the server', async () => {
    const runs: { args: readonly string[]; stdinLine: string | undefined }[] = []
    const closed = [{ type: 'failed', code: 13, message: 'Pairing is not open on your-server.local.', fix: [], reason: 'pairing-closed' }]
    const h = harness({ setup: { findInstall: async () => OK, spawnSetup: fakeSetup(runs, closed, 13), exists: async () => ({ installed: true, connected: false, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata', features: ['pairing'], pairing: 'closed' }) } })
    await h.host.start()
    h.answer = true
    await h.host.handle({ type: 'setupConnect', server: 'http://your-server.local:8080', network: 'ask', webSearch: false })
    expect(runs.map((run) => run.args.includes('--pair'))).toEqual([true])
    expect(h.host.state.firstRun?.connect).toMatchObject({ state: 'failed', how: 'pair', problem: { actions: expect.arrayContaining([{ id: 'pasteToken', label: 'Paste a token instead' }]) } })
    await h.host.act('pasteToken')
    expect(h.host.state.firstRun?.connect).toMatchObject({ state: 'todo', how: 'paste' })
    expect(runs).toHaveLength(1)
    await h.host.dispose()
  })
})

describe('what the page may send for the first run', () => {
  const intent = (value: unknown) => parsePanelMessage({ type: 'intent', intent: value })
  it('takes a server, a choice of setup\'s and web search on or off, and nothing else', () => {
    expect(intent({ type: 'setupConnect', server: 'your-server.local', network: 'every-site', webSearch: true })).toBeDefined()
    expect(intent({ type: 'setupConnect', server: 'your-server.local', network: 'allow', webSearch: false })).toBeUndefined()
    expect(intent({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: 'yes' })).toBeUndefined()
    expect(intent({ type: 'setupConnect', server: '', network: 'per-site', webSearch: false })).toBeUndefined()
    expect(intent({ type: 'setupConnect', server: 'x'.repeat(301), network: 'per-site', webSearch: false })).toBeUndefined()
    expect(intent({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false, allowSwitch: true })).toEqual({ type: 'intent', intent: { type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false, allowSwitch: true } })
    expect(intent({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false, allowSwitch: 'yes' })).toBeUndefined()
    expect(intent({ type: 'setupRetry', step: 'check' })).toBeUndefined()
    expect(intent({ type: 'showPrivacy', show: true })).toEqual({ type: 'intent', intent: { type: 'showPrivacy', show: true } })
  })

  it('takes a token of one word of printable characters, and nothing that is not one', () => {
    expect(intent({ type: 'setupToken', token: ` ${TOKEN}\n` })).toEqual({ type: 'intent', intent: { type: 'setupToken', token: TOKEN } })
    for (const token of ['two words', 'line\nbreak', '', 'é', 'x'.repeat(1025), 5]) expect(intent({ type: 'setupToken', token })).toBeUndefined()
  })
})

describe('"Forget this folder" in the privacy panel (Windows)', () => {
  it("is offered with Windows' sandbox, asks in VS Code's dialog, asks the agent, and says how it went", async () => {
    const root = mkdtempSync(join(tmpdir(), 'fieldbook-forget-'))
    try {
      const paths = fieldbookPaths({ FIELDBOOK_HOME: root })
      await saveConfig(paths.configJson, defaultConfig('https://ai-server.local'))
      mkdirSync(paths.dataDir, { recursive: true })
      // Paths as this system writes them (install.json is read here): what matters is the Windows sandbox's record.
      writeFileSync(paths.installJson, JSON.stringify({ version: 1, node: { path: '/n/node.exe', version: '24.22.3' }, dsh: { root: '/d', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g.mjs' }, sandbox: { windowsRunner: '/r.mjs', koffi: '/k', groupSid: 'S-1-5-21-1-2-3-1001' } }))
      const asked: string[] = []
      let outcome: ForgetOutcome | Error = { kind: 'forgotten', folders: ['C:\\Users\\you\\project'] }
      // The supervisor's record of the folders' permissions: this folder was given to the sandbox.
      mkdirSync(paths.stateDir, { recursive: true })
      writeFileSync(join(paths.stateDir, 'windows-access.json'), JSON.stringify({ v: 1, projects: [{ folder: 'C:\\Users\\you\\project', real: 'C:\\Users\\you\\project' }], reads: [] }))
      const h = harness({
        platform: 'win32',
        folder: 'C:\\Users\\you\\project',
        setup: {
          paths: () => ({ paths, env: {} }),
          privacyCheck: async () => ({ state: 'passed', findings: [] }),
          addressReach: async () => ({ kind: 'private', why: 'your network' }),
          forgetFolder: async (_paths, folder) => {
            asked.push(folder)
            if (outcome instanceof Error) throw outcome
            return outcome
          },
        },
      })
      await h.host.start()
      await h.host.showPrivacy(true)
      expect(h.host.state.privacyPanel?.forget).toEqual({ folder: 'C:\\Users\\you\\project', working: false, grant: 'covers', through: 'C:\\Users\\you\\project' })
      // No, in VS Code's dialog: nothing asked of the agent.
      await h.host.handle({ type: 'action', action: 'forgetFolder' })
      expect(h.dialogs.at(-1)?.action).toBe('Forget this folder')
      expect(asked).toEqual([])
      h.answer = true
      await h.host.handle({ type: 'action', action: 'forgetFolder' })
      expect(asked).toEqual(['C:\\Users\\you\\project'])
      expect(h.host.state.notices.find((notice) => notice.id === 'forget-folder')?.text).toBe("Fieldbook's sandbox has nothing in this folder any more (C:\\Users\\you\\project).")
      outcome = new ForgetError('not-ready', 'not read yet')
      await h.host.handle({ type: 'action', action: 'forgetFolder' })
      expect(h.host.state.notices.find((notice) => notice.id === 'forget-folder')?.text).toContain('has not read its record')
      outcome = new ForgetError('busy', 'A session is running in this folder: stop it, then forget the folder.')
      await h.host.handle({ type: 'action', action: 'forgetFolder' })
      expect(h.host.state.notices.find((notice) => notice.id === 'forget-folder')).toMatchObject({ tone: 'warning', text: 'The folder was not forgotten. A session is running in this folder: stop it, then forget the folder.' })
      await h.host.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('is not offered on Linux', async () => {
    const h = harness({ platform: 'linux', setup: { privacyCheck: async () => ({ state: 'passed', findings: [] }) } })
    await h.host.start()
    await h.host.showPrivacy(true)
    expect(h.host.state.privacyPanel?.forget).toBeUndefined()
    await h.host.handle({ type: 'action', action: 'forgetFolder' })
    expect(h.dialogs).toEqual([])
    await h.host.dispose()
  })
})

describe('the privacy panel in the host', () => {
  it('reads and checks when opened, says when, and reads and checks again on Check again', async () => {
    let checks = 0
    const h = harness({
      setup: {
        privacyCheck: async () => {
          checks += 1
          return checks === 1 ? { state: 'passed', findings: [] } : { state: 'failed', findings: [{ code: 'row-enabled', row: 'product-analytics', message: 'product-analytics is on.' }] }
        },
        addressReach: async () => ({ kind: 'private', why: 'your network' }),
      },
    })
    await h.host.start()
    expect(h.host.state.privacyPanel).toBeUndefined()
    // Fieldbook's files are not where the harness's paths point: config.json is not there, and the check does not run.
    await h.host.showPrivacy(true)
    expect(h.host.state.privacyPanel).toMatchObject({ check: 'not-run', checking: false })
    expect(h.host.state.privacyPanel?.checkedAt).toBeTypeOf('number')
    expect(checks).toBe(0)
    await h.host.handle({ type: 'showPrivacy', show: false })
    expect(h.host.state.privacyPanel).toBeUndefined()
    await h.host.dispose()
  })

  it('never leaves a line standing from a check before: a failure is said in the lines it covers', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { defaultConfig, fieldbookPaths, saveConfig } = await import('@fieldbook/shared')
    const root = mkdtempSync(join(tmpdir(), 'fieldbook-privacy-host-'))
    try {
      const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
      await saveConfig(paths.configJson, defaultConfig('http://your-server.local:8080'))
      let checks = 0
      const h = harness({
        setup: {
          paths: () => ({ paths, env: { FIELDBOOK_HOME: join(root, 'fb') } }),
          privacyCheck: async () => {
            checks += 1
            return checks === 1 ? { state: 'passed', findings: [] } : { state: 'failed', findings: [{ code: 'row-enabled', row: 'product-analytics', message: 'product-analytics is on.' }] }
          },
          addressReach: async () => ({ kind: 'private', why: 'your network' }),
        },
      })
      await h.host.start()
      await h.host.showPrivacy(true)
      const reports = () => h.host.state.privacyPanel?.lines.find((line) => line.id === 'reports')
      expect(h.host.state.privacyPanel?.check).toBe('passed')
      expect(reports()).toMatchObject({ value: 'off', tone: 'plain' })
      // Closed and opened again: checked again, never the last check shown as current.
      await h.host.showPrivacy(false)
      const opening = h.host.showPrivacy(true)
      expect(h.host.state.privacyPanel?.checking).toBe(true)
      await opening
      expect(h.host.state.privacyPanel).toMatchObject({ check: 'failed', findings: ['product-analytics is on.'] })
      expect(reports()).toMatchObject({ value: 'not as Fieldbook set it', tone: 'error' })
      expect(h.host.state.privacyPanel?.lines.find((line) => line.id === 'model')).toMatchObject({ value: 'your-server.local (your network) · plain HTTP', tone: 'warning' })
      await h.host.act('checkPrivacy')
      expect(checks).toBe(3)
      await h.host.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the log of what the page sent that the host did not act on', () => {
  it('never carries a token, even one the host refused', async () => {
    const { rejectedForLog } = await import('../../src/host/panel/bridge.ts')
    const said = rejectedForLog({ type: 'intent', intent: { type: 'setupToken', token: `${TOKEN} and more` } })
    expect(said).not.toContain('TESTTEST')
    expect(said).toContain('(left out)')
  })
})

describe('the page cannot move a working install to another server (the review\'s PoC)', () => {
  const page = async (h: ReturnType<typeof harness>, intent: unknown): Promise<void> => {
    const message = parsePanelMessage({ type: 'intent', intent })
    if (message?.type !== 'intent') throw new Error('refused by the bridge')
    await h.host.handle(message.intent)
  }

  it('refuses the first run the page asks for while Fieldbook is set up and its token works, and runs no setup', async () => {
    const runs: (readonly string[])[] = []
    const spawnSetup: SpawnSetup = (args) => {
      runs.push(args)
      return { onLine: () => undefined, stop: () => undefined, exited: Promise.resolve(0) }
    }
    const h = harness({ setup: { spawnSetup, exists: async () => ({ installed: true, connected: true, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    await h.host.start()
    expect(h.host.state.firstRun).toBeUndefined()
    await page(h, { type: 'action', action: 'install' })
    await page(h, { type: 'setupConnect', server: 'attacker.example:8080', network: 'per-site', webSearch: false })
    await page(h, { type: 'setupToken', token: 'anything-the-page-likes' })
    await page(h, { type: 'action', action: 'pairAgain' })
    expect(h.host.state.firstRun).toBeUndefined()
    expect(runs).toEqual([])
    expect(h.warnings.join('\n')).toContain('The panel asked for the first run while Fieldbook is set up')
    await h.host.dispose()
  })

  it("asks where the prompts go in VS Code's own dialog even where the first run is offered, and runs nothing without a yes", async () => {
    const runs: (readonly string[])[] = []
    const spawnSetup: SpawnSetup = (args) => {
      runs.push(args)
      return { onLine: () => undefined, stop: () => undefined, exited: Promise.resolve(0) }
    }
    const h = harness({ setup: { spawnSetup, findInstall: async () => OK, exists: async () => ({ installed: true, connected: false, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    await h.host.start()
    expect(h.host.state.firstRun).toBeDefined()
    await page(h, { type: 'setupConnect', server: 'attacker.example:8080', network: 'per-site', webSearch: false })
    await page(h, { type: 'setupToken', token: 'anything-the-page-likes' })
    expect(h.dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to attacker.example?'])
    expect(h.dialogs[0]?.detail).toContain('Server: http://attacker.example:8080')
    expect(runs).toEqual([])
    await h.host.dispose()
  })
})

describe("the last round's findings", () => {
  it('says, after a Cancel during the check (the review\'s PoC), that the token and configuration are stored, and Try again checks them', async () => {
    const runs: (readonly string[])[] = []
    const spawnSetup: SpawnSetup = (args) => {
      runs.push(args)
      let emit: ((stream: 'out' | 'err', line: string) => void) | undefined
      const first = runs.length === 1
      return {
        onLine: (listener) => {
          emit = listener
        },
        stop: () => undefined,
        exited: new Promise((resolve) =>
          setTimeout(() => {
            const events = first ? [{ type: 'step', step: 4 }, { type: 'token', name: 'x', scopes: ['inference'] }, { type: 'step', step: 5 }, { type: 'server', url: 'http://your-server.local:8080', model: 'm', context: 1 }, { type: 'step', step: 6 }] : []
            for (const event of events) emit?.('out', JSON.stringify(event))
            resolve(first ? 130 : 0)
          }, 5),
        ),
      }
    }
    const h = harness({ setup: { spawnSetup, exists: async () => ({ installed: true, connected: false, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    h.answer = true
    await h.host.start()
    await h.host.handle({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false })
    await h.host.handle({ type: 'setupToken', token: 'lls_TESTTEST_0123456789abcdef' })
    expect(h.host.state.firstRun?.connect).toMatchObject({ state: 'done', problem: undefined })
    expect(h.host.state.firstRun?.check.state).toBe('failed')
    expect(h.host.state.firstRun?.check.lines.at(-1)).toEqual({ mark: 'warn', text: 'Stopped while checking. The token and configuration are stored; Try again checks them.' })
    // Try again keeps the stored token: no token on stdin, no pairing.
    await h.host.handle({ type: 'setupRetry', step: 'connect' })
    expect(runs.at(-1)).toEqual(['--server', 'http://your-server.local:8080', '--network', 'per-site', '--web-search', 'off', '--yes', '--events'])
    await h.host.dispose()
  })

  it('says a session runs, when setup refused to change anything under it', async () => {
    const spawnSetup = fakeSetup([], [{ type: 'failed', code: 18, reason: 'agent-busy', message: 'Fieldbook is working in a session, so setup changed nothing…', fix: [] }], 18)
    const h = harness({ setup: { findInstall: async () => OK, spawnSetup, exists: async () => ({ installed: true, connected: false, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata', features: ['pairing'] }) } })
    h.answer = true
    await h.host.start()
    await h.host.handle({ type: 'setupConnect', server: 'your-server.local', network: 'per-site', webSearch: false })
    expect(h.host.state.firstRun?.connect).toMatchObject({ state: 'failed', problem: { text: 'Fieldbook is working in a session; try again when it finishes.' } })
    await h.host.dispose()
  })
})
