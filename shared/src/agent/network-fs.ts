// Whether Fieldbook's data folder is on a network file system. agent.where and the locks that keep one agent per
// Fieldbook home tell a live supervisor by its process on this computer: a home on NFS or SMB, used from two
// computers at once, can have an agent on each, each with a dsh on the one dsh home. The supervisor warns of it in its
// status (a finding with `warning`), and `fieldbook doctor` reports it on a line of its own.
import { statfs } from 'node:fs/promises'
import type { CheckFinding } from './files.ts'

/**
 * Network file systems by the magic number Linux's statfs gives (f_type; linux/magic.h and the file systems' own
 * sources). FUSE is left out: sshfs is one, but so are many file systems on this computer's own disks.
 */
const NETWORK_FILE_SYSTEMS: ReadonlyMap<number, string> = new Map([
  [0x6969, 'NFS'],
  [0xff534d42, 'CIFS (SMB)'],
  [0xfe534d42, 'SMB2'],
  [0x517b, 'SMB'],
  [0x564c, 'NCP (NetWare)'],
  [0x5346414f, 'AFS'],
  [0x6b414653, 'AFS (kAFS)'],
  [0x00c36400, 'Ceph'],
  [0x73757245, 'Coda'],
  [0x01021997, '9P'],
  [0x0bd00bd0, 'Lustre'],
  [0x01161970, 'GFS2'],
  [0x7461636f, 'OCFS2'],
])

/**
 * File systems on this computer's own disks (or in its memory), by the same numbers: a folder on one is not on a
 * network file system. Any other, FUSE among them (sshfs is one), cannot be told.
 */
const LOCAL_FILE_SYSTEMS: ReadonlyMap<number, string> = new Map([
  [0xef53, 'ext4'],
  [0x58465342, 'XFS'],
  [0x9123683e, 'Btrfs'],
  [0x2fc12fc1, 'ZFS'],
  [0xf2f52010, 'F2FS'],
  [0xca451a4e, 'bcachefs'],
  [0x52654973, 'ReiserFS'],
  [0x3153464a, 'JFS'],
  [0x01021994, 'tmpfs'],
  [0x858458f6, 'ramfs'],
  [0x794c7630, 'overlayfs'],
  [0x0000f15f, 'eCryptfs'],
  [0x00004d44, 'FAT'],
  [0x2011bab0, 'exFAT'],
  [0x5346544e, 'NTFS'],
  [0x7366746e, 'NTFS'],
  [0x73717368, 'SquashFS'],
  [0x00009660, 'ISO 9660'],
  [0x15013346, 'UDF'],
  [0x0000482b, 'HFS+'],
  [0x00003434, 'NILFS'],
])

/** FUSE's number: a file system run by a program, which could be on another computer (sshfs) or not. */
const FUSE = 0x65735546

/** How long the look at a folder's file system may take: one on a server that is gone does not answer. */
export const FILE_SYSTEM_TIMEOUT_MS = 5000

/** What file system a folder is on: a network one, a local one, or one that cannot be told, and why. */
export type FileSystemKind = { readonly kind: 'network'; readonly name: string } | { readonly kind: 'local'; readonly name: string } | { readonly kind: 'unknown'; readonly why: string }

/**
 * What file system a folder is on, by the number Linux's statfs gives, within FILE_SYSTEM_TIMEOUT_MS.
 * @returns `unknown`, with why, for FUSE, a number not in either list, another system than Linux, a folder that
 * cannot be looked at, or one that did not answer in time.
 */
export async function fileSystemOf(
  folder: string,
  { platform = process.platform, timeoutMs = FILE_SYSTEM_TIMEOUT_MS, look = statfs }: { platform?: NodeJS.Platform; timeoutMs?: number; look?: (folder: string) => Promise<{ readonly type: number }> } = {},
): Promise<FileSystemKind> {
  if (platform !== 'linux') return { kind: 'unknown', why: `this cannot be told on ${platform}` }
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), timeoutMs)
  })
  try {
    const found = await Promise.race([look(folder).catch((error: unknown) => error as NodeJS.ErrnoException), late])
    if (found === 'late') return { kind: 'unknown', why: `its file system did not answer within ${Math.round(timeoutMs / 1000)} s` }
    if (found instanceof Error) return { kind: 'unknown', why: `it cannot be looked at (${found.code ?? found.message})` }
    const type = found.type >>> 0
    const network = NETWORK_FILE_SYSTEMS.get(type)
    if (network !== undefined) return { kind: 'network', name: network }
    const local = LOCAL_FILE_SYSTEMS.get(type)
    if (local !== undefined) return { kind: 'local', name: local }
    return { kind: 'unknown', why: type === FUSE ? 'it is on a FUSE file system, which may be on another computer (sshfs) or not' : `its file system (number 0x${type.toString(16)}) is not one Fieldbook knows` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The name of the network file system a folder is on, or `undefined` when it is not on one, or this cannot be told
 * (fileSystemOf).
 */
export async function networkFileSystemOf(folder: string, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const found = await fileSystemOf(folder, { platform })
  return found.kind === 'network' ? found.name : undefined
}

/** The warning for a data folder on a network file system; none when it is not on one. */
export async function networkFileSystemFindings(dataDir: string, find: (folder: string) => Promise<string | undefined> = networkFileSystemOf): Promise<CheckFinding[]> {
  const kind = await find(dataDir)
  if (kind === undefined) return []
  return [
    {
      code: 'network-file-system',
      warning: true,
      message: `Fieldbook's data folder, ${dataDir}, is on a network file system (${kind}). Fieldbook keeps one agent per Fieldbook home by looking at the processes of this computer, so a second computer using the same home could run an agent of its own on the same dsh home at the same time. Use this Fieldbook home from one computer at a time, or give each computer its own (FIELDBOOK_HOME, or XDG_DATA_HOME, on a local disk).`,
    },
  ]
}
