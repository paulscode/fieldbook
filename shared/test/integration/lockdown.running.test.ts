// The pinned dsh, started with Fieldbook's patch against an Outcrop dev stack whose engine follows the tool calls a
// prompt scripts ("[[call <tool> <json>]]"). It shows that dsh works as Fieldbook configures it (the hot-reload rows
// and workspace-changes switched off among the rest, the sign-in cookie good for a day): a session runs a tool call
// and answers, a command that leaves the sandbox asks first, the event stream carries the approval, the subagent
// limits Fieldbook sets while dsh runs take effect, and dsh's own settings cannot change a row the patch states. Then
// the checks before and after a start pass.
//
// Needs FIELDBOOK_DSH_ROOT (the pinned dsh), FIELDBOOK_TEST_SERVER (the dev stack's address, for example
// http://127.0.0.1:18188) and FIELDBOOK_TEST_TOKEN_FILE (a file holding a token for it, which the test copies
// into a throwaway dsh home and never prints). Skipped, saying why, without them. dsh is always stopped at the end.
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { defaultConfig } from '../../src/config.ts'
import type { FieldbookConfig } from '../../src/config.ts'
import { writeToken } from '../../src/credentials.ts'
import { checkDump, checkHomeFiles, checkProfileBundles, checkRunning, parsePinnedDefaults, parsePinnedRows } from '../../src/lockdown.ts'
import { generatePatch } from '../../src/patch.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { PatchOptions } from '../../src/rows.ts'
import { sandboxFolders } from '../../src/sandbox-runner.ts'

const ROOT = process.env['FIELDBOOK_DSH_ROOT'] ?? ''
const DSH = join(ROOT, 'node_modules', '.bin', 'dsh')
const STACK = process.env['FIELDBOOK_TEST_SERVER'] ?? ''
const TOKEN_FILE = process.env['FIELDBOOK_TEST_TOKEN_FILE'] ?? ''
const PINNED = parsePinnedRows(readFileSync(new URL('../../../pin/rows-web.json', import.meta.url), 'utf8'))
const PINNED_DEFAULTS = parsePinnedDefaults(readFileSync(new URL('../../../pin/dump-default-web.yml', import.meta.url), 'utf8'))
const APP_VERSION = '0.1.0'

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
  let config: FieldbookConfig
  let sandboxRunner: PatchOptions['sandboxRunner']
  const approvals: string[] = []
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
    config = { ...base, model: { id: health.model, contextWindow: health.max_context, images: health.images } }
    const bwrap = usableBwrap()
    // The patch carries the script, made for this home.
    if (bwrap !== undefined) sandboxRunner = { bwrapPath: bwrap, ...sandboxFolders(paths()), home: scratch }
    writeFileSync(patchFile(), generatePatch(config, { appVersion: APP_VERSION, sandboxRunner }))
  }, 60_000)

  afterAll(async () => {
    await stop()
    if (scratch !== '') rmSync(scratch, { recursive: true, force: true })
  })

  it('passes the checks before a start', async () => {
    const result = dump()
    expect(result).toMatchObject({ status: 0, stderr: '' })
    expect(checkDump({ dump: result.stdout, stderr: result.stderr, config, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner })).toEqual({ ok: true, findings: [] })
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
    gateway = await connect(launchUrl, (event, answer) => {
      if (event['type'] !== 'waterfall') return
      const request = event['request'] as { toolName?: string } | undefined
      approvals.push(`${String(event['event'])}:${request?.toolName ?? ''}`)
      if (event['event'] === 'approval/request') void answer({ kind: 'result', value: 'allowed-once' })
    })
    expect(gateway.cookieMaxAge).toBe(String(24 * 60 * 60))
    const presets = await gateway.rpc('agentPresets/list', {})
    const catalog = await gateway.rpc('session/modelCatalog', {})
    expect(checkRunning({ presets, providers: catalog, output })).toEqual({ ok: true, findings: [] })
  }, 90_000)

  /** A session of one preset, its events as they come, and a way to prompt it and wait until it is idle. */
  async function session(agentPreset: string): Promise<{ events: Record<string, unknown>[]; ask: (text: string) => Promise<void> }> {
    const live = gateway
    if (live === undefined) throw new Error('dsh is not running')
    const created = (await live.rpc('session/create', { request: { cwd: project(), agentPreset } })) as { sessionId: string; agentPreset?: string }
    expect(created.agentPreset).toBe(agentPreset)
    const events: Record<string, unknown>[] = []
    live.open('session/follow', { request: { address: { kind: 'session', sessionId: created.sessionId }, activate: true } }, (frame) => {
      const value = frame.value as { type?: string; event?: Record<string, unknown> } | undefined
      if (frame.type === 'item' && value?.type === 'event' && value.event !== undefined) events.push(value.event)
    })
    const ask = async (text: string): Promise<void> => {
      await live.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text }] } })
      const end = Date.now() + 120_000
      for (;;) {
        const waited = (await live.rpc('session/wait', { request: { sessionId: created.sessionId, timeoutMs: 10_000, maxMessages: 1 } })) as { reason: string }
        if (waited.reason === 'idle') break
        if (Date.now() > end) throw new Error('the session did not finish in 120 s')
      }
      // The last events arrive on the stream just after the session goes idle.
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return { events, ask }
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
    expect(checkDump({ dump: result.stdout, stderr: result.stderr, config, pinnedRows: PINNED, pinnedDefaults: PINNED_DEFAULTS, appVersion: APP_VERSION, sandboxRunner })).toEqual({ ok: true, findings: [] })
  }, 60_000)
})
