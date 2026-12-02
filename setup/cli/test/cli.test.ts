import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentError, fieldbookPaths } from '@fieldbook/shared'
import type { AgentStatus } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseArgs, UsageError } from '../src/args.ts'
import { describeAgent } from '../src/commands/agent.ts'
import { describeToolCall } from '../src/commands/run.ts'
import { describeServer, describeStatus } from '../src/commands/status.ts'
import { describeAgentError, EXIT, exitCodeFor, overrides, supervisorCommand } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { interimVerifyDump } from '../src/interim-check.ts'
import { HELP, main } from '../src/main.ts'
import { checkSessionFolder } from '../src/session-folder.ts'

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

describe('the command line', () => {
  it('prints its help, with the exit codes, and fails without a command', async () => {
    const help = io()
    expect(await main(['--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(HELP)
    for (const line of ['0    done', '2    the command line was not understood', '3    Fieldbook is not set up on this computer', '4    a privacy check failed', '130  stopped with Ctrl-C']) {
      expect(HELP).toContain(line)
    }
    expect(await main([], io())).toBe(EXIT.usage)
    const version = io()
    expect(await main(['--version'], version)).toBe(EXIT.ok)
    expect(version.stdout).toBe('0.1.0\n')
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

  it('takes dsh and Node from the environment when it names them', () => {
    expect(overrides({})).toEqual({ dshRoot: undefined, nodePath: undefined })
    expect(overrides({ FIELDBOOK_DSH_ROOT: '/opt/dsh' })).toEqual({ dshRoot: '/opt/dsh', nodePath: process.execPath })
    expect(overrides({ FIELDBOOK_DSH_ROOT: '/opt/dsh', FIELDBOOK_NODE: '/opt/node' })).toEqual({ dshRoot: '/opt/dsh', nodePath: '/opt/node' })
  })

  it('gives each failure to start its exit code and its words', () => {
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'not-set-up', message: 'x' }]))).toBe(EXIT.notSetUp)
    expect(exitCodeFor(new AgentError('failed', 'a privacy check failed', [{ code: 'providers', message: 'another provider' }]))).toBe(EXIT.checkFailed)
    expect(exitCodeFor(new AgentError('failed', 'x', [{ code: 'keeps-stopping', message: 'y' }]))).toBe(EXIT.failed)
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

  it('refuses the whole home folder and a relative path (until the shared check replaces this one)', () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
    expect(checkSessionFolder('/home/you/', paths, { HOME: '/home/you' })).toEqual({ ok: false, problem: 'home-folder', message: expect.stringContaining('home folder') as string })
    expect(checkSessionFolder('/home/you/./', paths, { HOME: '/home/you' })).toMatchObject({ ok: false, problem: 'home-folder' })
    expect(checkSessionFolder('project', paths, { HOME: '/home/you' })).toMatchObject({ ok: false, problem: 'not-absolute' })
    expect(checkSessionFolder('/home/you/project', paths, { HOME: '/home/you' })).toEqual({ ok: true })
  })

  it('says why it will not work on the home folder, and exits 1', async () => {
    const { saveConfig, defaultConfig } = await import('@fieldbook/shared')
    await saveConfig(fieldbookPaths({ FIELDBOOK_HOME: home }).configJson, defaultConfig('http://127.0.0.1:18188'))
    const out = io({ HOME: home })
    expect(await main(['run', '--cwd', home, 'do something'], out)).toBe(EXIT.failed)
    expect(out.stderr).toContain('Fieldbook does not work on your whole home folder')
  })
})

describe('the check of the dump until the lockdown check is merged', () => {
  const dump = (providers: string): string =>
    `# == @deepseek-ai/dsh-web-app\n- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:\n    providers:\n${providers}`
  const outcrop = '      outcrop:\n        baseURL: http://127.0.0.1:18188/v1\n'

  it('passes a dump with only the outcrop provider and no warning, and finds the rest', async () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: home })
    const { saveConfig, defaultConfig } = await import('@fieldbook/shared')
    await saveConfig(paths.configJson, defaultConfig('http://127.0.0.1:18188'))
    const check = interimVerifyDump(paths)
    await expect(check(dump(outcrop), '')).resolves.toEqual({ ok: true, findings: [] })
    const other = await check(dump(`${outcrop}      deepseek:\n        baseURL: https://api.example/\n`), '')
    expect(other.findings.map((finding) => finding.code)).toEqual(['providers'])
    const moved = await check(dump('      outcrop:\n        baseURL: http://192.0.2.1:8080/v1\n'), '')
    expect(moved.findings.map((finding) => finding.code)).toEqual(['server'])
    const warned = await check(dump(outcrop), 'patch row "nope" not found')
    expect(warned.findings.map((finding) => finding.code)).toEqual(['dump-warnings'])
    const broken = await check('- id: [unclosed', '')
    expect(broken.findings.map((finding) => finding.code)).toEqual(['dump-unreadable'])
  })
})

