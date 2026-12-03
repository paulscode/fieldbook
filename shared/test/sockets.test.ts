import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findReachableSockets } from '../src/sockets.ts'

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
    root = mkdtempSync(join(tmpdir(), 'fb-sock-'))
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
    expect(found).toEqual({ sockets: [join(root, 'a', 'b', 'two.sock'), ...(asRoot ? [join(root, 'mine-only.sock')] : []), join(root, 'skip', 'skipped.sock'), join(root, 'top.sock')], complete: true })
    const deeper = await findReachableSockets({ roots: [root] })
    expect(deeper.sockets).toContain(join(root, 'a', 'b', 'c', 'd', 'four.sock'))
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

  it('says it did not finish when the time runs out', async () => {
    expect(await findReachableSockets({ roots: [root], timeLimitMs: 0 })).toEqual({ sockets: [], complete: false })
  })

  it('refuses a folder that is not given by its absolute path', async () => {
    await expect(findReachableSockets({ roots: ['relative'] })).rejects.toThrow('"relative" is not an absolute path')
    await expect(findReachableSockets({ roots: [root], exclude: ['skip'] })).rejects.toThrow('"skip" is not an absolute path')
  })
})
