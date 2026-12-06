// Windows' own calls for acl.ts, through koffi from Fieldbook's copy of dsh (as the runner loads it): a folder's DACL
// and label read and written as SDDL, and the SIDs of the sandbox accounts' group and of the person.
//
// Writes go through SetNamedSecurityInfoW, which carries what is inheritable to everything in a folder (and the label
// with it: icacls does not, on what exists already). On a big folder that takes seconds (W1: 2.6 s for 25,000 files),
// so it runs on koffi's own thread (`.async`), never on the supervisor's.
import { lstat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { win32 } from 'node:path'
import type { AclBackend } from './acl.ts'

const SE_FILE_OBJECT = 1
const OWNER_SECURITY_INFORMATION = 0x1
const SidTypeUser = 1
const DACL_SECURITY_INFORMATION = 0x4
const LABEL_SECURITY_INFORMATION = 0x10
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000
const SDDL_REVISION_1 = 1
const TOKEN_QUERY = 0x8
const TokenUser = 1
const SidTypeAlias = 4
const ERROR_ACCESS_DENIED = 5

/** A Windows call that failed: `code` is Windows' error number. */
export class WindowsCallError extends Error {
  readonly code: number
  constructor(what: string, code: number) {
    super(`${what} failed (Windows error ${String(code)})`)
    this.code = code
  }
}

interface KoffiFunction {
  (...args: unknown[]): unknown
  async(...args: unknown[]): void
}

interface Koffi {
  load(name: string): { func(convention: string, name: string, result: string, args: string[]): KoffiFunction }
  decode: { string16(pointer: unknown): string }
}

interface Native {
  readonly koffi: Koffi
  readonly GetLastError: KoffiFunction
  readonly LocalFree: KoffiFunction
  readonly CloseHandle: KoffiFunction
  readonly GetCurrentProcess: KoffiFunction
  readonly GetComputerNameW: KoffiFunction
  readonly OpenProcessToken: KoffiFunction
  readonly GetTokenInformation: KoffiFunction
  readonly LookupAccountNameW: KoffiFunction
  readonly ConvertSidToStringSidW: KoffiFunction
  readonly GetNamedSecurityInfoW: KoffiFunction
  readonly SetNamedSecurityInfoW: KoffiFunction
  readonly ConvertSecurityDescriptorToStringSecurityDescriptorW: KoffiFunction
  readonly ConvertStringSecurityDescriptorToSecurityDescriptorW: KoffiFunction
  readonly GetSecurityDescriptorDacl: KoffiFunction
  readonly GetSecurityDescriptorSacl: KoffiFunction
  readonly SetFileSecurityW: KoffiFunction
}

const loaded = new Map<string, Native>()

/** The bindings, made once per koffi folder. @throws when koffi cannot be loaded from there. */
function bindings(koffiFolder: string): Native {
  const known = loaded.get(koffiFolder)
  if (known !== undefined) return known
  // A require of its own, rooted in koffi's folder: this module is bundled into both ESM and CommonJS programs.
  const entry = win32.join(koffiFolder, 'index.cjs')
  const koffi = createRequire(entry)(entry) as Koffi
  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const fn = (library: ReturnType<Koffi['load']>, name: string, result: string, args: string[]): KoffiFunction => library.func('__stdcall', name, result, args)
  const P = 'void *'
  const U = 'uint32'
  const I = 'int'
  const S = 'str16'
  const native: Native = {
    koffi,
    GetLastError: fn(kernel32, 'GetLastError', U, []),
    LocalFree: fn(kernel32, 'LocalFree', P, [P]),
    CloseHandle: fn(kernel32, 'CloseHandle', I, [P]),
    GetCurrentProcess: fn(kernel32, 'GetCurrentProcess', P, []),
    GetComputerNameW: fn(kernel32, 'GetComputerNameW', I, [P, P]),
    OpenProcessToken: fn(advapi32, 'OpenProcessToken', I, [P, U, P]),
    GetTokenInformation: fn(advapi32, 'GetTokenInformation', I, [P, I, P, U, P]),
    LookupAccountNameW: fn(advapi32, 'LookupAccountNameW', I, [S, S, P, P, P, P, P]),
    ConvertSidToStringSidW: fn(advapi32, 'ConvertSidToStringSidW', I, [P, P]),
    GetNamedSecurityInfoW: fn(advapi32, 'GetNamedSecurityInfoW', U, [S, I, U, P, P, P, P, P]),
    SetNamedSecurityInfoW: fn(advapi32, 'SetNamedSecurityInfoW', U, [S, I, U, P, P, P, P]),
    ConvertSecurityDescriptorToStringSecurityDescriptorW: fn(advapi32, 'ConvertSecurityDescriptorToStringSecurityDescriptorW', I, [P, U, U, P, P]),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: fn(advapi32, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', I, [S, U, P, P]),
    GetSecurityDescriptorDacl: fn(advapi32, 'GetSecurityDescriptorDacl', I, [P, P, P, P]),
    GetSecurityDescriptorSacl: fn(advapi32, 'GetSecurityDescriptorSacl', I, [P, P, P, P]),
    SetFileSecurityW: fn(advapi32, 'SetFileSecurityW', I, [S, U, P]),
  }
  loaded.set(koffiFolder, native)
  return native
}

/** A pointer read from a buffer (BigInt, or null for NULL). */
function pointerAt(buffer: Buffer, offset = 0): bigint | null {
  const value = buffer.readBigUInt64LE(offset)
  return value === 0n ? null : value
}

function check(native: Native, what: string, result: unknown): void {
  if (result === 0 || result === null || result === 0n) throw new WindowsCallError(what, native.GetLastError() as number)
}

/** A SID's text, from a pointer to it. */
function sidText(native: Native, sid: unknown): string {
  const out = Buffer.alloc(8)
  check(native, 'ConvertSidToStringSidW', native.ConvertSidToStringSidW(sid, out))
  const pointer = pointerAt(out)
  try {
    return native.koffi.decode.string16(pointer)
  } finally {
    native.LocalFree(pointer)
  }
}

/** The SID of a local group of this computer (never a domain's of the same name). */
export function localGroupSid(koffiFolder: string, name: string): string {
  return localSid(koffiFolder, name, SidTypeAlias)
}

/** The SID of a local account of this computer, or undefined when there is none of that name. */
export function localAccountSid(koffiFolder: string, name: string): string | undefined {
  try {
    return localSid(koffiFolder, name, SidTypeUser)
  } catch {
    return undefined
  }
}

function localSid(koffiFolder: string, name: string, kind: number): string {
  const native = bindings(koffiFolder)
  const computer = Buffer.alloc(64)
  const computerSize = Buffer.alloc(4)
  computerSize.writeUInt32LE(32, 0)
  check(native, 'GetComputerNameW', native.GetComputerNameW(computer, computerSize))
  const sid = Buffer.alloc(68)
  const sidSize = Buffer.alloc(4)
  sidSize.writeUInt32LE(sid.length, 0)
  const domain = Buffer.alloc(512)
  const domainSize = Buffer.alloc(4)
  domainSize.writeUInt32LE(256, 0)
  const use = Buffer.alloc(4)
  check(native, `LookupAccountNameW (${name})`, native.LookupAccountNameW(null, `${computer.toString('utf16le', 0, computerSize.readUInt32LE(0) * 2)}\\${name}`, sid, sidSize, domain, domainSize, use))
  if (use.readUInt32LE(0) !== kind) throw new Error(`${name} on this computer is not a local ${kind === SidTypeAlias ? 'group' : 'account'}`)
  return sidText(native, sid)
}

/** This computer's own SID (S-1-5-21-a-b-c), which its local accounts' SIDs begin with; undefined where unknown. */
function machineSid(native: Native): string | undefined {
  try {
    const computer = Buffer.alloc(64)
    const computerSize = Buffer.alloc(4)
    computerSize.writeUInt32LE(32, 0)
    check(native, 'GetComputerNameW', native.GetComputerNameW(computer, computerSize))
    const sid = Buffer.alloc(68)
    const sidSize = Buffer.alloc(4)
    sidSize.writeUInt32LE(sid.length, 0)
    const domain = Buffer.alloc(512)
    const domainSize = Buffer.alloc(4)
    domainSize.writeUInt32LE(256, 0)
    const use = Buffer.alloc(4)
    check(native, 'LookupAccountNameW', native.LookupAccountNameW(null, computer.toString('utf16le', 0, computerSize.readUInt32LE(0) * 2), sid, sidSize, domain, domainSize, use))
    const text = sidText(native, sid)
    return /^S-1-5-21(-\d+){3}$/.test(text) ? text : undefined
  } catch {
    return undefined
  }
}

const machineSids = new Map<string, string | undefined>()

/**
 * SDDL with the aliases of this computer's built-in accounts written out: Windows writes the built-in Administrator's
 * SID (RID 500) as LA and the Guest's (501) as LG, which no text of Fieldbook's names (a person who is that
 * Administrator, as on GitHub's runners, would otherwise never find their own entries again).
 */
function withAccountSids(native: Native, koffiFolder: string, sddl: string): string {
  if (!/(;|O:|G:)L[AG](?=\)|D:|S:|G:|$)/.test(sddl)) return sddl
  if (!machineSids.has(koffiFolder)) machineSids.set(koffiFolder, machineSid(native))
  const machine = machineSids.get(koffiFolder)
  if (machine === undefined) return sddl
  return sddl.replace(/(;|O:|G:)(LA|LG)(?=\)|D:|S:|G:|$)/g, (_all, before: string, alias: string) => `${before}${machine}-${alias === 'LA' ? '500' : '501'}`)
}

