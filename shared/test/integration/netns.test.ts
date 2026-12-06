// The network proxy's lookups and its judgement of this computer's own addresses, with the real resolver of the
// system (getaddrinfo) and real interfaces, in a namespace of their own (unshare -rnm, as the person: no root, and no
// route out). netns-helper.ts does the work there; this checks what it found. Skipped where unshare or ip cannot make
// such a namespace.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const UNSHARE = ['/usr/bin/unshare', '/bin/unshare'].find((path) => existsSync(path))
const IP = ['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip', '/bin/ip'].find((path) => existsSync(path))
const HELPER = fileURLToPath(new URL('./netns-helper.ts', import.meta.url))
const usable =
  UNSHARE !== undefined && IP !== undefined && spawnSync(UNSHARE, ['-rnm', IP, 'link', 'add', 'd0', 'type', 'dummy'], { encoding: 'utf8', timeout: 10_000 }).status === 0

describe.skipIf(!usable)('the proxy in a namespace of its own, with the real resolver and real interfaces', () => {
  const root = mkdtempSync(join(tmpdir(), 'fbns-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('looks up no name nobody allowed or that was denied, never reaches this computer by its own addresses, and caps lookups that hang', () => {
    writeFileSync(join(root, 'resolv.conf'), 'nameserver 127.0.0.1\noptions timeout:5 attempts:2\n')
    writeFileSync(join(root, 'nsswitch.conf'), 'hosts: files dns\n')
    const script = [
      `${IP} link set lo up`,
      `${IP} link add d0 type dummy`,
      `${IP} addr add 8.8.4.4/32 dev d0`,
      `${IP} -6 addr add 2001:4860:4860::8888/128 dev d0 nodad`,
      `${IP} link set d0 up`,
      `mount --bind ${root}/resolv.conf /etc/resolv.conf`,
      `mount --bind ${root}/nsswitch.conf /etc/nsswitch.conf`,
      // As the supervisor is started (launch.ts, supervisorEnvironment): room on libuv's thread pool.
      `UV_THREADPOOL_SIZE=16 exec "$0" "$1" "$2"`,
    ].join(' && ')
    const ran = spawnSync(UNSHARE ?? 'unshare', ['-rnm', '/bin/sh', '-c', script, process.execPath, HELPER, root], { encoding: 'utf8', timeout: 120_000 })
    expect(ran.status, ran.stderr).toBe(0)
    const found = JSON.parse(ran.stdout.trim().split('\n').pop() ?? '{}') as {
      nobody: { reply: string; queries: string[] }
      denied: { replies: string[]; queries: string[] }
      own: Record<string, string>
      stall: { otherReply: string; otherMs: number; ownMs: number; busy: number; queriesForSlow: number }
    }
    // No query for a name nobody was there to allow, nor for one denied three times.
    expect(found.nobody.reply).toMatch(/ 403 /)
    expect(found.nobody.queries).toEqual([])
    expect(found.denied.replies).toEqual(['HTTP/1.1 403 Forbidden', 'HTTP/1.1 403 Forbidden', 'HTTP/1.1 403 Forbidden'])
    expect(found.denied.queries).toEqual([])
    // This computer's own addresses: refused, never the local service.
    for (const [target, reply] of Object.entries(found.own)) {
      expect(reply, target).toMatch(/^HTTP\/1\.1 403 /)
      expect(reply, target).not.toContain('LOCAL-SERVICE')
    }
    // Hanging lookups: two for the session at once (the rest refused with 503), and the supervisor's own lookup and
    // another session's go on meanwhile. On a loaded computer a lookup can give up early and free its slot for one
    // more waiter (more often the busier the computer: a CI runner saw four), so "the rest" is some of the six, never
    // more; the cap itself is the queries' count below, and this only shows that refusals happen.
    expect(found.stall.busy).toBeGreaterThanOrEqual(3)
    expect(found.stall.busy).toBeLessThanOrEqual(6)
    // The cap is two at once, not two in all: a lookup that gives up frees its slot for a waiter, which is then looked
    // up. So every name not refused was looked up, and no refused one was; what the cap is for, that the supervisor's
    // own lookups and another session's go on, is the timing below.
    expect(found.stall.queriesForSlow).toBe(8 - found.stall.busy)
    expect(found.stall.ownMs).toBeLessThan(2000)
    expect(found.stall.otherMs).toBeLessThan(20_000)
    expect(found.stall.otherReply).toMatch(/^HTTP\/1\.1 (403|503) /)
  }, 150_000)

  it("lets no session that keeps names that never answer looked up starve the supervisor's own lookups or another session's", () => {
    writeFileSync(join(root, 'resolv-slow.conf'), 'nameserver 127.0.0.1\nnameserver 127.0.0.2\nnameserver 127.0.0.3\noptions timeout:5 attempts:5\n')
    writeFileSync(join(root, 'nsswitch.conf'), 'hosts: files dns\n')
    writeFileSync(join(root, 'hosts'), '127.0.0.1 localhost\n127.0.0.9 outcrop.test\n')
    const script = [
      `${IP} link set lo up`,
      `mount --bind ${root}/resolv-slow.conf /etc/resolv.conf`,
      `mount --bind ${root}/nsswitch.conf /etc/nsswitch.conf`,
      `mount --bind ${root}/hosts /etc/hosts`,
      `UV_THREADPOOL_SIZE=16 exec "$0" "$1" "$2" stall`,
    ].join(' && ')
    const ran = spawnSync(UNSHARE ?? 'unshare', ['-rnm', '/bin/sh', '-c', script, process.execPath, HELPER, root], { encoding: 'utf8', timeout: 120_000 })
    expect(ran.status, ran.stderr).toBe(0)
    const found = JSON.parse(ran.stdout.trim().split('\n').pop() ?? '{}') as { checks: { own: number; other: number; reply: string }[]; tries: number }
    expect(found.checks).toHaveLength(2)
    for (const check of found.checks) {
      // The supervisor's own lookup (the hosts file, through getaddrinfo on the same pool): at once.
      expect(check.own).toBeLessThan(1000)
      // Another session's connection: an answer within the time a connection waits for a lookup.
      expect(check.other).toBeLessThan(12_000)
      expect(check.reply).toMatch(/^HTTP\/1\.1 (403|503) /)
    }
    expect(found.tries).toBeGreaterThan(3)
  }, 150_000)
})
