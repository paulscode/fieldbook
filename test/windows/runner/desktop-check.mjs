// Checks Fieldbook's sandbox runner on a signed-in Windows desktop, as the person, with Fieldbook installed (setup's
// sandbox set up): what WINDOWS-W1d found there, and that the runner now copes. For the owner's manual check: run it
// in a terminal on the desktop (VS Code open, as when the agent runs), with Fieldbook's own Node:
//
//   & "$env:LOCALAPPDATA\Fieldbook\data\node\<version>\node.exe" desktop-check.mjs [<project folder>]
//                                     [--account <sandbox account> --group <its group>]   (tests: accounts of their own)
//
// It prints: who and where it runs; whether this logon session's own window station is taken already (by Chromium's
// sandbox, in VS Code or Edge: what made every command hang); the installed runner's SHA-256 and whether it is a
// runner with the W1d fix; then two harmless commands through the installed runner, as dsh runs them (read-only, the
// account without network): `cmd /c echo` and Windows PowerShell's Get-ChildItem in the project folder (or Windows'
// own folder), each with a time limit of 90 seconds; and any Windows error dialog ("Application Popup") logged since
// it began. It changes nothing: no permission, no file but the runner's own notes where a command fails.
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'

const fieldbook = join(process.env.LOCALAPPDATA ?? '', 'Fieldbook')
const data = join(fieldbook, 'data')
const say = (line) => process.stdout.write(`${line}\n`)
const began = new Date()
const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const account = option('--account', 'fieldbook-sandbox')
const group = option('--group', 'fieldbook-sandboxes')
const project = args[0] !== undefined && !args[0].startsWith('--') ? args[0] : (process.env.SystemRoot ?? 'C:\\Windows')

const runner = join(data, 'windows', 'fieldbook-sandbox.mjs')
const dshVersions = existsSync(join(data, 'dsh')) ? readdirSync(join(data, 'dsh')).filter((name) => existsSync(join(data, 'dsh', name, 'node_modules', 'koffi'))) : []
if (!existsSync(runner) || dshVersions.length === 0) {
  say(`Fieldbook's runner or its copy of dsh is not in ${data}: is Fieldbook installed for this account?`)
  process.exit(2)
}
const koffiFolder = join(data, 'dsh', dshVersions.sort().at(-1), 'node_modules', 'koffi')
const koffi = createRequire(import.meta.url)(join(koffiFolder, 'index.cjs'))
const kernel32 = koffi.load('kernel32.dll')
const user32 = koffi.load('user32.dll')
const fn = (library, name, result, args) => library.func('__stdcall', name, result, args)
const GetLastError = fn(kernel32, 'GetLastError', 'uint32', [])
const ProcessIdToSessionId = fn(kernel32, 'ProcessIdToSessionId', 'int', ['uint32', 'void *'])
const GetProcessWindowStation = fn(user32, 'GetProcessWindowStation', 'void *', [])
const CreateWindowStationW = fn(user32, 'CreateWindowStationW', 'void *', ['str16', 'uint32', 'uint32', 'void *'])
const CloseWindowStation = fn(user32, 'CloseWindowStation', 'int', ['void *'])
const GetUserObjectInformationW = fn(user32, 'GetUserObjectInformationW', 'int', ['void *', 'int', 'void *', 'uint32', 'void *'])
const objectName = (handle) => {
  const buffer = Buffer.alloc(512)
  GetUserObjectInformationW(handle, 2, buffer, buffer.length, Buffer.alloc(4))
  const text = buffer.toString('utf16le')
  return text.slice(0, text.indexOf('\0'))
}

say('== Where this runs')
const session = Buffer.alloc(4)
ProcessIdToSessionId(process.pid, session)
say(`user ${process.env.USERDOMAIN ?? '?'}\\${process.env.USERNAME ?? '?'}, session ${String(session.readUInt32LE(0))}, window station ${objectName(GetProcessWindowStation())}`)
// What the runner used to do: this logon session's own station, new only (CWF_CREATE_ONLY), closed at once if made.
const station = CreateWindowStationW(null, 0x1, 0x37f, null)
const error = GetLastError()
if (station !== null) {
  say(`this logon session's own window station (${objectName(station)}) was free: made and closed again`)
  CloseWindowStation(station)
} else if (error === 183) say("this logon session's own window station is taken already (by Chromium's sandbox, in VS Code or Edge): the case W1d is about")
else say(`this logon session's own window station could not be made: Windows error ${String(error)}`)

say('== The installed runner')
const text = readFileSync(runner)
say(`${runner}: SHA-256 ${createHash('sha256').update(text).digest('hex')}`)
say(text.includes('freshLogon') ? 'it has the W1d fix (a window station of its own for the second stage)' : 'it does NOT have the W1d fix: install the new build first')

const FIXED = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
const options = Buffer.from(JSON.stringify({
  v: 1, account, group, passwordFile: join(fieldbook, 'config', `${account}.dpapi`), node: process.execPath, koffi: koffiFolder, network: 'ask',
})).toString('base64url')
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const commands = [
  ['cmd /c echo', ['cmd.exe', '/d', '/c', 'echo hello from %USERNAME%']],
  ['PowerShell Get-ChildItem', [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-ChildItem | Select-Object -First 5 -ExpandProperty Name; "as " + [Environment]::UserName']],
]
const run = ([label, command]) =>
  new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [runner, options, ...FIXED, '--', ...command], { cwd: project, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.stdin.end()
    const timer = setTimeout(() => {
      say(`  ${label}: still running after 90 s (the W1d hang): ending it`)
      child.kill()
    }, 90_000)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      say(`-- ${label}: exit code ${code === null ? `none (${signal})` : `${String(code)} (0x${(code >>> 0).toString(16)})`}, ${String(Date.now() - started)} ms`)
      for (const line of out.trimEnd().split(/\r?\n/)) if (line !== '') say(`   ${line}`)
      resolve()
    })
  })
say(`== Two commands through it, in ${project}`)
for (const each of commands) await run(each)

say('== Windows error dialogs since this began (System log, Application Popup)')
const events = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Application Popup'; StartTime=[datetime]'${began.toISOString()}'} -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('s') + ' ' + $_.Message }`], { encoding: 'utf8', windowsHide: true })
say(events.stdout.trim() === '' ? 'none' : events.stdout.trim())
