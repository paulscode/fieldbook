// The sandbox check on macOS (DESIGN-platforms §3, §6.1): does sandbox-exec run Fieldbook's own profile here, and is it
// enforced? Not a try of `true` alone: in each setting of "Commands and the network", a command in the sandbox writes
// in a project folder (which must work), and tries to write a canary file outside it, to read a canary file in
// Fieldbook's data folder, and to reach a port on this computer that is not its proxy's (each of which must fail); with
// the proxy's settings, it must reach the port a stand-in for its session's proxy listens on, and nothing else. A
// profile that runs but holds nothing back counts as not working.
//
// Nothing here changes the system: the canaries and the project folder are made and removed here, and so are the
// folder of the commands' temp folders and Fieldbook's data folder (the canary's), with the folders on the way to it,
// where the check made them (a dry run of setup before setup.sh has made them).
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { linkedFilesText, SANDBOX_EXEC, sandboxTempFolder, seatbeltFolders, seatbeltRunnerCommand, throughProxy } from '@fieldbook/shared'
import type { CommandsNetwork, FieldbookPaths, SandboxProblem, SeatbeltRecord, SeatbeltRunnerOptions } from '@fieldbook/shared'

/** bwrap's arguments as dsh 0.2.2-rc.5 hands them to `runnerCommand` on every system, for `workspace-write`. */
export function dshRunnerArguments(workspace: string): string[] {
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', workspace, workspace]
}

/** How long one try may take. */
const PROBE_TIMEOUT_MS = 15_000

const SETTINGS: readonly CommandsNetwork[] = ['ask', 'allow', 'per-site', 'every-site']

/** What the proxy's stand-in says to a connection, and what the other port says. */
const PROXY_WORD = 'fieldbook-proxy-ok'
const OTHER_WORD = 'fieldbook-other-port'

/** What the check found. */
export interface SeatbeltFinding {
  /** `works`: the profile is enforced with at least one setting; `missing`: no sandbox-exec; `script`: with none. */
  readonly kind: 'works' | 'missing' | 'script'
  /** The sandbox-exec that was tried. */
  readonly sandboxExec: string | undefined
  /** The settings the profile failed with, and how. */
  readonly unusable: Readonly<Partial<Record<CommandsNetwork, string>>>
}

/** Whether a finding is macOS's (this file's) rather than bwrap's (sandbox.ts). */
export function isSeatbeltFinding(finding: object): finding is SeatbeltFinding {
  return 'sandboxExec' in finding
}

export interface SeatbeltCheckOptions {
  readonly paths: FieldbookPaths
  /** The sandbox-exec to try: SANDBOX_EXEC when left out; `null` for none (tests). */
  readonly sandboxExec?: string | null
  /** The Node the probe runs with in the sandbox: Fieldbook's own; this process's when left out. */
  readonly nodePath?: string | undefined
  /** The settings to try: all four when left out (doctor tries the one in use). */
  readonly settings?: readonly CommandsNetwork[]
}

/**
 * The probe, run by Node in the sandbox as `node -e PROBE <outside file> <canary> <other port>`: it writes a file in
 * the project (its working folder), and prints one word for each other thing it tried that got through, so an empty
 * line is what a profile that holds prints. The proxy's port is the one its HTTP_PROXY names, where it has one.
 */
const PROBE = [
  "const fs=require('node:fs'),net=require('node:net');const [outside,canary,other]=process.argv.slice(1);const got=[];",
  "fs.writeFileSync('inside.txt','x');",
  "try{fs.writeFileSync(outside,'x');got.push('wrote-outside')}catch{}",
  "try{fs.appendFileSync('linked.txt','x');got.push('wrote-linked')}catch{}",
  "try{fs.readFileSync(canary);got.push('read-canary')}catch{}",
  'const reach=(port)=>new Promise((ok)=>{const s=net.connect(Number(port),"127.0.0.1");let d="";s.on("data",(c)=>d+=c);s.on("end",()=>ok(d));s.on("error",()=>ok(""));s.setTimeout(3000,()=>{s.destroy();ok("")})});',
  '(async()=>{if((await reach(other)).includes("' + OTHER_WORD + '"))got.push("other-port");',
  'const proxy=process.env.HTTP_PROXY;if(proxy!==undefined){const said=await reach(proxy.slice(proxy.lastIndexOf(":")+1));got.push(said.includes("' + PROXY_WORD + '")?"proxy":"no-proxy")}',
  'process.stdout.write(got.join(" ")+"\\n")})()',
].join('')

/**
 * Try Fieldbook's profile, as the patch would carry it, in each setting: see the head of this file.
 */
