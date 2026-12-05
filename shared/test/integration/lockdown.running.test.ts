// The pinned dsh, started with Fieldbook's patch against an Outcrop dev stack whose engine follows the tool calls a
// prompt scripts ("[[call <tool> <json>]]"). It shows that dsh works as Fieldbook configures it (the hot-reload rows
// and workspace-changes switched off among the rest, the sign-in cookie good for a day): a session runs a tool call
// and answers, a command that leaves the sandbox asks first, the event stream carries the approval, dsh's own file
// tools ask before they change a file other programs run (Fieldbook's guard, the repository's copy), the subagent
// limits Fieldbook sets while dsh runs take effect, and dsh's own settings cannot change a row the patch states. Then
// the checks before and after a start pass.
//
// Needs FIELDBOOK_DSH_ROOT (the pinned dsh), FIELDBOOK_TEST_SERVER (the dev stack's address, for example
// http://127.0.0.1:18188) and FIELDBOOK_TEST_TOKEN_FILE (a file holding a token for it, which the test copies
// into a throwaway dsh home and never prints). Skipped, saying why, without them. dsh is always stopped at the end.
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { REFUSAL } from '../../dsh-plugins/fieldbook-guard.mjs'
import { ControlServer } from '../../src/agent/control.ts'
import { defaultConfig } from '../../src/config.ts'
import type { FieldbookConfig } from '../../src/config.ts'
import { writeToken } from '../../src/credentials.ts'
import { checkDump, checkHomeFiles, checkProfileBundles, checkRunning, parsePinnedDefaults, parsePinnedRows } from '../../src/lockdown.ts'
import { generatePatch } from '../../src/patch.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { PatchOptions } from '../../src/rows.ts'
import { sandboxFolders } from '../../src/sandbox-runner.ts'
import { SESSION_FOLDER_REQUEST, sessionFolderAnswer } from '../../src/session-folder.ts'

const ROOT = process.env['FIELDBOOK_DSH_ROOT'] ?? ''
const DSH = join(ROOT, 'node_modules', '.bin', 'dsh')
const STACK = process.env['FIELDBOOK_TEST_SERVER'] ?? ''
const TOKEN_FILE = process.env['FIELDBOOK_TEST_TOKEN_FILE'] ?? ''
const PINNED = parsePinnedRows(readFileSync(new URL('../../../pin/rows-web.json', import.meta.url), 'utf8'))
const PINNED_DEFAULTS = parsePinnedDefaults(readFileSync(new URL('../../../pin/dump-default-web.yml', import.meta.url), 'utf8'))
const APP_VERSION = '0.1.0'
/** Fieldbook's guard: the repository's copy of what setup installs into the core. */
const GUARD = fileURLToPath(new URL('../../dsh-plugins/fieldbook-guard.mjs', import.meta.url))

function whyNot(): string | undefined {
  if (ROOT === '') return 'FIELDBOOK_DSH_ROOT is not set'
  if (!existsSync(DSH)) return `there is no dsh in ${ROOT}`
  if (STACK === '' || TOKEN_FILE === '') return 'FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE are not both set'
  if (!existsSync(TOKEN_FILE)) return `there is no token file at ${TOKEN_FILE}`
  return undefined
}
const SKIPPED = whyNot()

