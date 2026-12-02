// Running dsh: the configuration dump before a start, the start itself, and the checks of what started.
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { GatewayRpc } from '../gateway/client.ts'
import { listAgentPresets, modelCatalog } from '../gateway/api.ts'
import { ALL_PRESET_IDS } from '../presets.ts'
import { redactSecrets } from '../redact.ts'
import { PROVIDER_ID } from '../rows.ts'
import type { CheckFinding } from './files.ts'
import { readyUrlIn } from './launch.ts'
import { stopChild } from './processes.ts'

/** The outcome of a check. */
export interface CheckResult {
  readonly ok: boolean
  readonly findings: readonly CheckFinding[]
}

/**
 * The check of dsh's configuration dump before dsh is started: given what `dsh web --patch FILE --dump-config`
 * printed on stdout and on stderr. The lockdown check is one.
 */
export type VerifyDump = (dump: string, stderr: string) => CheckResult | Promise<CheckResult>

/**
 * The check of a dsh that has started: its gateway, signed in, and its output so far (redacted). If it fails, dsh is
 * stopped.
 */
export type VerifyRunning = (gateway: GatewayRpc, output: () => string) => Promise<CheckResult>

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
    const child = spawn(program.command, [...program.args], { cwd: program.cwd, env: program.env, stdio: ['ignore', 'pipe', 'pipe'] })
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
 * The check after dsh has started (PLAN §3.4, steps 5 and 6): dsh offers exactly Fieldbook's agent presets, none
 * broken; its model catalog lists only Fieldbook's provider; and its output has no "did not activate" warning.
 */
export const verifyRunningDsh: VerifyRunning = async (gateway, output) => {
  const findings: CheckFinding[] = []
  const presets = await listAgentPresets(gateway, { timeoutMs: 15_000 })
  const offered = presets.map((preset) => preset.id).sort()
  const expected = [...ALL_PRESET_IDS].sort()
  if (offered.join('\n') !== expected.join('\n')) {
    findings.push({
      code: 'presets',
      message: `DeepSeek Harness offers the agent presets ${offered.join(', ') || '(none)'}; Fieldbook expects exactly ${expected.join(', ')}.`,
    })
  }
  for (const preset of presets) {
    if (preset.broken !== undefined) findings.push({ code: 'preset-broken', message: `The agent preset ${preset.id} cannot start a session: ${preset.broken}` })
  }
  const catalog = await modelCatalog(gateway, { timeoutMs: 15_000 })
  const providers = [...new Set([...catalog.providers.map((provider) => provider.id), ...catalog.failures.map((failure) => failure.id)])]
  if (providers.length !== 1 || providers[0] !== PROVIDER_ID) {
    findings.push({
      code: 'providers',
      message: `DeepSeek Harness's model catalog lists ${providers.join(', ') || 'no provider'}; Fieldbook expects only ${PROVIDER_ID}.`,
    })
  }
  if (/did not activate/.test(output())) {
    findings.push({ code: 'did-not-activate', message: 'DeepSeek Harness reported that part of its configuration did not activate (see run/agent.log).' })
  }
  return { ok: findings.length === 0, findings }
}
