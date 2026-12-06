// The handle-relative operations of Windows (the `nt` method), through koffi and ntdll: every name is opened by
// NtCreateFile relative to a folder's handle (OBJECT_ATTRIBUTES.RootDirectory), one name at a time, with
// OBJ_DONT_REPARSE and FILE_OPEN_REPARSE_POINT: a junction or link found there is opened itself, seen by its reparse
// tag, and refused, never followed. Each folder on the way is held without sharing delete, so that nobody (a command
// of the agent's) can rename or remove it while it is held. A new file is made beside its name (FILE_CREATE), written,
// flushed, and renamed over the name through its own handle (FileRenameInformationEx, relative to the held folder); a
// file is removed through its own handle (FileDispositionInformationEx); what was opened is named back by
// GetFinalPathNameByHandleW. x64 and arm64: 8-byte pointers; the structures are laid out by hand, and every buffer a
// structure points into is held in a variable until the call that reads it has returned.
import { heldError } from './held.ts'
import type { FolderTimes, HeldFiles, HeldHandle, Look, OpenedInfo } from './held.ts'
import type { Koffi, NativeFunction } from './koffi.ts'

const DELETE = 0x00010000
const SYNCHRONIZE = 0x00100000
const FILE_LIST_DIRECTORY = 0x1
const FILE_READ_DATA = 0x1
const FILE_WRITE_DATA = 0x2
const FILE_TRAVERSE = 0x20
const FILE_READ_ATTRIBUTES = 0x80
const FILE_WRITE_ATTRIBUTES = 0x100
const FILE_SHARE_READ = 0x1
const FILE_SHARE_WRITE = 0x2
const FILE_SHARE_DELETE = 0x4
const FILE_OPEN = 1
const FILE_CREATE = 2
const FILE_DIRECTORY_FILE = 0x1
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const FILE_NON_DIRECTORY_FILE = 0x40
const FILE_OPEN_REPARSE_POINT = 0x200000
const OBJ_CASE_INSENSITIVE = 0x40
const OBJ_DONT_REPARSE = 0x1000
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
/** A reparse tag naming another file or folder (a link, a junction, WSL's link): IsReparseTagNameSurrogate. */
const NAME_SURROGATE = 0x20000000

const FileInternalInformation = 6
const FileBasicInformation = 4
const FileStandardInformation = 5
const FileRenameInformation = 10
const FileDispositionInformation = 13
const FileAttributeTagInformation = 35
const FileDispositionInformationEx = 64
const FileRenameInformationEx = 65
const FileFsVolumeInformation = 1
const FILE_RENAME_REPLACE_IF_EXISTS = 0x1
const FILE_RENAME_POSIX_SEMANTICS = 0x2
const FILE_RENAME_IGNORE_READONLY_ATTRIBUTE = 0x40
const FILE_DISPOSITION_DELETE = 0x1
const FILE_DISPOSITION_POSIX_SEMANTICS = 0x2
const FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE = 0x10

const STATUS_SUCCESS = 0
const STATUS_END_OF_FILE = 0xc0000011
const STATUS_INVALID_PARAMETER = 0xc000000d
const STATUS_INVALID_INFO_CLASS = 0xc0000003
const STATUS_NOT_SUPPORTED = 0xc00000bb
const STATUS_NOT_IMPLEMENTED = 0xc0000002