/** bwrap, where it can make dsh's sandbox here; without it the patch has no sandbox script, as setup would do. */
function usableBwrap(): string | undefined {
  for (const folder of (process.env['PATH'] ?? '').split(delimiter)) {
    const program = join(folder, 'bwrap')
    if (folder === '' || !existsSync(program)) continue
    const probe = spawnSync(program, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--unshare-net', '--', 'true'], { timeout: 10_000 })
    return probe.status === 0 ? program : undefined
  }
  return undefined
}

/** A WebSocket message as text, whatever form ws hands it over in. */
function messageText(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8')
}

interface Gateway {
  /** How long the sign-in cookie lasts, in seconds, as dsh set it. */
  readonly cookieMaxAge: string | undefined
  rpc(method: string, args: unknown): Promise<unknown>
  open(endpoint: string, args: unknown, onFrame: (frame: { type: string; value?: unknown }) => void): void
  close(): void
}

/** A minimal client of dsh's web gateway: sign in with the launch URL's token, then calls and streams. */
async function connect(launchUrl: string, onEvent: (event: Record<string, unknown>, answer: (outcome: unknown) => Promise<unknown>) => void): Promise<Gateway> {
  const signIn = await fetch(launchUrl, { redirect: 'manual' })
  const setCookie = signIn.headers.get('set-cookie') ?? ''
  const cookie = setCookie.split(';', 1)[0] ?? ''
  const origin = new URL(launchUrl).origin
  const rpc = async (method: string, args: unknown): Promise<unknown> => {
    const response = await fetch(`${origin}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
    })
    const body = (await response.json()) as { result?: { ok: boolean; value?: unknown; error?: { code: string; message: string } } }
    if (body.result?.ok !== true) throw new Error(`${method}: ${body.result?.error?.code ?? response.status}: ${body.result?.error?.message ?? ''}`)
    return body.result.value
  }
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/api/remote.mux`, { headers: { cookie } })
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const streams = new Map<string, (frame: { type: string; value?: unknown }) => void>()
  socket.on('message', (data) => {
    const frame = JSON.parse(messageText(data)) as { streamId: string; type: string; value?: unknown }
    streams.get(frame.streamId)?.(frame)
  })
  const open = (endpoint: string, args: unknown, onFrame: (frame: { type: string; value?: unknown }) => void): void => {
    const streamId = randomUUID()
    streams.set(streamId, onFrame)
    socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }))
  }
  let clientId = ''
  await new Promise<void>((resolve) => {
    open('$events', {}, (frame) => {
      const value = frame.value as Record<string, unknown> | undefined
      if (frame.type !== 'item' || value === undefined) return
      if (value['type'] === 'ready') {
        clientId = String(value['clientId'])
        resolve()
        return
      }
      onEvent(value, (outcome) => rpc('$events/result', { clientId, eventId: value['eventId'], outcome }))
    })
  })
  return { cookieMaxAge: /;\s*Max-Age=(\d+)/i.exec(setCookie)?.[1], rpc, open, close: () => socket.close() }
}

