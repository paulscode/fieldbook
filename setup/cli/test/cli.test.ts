import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import tls from 'node:tls'
import { AgentError, checkSessionFolder, fieldbookPaths, readStoppedOnPurpose } from '@fieldbook/shared'
import type { AgentStatus } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeGateway } from '../../../shared/test/gateway/fake-gateway.ts'
import { parseArgs, UsageError } from '../src/args.ts'
import { describeAgent } from '../src/commands/agent.ts'
import { approvalQuestion, deniedNote, describeToolCall, followRun, siteDeniedNote, siteQuestion, visible } from '../src/commands/run.ts'
import type { SiteQuestions } from '../src/commands/run.ts'
import type { NetworkQuestion } from '@fieldbook/shared'
import type { RunTiming } from '../src/commands/run.ts'
import { describeServer, describeStatus, statusCommand, trustSystemCertificates } from '../src/commands/status.ts'
import { openInBrowser, redirectPage } from '../src/commands/web.ts'
import { describeAgentError, EXIT, exitCodeFor, overrides, supervisorCommand, VERSION } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { HELP, main } from '../src/main.ts'
import type { Signals, StopSignal } from '../src/signals.ts'

let home = ''
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'fieldbook-cli-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

function io(env: NodeJS.ProcessEnv = {}): Io & { stdout: string; stderr: string } {
  const captured = {
    stdout: '',
    stderr: '',
    out: (text: string) => {
      captured.stdout += text
    },
    err: (text: string) => {
      captured.stderr += text
    },
    env: { FIELDBOOK_HOME: home, ...env },
    cwd: home,
    interactive: false,
    sharedTerminal: false,
    script: '/opt/fieldbook/fieldbook.js',
  }
  return captured
}

/** Stop signals a test sends itself, instead of the process's. */
function fakeSignals(): Signals & { send(signal: StopSignal): void; readonly listening: number } {
  const listeners = new Set<(signal: StopSignal) => void>()
  return {
    on(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    send(signal) {
      for (const listener of [...listeners]) listener(signal)
    },
    get listening() {
      return listeners.size
    },
  }
}

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('the command line', () => {
  it('prints its help, with the exit codes, and fails without a command', async () => {
    const help = io()
    expect(await main(['--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(HELP)
    for (const line of ['0    done', '2    the command line was not understood', '3    Fieldbook is not set up on this computer', '4    a privacy check failed', '6    the disk is full', '7    Fieldbook may not read or write', "8    Fieldbook's setup files", '130  stopped with Ctrl-C']) {
      expect(HELP).toContain(line)
    }
    expect(await main([], io())).toBe(EXIT.usage)
    const version = io()
    expect(await main(['--version'], version)).toBe(EXIT.ok)
    expect(version.stdout).toBe(`${VERSION}\n`)
  })

  it.each([
    [['frobnicate']],
    [['run']],
    [['run', '--nope', 'task']],
    [['run', 'task', '--cwd']],
    [['agent']],
    [['agent', 'dance']],
    [['agent', 'stop', '--gently']],
    [['web', '--everything']],
  ])('refuses %j with exit code 2 and a pointer to the help', async (argv) => {
    const out = io()
    expect(await main(argv, out)).toBe(EXIT.usage)
    expect(out.stderr).toMatch(/See fieldbook --help\.\n$/)
  })

  it('says Fieldbook is not set up when there is no config.json', async () => {
    const run = io()
    expect(await main(['run', 'do something'], run)).toBe(EXIT.notSetUp)
    expect(run.stderr).toBe('Fieldbook is not set up on this computer yet: run fieldbook setup.\n')
    expect(await main(['status'], io())).toBe(EXIT.notSetUp)
  })

  it('reads options with and without "=", and words after "--" as words', () => {
    const parsed = parseArgs(['fix', '--cwd=/p', 'the', '--think', 'tests', '--', '--chat'], ['think', 'chat'], ['cwd'])
    expect(parsed.words).toEqual(['fix', 'the', 'tests', '--chat'])
    expect([...parsed.flags]).toEqual(['think'])
    expect(parsed.values.get('cwd')).toBe('/p')
    expect(parseArgs(['--cwd', '/q'], [], ['cwd']).values.get('cwd')).toBe('/q')
    expect(() => parseArgs(['--cwd', '--think'], ['think'], ['cwd'])).toThrow(UsageError)
    expect(() => parseArgs(['--think=yes'], ['think'])).toThrow(UsageError)
  })
})

describe('starting the supervisor', () => {
  it('runs this same program as `agent serve`, with the environment of whoever asks, less an inherited note', () => {
    const command = supervisorCommand(io({ PATH: '/usr/bin', FIELDBOOK_AGENT_STARTED_BY: 'vscode' }))
    expect(command.command).toBe(process.execPath)
    expect(command.args).toEqual(['/opt/fieldbook/fieldbook.js', 'agent', 'serve'])
    expect(command.env).toEqual({ FIELDBOOK_HOME: home, PATH: '/usr/bin' })
  })

  it('takes dsh and Node from the environment when it names them, run from source as here (the built command does not)', () => {
    expect(overrides({})).toEqual({ dshRoot: undefined, nodePath: undefined })
    expect(overrides({ FIELDBOOK_DSH_ROOT: '/opt/dsh' })).toEqual({ dshRoot: '/opt/dsh', nodePath: process.execPath })
    expect(overrides({ FIELDBOOK_DSH_ROOT: '/opt/dsh', FIELDBOOK_NODE: '/opt/node' })).toEqual({ dshRoot: '/opt/dsh', nodePath: '/opt/node' })
  })

  it('gives each failure to start its exit code and its words', () => {
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'not-set-up', message: 'x' }]))).toBe(EXIT.notSetUp)
    expect(exitCodeFor(new AgentError('failed', 'a privacy check failed', [{ code: 'providers', message: 'another provider' }]))).toBe(EXIT.checkFailed)
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'keeps-stopping', message: 'y' }]))).toBe(EXIT.failed)
    // What kept the supervisor from preparing a start: each its own code, none of them "not set up".
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'disk-full', message: 'x' }]))).toBe(6)
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'no-permission', message: 'x' }]))).toBe(7)
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'setup-damaged', message: 'x' }]))).toBe(8)
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'prepare-failed', message: 'x' }]))).toBe(EXIT.failed)
    expect(new Set(Object.values(EXIT)).size).toBe(Object.values(EXIT).length)
    expect(exitCodeFor(new AgentError('timeout', 'x'))).toBe(EXIT.failed)
    expect(exitCodeFor(new Error('x'))).toBe(EXIT.failed)
    expect(describeAgentError(new AgentError('failed', "Fieldbook won't start the agent: a privacy check failed.", [{ code: 'providers', message: 'Another provider is configured.' }]))).toBe(
      "Fieldbook won't start the agent: a privacy check failed.\n  - Another provider is configured.",
    )
  })
})

