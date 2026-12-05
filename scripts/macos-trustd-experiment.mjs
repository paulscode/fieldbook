// An experiment for the macOS CI job, which decides nothing by itself: does HTTPS from Apple's own curl and git, and
// from the git on PATH, work through a proxy (as "Ask per site" gives commands one) inside Fieldbook's Seatbelt
// profile, with trustd (the certificate checker) out of reach as the profile has it, and with it allowed? Prints a
// table, to the job's summary as well, and always exits 0: the owner decides from it whether "Ask per site" allows
// trustd (it can fetch addresses named in a certificate, outside the proxy). Needs macOS and the internet.
//
//   node scripts/macos-trustd-experiment.mjs
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import { join } from 'node:path'
import { fieldbookPaths } from '../shared/src/paths.ts'
import { seatbeltFolders, seatbeltRunnerCommand } from '../shared/src/seatbelt-runner.ts'

const PORT_RULE = '(allow network-outbound (remote ip (string-append "localhost:" (param "PORT"))))'
const TRUSTD = '(allow mach-lookup (global-name "com.apple.trustd.agent"))'

if (process.platform !== 'darwin') {
  process.stdout.write('Not macOS: nothing tried.\n')
  process.exit(0)
}

// A CONNECT proxy that lets everything through: the policy is not what is tried here.
const proxy = createServer((client) => {
  client.once('data', (head) => {
    const match = /^CONNECT ([^\s:]+):(\d+) /.exec(head.toString('latin1'))
    if (match === null) return client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    const upstream = connect(Number(match[2]), match[1], () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
      client.pipe(upstream)
      upstream.pipe(client)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
  })
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const port = proxy.address().port

const root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-trustd-')))
const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
const ports = join(paths.dataDir, 'proxy')
mkdirSync(ports, { recursive: true })
writeFileSync(join(ports, 'session'), `${port} ${'d'.repeat(64)}\n`)
const project = join(root, 'project')
mkdirSync(project)

const [shell, ...script] = seatbeltRunnerCommand({ kind: 'seatbelt', sandboxExecPath: '/usr/bin/sandbox-exec', ...seatbeltFolders(paths), network: 'per-site', proxy: { portsDir: ports } })
const withTrustd = script[1].replace(PORT_RULE, `${PORT_RULE}\n${TRUSTD}`)
if (withTrustd === script[1]) throw new Error('The script no longer has the proxy port rule this experiment adds trustd beside.')
const dsh = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', project, project, '--']

const commands = [
  ["Apple's curl", ['/usr/bin/curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '30', 'https://github.com/']],
  ["Apple's git", ['/usr/bin/git', 'ls-remote', 'https://github.com/git/git', 'HEAD']],
  ['git on PATH', ['git', 'ls-remote', 'https://github.com/git/git', 'HEAD']],
]
const ways = [
  ['no sandbox, through the proxy', (argv) => [argv[0], argv.slice(1), { HTTPS_PROXY: `http://127.0.0.1:${port}`, https_proxy: `http://127.0.0.1:${port}` }]],
  ['Per site as built (trustd out of reach)', (argv) => [shell, [script[0], script[1], script[2], ...dsh, ...argv], {}]],
  ['Per site with trustd allowed', (argv) => [shell, [script[0], withTrustd, script[2], ...dsh, ...argv], {}]],
]
/**
 * Run a program while this process goes on: the proxy is in it, and spawnSync would leave it unable to answer. Its
 * whole process group is killed after a minute (git's helpers would otherwise keep its output open).
 */
function runAsync(command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // gone already
      }
    }, 60_000)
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

const rows = ['| what | how | result |', '| --- | --- | --- |']
for (const [name, argv] of commands) {
  for (const [how, make] of ways) {
    const [command, args, env] = make(argv)
    const run = await runAsync(command, args, { ...process.env, DSH_SESSION_ID: 'session', ...env })
    const said = `${run.stdout} ${run.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 160)
    rows.push(`| ${name} | ${how} | ${run.status === 0 ? 'works' : `fails (exit ${String(run.status)})`}: ${said.replaceAll('|', '/')} |`)
  }
}
proxy.close()
rmSync(root, { recursive: true, force: true })
const table = rows.join('\n')
process.stdout.write(`${table}\n`)
if (process.env['GITHUB_STEP_SUMMARY'] !== undefined) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `### HTTPS through the proxy, trustd out of reach or allowed\n\n${table}\n`)
