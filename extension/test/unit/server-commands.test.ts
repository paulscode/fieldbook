// "Fieldbook: Connect to a Server" and "Change server", "Fieldbook: Open Outcrop Console" and "Open StartOS": the
// first run at its Connect step (and left as it began), and the addresses the server's /health gives, checked against
// the server, kept per server, and opened only by the host.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, fieldbookPaths, OutcropError, parseHealth, saveConfig } from '@fieldbook/shared'
import type { OutcropHealth } from '@fieldbook/shared'
import { describe, expect, it } from 'vitest'
import type { SpawnSetup } from '../../src/host/install/firstrun.ts'
import { checkLink, LINKS_KEY, ServerLinkStore, serverPageGuess } from '../../src/host/outcrop/links.ts'
import { ServerMonitor } from '../../src/host/outcrop/monitor.ts'
import { parsePanelMessage } from '../../src/shared/bridge.ts'
import { harness, until } from './host-harness.ts'

const SERVER = 'https://ai-server.local:8443'

describe('the addresses /health gives', () => {
  it('takes an http: or https: address on the server\'s own host, any port, and nothing else', () => {
    expect(checkLink('https://ai-server.local/', SERVER)).toEqual({ url: 'https://ai-server.local/' })
    expect(checkLink('http://AI-Server.local:8080/console?x=1', SERVER)).toEqual({ url: 'http://ai-server.local:8080/console?x=1' })
    expect(checkLink('https://[fd00::5]:9443/', 'http://[fd00::5]:8000')).toEqual({ url: 'https://[fd00::5]:9443/' })
    // A hostile server, or anything on the network between: another host, another scheme, a user, no address at all.
    for (const hostile of [
      'https://attacker.example/',
      'https://ai-server.local.attacker.example/',
      'https://attacker.example/#https://ai-server.local/',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'vscode://some.extension/run',
      'https://user:secret@ai-server.local/',
      '//ai-server.local/',
      '/console',
      'not an address',
      `https://ai-server.local/${'x'.repeat(3000)}`,
    ]) {
      expect(checkLink(hostile, SERVER), hostile).toHaveProperty('refused')
    }
  })

  it('keeps what each server said, forgets what one no longer says, and says each refusal once', async () => {
    const memory = new Map<string, string | undefined>()
    const said: string[] = []
    const store = new ServerLinkStore({ recall: (key) => memory.get(key), remember: async (key, value) => void memory.set(key, value) }, (line) => void said.push(line))
    await store.seen(SERVER, { console: 'https://ai-server.local/', startos: 'https://ai-server.local:443/' })
    await store.seen('http://other.local:8000', { console: 'http://other.local/console', startos: null })
    expect(store.known(SERVER)).toEqual({ console: 'https://ai-server.local/', startos: 'https://ai-server.local/' })
    expect(store.known('http://other.local:8000')).toEqual({ console: 'http://other.local/console', startos: undefined })
    // Per server: the same name on another origin has kept nothing yet.
    expect(store.known('http://ai-server.local:8000')).toEqual({ console: undefined, startos: undefined })
    // A hostile answer is not kept, and is said once however often it comes.
    for (let time = 0; time < 3; time += 1) await store.seen(SERVER, { console: 'https://attacker.example/', startos: 'javascript:alert(1)' })
    expect(store.known(SERVER)).toEqual({ console: undefined, startos: undefined })
    expect(said).toHaveLength(2)
    expect(said[0]).toContain("which Fieldbook does not open: it is on another host than the server (attacker.example)")
    // The other server's are kept still.
    expect(store.known('http://other.local:8000').console).toBe('http://other.local/console')
    await store.seen('http://other.local:8000', { console: null, startos: null })
    expect(memory.get(LINKS_KEY)).toBeUndefined()
  })

  it('checks what was kept again before it is used: a stored address on another host is never given', async () => {
    const memory = new Map<string, string | undefined>([[LINKS_KEY, JSON.stringify({ [new URL(SERVER).origin]: { console: 'https://attacker.example/', startos: 'file:///etc/passwd' } })]])
    const store = new ServerLinkStore({ recall: (key) => memory.get(key), remember: async (key, value) => void memory.set(key, value) }, () => undefined)
    expect(store.known(SERVER)).toEqual({ console: undefined, startos: undefined })
    memory.set(LINKS_KEY, '{not json')
    expect(store.known(SERVER)).toEqual({ console: undefined, startos: undefined })
  })

  it("guesses the server's own page as the first run does: its name, on its usual port, in its scheme", () => {
    expect(serverPageGuess(SERVER)).toBe('https://ai-server.local/')
    expect(serverPageGuess('http://ai-server.local:8080')).toBe('http://ai-server.local/')
    expect(serverPageGuess('https://[fd00::5]:8443')).toBe('https://[fd00::5]/')
  })
})