/** NTSTATUS values, as Node-like codes. */
const CODES = new Map<number, string>([
  [0xc0000034, 'ENOENT'], // STATUS_OBJECT_NAME_NOT_FOUND
  [0xc000003a, 'ENOENT'], // STATUS_OBJECT_PATH_NOT_FOUND
  [0xc0000056, 'ENOENT'], // STATUS_DELETE_PENDING
  [0xc0000035, 'EEXIST'], // STATUS_OBJECT_NAME_COLLISION
  [0xc0000103, 'ENOTDIR'], // STATUS_NOT_A_DIRECTORY
  [0xc00000ba, 'EISDIR'], // STATUS_FILE_IS_A_DIRECTORY
  [0xc000050b, 'ELOOP'], // STATUS_REPARSE_POINT_ENCOUNTERED
  [0x8000002d, 'ELOOP'], // STATUS_STOPPED_ON_SYMLINK
  [0xc0000022, 'EACCES'], // STATUS_ACCESS_DENIED
  [0xc0000043, 'EBUSY'], // STATUS_SHARING_VIOLATION
  [0xc0000101, 'ENOTEMPTY'], // STATUS_DIRECTORY_NOT_EMPTY
  [0xc0000033, 'EINVAL'], // STATUS_OBJECT_NAME_INVALID
  [0xc000000d, 'EINVAL'], // STATUS_INVALID_PARAMETER
  [0xc000007f, 'ENOSPC'], // STATUS_DISK_FULL
  [0xc00000bb, 'ENOTSUP'], // STATUS_NOT_SUPPORTED
])

/** A FILETIME (100 ns since 1601) as milliseconds since 1970, as Node's Stats has them. */
function milliseconds(filetime: bigint): number {
  return Number(filetime - 116444736000000000n) / 10_000
}

/** Whether a name has a character Windows does not allow in names (a colon would name a stream of the file). */
function badCharacters(name: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\0-\x1f<>:"/\\|?*]/.test(name)
}

/** Whether a name has the shape of an 8.3 short name: at most 8 characters ending in ~N, then at most 3 after a dot. */
export function looksShort(name: string): boolean {
  const match = /^([^.]*~\d+)(\.[^.]{0,3})?$/.exec(name)
  return match !== null && (match[1] ?? '').length <= 8
}

/**
 * Why undo will not write a name as it is on Windows: what the file system would take as another name (a stream after
 * a colon, trailing dots and spaces, which Windows' own calls drop, an 8.3 short name such as GIT~1, which NTFS gives
 * `.git`), or a character Windows does not allow in names.
 */
export function windowsRefusal(name: string): string | undefined {
  if (badCharacters(name)) return 'Its name has a character Windows does not allow in names.'
  if (/[. ]$/.test(name)) return 'Its name ends with a dot or a space, which Windows drops.'
  if (looksShort(name)) return 'Its name has the shape of a short (8.3) name, which could be another file on Windows.'
  return undefined
}