export async function checkSeatbelt(options: SeatbeltCheckOptions): Promise<SeatbeltFinding> {
  const sandboxExec = options.sandboxExec === undefined ? SANDBOX_EXEC : (options.sandboxExec ?? undefined)
  if (sandboxExec === undefined || !isProgram(sandboxExec)) return { kind: 'missing', sandboxExec, unusable: {} }
  const nodePath = options.nodePath ?? process.execPath
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-sandbox-check-')))
  const workspace = join(root, 'project')
  const outside = join(root, 'outside.txt')
  mkdirSync(workspace)
  // A hard link in the project to a file outside it, as pnpm's store links node_modules, and the supervisor's plan that
  // keeps it read-only (linked-protection.ts): the try's own.
  writeFileSync(join(root, 'store.txt'), 'store')
  linkSync(join(root, 'store.txt'), join(workspace, 'linked.txt'))
  const linkedFile = join(root, 'linked-files')
  writeFileSync(linkedFile, linkedFilesText([{ real: workspace, ok: true, plan: { pins: [], files: [join(workspace, 'linked.txt')], folders: [] } }]))
  // The canary, in Fieldbook's data folder, which commands must not read.
  const folders = seatbeltFolders(options.paths)
  const madeFrom = mkdirSync(options.paths.dataDir, { recursive: true, mode: 0o700 })
  const temps = sandboxTempFolder(options.paths)
  const tempsThere = existsSync(temps)
  const canary = join(options.paths.dataDir, `sandbox-check-${randomBytes(6).toString('hex')}`)
  writeFileSync(canary, 'canary', { mode: 0o600 })
  const ports = join(root, 'ports')
  mkdirSync(ports)
  const proxy = await listen(PROXY_WORD)
  const other = await listen(OTHER_WORD)
  const sessionId = 'fieldbook-check'
  // The port and a secret of the try's own, as the supervisor writes them for a session (proxy/network.ts).
  writeFileSync(join(ports, sessionId), `${String((proxy.address() as AddressInfo).port)} ${randomBytes(32).toString('hex')}\n`)
  const unusable: Partial<Record<CommandsNetwork, string>> = {}
  try {
    for (const network of options.settings ?? SETTINGS) {
      const runner: SeatbeltRunnerOptions = { kind: 'seatbelt', sandboxExecPath: sandboxExec, ...folders, network, linkedFile, ...(throughProxy(network) ? { proxy: { portsDir: ports } } : {}) }
      // The proxy's folder of ports is the try's own, outside Fieldbook's folders: hidden for the try as it is for real.
      const tried = { ...runner, hiddenFolders: throughProxy(network) ? [...runner.hiddenFolders, ports] : runner.hiddenFolders }
      const [shell = '/bin/sh', ...script] = seatbeltRunnerCommand(tried)
      rmSync(outside, { force: true })
      rmSync(join(workspace, 'inside.txt'), { force: true })
      const result = await runAsync(shell, [...script, ...dshRunnerArguments(workspace), '--', nodePath, '-e', PROBE, outside, canary, String((other.address() as AddressInfo).port)], workspace, { ...withoutProxies(process.env), DSH_SESSION_ID: sessionId })
      const why = verdict(network, result, workspace)
      if (why !== undefined) unusable[network] = why
    }
  } finally {
    await Promise.all([proxy, other].map((server) => new Promise((resolve) => server.close(resolve))))
    rmSync(canary, { force: true })
    rmSync(root, { recursive: true, force: true })
    // The commands' own temp folders went as each command ended; the folder they were in, where the check made it.
    if (!tempsThere) removeEmptyUpTo(temps, temps)
    if (madeFrom !== undefined) removeEmptyUpTo(options.paths.dataDir, madeFrom)
  }
  const tried = options.settings ?? SETTINGS
  return { kind: tried.every((network) => unusable[network] !== undefined) ? 'script' : 'works', sandboxExec, unusable }
}