/** The SID of the account this process runs as: the person's. */
export function currentUserSid(koffiFolder: string): string {
  const native = bindings(koffiFolder)
  const out = Buffer.alloc(8)
  check(native, 'OpenProcessToken', native.OpenProcessToken(native.GetCurrentProcess(), TOKEN_QUERY, out))
  const token = pointerAt(out)
  try {
    const information = Buffer.alloc(256)
    const needed = Buffer.alloc(4)
    check(native, 'GetTokenInformation', native.GetTokenInformation(token, TokenUser, information, information.length, needed))
    return sidText(native, pointerAt(information))
  } finally {
    native.CloseHandle(token)
  }
}

function callAsync(fn: KoffiFunction, args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => fn.async(...args, (error: unknown, result: unknown) => (error ? reject(error as Error) : resolve(result))))
}

/**
 * A path as Windows' security calls take it: in the `\\?\` form past 240 characters (MAX_PATH less room for a name),
 * where Windows does not hold paths to MAX_PATH whether or not long paths are turned on.
 */
export function longPath(path: string): string {
  return path.length >= 240 && /^[A-Za-z]:\\/.test(path) ? `\\\\?\\${path}` : path
}

/**
 * Refuse a path that is a link now (a symbolic link or a junction): the security calls would follow it out of the
 * project. Checked just before each change; a link made between this and the call is not seen (the change would then
 * be the group's deny or the project's grant on what it leads to; W6).
 */