describe('fieldbook run', () => {
  it.each([
    [{ name: 'bash', callId: 'c', arguments: '{"description":"List","command":"ls -la"}' }, 'bash: ls -la'],
    [{ name: 'read', callId: 'c', arguments: '{"file_path":"src/app.ts","offset":10}' }, 'read: src/app.ts'],
    [{ name: 'grep', callId: 'c', arguments: '{"pattern":"TODO"}' }, 'grep: TODO'],
    [{ name: 'todo_write', callId: 'c', arguments: '{"todos":[]}' }, 'todo_write {"todos":[]}'],
    [{ name: 'list_agents', callId: 'c', arguments: '{}' }, 'list_agents'],
    [{ name: 'bash', callId: 'c', arguments: `{"command":"echo one\\n  echo two ${'x'.repeat(200)}"}` }, `bash: echo one echo two ${'x'.repeat(117 - 'echo one echo two '.length)}...`],
    [{ name: 'odd', callId: undefined, arguments: 'not json' }, 'odd not json'],
  ])('describes the tool call %j in one line', (call, line) => {
    expect(describeToolCall(call)).toBe(line)
  })

  it("refuses a folder the shared check refuses, as the sandbox will see it (links resolved), with the check's words; exit 1", async () => {
    const { saveConfig, defaultConfig } = await import('@fieldbook/shared')
    const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
    await saveConfig(paths.configJson, defaultConfig('http://127.0.0.1:18188'))
    // A link elsewhere that leads into Fieldbook's own data folder: the folder is the one it leads to.
    await mkdir(paths.dataDir, { recursive: true })
    const link = join(home, 'project-link')
    await symlink(paths.dataDir, link)
    for (const [cwd, env] of [
      [home, { HOME: home }],
      [link, { HOME: '/home/you' }],
    ] as const) {
      const verdict = checkSessionFolder(realpathSync(cwd), paths, { FIELDBOOK_HOME: home, ...env })
      if (verdict.ok) throw new Error(`the shared check accepts ${cwd}`)
      // Under /tmp, everything is refused for being there; elsewhere, for what it is.
      expect(['temporary-folder', cwd === home ? 'home-folder' : 'fieldbook-folder']).toContain(verdict.problem)
      const out = io(env)
      expect(await main(['run', '--cwd', cwd, 'do something'], out)).toBe(EXIT.failed)
      expect(out.stderr).toBe(`${verdict.message}\n`)
    }
  })

  it('names a folder it cannot use with the characters a terminal would act on written out', async () => {
    const { saveConfig, defaultConfig } = await import('@fieldbook/shared')
    await saveConfig(fieldbookPaths({ FIELDBOOK_HOME: home }).configJson, defaultConfig('http://127.0.0.1:18188'))
    const out = io()
    expect(await main(['run', '--cwd', join(home, 'a\u202eb\u001b[2J'), 'do something'], out)).toBe(EXIT.usage)
    expect(out.stderr).toBe(`${join(home, 'a\\u202eb\\x1b[2J')} is not a folder.\n`)
  })

  it("refuses a folder in the home folder's git repository, which dsh would take as the project, and ~/.ssh", async () => {
    const { saveConfig, defaultConfig } = await import('@fieldbook/shared')
    const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
    await saveConfig(paths.configJson, defaultConfig('http://127.0.0.1:18188'))
    // A home folder of its own, which is a git repository (of dotfiles), with a folder in it that is not one.
    const you = join(home, 'you')
    await mkdir(join(you, '.git'), { recursive: true })
    await mkdir(join(you, 'notes'))
    await mkdir(join(you, '.ssh'))
    for (const [cwd, expected] of [
      [join(you, 'notes'), 'home-repository'],
      [join(you, '.ssh'), 'protected-folder'],
    ] as const) {
      const env = { FIELDBOOK_HOME: home, HOME: you }
      const verdict = checkSessionFolder(realpathSync(cwd), paths, env)
      if (verdict.ok) throw new Error(`the shared check accepts ${cwd}`)
      // Under /tmp, everything is refused for being there; elsewhere, for what it is.
      expect(['temporary-folder', expected]).toContain(verdict.problem)
      const out = io({ HOME: you })
      expect(await main(['run', '--cwd', cwd, 'do something'], out)).toBe(EXIT.failed)
      expect(out.stderr).toBe(`${verdict.message}\n`)
    }
  })
})

/** A stream that keeps what is written to it, as a terminal's screen would. */
function captured(): Writable & { text: string } {
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      stream.text += chunk.toString()
      done()
    },
  }) as Writable & { text: string }
  stream.text = ''
  return stream
}

/**
 * dsh's gateway as fieldbook run sees it, scripted by each test on the fake gateway: one session (ROOT) and what its
 * follow, its event stream, the session list, the job list and the session logs say.
 */
class ScriptedAgent {
  static readonly ROOT = 'session-root'
  readonly gateway: FakeGateway
  #eventsStream = ''
  #followStream = ''
  #seq = 0
  #chunk = 0
  /** The rows session/list answers with. */
  sessions: Record<string, unknown>[] = [{ sessionId: ScriptedAgent.ROOT, running: false, agentAvailable: true }]
  /** The rows job/list answers with. */
  jobs: Record<string, unknown>[] = []
  /** The events session/events answers with, by session. */
  readonly logs = new Map<string, Record<string, unknown>[]>()
  readonly answers: { eventId: unknown; outcome: unknown }[] = []
  cancels = 0
  onPrompt: () => void = () => undefined
  onCancel: () => void = () => undefined
  onAnswer: (eventId: unknown) => void = () => undefined

  private constructor(gateway: FakeGateway) {
    this.gateway = gateway
    gateway.rpc = (method, args) => {
      const request = (args as { request?: Record<string, unknown> } | undefined)?.request
      switch (method) {
        case 'session/create':
          return { value: { sessionId: ScriptedAgent.ROOT, agentPreset: 'fieldbook' } }
        case 'session/prompt':
          setTimeout(() => this.onPrompt(), 10)
          return { value: { accepted: true } }
        case 'session/cancel':
          this.cancels += 1
          setTimeout(() => this.onCancel(), 10)
          return { value: { accepted: true } }
        case 'session/list':
          return { value: { items: this.sessions } }
        case 'session/events': {
          const address = request?.['address'] as Record<string, unknown> | undefined
          const id = String(address?.['sessionId'] ?? address?.['childSessionId'])
          return { value: { records: (this.logs.get(id) ?? []).map((event) => ({ type: 'event', event })), cursor: 99, hasMore: false } }
        }
        case '$events/result': {
          const { eventId, outcome } = args as { eventId: unknown; outcome: unknown }
          this.answers.push({ eventId, outcome })
          setTimeout(() => this.onAnswer(eventId), 10)
          return { value: null }
        }
        default:
          return { value: null }
      }
    }
    gateway.onOpen = (frame, socket) => {
      if (frame.endpoint === '$events') {
        this.#eventsStream = frame.streamId
        gateway.item(frame.streamId, { type: 'ready', clientId: 'client-1' }, socket)
      } else if (frame.endpoint === 'session/follow') {
        this.#followStream = frame.streamId
        gateway.item(frame.streamId, { type: 'snapshot', header: { id: ScriptedAgent.ROOT }, cursor: 0, records: [] }, socket)
      } else if (frame.endpoint === 'job/list') {
        gateway.item(frame.streamId, { type: 'rows', jobs: this.jobs }, socket)
      }
    }
  }

