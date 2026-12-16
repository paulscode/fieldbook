import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hiddenByRule } from '../src/sandbox-runner.ts'
import { findReachableSockets, searchRoots } from '../src/sockets.ts'
import { testFolder } from './test-folder.ts'

// Real sockets, each with a server listening on it, in a folder of the test's own. A socket's path must be short
// (about 108 bytes), so the names are.
describe.skipIf(process.platform !== 'linux')('findReachableSockets', () => {
  let root = ''
  const servers: Server[] = []
  const asRoot = process.getuid?.() === 0

  async function listen(path: string): Promise<void> {
    const server = createServer()
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(path, resolve))
  }

  beforeAll(async () => {
    root = mkdtempSync(join(testFolder(), 'fb-sock-'))
    mkdirSync(join(root, 'a', 'b', 'c', 'd'), { recursive: true })
    mkdirSync(join(root, 'closed'))
    mkdirSync(join(root, 'skip'))
    await listen(join(root, 'top.sock'))
    await listen(join(root, 'a', 'b', 'two.sock'))
    await listen(join(root, 'a', 'b', 'c', 'd', 'four.sock'))
    await listen(join(root, 'closed', 'in-closed.sock'))
    await listen(join(root, 'skip', 'skipped.sock'))
    await listen(join(root, 'mine-only.sock'))
    // Write permission on a socket is what connecting to it takes.
    chmodSync(join(root, 'mine-only.sock'), 0o555)
    chmodSync(join(root, 'closed'), 0o000)
    writeFileSync(join(root, 'plain.sock'), 'not a socket')
    symlinkSync(join(root, 'top.sock'), join(root, 'link.sock'))
    symlinkSync(join(root, 'a'), join(root, 'link-to-a'))
  })

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    chmodSync(join(root, 'closed'), 0o700)
    rmSync(root, { recursive: true, force: true })
  })

  it('finds the sockets this user may connect to, down to the depth asked, and follows no link', async () => {
    const found = await findReachableSockets({ roots: [root], maxDepth: 2 })
    // Two deep, with folders below that it did not look in: not complete, and it says why.
    expect(found).toEqual({ sockets: [join(root, 'a', 'b', 'two.sock'), ...(asRoot ? [join(root, 'mine-only.sock')] : []), join(root, 'skip', 'skipped.sock'), join(root, 'top.sock')], complete: false, stopped: 'depth' })
    const deeper = await findReachableSockets({ roots: [root] })
    expect(deeper.sockets).toContain(join(root, 'a', 'b', 'c', 'd', 'four.sock'))
    expect(deeper.complete).toBe(true)
    expect(deeper.sockets.some((socket) => socket.includes('link'))).toBe(false)
    expect((await findReachableSockets({ roots: [root], maxDepth: 0 })).sockets).toEqual([...(asRoot ? [join(root, 'mine-only.sock')] : []), join(root, 'top.sock')])
  })

  it.skipIf(asRoot)('passes over a folder it cannot read, and a socket it may not write to', async () => {
    const { sockets } = await findReachableSockets({ roots: [root] })
    expect(sockets).not.toContain(join(root, 'closed', 'in-closed.sock'))
    expect(sockets).not.toContain(join(root, 'mine-only.sock'))
  })

  it('looks in no folder it is told to leave out, nor in /proc, /sys, /dev, /run or /tmp', async () => {
    expect((await findReachableSockets({ roots: [root], exclude: [join(root, 'skip')] })).sockets).not.toContain(join(root, 'skip', 'skipped.sock'))
    for (const folder of ['/proc', '/sys', '/dev', '/run', '/tmp', '/run/user']) {
      expect(await findReachableSockets({ roots: [folder] }), folder).toEqual({ sockets: [], complete: true })
    }
    const top = await findReachableSockets({ roots: ['/'], maxDepth: 1, timeLimitMs: 20_000 })
    expect(top.sockets.filter((socket) => /^\/(proc|sys|dev|run|tmp)\//.test(socket))).toEqual([])
  })

  it('reads each folder once, however many roots lead to it, and counts depth from / when asked', async () => {
    const twice = await findReachableSockets({ roots: [root, join(root, 'a'), join(root, 'a', 'b')], maxDepth: 1 })
    // a/b is a root of its own: its sockets are found, at its depth 0, though a/ only went one deep.
    expect(twice.sockets).toContain(join(root, 'a', 'b', 'two.sock'))
    const depth = root.split('/').filter((name) => name !== '').length
    const fromSlash = await findReachableSockets({ roots: [root, join(root, 'a', 'b')], maxDepth: depth + 1, fromSlash: true })
    // From /, a/b is deeper than the limit: not looked in, whichever root leads there.
    expect(fromSlash.sockets).toContain(join(root, 'top.sock'))
    expect(fromSlash.sockets).not.toContain(join(root, 'a', 'b', 'two.sock'))
  })

  it('leaves out a socket whose name holds a line break, which no list of one path a line could name', async () => {
    const odd = join(root, 'odd\nname.sock')
    await listen(odd)
    try {
      const { sockets } = await findReachableSockets({ roots: [root] })
      expect(sockets.some((socket) => socket.includes('\n'))).toBe(false)
    } finally {
      await new Promise((resolve) => servers.pop()?.close(resolve))
    }
  })

  it('says it did not finish when the time runs out', async () => {
    expect(await findReachableSockets({ roots: [root], timeLimitMs: 0 })).toEqual({ sockets: [], complete: false, stopped: 'time' })
    // What it had begun when the time was up fails later (the folder gone): handled, not an unhandled rejection.
    const unhandled: unknown[] = []
    const note = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', note)
    try {
      expect((await findReachableSockets({ roots: [join(root, 'not-there')], timeLimitMs: 0 })).stopped).toBe('time')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', note)
    }
  })

  it('refuses a folder that is not given by its absolute path', async () => {
    await expect(findReachableSockets({ roots: ['relative'] })).rejects.toThrow('"relative" is not an absolute path')
    await expect(findReachableSockets({ roots: [root], exclude: ['skip'] })).rejects.toThrow('"skip" is not an absolute path')
  })
})

