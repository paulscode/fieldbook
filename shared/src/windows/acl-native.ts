// Windows' own calls for acl.ts, through koffi from Fieldbook's copy of dsh (as the runner loads it): a folder's DACL
// and label read and written as SDDL, and the SIDs of the sandbox accounts' group and of the person.
//
// Security reads and writes go through handles opened with FILE_OPEN_REPARSE_POINT (and, inside a project root, walked
// one component at a time via NtCreateFile with OBJ_DONT_REPARSE while holding parent folders without FILE_SHARE_DELETE)
// and verified by final path and object identity (volume serial + NTFS file ID). Writes go through SetSecurityInfo on
// the reopened verified handle, which carries what is inheritable to everything in a folder (and the label with it:
// icacls does not, on what exists already). On a big folder that takes seconds (W1: 2.6 s for 25,000 files), so it runs
// on koffi's own thread (`.async`), never on the supervisor's. Single-object ownership changes use NtSetSecurityObject
// on the verified handle (nothing carried down).
import { createRequire } from 'node:module'
import { win32 } from 'node:path'
import type { AclBackend, AclTarget } from './acl.ts'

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
const ERROR_FILE_NOT_FOUND = 2
const ERROR_ACCESS_DENIED = 5

const FILE_TRAVERSE = 0x20
const FILE_READ_ATTRIBUTES = 0x80
const READ_CONTROL = 0x20000
const WRITE_DAC = 0x40000
const WRITE_OWNER = 0x80000
const SYNCHRONIZE = 0x100000
const FILE_SHARE_READ = 0x1
const FILE_SHARE_WRITE = 0x2
const FILE_SHARE_DELETE = 0x4
const FILE_OPEN = 1
const FILE_DIRECTORY_FILE = 0x1
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const FILE_OPEN_REPARSE_POINT = 0x200000
const OBJ_CASE_INSENSITIVE = 0x40
const OBJ_DONT_REPARSE = 0x1000
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
/** A reparse tag naming another file or folder (a link, a junction, WSL's link): IsReparseTagNameSurrogate. */
const NAME_SURROGATE = 0x20000000

const FileInternalInformation = 6
const FileAttributeTagInformation = 35
const FileFsVolumeInformation = 1

const STATUS_SUCCESS = 0
const STATUS_BUFFER_OVERFLOW = 0x80000005
const STATUS_STOPPED_ON_SYMLINK = 0x8000002d
const STATUS_INVALID_PARAMETER = 0xc000000d
const STATUS_OBJECT_NAME_INVALID = 0xc0000033
const STATUS_DELETE_PENDING = 0xc0000056
const STATUS_REPARSE_POINT_ENCOUNTERED = 0xc000050b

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
  address(value: unknown): bigint
}

interface Native {
  readonly koffi: Koffi
  readonly GetLastError: KoffiFunction
  readonly LocalFree: KoffiFunction
  readonly CloseHandle: KoffiFunction
  readonly GetCurrentProcess: KoffiFunction
  readonly GetComputerNameW: KoffiFunction
  readonly GetFinalPathNameByHandleW: KoffiFunction
  readonly OpenProcessToken: KoffiFunction
  readonly GetTokenInformation: KoffiFunction
  readonly LookupAccountNameW: KoffiFunction
  readonly ConvertSidToStringSidW: KoffiFunction
  readonly GetSecurityInfo: KoffiFunction
  readonly SetSecurityInfo: KoffiFunction
  readonly ConvertSecurityDescriptorToStringSecurityDescriptorW: KoffiFunction
  readonly ConvertStringSecurityDescriptorToSecurityDescriptorW: KoffiFunction
  readonly GetSecurityDescriptorDacl: KoffiFunction
  readonly GetSecurityDescriptorSacl: KoffiFunction
  readonly NtCreateFile: KoffiFunction
  readonly NtClose: KoffiFunction
  readonly NtQueryInformationFile: KoffiFunction
  readonly NtQueryVolumeInformationFile: KoffiFunction
  readonly NtSetSecurityObject: KoffiFunction
  readonly RtlNtStatusToDosError: KoffiFunction
  readonly dontReparse: number
}