  static async start(): Promise<ScriptedAgent> {
    return new ScriptedAgent(await FakeGateway.start())
  }

  /** An event of the session's log, on its follow. */
  event(type: string, data: unknown): void {
    this.#seq += 1
    this.gateway.item(this.#followStream, { type: 'event', event: { type, seq: this.#seq, time: Date.now(), data } })
  }

  /** Text the model writes, on the follow. */
  text(text: string): void {
    this.gateway.item(this.#followStream, {
      type: 'assistant-stream',
      frame: { type: 'chunk', attemptId: 'attempt-1', index: this.#chunk++, chunk: { type: 'text-delta', index: 0, text } },
    })
  }

  toolCall(callId: string, name: string, args: Readonly<Record<string, unknown>>): void {
    this.event('tool/call', { name, callId, arguments: JSON.stringify(args) })
  }

  turnEnd(kind = 'completed'): void {
    this.event('turn/end', { turn: 1, reason: { kind } })
  }

  /** An approval request on the event stream, from a session. */
  ask(eventId: string, request: Readonly<Record<string, unknown>>, sessionId = ScriptedAgent.ROOT): void {
    this.gateway.item(this.#eventsStream, { type: 'waterfall', event: 'approval/request', eventId, agentId: sessionId, request })
  }

  /** The request needs no answer from this client any more. */
  withdraw(eventId: string): void {
    this.gateway.item(this.#eventsStream, { type: 'cancel', eventId })
  }

  close(): Promise<void> {
    return this.gateway.close()
  }
}

describe('fieldbook run, following the session', () => {
  const ROOT = 'session-root'
  const CHILD = 'session-child'
  const OPTIONS = { task: 'Do it.', cwd: '/home/you/project', think: false, chat: false }
  const FAST = { pollMs: 20, quietMs: 150, stopWaitMs: 300 }
  let agent: ScriptedAgent

  beforeEach(async () => {
    agent = await ScriptedAgent.start()
  })
  afterEach(async () => {
    await agent.close()
  })

  /** A run against the scripted agent, with a terminal of the test's own: `interactive` asks there. */
  function start(interactive: boolean, timing: Partial<RunTiming> = FAST) {
    const out = io()
    const terminal = { input: new PassThrough(), output: captured() }
    const signals = fakeSignals()
    const running = followRun(agent.gateway.launchUrl, OPTIONS, 'model', { ...out, interactive }, { signals, terminal, timing })
    return { out, terminal, signals, running }
  }

  it('asks an approval with the whole command, found by its call, and the reason labelled as the agent’s; nothing printed can act on the terminal', async () => {
    const long = `echo start ${'x'.repeat(300)}\necho \u001b]0;a title\u0007 \u202eend`
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.toolCall('call-1', 'bash', { description: 'Fetch', command: long, workdir: '/home/you/project/sub', sandbox_permissions: 'danger-full-access', justification: 'Needs the network.' })
      agent.ask('approval-1', { toolName: 'bash', callId: 'call-1', reason: 'escalate sandbox to danger-full-access: Needs the network.\u001b[2J\u001b[H', displayReason: { en: 'Allow this operation with danger-full-access permissions: Needs the network.' } })
    }
    agent.onAnswer = () => {
      agent.text('Done: \u001b[31mred\u001b[0m and \u202eevil\r\n')
      agent.turnEnd()
    }
    const { out, terminal, running } = start(true)
    await until(() => terminal.output.text.includes('Allow this once? [y/N] '))
    expect(terminal.output.text).toBe(
      [
        'bash asks to run outside the sandbox, where it could change any of your files and use the network:',
        `  echo start ${'x'.repeat(300)}`,
        '  echo \\x1b]0;a title\\x07 \\u202eend',
        '  (in /home/you/project/sub)',
        'The agent says: Needs the network.\\x1b[2J\\x1b[H',
        'Allow this once? [y/N] ',
      ].join('\n'),
    )
    terminal.input.write('y\n')
    expect(await running).toBe(EXIT.ok)
    expect(agent.answers).toEqual([{ eventId: 'approval-1', outcome: { kind: 'result', value: 'allowed-once' } }])
    expect(out.stdout).toBe('Done: \\x1b[31mred\\x1b[0m and \\u202eevil\\x0d\n')
    expect(out.stderr).toBe(`→ bash: echo start ${'x'.repeat(120 - 'echo start '.length - 3)}...\n`)
    // Nothing that a terminal would act on is left: showing it again changes nothing.
    for (const text of [out.stdout, out.stderr, terminal.output.text]) expect(visible(text)).toBe(text)
  })

  it('at Ctrl-C during the question, stops the turn and says so, answering nothing', async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.toolCall('call-1', 'bash', { command: 'make install', sandbox_permissions: 'danger-full-access', justification: 'It installs.' })
      agent.ask('approval-1', { toolName: 'bash', callId: 'call-1', reason: 'escalate sandbox to danger-full-access: It installs.' })
    }
    agent.onCancel = () => agent.turnEnd('aborted')
    const { out, terminal, signals, running } = start(true)
    await until(() => terminal.output.text.endsWith('Allow this once? [y/N] '))
    signals.send('SIGINT')
    expect(await running).toBe(EXIT.cancelled)
    expect(agent.cancels).toBe(1)
    expect(agent.answers).toEqual([])
    // readline ends the question's line as it stops asking.
    expect(terminal.output.text).toMatch(/Allow this once\? \[y\/N\] \r\n$/)
    expect(out.stderr).toBe('→ bash: make install\nStopping the turn… (Ctrl-C again to leave without waiting)\n')
  })

  describe("the network proxy's questions", () => {
    const question = (id: string, more: Partial<NetworkQuestion> = {}): NetworkQuestion => ({
      id,
      sessionId: ROOT,
      askingSessionId: ROOT,
      folder: '/home/you/project',
      host: 'registry.npmjs.org',
      port: 443,
      label: 'registry.npmjs.org',
      lan: false,
      addresses: ['104.16.0.34'],
      lookedUp: true,
      allowedAsInternet: false,
      askedAt: '2026-12-04T00:00:00.000Z',
      ...more,
    })
    /** The supervisor's questions, as the test sets them, and the answers given. */
    function sites(): SiteQuestions & { set(questions: readonly NetworkQuestion[]): void; readonly answers: { id: string; allow: boolean; once?: boolean }[]; watching: boolean; counts: boolean | undefined; outcome: string | undefined } {
      let listener: ((questions: readonly NetworkQuestion[]) => void) | undefined
      const fake = {
        answers: [] as { id: string; allow: boolean; once?: boolean }[],
        watching: false,
        counts: undefined as boolean | undefined,
        outcome: undefined as string | undefined,
        watch(onQuestions: (questions: readonly NetworkQuestion[]) => void, counts: boolean) {
          listener = onQuestions
          fake.counts = counts
          fake.watching = true
          return () => {
            fake.watching = false
          }
        },
        async answer(id: string, allow: boolean, once?: boolean) {
          fake.answers.push({ id, allow, ...(once === true ? { once } : {}) })
          return fake.outcome
        },
        set(questions: readonly NetworkQuestion[]) {
          listener?.(questions)
        },
      }
      return fake
    }
    function startWith(interactive: boolean, fake: SiteQuestions) {
      const out = io()
      const terminal = { input: new PassThrough(), output: captured() }
      const running = followRun(agent.gateway.launchUrl, OPTIONS, 'model', { ...out, interactive }, { signals: fakeSignals(), terminal, timing: FAST, sites: fake })
      return { out, terminal, running }
    }

    it('says, of a host on the local network allowed before as a site on the internet, that its name now leads there', () => {
      expect(siteQuestion(question('q5', { label: 'printer.example', host: 'printer.example', lan: true, addresses: ['192.168.1.50'], allowedAsInternet: true }))).toContain(
        'You allowed printer.example as a site on the internet; its name now leads into your local network (192.168.1.50). Allow only if printer.example is a host of yours.',
      )
    })

    it('says, of a site asked about by its name alone, that it is looked up only once allowed', () => {
      expect(siteQuestion(question('q0', { lookedUp: false, addresses: [] }))).toContain('Fieldbook looks the name up only once you allow it, and checks where it leads then.')
    })

    it("asks on the terminal for a site this session's command reaches, says what allowing it means, and gives the answer", async () => {
      const fake = sites()
      agent.onPrompt = () => {
        agent.event('turn/start', { turn: 1 })
        agent.toolCall('call-1', 'bash', { command: 'npm install' })
        fake.set([question('q1'), question('other-session', { sessionId: 'someone-else' })])
      }
      const { terminal, running } = startWith(true, fake)
      await until(() => terminal.output.text.endsWith('Allow registry.npmjs.org for this session? [y/N] '))
      expect(terminal.output.text).toBe(
        [
          "A command wants to reach registry.npmjs.org through Fieldbook's proxy.",
          "Once a site is allowed, this session's commands can send it anything they can read, your files included, until the session ends.",
          'Allow registry.npmjs.org for this session? [y/N] ',
        ].join('\n'),
      )
      terminal.input.write('y\n')
      await until(() => fake.answers.length > 0)
      fake.set([])
      agent.turnEnd()
      expect(await running).toBe(EXIT.ok)
      // Another session's question is not asked here.
      expect(fake.answers).toEqual([{ id: 'q1', allow: true }])
      expect(fake.watching).toBe(false)
    })

    it("says a host is on the local network, and a subagent's command, and takes anything but yes as no", async () => {
      const fake = sites()
      const lan = question('q2', { askingSessionId: CHILD, host: 'nas.local', port: 5000, label: 'nas.local:5000', lan: true, addresses: ['192.168.1.20'] })
      expect(siteQuestion(lan, true)).toBe(
        [
          "A command of a subagent wants to reach nas.local:5000 through Fieldbook's proxy.",
          'It is on your local network (192.168.1.20). Allow it only if you know this computer.',
          "Once a site is allowed, this session's commands can send it anything they can read, your files included, until the session ends.",
          'Allow nas.local:5000 for this session? [y/N] ',
        ].join('\n'),
      )
      agent.onPrompt = () => {
        agent.event('turn/start', { turn: 1 })
        fake.set([lan])
      }
      const { terminal, running } = startWith(true, fake)
      await until(() => terminal.output.text.endsWith('[y/N] '))
      terminal.input.write('\n')
      await until(() => fake.answers.length > 0)
      agent.turnEnd()
      expect(await running).toBe(EXIT.ok)
      expect(fake.answers).toEqual([{ id: 'q2', allow: false }])
    })

    it('refuses a site this once, saying so, when there is no terminal to ask on', async () => {
      const fake = sites()
      agent.onPrompt = () => {
        agent.event('turn/start', { turn: 1 })
        fake.set([question('q3', { label: 'example.com:80', host: 'example.com', port: 80 })])
      }
      const { out, running } = startWith(false, fake)
      await until(() => fake.answers.length > 0)
      agent.turnEnd()
      expect(await running).toBe(EXIT.ok)
      // Refused this once, not denied for the session; and this run does not count as someone there to ask.
      expect(fake.answers).toEqual([{ id: 'q3', allow: false, once: true }])
      expect(fake.counts).toBe(false)
      expect(out.stderr).toContain(siteDeniedNote(question('q3', { label: 'example.com:80' })))
      expect(out.stderr).toContain("Denied: a command asked to reach example.com:80 through Fieldbook's proxy. There is no terminal to ask on, so it was refused this once")
    })

    it('leaves a site to a Fieldbook window that follows the questions, when there is no terminal here', async () => {
      const fake = sites()
      fake.outcome = 'waiting'
      agent.onPrompt = () => {
        agent.event('turn/start', { turn: 1 })
        fake.set([question('q6')])
      }
      const { out, running } = startWith(false, fake)
      await until(() => fake.answers.length > 0)
      agent.turnEnd()
      expect(await running).toBe(EXIT.ok)
      expect(out.stderr).toContain("A command asked to reach registry.npmjs.org through Fieldbook's proxy: a Fieldbook window is open to answer it.")
      expect(out.stderr).not.toContain('Denied')
    })

    it('stops asking a site that no longer waits (answered in a window, or over), and answers nothing', async () => {
      const fake = sites()
      agent.onPrompt = () => {
        agent.event('turn/start', { turn: 1 })
        fake.set([question('q4')])
      }
      const { out, terminal, running } = startWith(true, fake)
      await until(() => terminal.output.text.endsWith('[y/N] '))
      fake.set([])
      await until(() => out.stderr.includes('(answered elsewhere, or no longer waiting)'))
      agent.turnEnd()
      expect(await running).toBe(EXIT.ok)
      expect(fake.answers).toEqual([])
    })
  })

  it('stops asking when another client answers first', async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.toolCall('call-1', 'bash', { command: 'make install', sandbox_permissions: 'danger-full-access', justification: 'It installs.' })
      agent.ask('approval-1', { toolName: 'bash', callId: 'call-1', reason: 'escalate sandbox to danger-full-access: It installs.' })
    }
    const { out, terminal, running } = start(true)
    await until(() => terminal.output.text.endsWith('Allow this once? [y/N] '))
    agent.withdraw('approval-1')
    await until(() => out.stderr.includes('(answered elsewhere, or withdrawn)'))
    agent.text('Installed.\n')
    agent.turnEnd()
    expect(await running).toBe(EXIT.ok)
    expect(agent.answers).toEqual([])
  })

  it('stops the turn on SIGTERM and SIGHUP, then ends; and ends anyway when the turn does not stop', async () => {
    for (const [signal, stops] of [
      ['SIGTERM', true],
      ['SIGHUP', true],
      ['SIGTERM', false],
    ] as const) {
      agent.onPrompt = () => {
        agent.event('turn/start', { turn: 1 })
        agent.toolCall('call-1', 'bash', { command: 'sleep 60' })
      }
      agent.onCancel = () => {
        if (stops) agent.turnEnd('aborted')
      }
      const cancels = agent.cancels
      const { out, signals, running } = start(false)
      await until(() => out.stderr.includes('→ bash: sleep 60'))
      const sent = Date.now()
      signals.send(signal)
      expect(await running).toBe(EXIT.cancelled)
      expect(agent.cancels).toBe(cancels + 1)
      if (!stops) expect(Date.now() - sent).toBeGreaterThanOrEqual(FAST.stopWaitMs - 20)
      // After SIGHUP the terminal is gone: nothing more is written to it.
      expect(out.stderr).toBe(signal === 'SIGHUP' ? '→ bash: sleep 60\n' : `→ bash: sleep 60\nStopping the turn (${signal})…\n`)
    }
  })

  it('follows the session while a background command runs, and the turn it starts when it finishes, whose approvals are asked too', async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.toolCall('call-1', 'bash', { command: 'sleep 5; echo built', run_in_background: true })
      agent.event('job/registered', { jobId: 'job-1', owner: ROOT })
      agent.jobs = [{ id: 'job-1', kind: 'bash', label: 'sleep 5', owner: ROOT, status: 'running' }]
      agent.text('Started the build.')
      agent.turnEnd()
      setTimeout(() => {
        agent.jobs = [{ id: 'job-1', kind: 'bash', label: 'sleep 5', owner: ROOT, status: 'completed' }]
        agent.event('job/settled', { jobId: 'job-1', owner: ROOT, status: 'completed' })
        // dsh wakes the idle session a moment later, with the command's notice.
        setTimeout(() => {
          agent.event('turn/start', { turn: 2 })
          agent.event('user/message', { source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job job-1 finished' }] })
          agent.toolCall('call-2', 'bash', { command: 'make publish', sandbox_permissions: 'danger-full-access', justification: 'Publishes it.' })
          agent.ask('approval-2', { toolName: 'bash', callId: 'call-2', reason: 'escalate sandbox to danger-full-access: Publishes it.' })
        }, 60)
      }, 300)
    }
    agent.onAnswer = () => {
      agent.text('Not published.\n')
      agent.turnEnd()
    }
    const { out, running } = start(false)
    expect(await running).toBe(EXIT.ok)
    expect(out.stdout).toBe('Started the build.\nNot published.\n')
    expect(out.stderr).toBe(
      [
        '→ bash: sleep 5; echo built',
        'A background command the agent started has finished.',
        '→ bash: make publish',
        'Denied: bash asked to run outside the sandbox (the agent says: Publishes it.). There is no terminal to ask on; run fieldbook run in a terminal to answer such requests.',
        '',
      ].join('\n'),
    )
    expect(agent.answers).toEqual([{ eventId: 'approval-2', outcome: { kind: 'result', value: 'rejected' } }])
  })

  it("asks a subagent's approvals, with the command from its own log, and follows the session until the subagent is done", async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.toolCall('call-1', 'subagent', { description: 'Deploy it', prompt: 'Deploy the site.' })
      agent.sessions = [
        { sessionId: ROOT, running: false, agentAvailable: true },
        { sessionId: CHILD, parentSessionId: ROOT, origin: 'subagent', running: true, agentAvailable: true },
      ]
      agent.logs.set(CHILD, [{ type: 'tool/call', seq: 4, time: 1, data: { name: 'bash', callId: 'child-call', arguments: JSON.stringify({ description: 'Deploy', command: 'make deploy' }) } }])
      agent.text('Asked a subagent.\n')
      agent.turnEnd()
      setTimeout(() => agent.ask('approval-c', { toolName: 'bash', callId: 'child-call', reason: 'escalate sandbox to danger-full-access: Deploys.' }, CHILD), 50)
    }
    agent.onAnswer = () => {
      agent.sessions = [
        { sessionId: ROOT, running: false, agentAvailable: true },
        { sessionId: CHILD, parentSessionId: ROOT, origin: 'subagent', running: false, agentAvailable: true },
      ]
      setTimeout(() => {
        agent.event('turn/start', { turn: 2 })
        agent.event('user/message', { source: { kind: 'subagent-settled' }, content: [] })
        agent.text('The subagent did not deploy.\n')
        agent.turnEnd()
      }, 30)
    }
    const { out, terminal, running } = start(true)
    await until(() => terminal.output.text.endsWith('Allow this once? [y/N] '))
    expect(terminal.output.text).toBe(
      "A subagent's bash asks to run outside the sandbox, where it could change any of your files and use the network:\n  make deploy\nThe agent says: Deploys.\nAllow this once? [y/N] ",
    )
    terminal.input.write('n\n')
    expect(await running).toBe(EXIT.ok)
    expect(agent.answers).toEqual([{ eventId: 'approval-c', outcome: { kind: 'result', value: 'rejected' } }])
    expect(out.stdout).toBe('Asked a subagent.\nThe subagent did not deploy.\n')
    expect(out.stderr).toBe('→ subagent: Deploy it\nA subagent has finished.\n')
  })

  it('ends as soon as a turn ends with nothing left running, and leaves other sessions’ approvals alone', async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.ask('approval-other', { toolName: 'bash', callId: 'x', reason: 'escalate sandbox to danger-full-access: Not yours.' }, 'session-of-another-window')
      setTimeout(() => {
        agent.text('Hello.\n')
        agent.turnEnd()
      }, 100)
    }
    const { out, terminal, running } = start(true, { pollMs: 20, quietMs: 60_000 })
    const started = Date.now()
    expect(await running).toBe(EXIT.ok)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(out.stdout).toBe('Hello.\n')
    expect(terminal.output.text).toBe('')
    expect(agent.answers).toEqual([])
  })

  it('leaves at once on Ctrl-C when no turn runs, saying that what the session started goes on', async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.toolCall('call-1', 'bash', { command: 'sleep 600', run_in_background: true })
      agent.event('job/registered', { jobId: 'job-1', owner: ROOT })
      agent.jobs = [{ id: 'job-1', kind: 'bash', label: 'sleep 600', owner: ROOT, status: 'running' }]
      agent.turnEnd()
    }
    const { out, signals, running } = start(false)
    await until(() => out.stderr.includes('→ bash: sleep 600'))
    await new Promise((resolve) => setTimeout(resolve, 100))
    signals.send('SIGINT')
    expect(await running).toBe(EXIT.cancelled)
    expect(agent.cancels).toBe(0)
    expect(out.stderr).toBe(
      '→ bash: sleep 600\nFieldbook stops following the session. What it started keeps running in the agent, and the session carries on when it finishes: fieldbook web shows it.\n',
    )
  })

  it('says how a turn ended that did not finish, and exits 1', async () => {
    agent.onPrompt = () => {
      agent.event('turn/start', { turn: 1 })
      agent.event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'The server \u001b[2Jfailed.', code: 'llm/failed' } } })
    }
    const { out, running } = start(false)
    expect(await running).toBe(EXIT.failed)
    expect(out.stderr).toBe('The turn ended in an error: The server \\x1b[2Jfailed. (llm/failed)\n')
  })
})

