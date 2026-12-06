// The handle-relative operations of a POSIX system (macOS's `at` method), through koffi: openat, mkdirat, renameat,
// unlinkat, symlinkat, fstatat, readlinkat and fchmodat relative to folder descriptors held open, every open with O_NOFOLLOW and O_CLOEXEC
// (and on macOS 11 and later O_NOFOLLOW_ANY, which refuses a link anywhere in the path), fcntl(F_GETPATH) to name an
// opened file back. The descriptors are ordinary ones of this process: Node's fs reads, writes, syncs and stats them.
//
// Linux has its own way (/proc/self/fd, no-follow.ts) and keeps it; the Linux constants here are so that this same code
// is tested on Linux as well as on a Mac.
import { closeSync, fchmodSync, fstatSync, fsyncSync, read, readlinkSync, statfsSync, writeSync } from 'node:fs'
import { constants as osConstants, release } from 'node:os'
import { heldError } from './held.ts'
import type { EntryStatus, FolderTimes, HeldFiles, HeldHandle, Look, OpenedInfo } from './held.ts'
import type { Koffi, NativeFunction } from './koffi.ts'

interface Constants {
  readonly O_RDONLY: number
  readonly O_WRONLY: number
  readonly O_NONBLOCK: number
  readonly O_CREAT: number
  readonly O_EXCL: number
  readonly O_NOFOLLOW: number
  readonly O_DIRECTORY: number
  readonly O_CLOEXEC: number
  /** 0 where the system has none. */
  readonly O_NOFOLLOW_ANY: number
  readonly AT_FDCWD: number
  readonly AT_SYMLINK_NOFOLLOW: number
  readonly AT_REMOVEDIR: number
  /** Where st_mode is in struct stat, and how wide. */
  readonly modeOffset: number
  readonly modeBytes: 2 | 4
  /** st_dev: macOS's is a signed 32-bit dev_t (at 0), Linux's an unsigned 64-bit one. */
  readonly devBytes: 4 | 8
  /** Where st_size (64 bits) and st_mtim (64-bit seconds, then nanoseconds) are in struct stat. st_ino is at 8. */
  readonly sizeOffset: number
  readonly mtimeOffset: number
}

/** macOS's (the SDK's sys/fcntl.h, sys/stat.h; the same on arm64 and x86_64). */
const DARWIN: Omit<Constants, 'O_NOFOLLOW_ANY'> = {
  O_RDONLY: 0,
  O_WRONLY: 0x1,
  O_NONBLOCK: 0x4,
  O_CREAT: 0x200,
  O_EXCL: 0x800,
  O_NOFOLLOW: 0x100,
  O_DIRECTORY: 0x100000,
  O_CLOEXEC: 0x1000000,
  AT_FDCWD: -2,
  AT_SYMLINK_NOFOLLOW: 0x20,
  AT_REMOVEDIR: 0x80,
  // struct stat (64-bit inodes): dev_t st_dev (4), mode_t st_mode (2), nlink_t st_nlink (2), ino_t st_ino (8), uid,
  // gid, rdev (4 each), 4 of padding, then the timespecs of access (32), modification (48), change and birth, then
  // off_t st_size (96).
  modeOffset: 4,
  modeBytes: 2,
  devBytes: 4,
  sizeOffset: 96,
  mtimeOffset: 48,
}

/** O_NOFOLLOW_ANY: macOS 11 (Darwin 20) and later. */
const O_NOFOLLOW_ANY = 0x20000000
/** fcntl's F_GETPATH, and the size of the buffer it fills (MAXPATHLEN). */
const F_GETPATH = 50
const MAXPATHLEN = 1024

function linuxConstants(arch: string): Constants {
  const arm = arch === 'arm64'
  return {
    O_RDONLY: 0,
    O_WRONLY: 0o1,
    O_NONBLOCK: 0o4000,
    O_CREAT: 0o100,
    O_EXCL: 0o200,
    O_NOFOLLOW: arm ? 0o100000 : 0o400000,
    O_DIRECTORY: arm ? 0o40000 : 0o200000,
    O_CLOEXEC: 0o2000000,
    O_NOFOLLOW_ANY: 0,
    AT_FDCWD: -100,
    AT_SYMLINK_NOFOLLOW: 0x100,
    AT_REMOVEDIR: 0x200,
    // x86_64: st_dev (8), st_ino (8), st_nlink (8), st_mode (4); arm64: st_dev (8), st_ino (8), st_mode (4). Both:
    // st_size at 48, st_mtim at 88.
    modeOffset: arm ? 16 : 24,
    modeBytes: 4,
    devBytes: 8,
    sizeOffset: 48,
    mtimeOffset: 88,
  }
}