describe('where the search for sockets looks', () => {
  const MOUNTINFO = [
    '22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw',
    '23 22 0:21 / /proc rw,nosuid shared:12 - proc proc rw',
    '24 22 0:22 / /sys rw shared:2 - sysfs sysfs rw',
    '25 22 0:5 / /dev rw shared:3 - devtmpfs udev rw',
    '26 25 0:23 / /dev/pts rw shared:4 - devpts devpts rw',
    '27 22 0:25 / /run rw shared:5 - tmpfs tmpfs rw',
    '28 27 0:26 / /run/user/1000 rw shared:6 - tmpfs tmpfs rw',
    '29 22 0:27 / /tmp rw shared:7 - tmpfs tmpfs rw',
    '30 22 8:17 / /mnt/data rw shared:8 - ext4 /dev/sdb1 rw',
    '31 22 8:33 / /media/you/USB\\040KEY rw shared:9 - vfat /dev/sdc1 rw',
    '32 22 0:44 / /nix/store ro shared:10 - ext4 /dev/sda2 rw',
    '33 22 0:45 / /var/lib/docker/overlay2/abc/merged rw shared:11 - overlay overlay rw',
    '',
  ].join('\n')

  it('is every file system mounted but those in /proc, /sys, /dev, /run and /tmp, and the home folder', async () => {
    expect(await searchRoots('/home/you', MOUNTINFO)).toEqual(['/', '/home/you', '/media/you/USB KEY', '/mnt/data', '/nix/store', '/var/lib/docker/overlay2/abc/merged'])
    expect(await searchRoots(undefined, '')).toEqual(['/'])
    // This computer's own: / at least, and nothing the sandbox empties or the kernel makes up.
    const here = await searchRoots(undefined)
    expect(here).toContain('/')
    expect(here.filter((root) => /^\/(proc|sys|dev|run|tmp)(\/|$)/.test(root))).toEqual([])
  })

  it("leaves out the sockets the sandbox hides by its rule for the home's ssh and gpg folders, and only those", () => {
    expect(hiddenByRule('/home/you/.ssh/cm-you@host:22', '/home/you')).toBe(true)
    expect(hiddenByRule('/home/you/.ssh/sockets/abc', '/home/you')).toBe(true)
    expect(hiddenByRule('/home/you/.gnupg/S.gpg-agent', '/home/you')).toBe(true)
    // Names that begin with a dot as well: the script expands them too.
    expect(hiddenByRule('/home/you/.ssh/cm/.m4', '/home/you')).toBe(true)
    expect(hiddenByRule('/home/you/.ssh/.cm/m5', '/home/you')).toBe(true)
    expect(hiddenByRule('/home/you/.gnupg/sub/m7', '/home/you')).toBe(false)
    expect(hiddenByRule('/home/you/.ssh/a/b/c', '/home/you')).toBe(false)
    expect(hiddenByRule('/home/you/.electrum/daemon_rpc_socket', '/home/you')).toBe(false)
    expect(hiddenByRule('/home/other/.ssh/cm', '/home/you')).toBe(false)
    expect(hiddenByRule('/home/you/.ssh/cm', undefined)).toBe(false)
  })
})