describe('what fieldbook run prints', () => {
  it('writes out control characters and the marks that reorder text, keeping newlines and tabs', () => {
    expect(visible('a\u001b[2Jb\rc\u0007d\u0000e\u007f\u009b\u061c\u200e\u200f\u202a\u202e\u2066\u2069\tf\ng')).toBe(
      'a\\x1b[2Jb\\x0dc\\x07d\\x00e\\x7f\\x9b\\u061c\\u200e\\u200f\\u202a\\u202e\\u2066\\u2069\tf\ng',
    )
    expect(visible('plain text, émigré, 日本語, emoji 👩‍💻')).toBe('plain text, émigré, 日本語, emoji 👩‍💻')
  })

  it('shows a call it cannot find, and an approval that is not an escalation, plainly', () => {
    const interaction = { kind: 'approval', eventId: 'e', sessionId: 's', toolName: 'write', callId: 'c', reason: 'A hook wants to know.', displayReason: undefined } as const
    expect(approvalQuestion(interaction, undefined)).toBe(
      "write asks for your approval:\n  (Fieldbook could not find what it would run: say no unless you know.)\nThe agent says: A hook wants to know.\nAllow this once? [y/N] ",
    )
    expect(deniedNote({ ...interaction, reason: 'escalate sandbox to workspace-write: Writes a file.' }, true)).toBe(
      "Denied: a subagent's write asked for workspace-write access (the agent says: Writes a file.). There is no terminal to ask on; run fieldbook run in a terminal to answer such requests.",
    )
    expect(deniedNote(interaction)).toBe(
      'Denied: write asked for approval (the agent says: A hook wants to know.). There is no terminal to ask on; run fieldbook run in a terminal to answer such requests.',
    )
    expect(approvalQuestion({ ...interaction, reason: 'escalate sandbox to workspace-write: Writes a file.' }, { name: 'write', callId: 'c', arguments: '{"file_path":"/x","content":"a\\nb"}' })).toBe(
      'write asks for workspace-write access:\n  {\n    "file_path": "/x",\n    "content": "a\\nb"\n  }\nThe agent says: Writes a file.\nAllow this once? [y/N] ',
    )
  })
})

