// Run by netns.test.ts inside a namespace of its own (unshare -rnm): no route out, a dummy interface with addresses
// that would be on the internet (8.8.4.4 and 2001:4860:4860::8888, here this computer's own), and a resolver that is a
// UDP server of this script's, on 127.0.0.1:53, which records each query and never answers. The proxy is the real one,
// with its real lookups (dns.lookup, getaddrinfo, on libuv's thread pool) and its real judgement of addresses. Prints
// what it found as one line of JSON.
import dgram from 'node:dgram'
import { lookup } from 'node:dns/promises'
import net from 'node:net'
import { NetworkPolicy } from '../../src/proxy/policy.ts'
import { lookupAll } from '../../src/proxy/network.ts'
import { SessionProxy } from '../../src/proxy/server.ts'

const dir = process.argv[2] ?? ''
const queries: string[] = []
const dns = dgram.createSocket('udp4')
dns.on('message', (message: Buffer) => {
  const parts: string[] = []
  for (let at = 12; message[at] !== undefined && message[at] !== 0; at += (message[at] ?? 0) + 1) parts.push(message.subarray(at + 1, at + 1 + (message[at] ?? 0)).toString())
  queries.push(parts.join('.'))
})
await new Promise<void>((resolve) => dns.bind(53, '127.0.0.1', resolve))
// A service of this computer's, on every address it has.
const service = net.createServer((socket) => socket.end('LOCAL-SERVICE\n'))
await new Promise<void>((resolve) => service.listen(9999, '::', resolve))

function ask(path: string, line: string, ms = 4000): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(path)
    let got = ''
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(got === '' ? '(no reply)' : got)
    }, ms)
    socket.on('data', (chunk) => {
      got += chunk.toString()
      if (got.includes('\r\n\r\n') || got.includes('LOCAL-SERVICE')) {
        clearTimeout(timer)
        socket.destroy()
        resolve(got)
      }
    })
    socket.on('connect', () => socket.write(line))
    socket.on('error', (error) => {
      clearTimeout(timer)
      resolve(`error ${error.message}`)
    })
  })
}
const firstLine = (text: string): string => text.split('\r\n')[0] ?? ''

const result: Record<string, unknown> = {}

// With a resolver that is slow as well as silent (three servers, five tries each), and a hosts file that names the
// Outcrop server: a session that keeps names that never answer looked up, giving each up and asking again, may take
// no more than its share of the thread pool; the supervisor's own lookups and another session's go on.
if (process.argv[3] === 'stall') {
  const policy = new NetworkPolicy({ mode: 'every-site', resolve: lookupAll, sessionInfo: async (session) => ({ root: session, folder: '/f' }) })
  const hostile = await SessionProxy.listen({ socketPath: `${dir}/h`, sessionId: 'h', policy })
  const other = await SessionProxy.listen({ socketPath: `${dir}/o`, sessionId: 'o', policy })
  let stop = false
  let tries = 0
  const loop = async (): Promise<void> => {
    while (!stop) {
      const reply = await ask(`${dir}/h`, `CONNECT hang${tries++}.exfil.example:443 HTTP/1.1\r\n\r\n`, 60_000)
      if (reply.startsWith('HTTP/1.1 503')) await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  void loop()
  void loop()
  void loop()
  const checks: { own: number; other: number; reply: string }[] = []
  for (const wait of [5000, 20_000]) {
    await new Promise((resolve) => setTimeout(resolve, wait))
    let started = Date.now()
    await lookup('outcrop.test')
    const own = Date.now() - started
    started = Date.now()
    const reply = firstLine(await ask(`${dir}/o`, 'CONNECT outcrop.test:443 HTTP/1.1\r\n\r\n', 60_000))
    checks.push({ own, other: Date.now() - started, reply })
  }
  stop = true
  process.stdout.write(`${JSON.stringify({ checks, tries, queries: queries.length })}\n`)
  await hostile.close()
  await other.close()
  process.exit(0)
}

// 1. Ask per site, nobody to ask: no query leaves for a name nobody allowed; nor for one denied, however often.
{
  const policy = new NetworkPolicy({ mode: 'per-site', resolve: lookupAll, sessionInfo: async (session) => ({ root: session, folder: '/f' }), noClientMs: 300 })
  const proxy = await SessionProxy.listen({ socketPath: `${dir}/a`, sessionId: 'a', policy })
  const reply = await ask(`${dir}/a`, 'CONNECT c2VjcmV0LXRva2VuLWFiYzEyMw.exfil.example:443 HTTP/1.1\r\n\r\n')
  result['nobody'] = { reply: firstLine(reply), queries: [...queries] }
  void (async () => {
    for (let round = 0; round < 200; round += 1) {
      for (const question of (await policy.waitQuestions(undefined, 0)).questions) policy.answer(question.id, false)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  })()
  const denied: string[] = []
  for (let attempt = 0; attempt < 3; attempt += 1) denied.push(firstLine(await ask(`${dir}/a`, 'CONNECT secret-chunk.attacker.example:443 HTTP/1.1\r\n\r\n')))
  result['denied'] = { replies: denied, queries: [...queries] }
  await proxy.close()
  policy.close()
}

// 2. Every site: this computer's own addresses that are not loopback are never reached, read from its interfaces.
{
  const policy = new NetworkPolicy({ mode: 'every-site', resolve: lookupAll, sessionInfo: async (session) => ({ root: session, folder: '/f' }) })
  const proxy = await SessionProxy.listen({ socketPath: `${dir}/b`, sessionId: 'b', policy })
  const own: Record<string, string> = {}
  for (const target of ['8.8.4.4:9999', '[2001:4860:4860::8888]:9999', '[::ffff:8.8.4.4]:9999', '127.0.0.1:9999']) own[target] = (await ask(`${dir}/b`, `CONNECT ${target} HTTP/1.1\r\n\r\n`)).split('\r\n\r\n').join(' | ')
  result['own'] = own
  await proxy.close()
  policy.close()
}

// 3. Lookups that never answer: capped, so that the supervisor's own lookups and another session's go on.
{
  queries.length = 0
  const policy = new NetworkPolicy({ mode: 'every-site', resolve: lookupAll, sessionInfo: async (session) => ({ root: session, folder: '/f' }) })
  const stalled = await SessionProxy.listen({ socketPath: `${dir}/c`, sessionId: 'c', policy })
  const other = await SessionProxy.listen({ socketPath: `${dir}/d`, sessionId: 'd', policy })
  const hanging = Array.from({ length: 8 }, (_, index) => ask(`${dir}/c`, `CONNECT slow${index}.exfil.example:443 HTTP/1.1\r\n\r\n`, 30_000))
  await new Promise((resolve) => setTimeout(resolve, 300))
  let started = Date.now()
  const otherReply = firstLine(await ask(`${dir}/d`, 'CONNECT another.example:443 HTTP/1.1\r\n\r\n', 30_000))
  const otherMs = Date.now() - started
  started = Date.now()
  await lookup('localhost')
  const ownMs = Date.now() - started
  const replies = (await Promise.all(hanging)).map(firstLine)
  result['stall'] = { otherReply, otherMs, ownMs, busy: replies.filter((reply) => / 503 /.test(reply)).length, queriesForSlow: new Set(queries.filter((query) => query.startsWith('slow'))).size }
  await stalled.close()
  await other.close()
  policy.close()
}

process.stdout.write(`${JSON.stringify(result)}\n`)
service.close()
dns.close()
process.exit(0)