async function notALink(path: string): Promise<void> {
  if ((await lstat(path)).isSymbolicLink()) throw new Error(`${path} is a link now: Fieldbook does not change permissions through it`)
}

/** Read and write permissions through Windows' API: acl.ts's backend on Windows. */
export function nativeAclBackend(koffiFolder: string): AclBackend {
  const native = bindings(koffiFolder)
  return {
    async read(path) {
      path = longPath(path)
      const descriptor = Buffer.alloc(8)
      const status = (await callAsync(native.GetNamedSecurityInfoW, [path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, null, null, null, null, descriptor])) as number
      if (status !== 0) throw new WindowsCallError(`GetNamedSecurityInfoW (${path})`, status)
      const pointer = pointerAt(descriptor)
      try {
        const text = Buffer.alloc(8)
        check(native, 'ConvertSecurityDescriptorToStringSecurityDescriptorW', native.ConvertSecurityDescriptorToStringSecurityDescriptorW(pointer, SDDL_REVISION_1, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, text, null))
        const textPointer = pointerAt(text)
        try {
          return withAccountSids(native, koffiFolder, native.koffi.decode.string16(textPointer))
        } finally {
          native.LocalFree(textPointer)
        }
      } finally {
        native.LocalFree(pointer)
      }
    },
    async owner(path) {
      path = longPath(path)
      const owner = Buffer.alloc(8)
      const descriptor = Buffer.alloc(8)
      const status = (await callAsync(native.GetNamedSecurityInfoW, [path, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, owner, null, null, null, descriptor])) as number
      if (status !== 0) throw new WindowsCallError(`GetNamedSecurityInfoW (${path})`, status)
      try {
        return sidText(native, pointerAt(owner))
      } finally {
        native.LocalFree(pointerAt(descriptor))
      }
    },
    async setOwner(path, sid) {
      await notALink(path)
      path = longPath(path)
      // SetFileSecurityW: that path alone, nothing carried down (SetNamedSecurityInfo goes through a whole folder).
      const out = Buffer.alloc(8)
      check(native, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', native.ConvertStringSecurityDescriptorToSecurityDescriptorW(`O:${sid}`, SDDL_REVISION_1, out, null))
      const descriptor = pointerAt(out)
      try {
        check(native, `SetFileSecurityW (${path})`, native.SetFileSecurityW(path, OWNER_SECURITY_INFORMATION, descriptor))
      } finally {
        native.LocalFree(descriptor)
      }
    },
    async write(path, change) {
      await notALink(path)
      path = longPath(path)
      const parts: { info: number; text: string }[] = []
      if (change.dacl !== undefined) parts.push({ info: DACL_SECURITY_INFORMATION | (/^D:[A-Z]*P/.test(change.dacl) ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION), text: change.dacl })
      if (change.label !== undefined) parts.push({ info: LABEL_SECURITY_INFORMATION, text: change.label })
      if (parts.length === 0) return
      const set = async (each: readonly { info: number; text: string }[]): Promise<number> => {
        const out = Buffer.alloc(8)
        check(native, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', native.ConvertStringSecurityDescriptorToSecurityDescriptorW(each.map((part) => part.text).join(''), SDDL_REVISION_1, out, null))
        const descriptor = pointerAt(out)
        try {
          const present = Buffer.alloc(4)
          const defaulted = Buffer.alloc(4)
          const dacl = Buffer.alloc(8)
          const sacl = Buffer.alloc(8)
          let info = 0
          for (const part of each) info |= part.info
          if ((info & DACL_SECURITY_INFORMATION) !== 0) check(native, 'GetSecurityDescriptorDacl', native.GetSecurityDescriptorDacl(descriptor, present, dacl, defaulted))
          if ((info & LABEL_SECURITY_INFORMATION) !== 0) check(native, 'GetSecurityDescriptorSacl', native.GetSecurityDescriptorSacl(descriptor, present, sacl, defaulted))
          return (await callAsync(native.SetNamedSecurityInfoW, [path, SE_FILE_OBJECT, info >>> 0, null, null, (info & DACL_SECURITY_INFORMATION) !== 0 ? pointerAt(dacl) : null, (info & LABEL_SECURITY_INFORMATION) !== 0 ? pointerAt(sacl) : null])) as number
        } finally {
          native.LocalFree(descriptor)
        }
      }
      let status = await set(parts)
      // Setting a label needs WRITE_OWNER, which a person who owns a folder outside their profile may have only from
      // the entry this same change adds for them: the DACL first, then the label.
      if (status === ERROR_ACCESS_DENIED && parts.length === 2) {
        status = await set([parts[0] as { info: number; text: string }])
        if (status === 0) status = await set([parts[1] as { info: number; text: string }])
      }
      if (status !== 0) throw new WindowsCallError(`SetNamedSecurityInfoW (${path})`, status)
    },
  }
}

/**
 * A path's owner and DACL as SDDL (`O:…D:…`), read at once on this thread: for the check of who may reach one of
 * Fieldbook's own files (file-access.ts), a quick call on a single file. The path's own security, not a link's
 * target's: GetNamedSecurityInfoW reads a link's.
 * @throws when it cannot be read.
 */
export function readOwnerAndDacl(koffiFolder: string, path: string): string {
  const native = bindings(koffiFolder)
  path = longPath(path)
  const descriptor = Buffer.alloc(8)
  const info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
  const status = native.GetNamedSecurityInfoW(path, SE_FILE_OBJECT, info, null, null, null, null, descriptor) as number
  if (status !== 0) throw new WindowsCallError(`GetNamedSecurityInfoW (${path})`, status)
  const pointer = pointerAt(descriptor)
  try {
    const text = Buffer.alloc(8)
    check(native, 'ConvertSecurityDescriptorToStringSecurityDescriptorW', native.ConvertSecurityDescriptorToStringSecurityDescriptorW(pointer, SDDL_REVISION_1, info, text, null))
    const textPointer = pointerAt(text)
    try {
      return withAccountSids(native, koffiFolder, native.koffi.decode.string16(textPointer))
    } finally {
      native.LocalFree(textPointer)
    }
  } finally {
    native.LocalFree(pointer)
  }
}

/**
 * How a process reads who may reach a file (file-access.ts's useWindowsSecurity takes it), with koffi from Fieldbook's
 * copy of dsh, and the person's SID. @throws when koffi cannot be loaded from there.
 */
export function windowsSecurityFrom(koffiFolder: string): { readonly read: (path: string) => string; readonly personSid: string; readonly machineSid: string | undefined } {
  const personSid = currentUserSid(koffiFolder)
  return { read: (path) => readOwnerAndDacl(koffiFolder, path), personSid, machineSid: machineSid(bindings(koffiFolder)) }
}

/**
 * Windows: no handle of this process is inherited by a child from now on but what Node passes it. Node starts every
 * child with handle inheritance on (libuv's CreateProcess), so a child started detached (the agent's supervisor) also
 * got every handle this process holds as inheritable: among them the pipe a Windows PowerShell gave this process for
 * its output (PowerShell 5.1 runs a program through pipes when its own output is redirected), which kept whoever reads
 * that pipe (a terminal's PowerShell reading setup.cmd's output, the extension's first run) waiting until the agent
 * stopped (seen on the VM: the standard handles alone were not enough). So every handle value is made not inheritable
 * (SetHandleInformation fails harmlessly on a value that is no handle); Node makes the handles it gives a child
 * inheritable itself when it starts one.
 * @returns how many handles were changed. @throws when koffi cannot be loaded.
 */
export function keepStdioFromChildren(koffiFolder: string): number {
  const entry = win32.join(koffiFolder, 'index.cjs')
  const koffi = createRequire(entry)(entry) as Koffi
  const kernel32 = koffi.load('kernel32.dll')
  const setHandleInformation = kernel32.func('__stdcall', 'SetHandleInformation', 'int', ['uintptr_t', 'uint32', 'uint32'])
  let changed = 0
  // Handle values are multiples of 4; a process of Fieldbook's holds a few hundred.
  for (let handle = 4; handle < 0x10000; handle += 4) {
    // HANDLE_FLAG_INHERIT (1), cleared.
    if ((setHandleInformation(handle, 1, 0) as number) !== 0) changed += 1
  }
  return changed
}