describe('fieldbook web, opening the browser', () => {
  // Obviously not a real sign-in address: nothing listens there.
  const LAUNCH_URL = 'http://127.0.0.1:9/?token=TESTTEST-not-a-launch-token'
  let runDir = ''
  let bin = ''
  let report = ''

  /**
   * A stand-in for xdg-open in a folder of its own, which hands the page to a stand-in browser. `browse`: it reads the
   * page, asks for the address in it, then asks again, and writes what it saw to a report. `fail`: xdg-open fails.
   * `idle`: it ends without asking.
   */
  async function fakeOpener(mode: 'browse' | 'fail' | 'idle'): Promise<NodeJS.ProcessEnv> {
    bin = join(home, 'bin')
    report = join(home, 'report.json')
    await mkdir(bin, { recursive: true })
    const browser = join(home, 'fake-browser.mjs')
    await writeFile(
      browser,
      [
        "import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'",
        'const [report, mode, ...args] = process.argv.slice(2)',
        "if (mode === 'fail') process.exit(3)",
        'const facts = { args }',
        "if (mode === 'browse') {",
        '  const page = args[0]',
        "  const text = readFileSync(page, 'utf8')",
        '  facts.pageMode = (statSync(page).mode & 0o777).toString(8)',
        "  facts.holdsToken = text.includes('token=')",
        '  const address = /location\\.replace\\("([^"]+)"\\)/.exec(text)?.[1]',
        '  facts.address = address',
        '  facts.refresh = text.includes(`<meta http-equiv="refresh" content="0;url=${address}">`)',
        "  const first = await fetch(address, { redirect: 'manual' })",
        "  facts.first = { status: first.status, location: first.headers.get('location') }",
        '  for (let i = 0; i < 100 && existsSync(page); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))',
        '  facts.pageGone = !existsSync(page)',
        "  try { facts.second = (await fetch(address, { redirect: 'manual' })).status } catch { facts.second = 'refused' }",
        '}',
        'writeFileSync(report, JSON.stringify(facts))',
        '',
      ].join('\n'),
    )
    const opener = join(bin, 'xdg-open')
    await writeFile(opener, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(browser)} ${JSON.stringify(report)} ${mode} "$@"\n`)
    await chmod(opener, 0o755)
    runDir = join(home, 'run')
    await mkdir(runDir, { mode: 0o700, recursive: true })
    await rm(report, { force: true })
    return { PATH: bin }
  }

  const pagesLeft = (): string[] => readdirSync(runDir).filter((name) => name.endsWith('.html'))

  it('hands xdg-open only a page in the runtime folder, mode 0600, which leads to a one-time address, and deletes it once that is asked for', async () => {
    const out = io(await fakeOpener('browse'))
    expect(await openInBrowser(LAUNCH_URL, runDir, out)).toBe(EXIT.ok)
    expect(out.stdout).toBe("DeepSeek Harness's own web UI is open in your browser. The agent keeps running for it for up to eight hours, or until fieldbook agent stop.\n")
    await until(() => existsSync(report))
    const facts = JSON.parse(readFileSync(report, 'utf8')) as Record<string, unknown>
    // xdg-open's command line, which every user can read, holds the page's path and nothing else.
    expect(facts['args']).toEqual([expect.stringMatching(new RegExp(`^${runDir}/web-[A-Za-z0-9_-]+\\.html$`))])
    expect(facts).toMatchObject({ pageMode: '600', holdsToken: false, refresh: true, pageGone: true })
    expect(facts['address']).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}$/)
    expect(facts['first']).toEqual({ status: 303, location: LAUNCH_URL })
    // The address works once: the server answers no more, or not with the redirect.
    expect(['refused', 404]).toContain(facts['second'])
    expect(pagesLeft()).toEqual([])
  })

  it('deletes the page when xdg-open fails, or the browser never asks, and says to use --print', async () => {
    const failing = io(await fakeOpener('fail'))
    expect(await openInBrowser(LAUNCH_URL, runDir, failing)).toBe(EXIT.failed)
    expect(failing.stderr).toBe('The browser could not be opened (xdg-open ended with exit code 3). Try fieldbook web --print.\n')
    expect(pagesLeft()).toEqual([])
    const idle = io(await fakeOpener('idle'))
    expect(await openInBrowser(LAUNCH_URL, runDir, idle, { waitMs: 300 })).toBe(EXIT.failed)
    await until(() => existsSync(report))
    expect(idle.stderr).toBe('The browser did not open the page (a browser confined as a snap may not be allowed to read it where Fieldbook keeps it). Try fieldbook web --print.\n')
    expect(pagesLeft()).toEqual([])
    const missing = io({ PATH: join(home, 'nothing-here') })
    expect(await openInBrowser(LAUNCH_URL, runDir, missing)).toBe(EXIT.failed)
    expect(missing.stderr).toMatch(/^The browser could not be opened \(.*ENOENT.*\)\. Try fieldbook web --print\.\n$/)
    expect(pagesLeft()).toEqual([])
  })

  it('deletes the page and closes the address on Ctrl-C, SIGTERM or SIGHUP, and exits 130', async () => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      const out = io(await fakeOpener('idle'))
      const signals = fakeSignals()
      const opening = openInBrowser(LAUNCH_URL, runDir, out, { signals })
      // The stand-in xdg-open has run, and written its report, before the signal comes.
      await until(() => pagesLeft().length === 1 && signals.listening === 1 && existsSync(report))
      const address = /location\.replace\("([^"]+)"\)/.exec(readFileSync(join(runDir, pagesLeft()[0] ?? ''), 'utf8'))?.[1] ?? ''
      signals.send(signal)
      expect(await opening).toBe(EXIT.cancelled)
      expect(pagesLeft()).toEqual([])
      expect(signals.listening).toBe(0)
      await expect(fetch(address, { redirect: 'manual' })).rejects.toThrow()
    }
  })

  it('says so when the page cannot be written, and writes none through a runtime folder that is a link', async () => {
    const out = io(await fakeOpener('browse'))
    await writeFile(join(home, 'a-file'), '')
    expect(await openInBrowser(LAUNCH_URL, join(home, 'a-file', 'run'), out)).toBe(EXIT.failed)
    expect(out.stderr).toMatch(/^Fieldbook could not write the page that opens the browser, in .*a-file\/run \(.*EEXIST.*\)\. Try fieldbook web --print\.\n$/)
    const linked = io(await fakeOpener('browse'))
    await symlink(runDir, join(home, 'run-link'))
    expect(await openInBrowser(LAUNCH_URL, join(home, 'run-link'), linked)).toBe(EXIT.failed)
    expect(linked.stderr).toContain(`run-link is a link (to ${runDir}), not a folder.`)
    expect(pagesLeft()).toEqual([])
  })

  it('writes a page that sends the browser on with a meta refresh and a script, its address escaped for each', () => {
    const page = redirectPage('http://127.0.0.1:1234/a"b<c>&d')
    expect(page).toContain('<meta http-equiv="refresh" content="0;url=http://127.0.0.1:1234/a&quot;b&lt;c&gt;&amp;d">')
    expect(page).toContain('<script>location.replace("http://127.0.0.1:1234/a\\"b\\u003cc>&d")</script>')
    expect(page).toContain('<meta name="referrer" content="no-referrer">')
  })

  it('says in the help what the browser keeps', () => {
    expect(HELP).toContain('The browser\n      keeps the sign-in address in its history, and a sign-in cookie for one day')
  })
})

// A local HTTPS server, its certificate signed by a throwaway authority made with openssl for the test. The system's
// store is never touched: the test gives the command its own list as the system's.
const OPENSSL = spawnSync('openssl', ['version'], { encoding: 'utf8' }).status === 0
describe.skipIf(!OPENSSL)(`fieldbook status, for a server over HTTPS${OPENSSL ? '' : ' (skipped: openssl is not installed)'}`, () => {
  let saved: string[] = []
  beforeEach(() => {
    saved = tls.getCACertificates('default')
  })
  afterEach(() => {
    tls.setDefaultCACertificates(saved)
  })

  /** A throwaway authority and a certificate for 127.0.0.1 it signed, in the test's folder. */
  function makeCertificates(): { ca: string; key: string; cert: string } {
    const at = (name: string): string => join(home, name)
    writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\n')
    for (const args of [
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '1', '-subj', '/CN=Fieldbook test authority, throwaway'],
      ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('server.key'), '-out', at('server.csr'), '-subj', '/CN=127.0.0.1'],
      ['x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('server.pem'), '-days', '1', '-extfile', at('san.cnf')],
    ]) {
      const made = spawnSync('openssl', args, { encoding: 'utf8' })
      if (made.status !== 0) throw new Error(`openssl ${args[0] ?? ''} failed: ${made.stderr}`)
    }
    return { ca: readFileSync(at('ca.pem'), 'utf8'), key: readFileSync(at('server.key'), 'utf8'), cert: readFileSync(at('server.pem'), 'utf8') }
  }

  it("trusts the system's certificates, as dsh does, and the server is not answering without them", async () => {
    const { ca, key, cert } = makeCertificates()
    const server = createHttpsServer({ key, cert }, (request, response) => {
      response.writeHead(request.url === '/health' ? 200 : 404, { 'content-type': 'application/json', connection: 'close' }).end('{"status":"ok","service":"strata","features":[]}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
      const { saveConfig, defaultConfig, writeToken } = await import('@fieldbook/shared')
      const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
      await saveConfig(paths.configJson, { ...defaultConfig('http://127.0.0.1:18188'), server: { url } })
      await writeToken(paths.credentialsFile, 'lls_TESTTEST_not_a_token_0123456789')
      // Without the authority among the system's certificates, the server cannot be trusted.
      const untrusted = io()
      expect(await statusCommand([], untrusted, { systemCertificates: () => [] })).toBe(EXIT.failed)
      expect(untrusted.stdout).toMatch(new RegExp(`^Server: ${url} is not answering\\. 127\\.0\\.0\\.1:\\d+'s certificate is not one this computer trusts for it: fetch failed \\(.*certificate.*\\)`, 'm'))
      // With it, as when the person's system trusts the server's authority.
      const trusted = io()
      expect(await statusCommand([], trusted, { systemCertificates: () => [ca] })).toBe(EXIT.ok)
      expect(trusted.stdout).toContain(`Server: ${url} is answering.`)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('trusts, by default, what Node trusts with --use-system-ca: its own certificates and the system store', () => {
    // The same certificates, told by their fingerprints: Node keeps each once, written its own way.
    const fingerprints = (pems: readonly string[]): Set<string> => new Set(pems.map((pem) => new X509Certificate(pem).fingerprint256))
    const expected = fingerprints([...tls.getCACertificates('bundled'), ...tls.getCACertificates('system')])
    trustSystemCertificates()
    expect(fingerprints(tls.getCACertificates('default'))).toEqual(expected)
  })
})

describe('what status says', () => {
  const ready: AgentStatus = {
    state: 'ready',
    supervisorPid: 4242,
    dataDir: '/home/you/.local/share/fieldbook',
    dshPid: 4243,
    startedBy: 'vscode',
    environment: { removed: [], proxies: [] },
    versions: { fieldbook: '0.1.0', dsh: '0.2.2-rc.5', node: '24.22.3' },
    configHash: 'x',
    startedAt: '2026-12-02T14:00:00.000Z',
    readyAt: '2026-12-02T14:00:03.000Z',
    sessionsRunning: 1,
    jobsRunning: 2,
    leases: 3,
    lastError: null,
    warnings: [],
    restarts: 1,
    idleSince: null,
  }

  /** The line that says the rest of the person's environment applies, there whatever the agent was given. */
  const REST = '\n  The rest of your environment applies to the agent as to anything you run, including LD_*, OPENSSL_*, SSL_CERT_* and GIT_* variables.'
  /** The end of a text, as long as what it should end with: a failure shows both. */
  const end = (text: string, expected: string): string => text.slice(-expected.length)

  it('describes the agent in each state', () => {
    expect(describeAgent(undefined)).toBe('Agent: not running. It starts when VS Code or `fieldbook run` needs it.')
    const running = describeAgent(ready)
    expect(running).toMatch(
      /^Agent: running since .+ \(DeepSeek Harness 0\.2\.2-rc\.5\), started by vscode: its commands get that environment; 1 session running, 2 background commands; 3 clients\.\n {2}It was started again once after stopping unexpectedly\.\n/,
    )
    expect(end(running, `once after stopping unexpectedly.${REST}`)).toBe(`once after stopping unexpectedly.${REST}`)
    expect(
      describeAgent({
        ...ready,
        state: 'failed',
        lastError: { message: "Fieldbook won't start the agent: a privacy check failed.", findings: [{ code: 'providers', message: 'Another provider is configured.' }], at: '' },
      }),
    ).toBe("Agent: not running. Fieldbook won't start the agent: a privacy check failed.\n  - Another provider is configured.")
    expect(describeAgent({ ...ready, state: 'starting' })).toBe('Agent: starting (DeepSeek Harness 0.2.2-rc.5).')
    // What a check found to look at, without stopping the agent.
    const warning = { code: 'ancestor-node-modules', warning: true, message: '/home/you/node_modules is a node_modules folder above dsh\'s install.' }
    const warned = `; 3 clients.${REST}\n  Warning: /home/you/node_modules is a node_modules folder above dsh's install.`
    expect(end(describeAgent({ ...ready, restarts: 0, warnings: [warning] }), warned)).toBe(warned)
    expect(
      describeAgent({ ...ready, state: 'failed', lastError: { message: 'A check failed.', findings: [{ code: 'env-file', message: 'A .env.' }, warning], at: '' } }),
    ).toBe("Agent: not running. A check failed.\n  - A .env.\n  - Warning: /home/you/node_modules is a node_modules folder above dsh's install.")
    const one = `; 3 clients.\n  NODE_OPTIONS from your environment is not passed to the agent.${REST}`
    expect(end(describeAgent({ ...ready, restarts: 0, environment: { removed: ['NODE_OPTIONS'], proxies: [] } }), one)).toBe(one)
    const three = `; 3 clients.\n  NODE_OPTIONS, NODE_ENV and DSH_PERMISSION_MODE from your environment are not passed to the agent.${REST}\n  The agent's commands use your proxy (HTTPS_PROXY and no_proxy); the server is reached directly.`
    expect(end(describeAgent({ ...ready, restarts: 0, environment: { removed: ['NODE_OPTIONS', 'NODE_ENV', 'DSH_PERMISSION_MODE'], proxies: ['HTTPS_PROXY', 'no_proxy'] } }), three)).toBe(three)
    // Only for an agent that runs: the other states say nothing of its environment.
    expect(describeAgent({ ...ready, state: 'starting' })).not.toContain('The rest of your environment')
  })

  it('describes the server and its status', () => {
    const health = { status: 'ok', service: 'strata', model: 'm', maxContext: 1, images: true, loaded: true, apiKey: true, auth: 'enforced', gateway: '0.1.0', features: null, pairing: null, https: null, console: null, startos: null }
    expect(describeServer('http://YOUR-SERVER.local:8080', health, undefined)).toBe('Server: http://YOUR-SERVER.local:8080 is answering (Outcrop gateway 0.1.0, model m).')
    expect(describeServer('http://YOUR-SERVER.local:8080', { ...health, status: 'loading', loaded: false }, undefined)).toContain('is on, and loading its model')
    expect(describeServer('http://YOUR-SERVER.local:8080', undefined, "Can't reach YOUR-SERVER.local:8080: fetch failed")).toBe(
      "Server: http://YOUR-SERVER.local:8080 is not answering. Can't reach YOUR-SERVER.local:8080: fetch failed Is it on, and is this computer on the same network?",
    )
    expect(describeStatus(null, undefined)).toBe('  Its status for this computer: not offered (this server is older than that).')
    expect(describeStatus(undefined, "The server no longer accepts this computer's token.")).toBe("  Its status for this computer: The server no longer accepts this computer's token.")
  })
})

describe('fieldbook agent stop', () => {
  it('leaves word that VS Code windows are not to start the agent again, even when none runs', async () => {
    const captured = io()
    expect(await main(['agent', 'stop', '--force'], captured)).toBe(EXIT.ok)
    expect(captured.stdout).toBe('The agent is not running. VS Code windows will not start it until you start it.\n')
    expect(await readStoppedOnPurpose(fieldbookPaths({ FIELDBOOK_HOME: home }))).toMatchObject({ by: 'fieldbook agent stop' })
  })
})

