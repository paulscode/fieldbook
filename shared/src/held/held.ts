// Handle-relative file operations for macOS and Windows (DESIGN-platforms §7.4): what Linux does through
// /proc/self/fd/<fd>/<name> (no-follow.ts), done by the system's own calls relative to a folder held open, so that a
// folder on the way swapped for a link at any moment can never send an open, a write, a rename or a removal out of the
// folder. Each system's calls are reached through koffi, from Fieldbook's copy of dsh (load.ts):
//
// - macOS (`at`, posix.ts): openat, mkdirat, renameat, unlinkat, symlinkat, fstatat, readlinkat and fchmodat relative
//   to held descriptors, every open with O_NOFOLLOW (and O_NOFOLLOW_ANY), and fcntl(F_GETPATH) to name an opened file
//   back.
// - Windows (`nt`, windows.ts): NtCreateFile relative to a held folder's handle (OBJECT_ATTRIBUTES.RootDirectory), with
//   OBJ_DONT_REPARSE and FILE_OPEN_REPARSE_POINT (a reparse point found is refused, never followed), renames and
//   removals through NtSetInformationFile on handles opened that way, GetFinalPathNameByHandleW to name one back; each
//   folder held without sharing delete, so that nobody can rename it while it is held.
//
// Every name handed to these is one part of a path (no separator), checked by `refusal` first.

/** A folder or file held open by a method: only the method that opened it can use it. */
export interface HeldHandle {
  /** Close it; closing twice does nothing. */
  close(): void
}

/** What is at a name in a held folder, the name itself looked at (a link is a link, never what it leads to). */
export type Look =
  | { readonly kind: 'missing' }
  | { readonly kind: 'link' }
  | { readonly kind: 'folder' }
  /** `mode`: its permission bits, where the system has them. */
  | { readonly kind: 'file'; readonly mode: number | undefined }
  /** Something else, or what it is cannot be told (no permission). */
  | { readonly kind: 'other' }

/** What an opened file is, from its handle. */
export interface OpenedInfo {
  readonly kind: 'file' | 'folder' | 'other'
  readonly size: number
}

/** A folder's times and device, from its handle, as Node's Stats has them. */
export interface FolderTimes {
  readonly birthtimeMs: number
  readonly ctimeMs: number
  readonly dev: number
}

/**
 * What an entry is, from the system's stat of it (the name itself, never what a link leads to; or an open file).
 * `dev` and `ino` exactly, unsigned, as the system gives them; the rest as Node's Stats has them, so that an identity
 * made of these is the one made of Node's Stats of the same entry (nested-git.ts).
 */
export interface EntryStatus {
  readonly kind: 'file' | 'folder' | 'link' | 'other'
  readonly dev: bigint
  readonly ino: bigint
  /** st_mode, its type bits included. */
  readonly mode: number
  readonly size: number
  readonly mtimeMs: number
}

/**
 * One system's handle-relative operations. Each throws an Error with a Node-like `code` (ENOENT, ELOOP, ENOTDIR,
 * EEXIST, EISDIR, ENOTEMPTY, EACCES, EBUSY, ENOSPC, ENOTSUP, EINVAL...) when the system refuses.
 */
export interface HeldFiles {
  /** The system it is for. */
  readonly system: 'darwin' | 'linux' | 'win32'
  /** How it works here, in words, for the tests' logs. */
  describe?(): string
  /** Why a name cannot be used as it is on this system (one that could reach something other than itself), or none. */
  refusal(name: string): string | undefined
  /** Open a folder by its absolute real path, no link at its end (macOS: nowhere on it). */
  openTop(path: string): HeldHandle
  /** Open the folder `name` in a held folder, never through a link. ELOOP or ENOTDIR when it is not a folder. */
  openFolder(parent: HeldHandle, name: string): HeldHandle
  /** Make the folder `name` in a held folder (EEXIST when something is there). */
  makeFolder(parent: HeldHandle, name: string): void
  /** What is at `name` in a held folder. */
  look(parent: HeldHandle, name: string): Look
  /**
   * Make `temp` in a held folder, new (it fails on anything there, a link too), write `content` in it, with `mode`
   * where the system has modes, to the disk, then rename it over `name` in the same folder: a link at `name` is
   * replaced, never written through. `temp` is removed when anything fails.
   */
  writeReplacing(parent: HeldHandle, name: string, temp: string, content: Buffer, mode: number): void
  /** The same with a link to `target` (ENOTSUP where links are not made). */
  linkReplacing(parent: HeldHandle, name: string, temp: string, target: string): void
  /**
   * Rename what is at `from` in a held folder (a file, a folder, a link itself: never what a link leads to) to `to` in
   * the same folder, where nothing is (EEXIST otherwise, where the system can tell; `to` is a new random name).
   */
  rename(parent: HeldHandle, from: string, to: string): void
  /** Remove the file or link `name` in a held folder; never a folder. */
  remove(parent: HeldHandle, name: string): void
  /** Remove the empty folder `name` of `above`, which is `self` (held), when it still is. */
  removeFolder(above: HeldHandle, name: string, self: HeldHandle): void
  /** A held folder's times and device. */
  folderTimes(folder: HeldHandle): FolderTimes
  /** Whether a held folder is on an overlay file system (only Linux has them). */
  isOverlay(folder: HeldHandle): Promise<boolean>
  /**
   * Open the file `name` in a held folder to read it, never through a link (ELOOP), without waiting on a pipe. A file
   * whose content is elsewhere (a cloud file's placeholder, on Windows) is opened for its content only with `hydrate`;
   * EAGAIN otherwise.
   */
  openToRead(parent: HeldHandle, name: string, options?: { readonly hydrate?: boolean }): HeldHandle
  /** What an opened file is. */
  info(file: HeldHandle): OpenedInfo
  /**
   * Read into `buffer` at `offset`, at most `length` bytes, from `position`: the bytes read, 0 at the end. Off the main
   * thread (libuv's pool, or koffi's), so that a slow disk does not hold up the process.
   */
  read(file: HeldHandle, buffer: Buffer, offset: number, length: number, position: number): Promise<number>
  /** Where the system has an open file or folder now, as an absolute path; `undefined` when it cannot be told. */
  pathOf(handle: HeldHandle): string | undefined
  // POSIX only (the `at` method): what Linux's /proc way does by a held folder's name, for moving a repository aside
  // (nested-git.ts). A held folder on POSIX can still be renamed, so a path to it may lead elsewhere by then: these
  // look at, read and change the very entry in the held folder. (Windows' holds pin the path itself: no sharing delete.)
  /** What is at `name` in a held folder, the name itself (fstatat, AT_SYMLINK_NOFOLLOW); ENOENT when nothing is. */
  status?(parent: HeldHandle, name: string): EntryStatus
  /** What a held file or folder is (fstat). */
  statusOf?(handle: HeldHandle): EntryStatus
  /** The target of the link `name` in a held folder (readlinkat). */
  readLink?(parent: HeldHandle, name: string): string
  /** Set the permission bits of `name` in a held folder, never through a link (fchmodat, AT_SYMLINK_NOFOLLOW). */
  setMode?(parent: HeldHandle, name: string, mode: number): void
  /** Set the permission bits of a held file or folder (fchmod). */
  setModeOf?(handle: HeldHandle, mode: number): void
}

/** An Error with a Node-like code. */
export function heldError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** The code of an error, as Node's are. */
export function codeOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

/** Close every handle, ignoring failures. */
export function closeEvery(handles: readonly HeldHandle[]): void {
  for (const handle of handles) {
    try {
      handle.close()
    } catch {
      // closed or gone: nothing to do
    }
  }
}