/** Whether this macOS has O_NOFOLLOW_ANY (Darwin 20, macOS 11, and later). */
export function hasNoFollowAny(darwinRelease: string = release()): boolean {
  return Number(darwinRelease.split('.')[0]) >= 20
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

/** errno's names by number, as this system numbers them. */
const ERRNO_NAMES = new Map(Object.entries(osConstants.errno).map(([name, value]) => [value, name]))

class Descriptor implements HeldHandle {
  #fd: number
  constructor(fd: number) {
    this.#fd = fd
  }
  get fd(): number {
    if (this.#fd < 0) throw heldError('EBADF', 'it was closed')
    return this.#fd
  }
  close(): void {
    if (this.#fd < 0) return
    const fd = this.#fd
    this.#fd = -1
    closeSync(fd)
  }
}

function fdOf(handle: HeldHandle): number {
  if (!(handle instanceof Descriptor)) throw heldError('EBADF', 'not a descriptor of this method')
  return handle.fd
}

/** One part of a path, never empty, `.`, `..`, or with a separator or NUL. */
function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) throw heldError('EINVAL', `"${name}" is not one name`)
}

/** Code points HFS+ ignores in names: a name that is `.git` without them names `.git` there. */
const IGNORED = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g

/**
 * The `at` method: macOS's calls (or, for the tests, Linux's).
 * @param platform - whose constants: this process's when left out.
 */
export function posixFiles(koffi: Koffi, { platform = process.platform, arch = process.arch, darwinRelease }: { platform?: NodeJS.Platform; arch?: string; darwinRelease?: string } = {}): HeldFiles {
  if (platform !== 'darwin' && platform !== 'linux') throw heldError('ENOTSUP', `no POSIX calls for ${platform}`)
  const darwin = platform === 'darwin'
  const c: Constants = darwin ? { ...DARWIN, O_NOFOLLOW_ANY: hasNoFollowAny(darwinRelease) ? O_NOFOLLOW_ANY : 0 } : linuxConstants(arch)
  const libc = koffi.load(darwin ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6')
  const bind = (definition: string): NativeFunction => libc.func(definition)
  const openat = bind('int openat(int fd, const char *path, int flags, ...)')
  const mkdirat = bind('int mkdirat(int fd, const char *path, int mode)')
  const renameat = bind('int renameat(int fromfd, const char *from, int tofd, const char *to)')
  const unlinkat = bind('int unlinkat(int fd, const char *path, int flags)')
  const symlinkat = bind('int symlinkat(const char *target, int fd, const char *path)')
  // macOS on Intel has two: the one with 64-bit inodes is named so.
  const fstatat = libc.func('__cdecl', darwin && arch === 'x64' ? 'fstatat$INODE64' : 'fstatat', 'int', ['int', 'const char *', 'void *', 'int'])
  const fcntl = darwin ? bind('int fcntl(int fd, int cmd, ...)') : undefined
  const readlinkat = bind('intptr_t readlinkat(int fd, const char *path, void *buf, size_t size)')
  const fchmodat = bind(`int fchmodat(int fd, const char *path, ${darwin ? 'uint16_t' : 'uint32_t'} mode, int flags)`)
  // A rename that never replaces what is at the new name: renameatx_np with RENAME_EXCL on macOS, renameat2 with
  // RENAME_NOREPLACE on Linux (glibc 2.28 and later).
  const renameExclusive: NativeFunction = darwin
    ? bind('int renameatx_np(int fromfd, const char *from, int tofd, const char *to, unsigned int flags)')
    : bind('int renameat2(int fromfd, const char *from, int tofd, const char *to, unsigned int flags)')
  const RENAME_EXCLUSIVE = darwin ? 0x4 : 0x1

  const fail = (call: string, name: string): never => {
    const errno = koffi.errno()
    throw heldError(ERRNO_NAMES.get(errno) ?? `E${errno}`, `${call} ${name}`)
  }
  // How O_NOFOLLOW_ANY is asked for: in place of O_NOFOLLOW ('instead': what GitHub's macOS runner takes; it refuses the
  // two together with EINVAL), beside it, or (where this macOS refuses both) not at all, O_NOFOLLOW alone, which is
  // enough for one name relative to a held folder. Learnt on the first open.
  const ways = c.O_NOFOLLOW_ANY === 0 ? ['none'] : ['instead', 'beside', 'none']
  let way = 0
  const withWay = (flags: number): number => {
    if (!(flags & c.O_NOFOLLOW) || ways[way] === 'none') return flags
    return ways[way] === 'instead' ? (flags & ~c.O_NOFOLLOW) | c.O_NOFOLLOW_ANY : flags | c.O_NOFOLLOW_ANY
  }
  const open = (dir: number, name: string, flags: number, mode = 0): number => {
    for (;;) {
      const fd = openat(dir, name, withWay(flags) | c.O_CLOEXEC, 'int', mode) as number
      if (fd >= 0) return fd
      if (ERRNO_NAMES.get(koffi.errno()) !== 'EINVAL' || way === ways.length - 1 || !(flags & c.O_NOFOLLOW)) return fail('openat', name)
      way += 1
    }
  }

  /** struct stat, read as Node reads it (libuv: dev and ino as unsigned 64-bit; times as seconds * 1000 + ns / 1e6). */
  const parse = (status: Buffer): EntryStatus => {
    const mode = c.modeBytes === 2 ? status.readUInt16LE(c.modeOffset) : status.readUInt32LE(c.modeOffset)
    const type = mode & S_IFMT
    return {
      kind: type === S_IFLNK ? 'link' : type === S_IFDIR ? 'folder' : type === S_IFREG ? 'file' : 'other',
      dev: c.devBytes === 4 ? BigInt.asUintN(64, BigInt(status.readInt32LE(0))) : status.readBigUInt64LE(0),
      ino: status.readBigUInt64LE(8),
      mode,
      size: Number(status.readBigInt64LE(c.sizeOffset)),
      mtimeMs: Number(status.readBigInt64LE(c.mtimeOffset)) * 1000 + Number(status.readBigInt64LE(c.mtimeOffset + 8)) / 1_000_000,
    }
  }
  const statAt = (dir: number, name: string): EntryStatus => {
    const status = Buffer.alloc(256)
    if ((fstatat(dir, name, status, c.AT_SYMLINK_NOFOLLOW) as number) !== 0) fail('fstatat', name)
    return parse(status)
  }

  return {
    system: darwin ? 'darwin' : 'linux',
    describe: () => `O_NOFOLLOW_ANY: ${c.O_NOFOLLOW_ANY === 0 ? 'not on this system' : ways[way] === 'none' ? 'refused (EINVAL), O_NOFOLLOW alone' : `${ways[way]} O_NOFOLLOW`}`,
    refusal(name) {
      if (darwin && name.replace(IGNORED, '').toLowerCase() === '.git') return 'Its name is .git on this Mac.'
      return undefined
    },
    openTop(path) {
      return new Descriptor(open(c.AT_FDCWD, path, c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW))
    },
    openFolder(parent, name) {
      checkName(name)
      return new Descriptor(open(fdOf(parent), name, c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW))
    },
    makeFolder(parent, name) {
      checkName(name)
      if ((mkdirat(fdOf(parent), name, 0o755) as number) !== 0) fail('mkdirat', name)
    },
    look(parent, name): Look {
      checkName(name)
      const status = Buffer.alloc(256)
      if ((fstatat(fdOf(parent), name, status, c.AT_SYMLINK_NOFOLLOW) as number) !== 0) {
        const errno = ERRNO_NAMES.get(koffi.errno())
        if (errno === 'ENOENT') return { kind: 'missing' }
        if (errno === 'EACCES') return { kind: 'other' }
        return fail('fstatat', name)
      }
      const mode = c.modeBytes === 2 ? status.readUInt16LE(c.modeOffset) : status.readUInt32LE(c.modeOffset)
      const type = mode & S_IFMT
      if (type === S_IFLNK) return { kind: 'link' }
      if (type === S_IFDIR) return { kind: 'folder' }
      if (type === S_IFREG) return { kind: 'file', mode: mode & 0o7777 }
      return { kind: 'other' }
    },
    writeReplacing(parent, name, temp, content, mode) {
      checkName(name)
      checkName(temp)
      const dir = fdOf(parent)
      // Made new, never opened through what is there: O_EXCL with O_CREAT fails on a link as on a file.
      const fd = open(dir, temp, c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, 0o600)
      try {
        try {
          for (let done = 0; done < content.length; ) done += writeSync(fd, content, done, content.length - done)
          fchmodSync(fd, mode)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        if ((renameat(dir, temp, dir, name) as number) !== 0) fail('renameat', name)
      } catch (error) {
        unlinkat(dir, temp, 0)
        throw error
      }
    },
    linkReplacing(parent, name, temp, target) {
      checkName(name)
      checkName(temp)
      const dir = fdOf(parent)
      if ((symlinkat(target, dir, temp) as number) !== 0) fail('symlinkat', temp)
      if ((renameat(dir, temp, dir, name) as number) !== 0) {
        const error = heldError(ERRNO_NAMES.get(koffi.errno()) ?? 'EIO', `renameat ${name}`)
        unlinkat(dir, temp, 0)
        throw error
      }
    },
    rename(parent, from, to) {
      checkName(from)
      checkName(to)
      const dir = fdOf(parent)
      // A link is renamed itself; something already at `to` makes it fail (EEXIST), never replaced.
      if ((renameExclusive(dir, from, dir, to, RENAME_EXCLUSIVE) as number) !== 0) fail('rename', from)
    },
    remove(parent, name) {
      checkName(name)
      if ((unlinkat(fdOf(parent), name, 0) as number) !== 0) fail('unlinkat', name)
    },
    removeFolder(above, name, self) {
      checkName(name)
      // Only while the name is still the folder held (st_ino, at 8 in struct stat on these systems): never another
      // put there meanwhile. It can only be another of the project's, in the folder held above; this is a second guard.
      const status = Buffer.alloc(256)
      if ((fstatat(fdOf(above), name, status, c.AT_SYMLINK_NOFOLLOW) as number) !== 0) fail('fstatat', name)
      if (status.readBigUInt64LE(8) !== fstatSync(fdOf(self), { bigint: true }).ino) throw heldError('ESTALE', `${name} is another folder now`)
      if ((unlinkat(fdOf(above), name, c.AT_REMOVEDIR) as number) !== 0) fail('unlinkat', name)
    },
    folderTimes(folder): FolderTimes {
      const status = fstatSync(fdOf(folder))
      return { birthtimeMs: status.birthtimeMs, ctimeMs: status.ctimeMs, dev: status.dev }
    },
    async isOverlay(folder) {
      if (darwin) return false
      try {
        return Number(statfsSync(`/proc/self/fd/${fdOf(folder)}`).type) === 0x794c7630
      } catch {
        return true
      }
    },
    openToRead(parent, name) {
      checkName(name)
      return new Descriptor(open(fdOf(parent), name, c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK))
    },
    info(file): OpenedInfo {
      const status = fstatSync(fdOf(file))
      return { kind: status.isFile() ? 'file' : status.isDirectory() ? 'folder' : 'other', size: status.size }
    },
    read(file, buffer, offset, length, position) {
      const fd = fdOf(file)
      return new Promise((resolve, reject) => read(fd, buffer, offset, length, position, (error, bytes) => (error === null ? resolve(bytes) : reject(error))))
    },
    status(parent, name) {
      checkName(name)
      return statAt(fdOf(parent), name)
    },
    statusOf(handle) {
      const fd = fdOf(handle)
      const exact = fstatSync(fd, { bigint: true })
      const status = fstatSync(fd)
      return {
        kind: status.isSymbolicLink() ? 'link' : status.isDirectory() ? 'folder' : status.isFile() ? 'file' : 'other',
        dev: BigInt.asUintN(64, exact.dev),
        ino: BigInt.asUintN(64, exact.ino),
        mode: status.mode,
        size: status.size,
        mtimeMs: status.mtimeMs,
      }
    },
    readLink(parent, name) {
      checkName(name)
      const target = Buffer.alloc(MAXPATHLEN * 4)
      const length = Number(readlinkat(fdOf(parent), name, target, target.length))
      if (length < 0) fail('readlinkat', name)
      return target.subarray(0, length).toString('utf8')
    },
    setMode(parent, name, mode) {
      checkName(name)
      if ((fchmodat(fdOf(parent), name, mode & 0o7777, c.AT_SYMLINK_NOFOLLOW) as number) !== 0) fail('fchmodat', name)
    },
    setModeOf(handle, mode) {
      fchmodSync(fdOf(handle), mode & 0o7777)
    },
    pathOf(handle) {
      const fd = fdOf(handle)
      if (fcntl === undefined) return linuxPathOf(fd)
      const path = Buffer.alloc(MAXPATHLEN)
      if ((fcntl(fd, F_GETPATH, 'void *', path) as number) !== 0) return undefined
      const end = path.indexOf(0)
      const text = path.subarray(0, end < 0 ? path.length : end).toString('utf8')
      return text.startsWith('/') ? text : undefined
    },
  }
}

/** Linux's name for a descriptor, by /proc (as the attach guard's openedPath). */
function linuxPathOf(fd: number): string | undefined {
  try {
    const path = readlinkSync(`/proc/self/fd/${fd}`)
    return path.startsWith('/') && !path.endsWith(' (deleted)') ? path : undefined
  } catch {
    return undefined
  }
}
