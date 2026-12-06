// The proxy on Windows' one fixed port, on the VM (W3): run as the test person, as the supervisor would run it. Every
// session's proxy on the port setup recorded (HKLM\SOFTWARE\Fieldbook\Sandbox, ProxyPort), each with its secret in its
// file in the proxy folder, where the runner reads it. Every site is let through (no person to ask here) to a small
// web server of this program's own on another port of 127.0.0.1, whatever name a command asks for; each request is
// noted with the session it was decided for. Bundled for the VM as access.ts is.
//
//   <data>\node\node.exe proxy.mjs <seconds> <session>...
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { writeFileAtomic } from '../../../shared/src/atomic.ts'
import type { NetworkPolicy } from '../../../shared/src/proxy/policy.ts'
import { SessionProxy } from '../../../shared/src/proxy/server.ts'
import { SharedProxyPort } from '../../../shared/src/proxy/shared-port.ts'
import { readWindowsProxyPort } from '../../../shared/src/windows/proxy-port.ts'
import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'

const [seconds = '60', ...sessions] = process.argv.slice(2)
const portsDir = join(process.env['LOCALAPPDATA'] ?? '', 'Fieldbook', 'data', 'proxy')
const port = await readWindowsProxyPort()
if (port === undefined) {
  console.log('no ProxyPort in HKLM\\SOFTWARE\\Fieldbook\\Sandbox: setup has not run')
  process.exit(1)
}
const site = createServer((req, res) => res.end(`hello from the site, ${req.method ?? ''} ${req.url ?? ''}\n`))
await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', () => resolve()))
const sitePort = (site.address() as AddressInfo).port
const policy = {
  check: async (sessionId: string, target: { host: string; port: number }) => {
    console.log(`decided for ${sessionId}: ${target.host}:${String(target.port)}`)
    return { ok: true, addresses: ['127.0.0.1'] }
  },
} as unknown as NetworkPolicy
const listener = await SharedProxyPort.listen({ port, log: (line) => console.log(line) })
console.log(`listening on 127.0.0.1:${String(port)}; the site on 127.0.0.1:${String(sitePort)}`)
const proxies: SessionProxy[] = []
for (const sessionId of sessions) {
  const secret = randomBytes(32).toString('hex')
  const proxy = SessionProxy.shared({ sessionId, policy, secret, port, connect: () => connect(sitePort, '127.0.0.1'), log: (line) => console.log(line) })
  listener.add(secret, proxy)
  proxies.push(proxy)
  await writeFileAtomic(join(portsDir, sessionId), `${String(port)} ${secret}\n`, { mode: 0o600, dirMode: 0o700 })
  console.log(`session ${sessionId}: its file written`)
}
await new Promise((resolve) => setTimeout(resolve, Number(seconds) * 1000))
for (const sessionId of sessions) await rm(join(portsDir, sessionId), { force: true })
for (const proxy of proxies) await proxy.close()
await listener.close()
site.close()
console.log('closed')