const loaded = new Map<string, Native>()

/** The NT name of an absolute path of a drive, share, or `\\?\` extended path. */
function ntPath(path: string): string {
  if (path.startsWith('\\\\?\\')) return `\\??\\${path.slice(4)}`
  if (/^[A-Za-z]:\\/.test(path)) return `\\??\\${path}`
  if (/^\\\\[^\\?.]/.test(path)) return `\\??\\UNC\\${path.slice(2)}`
  throw new Error(`${path} is not an absolute Windows path`)
}

/** A path as GetFinalPathNameByHandleW gives it (`\\?\C:\...`, `\\?\UNC\server\...`), in DOS form. */
function dosPath(final: string): string {
  if (final.startsWith('\\\\?\\UNC\\')) return `\\\\${final.slice(8)}`
  if (final.startsWith('\\\\?\\')) return final.slice(4)
  return final
}

/** Normalize a Windows path for comparison: DOS form, backslashes, no trailing backslash except drive root. */
function normalizeWinPath(path: string): string {
  const plain = dosPath(path)
  const normalized = win32.normalize(plain.replace(/\//g, '\\'))
  return normalized.replace(/(?<=.{3})\\+$/, '')
}

function joinWinPath(base: string, segments: readonly string[]): string {
  let out = normalizeWinPath(base)
  for (const segment of segments) out = out.endsWith('\\') ? `${out}${segment}` : `${out}\\${segment}`
  return out
}

function hasBadNameChars(name: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\0-\x1f<>:"/\\|?*]/.test(name)
}

/**
 * Relative path segments from `root` to `target`, refusing escapes outside `root` or invalid NTFS names (including
 * alternate data streams containing `:`).
 */
export function relativeWinSegments(root: string, target: string): string[] {
  if (dosPath(target).replace(/\//g, '\\').split('\\').includes('..')) {
    throw new Error(`${target} contains "..": Fieldbook does not change permissions through it`)
  }
  const normRoot = normalizeWinPath(root)
  const normTarget = normalizeWinPath(target)
  if (!win32.isAbsolute(normRoot) || !win32.isAbsolute(normTarget)) throw new Error(`${target} is not an absolute path inside ${root}`)
  if (normTarget.toLowerCase() === normRoot.toLowerCase()) return []
  const prefix = normRoot.endsWith('\\') ? normRoot : `${normRoot}\\`
  if (!normTarget.toLowerCase().startsWith(prefix.toLowerCase())) throw new Error(`${target} is outside ${root}: Fieldbook does not change permissions there`)
  const segments = normTarget.slice(prefix.length).split('\\')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || hasBadNameChars(segment)) {
      throw new Error(`${target} has an invalid path segment "${segment}": Fieldbook does not change permissions there`)
    }
  }
  return segments
}

/** Invoke NtCreateFile on a single buffer containing OBJECT_ATTRIBUTES + UNICODE_STRING + name. */
function ntCreate(native: Native, root: bigint | undefined, name: string, access: number, share: number, options: number, objAttributes: number): bigint | number {
  const bytes = Buffer.byteLength(name, 'utf16le')
  if (bytes > 0xfffe) return STATUS_OBJECT_NAME_INVALID
  const attributes = Buffer.alloc(64 + Math.max(bytes, 2))
  if (bytes > 0) attributes.write(name, 64, 'utf16le')
  const base = native.koffi.address(attributes)
  attributes.writeUInt16LE(bytes, 48)
  attributes.writeUInt16LE(bytes, 50)
  attributes.writeBigUInt64LE(base + 64n, 56)
  attributes.writeUInt32LE(48, 0)
  attributes.writeBigUInt64LE(root ?? 0n, 8)
  attributes.writeBigUInt64LE(base + 48n, 16)
  attributes.writeUInt32LE(objAttributes, 24)
  const out = Buffer.alloc(8)
  const io = Buffer.alloc(16)
  const status = (native.NtCreateFile(out, access >>> 0, attributes, io, null, FILE_ATTRIBUTE_NORMAL, share, FILE_OPEN, (options | FILE_SYNCHRONOUS_IO_NONALERT) >>> 0, null, 0) as number) >>> 0
  return status === STATUS_SUCCESS ? out.readBigUInt64LE(0) : status
}

/** The bindings, made once per koffi folder. @throws when koffi cannot be loaded from there. */
function bindings(koffiFolder: string): Native {
  const known = loaded.get(koffiFolder)
  if (known !== undefined) return known
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error(`no Windows handle layout for ${process.arch}`)
  // A require of its own, rooted in koffi's folder: this module is bundled into both ESM and CommonJS programs.
  const entry = win32.join(koffiFolder, 'index.cjs')
  const koffi = createRequire(entry)(entry) as Koffi
  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const ntdll = koffi.load('ntdll.dll')
  const fn = (library: ReturnType<Koffi['load']>, name: string, result: string, args: string[]): KoffiFunction => library.func('__stdcall', name, result, args)
  const P = 'void *'
  const U = 'uint32'
  const I = 'int'
  const S = 'str16'
  const baseNative: Omit<Native, 'dontReparse'> = {
    koffi,
    GetLastError: fn(kernel32, 'GetLastError', U, []),
    LocalFree: fn(kernel32, 'LocalFree', P, [P]),
    CloseHandle: fn(kernel32, 'CloseHandle', I, [P]),
    GetCurrentProcess: fn(kernel32, 'GetCurrentProcess', P, []),
    GetComputerNameW: fn(kernel32, 'GetComputerNameW', I, [P, P]),
    GetFinalPathNameByHandleW: fn(kernel32, 'GetFinalPathNameByHandleW', U, [P, P, U, U]),
    OpenProcessToken: fn(advapi32, 'OpenProcessToken', I, [P, U, P]),
    GetTokenInformation: fn(advapi32, 'GetTokenInformation', I, [P, I, P, U, P]),
    LookupAccountNameW: fn(advapi32, 'LookupAccountNameW', I, [S, S, P, P, P, P, P]),
    ConvertSidToStringSidW: fn(advapi32, 'ConvertSidToStringSidW', I, [P, P]),
    GetSecurityInfo: fn(advapi32, 'GetSecurityInfo', U, [P, I, U, P, P, P, P, P]),
    SetSecurityInfo: fn(advapi32, 'SetSecurityInfo', U, [P, I, U, P, P, P, P]),
    ConvertSecurityDescriptorToStringSecurityDescriptorW: fn(advapi32, 'ConvertSecurityDescriptorToStringSecurityDescriptorW', I, [P, U, U, P, P]),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: fn(advapi32, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', I, [S, U, P, P]),
    GetSecurityDescriptorDacl: fn(advapi32, 'GetSecurityDescriptorDacl', I, [P, P, P, P]),
    GetSecurityDescriptorSacl: fn(advapi32, 'GetSecurityDescriptorSacl', I, [P, P, P, P]),
    NtCreateFile: fn(ntdll, 'NtCreateFile', U, [P, U, P, P, P, U, U, U, U, P, U]),
    NtClose: fn(ntdll, 'NtClose', U, [P]),
    NtQueryInformationFile: fn(ntdll, 'NtQueryInformationFile', U, [P, P, P, U, U]),
    NtQueryVolumeInformationFile: fn(ntdll, 'NtQueryVolumeInformationFile', U, [P, P, P, U, U]),
    NtSetSecurityObject: fn(ntdll, 'NtSetSecurityObject', U, [P, U, P]),
    RtlNtStatusToDosError: fn(ntdll, 'RtlNtStatusToDosError', U, [U]),
  }
  // Probe whether this Windows supports OBJ_DONT_REPARSE (Win10 1709+ does); one name at a time with
  // FILE_OPEN_REPARSE_POINT and tag/path verification never follows links either way.
  let dontReparse = OBJ_DONT_REPARSE
  const tempNative: Native = { ...baseNative, dontReparse }
  const system = process.env['SystemRoot'] ?? 'C:\\Windows'
  const root = ntCreate(tempNative, undefined, ntPath(system), FILE_TRAVERSE | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_DIRECTORY_FILE, OBJ_CASE_INSENSITIVE)
  if (typeof root === 'bigint') {
    const probe = ntCreate(tempNative, root, 'System32', FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE)
    if (probe === STATUS_INVALID_PARAMETER) dontReparse = 0
    if (typeof probe === 'bigint') tempNative.NtClose(probe)
    tempNative.NtClose(root)
  }
  const native: Native = { ...baseNative, dontReparse }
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

function ntToDos(native: Native, status: number): number {
  if (status === STATUS_DELETE_PENDING) return ERROR_FILE_NOT_FOUND
  return (native.RtlNtStatusToDosError(status >>> 0) as number) >>> 0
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

/** An object's volume serial number and NTFS file ID, read from an open handle. */
export interface ObjectIdentity {
  readonly volume: number
  readonly fileId: bigint
}

/** Attributes and reparse tag read from an open handle (FileAttributeTagInformation). */
export interface ReparseInfo {
  readonly attributes: number
  readonly tag: number
}

/**
 * Low-level handle-relative file and security operations (Windows' NT/advapi32 calls, or a deterministic stand-in in
 * tests).
 */
export interface HandleSecurityOps<H = bigint> {
  openAbsolute(path: string, access: number, share: number, options: number): H | number
  openRelative(parent: H, name: string, access: number, share: number, options: number): H | number | 'link'
  reopen(handle: H, access: number, share: number): H | number
  tag(handle: H): ReparseInfo
  identity(handle: H): ObjectIdentity
  finalPath(handle: H): string | undefined
  readSecurity(handle: H): Promise<string>
  readOwner(handle: H): Promise<string>
  writeSecurity(handle: H, info: number, sddl: string): Promise<number>
  writeOwner(handle: H, sid: string): Promise<number>
  close(handle: H): void
}

function isLink(found: ReparseInfo): boolean {
  return (found.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 && (found.tag & NAME_SURROGATE) !== 0
}

function sameIdentity(a: ObjectIdentity, b: ObjectIdentity): boolean {
  return a.volume === b.volume && a.fileId === b.fileId
}

function linkError(path: string): Error {
  return new Error(`${path} is a link now: Fieldbook does not change permissions through it`)
}

/**
 * Build an AclBackend over handle-relative security operations: every target is opened with FILE_OPEN_REPARSE_POINT
 * (walked one component at a time from `root` with OBJ_DONT_REPARSE when anchored), held without FILE_SHARE_DELETE so
 * it and its parents cannot be swapped while open, verified by reparse tag, final path, and object identity, and
 * modified strictly through handles reopened to that same object.
 */
export function handleAclBackend<H>(ops: HandleSecurityOps<H>): AclBackend {
  const SHARE_PIN = FILE_SHARE_READ | FILE_SHARE_WRITE
  const READ_ACCESS = READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE
  const DIR_ACCESS = FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE

  const openTarget = (path: string, root?: string): AclTarget => {
    const held: H[] = []
    const closeAll = (): void => {
      while (held.length > 0) ops.close(held.pop() as H)
    }
    try {
      let targetHandle: H
      if (root !== undefined) {
        const segments = relativeWinSegments(root, path)
        if (segments.length === 0) {
          const opened = ops.openAbsolute(root, READ_ACCESS, SHARE_PIN, FILE_OPEN_REPARSE_POINT)
          if (typeof opened === 'number') throw new WindowsCallError(`NtCreateFile (${root})`, opened)
          held.push(opened)
          if (isLink(ops.tag(opened))) throw linkError(root)
          if (ops.finalPath(opened) === undefined) throw new Error(`${root}: could not verify the opened object's path`)
          targetHandle = opened
        } else {
          const rootHandle = ops.openAbsolute(root, DIR_ACCESS, SHARE_PIN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT)
          if (typeof rootHandle === 'number') throw new WindowsCallError(`NtCreateFile (${root})`, rootHandle)
          held.push(rootHandle)
          if (isLink(ops.tag(rootHandle))) throw linkError(root)
          const rootFinal = ops.finalPath(rootHandle)
          if (rootFinal === undefined) throw new Error(`${root}: could not verify the opened object's path`)
          let parent = rootHandle
          for (let index = 0; index < segments.length - 1; index += 1) {
            const segment = segments[index] as string
            const next = ops.openRelative(parent, segment, DIR_ACCESS, SHARE_PIN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT)
            if (next === 'link') throw linkError(path)
            if (typeof next === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, next)
            held.push(next)
            if (isLink(ops.tag(next))) throw linkError(path)
            parent = next
          }
          const leaf = segments[segments.length - 1] as string
          const leafHandle = ops.openRelative(parent, leaf, READ_ACCESS, SHARE_PIN, FILE_OPEN_REPARSE_POINT)
          if (leafHandle === 'link') throw linkError(path)
          if (typeof leafHandle === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, leafHandle)
          held.push(leafHandle)
          if (isLink(ops.tag(leafHandle))) throw linkError(path)
          const leafFinal = ops.finalPath(leafHandle)
          const expectedFinal = joinWinPath(rootFinal, segments)
          if (leafFinal === undefined || normalizeWinPath(leafFinal).toLowerCase() !== normalizeWinPath(expectedFinal).toLowerCase()) {
            throw new Error(`${path} resolved to ${leafFinal ?? 'an unknown path'} instead of ${expectedFinal}: Fieldbook does not change permissions there`)
          }
          targetHandle = leafHandle
        }
      } else {
        const opened = ops.openAbsolute(path, READ_ACCESS, SHARE_PIN, FILE_OPEN_REPARSE_POINT)
        if (typeof opened === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, opened)
        held.push(opened)
        if (isLink(ops.tag(opened))) throw linkError(path)
        targetHandle = opened
      }

      const identity = ops.identity(targetHandle)
      let closed = false

      const reopenVerified = (access: number): H | number => {
        if (closed) throw new Error(`${path}: handle is already closed`)
        const reopened = ops.reopen(targetHandle, access, SHARE_PIN)
        if (typeof reopened === 'number') return reopened
        try {
          if (isLink(ops.tag(reopened))) throw linkError(path)
          if (!sameIdentity(ops.identity(reopened), identity)) throw new Error(`${path} changed object identity while permissions were being updated`)
          return reopened
        } catch (error) {
          ops.close(reopened)
          throw error
        }
      }

      return {
        read: () => ops.readSecurity(targetHandle),
        owner: () => ops.readOwner(targetHandle),
        async setOwner(sid) {
          const handle = reopenVerified(WRITE_OWNER | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
          if (typeof handle === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, handle)
          try {
            const status = await ops.writeOwner(handle, sid)
            if (status !== 0) throw new WindowsCallError(`NtSetSecurityObject (${path})`, status)
          } finally {
            ops.close(handle)
          }
        },
        async write(change) {
          const parts: { info: number; text: string }[] = []
          if (change.dacl !== undefined) parts.push({ info: DACL_SECURITY_INFORMATION | (/^D:[A-Z]*P/.test(change.dacl) ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION), text: change.dacl })
          if (change.label !== undefined) parts.push({ info: LABEL_SECURITY_INFORMATION, text: change.label })
          if (parts.length === 0) return
          const apply = async (each: readonly { info: number; text: string }[]): Promise<number> => {
            let info = 0
            for (const part of each) info |= part.info
            let access = READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE
            if ((info & DACL_SECURITY_INFORMATION) !== 0) access |= WRITE_DAC
            if ((info & LABEL_SECURITY_INFORMATION) !== 0) access |= WRITE_OWNER
            const handle = reopenVerified(access)
            if (typeof handle === 'number') return handle
            try {
              return await ops.writeSecurity(handle, info >>> 0, each.map((part) => part.text).join(''))
            } finally {
              ops.close(handle)
            }
          }
          let status = await apply(parts)
          // Setting a label needs WRITE_OWNER, which a person who owns a folder outside their profile may have only from
          // the entry this same change adds for them: the DACL first, then the label, on the same verified handle.
          if (status === ERROR_ACCESS_DENIED && parts.length === 2) {
            status = await apply([parts[0] as { info: number; text: string }])
            if (status === 0) status = await apply([parts[1] as { info: number; text: string }])
          }
          if (status !== 0) throw new WindowsCallError(`SetSecurityInfo (${path})`, status)
        },
        close() {
          if (closed) return
          closed = true
          closeAll()
        },
      }
    } catch (error) {
      closeAll()
      throw error
    }
  }

  const withOpened = async <T>(path: string, body: (target: AclTarget) => Promise<T>): Promise<T> => {
    const target = openTarget(path)
    try {
      return await body(target)
    } finally {
      target.close()
    }
  }

  return {
    open: async (path, options) => openTarget(path, options?.root),
    read: (path) => withOpened(path, (target) => target.read()),
    owner: (path) => withOpened(path, (target) => (target.owner as () => Promise<string>)()),
    setOwner: (path, sid) => withOpened(path, (target) => (target.setOwner as (ownerSid: string) => Promise<void>)(sid)),
    write: (path, change) => withOpened(path, (target) => target.write(change)),
  }
}

function windowsSecurityOps(native: Native, koffiFolder: string): HandleSecurityOps<bigint> {
  const queryInfo = (handle: bigint, size: number, kind: number, what: string): Buffer => {
    const out = Buffer.alloc(size)
    const io = Buffer.alloc(16)
    const status = (native.NtQueryInformationFile(handle, io, out, size, kind) as number) >>> 0
    if (status !== STATUS_SUCCESS) throw new WindowsCallError(`NtQueryInformationFile (${what})`, ntToDos(native, status))
    return out
  }

  return {
    openAbsolute(path, access, share, options) {
      const result = ntCreate(native, undefined, ntPath(path), access, share, options, OBJ_CASE_INSENSITIVE)
      return typeof result === 'bigint' ? result : ntToDos(native, result)
    },
    openRelative(parent, name, access, share, options) {
      const result = ntCreate(native, parent, name, access, share, options, OBJ_CASE_INSENSITIVE | native.dontReparse)
      if (typeof result === 'bigint') return result
      if (result === STATUS_REPARSE_POINT_ENCOUNTERED || result === STATUS_STOPPED_ON_SYMLINK) return 'link'
      return ntToDos(native, result)
    },
    reopen(handle, access, share) {
      const result = ntCreate(native, handle, '', access, share, FILE_OPEN_REPARSE_POINT, OBJ_CASE_INSENSITIVE)
      return typeof result === 'bigint' ? result : ntToDos(native, result)
    },
    tag(handle) {
      const out = queryInfo(handle, 8, FileAttributeTagInformation, 'attributes')
      return { attributes: out.readUInt32LE(0), tag: out.readUInt32LE(4) }
    },
    identity(handle) {
      const fileId = queryInfo(handle, 8, FileInternalInformation, 'file ID').readBigUInt64LE(0)
      const volume = Buffer.alloc(128)
      const io = Buffer.alloc(16)
      const status = (native.NtQueryVolumeInformationFile(handle, io, volume, volume.length, FileFsVolumeInformation) as number) >>> 0
      if (status !== STATUS_SUCCESS && status !== STATUS_BUFFER_OVERFLOW) {
        throw new WindowsCallError('NtQueryVolumeInformationFile', ntToDos(native, status))
      }
      return { volume: volume.readUInt32LE(8), fileId }
    },
    finalPath(handle) {
      let size = 1024
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const out = Buffer.alloc(size * 2)
        const length = native.GetFinalPathNameByHandleW(handle, out, size, 0) as number
        if (length === 0) return undefined
        if (length < size) return dosPath(out.subarray(0, length * 2).toString('utf16le'))
        size = length + 1
      }
      return undefined
    },
    async readSecurity(handle) {
      const descriptor = Buffer.alloc(8)
      const info = DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION
      const status = (await callAsync(native.GetSecurityInfo, [handle, SE_FILE_OBJECT, info, null, null, null, null, descriptor])) as number
      if (status !== 0) throw new WindowsCallError('GetSecurityInfo', status)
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
    },
    async readOwner(handle) {
      const owner = Buffer.alloc(8)
      const descriptor = Buffer.alloc(8)
      const status = (await callAsync(native.GetSecurityInfo, [handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, owner, null, null, null, descriptor])) as number
      if (status !== 0) throw new WindowsCallError('GetSecurityInfo', status)
      try {
        return sidText(native, pointerAt(owner))
      } finally {
        native.LocalFree(pointerAt(descriptor))
      }
    },
    async writeSecurity(handle, info, sddl) {
      const out = Buffer.alloc(8)
      check(native, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', native.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, out, null))
      const descriptor = pointerAt(out)
      try {
        const present = Buffer.alloc(4)
        const defaulted = Buffer.alloc(4)
        const dacl = Buffer.alloc(8)
        const sacl = Buffer.alloc(8)
        if ((info & DACL_SECURITY_INFORMATION) !== 0) check(native, 'GetSecurityDescriptorDacl', native.GetSecurityDescriptorDacl(descriptor, present, dacl, defaulted))
        if ((info & LABEL_SECURITY_INFORMATION) !== 0) check(native, 'GetSecurityDescriptorSacl', native.GetSecurityDescriptorSacl(descriptor, present, sacl, defaulted))
        return (await callAsync(native.SetSecurityInfo, [handle, SE_FILE_OBJECT, info >>> 0, null, null, (info & DACL_SECURITY_INFORMATION) !== 0 ? pointerAt(dacl) : null, (info & LABEL_SECURITY_INFORMATION) !== 0 ? pointerAt(sacl) : null])) as number
      } finally {
        native.LocalFree(descriptor)
      }
    },
    async writeOwner(handle, sid) {
      const out = Buffer.alloc(8)
      check(native, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', native.ConvertStringSecurityDescriptorToSecurityDescriptorW(`O:${sid}`, SDDL_REVISION_1, out, null))
      const descriptor = pointerAt(out)
      try {
        const status = ((await callAsync(native.NtSetSecurityObject, [handle, OWNER_SECURITY_INFORMATION, descriptor])) as number) >>> 0
        return status === STATUS_SUCCESS ? 0 : ntToDos(native, status)
      } finally {
        native.LocalFree(descriptor)
      }
    },
    close(handle) {
      native.NtClose(handle)
    },
  }
}

/** Read and write permissions through Windows' handle-relative API: acl.ts's backend on Windows. */
export function nativeAclBackend(koffiFolder: string): AclBackend {
  return handleAclBackend(windowsSecurityOps(bindings(koffiFolder), koffiFolder))
}

/**
 * A path's owner and DACL as SDDL (`O:…D:…`), read at once on this thread: for the check of who may reach one of
 * Fieldbook's own files (file-access.ts), a quick call on a single file. Opens with FILE_OPEN_REPARSE_POINT and reads
 * through GetSecurityInfo so a link's own security is read, never its target's.
 * @throws when it cannot be read.
 */
export function readOwnerAndDacl(koffiFolder: string, path: string): string {
  const native = bindings(koffiFolder)
  const resolved = win32.resolve(path)
  const handle = ntCreate(native, undefined, ntPath(resolved), READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN_REPARSE_POINT, OBJ_CASE_INSENSITIVE)
  if (typeof handle === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, ntToDos(native, handle))
  try {
    const descriptor = Buffer.alloc(8)
    const info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
    const status = native.GetSecurityInfo(handle, SE_FILE_OBJECT, info, null, null, null, null, descriptor) as number
    if (status !== 0) throw new WindowsCallError(`GetSecurityInfo (${path})`, status)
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
  } finally {
    native.NtClose(handle)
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
