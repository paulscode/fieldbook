// The extension's first run on Windows, without VS Code (CI's windows job, test/windows/run.ps1's setup step): the
// panel's own runner code (extension/src/host/install/firstrun.ts) drives setup.ps1 --events from a setup folder, as
// the panel does: Install (setup.ps1 --install-only --yes --events, through Windows PowerShell 5.1), then Connect to
// the server with a pasted token (--token-stdin: the token on setup's stdin, through PowerShell to the core). Then the
// agent is started as a VS Code window starts it (find.ts: Fieldbook's node.exe running `agent launch`), in a child
// process standing in for the extension host, whose output is a pipe this process reads.
//
// It checks: every step ends as the panel would show it done; the administrator event came before DeepSeek Harness's
// install; the same install again (what Set up the sandbox runs) goes on without npm; the events came; the token went nowhere but setup's
// stdin; the window's agent starts through the launcher, signs in, and the stand-in host's own handles keep their
// inherit flag (nothing swept them) while the supervisor holds none of them (the host's output pipe closes when the
// host ends, not when the agent stops).
//
//   node test\windows\first-run.mjs --setup FOLDER --server URL --token FILE
//
// Setup's words go to stdout (as `fieldbook setup` says them in a terminal) and the checks to stderr; exit 1 when any
// failed. Run with the repository's Node 24 (it runs the TypeScript sources as they are).
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { setTimeout } from 'node:timers'
import { findInstall, pathsFor } from '../../extension/src/host/install/find.ts'
import { directHealth, FirstRun, readSaved, setupEnvironment, spawnSetup, whatExists } from '../../extension/src/host/install/firstrun.ts'
import { openAgent } from '../../extension/src/host/backend/connection.ts'
import { koffiFolderOf, loadKoffi } from '../../shared/src/held/koffi.ts'
import { agentStatus, stopAgent } from '../../shared/src/agent/client.ts'

const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

if (args[0] === '--host') {
  // The stand-in for the extension host: start the agent as a window does, sign in, and say what became of its handles.
  const { paths, env } = pathsFor(process.env, '')
  const found = await findInstall(paths, env)
  if (found.kind !== 'ok') {
    console.log(JSON.stringify({ failed: `the install is ${found.kind}${'message' in found ? `: ${found.message}` : ''}` }))
    process.exit(1)
  }
  const kernel32 = loadKoffi(koffiFolderOf(found.record.dsh.root)).load('kernel32.dll')
  const getStdHandle = kernel32.func('__stdcall', 'GetStdHandle', 'uintptr_t', ['int32'])
  const getHandleInformation = kernel32.func('__stdcall', 'GetHandleInformation', 'int', ['uintptr_t', '_Out_ uint32 *'])
  const setHandleInformation = kernel32.func('__stdcall', 'SetHandleInformation', 'int', ['uintptr_t', 'uint32', 'uint32'])
  // Inheritable, as a handle a VS Code extension host holds may be: what a sweep in this process would clear.
  setHandleInformation(getStdHandle(-11), 1, 1)
  const inherit = () => {
    const flags = [0]
    return getHandleInformation(getStdHandle(-11), flags) !== 0 ? (flags[0] & 1) === 1 : undefined
  }
  const before = inherit()
  const running = (await agentStatus(paths).catch(() => undefined)) !== undefined
  const started = Date.now()
  const agent = await openAgent(paths, found.supervisor)
  const report = { started: !running, launcher: found.supervisor.launcher === true, command: found.supervisor.command, args: found.supervisor.args, before, after: inherit(), seconds: Math.round((Date.now() - started) / 1000), dsh: agent.status.versions.dsh }
  agent.client.close()
  await agent.release()
  console.log(JSON.stringify(report))
  process.exit(0)
}

