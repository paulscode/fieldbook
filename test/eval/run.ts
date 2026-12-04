// Fieldbook's evaluation (README.md beside this file): real coding tasks through the pinned dsh, set up as Fieldbook
// sets it up, against a real server. For each task: a throwaway Fieldbook home and agent, a new session in the task's
// own project, one prompt, and the task's mechanical check once nothing runs any more. A proxy of the runner's own
// between dsh and the server reads the server's own counts of each request (tokens read, reused, written; times).
//
//   node test/eval/run.ts --server URL --token-file PATH [options]
//   node test/eval/run.ts --self-check [--codebase DIR]
//
// Results go to --out (internal_docs/eval/<time> of this repository by default, which git ignores), never printed
// with a token. Nothing is run in CI: it needs a real server.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { findOrStartAgent, stopAgent } from '../../shared/src/agent/client.ts'
import type { AgentConnection } from '../../shared/src/agent/client.ts'
import { resolveDshLauncher, writeInstall } from '../../shared/src/agent/install.ts'
import { cancelTurn, createSession, followSession, listSessions, modelCatalog, promptSession, selectModel, sessionState } from '../../shared/src/gateway/api.ts'
import { GatewayClient } from '../../shared/src/gateway/client.ts'
import type { EventChannel } from '../../shared/src/gateway/client.ts'
import type { SessionEvent } from '../../shared/src/gateway/wire.ts'
import { makeHome, supervisorFor, testInstall } from '../../shared/test/integration/helpers.ts'
import type { TestHome } from '../../shared/test/integration/helpers.ts'
import { resultsFolderProblem } from './results-folder.ts'
import { changedFiles, DEFAULT_TASKS, outsideAllowed, TASKS } from './tasks.ts'
import type { Context, RunFacts, Task, Verdict } from './tasks.ts'

const REPO = fileURLToPath(new URL('../..', import.meta.url))

const USAGE = `Usage:
  node test/eval/run.ts --server URL --token-file PATH [options]
  node test/eval/run.ts --self-check [--codebase DIR] [--tasks LIST]

  --server URL        the Outcrop server, as setup is given it (http://YOUR-SERVER.local:8080)
  --token-file PATH   a file holding a token for it; read, never printed
  --ca-file PATH      the server's certificate authority, for an https server whose certificate it signed
  --dsh-root DIR      the pinned dsh's install (npm ci --ignore-scripts of pin/); FIELDBOOK_DSH_ROOT by default
  --tasks LIST        tasks by name, separated by commas, or "all" (default: all but those that need --codebase)
  --codebase DIR      Outcrop's Python package (console/outcrop of a checkout), for explore, delegate, forktask, trace
  --thinking on|off   choose thinking for each session (default: as Fieldbook's preset leaves it)
  --approve ANSWER    how requests to approve are answered: allowed-once (default) or rejected
  --timeout SECONDS   for one task, after which its turn is stopped (default 1500)
  --out DIR           where results go (default internal_docs/eval/<time> of this repository; never elsewhere in it)
  --label TEXT        a name for this run, kept with its results (the server's name, say)
  --keep              keep each task's home and project
  --self-check        no server: check each task's check, which must fail the untouched project and pass the
                      reference solution, and catch every wrong version of the code with the reference's tests
  --list              list the tasks`

