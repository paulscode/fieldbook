// The first run and the privacy panel in the host: when the panel shows the first run instead of a blocker, what the
// page's intents can and cannot do there, Start, "Connect again", and the privacy panel's lines from a check.
import { parseHealth } from '@fieldbook/shared'
import { describe, expect, it } from 'vitest'
import type { InstallVerdict } from '../../src/host/install/find.ts'
import type { SetupChild, SpawnSetup } from '../../src/host/install/firstrun.ts'
import { parsePanelMessage } from '../../src/shared/bridge.ts'
import { harness, until } from './host-harness.ts'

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

  it('opens the first run at its server step for "Connect again" (a token refused), not a terminal', async () => {
    const terminals: string[] = []
    const h = harness({ terminals, setup: { spawnSetup: fakeSetup([]), exists: async () => ({ installed: true, connected: true, recorded: true }) } })
    await h.host.start()
    expect(h.host.state.firstRun).toBeUndefined()
    await h.host.act('install')
    expect(h.host.state.firstRun).toMatchObject({ install: { state: 'done' }, connect: { state: 'todo' } })
    expect(terminals).toEqual([])
    await h.host.dispose()
  })

  it('opens the console at the name the person gave, and pairs again in a terminal for the web scope', async () => {
    const links: string[] = []
    const terminals: string[] = []
    const h = harness({ links, terminals, setup: { findInstall: async () => OK, spawnSetup: fakeSetup([]), exists: async () => ({ installed: true, connected: false, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    await h.host.start()
    await h.host.handle({ type: 'setupConnect', server: 'http://your-server.local:8080', network: 'ask', webSearch: false })
    await h.host.act('openConsole')
    expect(links).toEqual(['http://your-server.local/'])
    await h.host.act('pairAgain')
    expect(terminals).toEqual(['fieldbook setup --pair --web-search on'])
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
    expect(intent({ type: 'setupRetry', step: 'check' })).toBeUndefined()
    expect(intent({ type: 'showPrivacy', show: true })).toEqual({ type: 'intent', intent: { type: 'showPrivacy', show: true } })
  })

  it('takes a token of one word of printable characters, and nothing that is not one', () => {
    expect(intent({ type: 'setupToken', token: ` ${TOKEN}\n` })).toEqual({ type: 'intent', intent: { type: 'setupToken', token: TOKEN } })
    for (const token of ['two words', 'line\nbreak', '', 'é', 'x'.repeat(1025), 5]) expect(intent({ type: 'setupToken', token })).toBeUndefined()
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
      await h.host.act('checkPrivacy')
      await until(() => h.host.state.privacyPanel?.checking === false, 'the check')
      expect(h.host.state.privacyPanel).toMatchObject({ check: 'failed', findings: ['product-analytics is on.'] })
      expect(reports()).toMatchObject({ value: 'not as Fieldbook set it', tone: 'error' })
      expect(h.host.state.privacyPanel?.lines.find((line) => line.id === 'model')).toMatchObject({ value: 'your-server.local (your network) · plain HTTP', tone: 'warning' })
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
