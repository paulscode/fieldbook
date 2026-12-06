// Running dsh: the configuration dump before a start, the start itself, and the check of what started.
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { FieldbookConfig } from '../config.ts'
import type { GatewayRpc } from '../gateway/client.ts'
import { checkRunning } from '../lockdown.ts'
import { redactSecrets } from '../redact.ts'
import { allRules, patchModel, PROVIDER_ID } from '../rows.ts'
import type { PatchOptions } from '../rows.ts'
import type { CheckFinding } from './files.ts'
import { readyUrlIn } from './launch.ts'
import { stopChild } from './processes.ts'

/** The outcome of a check. The lockdown check's results are of this kind. */
export interface CheckResult {
  readonly ok: boolean
  readonly findings: readonly CheckFinding[]
}

/** What the running dsh must have that only config.json says: where its one model provider is. */
export interface RunningExpectation {
  /** The Outcrop provider's base URL, as the patch states it for config.json (providerBaseUrl). */
  readonly providerBaseUrl: string
}

/**
 * The check of a dsh that has started: its gateway, signed in, its output so far (redacted), and what config.json
 * says it must have. If it fails, dsh is stopped.
 */
export type VerifyRunning = (gateway: GatewayRpc, output: () => string, expected: RunningExpectation) => Promise<CheckResult>