describe('what status says', () => {
  const ready: AgentStatus = {
    state: 'ready',
    supervisorPid: 4242,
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
    restarts: 1,
    idleSince: null,
  }

  it('describes the agent in each state', () => {
    expect(describeAgent(undefined)).toBe('Agent: not running. It starts when VS Code or `fieldbook run` needs it.')
    expect(describeAgent(ready)).toMatch(
      /^Agent: running since .+ \(DeepSeek Harness 0\.2\.2-rc\.5\), started by vscode: its commands get that environment; 1 session running, 2 background commands; 3 clients\.\n {2}It was started again once after stopping unexpectedly\.$/,
    )
    expect(
      describeAgent({
        ...ready,
        state: 'failed',
        lastError: { message: "Fieldbook won't start the agent: a privacy check failed.", findings: [{ code: 'providers', message: 'Another provider is configured.' }], at: '' },
      }),
    ).toBe("Agent: not running. Fieldbook won't start the agent: a privacy check failed.\n  - Another provider is configured.")
    expect(describeAgent({ ...ready, state: 'starting' })).toBe('Agent: starting (DeepSeek Harness 0.2.2-rc.5).')
    expect(describeAgent({ ...ready, restarts: 0, environment: { removed: ['NODE_OPTIONS'], proxies: [] } })).toMatch(
      /\n {2}NODE_OPTIONS from your environment is not passed to the agent\.$/,
    )
    expect(describeAgent({ ...ready, restarts: 0, environment: { removed: ['NODE_OPTIONS', 'NODE_ENV', 'DSH_PERMISSION_MODE'], proxies: ['HTTPS_PROXY', 'no_proxy'] } })).toMatch(
      /\n {2}NODE_OPTIONS, NODE_ENV and DSH_PERMISSION_MODE from your environment are not passed to the agent\.\n {2}The agent's commands use your proxy \(HTTPS_PROXY and no_proxy\); the server is reached directly\.$/,
    )
  })

  it('describes the server and its status', () => {
    const health = { status: 'ok', service: 'strata', model: 'm', maxContext: 1, images: true, loaded: true, apiKey: true, auth: 'enforced', gateway: '0.1.0', features: null, pairing: null }
    expect(describeServer('http://YOUR-SERVER.local:8080', health, undefined)).toBe('Server: http://YOUR-SERVER.local:8080 is answering (Outcrop gateway 0.1.0, model m).')
    expect(describeServer('http://YOUR-SERVER.local:8080', { ...health, status: 'loading', loaded: false }, undefined)).toContain('is on, and loading its model')
    expect(describeServer('http://YOUR-SERVER.local:8080', undefined, "Can't reach YOUR-SERVER.local:8080: fetch failed")).toBe(
      "Server: http://YOUR-SERVER.local:8080 is not answering. Can't reach YOUR-SERVER.local:8080: fetch failed Is it on, and is this computer on the same network?",
    )
    expect(describeStatus(null, undefined)).toBe('  Its status for this computer: not offered (this server is older than that).')
    expect(describeStatus(undefined, "The server no longer accepts this computer's token.")).toBe("  Its status for this computer: The server no longer accepts this computer's token.")
  })
})
