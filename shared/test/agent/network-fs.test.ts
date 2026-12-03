import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { networkFileSystemFindings, networkFileSystemOf } from '../../src/agent/network-fs.ts'

describe('a data folder on a network file system', () => {
  it('is told by the type statfs gives, on Linux only', async () => {
    // The temporary folder of the tests is on a local disk.
    await expect(networkFileSystemOf(tmpdir())).resolves.toBeUndefined()
    await expect(networkFileSystemOf('/nonexistent/folder')).resolves.toBeUndefined()
    await expect(networkFileSystemOf(tmpdir(), 'darwin')).resolves.toBeUndefined()
  })

  it('is a warning that says why and what to do; a local folder is none', async () => {
    await expect(networkFileSystemFindings('/home/you/.local/share/fieldbook', async () => undefined)).resolves.toEqual([])
    await expect(networkFileSystemFindings('/home/you/.local/share/fieldbook', async () => 'CIFS (SMB)')).resolves.toEqual([
      {
        code: 'network-file-system',
        warning: true,
        message:
          "Fieldbook's data folder, /home/you/.local/share/fieldbook, is on a network file system (CIFS (SMB)). Fieldbook keeps one agent per Fieldbook home by looking at the processes of this computer, so a second computer using the same home could run an agent of its own on the same dsh home at the same time. Use this Fieldbook home from one computer at a time, or give each computer its own (FIELDBOOK_HOME, or XDG_DATA_HOME, on a local disk).",
      },
    ])
  })
})