const { values: options } = parseArgs({
  options: {
    server: { type: 'string' },
    'token-file': { type: 'string' },
    'ca-file': { type: 'string' },
    'dsh-root': { type: 'string' },
    tasks: { type: 'string' },
    codebase: { type: 'string' },
    thinking: { type: 'string' },
    approve: { type: 'string', default: 'allowed-once' },
    timeout: { type: 'string', default: '1500' },
    out: { type: 'string' },
    label: { type: 'string' },
    keep: { type: 'boolean', default: false },
    'self-check': { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
})

function fail(message: string, code = 2): never {
  process.stderr.write(`eval: ${message}\n`)
  process.exit(code)
}

if (options.help) {
  console.log(USAGE)
  process.exit(0)
}
if (options.list) {
  for (const [name, task] of Object.entries(TASKS)) console.log(`${name.padEnd(10)} ${task.title}${task.needs === 'codebase' ? ' (needs --codebase)' : ''}${task.preset === undefined ? '' : ` [${task.preset}]`}`)
  process.exit(0)
}

const context: Context = { codebase: options.codebase === undefined ? undefined : resolve(options.codebase) }
if (context.codebase !== undefined && !existsSync(join(context.codebase, 'gateway'))) fail(`${context.codebase} is not Outcrop's Python package: it has no gateway folder (console/outcrop of a checkout)`)
const names = options.tasks === undefined ? (context.codebase === undefined ? DEFAULT_TASKS : Object.keys(TASKS)) : options.tasks === 'all' ? Object.keys(TASKS) : options.tasks.split(',').map((name) => name.trim())
for (const name of names) if (TASKS[name] === undefined) fail(`there is no task ${name} (--list)`)
const chosen = names.map((name) => [name, TASKS[name] as Task] as const)
const missing = chosen.filter(([, task]) => task.needs === 'codebase' && context.codebase === undefined).map(([name]) => name)
if (missing.length > 0) fail(`${missing.join(', ')} read Outcrop's code: give --codebase`)

if (options['self-check']) process.exit(selfCheck())
await evaluate()

// --- --self-check ---

/** Each check against the untouched project (it must fail) and against the reference solution (it must pass). */
function selfCheck(): number {
  let bad = 0
  for (const [name, task] of chosen) {
    const problems: string[] = []
    const untouched = inProject(task, () => ({ answer: '', toolCalls: {} }))
    if (untouched.verdict.ok) problems.push(`passes the untouched project (${untouched.verdict.detail})`)
    const solved = inProject(task, (dir) => task.reference(dir, context))
    if (!solved.verdict.ok) problems.push(`fails the reference (${solved.verdict.detail})`)
    if (solved.stray.length > 0) problems.push(`the reference changes files the task may not: ${solved.stray.join(', ')}`)
    const mutants = solved.verdict.mutants
    if (mutants !== undefined && mutants.caught !== mutants.of) problems.push(`the reference's tests miss wrong versions: ${mutants.missed.join(', ')}`)
    if (/not scored/.test(solved.verdict.detail)) problems.push(`the reference's tests are not scored (${solved.verdict.detail})`)
    console.log(`${name.padEnd(10)} ${problems.length === 0 ? `ok    ${solved.verdict.detail}` : `FAIL  ${problems.join('; ')}`}`)
    if (problems.length > 0) bad += 1
  }
  console.log(`eval: ${chosen.length - bad} of ${chosen.length} tasks' checks are as they should be`)
  return bad === 0 ? 0 : 1
}

/**
 * Build the task's project in a folder of its own, let `act` play the model (the reference, or nobody), and judge it:
 * the files changed outside what the task may change, then the check (which writes its hidden tests after).
 */
function inProject(task: Task, act: (dir: string) => RunFacts): { verdict: Verdict; stray: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'fieldbook-eval-self-'))
  try {
    task.setup(dir, context)
    const base = git(dir, ['rev-parse', 'HEAD'])
    const facts = act(dir)
    const stray = outsideAllowed(changedFiles(dir, base), task.mayChange)
    return { verdict: task.check(dir, facts), stray }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function git(dir: string, args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

// --- A run against a server ---

/** One request to the model, with the server's own counts from the end of its stream. */
interface Counted {
  readonly session: string | undefined
  readonly status: number
  readonly ms: number
  readonly promptTokens?: number
  readonly cachedTokens?: number
  readonly outTokens?: number
  readonly readMs?: number
  readonly writeMs?: number
}

async function evaluate(): Promise<void> {
  const server = options.server ?? fail('--server is needed (or --self-check)')
  const tokenFile = options['token-file'] ?? fail('--token-file is needed')
  const dshRoot = options['dsh-root'] ?? process.env['FIELDBOOK_DSH_ROOT'] ?? fail('--dsh-root is needed: the pinned dsh, installed with npm ci --ignore-scripts of pin/')
  if (!['allowed-once', 'rejected'].includes(options.approve)) fail('--approve is allowed-once or rejected')
  if (options.thinking !== undefined && !['on', 'off'].includes(options.thinking)) fail('--thinking is on or off')
  const timeoutMs = Number(options.timeout) * 1000
  if (!(timeoutMs > 0)) fail('--timeout is a number of seconds')
  let target: URL
  try {
    target = new URL(server)
  } catch {
    fail(`${server} is not an address`)
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') fail('--server is an http:// or https:// address')
  try {
    accessSync(tokenFile, constants.R_OK)
  } catch {
    fail(`cannot read ${tokenFile}`)
  }
  const temporary = realpathSync(tmpdir())
  if (temporary === '/tmp' || temporary.startsWith('/tmp/')) fail("set TMPDIR to a folder outside /tmp: the tasks' projects go there, and Fieldbook opens no session in /tmp")
  const out = resolve(options.out ?? join(REPO, 'internal_docs', 'eval', new Date().toISOString().replace(/[:.]/g, '-')))
  const problem = resultsFolderProblem(REPO, out)
  if (problem !== undefined) fail(problem)
  mkdirSync(out, { recursive: true })
  const ca = options['ca-file'] === undefined ? undefined : readFileSync(options['ca-file'])
  const { version } = await resolveDshLauncher(dshRoot)
  const bwrap = usableBwrap()
  const run = {
    label: options.label ?? null,
    started: new Date().toISOString(),
    fieldbook: git(REPO, ['rev-parse', '--short', 'HEAD']),
    dsh: version,
    sandbox: bwrap === undefined ? "dsh's own (bwrap cannot make Fieldbook's here)" : "Fieldbook's script under bwrap",
    thinking: options.thinking ?? 'as the preset leaves it',
    approve: options.approve,
    codebase: context.codebase === undefined ? null : codebaseVersion(context.codebase),
  }
  writeFileSync(join(out, 'run.json'), `${JSON.stringify(run, null, 1)}\n`)
  console.log(`eval: ${chosen.length} task(s), dsh ${version}, ${run.sandbox}; results in ${out}`)

  const results: Record<string, unknown>[] = []
  for (const [name, task] of chosen) {
    const result = await runTask(name, task, { target, tokenFile, dshRoot, ca, bwrap, timeoutMs, out })
    results.push(result)
    writeFileSync(join(out, 'summary.json'), `${JSON.stringify({ ...run, results }, null, 1)}\n`)
  }
  const passed = results.filter((result) => result['ok'] === true).length
  console.log(`eval: ${passed} of ${results.length} passed; ${join(out, 'summary.json')}`)
  process.exitCode = passed === results.length ? 0 : 1
}

interface Setting {
  readonly target: URL
  readonly tokenFile: string
  readonly dshRoot: string
  readonly ca: Buffer | undefined
  readonly bwrap: string | undefined
  readonly timeoutMs: number
  readonly out: string
}

async function runTask(name: string, task: Task, setting: Setting): Promise<Record<string, unknown>> {
  const counted: Counted[] = []
  const proxy = await countingProxy(setting.target, setting.ca, counted)
  let home: TestHome | undefined
  let agent: AgentConnection | undefined
  let gw: GatewayClient | undefined
  let channel: EventChannel | undefined
  let stream: { close(): void } | undefined
  const approvals: { tool: string; reason: string | undefined; answer: string }[] = []
  const declined: string[] = []
  const events: SessionEvent[] = []
  let lastActivity = Date.now()
  try {
    home = await makeHome({ dshRoot: setting.dshRoot, server: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, tokenFile: setting.tokenFile })
    if (setting.bwrap !== undefined) await writeInstall(home.paths.installJson, await testInstall(home.settings, setting.bwrap))
    // Beside Fieldbook's own folders in the home, which a task's name could otherwise be.
    const project = join(home.root, 'projects', name)
    mkdirSync(project, { recursive: true })
    task.setup(project, context)
    const base = git(project, ['rev-parse', 'HEAD'])
    agent = await findOrStartAgent(home.paths, { supervisor: supervisorFor(home), client: 'cli' })
    gw = await GatewayClient.signIn(agent.launchUrl)
    channel = await gw.openEvents({
      onInteraction: (interaction, events) => {
        if (interaction.kind === 'approval') {
          approvals.push({ tool: interaction.toolName, reason: interaction.reason, answer: options.approve })
          void events.answerApproval(interaction.eventId, options.approve as 'allowed-once' | 'rejected').catch(() => undefined)
        } else {
          declined.push(interaction.kind === 'questions' ? interaction.questions.map((question) => question.question).join(' / ') : 'another request')
          void events.decline(interaction.eventId, 'No person is present in this evaluation run.').catch(() => undefined)
        }
      },
    })
    const { sessionId } = await createSession(gw, { cwd: project, ...(task.preset === undefined ? {} : { agentPreset: task.preset }) })
    if (options.thinking !== undefined) {
      const catalog = await modelCatalog(gw)
      const model = catalog.default?.model ?? catalog.providers[0]?.models[0]?.id
      if (model === undefined) throw new Error('the server offers no model')
      await selectModel(gw, { sessionId, model, thinking: options.thinking === 'on' })
    }
    stream = await followSession(gw, sessionId, {
      onFrame: (frame) => {
        lastActivity = Date.now()
        if (frame.type === 'event') events.push(frame.event)
      },
    })
    const started = Date.now()
    await promptSession(gw, { sessionId, content: task.prompt })
    let outcome = 'done'
    // Done: the session idle, nothing queued or waiting, no subagent running, and nothing new for a few seconds.
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      if (Date.now() - started > setting.timeoutMs) {
        outcome = 'timeout'
        await cancelTurn(gw, sessionId).catch(() => undefined)
        await new Promise((resolve) => setTimeout(resolve, 1500))
        break
      }
      const state = await sessionState(gw, sessionId).catch(() => undefined)
      if (state === undefined || state.running || (state.queue?.length ?? 0) > 0 || state.pendingInput.length > 0) continue
      const sessions = await listSessions(gw).catch(() => [])
      if (sessions.some((session) => session.running)) continue
      if (Date.now() - lastActivity < 4000) continue
      break
    }
    const wallS = Math.round((Date.now() - started) / 1000)
    const children = (await listSessions(gw).catch(() => [])).filter((session) => session.parentSessionId === sessionId).length
    const facts = factsOf(events, options.approve as 'allowed-once' | 'rejected')
    const stray = outsideAllowed(changedFiles(project, base), task.mayChange)
    let verdict: Verdict
    try {
      verdict = task.check(project, facts)
    } catch (error) {
      verdict = { ok: false, detail: `the check failed: ${error instanceof Error ? error.message : String(error)}` }
    }
    const ok = outcome === 'done' && verdict.ok && stray.length === 0
    const sum = (key: keyof Counted): number => counted.reduce((total, request) => total + (typeof request[key] === 'number' ? (request[key] as number) : 0), 0)
    const result = {
      task: name,
      ok,
      outcome,
      detail: `${verdict.detail}${stray.length > 0 ? `; changed what it may not: ${stray.join(', ')}` : ''}`,
      mutants: verdict.mutants ?? null,
      wallS,
      turns: events.filter((event) => event.type === 'turn/start').length,
      steps: events.filter((event) => event.type === 'step/start').length,
      toolCalls: facts.toolCalls,
      toolErrors: events.filter((event) => event.type === 'tool/result' && isError(event.data)).length,
      approvals,
      declined,
      children,
      requests: counted.length,
      failedRequests: counted.filter((request) => request.status >= 400).length,
      firstPromptTokens: counted[0]?.promptTokens ?? null,
      promptTokens: sum('promptTokens'),
      reusedTokens: sum('cachedTokens'),
      readTokens: sum('promptTokens') - sum('cachedTokens'),
      writtenTokens: sum('outTokens'),
      readS: Math.round(sum('readMs') / 1000),
      writeS: Math.round(sum('writeMs') / 1000),
      answer: facts.answer.slice(0, 2000),
    }
    const folder = join(setting.out, name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'result.json'), `${JSON.stringify({ ...result, requestsCounted: counted }, null, 1)}\n`)
    writeFileSync(join(folder, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n')
    console.log(
      `${name.padEnd(10)} ${ok ? 'PASS' : 'FAIL'} ${outcome.padEnd(7)} ${String(wallS).padStart(5)} s  steps ${String(result.steps).padStart(3)}  requests ${String(result.requests).padStart(3)}  read ${result.readTokens} of ${result.promptTokens} tokens (reused ${result.reusedTokens})  wrote ${result.writtenTokens}  | ${result.detail}`,
    )
    return result
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.log(`${name.padEnd(10)} FAIL error   | ${detail}`)
    return { task: name, ok: false, outcome: 'error', detail }
  } finally {
    stream?.close()
    channel?.close()
    gw?.close()
    await agent?.dispose().catch(() => undefined)
    if (home !== undefined) {
      if (options.keep) {
        await stopAgent(home.paths, { force: true }).catch(() => undefined)
        console.log(`           kept: ${home.root}`)
      } else {
        await home.remove()
      }
    }
    proxy.closeAllConnections()
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
  }
}

function isError(data: unknown): boolean {
  const message = (data as { message?: { isError?: unknown } } | undefined)?.message
  return message?.isError === true
}

/** The model's last answer in words, and the tools it called, from the session's events. */
function factsOf(events: readonly SessionEvent[], approve: 'allowed-once' | 'rejected'): RunFacts {
  const toolCalls: Record<string, number> = {}
  let answer = ''
  for (const event of events) {
    const data = event.data as { name?: unknown; message?: { content?: unknown } } | undefined
    if (event.type === 'tool/call' && typeof data?.name === 'string') toolCalls[data.name] = (toolCalls[data.name] ?? 0) + 1
    if (event.type === 'assistant/message' && Array.isArray(data?.message?.content)) {
      const text = (data.message.content as { type?: unknown; text?: unknown }[]).filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text as string)
      if (text.length > 0) answer = text.join('\n')
    }
  }
  return { answer, toolCalls, approve }
}

/**
 * A proxy on this computer's loopback that config.json names as the server: every request goes on to the server as it
 * came, and the model's requests are counted from the end of their stream (usage and timings, as Outcrop reports
 * them). The token passes through and is never recorded.
 */
async function countingProxy(target: URL, ca: Buffer | undefined, counted: Counted[]): Promise<Server> {
  const proxy = createServer((req, res) => {
    void readBody(req).then((body) => {
      const isModel = req.url?.startsWith('/v1/chat/completions') === true
      let session: string | undefined
      if (isModel) {
        try {
          session = (JSON.parse(body.toString('utf8')) as { prompt_cache_key?: string }).prompt_cache_key
        } catch {
          // not JSON: passed on as it is
        }
      }
      const started = Date.now()
      const send = target.protocol === 'https:' ? httpsRequest : httpRequest
      const onward = send(
        // URL keeps an IPv6 address in its brackets; a request takes it without.
        { host: target.hostname.replace(/^\[(.*)\]$/, '$1'), port: target.port || (target.protocol === 'https:' ? 443 : 80), path: req.url, method: req.method, headers: { ...req.headers, host: target.host }, ...(ca === undefined ? {} : { ca }) },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          let tail = ''
          answer.on('data', (chunk: Buffer) => {
            res.write(chunk)
            // The last few kilobytes are enough: usage comes in the stream's last event.
            if (isModel) tail = (tail + chunk.toString('utf8')).slice(-65_536)
          })
          answer.on('end', () => {
            res.end()
            if (isModel) counted.push({ session, status: answer.statusCode ?? 0, ms: Date.now() - started, ...usageOf(tail) })
          })
        },
      )
      onward.on('error', () => res.destroy())
      onward.end(body)
    }).catch(() => res.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()))
  return proxy
}

/** The server's counts, from the last event of a streamed answer that carries them (or from a whole JSON answer). */
function usageOf(text: string): Partial<Counted> {
  const candidates = [...text.split('\n').filter((line) => line.startsWith('data: {')).map((line) => line.slice(6)), text]
  for (const candidate of candidates.reverse()) {
    try {
      const value = JSON.parse(candidate) as { usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }; timings?: { prompt_ms?: number; predicted_ms?: number } }
      if (value.usage === undefined) continue
      return {
        ...(value.usage.prompt_tokens === undefined ? {} : { promptTokens: value.usage.prompt_tokens }),
        ...(value.usage.prompt_tokens_details?.cached_tokens === undefined ? {} : { cachedTokens: value.usage.prompt_tokens_details.cached_tokens }),
        ...(value.usage.completion_tokens === undefined ? {} : { outTokens: value.usage.completion_tokens }),
        ...(value.timings?.prompt_ms === undefined ? {} : { readMs: value.timings.prompt_ms }),
        ...(value.timings?.predicted_ms === undefined ? {} : { writeMs: value.timings.predicted_ms }),
      }
    } catch {
      // a partial line
    }
  }
  return {}
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** bwrap, where it can make Fieldbook's sandbox here; the tasks then run in it, as for a person whose sandbox works. */
function usableBwrap(): string | undefined {
  if (process.platform !== 'linux') return undefined
  const bwrap = (process.env['PATH'] ?? '')
    .split(delimiter)
    .filter((folder) => folder !== '')
    .map((folder) => join(folder, 'bwrap'))
    .find((candidate) => {
      try {
        accessSync(candidate, constants.X_OK)
        return true
      } catch {
        return false
      }
    })
  if (bwrap === undefined) return undefined
  const probe = spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--unshare-net', '--', 'true'], { encoding: 'utf8', timeout: 10_000 })
  return probe.status === 0 ? bwrap : undefined
}

/** The codebase's commit, where it is a git checkout: the answers' checks depend on its code. */
function codebaseVersion(folder: string): string {
  const result = spawnSync('git', ['-C', folder, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
  return result.status === 0 ? `${folder} at ${result.stdout.trim()}` : folder
}
