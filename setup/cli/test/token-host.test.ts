import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fieldbookPaths } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mayGo, originOf, readTokenHost, tokenIsFor, writeTokenHost } from '../src/token-host.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-token-for-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('which server the stored token may go to', () => {
  it('is the origin it was stored for, or HTTPS on the same host, to any port; nothing else', () => {
    expect(originOf('YOUR-SERVER.local')).toBe('http://your-server.local:80')
    expect(originOf('https://YOUR-SERVER.local:8443/')).toBe('https://your-server.local:8443')
    const stored = 'http://your-server.local:8080'
    expect(mayGo(stored, 'http://your-server.local:8080')).toBe(true)
    expect(mayGo(stored, 'https://your-server.local:8443')).toBe(true)
    expect(mayGo(stored, 'https://your-server.local:443')).toBe(true)
    expect(mayGo(stored, 'http://your-server.local:9090')).toBe(false)
    expect(mayGo(stored, 'http://other.local:8080')).toBe(false)
    expect(mayGo(stored, 'https://other.local:8443')).toBe(false)
    // Never back from HTTPS to HTTP, nor to another HTTPS port.
    expect(mayGo('https://your-server.local:8443', 'http://your-server.local:8080')).toBe(false)
    expect(mayGo('https://your-server.local:8443', 'https://your-server.local:9443')).toBe(false)
  })

  it('reads a note of a host alone, as setup wrote them before, as that host over HTTP, and writes origins', async () => {
    const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
    mkdirSync(paths.dataDir, { recursive: true })
    writeFileSync(join(paths.dataDir, 'token-for'), 'YOUR-SERVER.local\n')
    expect(await readTokenHost(paths)).toBe('http://your-server.local:*')
    expect((await tokenIsFor(paths, 'http://your-server.local:8080', undefined)).ok).toBe(true)
    expect((await tokenIsFor(paths, 'https://your-server.local:8443', undefined)).ok).toBe(true)
    expect(await tokenIsFor(paths, 'http://other.local:8080', undefined)).toEqual({ ok: false, storedFor: 'http://your-server.local' })
    await writeTokenHost(paths, 'https://YOUR-SERVER.local:8443')
    expect(readFileSync(join(paths.dataDir, 'token-for'), 'utf8')).toBe('https://your-server.local:8443\n')
    expect((await tokenIsFor(paths, 'http://your-server.local:8080', undefined)).ok).toBe(false)
  })
})
