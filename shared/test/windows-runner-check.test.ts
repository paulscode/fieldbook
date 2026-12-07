// The check doctor and setup run through the installed Windows runner (src/windows/runner-check.ts), with a stand-in
// for the process: what it runs, in which folder, and what it makes of each way the runner can end.
import { EventEmitter } from 'node:events'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { checkWindowsRunner, RUNNER_CHECK_WORD, windowsRunnerCheckOptions } from '../src/windows/runner-check.ts'
import type { CheckChild, CheckSpawn } from '../src/windows/runner-check.ts'
import { decodeOptions, parseDshArguments } from '../windows/fieldbook-sandbox.mjs'

const OPTIONS = windowsRunnerCheckOptions({
  configDir: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\config',
  nodePath: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3\\node.exe',
  windowsRunner: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\windows\\fieldbook-sandbox.mjs',
  koffi: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\dsh\\0.2.2-rc.5\\node_modules\\koffi',
})

/** A stand-in process: says `stdout` and `stderr`, then ends with `code` (or never, with `hang`). */
function fake({ code = 0, stdout = '', stderr = '', hang = false, fails }: { code?: number | null; stdout?: string; stderr?: string; hang?: boolean; fails?: Error } = {}) {
  const calls: { command: string; args: readonly string[]; cwd: string }[] = []
  let killed = false
  const spawn: CheckSpawn = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd })
    const events = new EventEmitter()
    const out = new EventEmitter()
    const err = new EventEmitter()
    const child = {
      stdout: out,
      stderr: err,
      stdin: { end: () => undefined },
      on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
      kill: () => {
        killed = true
        events.emit('exit', null, 'SIGTERM')
      },
    } as unknown as CheckChild
    setTimeout(() => {
      if (fails !== undefined) {
        events.emit('error', fails)
        return
      }
      out.emit('data', Buffer.from(stdout))
      err.emit('data', Buffer.from(stderr))
      if (!hang) events.emit('exit', code, null)
    }, 1)
    return child
  }
  return { spawn, calls, killed: () => killed }
}

describe("a command through the installed runner (doctor's and setup's check)", () => {
  it("runs Fieldbook's Node with the runner, as the account without network, read-only, in the runner's own folder", async () => {
    const run = fake({ stdout: `${RUNNER_CHECK_WORD}\r\n` })
    expect(await checkWindowsRunner(OPTIONS, { spawn: run.spawn })).toMatchObject({ ok: true })
    const [call] = run.calls
    expect(call?.command).toBe(OPTIONS.nodePath)
    expect(call?.cwd).toBe('C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\windows')
    const [script, encoded, ...rest] = call?.args ?? []
    expect(script).toBe(OPTIONS.scriptPath)
    // The runner takes it: the account without network, no markers to wait on, no proxy; nothing to write in.
    const options = decodeOptions(encoded)
    expect(options).toMatchObject({ account: 'fieldbook-sandbox', group: 'fieldbook-sandboxes', network: 'ask' })
    expect(options.access).toBeUndefined()
    expect(options.proxy).toBeUndefined()
    expect(parseDshArguments(rest)).toEqual({ writable: [], command: ['cmd.exe', '/d', '/c', `echo ${RUNNER_CHECK_WORD}`] })
  })

  it("fails with the runner's own words where it said them", async () => {
    const run = fake({ code: 127, stderr: "Fieldbook: something first\r\nfieldbook-sandbox: the sandbox's second stage ended before it started the command (exit code 0xC0000142: Windows could not start it), so the command was not run\r\n" })
    expect(await checkWindowsRunner(OPTIONS, { spawn: run.spawn })).toEqual({ ok: false, message: "fieldbook-sandbox: the sandbox's second stage ended before it started the command (exit code 0xC0000142: Windows could not start it), so the command was not run" })
  })

  it('fails when the command ran but did not say its word, or ended otherwise', async () => {
    expect(await checkWindowsRunner(OPTIONS, { spawn: fake({ code: 0, stdout: 'something else' }).spawn })).toEqual({ ok: false, message: 'it ended with exit code 0: something else' })
    expect(await checkWindowsRunner(OPTIONS, { spawn: fake({ code: -1073741502 }).spawn })).toEqual({ ok: false, message: 'it ended with exit code -1073741502 (0xC0000142), saying nothing' })
    expect(await checkWindowsRunner(OPTIONS, { spawn: fake({ fails: new Error('spawn ENOENT') }).spawn })).toEqual({ ok: false, message: "Fieldbook's Node could not be started to run it (spawn ENOENT)" })
  })

  it('ends a runner that does not finish in time, and says so', async () => {
    const run = fake({ hang: true })
    expect(await checkWindowsRunner(OPTIONS, { spawn: run.spawn, timeoutMs: 30 })).toEqual({ ok: false, message: 'it did not finish within 0 s, and was ended' })
    expect(run.killed()).toBe(true)
  })
})