const setup = option('--setup')
const server = option('--server')
const tokenFile = option('--token')
if (setup === undefined || server === undefined || tokenFile === undefined) {
  console.error('usage: node test/windows/first-run.mjs --setup FOLDER --server URL --token FILE')
  process.exit(2)
}
const token = readFileSync(tokenFile, 'utf8').trim()

let failures = 0
const check = (ok, what) => {
  console.error(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures += 1
}

const { paths, env } = pathsFor(process.env, '')
const events = []
// Setup's words, as a terminal shows them (each run's, from its start).
const words = []
// Every line setup said and every event, with when it came (seconds since this began): said at the end, so that the
// log shows how long each part of setup took (CI's runner is slow where npm writes on C:).
const began = Date.now()
const timeline = []
const at = () => ((Date.now() - began) / 1000).toFixed(1)
const spawnOne = spawnSetup(join(setup, 'setup.sh'))
const firstRun = new FirstRun(
  {
    paths,
    env: setupEnvironment(env),
    // The panel's spawn, with what setup says kept: its events, and its words (to stdout, as a terminal shows them).
    spawn: (argv, runEnv, stdinLine) => {
      const child = spawnOne(argv, runEnv, stdinLine)
      child.onLine((stream, line) => {
        if (stream === 'err') {
          process.stdout.write(`${line}\n`)
          words.push(line)
          if (!/^\s*still installing \(/.test(line)) timeline.push(`${at()} s  ${line}`)
        }
        else if (line.startsWith('{')) {
          events.push(line)
          timeline.push(`${at()} s  event ${line.slice(0, 160)}`)
        }
      })
      return child
    },
    health: directHealth,
    // VS Code's own dialogs: every one answered yes, as the person would to go on.
    confirm: async () => true,
    details: { line: () => undefined },
    now: () => Date.now(),
    changed: () => undefined,
    log: { info: (line) => console.error(`  ${line}`), warn: (line) => console.error(`  ! ${line}`) },
  },
  await whatExists(paths),
  await readSaved(paths),
)

// Whether the sandbox was set up on this computer before (setup's record in the registry): on CI's fresh runner it
// is not, and the Install must then say Windows' prompt is coming.
const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows'
const recordBefore = spawnSync(join(systemRoot, 'System32', 'reg.exe'), ['query', 'HKLM\\SOFTWARE\\Fieldbook\\Sandbox'], { windowsHide: true }).status === 0

// 1. Install.
timeline.push(`${at()} s  -- Install`)
let started = Date.now()
await firstRun.install()
let view = firstRun.view()
check(view.install.state === 'done', `Install: ${view.install.state}${view.install.problem === undefined ? '' : ` (${view.install.problem.text})`}, ${Math.round((Date.now() - started) / 1000)} s`)
check(events.some((line) => line.startsWith('{"type":"node"')), "Install: setup.ps1's own events came (Node)")
check(events.includes('{"type":"done","code":0}'), 'Install: the core said it was done')
// GitHub's runners run as an administrator with UAC off: setup says the prompt is coming all the same.
const administrator = events.findIndex((line) => line.startsWith('{"type":"administrator","state":"asking"'))
console.error(`  the sandbox's record before Install: ${recordBefore ? 'there' : 'none'}; the administrator event: ${administrator !== -1 ? 'said' : 'not said'}`)
if (!recordBefore) check(administrator !== -1, 'Install: with no sandbox before, setup said that Windows asks for an administrator')
// The prompt comes before DeepSeek Harness's install (minutes on Windows), while the person is still there.
const stepTwo = events.findIndex((line) => line.startsWith('{"type":"step","step":2'))
if (administrator !== -1) check(stepTwo !== -1 && administrator < stepTwo, `Install: the administrator event came before step 2 (events ${administrator} and ${stepTwo})`)

// 1b. The install again, which is what Set up the sandbox runs (offered only where the sandbox was left unset, which
// CI's runner never leaves it): it finds DeepSeek Harness installed and whole and goes straight on (here the sandbox
// is set up already, so no prompt), without npm.
events.length = 0
words.length = 0
timeline.push(`${at()} s  -- the install again`)
started = Date.now()
await firstRun.install()
view = firstRun.view()
const again = Math.round((Date.now() - started) / 1000)
check(view.install.state === 'done' && view.install.sandbox === undefined, `The install again: ${view.install.state}${view.install.sandbox === undefined ? '' : ` (${view.install.sandbox.text})`}, ${again} s`)
check(words.some((line) => /DeepSeek Harness \S+ is installed, and whole, in /.test(line)) && !words.some((line) => /Installing DeepSeek Harness /.test(line)), 'The install again: DeepSeek Harness was found installed and whole, and npm did not run')
check(again < 120, `The install again: done within two minutes (${again} s)`)

// 2. Connect, with a pasted token (the stand-in cannot pair).
timeline.push(`${at()} s  -- Connect`)
events.length = 0
started = Date.now()
await firstRun.connect(server, 'per-site', false)
view = firstRun.view()
check(view.connect.how === 'paste', `Connect: asks for a token (${view.connect.state}, ${view.connect.how ?? 'no way chosen'})`)
await firstRun.token(token)
view = firstRun.view()
check(view.connect.state === 'done', `Connect: ${view.connect.state}${view.connect.problem === undefined ? '' : ` (${view.connect.problem.text})`}, ${Math.round((Date.now() - started) / 1000)} s`)
check(view.check.state === 'done' && view.ready, `Check: ${view.check.state}; ${view.check.lines.map((line) => `${line.mark} ${line.text}`).join('; ')}`)
check(events.some((line) => line.startsWith('{"type":"token"')), 'Connect: setup took the token from its stdin')
check(!events.some((line) => line.includes(token)), 'the token is in no event')
check(!readFileSync(join(paths.configDir, 'config.json'), 'utf8').includes(token), 'the token is not in config.json')

// 3. The agent, as a window starts it: in a stand-in host whose output is a pipe read here. The agent setup's check
// started is stopped first, so that the host starts one.
console.error(`  the agent setup started: ${await stopAgent(paths, { force: true })}`)
timeline.push(`${at()} s  -- the window's agent`)
const host = spawn(process.execPath, ['--no-warnings', import.meta.filename, '--host'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
let said = ''
host.stdout.on('data', (chunk) => (said += chunk))
const exited = new Promise((resolve) => host.once('exit', () => resolve(Date.now())))
const closed = new Promise((resolve) => host.stdout.once('close', () => resolve(Date.now())))
const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 180_000).unref())
const hostEnded = await Promise.race([exited, timeout])
check(hostEnded !== 'timeout', 'the stand-in host started the agent and ended')
const pipeClosed = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve('open'), 15_000).unref())])
check(pipeClosed !== 'open', `the host's output pipe closed when the host ended (the supervisor holds none of its handles)${typeof pipeClosed === 'number' && typeof hostEnded === 'number' ? `: ${pipeClosed - hostEnded} ms after` : ''}`)
let report
try {
  report = JSON.parse(said.trim().split('\n').at(-1) ?? '')
} catch {
  report = { failed: `no report: ${said.slice(0, 500)}` }
}
check(report.failed === undefined, `the window's agent: ${JSON.stringify(report)}`)
check(report.launcher === true && /node\.exe$/i.test(report.command ?? '') && report.args?.at(-1) === 'launch', "started by Fieldbook's node.exe through agent launch, never fieldbook.cmd")
check(report.before === true && report.after === true, `the host's own handles kept their inherit flag (${String(report.before)} → ${String(report.after)})`)
check(report.started === true, 'the host started the agent (it was not running)')

timeline.push(`${at()} s  the window's agent started (the first run's end)`)
console.error(`what setup said, with the seconds since the first run began:\n${timeline.map((line) => `  ${line}`).join('\n')}`)
console.error(failures === 0 ? 'first run: PASSED' : `first run: ${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
