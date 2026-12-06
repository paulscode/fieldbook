// The proxy's fixed port on Windows, as setup's elevated step recorded it (setup/windows/sandbox-elevated.ps1:
// HKLM\SOFTWARE\Fieldbook\Sandbox, value ProxyPort, a DWORD), which its network filters let fieldbook-sandbox reach.
// Read with Windows' own reg.exe, as the person (anyone may read HKLM\SOFTWARE).
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

/** Where setup records what it made. */
export const SANDBOX_RECORD_KEY = 'HKLM\\SOFTWARE\\Fieldbook\\Sandbox'

/** The ports setup picks the proxy's from (PickPort in sandbox-elevated.ps1). */
export const PROXY_PORT_RANGE = { low: 20000, high: 39999 } as const

/** The port in reg.exe's answer to `query <key> /v ProxyPort`; undefined when it is not one setup would have picked. */
export function parseProxyPort(text: string): number | undefined {
  const match = /^\s*ProxyPort\s+REG_DWORD\s+0x([0-9a-f]{1,8})\s*$/im.exec(text)
  if (match === null) return undefined
  const port = Number.parseInt(match[1] ?? '', 16)
  return port >= PROXY_PORT_RANGE.low && port <= PROXY_PORT_RANGE.high ? port : undefined
}

/** The proxy's port as setup recorded it; undefined when there is no record (setup's elevated step not run, or undone). */
export function readWindowsProxyPort({ systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows', run = execFileText }: { systemRoot?: string; run?: (file: string, args: readonly string[]) => Promise<string> } = {}): Promise<number | undefined> {
  return run(win32.join(systemRoot, 'System32', 'reg.exe'), ['query', SANDBOX_RECORD_KEY, '/v', 'ProxyPort']).then(parseProxyPort, () => undefined)
}

function execFileText(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true, timeout: 10_000, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })
}
