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
import type { AclBackend, AclTarget, LinkAction, LinkOutcome, NameLook } from './acl.ts'
import { ARRIVALS_PER_MINUTE, changedUnderProtected, classifyChanges, GUARDED_ARRIVALS_PER_MINUTE, inheritsHere, insideFolder, LOOKUPS_PER_MINUTE, RELOOK_MS, RelookWatch, goneForGood, inDeletedArea, wantedWhileDue } from './move-watch.ts'
import type { Expected } from './move-watch.ts'
import type { DrainRelooks, Arrival, Existence, NameChange } from './move-watch.ts'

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
const ERROR_SHARING_VIOLATION = 32
const ERROR_NOT_SUPPORTED = 50
const ERROR_MORE_DATA = 234
/** The most names of one file read (FindFirstFileNameW/FindNextFileNameW). */
const MAX_NAMES = 4096
/** How long an open refused for sharing (another program holds the path open, not sharing it) is tried again. */
const SHARING_RETRIES = 10
const SHARING_RETRY_MS = 50

const FILE_READ_ATTRIBUTES = 0x80
const DELETE = 0x10000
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
const FILE_OPEN_BY_FILE_ID = 0x2000
const OBJ_CASE_INSENSITIVE = 0x40
const OBJ_DONT_REPARSE = 0x1000
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
/** A reparse tag naming another file or folder (a link, a junction, WSL's link): IsReparseTagNameSurrogate. */
const NAME_SURROGATE = 0x20000000

const FileInternalInformation = 6
const FileRenameInformation = 10
const FileDispositionInformation = 13
const FileDispositionInformationEx = 64
const FileRenameInformationEx = 65
const FILE_RENAME_POSIX_SEMANTICS = 0x2
const FILE_RENAME_IGNORE_READONLY_ATTRIBUTE = 0x40
const FILE_DISPOSITION_DELETE = 0x1
const FILE_DISPOSITION_POSIX_SEMANTICS = 0x2
const FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE = 0x10
const STATUS_INVALID_INFO_CLASS = 0xc0000003
const STATUS_NOT_SUPPORTED = 0xc00000bb
const STATUS_NOT_IMPLEMENTED = 0xc0000002

/** A class of NtSetInformationFile that this Windows (or this file system) does not have: the older one is tried. */
function unsupportedClass(status: number): boolean {
  return status === STATUS_INVALID_PARAMETER || status === STATUS_INVALID_INFO_CLASS || status === STATUS_NOT_SUPPORTED || status === STATUS_NOT_IMPLEMENTED
}
const FileAttributeTagInformation = 35
const FileFsVolumeInformation = 1
const FileFsAttributeInformation = 5

const STATUS_SUCCESS = 0
const STATUS_BUFFER_OVERFLOW = 0x80000005
const STATUS_STOPPED_ON_SYMLINK = 0x8000002d
const STATUS_INVALID_PARAMETER = 0xc000000d
const STATUS_OBJECT_NAME_INVALID = 0xc0000033
const STATUS_DELETE_PENDING = 0xc0000056
const STATUS_OBJECT_NAME_NOT_FOUND = 0xc0000034
const STATUS_FILE_DELETED = 0xc0000123
const STATUS_NOT_FOUND = 0xc0000225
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
  readonly ConvertStringSidToSidW: KoffiFunction
  readonly LookupAccountSidW: KoffiFunction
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
  readonly NtSetInformationFile: KoffiFunction
  readonly RtlNtStatusToDosError: KoffiFunction
  readonly FindFirstFileNameW: KoffiFunction
  readonly FindNextFileNameW: KoffiFunction
  readonly FindClose: KoffiFunction
  readonly GetVolumePathNameW: KoffiFunction
  readonly CreateFileW: KoffiFunction
  readonly ReadDirectoryChangesExW: KoffiFunction
  readonly OpenFileById: KoffiFunction
  readonly GetOverlappedResult: KoffiFunction
  readonly CancelIoEx: KoffiFunction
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

/** The file system of the volume a handle is on (FileFsAttributeInformation: `NTFS`, `ReFS`, …); '' where unknown. */
function fileSystemName(native: Native, handle: bigint): string {
  const out = Buffer.alloc(12 + 2 * 64)
  const io = Buffer.alloc(16)
  const status = (native.NtQueryVolumeInformationFile(handle, io, out, out.length, FileFsAttributeInformation) as number) >>> 0
  if (status !== STATUS_SUCCESS && status !== STATUS_BUFFER_OVERFLOW) return ''
  const length = Math.min(out.readUInt32LE(8), out.length - 12)
  return out.toString('utf16le', 12, 12 + length)
}

/** NtCreateFile by file ID (an 8-byte name) relative to a volume's root: the handle, or the NTSTATUS. */
function ntCreateById(native: Native, root: bigint, id: Buffer): bigint | number {
  const attributes = Buffer.alloc(64 + id.length)
  id.copy(attributes, 64)
  const base = native.koffi.address(attributes)
  attributes.writeUInt16LE(id.length, 48)
  attributes.writeUInt16LE(id.length, 50)
  attributes.writeBigUInt64LE(base + 64n, 56)
  attributes.writeUInt32LE(48, 0)
  attributes.writeBigUInt64LE(root, 8)
  attributes.writeBigUInt64LE(base + 48n, 16)
  attributes.writeUInt32LE(0, 24)
  const out = Buffer.alloc(8)
  const io = Buffer.alloc(16)
  const status = (native.NtCreateFile(out, (FILE_READ_ATTRIBUTES | SYNCHRONIZE) >>> 0, attributes, io, null, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, (FILE_OPEN_BY_FILE_ID | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT) >>> 0, null, 0) as number) >>> 0
  return status === STATUS_SUCCESS ? out.readBigUInt64LE(0) : status
}

/** The bindings, made once per koffi folder. @throws when koffi cannot be loaded from there. */
function bindings(koffiFolder: string): Native {
  const known = loaded.get(koffiFolder)
  if (known !== undefined) return known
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
    ConvertStringSidToSidW: fn(advapi32, 'ConvertStringSidToSidW', I, [S, P]),
    LookupAccountSidW: fn(advapi32, 'LookupAccountSidW', I, [P, P, P, P, P, P, P]),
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
    NtSetInformationFile: fn(ntdll, 'NtSetInformationFile', U, [P, P, P, U, U]),
    RtlNtStatusToDosError: fn(ntdll, 'RtlNtStatusToDosError', U, [U]),
    FindFirstFileNameW: fn(kernel32, 'FindFirstFileNameW', 'uintptr_t', [S, U, P, P]),
    FindNextFileNameW: fn(kernel32, 'FindNextFileNameW', I, ['uintptr_t', P, P]),
    FindClose: fn(kernel32, 'FindClose', I, ['uintptr_t']),
    GetVolumePathNameW: fn(kernel32, 'GetVolumePathNameW', I, [S, P, U]),
    CreateFileW: fn(kernel32, 'CreateFileW', 'uintptr_t', [S, U, U, P, U, U, P]),
    ReadDirectoryChangesExW: fn(kernel32, 'ReadDirectoryChangesExW', I, [P, P, U, I, U, P, P, P, I]),
    OpenFileById: fn(kernel32, 'OpenFileById', 'uintptr_t', [P, P, U, U, P, U]),
    GetOverlappedResult: fn(kernel32, 'GetOverlappedResult', I, [P, P, P, I]),
    CancelIoEx: fn(kernel32, 'CancelIoEx', I, [P, P]),
  }
  // Probe whether this Windows supports OBJ_DONT_REPARSE (Win10 1709+ does); one name at a time with
  // FILE_OPEN_REPARSE_POINT and tag/path verification never follows links either way.
  let dontReparse = OBJ_DONT_REPARSE
  const tempNative: Native = { ...baseNative, dontReparse }
  const system = process.env['SystemRoot'] ?? 'C:\\Windows'
  // Only where the handle structures' layout is known (64-bit): the SID helpers need none of it.
  const root = !hasHandleLayout() ? undefined : ntCreate(tempNative, undefined, ntPath(system), FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_DIRECTORY_FILE, OBJ_CASE_INSENSITIVE)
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

