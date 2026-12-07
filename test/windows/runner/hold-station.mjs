// Takes this logon session's own window station first, as Chromium's sandbox does wherever VS Code or Edge runs (its
// CreateAltWindowStation: no name, so Windows names it after the logon, Service-0x0-<logon>$, with the DACL of the
// station the caller is on), and holds it until the stop file is gone. Fieldbook's runner must not put its second stage
// there (WINDOWS-W1d: it could not start, and the command hung): the end-to-end test (test/windows/run.ps1) runs the
// agent's commands while this holds it.
//
//   node hold-station.mjs <koffi folder> <state file> <stop file> [<the sandbox's SIDs, comma-separated>]
//
// Writes `held <name> made|there` to the state file once it holds the station (`there`: the logon had it already),
// then whether its DACL has `no entry for the sandbox` (none of the SIDs given, nor Everyone, Authenticated Users,
// Users or INTERACTIVE, which every account is in: the sandbox could not use it, as on the desktop) or `an entry for
// the sandbox (<SID>)`, and its SDDL; or `failed <why>`. Then waits, at most 30 minutes.
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { clearInterval, setInterval } from 'node:timers'

const [koffiFolder, stateFile, stopFile, sids = ''] = process.argv.slice(2)
if (stopFile === undefined) {
  process.stderr.write('usage: node hold-station.mjs <koffi folder> <state file> <stop file>\n')
  process.exit(2)
}
const say = (text) => writeFileSync(stateFile, `${text}\n`)
try {
  const koffi = createRequire(import.meta.url)(join(koffiFolder, 'index.cjs'))
  const kernel32 = koffi.load('kernel32.dll')
  const user32 = koffi.load('user32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const fn = (library, name, result, args) => library.func('__stdcall', name, result, args)
  const GetLastError = fn(kernel32, 'GetLastError', 'uint32', [])
  const GetProcessWindowStation = fn(user32, 'GetProcessWindowStation', 'void *', [])
  const CreateWindowStationW = fn(user32, 'CreateWindowStationW', 'void *', ['str16', 'uint32', 'uint32', 'void *'])
  const GetUserObjectInformationW = fn(user32, 'GetUserObjectInformationW', 'int', ['void *', 'int', 'void *', 'uint32', 'void *'])
  const GetSecurityInfo = fn(advapi32, 'GetSecurityInfo', 'uint32', ['void *', 'int', 'uint32', 'void *', 'void *', 'void *', 'void *', 'void *'])
  const ConvertToSddl = fn(advapi32, 'ConvertSecurityDescriptorToStringSecurityDescriptorW', 'int', ['void *', 'uint32', 'uint32', 'void *', 'void *'])
  const sddlOf = (handle) => {
    const descriptor = Buffer.alloc(8)
    const failed = GetSecurityInfo(handle, 7, 0x4, null, null, null, null, descriptor)
    if (failed !== 0) throw new Error(`GetSecurityInfo: Windows error ${String(failed)}`)
    const text = Buffer.alloc(8)
    if (ConvertToSddl(descriptor.readBigUInt64LE(0), 1, 0x4, text, null) === 0) throw new Error(`ConvertSecurityDescriptorToStringSecurityDescriptorW: Windows error ${String(GetLastError())}`)
    return koffi.decode(text.readBigUInt64LE(0), 'char16_t', -1)
  }
  const name = (handle) => {
    const buffer = Buffer.alloc(512)
    GetUserObjectInformationW(handle, 2, buffer, buffer.length, Buffer.alloc(4))
    const text = buffer.toString('utf16le')
    return text.slice(0, text.indexOf('\0'))
  }
  // The DACL of the station this process is on, as Chromium copies it (SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION).
  const descriptor = Buffer.alloc(8)
  const error = GetSecurityInfo(GetProcessWindowStation(), 7, 0x4, null, null, Buffer.alloc(8), null, descriptor)
  if (error !== 0) throw new Error(`GetSecurityInfo: Windows error ${String(error)}`)
  const attributes = Buffer.alloc(24)
  attributes.writeUInt32LE(24, 0)
  attributes.writeBigUInt64LE(descriptor.readBigUInt64LE(0), 8)
  // GENERIC_READ | WINSTA_CREATEDESKTOP, as Chromium asks. First as new only, to say whether it was there already.
  let made = true
  let station = CreateWindowStationW(null, 0x1, 0x80000000 | 0x8, attributes)
  if (station === null && GetLastError() === 183) {
    made = false
    station = CreateWindowStationW(null, 0, 0x80000000 | 0x8, attributes)
  }
  if (station === null) throw new Error(`CreateWindowStationW: Windows error ${String(GetLastError())}`)
  // An allow entry whose SID the sandbox account's token carries: its own, its group's, or one every account has.
  const dacl = sddlOf(station)
  const theirs = [...sids.split(',').filter((sid) => /^S-1-[0-9-]+$/.test(sid)), 'WD', 'AU', 'BU', 'IU', 'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4']
  const entry = [...dacl.matchAll(/\(A;[^;]*;[^;]*;[^;]*;[^;]*;([^)]+)\)/g)].map((match) => match[1]).find((sid) => theirs.includes(sid))
  const verdict = entry === undefined ? 'no entry for the sandbox' : `an entry for the sandbox (${entry})`
  say(`held ${name(station)} ${made ? 'made' : 'there'} (this process is on ${name(GetProcessWindowStation())}); ${verdict}; ${dacl}`)
  const until = Date.now() + 30 * 60_000
  const timer = setInterval(() => {
    if (!existsSync(stopFile) || Date.now() > until) {
      clearInterval(timer)
      void station
      process.exit(0)
    }
  }, 500)
} catch (error) {
  say(`failed ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