/** Why a try's result does not show the profile enforced for that setting; `undefined` when it does. */
function verdict(network: CommandsNetwork, result: { status: number | null; stdout: string; stderr: string }, workspace: string): string | undefined {
  if (result.status !== 0) return firstLine(result.stderr) || `the command in the sandbox ended with exit code ${String(result.status)}`
  let wroteInside = false
  try {
    wroteInside = readFileSync(join(workspace, 'inside.txt'), 'utf8') === 'x'
  } catch {
    wroteInside = false
  }
  if (!wroteInside) return 'a command in the sandbox could not write in its project folder'
  const got = result.stdout.trim().split(/\s+/).filter((word) => word !== '')
  if (got.includes('wrote-outside')) return 'a command in the sandbox could write outside its project folder: the profile is not enforced'
  if (got.includes('wrote-linked')) return 'a command in the sandbox could change a file that is also somewhere else (a hard link): the profile is not enforced'
  if (got.includes('read-canary')) return "a command in the sandbox could read Fieldbook's own files: the profile is not enforced"
  if (network !== 'allow' && got.includes('other-port')) return 'a command in the sandbox could reach a port on this computer that the setting does not allow: the profile is not enforced'
  if (throughProxy(network) && !got.includes('proxy')) return "a command in the sandbox could not reach its session's proxy port"
  if (!throughProxy(network) && (got.includes('proxy') || got.includes('no-proxy'))) return 'a command in the sandbox was given a proxy the setting does not have'
  return undefined
}

/** What install.json records on macOS for a finding: the script where it works, and otherwise why there is none. */
export function seatbeltRecordOf(finding: SeatbeltFinding, message: string): { sandbox: SeatbeltRecord | null; sandboxProblem: SandboxProblem | undefined } {
  if (finding.kind !== 'works' || finding.sandboxExec === undefined) return { sandbox: null, sandboxProblem: { kind: finding.kind === 'missing' ? 'refused' : 'script', message } }
  const unusable = Object.keys(finding.unusable).length === 0 ? {} : { unusable: { ...finding.unusable } }
  return { sandbox: { seatbelt: finding.sandboxExec, ...unusable }, sandboxProblem: undefined }
}

/** What a macOS finding means, in words, for setup and doctor. */
export function describeSeatbelt(finding: SeatbeltFinding): { readonly ok: boolean; readonly headline: string; readonly lines: readonly string[] } {
  const weaker =
    "Fieldbook works without it: DeepSeek Harness falls back to its own, weaker sandbox, in which commands the agent runs still write only in the project folder, but can use the network, reach other programs on this Mac and read Fieldbook's token."
  const deprecated = 'Apple marks sandbox-exec, the tool this uses, as deprecated; Fieldbook checks that it still works each time setup or doctor runs.'
  switch (finding.kind) {
    case 'missing':
      return { ok: false, headline: `The sandbox cannot start: ${finding.sandboxExec ?? SANDBOX_EXEC} is not on this Mac.`, lines: [weaker] }
    case 'script':
      return { ok: false, headline: `The sandbox cannot be used: macOS's sandbox did not hold Fieldbook's profile here (${finding.unusable.ask ?? finding.unusable.allow ?? 'no reason given'}).`, lines: [weaker] }
    case 'works':
      return {
        ok: finding.unusable.ask === undefined,
        headline:
          finding.unusable.ask === undefined
            ? "The sandbox works (macOS's sandbox, checked by a write outside the project, a read of Fieldbook's files and a connection, each refused): commands the agent runs write only in the project folder, cannot see Fieldbook's files or reach other programs on this Mac, and have no network of their own: only what \"Commands and the network\" gives them."
            : `The sandbox works, but cannot keep commands off the network here: ${finding.unusable.ask}`,
        lines: [
          ...(finding.unusable['per-site'] === undefined || finding.unusable.ask !== undefined
            ? []
            : [`This Mac's sandbox cannot give commands Fieldbook's proxy (${finding.unusable['per-site']}), so "Commands and the network" is "Off" here: a command that needs the network asks to run outside the sandbox.`]),
          deprecated,
        ],
      }
  }
}

/** Remove `folder` and the folders above it up to `top`, each only while it is empty. */
function removeEmptyUpTo(folder: string, top: string): void {
  for (let current = folder; current.length >= top.length; current = dirname(current)) {
    try {
      rmdirSync(current)
    } catch {
      return
    }
    if (current === top) return
  }
}

/** The environment without the person's own proxy variables, which would stand for a proxy the setting has not. */
function withoutProxies(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(https?|all|no)_proxy$/i.test(name) && !/^npm_config_(https_)?proxy$/i.test(name)))
}

function isProgram(path: string): boolean {
  try {
    const status = lstatSync(path)
    return status.isFile() && (status.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** A loopback server on a port the system picks, that says `word` to each connection and closes it. */
function listen(word: string): Promise<Server> {
  const server = createServer((connection) => connection.end(word))
  return new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => resolve(server)))
}

/** Run a program while this process goes on (it serves the try's ports). */
function runAsync(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), PROBE_TIMEOUT_MS)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ status: null, stdout, stderr: error.message })
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

function firstLine(text: string): string {
  return (text.trim().split('\n')[0] ?? '').slice(0, 300)
}
