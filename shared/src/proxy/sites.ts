// A site, as the network proxy knows it: a host and a port. A command names one in an HTTP CONNECT request
// (`registry.npmjs.org:443`) or in the address of a plain HTTP request it hands the proxy
// (`http://example.com/file`). The host is written one way only, so that one site is never two: a name in lower case,
// in ASCII (an international name as its punycode), without a final dot; an IP address as Node writes it.
import { isIP, isIPv6 } from 'node:net'
import { domainToASCII } from 'node:url'

export interface Site {
  /** A host name, or an IP address (an IPv6 one without brackets). */
  readonly host: string
  readonly port: number
}

/** The longest host name DNS allows. */
const MAX_NAME = 253

/** A site as one string: `host:port`, an IPv6 address in brackets. The key answers are kept under. */
export function siteKey(site: Site): string {
  return `${isIPv6(site.host) ? `[${site.host}]` : site.host}:${site.port}`
}

/** A site as the person reads it: the host alone for HTTPS's port 443, `host:port` otherwise. */
export function siteLabel(site: Site): string {
  return site.port === 443 ? (isIPv6(site.host) ? `[${site.host}]` : site.host) : siteKey(site)
}

/**
 * A host as the proxy writes it, or `undefined` when it is not a host: a name of letters, digits, hyphens and
 * underscores in dot-separated labels, or an IP address.
 */
export function normalHost(raw: string): string | undefined {
  let host = raw.trim()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (isIP(host) !== 0) return host.includes('%') ? undefined : host.toLowerCase()
  if (host.endsWith('.')) host = host.slice(0, -1)
  // Only what a name can hold, before it is made ASCII: the URL parser behind domainToASCII would end a host at a
  // `/`, `?`, `#` or `@` and keep what came before (`a/b` is `a`), so that one site could pass for another.
  if (!/^[^\p{Cc}\s/\\?#@:%[\]<>^|"'`{}]+$/u.test(host)) return undefined
  const ascii = domainToASCII(host)
  if (ascii === '' || ascii.length > MAX_NAME) return undefined
  const labels = ascii.toLowerCase().split('.')
  if (!labels.every((label) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label))) return undefined
  // A name whose last label is a number (`10.1`, `0x7f.1`, `2130706433`) is an IPv4 address to URL parsers and to
  // getaddrinfo, written in a short or another base: not a name, and no address in the form this reads either.
  if (/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1] ?? '')) return undefined
  return labels.join('.')
}

function port(text: string): number | undefined {
  if (!/^\d{1,5}$/.test(text)) return undefined
  const value = Number(text)
  return value >= 1 && value <= 65535 ? value : undefined
}

/** The site of a CONNECT request's target, `host:port` (`[v6]:port`), or `undefined` when it is not one. */
export function connectSite(target: string): Site | undefined {
  const match = /^(\[[^\]]+\]|[^:[\]]+):(\d+)$/.exec(target)
  if (match === null) return undefined
  const host = normalHost(match[1] ?? '')
  const number = port(match[2] ?? '')
  return host === undefined || number === undefined ? undefined : { host, port: number }
}

/**
 * The site and path of a plain HTTP request handed to a proxy (its target in absolute form, `http://host[:port]/path`),
 * or `undefined` when it is not one. Only `http:`: an HTTPS address goes through CONNECT. No user name or password in
 * the address.
 */
export function httpTarget(target: string): { readonly site: Site; readonly path: string } | undefined {
  if (!/^http:\/\//i.test(target)) return undefined
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' || url.username !== '' || url.password !== '') return undefined
  const host = normalHost(url.hostname)
  const number = url.port === '' ? 80 : port(url.port)
  if (host === undefined || number === undefined) return undefined
  return { site: { host, port: number }, path: `${url.pathname}${url.search}` }
}

/** Names that are this computer whatever DNS says: `localhost` and every name in `.localhost`. */
export function isLocalName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost')
}
