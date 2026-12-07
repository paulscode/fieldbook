// A command through Fieldbook's installed Windows runner, as dsh runs one, for doctor (and setup's sandbox check): one
// harmless command (`cmd /d /c echo`), read-only, as the account without network, with a time limit. What WINDOWS-W1d
// showed: the runner's file can be whole and its accounts set up while no command can start (there, a window station
// another program had taken); only running one tells.
//
// It touches none of the person's folders: the command runs in the runner's own folder (Fieldbook's data\windows),
// which setup already lets the sandbox accounts read (acl.ts readPlan), with no folder to write in (dsh's read-only
// arguments), so no folder is granted or marked, and nothing is left to take back.
import { spawn as nodeSpawn } from 'node:child_process'
import { win32 } from 'node:path'
import { WINDOWS_FAILURE_SIGNATURES, WINDOWS_SANDBOX_GROUP, windowsRunnerCommand, windowsSandboxAccounts } from './runner.ts'
import type { WindowsRunnerOptions } from './runner.ts'

/** dsh 0.2.2-rc.5's arguments for read-only (sandbox-local's bwrapProfileArgs), as the runner accepts them. */
const READ_ONLY_ARGUMENTS = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']

/** What the command says, so that its output, not only its exit code, shows it ran. */
export const RUNNER_CHECK_WORD = 'fieldbook-runner-check'

/** How long the command may take: the runner gives its second stage 60 s to start one, so a little more. */
export const RUNNER_CHECK_TIMEOUT_MS = 75_000

/**
 * The runner's options for the check, from what install.json records (its sandbox record) and Fieldbook's folders: as
 * the agent's (install.ts), without the network setting, the markers and the proxy.
 */
export function windowsRunnerCheckOptions({ configDir, nodePath, windowsRunner, koffi }: { configDir: string; nodePath: string; windowsRunner: string; koffi: string }): Omit<WindowsRunnerOptions, 'network'> {
  return { kind: 'windows', nodePath, scriptPath: windowsRunner, koffiFolder: koffi, group: WINDOWS_SANDBOX_GROUP, accounts: windowsSandboxAccounts(configDir) }
}

export type RunnerCheck = { readonly ok: true; readonly ms: number } | { readonly ok: false; readonly message: string }

/** Just enough of a child process for the check (Node's, or a test's). */
export interface CheckChild {
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  readonly stdin: { end(): unknown } | null
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(): unknown
}

export type CheckSpawn = (command: string, args: readonly string[], options: { cwd: string; windowsHide: boolean; stdio: ['pipe', 'pipe', 'pipe'] }) => CheckChild

/**
 * Run the check.
 * @param options - the runner's options as the agent's are made (install.ts), without the network setting: the check
 * runs as the account without network, and without the markers of the folders' permissions (it writes nowhere).
 */
export function checkWindowsRunner(
  options: Omit<WindowsRunnerOptions, 'network'>,
  { spawn = nodeSpawn as unknown as CheckSpawn, timeoutMs = RUNNER_CHECK_TIMEOUT_MS, now = Date.now }: { spawn?: CheckSpawn; timeoutMs?: number; now?: () => number } = {},
): Promise<RunnerCheck> {
  const [program, ...runnerArgs] = windowsRunnerCommand({ ...options, network: 'ask', access: undefined, proxy: undefined })
  const args = [...runnerArgs, ...READ_ONLY_ARGUMENTS, '--', 'cmd.exe', '/d', '/c', `echo ${RUNNER_CHECK_WORD}`]
  const started = now()
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    const finish = (result: RunnerCheck): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    let child: CheckChild
    try {
      child = spawn(program ?? '', args, { cwd: win32.dirname(options.scriptPath), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, message: `Fieldbook's Node could not be started to run it (${error instanceof Error ? error.message : String(error)})` })
      return
    }
    const timer = setTimeout(() => {
      finish({ ok: false, message: `it did not finish within ${String(Math.round(timeoutMs / 1000))} s, and was ended` })
      child.kill()
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => (out += String(chunk)))
    child.stderr?.on('data', (chunk) => (err += String(chunk)))
    child.stdin?.end()
    child.on('error', (error) => finish({ ok: false, message: `Fieldbook's Node could not be started to run it (${error.message})` }))
    child.on('exit', (code, signal) => {
      if (code === 0 && out.includes(RUNNER_CHECK_WORD)) {
        finish({ ok: true, ms: now() - started })
        return
      }
      finish({ ok: false, message: failureOf(code, signal, err, out) })
    })
  })
}

/** Why the check failed, in the runner's own words where it said them. */
function failureOf(code: number | null, signal: string | null, err: string, out: string): string {
  const lines = err.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  const said = lines.find((line) => WINDOWS_FAILURE_SIGNATURES.some((signature) => line.toLowerCase().includes(signature.toLowerCase())))
  if (said !== undefined) return said
  const how = code === null ? `it was ended (${signal ?? 'no signal'})` : `it ended with exit code ${String(code)}${code < 0 || code > 0xffff ? ` (0x${(code >>> 0).toString(16).toUpperCase()})` : ''}`
  const tail = (lines.at(-1) ?? out.trim().split(/\r?\n/).at(-1) ?? '').slice(0, 300)
  return tail === '' ? `${how}, saying nothing` : `${how}: ${tail}`
}
