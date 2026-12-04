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
 * The name of the network file system a folder is on, or `undefined` when it is not on one, or this cannot be told
 * (another system than Linux, whose statfs numbers differ, or a folder that cannot be looked at).
 */
export async function networkFileSystemOf(folder: string, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (platform !== 'linux') return undefined
  try {
    const { type } = await statfs(folder)
    return NETWORK_FILE_SYSTEMS.get(type >>> 0)
  } catch {
    return undefined
  }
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