/** Whether this process's architecture is one whose handle structures (OBJECT_ATTRIBUTES, IO_STATUS_BLOCK) are laid out here. */
function hasHandleLayout(): boolean {
  return process.arch === 'x64' || process.arch === 'arm64'
}

function requireHandleLayout(): void {
  if (!hasHandleLayout()) throw new Error(`no Windows handle layout for ${process.arch}`)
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

/** LookupAccountSidW's answer for a SID that names no account or group (ERROR_NONE_MAPPED). */
const ERROR_NONE_MAPPED = 1332

/**
 * Whether a SID still names an account or a group on this computer (LookupAccountSidW). `false` only where Windows
 * says it names none (ERROR_NONE_MAPPED): any other failure is taken for "it may", so that a caller that leaves
 * something to a SID only once it is gone never does so on a guess.
 */
export function sidResolves(koffiFolder: string, sid: string): boolean {
  const native = bindings(koffiFolder)
  const out = Buffer.alloc(8)
  check(native, `ConvertStringSidToSidW (${sid})`, native.ConvertStringSidToSidW(sid, out))
  const pointer = pointerAt(out)
  try {
    const name = Buffer.alloc(512)
    const nameSize = Buffer.alloc(4)
    nameSize.writeUInt32LE(256, 0)
    const domain = Buffer.alloc(512)
    const domainSize = Buffer.alloc(4)
    domainSize.writeUInt32LE(256, 0)
    const use = Buffer.alloc(4)
    if (native.LookupAccountSidW(null, pointer, name, nameSize, domain, domainSize, use) !== 0) return true
    return (native.GetLastError() as number) !== ERROR_NONE_MAPPED
  } finally {
    native.LocalFree(pointer)
  }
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
  /** The handle's path, as GetFinalPathNameByHandleW gives it; or why it cannot be had (a Windows error), or undefined. */
  finalPath(handle: H): string | number | undefined
  readSecurity(handle: H): Promise<string>
  readOwner(handle: H): Promise<string>
  /**
   * The DACL and label (as readSecurity gives them) and the owner (as readOwner does), read in one call, on this
   * thread: for a walk through every object in a project (settleObjects), where two calls on koffi's thread cost each
   * object two thread hops. Where the backend has it.
   */
  readSecurityAndOwner?(handle: H): { readonly security: string; readonly owner: string }
  writeSecurity(handle: H, info: number, sddl: string): Promise<number>
  writeOwner(handle: H, sid: string): Promise<number>
  /**
   * Remove the open file, folder or link itself (FileDispositionInformationEx, POSIX semantics where the system has
   * them: the name goes at once): 0, or the Windows error. The handle must have DELETE.
   */
  dispose?(handle: H): number
  /** Rename the open object (DELETE) to `name` in the held folder `parent`, never over anything: 0, or the Windows error. */
  renameInto?(handle: H, parent: H, name: string): number
  /**
   * Whether a file is on a volume, by its ID (FILE_OPEN_BY_FILE_ID relative to the volume's root, whose serial must be
   * `volume`): 'unknown' where the volume is not there or not that one.
   */
  existsById?(near: string, volume: number, fileId: bigint): 'present' | 'gone' | 'unknown'
  /** Write a DACL and/or label exactly as given (NtSetSecurityObject: nothing worked out, nothing carried down). */
  writeExact?(handle: H, info: number, sddl: string): Promise<number>
  /**
   * Every name of the file at a path (its hard links), as absolute paths on its volume; [] where none can be read. With
   * `enough`, reading stops once it says the names so far will do.
   */
  names?(path: string, enough?: (names: readonly string[]) => boolean): string[]
  close(handle: H): void
}

function isLink(found: ReparseInfo): boolean {
  return (found.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 && (found.tag & NAME_SURROGATE) !== 0
}

function sameIdentity(a: ObjectIdentity, b: ObjectIdentity): boolean {
  return a.volume === b.volume && a.fileId === b.fileId
}

function linkError(path: string): Error {
  return Object.assign(new Error(`${path} is a link now: Fieldbook does not change permissions through it`), { link: true })
}

/** Why an opened object's path could not be checked, in words. */
function unverified(path: string, found: number | undefined): Error {
  return new Error(`${path}: could not verify the opened object's path (GetFinalPathNameByHandleW: ${found === undefined ? 'no path' : `Windows error ${String(found)}`})`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Build an AclBackend over handle-relative security operations: every target is opened with FILE_OPEN_REPARSE_POINT
 * (walked one component at a time from `root` with OBJ_DONT_REPARSE when anchored), held without FILE_SHARE_DELETE so
 * it and its parents cannot be swapped while open, verified by reparse tag, final path, and object identity, and
 * modified strictly through handles reopened to that same object.
 *
 * Folders are opened for FILE_READ_ATTRIBUTES alone (what the reparse-tag check reads; a relative open needs no
 * traverse right of the handle it is relative to); the target for READ_CONTROL (its security) and FILE_READ_ATTRIBUTES
 * (its tag). Holding them without FILE_SHARE_DELETE, an open fails with a sharing violation where another program holds
 * the path open for DELETE (a rename or delete under way): that is tried again for half a second, then said.
 */
export function handleAclBackend<H>(ops: HandleSecurityOps<H>): AclBackend {
  const SHARE_PIN = FILE_SHARE_READ | FILE_SHARE_WRITE
  const READ_ACCESS = READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE
  const DIR_ACCESS = FILE_READ_ATTRIBUTES | SYNCHRONIZE

  /** An open, tried again while it is refused for sharing. */
  const opening = async <T>(path: string, open: () => T | number): Promise<T | number> => {
    let result = open()
    for (let attempt = 0; result === ERROR_SHARING_VIOLATION && attempt < SHARING_RETRIES; attempt += 1) {
      await sleep(SHARING_RETRY_MS)
      result = open()
    }
    if (result === ERROR_SHARING_VIOLATION) {
      throw Object.assign(new Error(`${path} is held open by another program that does not share it (Windows error 32, a sharing violation, for ${String((SHARING_RETRIES * SHARING_RETRY_MS) / 1000)} s): Fieldbook changes its permissions the next time`), { code: ERROR_SHARING_VIOLATION })
    }
    return result
  }

  /** A folder of a walk, held open (relative to the one before it): `segment` as named in the path. */
  interface Held {
    readonly segment: string
    readonly handle: H
  }

  /**
   * A walk's root and the folders on the way to the last target, kept open between targets (a folder's files are
   * looked at one after another): only the part of the way that differs is opened again.
   */
  interface Walk {
    root: string
    rootHandle: H
    rootFinal: string
    chain: Held[]
  }

  const openRoot = async (root: string, held: H[]): Promise<{ handle: H; final: string }> => {
    const rootHandle = await opening(root, () => ops.openAbsolute(root, DIR_ACCESS, SHARE_PIN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT))
    if (typeof rootHandle === 'number') throw new WindowsCallError(`NtCreateFile (${root})`, rootHandle)
    held.push(rootHandle)
    if (isLink(ops.tag(rootHandle))) throw linkError(root)
    const rootFinal = ops.finalPath(rootHandle)
    if (typeof rootFinal !== 'string') throw unverified(root, rootFinal)
    return { handle: rootHandle, final: rootFinal }
  }

  const openFolder = async (parent: H, segment: string, path: string): Promise<H> => {
    const next = await opening(path, () => ops.openRelative(parent, segment, DIR_ACCESS, SHARE_PIN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT))
    if (next === 'link') throw linkError(path)
    if (typeof next === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, next)
    if (isLink(ops.tag(next))) {
      ops.close(next)
      throw linkError(path)
    }
    return next
  }

  const openTarget = async (path: string, root?: string, walk?: Walk, linkLeaf = false): Promise<AclTarget> => {
    const held: H[] = []
    const closeAll = (): void => {
      while (held.length > 0) ops.close(held.pop() as H)
    }
    try {
      let targetHandle: H
      if (root !== undefined) {
        const segments = relativeWinSegments(root, path)
        if (segments.length === 0) {
          const opened = await opening(root, () => ops.openAbsolute(root, READ_ACCESS, SHARE_PIN, FILE_OPEN_REPARSE_POINT))
          if (typeof opened === 'number') throw new WindowsCallError(`NtCreateFile (${root})`, opened)
          held.push(opened)
          if (isLink(ops.tag(opened))) throw linkError(root)
          const final = ops.finalPath(opened)
          if (typeof final !== 'string') throw unverified(root, final)
          targetHandle = opened
        } else {
          let parent: H
          let rootFinal: string
          if (walk !== undefined) {
            // The folders this target shares with the last one stay; the rest of the way is opened afresh.
            const folders = segments.slice(0, -1)
            let same = 0
            while (same < walk.chain.length && same < folders.length && (walk.chain[same] as Held).segment.toLowerCase() === (folders[same] as string).toLowerCase()) same += 1
            while (walk.chain.length > same) ops.close((walk.chain.pop() as Held).handle)
            parent = walk.chain.length === 0 ? walk.rootHandle : (walk.chain[walk.chain.length - 1] as Held).handle
            for (let index = same; index < folders.length; index += 1) {
              const segment = folders[index] as string
              parent = await openFolder(parent, segment, path)
              walk.chain.push({ segment, handle: parent })
            }
            rootFinal = walk.rootFinal
          } else {
            const opened = await openRoot(root, held)
            parent = opened.handle
            rootFinal = opened.final
            for (let index = 0; index < segments.length - 1; index += 1) {
              parent = await openFolder(parent, segments[index] as string, path)
              held.push(parent)
            }
          }
          const leaf = segments[segments.length - 1] as string
          const leafHandle = await opening(path, () => ops.openRelative(parent, leaf, READ_ACCESS, SHARE_PIN, FILE_OPEN_REPARSE_POINT))
          if (leafHandle === 'link') throw linkError(path)
          if (typeof leafHandle === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, leafHandle)
          held.push(leafHandle)
          // `linkLeaf`: a link the person made at a protected name is itself the target (its own DACL, never what it
          // leads to: the handle is the link's, opened with FILE_OPEN_REPARSE_POINT); every folder on the way is not one.
          if (isLink(ops.tag(leafHandle)) !== linkLeaf) throw linkLeaf ? Object.assign(new Error(`${path} is not a link now: Fieldbook leaves it to the folder's next look`), { notLink: true }) : linkError(path)
          const leafFinal = ops.finalPath(leafHandle)
          const expectedFinal = joinWinPath(rootFinal, segments)
          if (typeof leafFinal !== 'string') throw unverified(path, leafFinal)
          if (normalizeWinPath(leafFinal).toLowerCase() !== normalizeWinPath(expectedFinal).toLowerCase()) {
            throw new Error(`${path} resolved to ${leafFinal} instead of ${expectedFinal}: Fieldbook does not change permissions there`)
          }
          targetHandle = leafHandle
        }
      } else {
        const opened = await opening(path, () => ops.openAbsolute(path, READ_ACCESS, SHARE_PIN, FILE_OPEN_REPARSE_POINT))
        if (typeof opened === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, opened)
        held.push(opened)
        if (isLink(ops.tag(opened))) throw linkError(path)
        targetHandle = opened
      }

      const identity = ops.identity(targetHandle)
      let closed = false
      const open = (): void => {
        if (closed) throw new Error(`${path}: handle is already closed`)
      }

      const reopenVerified = async (access: number): Promise<H | number> => {
        open()
        const reopened = await opening(path, () => ops.reopen(targetHandle, access, SHARE_PIN))
        if (typeof reopened === 'number') return reopened
        try {
          if (isLink(ops.tag(reopened)) !== linkLeaf) throw linkError(path)
          if (!sameIdentity(ops.identity(reopened), identity)) throw new Error(`${path} changed object identity while permissions were being updated`)
          return reopened
        } catch (error) {
          ops.close(reopened)
          throw error
        }
      }

      return {
        identity: () => `${identity.volume.toString(16)}:${identity.fileId.toString(16)}`,
        read: async () => {
          open()
          return ops.readSecurity(targetHandle)
        },
        owner: async () => {
          open()
          return ops.readOwner(targetHandle)
        },
        readWithOwner:
          ops.readSecurityAndOwner === undefined
            ? undefined
            : async () => {
                open()
                return (ops.readSecurityAndOwner as NonNullable<HandleSecurityOps<H>['readSecurityAndOwner']>)(targetHandle)
              },
        async setOwner(sid) {
          const handle = await reopenVerified(WRITE_OWNER | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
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
            // READ_CONTROL: SetSecurityInfo reads the object's descriptor to work out what it inherits.
            let access = READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE
            if ((info & DACL_SECURITY_INFORMATION) !== 0) access |= WRITE_DAC
            if ((info & LABEL_SECURITY_INFORMATION) !== 0) access |= WRITE_OWNER
            const handle = await reopenVerified(access)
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
        writeExact: ops.writeExact === undefined ? undefined : async (change) => {
          let info = 0
          let text = ''
          if (change.dacl !== undefined) {
            info |= DACL_SECURITY_INFORMATION
            text += change.dacl
          }
          if (change.label !== undefined) {
            info |= LABEL_SECURITY_INFORMATION
            text += change.label
          }
          if (info === 0) return
          const handle = await reopenVerified(READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE | ((info & DACL_SECURITY_INFORMATION) !== 0 ? WRITE_DAC : 0) | ((info & LABEL_SECURITY_INFORMATION) !== 0 ? WRITE_OWNER : 0))
          if (typeof handle === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, handle)
          try {
            const status = await (ops.writeExact as NonNullable<HandleSecurityOps<H>['writeExact']>)(handle, info, text)
            if (status !== 0) throw new WindowsCallError(`NtSetSecurityObject (${path})`, status)
          } finally {
            ops.close(handle)
          }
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
    const target = await openTarget(path)
    try {
      return await body(target)
    } finally {
      target.close()
    }
  }

  /**
   * linkAt: the folders on the way held (openRoot, openFolder: never through a link, without sharing delete, so that the
   * name stays the name of the entry looked at), the entry opened itself (FILE_OPEN_REPARSE_POINT) for its attributes
   * and tag, then, where it is a link, opened again relative to that handle (the same object, checked by identity) for
   * DELETE, sharing everything, and its owner read where it can be. Removed or renamed through that handle.
   */
  const linkAt = async (path: string, root: string, decide: (found: NameLook) => LinkAction | Promise<LinkAction>): Promise<LinkOutcome> => {
    const held: H[] = []
    try {
      const segments = relativeWinSegments(root, path)
      if (segments.length === 0) throw new Error(`${path} is the folder itself`)
      const opened = await openRoot(root, held)
      let parent = opened.handle
      for (let index = 0; index < segments.length - 1; index += 1) {
        try {
          parent = await openFolder(parent, segments[index] as string, path)
        } catch (error) {
          const code = (error as { code?: unknown }).code
          if (code === ERROR_FILE_NOT_FOUND || code === ERROR_PATH_NOT_FOUND) return 'gone'
          throw error
        }
        held.push(parent)
      }
      const leaf = segments[segments.length - 1] as string
      const SHARE_ALL = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
      const look = ops.openRelative(parent, leaf, FILE_READ_ATTRIBUTES | SYNCHRONIZE, SHARE_ALL, FILE_OPEN_REPARSE_POINT)
      if (look === 'link') throw linkError(path)
      if (typeof look === 'number') {
        if (look === ERROR_FILE_NOT_FOUND || look === ERROR_PATH_NOT_FOUND) return 'gone'
        throw new WindowsCallError(`NtCreateFile (${path})`, look)
      }
      held.push(look)
      const final = ops.finalPath(look)
      if (typeof final !== 'string') throw unverified(path, final)
      if (normalizeWinPath(final).toLowerCase() !== normalizeWinPath(joinWinPath(opened.final, segments)).toLowerCase()) throw new Error(`${path} resolved to ${final}: Fieldbook does not touch it`)
      const info = ops.tag(look)
      const identity = ops.identity(look)
      const named = `${identity.volume.toString(16)}:${identity.fileId.toString(16)}`
      const directory = (info.attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0
      if (!isLink(info)) return { found: { link: false, directory, identity: named }, done: 'kept' }
      let owner: string | undefined
      const reading = ops.reopen(look, READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE, SHARE_ALL)
      if (typeof reading !== 'number') {
        try {
          if (sameIdentity(ops.identity(reading), identity)) owner = await ops.readOwner(reading).catch(() => undefined)
        } finally {
          ops.close(reading)
        }
      }
      const found: NameLook = { link: true, directory, owner, identity: named }
      const action = await decide(found)
      if (action === 'keep') return { found, done: 'kept' }
      const remover = await opening(path, () => ops.reopen(look, DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, SHARE_ALL))
      if (typeof remover === 'number') throw new WindowsCallError(`NtCreateFile (${path}, to remove the link)`, remover)
      try {
        if (!isLink(ops.tag(remover)) || !sameIdentity(ops.identity(remover), identity)) throw new Error(`${path} changed while it was looked at`)
        if (action === 'remove') {
          const status = ops.dispose?.(remover) ?? ERROR_NOT_SUPPORTED
          if (status !== 0) throw new WindowsCallError(`removing the link ${path}`, status)
          return { found, done: 'removed' }
        }
        const status = ops.renameInto?.(remover, parent, action.aside) ?? ERROR_NOT_SUPPORTED
        if (status !== 0) throw new WindowsCallError(`renaming the link ${path} to ${action.aside}`, status)
        return { found, done: 'aside' }
      } finally {
        ops.close(remover)
      }
    } finally {
      while (held.length > 0) ops.close(held.pop() as H)
    }
  }

  return {
    open: (path, options) => openTarget(path, options?.root, undefined, options?.link === true && options.root !== undefined),
    linkAt,
    async walk(root, body) {
      const held: H[] = []
      const chain: Held[] = []
      try {
        // Opened inside the try: a root that is a link, or cannot be verified, is closed again too.
        const opened = await openRoot(root, held)
        const walk: Walk = { root, rootHandle: opened.handle, rootFinal: opened.final, chain }
        return await body((path) => openTarget(path, root, walk))
      } finally {
        while (chain.length > 0) ops.close((chain.pop() as Held).handle)
        while (held.length > 0) ops.close(held.pop() as H)
      }
    },
    exists: ops.existsById === undefined ? undefined : async (identity, near) => {
      const match = /^([0-9a-f]+):([0-9a-f]+)$/.exec(identity)
      if (match === null) return 'unknown'
      return ops.existsById?.(near, Number.parseInt(match[1] as string, 16), BigInt(`0x${match[2] as string}`)) ?? 'unknown'
    },
    names: ops.names === undefined ? undefined : async (path, enough) => (ops.names as NonNullable<HandleSecurityOps<H>['names']>)(path, enough),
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
      const result = ntCreate(native, undefined, ntPath(path.replace(/\//g, '\\')), access, share, options, OBJ_CASE_INSENSITIVE)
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
        if (length === 0) return native.GetLastError() as number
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
    readSecurityAndOwner(handle) {
      // One GetSecurityInfo for all three, on this thread (a quick call on an open handle: no thread hop); the text is
      // made of the DACL and the label alone, as readSecurity's is, and the owner's SID read from the same descriptor.
      const owner = Buffer.alloc(8)
      const descriptor = Buffer.alloc(8)
      const info = DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION
      const status = native.GetSecurityInfo(handle, SE_FILE_OBJECT, info | OWNER_SECURITY_INFORMATION, owner, null, null, null, descriptor) as number
      if (status !== 0) throw new WindowsCallError('GetSecurityInfo', status)
      const pointer = pointerAt(descriptor)
      try {
        const text = Buffer.alloc(8)
        check(native, 'ConvertSecurityDescriptorToStringSecurityDescriptorW', native.ConvertSecurityDescriptorToStringSecurityDescriptorW(pointer, SDDL_REVISION_1, info, text, null))
        const textPointer = pointerAt(text)
        try {
          return { security: withAccountSids(native, koffiFolder, native.koffi.decode.string16(textPointer)), owner: sidText(native, pointerAt(owner)) }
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
    async writeExact(handle, info, sddl) {
      const out = Buffer.alloc(8)
      check(native, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', native.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, out, null))
      const descriptor = pointerAt(out)
      try {
        const status = ((await callAsync(native.NtSetSecurityObject, [handle, info >>> 0, descriptor])) as number) >>> 0
        return status === STATUS_SUCCESS ? 0 : ntToDos(native, status)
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
    dispose(handle) {
      const set = (data: Buffer, kind: number): number => (native.NtSetInformationFile(handle, Buffer.alloc(16), data, data.length, kind) as number) >>> 0
      const ex = Buffer.alloc(4)
      ex.writeUInt32LE(FILE_DISPOSITION_DELETE | FILE_DISPOSITION_POSIX_SEMANTICS | FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE, 0)
      let status = set(ex, FileDispositionInformationEx)
      if (unsupportedClass(status)) {
        const old = Buffer.alloc(8)
        old.writeUInt8(1, 0)
        status = set(old, FileDispositionInformation)
      }
      return status === STATUS_SUCCESS ? 0 : ntToDos(native, status)
    },
    renameInto(handle, parent, name) {
      const text = Buffer.from(name, 'utf16le')
      // FILE_RENAME_INFORMATION(_EX): flags (or ReplaceIfExists), the folder's handle, the name's length, the name.
      const info = Buffer.alloc(24 + text.length)
      info.writeUInt32LE(FILE_RENAME_POSIX_SEMANTICS | FILE_RENAME_IGNORE_READONLY_ATTRIBUTE, 0)
      info.writeBigUInt64LE(parent, 8)
      info.writeUInt32LE(text.length, 16)
      text.copy(info, 20)
      const set = (kind: number): number => (native.NtSetInformationFile(handle, Buffer.alloc(16), info, info.length, kind) as number) >>> 0
      let status = set(FileRenameInformationEx)
      if (unsupportedClass(status)) {
        info.writeUInt32LE(0, 0)
        status = set(FileRenameInformation)
      }
      return status === STATUS_SUCCESS ? 0 : ntToDos(native, status)
    },
    existsById(near, volume, fileId) {
      const mount = Buffer.alloc(2 * 1024)
      if ((native.GetVolumePathNameW(near.replace(/\//g, '\\'), mount, 1024) as number) === 0) return 'unknown'
      const root = mount.toString('utf16le').replace(/\0.*$/s, '')
      const rootHandle = ntCreate(native, undefined, ntPath(root), FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_DIRECTORY_FILE, OBJ_CASE_INSENSITIVE)
      if (typeof rootHandle !== 'bigint') return 'unknown'
      try {
        if (this.identity(rootHandle).volume !== volume) return 'unknown'
        // A file's 64-bit ID (FileInternalInformation) names one file for good only on NTFS (its sequence number in
        // it): on ReFS (a Dev Drive, where pnpm's store is advised) it is not to be relied on. Anything else: unknown.
        if (fileSystemName(native, rootHandle) !== 'NTFS') return 'unknown'
        const id = Buffer.alloc(8)
        id.writeBigUInt64LE(fileId, 0)
        const status = ntCreateById(native, rootHandle, id)
        if (typeof status === 'bigint') {
          native.NtClose(status)
          return 'present'
        }
        // No file of that ID (or of that ID's sequence: a record used again is another file).
        // (Delete pending: it may yet stay, if a handle to it is closed without the delete: unknown, below.)
        if (status === STATUS_INVALID_PARAMETER || status === STATUS_OBJECT_NAME_NOT_FOUND || status === STATUS_FILE_DELETED || status === STATUS_NOT_FOUND) return 'gone'
        if (status === STATUS_DELETE_PENDING) return 'unknown'
        // Refused, or anything else: it may well be there.
        return 'present'
      } finally {
        native.NtClose(rootHandle)
      }
    },
    names(path, enough) {
      const plain = path.replace(/\//g, '\\')
      // Names come relative to the volume's root (`\Users\…`): put on where that volume is mounted for this path (a
      // drive, a folder a volume is mounted in, or a share), as Windows says.
      const mount = Buffer.alloc(2 * 1024)
      if ((native.GetVolumePathNameW(plain, mount, 1024) as number) === 0) return []
      const volume = mount.toString('utf16le').replace(/\0.*$/s, '').replace(/\\+$/, '')
      const found: string[] = []
      const length = Buffer.alloc(4)
      let size = 1024
      let buffer = Buffer.alloc(size * 2)
      const take = (): void => {
        found.push(`${volume}${buffer.toString('utf16le', 0, Math.max(0, length.readUInt32LE(0) - 1) * 2)}`)
      }
      length.writeUInt32LE(size, 0)
      let search = BigInt(native.FindFirstFileNameW(plain, 0, length, buffer) as bigint | number)
      if (search === 0xffffffffffffffffn && (native.GetLastError() as number) === ERROR_MORE_DATA && length.readUInt32LE(0) + 1 > size) {
        // A name longer than the buffer: as long as Windows says it needs.
        size = length.readUInt32LE(0) + 1
        buffer = Buffer.alloc(size * 2)
        length.writeUInt32LE(size, 0)
        search = BigInt(native.FindFirstFileNameW(plain, 0, length, buffer) as bigint | number)
      }
      if (search === 0xffffffffffffffffn || search === 0n) return found
      try {
        take()
        // Every name (a pnpm store file may have hundreds, one per project and copy), MAX_NAMES at most, or until the
        // caller has enough. A name longer than the buffer grows it, a few times at most and only ever larger.
        for (let grown = 0; found.length < MAX_NAMES && enough?.(found) !== true; ) {
          length.writeUInt32LE(size, 0)
          if ((native.FindNextFileNameW(search, length, buffer) as number) !== 0) {
            take()
            continue
          }
          if ((native.GetLastError() as number) !== ERROR_MORE_DATA) break
          const needed = length.readUInt32LE(0) + 1
          if (needed <= size || grown >= 4) break
          grown += 1
          size = needed
          buffer = Buffer.alloc(size * 2)
        }
      } finally {
        native.FindClose(search)
      }
      return found
    },
    close(handle) {
      native.NtClose(handle)
    },
  }
}

/** Read and write permissions through Windows' handle-relative API: acl.ts's backend on Windows. */
export function nativeAclBackend(koffiFolder: string): AclBackend {
  requireHandleLayout()
  return handleAclBackend(windowsSecurityOps(bindings(koffiFolder), koffiFolder))
}

/**
 * A path's owner and DACL as SDDL (`O:…D:…`), read at once on this thread: for the check of who may reach one of
 * Fieldbook's own files (file-access.ts), a quick call on a single file. Opens with FILE_OPEN_REPARSE_POINT and reads
 * through GetSecurityInfo so a link's own security is read, never its target's.
 * @throws when it cannot be read.
 */
export function readOwnerAndDacl(koffiFolder: string, path: string): string {
  requireHandleLayout()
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

/** A recorded project inside a watched folder: its root, and the SIDs what is in it may inherit (its own, and the outer ones where its root inherits from them). */
export interface NestedProject {
  readonly root: string
  readonly projectSids: readonly string[]
}

/** What a folder's watch tells (watchMoves). */
export interface MoveEvents {
  /**
   * An object whose name left the folder (relative to it) is still on the volume under a name outside it, or could not
   * be told (taken as moved out). `why`: what looking for it found (a name outside it, a delete pending, no name left,
   * a Windows error, the budget spent...), for the log; never a name outside the folder.
   */
  moved(path: string, why?: string): void
  /**
   * An object came into the folder (relative to it) with permissions other than the folder gives (inheritsHere: moved
   * in from elsewhere, or given entries of its own), or to a name under a protected path (`protectedHere`, by the object's own names: its deny to be given now).
   */
  arrived?(path: string, protectedHere?: boolean): void
  /** Names left the folder and what became of them cannot be told (Windows' notes overflowed, too many at once). */
  unknown(why: string): void
  /**
   * What left could not be decided when looked for again (more waiting than are looked for again, a round that could
   * not be made): moved out, as `unknown`, but nothing came in unseen (none is told of here). Not given: `unknown`.
   */
  undecided?(why: string): void
  /** The watch stopped working (the folder gone, a drive unplugged): nothing more is told; it is closed. */
  failed(why: string): void
  /**
   * Whether everything is to be looked at now: false while a renewal is due and none runs (the notes are read, and only
   * what comes under a protected name is looked at, for its deny now).
   */
  wanted?(): boolean
  /**
   * The folder's project SIDs a thing in it may inherit now (its generation's, one being given, held ones), the
   * group's and the sandbox accounts', to tell an arrival's permissions by; and each other recorded project inside the
   * folder (its own SIDs, which what is in it inherits instead); none: arrivals not looked at.
   */
  expected?(): (Expected & { readonly nested?: readonly NestedProject[] }) | undefined
  /** Whether a name in the folder (relative to it) is, or is in, a path Fieldbook protects (a `.git`, `.husky`). */
  protectedName?(path: string): boolean
}

/**
 * A folder's watch: `check` reads what Windows has told so far, for a slice of time at most (the rest on the next
 * tick), and decides the objects looked for again that are due; `drain` reads all of it, slice after slice, letting
 * the event loop go between them, and takes the objects waiting to be looked for again as its mode says (move-watch.ts
 * DrainRelooks: by default each waited for until it is due, RELOOK_MS at most, those still waiting then looked for at
 * once and moved out unless gone); `close` ends it (those waiting are let go: a closed watch makes its folder's next
 * session renew first).
 */
export interface MoveWatch {
  check(): void
  drain?(mode?: DrainRelooks): Promise<void>
  close(): void
  /** How many objects that left, or came in refused, wait to be looked at again, undecided (none once `drain` is done). */
  readonly undecided?: number
  /**
   * What it has cost so far: objects looked at by ID, notes read, and the time spent reading and looking (ms); of
   * those, the arrivals looked at and the time their looks took (ms).
   */
  readonly cost: { readonly lookups: number; readonly busyMs: number; readonly notes: number; readonly arrivals: number; readonly arrivalMs: number }
}

const FILE_LIST_DIRECTORY = 0x1
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OVERLAPPED = 0x40000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const FILE_NOTIFY_CHANGE_FILE_NAME = 0x1
const FILE_NOTIFY_CHANGE_DIR_NAME = 0x2
/** A file's or folder's attributes changed: what making a folder a junction in place changes (FILE_ATTRIBUTE_REPARSE_POINT). */
const FILE_NOTIFY_CHANGE_ATTRIBUTES = 0x4
const ReadDirectoryNotifyExtendedInformation = 2
const STATUS_PENDING = 0x103
const ERROR_PATH_NOT_FOUND = 3
const ERROR_INVALID_PARAMETER = 87
const ERROR_IO_INCOMPLETE = 996
const ERROR_NOTIFY_ENUM_DIR = 1022
const FileHardLinkInformation = 46
/** FILE_STANDARD_INFORMATION: NumberOfLinks (u32) at 16, DeletePending at 20, Directory at 21. */
const FileStandardInformation = 5
const FileFsDeviceInformation = 4
const FILE_REMOTE_DEVICE = 0x10
const FILE_ATTRIBUTE_DIRECTORY = 0x10
/** Room for Windows' notes between two reads (its most for a watch over the network is 64 KB). */
const WATCH_BUFFER = 64 * 1024
/** OVERLAPPED's size on 64-bit Windows, at the start of the watch's one buffer. */
const OVERLAPPED_SIZE = 32
/** How often a watch reads what Windows has told it, by itself (check() reads at once). */
const WATCH_POLL_MS = 500
/** The most reads one check() takes (each up to WATCH_BUFFER): what Windows kept between two is all read. */
const READS_PER_CHECK = 256
/** The most a file's list of names is read into (FileHardLinkInformation); a longer one is not read whole. */
const LINKS_MOST = 1024 * 1024
/** The most names of one object looked at (each its folder opened): more is "cannot tell" (a renewal), not seconds of work. */
const NAMES_LOOKED_MOST = 64
/** The longest one check() reads and looks for (ms): the rest waits for the next tick. */
const CHECK_SLICE_MS = 50
/** FILE_NOTIFY_EXTENDED_INFORMATION: where its creation time, its file ID, its name's length and its name are. */
const EXTENDED_CREATED = 8
const EXTENDED_FILE_ID = 64
const EXTENDED_NAME_LENGTH = 80
const EXTENDED_NAME = 84

/** An object's names could not all be read for a reason that may pass (a folder of one refused): looked for again. */
class LookAgain extends Error {}

/** A path as Windows takes it whatever its length (`\\?\`). */
function longPath(path: string): string {
  return win32.toNamespacedPath(win32.resolve(path))
}

/**
 * Watch a folder and everything in it for objects moved out of it, and for objects moved into it with permissions of
 * their own (move-watch.ts says how): ReadDirectoryChangesExW, recursive, extended (each note with the object's file
 * ID and creation time), for file and folder names only (a change of a file's content or permissions, Fieldbook's own
 * renewal among them, tells nothing). Each object is looked at by its ID (OpenFileById relative to the folder's own
 * handle, not following a link), and where found its names are read from it (FileHardLinkInformation: each name's
 * folder, opened by ID too, and its name in it), or its permissions (an arrival). Through koffi from Fieldbook's copy of
 * dsh, without a thread of its own: the read is overlapped, its OVERLAPPED and its buffer in one buffer of Node's own
 * (outside the JavaScript heap: never moved), read every WATCH_POLL_MS and at check(), until Windows has nothing more.
 * The folder is opened for listing alone, sharing everything: it can be renamed, but Windows keeps the folders above
 * it from being renamed or moved while it is watched. NTFS on this computer only (its file IDs name one object for
 * good; a share reports NTFS too, and is refused).
 * @throws when the folder cannot be opened or watched, or is not on NTFS on this computer.
 */
export function watchMoves(koffiFolder: string, folder: string, events: MoveEvents, { pollMs = WATCH_POLL_MS, anyFileSystem = false, raw, infoClass = ReadDirectoryNotifyExtendedInformation, relookMs = RELOOK_MS, looked }: { pollMs?: number; anyFileSystem?: boolean; raw?: (changes: readonly NameChange[]) => void; infoClass?: number; relookMs?: number; looked?: (fileId: bigint, found: Existence) => void } = {}): MoveWatch {
  requireHandleLayout()
  const native = bindings(koffiFolder)
  const ops = windowsSecurityOps(native, koffiFolder)
  const opened = BigInt(native.CreateFileW(longPath(folder), FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null, OPEN_EXISTING, (FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED) >>> 0, null) as bigint | number)
  if (opened === 0xffffffffffffffffn || opened === 0n) throw new WindowsCallError(`CreateFileW (${folder})`, native.GetLastError() as number)
  const handle = opened
  const refuse = (why: string): never => {
    native.CloseHandle(handle)
    throw new Error(why)
  }
  const system = fileSystemName(native, handle)
  const device = Buffer.alloc(8)
  const remote = (native.NtQueryVolumeInformationFile(handle, Buffer.alloc(16), device, device.length, FileFsDeviceInformation) as number) >>> 0 !== STATUS_SUCCESS || (device.readUInt32LE(4) & FILE_REMOTE_DEVICE) !== 0
  if (!anyFileSystem && remote) refuse(`${folder} is on a network share: Fieldbook cannot tell there whether what leaves it was moved or deleted`)
  if (!anyFileSystem && system !== 'NTFS') refuse(`${folder} is on ${system || 'a file system Windows does not name'}, not NTFS: Fieldbook cannot tell there whether what leaves it was moved or deleted`)
  let final = ops.finalPath(handle)
  if (typeof final !== 'string') refuse(`${folder}: its path could not be read back`)
  const budget = { left: LOOKUPS_PER_MINUTE }
  const arrivalBudget = { left: ARRIVALS_PER_MINUTE }
  const guardedBudget = { left: GUARDED_ARRIVALS_PER_MINUTE }
  const refill = setInterval(() => {
    budget.left = LOOKUPS_PER_MINUTE
    arrivalBudget.left = ARRIVALS_PER_MINUTE
    guardedBudget.left = GUARDED_ARRIVALS_PER_MINUTE
  }, 60_000)
  refill.unref()
  const cost = { lookups: 0, busyMs: 0, notes: 0, arrivals: 0, arrivalMs: 0 }
  const descriptor = Buffer.alloc(24)
  descriptor.writeUInt32LE(24, 0)
  /** The object of an ID, opened (not through a link), or the Windows error. */
  const openById = (fileId: bigint, access: number): bigint | number => {
    descriptor.writeBigInt64LE(fileId, 8)
    const found = BigInt(native.OpenFileById(handle, descriptor, access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null, (FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT) >>> 0) as bigint | number)
    return found === 0xffffffffffffffffn || found === 0n ? (native.GetLastError() as number) : found
  }
  // No object of that ID: OpenFileById says file or path not found, or invalid parameter (NTFS's answer for an ID whose
  // record is not in use, or whose sequence number is not the record's now: the object it named is gone).
  const missing = (error: number): boolean => error === ERROR_FILE_NOT_FOUND || error === ERROR_PATH_NOT_FOUND || error === ERROR_INVALID_PARAMETER
  /** Each name's folder's path by its ID, for one batch (a folder of many files opened once). */
  let folders = new Map<bigint, string>()
  /**
   * Every name of an opened object, read from it (no path is followed); throws where they cannot all be read. With
   * `refused`, a name whose folder refuses the supervisor is counted there and left out instead (the move watch: one
   * name outside is a move out at once, whatever its others are).
   */
  const namesOf = (object: bigint, refused?: { count: number }): string[] => {
    if ((ops.tag(object).attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0) {
      const path = ops.finalPath(object)
      if (typeof path !== 'string') throw new Error('its path could not be read')
      return [path]
    }
    for (let size = 4096; size <= LINKS_MOST; size *= 4) {
      const out = Buffer.alloc(size)
      const status = (native.NtQueryInformationFile(object, Buffer.alloc(16), out, size, FileHardLinkInformation) as number) >>> 0
      if (status === STATUS_BUFFER_OVERFLOW || (status === STATUS_SUCCESS && out.readUInt32LE(0) > size)) continue
      if (status !== STATUS_SUCCESS) throw new WindowsCallError('NtQueryInformationFile (its names)', ntToDos(native, status))
      const entries = out.readUInt32LE(4)
      if (entries > NAMES_LOOKED_MOST) throw new Error(`${String(entries)} names, more than Fieldbook looks at one by one`)
      // Each name's folder opened is a lookup too, out of the same budget.
      if (entries > budget.left) throw new Error('more names than Fieldbook looks at in a minute')
      budget.left -= entries
      cost.lookups += entries
      const names: string[] = []
      for (let at = 8, index = 0; index < entries; index += 1) {
        const parentId = out.readBigInt64LE(at + 8)
        const length = out.readUInt32LE(at + 16)
        const name = out.toString('utf16le', at + 20, at + 20 + length * 2)
        let path = folders.get(parentId)
        if (path === undefined) {
          const parent = openById(parentId, FILE_READ_ATTRIBUTES)
          // Refused: an unelevated supervisor may be refused its volume's $Extend\$Deleted, where a file deleted with POSIX
          // semantics and still held open has its one name. Looked for again (it only ever waits here; exists() takes such a
          // file as gone before its names are read, by its path and its list of names alone);
          // with `refused`, counted, and the other names still read.
          if (parent === ERROR_ACCESS_DENIED && refused !== undefined) {
            refused.count += 1
            const next = out.readUInt32LE(at)
            if (next === 0) break
            at += next
            continue
          }
          if (parent === ERROR_ACCESS_DENIED) throw new LookAgain('the folder of one of its names refused (Windows error 5)')
          if (typeof parent === 'number') throw new WindowsCallError('OpenFileById (the folder of one of its names)', parent)
          try {
            const found = ops.finalPath(parent)
            if (typeof found !== 'string') throw new Error('the folder of one of its names could not be read')
            path = found
            folders.set(parentId, path)
          } finally {
            native.CloseHandle(parent)
          }
        }
        names.push(win32.join(path, name))
        const next = out.readUInt32LE(at)
        if (next === 0) break
        at += next
      }
      if (names.length + (refused?.count ?? 0) !== entries) throw new Error(`${String(names.length)} of its ${String(entries)} names read`)
      return names
    }
    throw new Error('more names than Fieldbook reads')
  }
  /** Where the watched folder's volume is mounted (GetVolumePathNameW: `C:\`, or a folder), for its $Extend\$Deleted. */
  const volumeRoots: string[] = []
  {
    const mount = Buffer.alloc(2 * 1024)
    if ((native.GetVolumePathNameW((final as string).replace(/^\\\\\?\\/, ''), mount, 1024) as number) !== 0) volumeRoots.push(mount.toString('utf16le').replace(/\0.*$/s, ''))
  }
  const deletedArea = (path: string): boolean => inDeletedArea(path, volumeRoots)
  const exists = (fileId: bigint): Existence => {
    try {
      const found = openById(fileId, FILE_READ_ATTRIBUTES)
      // Refused: most often a delete pending (deleted, or replaced by a rename over it, while another program holds it
      // open), which passes: looked for again (Relooks).
      if (typeof found === 'number') return missing(found) ? { state: 'gone' } : { state: 'unknown', why: `Windows error ${String(found)}`, ...(found === ERROR_ACCESS_DENIED ? { again: true } : {}) }
      try {
        // Deleted while another program holds it open, with POSIX semantics (DeleteFileW's, and a rename over it's, as
        // measured on GitHub's Server 2022 runners and on Windows 11): it opens, its delete pending, and its one name is in
        // its volume's $Extend\$Deleted.
        const standard = Buffer.alloc(24)
        if ((native.NtQueryInformationFile(found, Buffer.alloc(16), standard, standard.length, FileStandardInformation) as number) >>> 0 === STATUS_SUCCESS && standard.readUInt8(20) !== 0) {
          // A file (not a folder) with no name left: NumberOfLinks 0, its path in $Extend\$Deleted, and its list of names
          // that one name alone (NumberOfLinks leaves out a name whose classic delete is pending, which stays in its folder
          // and can be undone: its list of names still has it, and its path may be it; adversarial review M-1). Deleted
          // with POSIX semantics, and it cannot come back: measured on Windows 11 and Server 2019 (F-R8-ROTATE-1,
          // 2027-01-01), a handle holding it open, or one opened anew by its ID (even an administrator's, with DELETE and
          // write), is refused a rename out (0xC0000022, 0xC000000D), a hard link out (0xC0000022) and an undo of the
          // delete (STATUS_FILE_DELETED, 0xC000000D), and no name leads to it. What its holder still reads or writes
          // through its handle a renewal would not take from it either. Gone, then, at once: an editor's save over a file
          // another program holds for a while (as on the owner's Windows 11, 10 s and more) does not renew the folder.
          // Anything else with its delete pending (a folder; a name left; its path or names not read) is looked for again.
          const links = standard.readUInt32LE(16)
          const directory = standard.readUInt8(21) !== 0
          if (links === 0 && !directory) {
            const read = ops.finalPath(found)
            const path = typeof read === 'string' ? read : undefined
            let names: string[] | undefined
            if (path !== undefined && deletedArea(path)) {
              const list = Buffer.alloc(1024)
              if ((native.NtQueryInformationFile(found, Buffer.alloc(16), list, list.length, FileHardLinkInformation) as number) >>> 0 === STATUS_SUCCESS) {
                names = []
                for (let at = 8, index = 0; index < list.readUInt32LE(4) && at + 20 <= list.length; index += 1) {
                  names.push(list.toString('utf16le', at + 20, Math.min(list.length, at + 20 + list.readUInt32LE(at + 16) * 2)))
                  const next = list.readUInt32LE(at)
                  if (next === 0) break
                  at += next
                }
                // Not read whole: not told.
                if (names.length !== list.readUInt32LE(4)) names = undefined
              }
            }
            if (goneForGood({ links, directory, path, names }, deletedArea)) return { state: 'gone' }
          }
          return { state: 'unknown', why: 'its delete is pending (another program holds it open)', again: true }
        }
        const refused = { count: 0 }
        const names = namesOf(found, refused)
        return { state: 'names', names, ...(refused.count === 0 ? {} : { refused: refused.count }) }
      } finally {
        native.CloseHandle(found)
      }
    } catch (error) {
      return { state: 'unknown', why: error instanceof Error ? error.message : String(error), ...(error instanceof LookAgain ? { again: true } : {}) }
    }
  }
  /** A lookup by ID, told to `looked` (tests: which check said what). */
  const lookup = looked === undefined ? exists : (fileId: bigint): Existence => {
    const found = exists(fileId)
    looked(fileId, found)
    return found
  }
  const arrival = events.expected === undefined ? undefined : (fileId: bigint, name: string): Arrival => {
    const expected = events.expected?.()
    // Not known yet (the sandbox accounts not read, the folder not recorded): cannot tell, never "as it should be".
    if (expected === undefined) return 'unknown'
    const started = performance.now()
    cost.arrivals += 1
    try {
      const found = openById(fileId, READ_CONTROL | FILE_READ_ATTRIBUTES)
      // Refused: on Windows without POSIX deletes, a file whose delete is pending cannot be opened (the owner's Server
      // 2019 run: PowerShell's Move-Item -Force over a held file); or its permissions refuse the supervisor. Looked at
      // again unless under a protected name (move-watch.ts says why that is safe).
      if (typeof found === 'number') return missing(found) ? 'gone' : found === ERROR_ACCESS_DENIED ? 'refused' : 'unknown'
      try {
        // Under a protected path by its own names (a short name in the note is no guide), each relative to the folder.
        const relative = (path: string): string => path.replace(/^\\\\\?\\/, '').slice(win32.normalize(final as string).replace(/^\\\\\?\\/, '').length).replace(/^\\+/, '')
        const names = namesOf(found)
        const protectedHere = names.filter((each) => insideFolder(final as string, each)).some((each) => events.protectedName?.(relative(each)) === true) || events.protectedName?.(name) === true
        // A link (a junction, a symbolic link) under a protected name: whatever its own permissions, what it leads to has
        // none of the deny (F-R7-ARRIVAL-1). Told as such, so that it is taken off that name at once (project-access.ts).
        if (protectedHere && isLink(ops.tag(found))) return 'ownProtected'
        const { security, owner } = (ops.readSecurityAndOwner as NonNullable<HandleSecurityOps['readSecurityAndOwner']>)(found)
        // In another recorded project inside this one (every name of it): that project's SIDs are what it inherits.
        // In a recorded project inside this one (every name of it, the deepest such): what that project's part gives.
        const projectSids = deepestNested(expected.nested ?? [], names)?.projectSids ?? expected.projectSids
        return inheritsHere(security, { ...expected, projectSids, protectedHere, owner }) ? 'inherits' : protectedHere ? 'ownProtected' : 'own'
      } finally {
        native.CloseHandle(found)
      }
    } catch {
      return 'unknown'
    } finally {
      cost.arrivalMs += performance.now() - started
    }
  }
  /** What left and could not be told for a reason that may pass (a delete pending), and arrivals refused, to be looked at again. */
  const relooks = new RelookWatch({
    delayMs: relookMs,
    now: () => performance.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // The folder's path as it is now (the person may have renamed it), names' folders read afresh.
    round: () => {
      const now = ops.finalPath(handle)
      if (typeof now === 'string') final = now
      folders = new Map()
      return { exists: lookup, inside: (path) => insideFolder(final as string, path), budget, deletedArea, arrival }
    },
    moved: (path, why) => events.moved(path, why),
    arrived: (path, protectedHere) => events.arrived?.(path, protectedHere),
    undecided: (why) => (events.undecided === undefined ? events.unknown(why) : events.undecided(why)),
    // A renewal is due and none has begun (one begun takes what is due first): it begins after now, and covers them.
    wanted: () => events.wanted?.() !== false,
    closed: () => closed,
    spent: (lookups, ms) => {
      cost.lookups += lookups
      cost.busyMs += ms
    },
  })
  // The OVERLAPPED first, the notes after it (DWORD-aligned); kept referenced until the read is cancelled and done.
  const memory = Buffer.alloc(OVERLAPPED_SIZE + WATCH_BUFFER)
  const base = native.koffi.address(memory)
  let closed = false
  let pending = false
  const issue = (): boolean => {
    memory.fill(0, 0, OVERLAPPED_SIZE)
    if ((native.ReadDirectoryChangesExW(handle, base + BigInt(OVERLAPPED_SIZE), WATCH_BUFFER, 1, FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_ATTRIBUTES, null, base, null, infoClass) as number) === 0) return false
    pending = true
    return true
  }
  const end = (): void => {
    if (closed) return
    closed = true
    clearInterval(timer)
    clearInterval(refill)
    relooks.clear()
    if (later !== undefined) clearImmediate(later)
    if (pending) {
      native.CancelIoEx(handle, base)
      // Waited for (at once, once cancelled): Windows must be done with the buffer before it is let go.
      native.GetOverlappedResult(handle, base, Buffer.alloc(4), 1)
      pending = false
    }
    native.CloseHandle(handle)
  }
  const fail = (why: string): void => {
    end()
    events.failed(why)
  }
  /** One read Windows has finished, taken: false where none was finished (or the watch failed). */
  const take = (): boolean => {
    if (closed || !pending) return false
    // OVERLAPPED.Internal: STATUS_PENDING while Windows has told nothing.
    if (memory.readUInt32LE(0) === STATUS_PENDING) return false
    const bytes = Buffer.alloc(4)
    const done = (native.GetOverlappedResult(handle, base, bytes, 0) as number) !== 0
    const error = done ? 0 : (native.GetLastError() as number)
    if (!done && error === ERROR_IO_INCOMPLETE) return false
    pending = false
    if (!done && error !== ERROR_NOTIFY_ENUM_DIR) {
      fail(`Windows error ${String(error)}`)
      return false
    }
    const length = done ? bytes.readUInt32LE(0) : 0
    // What was told is read before the next read is begun (it writes into the same buffer).
    const changes: NameChange[] = []
    for (let at = OVERLAPPED_SIZE; length > 0 && at + EXTENDED_NAME <= OVERLAPPED_SIZE + Math.min(length, WATCH_BUFFER); ) {
      const next = memory.readUInt32LE(at)
      const size = memory.readUInt32LE(at + EXTENDED_NAME_LENGTH)
      changes.push({ action: memory.readUInt32LE(at + 4), fileId: memory.readBigInt64LE(at + EXTENDED_FILE_ID), created: memory.readBigInt64LE(at + EXTENDED_CREATED), name: memory.toString('utf16le', at + EXTENDED_NAME, Math.min(at + EXTENDED_NAME + size, memory.length)) })
      if (next === 0) break
      at += next
    }
    cost.notes += changes.length
    const again = issue()
    const againError = again ? 0 : (native.GetLastError() as number)
    raw?.(changes)
    if (length === 0) events.unknown("more changed in it at once than Windows' notes could hold")
    else {
      // A name under a protected path whose attributes changed: made a link in place? Looked at by its ID (not through
      // a link), out of the protected names' budget; a link is told as a protected arrival (taken off that name).
      if (events.protectedName !== undefined) {
        for (const change of changedUnderProtected(changes, events.protectedName)) {
          if (guardedBudget.left <= 0) {
            events.unknown('more names under a protected path changed at once than Fieldbook looks at one by one in a minute')
            break
          }
          guardedBudget.left -= 1
          cost.lookups += 1
          const found = openById(change.fileId, FILE_READ_ATTRIBUTES)
          if (typeof found === 'number') continue
          let link = false
          try {
            link = isLink(ops.tag(found))
          } catch {
            link = true
          } finally {
            native.CloseHandle(found)
          }
          if (link) events.arrived?.(change.name, true)
        }
      }
      // While the folder is due anyway, only what came under a protected name is looked at (its deny given now).
      const looked = events.wanted?.() !== false ? changes : events.protectedName === undefined ? [] : wantedWhileDue(changes, events.protectedName)
      if (looked.length > 0) {
        try {
        // The folder's path as it is now (the person may have renamed it).
        const now = ops.finalPath(handle)
        if (typeof now === 'string') final = now
        folders = new Map()
        // The part of the folder a name is in (a recorded project inside it, or the folder): a move from one to another
        // is looked at as an arrival.
        const nested = events.expected?.()?.nested ?? []
        const region = nested.length === 0 ? undefined : (name: string): string => deepestNested(nested, [win32.join(final as string, name)])?.root ?? ''
        const outcome = classifyChanges(looked, { exists: lookup, inside: (path) => insideFolder(final as string, path), budget, arrivalBudget, guardedBudget, arrival, region, relook: true, deletedArea, ...(events.protectedName === undefined ? {} : { protectedName: events.protectedName }) })
        cost.lookups += outcome.lookups
        outcome.moved.forEach((path, index) => events.moved(path, outcome.movedWhy?.[index]))
        relooks.defer(outcome.deferred ?? [])
        relooks.deferArrivals(outcome.deferredArrivals ?? [])
        for (const path of outcome.arrived) events.arrived?.(path, outcome.protectedArrivals?.includes(path) === true)
        if (outcome.unknown !== undefined) events.unknown(outcome.unknown)
        } catch (error) {
          events.unknown(`what left it could not be looked at (${error instanceof Error ? error.message : String(error)})`)
        }
      }
    }
    if (!again) {
      fail(`ReadDirectoryChangesExW: Windows error ${String(againError)}`)
      return false
    }
    return true
  }
  /** One slice: reads until Windows has nothing more finished, or CHECK_SLICE_MS have gone. @returns whether more is left. */
  const slice = (): boolean => {
    const started = performance.now()
    let more = false
    try {
      for (let reads = 0; reads < READS_PER_CHECK; reads += 1) {
        if (!take()) break
        if (performance.now() - started > CHECK_SLICE_MS) {
          more = !closed && pending && memory.readUInt32LE(0) !== STATUS_PENDING
          break
        }
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
    cost.busyMs += performance.now() - started
    return more
  }
  let later: ReturnType<typeof setImmediate> | undefined
  const check = (): void => {
    if (slice() && later === undefined && !closed) {
      later = setImmediate(() => {
        later = undefined
        check()
      })
    }
    relooks.due(false)
  }
  // Everything told read, slice after slice, and those waiting to be looked for again taken as `mode` says.
  const drain = (mode?: DrainRelooks): Promise<void> =>
    relooks.drain(async () => {
      while (slice()) await new Promise((resolve) => setImmediate(resolve))
    }, mode)
  const timer = setInterval(check, pollMs)
  timer.unref()
  if (!issue()) {
    const error = native.GetLastError() as number
    clearInterval(timer)
    clearInterval(refill)
    closed = true
    native.CloseHandle(handle)
    throw new WindowsCallError(`ReadDirectoryChangesExW (${folder})`, error)
  }
  return {
    check,
    drain,
    close: end,
    cost,
    get undecided() {
      return relooks.undecided
    },
  }
}

/** A file's 128-bit ID and its volume's serial (FILE_ID_INFO), as hex: for the tests of what a file system's notes say. */
export function fileIdInfo(koffiFolder: string, path: string): { readonly volume: string; readonly fileId: string; readonly fileSystem: string } {
  requireHandleLayout()
  const native = bindings(koffiFolder)
  const handle = ntCreate(native, undefined, ntPath(win32.resolve(path)), FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN_REPARSE_POINT, OBJ_CASE_INSENSITIVE)
  if (typeof handle === 'number') throw new WindowsCallError(`NtCreateFile (${path})`, ntToDos(native, handle))
  try {
    const out = Buffer.alloc(24)
    const status = (native.NtQueryInformationFile(handle, Buffer.alloc(16), out, out.length, 59) as number) >>> 0
    if (status !== STATUS_SUCCESS) throw new WindowsCallError('NtQueryInformationFile (FileIdInformation)', ntToDos(native, status))
    return { volume: out.readBigUInt64LE(0).toString(16), fileId: `${out.readBigUInt64LE(16).toString(16).padStart(16, '0')}${out.readBigUInt64LE(8).toString(16).padStart(16, '0')}`, fileSystem: fileSystemName(native, handle) }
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

/** The deepest of the recorded projects that holds every one of these names; none where no one does (or no names). */
export function deepestNested(nested: readonly NestedProject[], names: readonly string[]): NestedProject | undefined {
  if (names.length === 0) return undefined
  return nested.filter((project) => names.every((each) => insideFolder(project.root, each))).sort((a, b) => b.root.length - a.root.length)[0]
}