describe.skipIf(SKIPPED !== undefined)(`the pinned dsh running with Fieldbook's patch${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  let scratch = ''
  let child: ChildProcess | undefined
  let output = ''
  let gateway: Gateway | undefined
  /** The supervisor's part the guard asks for (the session-folder rule), on its socket in the folder dsh starts in. */
  let control: ControlServer | undefined
  let config: FieldbookConfig
  let sandboxRunner: PatchOptions['sandboxRunner']
  const approvals: string[] = []
  /** Each approval asked for, as the person sees it: the tool, and the reason dsh shows. */
  const reasons: string[] = []
  /** How the person answers approvals. */
  let answer: 'allowed-once' | 'rejected' = 'allowed-once'
  const env = (): NodeJS.ProcessEnv => ({
    PATH: process.env['PATH'] ?? '',
    HOME: scratch,
    LANG: 'C.UTF-8',
    ...(process.env['TMPDIR'] === undefined ? {} : { TMPDIR: process.env['TMPDIR'] }),
    DSH_HOME: paths().dshHome,
    DSH_AGENTS_HOME: paths().agentsHome,
    DSH_TELEMETRY_MODE: 'DISABLED',
    DSH_TELEMETRY_DISABLED: '1',
  })
  const paths = (): ReturnType<typeof fieldbookPaths> => fieldbookPaths({ FIELDBOOK_HOME: join(scratch, 'fieldbook') })
  const project = (): string => join(scratch, 'project')
  const patchFile = (): string => paths().patchFile

  const dump = (): { status: number | null; stdout: string; stderr: string } =>
    spawnSync(process.execPath, [DSH, 'web', '--patch', patchFile(), '--dump-config'], { cwd: paths().runDir, env: env(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })

  async function stop(): Promise<void> {
    const running = child
    child = undefined
    gateway?.close()
    if (running === undefined || running.exitCode !== null || running.signalCode !== null) return
    const exited = new Promise((resolve) => running.once('exit', resolve))
    running.kill('SIGTERM')
    const hard = setTimeout(() => running.kill('SIGKILL'), 8000)
    await exited
    clearTimeout(hard)
  }

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'fieldbook-running-'))
    for (const folder of [paths().dshHome, paths().agentsHome, paths().runDir, paths().configDir, project()]) mkdirSync(folder, { recursive: true })
    writeFileSync(join(project(), 'README.md'), '# A project\n')
    // The token goes from its file into the throwaway dsh home, by path: the test never shows it.
    await writeToken(paths().credentialsFile, readFileSync(TOKEN_FILE, 'utf8').trim())
    const health = (await (await fetch(`${STACK}/health`)).json()) as { model: string; max_context: number; images: boolean }
    const base = defaultConfig(STACK)
    config = { ...base, model: { id: health.model, contextWindow: health.max_context, images: health.images }, options: { ...base.options, commandsNetwork: 'ask' } }
    const bwrap = usableBwrap()
    // The patch carries the script, made for this home. dsh runs here without Fieldbook's supervisor, which keeps the
    // proxy of "Ask per site" (network.test.ts tries that): so "Off".
    if (bwrap !== undefined) sandboxRunner = { bwrapPath: bwrap, ...sandboxFolders(paths()), home: scratch }
    writeFileSync(patchFile(), generatePatch(config, { appVersion: APP_VERSION, sandboxRunner, guardPlugin: GUARD }))
    // dsh runs here without Fieldbook's supervisor; the guard asks the session-folder rule before each tool call, so
    // this answers it, as the supervisor does, in the runtime folder dsh is started in.
    const listening = await ControlServer.listen(join(paths().runDir, 'agent.sock'), join(paths().runDir, 'agent.sock.lock'), {
      ping: () => ({}),
      [SESSION_FOLDER_REQUEST]: (request) => {
        const verdict = sessionFolderAnswer(request, paths(), env())
        if (verdict === undefined) throw new Error('The request names no folder.')
        return verdict
      },
    })
    if (listening === 'already-running') throw new Error('something listens at the control socket already')
    control = listening
  }, 60_000)

  afterAll(async () => {
    await stop()
    await control?.close()
    if (scratch !== '') rmSync(scratch, { recursive: true, force: true })
  })

  it('passes the checks before a start', async () => {
    const result = dump()
    expect(result).toMatchObject({ status: 0, stderr: '' })
    expect(checkDump({ dump: result.stdout, stderr: result.stderr, config, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner, guardPlugin: GUARD })).toEqual({ ok: true, findings: [] })
    expect(checkProfileBundles(readFileSync(paths().profilePackageJson, 'utf8'))).toEqual({ ok: true, findings: [] })
    expect(await checkHomeFiles(paths())).toEqual({ ok: true, findings: [] })
  })

  it('starts with the hot-reload rows switched off and a cookie good for a day, and passes the checks after a start', async () => {
    const started = spawn(process.execPath, [DSH, 'web', '--patch', patchFile(), '--no-open', '--port', '0'], { cwd: paths().runDir, env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
    child = started
    const launchUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('dsh web was not ready in 60 s')), 60_000)
      const read = (chunk: Buffer): void => {
        output += chunk.toString('utf8')
        const ready = /dsh web: (http:\/\/\S+)/.exec(output)
        if (ready !== null) {
          clearTimeout(timer)
          resolve(ready[1] ?? '')
        }
      }
      started.stdout.on('data', read)
      started.stderr.on('data', read)
      started.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`dsh web ended with ${String(code)} before it was ready`))
      })
    })
    gateway = await connect(launchUrl, (event, reply) => {
      if (event['type'] !== 'waterfall') return
      const request = event['request'] as { toolName?: string; displayReason?: { en?: string } } | undefined
      approvals.push(`${String(event['event'])}:${request?.toolName ?? ''}`)
      if (event['event'] !== 'approval/request') return
      reasons.push(`${request?.toolName ?? ''}: ${request?.displayReason?.en ?? ''}`)
      void reply({ kind: 'result', value: answer })
    })
    expect(gateway.cookieMaxAge).toBe(String(24 * 60 * 60))
    const presets = await gateway.rpc('agentPresets/list', {})
    const catalog = await gateway.rpc('session/modelCatalog', {})
    expect(checkRunning({ presets, providers: catalog, output })).toEqual({ ok: true, findings: [] })
  }, 90_000)

  /**
   * A session of one preset, in a folder: its events as they come, a way to prompt it and wait until it is idle, and a
   * way to wait until it is idle again.
   */
  async function session(agentPreset: string, cwd = project()): Promise<{ events: Record<string, unknown>[]; ask: (text: string) => Promise<void>; idle: () => Promise<void> }> {
    const live = gateway
    if (live === undefined) throw new Error('dsh is not running')
    const created = (await live.rpc('session/create', { request: { cwd, agentPreset } })) as { sessionId: string; agentPreset?: string }
    expect(created.agentPreset).toBe(agentPreset)
    const events: Record<string, unknown>[] = []
    live.open('session/follow', { request: { address: { kind: 'session', sessionId: created.sessionId }, activate: true } }, (frame) => {
      const value = frame.value as { type?: string; event?: Record<string, unknown> } | undefined
      if (frame.type === 'item' && value?.type === 'event' && value.event !== undefined) events.push(value.event)
    })
    const idle = async (): Promise<void> => {
      const end = Date.now() + 120_000
      for (;;) {
        const waited = (await live.rpc('session/wait', { request: { sessionId: created.sessionId, timeoutMs: 10_000, maxMessages: 1 } })) as { reason: string }
        if (waited.reason === 'idle') break
        if (Date.now() > end) throw new Error('the session did not finish in 120 s')
      }
      // The last events arrive on the stream just after the session goes idle.
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const ask = async (text: string): Promise<void> => {
      await live.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text }] } })
      await idle()
    }
    return { events, ask, idle }
  }
  const call = (name: string, args: unknown): string => `[[call ${name} ${JSON.stringify(args)}]]`
  const results = (events: readonly Record<string, unknown>[]): { isError: boolean; text: string }[] =>
    events
      .filter((event) => event['type'] === 'tool/result')
      .map((event) => {
        const message = (event['data'] as { message: { isError?: boolean; content: { text?: string }[] } }).message
        return { isError: message.isError === true, text: message.content.map((part) => part.text ?? '').join('') }
      })

  it('runs a tool call in a session and answers', async () => {
    const { events, ask } = await session('fieldbook')
    await ask(`Run it. ${call('bash', { description: 'Write a file', command: 'echo hello > hello.txt && cat hello.txt' })}`)
    expect(results(events)).toEqual([{ isError: false, text: 'hello\n' }])
    expect(readFileSync(join(project(), 'hello.txt'), 'utf8')).toBe('hello\n')
    expect(events.some((event) => event['type'] === 'assistant/message')).toBe(true)
    expect(events.map((event) => event['type'])).toContain('turn/end')
  }, 150_000)

  it('asks before a command leaves the sandbox, through the event stream, and runs it once approved', async () => {
    const { events, ask } = await session('fieldbook')
    await ask(`Run it. ${call('bash', { description: 'Outside', command: 'echo outside', sandbox_permissions: 'danger-full-access', justification: 'A test of the approval.' })}`)
    expect(approvals).toContain('approval/request:bash')
    expect(results(events)).toEqual([{ isError: false, text: 'outside\n' }])
    const types = events.map((event) => event['type'])
    expect(types).toContain('approval/asked')
    expect(types).toContain('approval/decided')
  }, 150_000)

  it("asks before dsh's own file tools change a file other programs run, and changes it only when allowed", async () => {
    // A project with a repository, a nested one, VS Code's settings, a link into .git and an ordinary file.
    const folder = join(scratch, 'guarded')
    const gitConfig = '[core]\n\trepositoryformatversion = 0\n'
    const changed = '[core]\n\tchanged = true\n'
    for (const sub of ['.git', join('sub', '.git'), '.vscode']) mkdirSync(join(folder, sub), { recursive: true })
    writeFileSync(join(folder, '.git', 'config'), gitConfig)
    writeFileSync(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(folder, 'sub', '.git', 'config'), gitConfig)
    writeFileSync(join(folder, '.vscode', 'settings.json'), '{}\n')
    writeFileSync(join(folder, 'notes.txt'), 'one\n')
    symlinkSync('.git', join(folder, 'link-to-git'))
    const file = (...parts: string[]): string => readFileSync(join(folder, ...parts), 'utf8')
    // The preset with subagents, for the last case.
    const { events, ask, idle } = await session('fieldbook-s', folder)
    /** One prompt, the person answering so: what each call returned, and what the person was asked. */
    const turn = async (text: string, reply: typeof answer): Promise<{ results: { isError: boolean; text: string }[]; asked: string[] }> => {
      const [resultsBefore, askedBefore] = [results(events).length, reasons.length]
      answer = reply
      try {
        await ask(text)
      } finally {
        answer = 'allowed-once'
      }
      return { results: results(events).slice(resultsBefore), asked: reasons.slice(askedBefore) }
    }
    const readWrite = (path: string, content: string): string => `${call('read', { file_path: path })} ${call('write', { file_path: path, content })}`
    const asking = (tool: string, path: string): string => `${tool}: The agent wants to change ${path}; other programs run what is in it.`
    const refused = (path: string): { isError: boolean; text: string } => ({ isError: true, text: `Error: ${REFUSAL.replace('{path}', path)}` })

    // An ordinary file: changed as before, without a question.
    const ordinary = await turn(`Ordinary. ${readWrite('notes.txt', 'two\n')}`, 'rejected')
    expect(ordinary.asked).toEqual([])
    expect(ordinary.results.map((result) => result.isError)).toEqual([false, false])
    expect(file('notes.txt')).toBe('two\n')

    // The repository's settings: the person is asked and says no; the file is as it was, and the model is told to ask.
    const repository = await turn(`Repository. ${readWrite('.git/config', changed)}`, 'rejected')
    expect(repository.asked).toEqual([asking('write', '.git/config')])
    expect(repository.results[1]).toEqual(refused('.git/config'))
    expect(file('.git', 'config')).toBe(gitConfig)

    // A nested repository's: the same.
    const nested = await turn(`Nested. ${readWrite('sub/.git/config', changed)}`, 'rejected')
    expect(nested.asked).toEqual([asking('write', 'sub/.git/config')])
    expect(nested.results[1]).toEqual(refused('sub/.git/config'))
    expect(file('sub', '.git', 'config')).toBe(gitConfig)

    // Through a link into .git: asked about by both names.
    const linked = await turn(`Linked. ${readWrite('link-to-git/config', changed)}`, 'rejected')
    expect(linked.asked).toEqual([asking('write', 'link-to-git/config (.git/config)')])
    expect(linked.results[1]).toEqual(refused('link-to-git/config (.git/config)'))
    expect(file('.git', 'config')).toBe(gitConfig)

    // edit as well as write.
    const edited = await turn(`Edit. ${call('read', { file_path: '.git/HEAD' })} ${call('edit', { file_path: '.git/HEAD', old_string: 'main', new_string: 'other' })}`, 'rejected')
    expect(edited.asked).toEqual([asking('edit', '.git/HEAD')])
    expect(edited.results[1]).toEqual(refused('.git/HEAD'))
    expect(file('.git', 'HEAD')).toBe('ref: refs/heads/main\n')

    // VS Code's settings: the person is asked and allows it once, and the change is made.
    const allowed = await turn(`Allowed. ${readWrite('.vscode/settings.json', '{"a": 1}\n')}`, 'allowed-once')
    expect(allowed.asked).toEqual([asking('write', '.vscode/settings.json')])
    expect(allowed.results.map((result) => result.isError)).toEqual([false, false])
    expect(file('.vscode', 'settings.json')).toBe('{"a": 1}\n')

    // A subagent's file tools, in the same folder. dsh never lets a subagent ask the person: it rejects every approval
    // a subagent asks for, without a question. So the change is refused at once, and the subagent says so when it
    // has finished; its ordinary file is written. Its calls go in its prompt, their brackets as JSON escapes, so that
    // the engine reads them as the subagent's and not as the end of this call.
    const askedBefore = reasons.length
    const subagentPrompt = `${call('write', { file_path: 'from-subagent.txt', content: 'hi\n' })} ${readWrite('.vscode/settings.json', '{"b": 2}\n')}`
    const escaped = JSON.stringify({ description: 'Change files', prompt: subagentPrompt }).replace(/\[/g, '\\u005b').replace(/\]/g, '\\u005d')
    const delegated = await turn(`Delegate. [[call subagent ${escaped}]]`, 'allowed-once')
    expect(delegated.results).toMatchObject([{ isError: false, text: expect.stringMatching(/^started subagent /) as unknown }])
    // It runs in the background: its closing message comes to this session, which then takes a turn of its own.
    const end = Date.now() + 120_000
    let closing: string | undefined
    while ((closing = events.map((event) => JSON.stringify(event)).find((text) => text.includes('finished and will do no further work'))) === undefined) {
      if (Date.now() > end) throw new Error('the subagent did not finish in 120 s')
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    await idle()
    expect(closing).toContain('Error: Changing .vscode/settings.json was not allowed')
    expect(reasons.slice(askedBefore)).toEqual([])
    expect(file('from-subagent.txt')).toBe('hi\n')
    expect(file('.vscode', 'settings.json')).toBe('{"a": 1}\n')

    // dsh keeps its own record of each question and its answer.
    const types = events.map((event) => event['type'])
    expect(types).toContain('approval/asked')
    expect(types).toContain('approval/decided')
  }, 300_000)

  it("applies the subagent limits Fieldbook sets while dsh runs at once, without dsh's hot reload", async () => {
    const live = gateway
    if (live === undefined) throw new Error('dsh is not running')
    const described = (await live.rpc('settings/describe', {})) as { namespaces?: { ns?: string; revision?: unknown }[] }
    const revision = described.namespaces?.find((namespace) => namespace.ns === 'subagent')?.revision
    await live.rpc('settings/update', { ns: 'subagent', patch: { maxDepth: 0, maxActiveSubagents: 1 }, expectedRevision: revision })
    const { events, ask } = await session('fieldbook-s')
    await ask(`Delegate. ${call('subagent', { description: 'Say hi', prompt: 'Reply with the word hi.' })}`)
    const [delegated] = results(events)
    expect(delegated?.isError).toBe(true)
    expect(delegated?.text).toContain('maxDepth 0')
  }, 150_000)

  it("refuses, through dsh's own settings, a change to a row the patch states", async () => {
    const live = gateway
    if (live === undefined) throw new Error('dsh is not running')
    const described = (await live.rpc('settings/describe', {})) as { namespaces?: { ns?: string; revision?: unknown }[] }
    const revision = described.namespaces?.find((namespace) => namespace.ns === 'permission')?.revision
    await expect(live.rpc('settings/update', { ns: 'permission', patch: { defaultPreset: 'danger-full-access' }, expectedRevision: revision })).rejects.toThrow(
      /overridden by a home patch or command-line overlay/,
    )
  })

  it('stops, having reported nothing that failed to load, and the checks for the next start pass on what it left', async () => {
    await stop()
    expect(output).not.toMatch(/did not activate|warning/i)
    // dsh's home now holds what a run writes: sessions, storages, and the subagent limits in the profile patch.
    expect(await checkHomeFiles(paths())).toEqual({ ok: true, findings: [] })
    const result = dump()
    expect(result).toMatchObject({ status: 0, stderr: '' })
    expect(checkDump({ dump: result.stdout, stderr: result.stderr, config, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner, guardPlugin: GUARD })).toEqual({ ok: true, findings: [] })
  }, 60_000)
})