/** A monitor whose /health answers what `health` gives, or throws it. */
function monitorWith(health: { now: OutcropHealth | Error }): ServerMonitor {
  return new ServerMonitor({
    serverUrl: SERVER,
    token: async () => 'TESTTEST',
    getHealth: async () => {
      if (health.now instanceof Error) throw health.now
      return health.now
    },
    getStatus: async () => new Promise(() => undefined),
  })
}

const NO_SETUP_RUN: SpawnSetup = () => {
  throw new Error('setup must not run')
}

const page = async (h: ReturnType<typeof harness>, intent: unknown): Promise<void> => {
  const message = parsePanelMessage({ type: 'intent', intent })
  if (message?.type !== 'intent') throw new Error('refused by the bridge')
  await h.host.handle(message.intent)
}

describe('Connect to a Server, and Change server', () => {
  it('opens the first run at its Connect step, as "Connect again" does, and runs nothing until the server dialog says yes', async () => {
    const terminals: string[] = []
    const health = { now: parseHealth({ status: 'ok', service: 'strata' }) as OutcropHealth | Error }
    const h = harness({ terminals, setup: { spawnSetup: NO_SETUP_RUN, exists: async () => ({ installed: true, connected: true, recorded: true }), monitor: async () => monitorWith(health), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    await h.host.start()
    expect(h.host.state.firstRun).toBeUndefined()
    await h.host.connectToServer()
    expect(h.host.state.firstRun).toMatchObject({ install: { state: 'done' }, connect: { state: 'todo' }, leave: '' })
    expect(terminals).toEqual([])
    // Connecting asks first, in VS Code's own dialog; a No runs nothing.
    await page(h, { type: 'setupConnect', server: 'other-server.local', network: 'per-site', webSearch: false })
    expect(h.dialogs.map((dialog) => dialog.message)).toEqual(['Send your prompts and code to other-server.local?'])
    expect(h.host.state.firstRun?.connect.state).toBe('todo')
    await h.host.dispose()
  })

  it('is left as it began with "Keep using NAME", and not once a run may have written something', async () => {
    const runs: (readonly string[])[] = []
    const spawnSetup: SpawnSetup = (args) => {
      runs.push(args)
      let listener: ((stream: 'out' | 'err', line: string) => void) | undefined
      return {
        onLine: (each) => {
          listener = each
        },
        stop: () => undefined,
        exited: new Promise((resolve) =>
          setTimeout(() => {
            listener?.('out', JSON.stringify({ type: 'step', step: 5 }))
            listener?.('out', JSON.stringify({ type: 'failed', code: 14, message: 'Could not write the configuration.' }))
            resolve(14)
          }, 5),
        ),
      }
    }
    const h = harness({ setup: { spawnSetup, exists: async () => ({ installed: true, connected: true, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) } })
    await h.host.start()
    await h.host.connectToServer()
    expect(h.host.state.firstRun?.leave).toBeDefined()
    await page(h, { type: 'setupLeave' })
    expect(h.host.state.firstRun).toBeUndefined()
    expect(h.host.state.blocker).toBeUndefined()
    // Once a run got as far as the configuration, the first run stays until it is done.
    await h.host.connectToServer()
    h.answer = true
    await page(h, { type: 'setupConnect', server: 'other-server.local', network: 'per-site', webSearch: false })
    await page(h, { type: 'setupToken', token: 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv' })
    expect(runs).toHaveLength(1)
    expect(h.host.state.firstRun?.leave).toBeUndefined()
    await page(h, { type: 'setupLeave' })
    expect(h.host.state.firstRun).toBeDefined()
    await h.host.dispose()
  })

  it("cannot be left while VS Code's fingerprint dialog is open, and runs nothing once gone, whatever the dialog says after", async () => {
    const runs: (readonly string[])[] = []
    // setup stops where the server's certificate authority is to be compared: the host asks at once, in VS Code's dialog.
    const spawnSetup: SpawnSetup = (args) => {
      runs.push(args)
      let listener: ((stream: 'out' | 'err', line: string) => void) | undefined
      return {
        onLine: (each) => {
          listener = each
        },
        stop: () => undefined,
        exited: new Promise((resolve) =>
          setTimeout(() => {
            listener?.('out', JSON.stringify({ type: 'compare', host: 'other-server.local', sha256: 'AB:CD', limited: false }))
            listener?.('out', JSON.stringify({ type: 'failed', code: 12, message: 'Compare the fingerprint.' }))
            resolve(12)
          }, 5),
        ),
      }
    }
    const opened = async (h: ReturnType<typeof harness>): Promise<(yes: boolean) => void> => {
      let answer: ((yes: boolean) => void) | undefined
      h.answerWith = async (message) => (message.startsWith('Is this the fingerprint') ? new Promise<boolean>((resolve) => (answer = resolve)) : true)
      await h.host.start()
      await h.host.connectToServer()
      await page(h, { type: 'setupConnect', server: 'other-server.local', network: 'per-site', webSearch: false })
      // Not waited for: it waits for the fingerprint's dialog.
      void page(h, { type: 'setupToken', token: 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv' })
      await until(() => answer !== undefined, "the fingerprint's dialog")
      return (yes) => answer?.(yes)
    }
    const setup = { spawnSetup, exists: async () => ({ installed: true, connected: true, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata' }) }
    // "Keep using" while the dialog is open: not offered, and refused.
    const kept = harness({ setup })
    const answerKept = await opened(kept)
    expect(kept.host.state.firstRun?.leave).toBeUndefined()
    await page(kept, { type: 'setupLeave' })
    expect(kept.host.state.firstRun).toBeDefined()
    answerKept(false)
    await until(() => kept.host.state.firstRun?.leave !== undefined, 'Keep using offered again once the dialog is answered')
    await kept.host.dispose()
    // The window closing while the dialog is open: a yes afterwards runs nothing.
    runs.length = 0
    const gone = harness({ setup })
    const answerGone = await opened(gone)
    expect(runs).toHaveLength(1)
    await gone.host.dispose()
    answerGone(true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(runs).toHaveLength(1)
  })

  it('stops a running setup when the host goes, and cannot be left while it runs', async () => {
    const stopped: string[] = []
    const spawnSetup: SpawnSetup = () => ({ onLine: () => undefined, stop: () => void stopped.push('stopped'), exited: new Promise(() => undefined) })
    const h = harness({ setup: { spawnSetup, exists: async () => ({ installed: true, connected: true, recorded: true }), setupHealth: async () => parseHealth({ status: 'ok', service: 'strata', features: ['pairing'], pairing: 'open' }) } })
    await h.host.start()
    await h.host.connectToServer()
    h.answer = true
    void page(h, { type: 'setupConnect', server: 'other-server.local', network: 'per-site', webSearch: false })
    await until(() => h.host.state.firstRun?.running === true, 'setup running')
    await page(h, { type: 'setupLeave' })
    expect(h.host.state.firstRun?.running).toBe(true)
    await h.host.dispose()
    expect(stopped).toEqual(['stopped'])
  })

  it('offers Change server where the server cannot be reached, and the page cannot use it while the server answers', async () => {
    const health = { now: parseHealth({ status: 'ok', service: 'strata' }) as OutcropHealth | Error }
    const monitor = monitorWith(health)
    const h = harness({ setup: { spawnSetup: NO_SETUP_RUN, exists: async () => ({ installed: true, connected: true, recorded: true }), monitor: async () => monitor } })
    await h.host.start()
    await monitor.checkHealth()
    await page(h, { type: 'action', action: 'changeServer' })
    expect(h.host.state.firstRun).toBeUndefined()
    expect(h.warnings.join('\n')).toContain('The panel asked to change the server while the server answers')
    health.now = new Error('connect ECONNREFUSED')
    await monitor.checkHealth()
    expect(h.host.state.status?.actions).toEqual([
      { id: 'tryNow', label: 'Try now' },
      { id: 'changeServer', label: 'Change server' },
    ])
    await page(h, { type: 'action', action: 'changeServer' })
    expect(h.host.state.firstRun).toMatchObject({ connect: { state: 'todo' } })
    await h.host.dispose()
  })

  it('types fieldbook setup in a terminal where the first run cannot be shown', async () => {
    const terminals: string[] = []
    const h = harness({ terminals, setup: { exists: async () => ({ installed: true, connected: true, recorded: true }) } })
    await h.host.start()
    await h.host.connectToServer()
    expect(h.host.state.firstRun).toBeUndefined()
    expect(terminals).toHaveLength(1)
    await h.host.dispose()
  })
})

describe('Open Outcrop Console, and Open StartOS', () => {
  it("opens the console where the server's /health says it is, asking /health once when it has not been asked", async () => {
    const links: string[] = []
    const health = { now: parseHealth({ status: 'ok', service: 'strata', console: 'https://ai-server.local/' }) as OutcropHealth | Error }
    const h = harness({ links, setup: { monitor: async () => monitorWith(health) } })
    await h.host.start()
    await h.host.openConsole()
    expect(links).toEqual(['https://ai-server.local/'])
    expect(h.dialogs).toEqual([])
    await h.host.dispose()
  })

  it("falls back to the server's own page, said to be a guess, where /health gives no console or a hostile one", async () => {
    const links: string[] = []
    const health = { now: parseHealth({ status: 'ok', service: 'strata', console: 'https://attacker.example/' }) as OutcropHealth | Error }
    const h = harness({ links, setup: { monitor: async () => monitorWith(health) } })
    await h.host.start()
    await h.host.openConsole()
    expect(links).toEqual([])
    expect(h.dialogs[0]).toMatchObject({ message: "ai-server.local hasn't said where its Outcrop console is.", action: "Open the server's page" })
    expect(h.dialogs[0]?.detail).toContain('It is a guess:\n\nhttps://ai-server.local/')
    expect(h.warnings.filter((line) => line.includes('attacker.example'))).toHaveLength(1)
    h.answer = true
    await h.host.openConsole()
    expect(links).toEqual(['https://ai-server.local/'])
    await h.host.dispose()
  })

  it("asks the server's /health once, straight, where the agent has not been started here, and opens only what it may", async () => {
    const home = mkdtempSync(join(tmpdir(), 'fieldbook-console-'))
    try {
      const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
      await saveConfig(paths.configJson, defaultConfig('http://your-server.local:8080'))
      const asked: string[] = []
      let answer = parseHealth({ status: 'ok', service: 'strata', console: 'http://your-server.local:9000/' })
      const links: string[] = []
      const h = harness({ links, setup: { paths: () => ({ paths, env: { FIELDBOOK_HOME: home } }), monitor: async () => undefined, setupHealth: async (server) => (asked.push(server), answer) } })
      // Not started: no monitor; config.json names the server.
      await h.host.openConsole()
      expect(asked).toEqual(['http://your-server.local:8080'])
      expect(links).toEqual(['http://your-server.local:9000/'])
      // Kept: not asked again.
      await h.host.openConsole()
      expect(asked).toHaveLength(1)
      expect(links).toHaveLength(2)
      // Another server's answer, checked the same way: a console on another host is not opened; the guess is asked.
      const other = harness({ links, setup: { paths: () => ({ paths, env: { FIELDBOOK_HOME: home } }), monitor: async () => undefined, setupHealth: async () => answer } })
      answer = parseHealth({ status: 'ok', service: 'strata', console: 'https://attacker.example/' })
      await other.host.openConsole()
      expect(links).toHaveLength(2)
      expect(other.dialogs[0]?.action).toBe("Open the server's page")
      expect(other.warnings.join('\n')).toContain('attacker.example')
      await h.host.dispose()
      await other.host.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('offers Open StartOS while Outcrop is not answering, from what /health said before, and opens only that', async () => {
    const links: string[] = []
    const health = { now: parseHealth({ status: 'ok', service: 'strata', console: 'https://ai-server.local:8443/console', startos: 'https://ai-server.local/' }) as OutcropHealth | Error }
    const monitor = monitorWith(health)
    const h = harness({ links, setup: { monitor: async () => monitor } })
    await h.host.start()
    await monitor.checkHealth()
    // Not offered, and not opened, while Outcrop answers.
    await page(h, { type: 'action', action: 'openStartos' })
    expect(links).toEqual([])
    // Outcrop stops: /health answers as something else, and the kept addresses are used.
    health.now = new OutcropError('http', 'ai-server.local answered /health with HTTP 502.', 502)
    await monitor.checkHealth()
    expect(h.host.state.notices.find((notice) => notice.id === 'not-outcrop')?.actions).toEqual([
      { id: 'tryNow', label: 'Try again' },
      { id: 'openStartos', label: 'Open StartOS' },
    ])
    await page(h, { type: 'action', action: 'openStartos' })
    await h.host.openConsole()
    expect(links).toEqual(['https://ai-server.local/', 'https://ai-server.local:8443/console'])
    await h.host.dispose()
  })

  it('shows no Open StartOS where /health never said where StartOS is', async () => {
    const health = { now: new OutcropError('http', 'ai-server.local answered /health with HTTP 502.', 502) as OutcropHealth | Error }
    const monitor = monitorWith(health)
    const h = harness({ setup: { monitor: async () => monitor } })
    await h.host.start()
    await monitor.checkHealth()
    expect(h.host.state.notices.find((notice) => notice.id === 'not-outcrop')?.actions).toEqual([{ id: 'tryNow', label: 'Try again' }])
    await h.host.dispose()
  })
})
