import { describe, expect, it } from 'vitest'
import { connectSite, httpTarget, isLocalName, normalHost, siteKey, siteLabel } from '../../src/proxy/sites.ts'

describe('sites', () => {
  it('writes a host one way only', () => {
    expect(normalHost('Registry.NPMJS.org.')).toBe('registry.npmjs.org')
    expect(normalHost('bücher.example')).toBe('xn--bcher-kva.example')
    expect(normalHost('[::1]')).toBe('::1')
    expect(normalHost('10.0.0.1')).toBe('10.0.0.1')
    expect(normalHost('_srv.example.com')).toBe('_srv.example.com')
  })

  it.each(['', 'a b', 'a/b', 'a..b', '-a.com', 'a-.com', 'exa mple.com', 'x'.repeat(64) + '.com', '[fe80::1%eth0]', 'a@b'])('refuses %j as a host', (host) => {
    expect(normalHost(host)).toBeUndefined()
  })

  it.each(['10.1', '0x7f.1', '2130706433', '127.1', '1.2.3.4.', 'a.0x0a', 'example.123', 'x.0x'])('refuses %j, which URL parsers and getaddrinfo read as an IPv4 address', (host) => {
    expect(normalHost(host)).toBeUndefined()
    expect(connectSite(`${host}:80`)).toBeUndefined()
  })

  it('reads the target of a CONNECT', () => {
    expect(connectSite('registry.npmjs.org:443')).toEqual({ host: 'registry.npmjs.org', port: 443 })
    expect(connectSite('[2606:4700::1]:8443')).toEqual({ host: '2606:4700::1', port: 8443 })
    expect(connectSite('example.com')).toBeUndefined()
    expect(connectSite('example.com:0')).toBeUndefined()
    expect(connectSite('example.com:65536')).toBeUndefined()
    expect(connectSite('example.com:443/x')).toBeUndefined()
    expect(connectSite('http://example.com:443')).toBeUndefined()
    expect(connectSite('2606:4700::1:443')).toBeUndefined()
  })

  it('reads the address of a plain HTTP request in absolute form', () => {
    expect(httpTarget('http://Example.com/a/b?c=d')).toEqual({ site: { host: 'example.com', port: 80 }, path: '/a/b?c=d' })
    expect(httpTarget('http://example.com:8080')).toEqual({ site: { host: 'example.com', port: 8080 }, path: '/' })
    expect(httpTarget('http://[2606:4700::1]:81/x')).toEqual({ site: { host: '2606:4700::1', port: 81 }, path: '/x' })
    expect(httpTarget('/a/b')).toBeUndefined()
    expect(httpTarget('https://example.com/')).toBeUndefined()
    expect(httpTarget('http://user:pass@example.com/')).toBeUndefined()
    expect(httpTarget('ftp://example.com/')).toBeUndefined()
  })

  it('names a site for the person, and keys it', () => {
    expect(siteLabel({ host: 'registry.npmjs.org', port: 443 })).toBe('registry.npmjs.org')
    expect(siteLabel({ host: 'example.com', port: 80 })).toBe('example.com:80')
    expect(siteLabel({ host: '2606:4700::1', port: 443 })).toBe('[2606:4700::1]')
    expect(siteKey({ host: '2606:4700::1', port: 443 })).toBe('[2606:4700::1]:443')
  })

  it('knows the names that are this computer', () => {
    expect(isLocalName('localhost')).toBe(true)
    expect(isLocalName('app.localhost')).toBe(true)
    expect(isLocalName('localhost.example.com')).toBe(false)
  })
})