/** A program to run, where, and with what environment. */
export interface DshProgram {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

export interface DumpOutcome {
  /** dsh's exit code; `null` when it was stopped (the time ran out, or the caller's signal). */
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Run the configuration dump: it starts nothing and contacts nothing (0.1 s at the pin). */
export function runDump(program: DshProgram, { timeoutMs = 60_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<DumpOutcome> {
  return new Promise((resolve) => {
    execFile(
      program.command,
      [...program.args],
      { cwd: program.cwd, env: program.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL', ...(signal === undefined ? {} : { signal }) },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : null
        resolve({ exitCode: code, stdout, stderr })
      },
    )
  })
}

export interface StartedDsh {
  readonly child: ChildProcess
  readonly launchUrl: string
  /** Settles when dsh exits, with its exit code or signal. */
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
}

export interface StartOptions {
  /** How long to wait for the ready line. 60 s when left out. */
  readonly readyTimeoutMs?: number
  /** Stops the start: dsh is stopped and the start fails. */
  readonly signal?: AbortSignal
  /** Called as soon as dsh has a process ID, before it is ready. */
  readonly onSpawn?: (child: ChildProcess) => void
  /** dsh's output, as it comes, before and after it is ready. Not redacted: the ready line has the token in it. */
  readonly onOutput?: (chunk: string) => void
  /** How long dsh may take to stop when the start fails. */
  readonly stopTimeoutMs?: number
}

/**
 * Start dsh and wait for its ready line, `dsh web: http://127.0.0.1:<port>/?token=...`.
 * @throws Error when dsh exits first, does not get ready in time, or the signal stops the start; dsh is stopped
 * then. The message never contains dsh's output (its log has it).
 */
export function startDsh(program: DshProgram, options: StartOptions = {}): Promise<StartedDsh> {
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000
  return new Promise((resolve, reject) => {
    const child = spawn(program.command, [...program.args], { cwd: program.cwd, env: program.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((settle) => child.once('exit', (code, signal) => settle({ code, signal })))
    let pending = true
    // Enough of the newest output to find the ready line in, however it is cut into chunks.
    let recent = ''
    const fail = (message: string): void => {
      if (!pending) return
      pending = false
      cleanup()
      void stopChild(child, options.stopTimeoutMs ?? 10_000).finally(() => reject(new Error(message)))
    }
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      options.onOutput?.(text)
      if (!pending) return
      recent = (recent + text).slice(-16 * 1024)
      const launchUrl = readyUrlIn(recent)
      if (launchUrl === undefined) return
      pending = false
      recent = ''
      cleanup()
      resolve({ child, launchUrl, exited })
    }
    const timer = setTimeout(() => fail(`DeepSeek Harness was not ready within ${Math.round(readyTimeoutMs / 1000)} s.`), readyTimeoutMs)
    const onAbort = (): void => fail('The start of DeepSeek Harness was stopped.')
    const cleanup = (): void => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (error) => fail(`DeepSeek Harness could not be started: ${redactSecrets(error.message)}`))
    void exited.then(({ code, signal }) => {
      if (!pending) return
      pending = false
      cleanup()
      reject(new Error(`DeepSeek Harness stopped before it was ready (${signal === null ? `exit code ${code}` : `signal ${signal}`}).`))
    })
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    if (child.pid !== undefined) options.onSpawn?.(child)
  })
}

/**
 * The check after dsh has started: the lockdown check's `checkRunning`, on what dsh reports through its gateway (its
 * agent presets and its model catalog, exactly as dsh answers) and on what it has printed since it started; and the
 * address of its model provider, as its settings have it in effect, against config.json.
 */
export const verifyRunningDsh: VerifyRunning = async (gateway, output, expected) => {
  const presets = await gateway.rpc('agentPresets/list', {}, { timeoutMs: 15_000 })
  const providers = await gateway.rpc('session/modelCatalog', {}, { timeoutMs: 15_000 })
  const settings = await gateway.rpc('settings/describe', {}, { timeoutMs: 15_000 })
  const findings = [...checkRunning({ presets, providers, output: output() }).findings, ...runningProviderFindings(settings, expected.providerBaseUrl)]
  return { ok: findings.length === 0, findings }
}

/** The base URL the patch gives Outcrop's provider for a configuration. */
export function providerBaseUrl(config: FieldbookConfig, options: PatchOptions): string {
  const rule = allRules(patchModel(config, options)).find((candidate) => candidate.id === 'llm-pi-ai')
  const providers = rule !== undefined && 'config' in rule && isRecord(rule.config) ? rule.config['providers'] : undefined
  const outcrop = isRecord(providers) ? providers[PROVIDER_ID] : undefined
  const url = isRecord(outcrop) ? outcrop['baseURL'] : undefined
  if (typeof url !== 'string') throw new Error("The patch states no address for Outcrop's provider.")
  return url
}

/**
 * The model providers the running dsh has in effect, from `settings/describe` (its `llm-pi-ai` namespace; the model
 * catalog names providers but not their addresses): Outcrop alone, at the base URL the patch states for config.json.
 */
export function runningProviderFindings(described: unknown, baseUrl: string): CheckFinding[] {
  const namespaces = isRecord(described) && Array.isArray(described['namespaces']) ? described['namespaces'] : []
  const row = namespaces.find((namespace) => isRecord(namespace) && namespace['ns'] === 'llm-pi-ai')
  const providers = isRecord(row) && isRecord(row['value']) ? row['value']['providers'] : undefined
  if (!isRecord(providers)) {
    return [{ code: 'running-unreadable', row: 'llm-pi-ai', message: "DeepSeek Harness's settings (settings/describe) do not show its model providers, so Fieldbook cannot tell where it sends prompts." }]
  }
  const findings: CheckFinding[] = []
  const others = Object.keys(providers).filter((name) => name !== PROVIDER_ID)
  if (others.length > 0) {
    findings.push({ code: 'provider-not-only-outcrop', row: 'llm-pi-ai', message: `The running DeepSeek Harness has model providers besides Outcrop: ${others.map(shown).join(', ')}. A session could be given one of them and send your code and prompts there.` })
  }
  const outcrop = providers[PROVIDER_ID]
  const found = isRecord(outcrop) ? outcrop['baseURL'] : undefined
  if (found !== baseUrl) {
    findings.push({ code: 'provider-base-url', row: 'llm-pi-ai', message: `The running DeepSeek Harness sends prompts to ${shown(found)}, not to ${shown(baseUrl)}, the server in config.json.` })
  }
  return findings
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A value for a message: on one line, short, with no password from an address and no token. */
function shown(value: unknown): string {
  const text = (value === undefined ? 'nothing' : (JSON.stringify(value) ?? String(value))).replace(/\/\/[^/\s"'@]*@/g, '//…@')
  return redactSecrets(text.length <= 200 ? text : `${text.slice(0, 197)}...`)
}
