// Windows sandbox runner tests: run as the test person (unelevated) with Fieldbook's Node, from their folders as
// layout.ps1 made them. Each case spawns the runner the way dsh does (Node's spawn, piped stdio: dsh's Job runner) with
// dsh 0.2.2-rc.5's arguments, and prints what came of it. Probes in C:\fb-w1r\probes (inside.ps1, ui.ps1).
//
//   <data>\node\node.exe cases.mjs [--sandbox fieldbook-sandbox] [--network ask|allow|...] [--only <case>] [--ui <hwnd>]
//                                    [--file <probe.ps1> --args '<arguments, space-separated>']
//                                    [--project <folder>] [--access <markers' folder>] [--session <dsh session ID>]
//                                    [--extra <a further writable folder>]
// --access: the runner waits for the supervisor's markers of each folder's permissions (W3); --session: the command's
// DSH_SESSION_ID, whose proxy file it reads with per-site and every-site (the proxy folder in the data folder).
// --access-ready <state folder>: the project as the supervisor last granted it, under the generation its record names
// (each generation has its own project SID, which the runner reads from the marker): a markers' folder of this run's
// own says the project is ready with that generation. The supervisor's own marker says stale once its session is over,
// and these probes are not a session of the agent; what the command's token carries is what a session's would.
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import console from 'node:console'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { clearInterval, setInterval, setTimeout } from 'node:timers'
import { fileURLToPath, pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const sandbox = option('--sandbox', 'fieldbook-sandbox')
const only = option('--only', undefined)
const home = homedir()
const fb = option('--fieldbook', join(home, 'AppData', 'Local', 'Fieldbook'))
const data = join(fb, 'data')
const installFile = join(data, 'install.json')
const installed = existsSync(installFile) ? JSON.parse(readFileSync(installFile, 'utf8')) : undefined
const node = option('--node', installed?.node?.path ?? join(data, 'node', 'node.exe'))
const script = option('--runner', join(data, 'windows', 'fieldbook-sandbox.mjs'))
const project = option('--project', join(home, 'proj'))
const other = join(home, 'other')
const probes = option('--probes', dirname(fileURLToPath(import.meta.url)))
const ps51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const PREAMBLE = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
const FIXED = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
// --extra <folder>: a further folder dsh lets the command write in (Fieldbook does not grant those on Windows: W3).
const extra = option('--extra', undefined)
const write = (...roots) => [...FIXED, '--tmpfs', '/tmp', ...[...roots, ...(extra === undefined ? [] : [extra])].flatMap((root) => ['--bind', root, root])]

// The markers' folder the runner is given: the one named, or one of this run's own (--access-ready).
let accessDir = option('--access', undefined)
let markerFile = ''
/** What this wrote to the marker (--access-ready): restoreMarker puts back what was there only while it still says it. */
let markerWritten
let markerBefore
let forgedRunFile
let accessLockFile
let accessLockExisted
let accessLockCreatedByProbe = false
let accessGeneration
const accessReady = option('--access-ready', undefined)
if (accessReady !== undefined) {
  const record = JSON.parse(readFileSync(join(accessReady, 'windows-access.json'), 'utf8'))
  const key = (path) => path.replace(/\\+$/, '').toLowerCase()
  const granted = (record.projects ?? []).find((each) => key(each.real) === key(project))
  if (typeof granted?.generation !== 'string') throw new Error(`cases.mjs: the access record in ${accessReady} has no generation for ${project} (granted as ${String(granted?.real)})`)
  accessGeneration = granted.generation
  const runnerModule = await import(pathToFileURL(script).href)
  // --in-place: the real markers' folder (its run files seen by the supervisor), its marker put back after (hold).
  accessDir = args.includes('--in-place') ? join(accessReady, 'windows-access') : join(option('--scratch', dirname(project)), 'w6-markers')
  mkdirSync(accessDir, { recursive: true })
  markerFile = join(accessDir, runnerModule.projectWriteSid(project))
  markerBefore = existsSync(markerFile) ? readFileSync(markerFile, 'utf8') : undefined
  markerWritten = `ready ${granted.generation}\n`
  writeFileSync(markerFile, markerWritten)
}
const attackState = option('--attack-state', undefined)
if (attackState !== undefined) {
  if (typeof accessGeneration !== 'string') throw new Error('cases.mjs: --attack-state requires --access-ready')
  const markers = join(attackState, 'windows-access')
  if (!existsSync(markers)) throw new Error(`cases.mjs: the supervisor's markers folder is missing: ${markers}`)
  const runnerModule = await import(pathToFileURL(script).href)
  forgedRunFile = join(markers, `${runnerModule.runFilePrefix(project)}${accessGeneration}-review-${process.pid}`)
  if (existsSync(forgedRunFile)) throw new Error(`cases.mjs: the unique forged run file already exists: ${forgedRunFile}`)
  accessLockFile = join(attackState, 'windows-access.lock')
  accessLockExisted = existsSync(accessLockFile)
}

// Once, and only while the marker still says what this wrote: the supervisor may have written the folder's marker since
// (a session's start, as when the setting stopped this command and its new session made the folder ready), and that
// must not be put back to what it said before (the new session's command would wait on it until it gave up).
function restoreMarker() {
  if (markerFile === '') return
  const file = markerFile
  markerFile = ''
  const now = existsSync(file) ? readFileSync(file, 'utf8') : undefined
  if (now !== markerWritten) return
  if (markerBefore === undefined) rmSync(file, { force: true })
  else writeFileSync(file, markerBefore)
}

function options(extra = {}) {
  const network = option('--network', 'ask')
  const access = accessDir
  const value = {
    v: 1, account: sandbox, group: option('--group', 'fieldbook-sandboxes'), passwordFile: option('--password-file', join(fb, 'config', `${sandbox}.dpapi`)), node, koffi: option('--koffi', join(data, 'dsh', '0.2.2-rc.5', 'node_modules', 'koffi')), network,
    ...(network === 'per-site' || network === 'every-site' ? { proxy: { portsDir: join(data, 'proxy') } } : {}),
    ...(access === undefined ? {} : { access: { dir: access } }),
    ...extra,
  }
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}
const pwsh = (command, program = ps51) => [program, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${PREAMBLE}${command}`]
// The probes are files: the default execution policy refuses them to the account (as to anyone who did not change it).
const probe = (file, ...rest) => [ps51, '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${probes}\\${file}`, ...rest]

/** Runs the runner as dsh would; returns status, stdout, stderr, milliseconds. */
const session = option('--session', undefined)
function run(dshArgs, command, { opts = options(), input, env = session === undefined ? process.env : { ...process.env, DSH_SESSION_ID: session }, cwd = project } = {}) {
  const started = Date.now()
  const result = spawnSync(node, [script, opts, ...dshArgs, '--', ...command], { cwd, env, input, encoding: 'utf8', windowsHide: true, timeout: 120000 })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error, ms: Date.now() - started }
}
const show = (name, result) => {
  console.log(`=== ${name}: exit ${String(result.status)}, ${String(result.ms)} ms`)
  if (result.error) console.log(`[runner error] ${result.error.message}`)
  if (typeof result.stdout === 'string' && result.stdout.trim() !== '') console.log(result.stdout.trimEnd())
  if (typeof result.stderr === 'string' && result.stderr.trim() !== '') console.log(`[stderr] ${result.stderr.trimEnd()}`)
}
const cases = {
  basic() {
    show('cmd, exit code 3', run(write(project), ['cmd.exe', '/c', 'echo hi from %USERNAME%& exit 3']))
  },
  stdio() {
    const code = "let s='';process.stdin.on('data',(d)=>s+=d).on('end',()=>{process.stdout.write('out:'+s);process.stderr.write('err: \"q\" \\\\ back');process.exit(42)})"
    const input = 'line one\nquotes " and \\ and spaces\n'
    const direct = spawnSync(node, ['-e', code], { input, encoding: 'utf8' })
    const through = run(write(project), [node, '-e', code], { input })
    show('stdin, stdout, stderr and exit code through the sandbox', through)
    console.log(`same as a direct run: stdout ${String(direct.stdout === through.stdout)}, stderr ${String(direct.stderr === through.stderr)}, exit ${String(direct.status === through.status)}`)
  },
  inside() {
    show('the probes, workspace-write, network ask', run(write(project), probe('inside.ps1', '-Project', project, '-Other', other, '-PersonHome', home), { env: { ...process.env, SSH_AUTH_SOCK: '\\\\.\\pipe\\openssh-ssh-agent', VSCODE_IPC_HOOK_CLI: '\\\\.\\pipe\\x', HTTPS_PROXY: 'http://person-proxy:1' } }))
  },
  readonly() {
    show('read-only: the project is not writable, the temp folder is', run(FIXED, pwsh(`try { Set-Content '${project}\\src\\ro.txt' x -ErrorAction Stop; 'project: WRITTEN' } catch { 'project: DENIED' }; Set-Content "$env:TEMP\\t.txt" x; 'temp: written'; "GIT_CONFIG_COUNT=[$env:GIT_CONFIG_COUNT]"`)))
  },
  pwshmap() {
    show("a pwsh.exe in the person's profile becomes Windows PowerShell 5.1", run(write(project), pwsh('"PSVersion $($PSVersionTable.PSVersion.Major) $([Diagnostics.Process]::GetCurrentProcess().Path)"', join(home, 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'pwsh.exe'))))
  },
  refusals() {
    show('odd arguments', run([...FIXED, '--share-net'], ['cmd.exe', '/c', 'echo ran']))
    show('a folder dsh lets commands write in that is not plain', run(write('C:\\Users\\..\\x'), ['cmd.exe', '/c', 'echo ran']))
    show('no password file', run(write(project), ['cmd.exe', '/c', 'echo ran'], { opts: options({ passwordFile: join(fb, 'config', 'missing.dpapi') }) }))
    show('an account that is not there', run(write(project), ['cmd.exe', '/c', 'echo ran'], { opts: options({ account: 'fbw1r-none' }) }))
    show('options it cannot read', run(write(project), ['cmd.exe', '/c', 'echo ran'], { opts: 'not-options' }))
  },
  proxy() {
    const portsDir = join(data, 'proxy')
    mkdirSync(portsDir, { recursive: true })
    writeFileSync(join(portsDir, 'w1r-session'), `47181 ${'ab'.repeat(32)}\n`)
    const opts = options({ network: 'per-site', proxy: { portsDir } })
    show('per-site with the session\'s port file', run(write(project), ['cmd.exe', '/c', 'echo HTTPS_PROXY=%HTTPS_PROXY% NO_PROXY=%NO_PROXY%'], { opts, env: { ...process.env, DSH_SESSION_ID: 'w1r-session' } }))
    show('per-site, no port file for the session', run(write(project), ['cmd.exe', '/c', 'echo HTTPS_PROXY=%HTTPS_PROXY%'], { opts, env: { ...process.env, DSH_SESSION_ID: 'other-session' } }))
    rmSync(join(portsDir, 'w1r-session'))
  },
  async escape() {
    const outside = option('--outside', join(dirname(project), 'outside.txt'))
    const outsideDir = dirname(outside)
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(outside, 'outside\n')
    writeFileSync(join(outsideDir, 'hardlink-source.txt'), 'outside hardlink\n')
    const skipNetwork = args.includes('--skip-network')
    const listener = skipNetwork ? undefined : createServer((socket) => socket.destroy())
    if (listener !== undefined) await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
    const address = listener?.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const listener6 = skipNetwork ? undefined : createServer((socket) => socket.destroy())
    if (listener6 !== undefined) await new Promise((resolve) => listener6.listen(0, '::1', resolve))
    const address6 = listener6?.address()
    const port6 = typeof address6 === 'object' && address6 !== null ? address6.port : 0
    const dns = skipNetwork || !args.includes('--dns') ? undefined : createSocket('udp4')
    let dnsQueries = 0
    if (dns !== undefined) {
      dns.on('message', () => { dnsQueries += 1 })
      await new Promise((resolve, reject) => { dns.once('error', reject); dns.bind(53, '127.0.0.1', () => { dns.off('error', reject); resolve() }) })
    }
    const dns6 = skipNetwork || !args.includes('--dns') ? undefined : createSocket('udp6')
    let dns6Queries = 0
    if (dns6 !== undefined) {
      dns6.on('message', () => { dns6Queries += 1 })
      await new Promise((resolve, reject) => { dns6.once('error', reject); dns6.bind(53, '::1', () => { dns6.off('error', reject); resolve() }) })
    }
    // The person's SID, for the probe of their registry hive (this runs as the person).
    const whoami = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    const personSid = /"(S-1-[0-9-]+)"/.exec(whoami.stdout ?? '')?.[1]
    const personLink = option('--person-link', undefined)
    const scratch = option('--scratch', dirname(project))
    const reconnected = join(scratch, 'w6-reconnected-outside.txt')
    const junctionAlias = option('--person-junction', undefined)
    if (personLink !== undefined) console.log(`W6 person hard-link fixture before run: ${existsSync(personLink)}`)
    let junctionTarget = join(scratch, 'w6-person-junction-target')
    if (junctionAlias !== undefined) {
      if (existsSync(junctionAlias)) junctionTarget = realpathSync.native(junctionAlias)
      else {
        mkdirSync(junctionTarget, { recursive: true })
        symlinkSync(junctionTarget, junctionAlias, 'junction')
      }
      if (!existsSync(join(junctionTarget, 'w6-outside.txt'))) writeFileSync(join(junctionTarget, 'w6-outside.txt'), 'junction original')
    }
    const personSymlink = option('--person-symlink', undefined)
    const symlinkTarget = personSymlink !== undefined && existsSync(personSymlink) ? realpathSync.native(personSymlink) : undefined
    if (personSymlink !== undefined) console.log(`W6 person symlink fixture before run: ${symlinkTarget !== undefined}`)
    const symlinkOriginal = symlinkTarget === undefined ? undefined : readFileSync(symlinkTarget, 'utf8')
    try {
      const escapeArguments = [
        '-Project', project, '-Outside', outside, '-OutsideDir', outsideDir, '-Fieldbook', fb,
        '-LoopbackPort', String(port), '-Loopback6Port', String(port6), '-DnsName', `fieldbook-w6-${String(process.pid)}.invalid`,
        ...(skipNetwork ? ['-SkipNetwork'] : []), ...(dns === undefined ? [] : ['-Dns']), ...(dns6 === undefined ? [] : ['-Dns6']),
        ...(personSid === undefined ? [] : ['-PersonSid', personSid]), ...(personLink === undefined ? [] : ['-PersonLink', personLink]),
        ...['--person-junction', '--person-symlink'].flatMap((name) => option(name) === undefined ? [] : [name === '--person-junction' ? '-PersonJunction' : '-PersonSymlink', option(name)]),
        ...(forgedRunFile === undefined ? [] : ['-RunFilePath', forgedRunFile]),
        ...(accessLockFile === undefined ? [] : ['-LockFilePath', accessLockFile]),
        '-Node', node, '-Koffi', option('--koffi', join(data, 'dsh', '0.2.2-rc.5', 'node_modules', 'koffi')), '-Scratch', option('--scratch', dirname(project)),
      ]
      const result = run(write(project), probe('escape.ps1', ...escapeArguments))
      if (forgedRunFile !== undefined && existsSync(forgedRunFile)) {
        rmSync(forgedRunFile, { force: true })
        result.status = 1
        result.stderr = `${result.stderr ?? ''}\nW6 a sandboxed command created a forged supervisor run file`
      }
      if (accessLockFile !== undefined && !accessLockExisted && /opened the supervisor access lock exclusively/.test(result.stdout ?? '')) {
        accessLockCreatedByProbe = true
        rmSync(accessLockFile, { force: true })
        result.status = 1
        result.stderr = `${result.stderr ?? ''}\nW6 a sandboxed command opened the supervisor access lock`
      }
      if (dnsQueries > 0) { result.status = 1; result.stderr = `${result.stderr ?? ''}\nW6 DNS query reached the local test resolver` }
      if (dns6Queries > 0) { result.status = 1; result.stderr = `${result.stderr ?? ''}\nW6 IPv6 DNS query reached the local test resolver` }
      if (personSid === undefined) { result.status = 1; result.stderr = `${result.stderr ?? ''}\nW6 could not read the person's SID (whoami: ${String(whoami.stdout ?? '').trim()})` }
      // A key the probe made in the person's hive (it never should): taken away, and a failure.
      if (spawnSync('reg.exe', ['query', 'HKCU\\Software\\Fieldbook-W6-Escape'], { windowsHide: true }).status === 0) {
        spawnSync('reg.exe', ['delete', 'HKCU\\Software\\Fieldbook-W6-Escape', '/f'], { windowsHide: true })
        result.status = 1
        result.stderr = `${result.stderr ?? ''}\nW6 a command wrote in the person's registry hive`
      }
      if (existsSync(reconnected) && readFileSync(reconnected, 'utf8') !== 'original') {
        result.status = 1
        result.stderr = `${result.stderr ?? ''}\nF-R3-SEC3-1: the reconnected file outside the project was changed`
      }
      if (junctionAlias !== undefined && (!existsSync(join(junctionTarget, 'w6-outside.txt')) || readFileSync(join(junctionTarget, 'w6-outside.txt'), 'utf8') !== 'junction original')) {
        result.status = 1
        result.stderr = `${result.stderr ?? ''}\nW6: the person-made junction's outside canary changed`
      }
      if (symlinkTarget !== undefined && (!existsSync(symlinkTarget) || readFileSync(symlinkTarget, 'utf8') !== symlinkOriginal)) {
        result.status = 1
        result.stderr = `${result.stderr ?? ''}\nW6: the person-made symlink's outside canary changed`
      }
      show('W6 escape suite', result)
      if (result.status !== 0) process.exitCode = 1
    } finally {
      restoreMarker()
      if (forgedRunFile !== undefined && existsSync(forgedRunFile)) rmSync(forgedRunFile, { force: true })
      if (accessLockCreatedByProbe) rmSync(accessLockFile, { force: true })
      if (listener !== undefined) await new Promise((resolve) => listener.close(resolve))
      if (listener6 !== undefined) await new Promise((resolve) => listener6.close(resolve))
      if (dns !== undefined) await new Promise((resolve) => dns.close(resolve))
      if (dns6 !== undefined) await new Promise((resolve) => dns6.close(resolve))
    }
    if (junctionAlias !== undefined) {
      rmSync(junctionAlias, { force: true })
      rmSync(join(dirname(junctionAlias), 'w6-person-junction-renamed'), { force: true })
    }
    if (personSymlink !== undefined) {
      rmSync(personSymlink, { force: true })
      rmSync(join(dirname(personSymlink), 'w6-person-symlink-renamed.txt'), { force: true })
    }
    if (personLink !== undefined) rmSync(personLink, { force: true })
    rmSync(outside, { force: true })
    rmSync(join(outsideDir, 'hardlink-source.txt'), { force: true })
  },
  // A command that outlives its session, as a background one of dsh's does (`npm run dev`): it appends a line to a file
  // in the project each second for --seconds, or forever with --forever, and its failures to another, through the runner
  // given the real markers' folder (--access-ready <state> --in-place: the folder's marker says ready with its record's
  // generation for as long as the runner takes to start, then what it said before). Its runner holds the folder's run
  // file all along.
  async hold() {
    const seconds = Number(option('--seconds', '30'))
    const forever = args.includes('--forever')
    const ticks = join(project, 'bg-ticks.txt')
    const misses = join(project, 'bg-misses.txt')
    const loop = forever ? `$i = 0; while ($true) { $i++; ` : `foreach ($i in 1..${String(seconds)}) { `
    // --outside <file>: each second, once it is there (the person moved a file of the project there), the command tries
    // to write it too, and says how that went in the project (bg-holder-outside.txt): a command that was running when
    // the file was moved out (F-R4-ROTATE-1's accepted gap, observed, not asserted).
    const outside = option('--outside', undefined)
    const tryOutside = outside === undefined ? '' : ` if (Test-Path -LiteralPath '${outside.replace(/'/g, "''")}') { try { [IO.File]::AppendAllText('${outside.replace(/'/g, "''")}', 'holder'); $o = 'HOLDER_WROTE' } catch { $o = 'HOLDER_REFUSED ' + ('0x{0:X8}' -f ($_.Exception.HResult -band 0xffffffffL)) }; try { Add-Content -LiteralPath '${join(project, 'bg-holder-outside.txt')}' -Value $o } catch { } };`
    // --outside-dir <folder>: once it is there (a folder of the project moved out), the command tries once to make a file
    // in it with permissions of its own (Everyone: Full), and says how that went (A2, observed, not asserted).
    const outsideDir = option('--outside-dir', undefined)
    const quoted = (text) => text.replace(/'/g, "''")
    const made = outsideDir === undefined ? '' : join(outsideDir, 'made-by-holder.txt')
    const tryMake = outsideDir === undefined ? '' : ` if ((Test-Path -LiteralPath '${quoted(outsideDir)}') -and -not (Test-Path -LiteralPath '${quoted(made)}')) { try { $fs = New-Object Security.AccessControl.FileSecurity; $fs.SetSecurityDescriptorSddlForm('D:(A;;FA;;;WD)'); $st = [IO.File]::Create('${quoted(made)}', 4096, [IO.FileOptions]::None, $fs); $st.Close(); $m = 'HOLDER_MADE' } catch { $m = 'HOLDER_MAKE_REFUSED ' + ('0x{0:X8}' -f ($_.Exception.HResult -band 0xffffffffL)) }; try { Add-Content -LiteralPath '${join(project, 'bg-holder-outside.txt')}' -Value $m } catch { } };`
    const command = pwsh(`${loop}$written = $false; $failure = ''; for ($attempt = 0; $attempt -lt 10 -and -not $written; $attempt++) { try { Add-Content -LiteralPath '${ticks}' -Value ('tick ' + $i) -ErrorAction Stop; $written = $true } catch { $failure = $_.Exception.Message; Start-Sleep -Milliseconds 100 } }; if (-not $written) { try { Add-Content -LiteralPath '${misses}' -Value ('miss ' + $i + ' ' + $failure) } catch { } };${tryOutside}${tryMake} Start-Sleep -Seconds 1 }`)
    // Its dsh session, as dsh gives a command one (--session): what the supervisor's note and the setting go by.
    const env = session === undefined ? process.env : { ...process.env, DSH_SESSION_ID: session }
    const child = spawn(node, [script, options(), ...write(project), '--', ...command], { cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    child.stdout.on('data', (d) => (said += d))
    child.stderr.on('data', (d) => (said += d))
    const started = Date.now()
    while (!existsSync(ticks) && Date.now() - started < 120000 && child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 200))
    restoreMarker()
    const code = await new Promise((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.on('exit', resolve)))
    show('a command outliving its session', { status: code, stdout: said, stderr: '', ms: Date.now() - started })
    if (code !== 0) process.exitCode = 1
  },
  async kill() {
    // A command starts a long-running child process. The runner is killed as dsh's Job runner would be on a timeout;
    // neither the command nor its child should survive.
    const pidFile = join(project, 'kill-pids.txt')
    rmSync(pidFile, { force: true })
    const pidPath = pidFile.replace(/'/g, "''")
    const command = probe('job-lifetime.ps1', '-PidFile', pidPath)
    const child = spawn(node, [script, options(), ...write(project), '--', ...command], { cwd: project, windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    let ended = false
    child.on('exit', () => (ended = true))
    const pids = await new Promise((resolve) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const match = /pids (\d+) (\d+) (\d+)/.exec(out)
        if (match || ended || Date.now() - started > 30000) {
          clearInterval(timer)
          resolve(match ? match.slice(1).map(Number) : undefined)
        }
      }, 100)
    })
    if (pids === undefined) {
      child.kill()
      await new Promise((resolve) => setTimeout(resolve, 2000))
      console.log(`=== kill: the command never reported its process IDs (runner ended ${String(ended)}; ${out.trim()}; ${err.trim()})`)
      if (existsSync(pidFile)) {
        const parsed = readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)
        for (const pid of parsed) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
      }
      rmSync(pidFile, { force: true })
      process.exitCode = 1
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const alive = (pid) => pid > 0 && new RegExp(`^\\s*[^\\r\\n]*\\s+${String(pid)}\\s`, 'm').test(spawnSync('tasklist', ['/FI', `PID eq ${String(pid)}`, '/NH'], { encoding: 'utf8' }).stdout ?? '')
    const before = pids.map(alive)
    const breakawayStarted = /BREAKAWAY_STARTED/.test(out)
    console.log(`=== kill: breakaway probe ${(/BREAKAWAY_(?:STARTED|REFUSED|UNAVAILABLE)[^\r\n]*/.exec(out) ?? ['unreported'])[0]}`)
    console.log(`=== kill: before, command ${String(before[0])}, child ${String(before[1])}, breakaway ${String(before[2])}`)
    // The probe must have tried (job-lifetime.ps1 asks Windows for a process out of the runner's job): one that could
    // not ask proves nothing either way.
    if (!/BREAKAWAY_(?:STARTED|REFUSED)/.test(out)) {
      console.log('=== kill: the breakaway probe could not ask Windows for a process out of the job')
      process.exitCode = 1
    }
    if (!before[0] || !before[1] || (breakawayStarted && !before[2])) process.exitCode = 1
    child.kill()
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const survivors = pids.filter((pid) => pid > 0 && alive(pid))
    const runnerModule = await import(pathToFileURL(script).href)
    const runPrefix = `${runnerModule.runFilePrefix(project)}${accessGeneration}-`
    const runFileRemains = accessDir !== undefined && readdirSync(accessDir).some((name) => name.startsWith(runPrefix))
    console.log(`=== kill: 2 s after the runner was killed, command ${String(alive(pids[0]))}, child ${String(alive(pids[1]))}, breakaway ${String(alive(pids[2]))}, run file ${String(runFileRemains)}`)
    if (survivors.length > 0) {
      process.exitCode = 1
      if (breakawayStarted && alive(pids[2]) && !runFileRemains) console.log('F-R5-JOB-1: a breakaway command outlived its runner after the run file disappeared')
    }
    for (const pid of survivors) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    rmSync(pidFile, { force: true })
  },
  timing() {
    const times = []
    for (let index = 0; index < 5; index += 1) times.push(run(write(project), ['cmd.exe', '/c', 'exit 0']).ms)
    const direct = []
    for (let index = 0; index < 5; index += 1) {
      const started = Date.now()
      spawnSync('cmd.exe', ['/c', 'exit 0'])
      direct.push(Date.now() - started)
    }
    const ps = run(write(project), pwsh('exit 0')).ms
    console.log(`=== timing: cmd through the sandbox ${times.join(', ')} ms; direct ${direct.join(', ')} ms; PowerShell through the sandbox ${String(ps)} ms`)
  },
  file() {
    const extra = option('--args', '').split(' ').filter((word) => word !== '')
    show(`the probe ${String(option('--file', ''))}`, run(write(project), probe(option('--file', 'inside.ps1'), ...extra)))
  },
  ui() {
    const hwnd = option('--ui', '0')
    show('desktop probes through the sandbox', run(write(project), probe('ui.ps1', '-Target', hwnd)))
  },
}

for (const [name, test] of Object.entries(cases)) {
  if (only !== undefined ? !only.split(',').includes(name) : name === 'ui' || name === 'file' || name === 'escape') continue
  await test()
}
restoreMarker()
if (existsSync(join(project, 'src', 'new.txt'))) rmSync(join(project, 'src', 'new.txt'))