class NtHandle implements HeldHandle {
  #value: bigint
  readonly #close: (handle: bigint) => void
  constructor(value: bigint, close: (handle: bigint) => void) {
    this.#value = value
    this.#close = close
  }
  get value(): bigint {
    if (this.#value === 0n) throw heldError('EBADF', 'it was closed')
    return this.#value
  }
  close(): void {
    if (this.#value === 0n) return
    const value = this.#value
    this.#value = 0n
    this.#close(value)
  }
}

function valueOf(handle: HeldHandle): bigint {
  if (!(handle instanceof NtHandle)) throw heldError('EBADF', 'not a handle of this method')
  return handle.value
}

/** The NT name of an absolute path of a drive or a share: `\??\C:\...`, `\??\UNC\server\share\...`. */
export function ntPath(path: string): string {
  if (/^[A-Za-z]:\\/.test(path)) return `\\??\\${path}`
  if (/^\\\\[^\\?.]/.test(path)) return `\\??\\UNC\\${path.slice(2)}`
  throw heldError('EINVAL', `${path} is not a path of a drive or a share`)
}

/** A path as GetFinalPathNameByHandleW gives it (`\\?\C:\...`, `\\?\UNC\server\...`), as Node's realpath does. */
export function dosPath(final: string): string {
  if (final.startsWith('\\\\?\\UNC\\')) return `\\\\${final.slice(8)}`
  if (final.startsWith('\\\\?\\')) return final.slice(4)
  return final
}

/** The `nt` method: Windows' calls, through koffi. */
export function windowsFiles(koffi: Koffi): HeldFiles {
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw heldError('ENOTSUP', `no layout for ${process.arch}`)
  const ntdll = koffi.load('ntdll.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const fn = (library: typeof ntdll, name: string, result: string, args: string[]): NativeFunction => library.func('__stdcall', name, result, args)
  const P = 'void *'
  const U = 'uint32'
  const NtCreateFile = fn(ntdll, 'NtCreateFile', U, [P, U, P, P, P, U, U, U, U, P, U])
  const NtClose = fn(ntdll, 'NtClose', U, [P])
  const NtSetInformationFile = fn(ntdll, 'NtSetInformationFile', U, [P, P, P, U, U])
  const NtQueryInformationFile = fn(ntdll, 'NtQueryInformationFile', U, [P, P, P, U, U])
  const NtQueryVolumeInformationFile = fn(ntdll, 'NtQueryVolumeInformationFile', U, [P, P, P, U, U])
  const NtReadFile = fn(ntdll, 'NtReadFile', U, [P, P, P, P, P, P, U, P, P])
  const NtWriteFile = fn(ntdll, 'NtWriteFile', U, [P, P, P, P, P, P, U, P, P])
  const NtFlushBuffersFile = fn(ntdll, 'NtFlushBuffersFile', U, [P, P])
  const GetFinalPathNameByHandleW = fn(kernel32, 'GetFinalPathNameByHandleW', U, [P, P, U, U])

  const close = (handle: bigint): void => void NtClose(handle)
  const fail = (status: number, what: string): never => {
    throw heldError(CODES.get(status) ?? `NTSTATUS_0x${status.toString(16)}`, what)
  }
  // OBJ_DONT_REPARSE where this Windows has it (asked once, below): one name at a time with FILE_OPEN_REPARSE_POINT
  // follows nothing anyway; it is a second guard.
  let dontReparse = OBJ_DONT_REPARSE

  /** NtCreateFile of `name`, relative to `root` (or an NT path when there is none); the handle, or the status. */
  const create = (root: bigint | undefined, name: string, access: number, share: number, disposition: number, options: number): bigint | number => {
    // OBJECT_ATTRIBUTES (48 bytes), then the UNICODE_STRING it points to (16), then the name that points to: one buffer
    // of its own (never a slice of Node's shared pool), the very argument of the call, so that nothing the pointers
    // name can be collected before the call has returned.
    const bytes = Buffer.byteLength(name, 'utf16le')
    if (bytes > 0xfffe) return 0xc0000033
    const attributes = Buffer.alloc(64 + bytes)
    attributes.write(name, 64, 'utf16le')
    const base = koffi.address(attributes)
    attributes.writeUInt16LE(bytes, 48)
    attributes.writeUInt16LE(bytes, 50)
    attributes.writeBigUInt64LE(base + 64n, 56)
    attributes.writeUInt32LE(48, 0)
    attributes.writeBigUInt64LE(root ?? 0n, 8)
    attributes.writeBigUInt64LE(base + 48n, 16)
    attributes.writeUInt32LE(OBJ_CASE_INSENSITIVE | (root === undefined ? 0 : dontReparse), 24)
    const out = Buffer.alloc(8)
    const io = Buffer.alloc(16)
    const status = NtCreateFile(out, access, attributes, io, null, FILE_ATTRIBUTE_NORMAL, share, disposition, options | FILE_SYNCHRONOUS_IO_NONALERT, null, 0) as number
    return status === STATUS_SUCCESS ? out.readBigUInt64LE(0) : status
  }
  const opened = (result: bigint | number, what: string): NtHandle => (typeof result === 'bigint' ? new NtHandle(result, close) : fail(result, what))

  const query = (handle: bigint, size: number, kind: number, what: string): Buffer => {
    const out = Buffer.alloc(size)
    const io = Buffer.alloc(16)
    const status = NtQueryInformationFile(handle, io, out, size, kind) as number
    if (status !== STATUS_SUCCESS) fail(status, what)
    return out
  }
  /** Attributes and reparse tag. */
  const tag = (handle: bigint): { attributes: number; tag: number } => {
    const out = query(handle, 8, FileAttributeTagInformation, 'its attributes')
    return { attributes: out.readUInt32LE(0), tag: out.readUInt32LE(4) }
  }
  const isLink = (found: { attributes: number; tag: number }): boolean => (found.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 && (found.tag & NAME_SURROGATE) !== 0
  const fileId = (handle: bigint): bigint => query(handle, 8, FileInternalInformation, 'its file ID').readBigUInt64LE(0)
  const set = (handle: bigint, data: Buffer, kind: number): number => NtSetInformationFile(handle, Buffer.alloc(16), data, data.length, kind) as number
  const unsupported = (status: number): boolean => status === STATUS_INVALID_PARAMETER || status === STATUS_INVALID_INFO_CLASS || status === STATUS_NOT_SUPPORTED || status === STATUS_NOT_IMPLEMENTED
  /** Mark an open file or folder for removal: POSIX semantics (gone from its folder at once) where the system has them. */
  const dispose = (handle: bigint, what: string): void => {
    const ex = Buffer.alloc(4)
    ex.writeUInt32LE(FILE_DISPOSITION_DELETE | FILE_DISPOSITION_POSIX_SEMANTICS | FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE, 0)
    let status = set(handle, ex, FileDispositionInformationEx)
    if (unsupported(status)) {
      const old = Buffer.alloc(8)
      old.writeUInt8(1, 0)
      status = set(handle, old, FileDispositionInformation)
    }
    if (status !== STATUS_SUCCESS) fail(status, what)
  }
  /** Rename an open file to `name` in the held folder `root`, over a file or link there unless `replace` is false. */
  const renameTo = (handle: bigint, root: bigint, name: string, replace = true): void => {
    const text = Buffer.from(name, 'utf16le')
    const info = Buffer.alloc(24 + text.length)
    info.writeUInt32LE((replace ? FILE_RENAME_REPLACE_IF_EXISTS : 0) | FILE_RENAME_POSIX_SEMANTICS | FILE_RENAME_IGNORE_READONLY_ATTRIBUTE, 0)
    info.writeBigUInt64LE(root, 8)
    info.writeUInt32LE(text.length, 16)
    text.copy(info, 20)
    let status = set(handle, info, FileRenameInformationEx)
    if (unsupported(status)) {
      // The older class: its first byte is ReplaceIfExists, in the same place.
      info.writeUInt32LE(replace ? 1 : 0, 0)
      status = set(handle, info, FileRenameInformation)
    }
    if (status !== STATUS_SUCCESS) fail(status, `renaming to ${name}`)
  }
  const position = (at: number): Buffer => {
    const offset = Buffer.alloc(8)
    offset.writeBigInt64LE(BigInt(at), 0)
    return offset
  }
  /** Open a folder (held: no sharing of delete) relative to `root`, refused when it is a link or a junction. */
  const openFolderAt = (root: bigint | undefined, name: string): NtHandle => {
    const handle = opened(create(root, name, FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_OPEN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT), name)
    try {
      if (isLink(tag(handle.value))) throw heldError('ELOOP', `${name} is a link or a junction`)
    } catch (error) {
      handle.close()
      throw error
    }
    return handle
  }
  /** One name, never empty, `.`, `..`, or with a separator or another character Windows does not allow. */
  const checkName = (name: string): void => {
    if (name === '' || name === '.' || name === '..' || badCharacters(name)) throw heldError('EINVAL', `"${name}" is not one name Windows takes as it is`)
  }
  // Whether this Windows takes OBJ_DONT_REPARSE: a folder of the system's opened relative to its own with it.
  {
    const system = process.env['SystemRoot'] ?? 'C:\\Windows'
    const root = create(undefined, ntPath(system), FILE_TRAVERSE | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_DIRECTORY_FILE)
    if (typeof root === 'bigint') {
      const probe = create(root, 'System32', FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT)
      if (probe === STATUS_INVALID_PARAMETER) dontReparse = 0
      if (typeof probe === 'bigint') close(probe)
      close(root)
    }
  }

  return {
    system: 'win32',
    refusal: windowsRefusal,
    openTop(path) {
      return openFolderAt(undefined, ntPath(path))
    },
    openFolder(parent, name) {
      checkName(name)
      return openFolderAt(valueOf(parent), name)
    },
    makeFolder(parent, name) {
      checkName(name)
      opened(create(valueOf(parent), name, FILE_LIST_DIRECTORY | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_CREATE, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT), name).close()
    },
    look(parent, name): Look {
      checkName(name)
      const result = create(valueOf(parent), name, FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_OPEN_REPARSE_POINT)
      if (typeof result === 'number') {
        const code = CODES.get(result)
        if (code === 'ENOENT') return { kind: 'missing' }
        if (code === 'EACCES' || code === 'EBUSY') return { kind: 'other' }
        return fail(result, name)
      }
      const handle = new NtHandle(result, close)
      try {
        const found = tag(handle.value)
        if (isLink(found)) return { kind: 'link' }
        return (found.attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0 ? { kind: 'folder' } : { kind: 'file', mode: undefined }
      } finally {
        handle.close()
      }
    },
    writeReplacing(parent, name, temp, content) {
      checkName(name)
      checkName(temp)
      const root = valueOf(parent)
      const file = opened(create(root, temp, FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE, 0, FILE_CREATE, FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT), temp)
      try {
        for (let done = 0; done < content.length; ) {
          const io = Buffer.alloc(16)
          const chunk = content.subarray(done, done + 1024 * 1024)
          const status = NtWriteFile(file.value, null, null, null, io, chunk, chunk.length, position(done), null) as number
          if (status !== STATUS_SUCCESS) fail(status, `writing ${temp}`)
          const written = Number(io.readBigUInt64LE(8))
          if (written <= 0) throw heldError('EIO', `writing ${temp}`)
          done += written
        }
        const flushed = NtFlushBuffersFile(file.value, Buffer.alloc(16)) as number
        if (flushed !== STATUS_SUCCESS) fail(flushed, `flushing ${temp}`)
        // A junction or a link to a folder at the name: Windows will not rename a file over a folder's entry, so it is
        // removed first (the link itself, never what it leads to), as a rename over it does on Linux and macOS.
        const there = create(root, name, DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_OPEN_REPARSE_POINT)
        if (typeof there === 'bigint') {
          const link = new NtHandle(there, close)
          try {
            const found = tag(link.value)
            if (isLink(found) && (found.attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0) dispose(link.value, name)
          } finally {
            link.close()
          }
        }
        renameTo(file.value, root, name)
      } catch (error) {
        try {
          dispose(file.value, temp)
        } catch {
          // left as it is: it has the .fieldbook-undo- name
        }
        throw error
      } finally {
        file.close()
      }
    },
    linkReplacing() {
      throw heldError('ENOTSUP', 'undo does not make links on Windows')
    },
    rename(parent, from, to) {
      checkName(from)
      checkName(to)
      const root = valueOf(parent)
      // The entry itself (FILE_OPEN_REPARSE_POINT: a link or a junction is renamed, never what it leads to), for DELETE,
      // which a rename needs, sharing everything so that no one else's handle is in the way.
      const handle = opened(create(root, from, DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_OPEN_REPARSE_POINT), from)
      try {
        renameTo(handle.value, root, to, false)
      } finally {
        handle.close()
      }
    },
    remove(parent, name) {
      checkName(name)
      const handle = opened(create(valueOf(parent), name, DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_OPEN_REPARSE_POINT), name)
      try {
        const found = tag(handle.value)
        // A folder is never removed here; a link or a junction (to a folder) is, itself.
        if ((found.attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0 && !isLink(found)) throw heldError('EISDIR', `${name} is a folder`)
        dispose(handle.value, name)
      } finally {
        handle.close()
      }
    },
    removeFolder(above, name, self) {
      checkName(name)
      // Held without sharing delete: let go of it, then open it again by its name in the folder above, for removal,
      // only when it is still the same folder.
      const id = fileId(valueOf(self))
      self.close()
      const handle = opened(create(valueOf(above), name, DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT), name)
      try {
        if (isLink(tag(handle.value))) throw heldError('ELOOP', `${name} is a link or a junction now`)
        if (fileId(handle.value) !== id) throw heldError('ESTALE', `${name} is another folder now`)
        dispose(handle.value, name)
      } finally {
        handle.close()
      }
    },
    folderTimes(folder): FolderTimes {
      const handle = valueOf(folder)
      const basic = query(handle, 40, FileBasicInformation, 'its times')
      const volume = Buffer.alloc(128)
      const status = NtQueryVolumeInformationFile(handle, Buffer.alloc(16), volume, volume.length, FileFsVolumeInformation) as number
      if (status !== STATUS_SUCCESS && status !== 0x80000005) fail(status, 'its volume')
      return { birthtimeMs: milliseconds(basic.readBigInt64LE(0)), ctimeMs: milliseconds(basic.readBigInt64LE(24)), dev: volume.readUInt32LE(8) }
    },
    async isOverlay() {
      return false
    },
    openToRead(parent, name, { hydrate = true } = {}) {
      checkName(name)
      const root = valueOf(parent)
      const access = FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE
      const share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
      const handle = opened(create(root, name, access, share, FILE_OPEN, FILE_OPEN_REPARSE_POINT), name)
      try {
        const found = tag(handle.value)
        if (isLink(found)) throw heldError('ELOOP', `${name} is a link or a junction`)
        if ((found.attributes & FILE_ATTRIBUTE_REPARSE_POINT) === 0) return handle
        if (!hydrate) throw heldError('EAGAIN', `${name} is a file whose content is elsewhere`)
        // Another kind of reparse point (a cloud file's placeholder): opened again so that its driver gives the
        // content, and kept only when it is the same file.
        const id = fileId(handle.value)
        const again = opened(create(root, name, access, share, FILE_OPEN, FILE_NON_DIRECTORY_FILE), name)
        try {
          if (fileId(again.value) !== id || isLink(tag(again.value))) throw heldError('ELOOP', `${name} changed while it was opened`)
        } catch (error) {
          again.close()
          throw error
        }
        handle.close()
        return again
      } catch (error) {
        handle.close()
        throw error
      }
    },
    info(file): OpenedInfo {
      const handle = valueOf(file)
      const standard = query(handle, 24, FileStandardInformation, 'its size')
      const found = tag(handle)
      const kind = isLink(found) ? 'other' : standard.readUInt8(21) !== 0 ? 'folder' : 'file'
      return { kind, size: Number(standard.readBigInt64LE(8)) }
    },
    read(file, buffer, offset, length, at) {
      const handle = valueOf(file)
      const io = Buffer.alloc(16)
      const into = Buffer.alloc(length)
      const offsetAt = position(at)
      // On koffi's own thread: the main thread goes on while Windows reads.
      return new Promise((resolve, reject) => {
        NtReadFile.async(handle, null, null, null, io, into, length, offsetAt, null, (error: unknown, result: number) => {
          // The buffers stay referenced here until the call is done.
          void [io, into, offsetAt]
          if (error !== null && error !== undefined) return reject(error instanceof Error ? error : new Error(String(error)))
          const status = result >>> 0
          if (status === STATUS_END_OF_FILE) return resolve(0)
          if (status !== STATUS_SUCCESS) {
            try {
              fail(status, 'reading')
            } catch (failure) {
              return reject(failure as Error)
            }
          }
          const read = Number(io.readBigUInt64LE(8))
          into.copy(buffer, offset, 0, read)
          resolve(read)
        })
      })
    },
    pathOf(handle) {
      let size = 1024
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const out = Buffer.alloc(size * 2)
        const length = GetFinalPathNameByHandleW(valueOf(handle), out, size, 0) as number
        if (length === 0) return undefined
        if (length < size) return dosPath(out.subarray(0, length * 2).toString('utf16le'))
        size = length + 1
      }
      return undefined
    },
  }
}
