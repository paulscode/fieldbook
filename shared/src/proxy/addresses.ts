// What an address is to the network proxy (PLAN §4.5): an address on the internet (`public`), one on the person's own
// network (`lan`), which a command reaches only through a host the person allowed by name, or one a command never
// reaches through the proxy whatever the person allows (`never`): this computer (loopback, where the agent's sign-in
// port and every local service listen), the unspecified address, link-local addresses (where the cloud's metadata
// services answer), the cloud's other metadata addresses, multicast and broadcast, and the ranges reserved for
// documentation, benchmarks and the future. IPv6 forms that carry an IPv4 address (mapped, NAT64, 6to4) are judged by
// the IPv4 address they carry; Teredo and the other tunnels are never reached.
//
// The proxy judges the addresses a name resolves to, once, in the supervisor, and connects to an address it judged:
// so a name cannot lead a command to an address of this computer however its DNS answers (no rebinding).
import { isIPv4, isIPv6 } from 'node:net'

export type AddressKind = 'public' | 'lan' | 'never'

export interface AddressVerdict {
  readonly kind: AddressKind
  /** Why, in a few words, for `lan` and `never`: "this computer", "a link-local address", ... */
  readonly why?: string
}

/** An IPv4 range: the first address as a number, and the prefix length. */
type Range4 = readonly [string, number, AddressKind, string]

/** IPv4 ranges that are not on the internet, most specific first (the first match decides). */
const RANGES_4: readonly Range4[] = [
  ['100.100.100.200', 32, 'never', "a cloud's metadata address"],
  ['0.0.0.0', 8, 'never', 'the unspecified address'],
  ['127.0.0.0', 8, 'never', 'this computer'],
  ['169.254.0.0', 16, 'never', "a link-local address (where clouds' metadata services answer)"],
  ['192.0.0.0', 24, 'never', 'a reserved address'],
  ['192.0.2.0', 24, 'never', 'an address for documentation'],
  ['198.18.0.0', 15, 'never', 'an address for benchmarks'],
  ['198.51.100.0', 24, 'never', 'an address for documentation'],
  ['203.0.113.0', 24, 'never', 'an address for documentation'],
  ['224.0.0.0', 4, 'never', 'a multicast address'],
  ['240.0.0.0', 4, 'never', 'a reserved address'],
  ['10.0.0.0', 8, 'lan', 'your local network'],
  ['172.16.0.0', 12, 'lan', 'your local network'],
  ['192.168.0.0', 16, 'lan', 'your local network'],
  ['100.64.0.0', 10, 'lan', 'a shared or VPN network'],
]

function ipv4Number(address: string): number {
  return address.split('.').reduce((value, part) => value * 256 + Number(part), 0)
}

function inRange4(value: number, first: string, prefix: number): boolean {
  const size = 2 ** (32 - prefix)
  const start = ipv4Number(first)
  return value >= start && value < start + size
}

function classify4(address: string): AddressVerdict {
  const value = ipv4Number(address)
  for (const [first, prefix, kind, why] of RANGES_4) if (inRange4(value, first, prefix)) return { kind, why }
  return { kind: 'public' }
}

/**
 * An IPv6 address as its eight 16-bit groups, or `undefined` when it is not one. A zone (`%eth0`) is refused: only
 * link-local addresses have one.
 */
export function ipv6Groups(address: string): number[] | undefined {
  if (!isIPv6(address) || address.includes('%')) return undefined
  let text = address.toLowerCase()
  // An IPv4 address at the end, as in ::ffff:192.0.2.1: two groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted !== null) {
    const value = ipv4Number(dotted[1] ?? '')
    text = `${text.slice(0, dotted.index)}${Math.floor(value / 65536).toString(16)}:${(value % 65536).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const parse = (part: string): number[] => (part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16)))
  const front = parse(head)
  const back = tail === undefined ? [] : parse(tail)
  const groups = tail === undefined ? front : [...front, ...new Array<number>(8 - front.length - back.length).fill(0), ...back]
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined
}

function embedded4(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
}

function classify6(address: string): AddressVerdict {
  const g = ipv6Groups(address)
  if (g === undefined) return { kind: 'never', why: 'an address that cannot be read' }
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g
  const zeroTo = (count: number): boolean => g.slice(0, count).every((group) => group === 0)
  // ::ffff:a.b.c.d (mapped) and 64:ff9b::a.b.c.d (NAT64): the IPv4 address decides.
  if (zeroTo(5) && g5 === 0xffff) return classify4(embedded4(g6, g7))
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return classify4(embedded4(g6, g7))
  if (zeroTo(7) && g7 === 1) return { kind: 'never', why: 'this computer' }
  if (zeroTo(8)) return { kind: 'never', why: 'the unspecified address' }
  if (zeroTo(6)) return { kind: 'never', why: 'a reserved address' }
  // 6to4: the IPv4 address in the second and third groups decides.
  if (g0 === 0x2002) return classify4(embedded4(g1, g2))
  if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x254) {
    return { kind: 'never', why: "a cloud's metadata address" }
  }
  if ((g0 & 0xffc0) === 0xfe80) return { kind: 'never', why: 'a link-local address' }
  if ((g0 & 0xffc0) === 0xfec0) return { kind: 'never', why: 'a reserved address' }
  if ((g0 & 0xff00) === 0xff00) return { kind: 'never', why: 'a multicast address' }
  if ((g0 & 0xfe00) === 0xfc00) return { kind: 'lan', why: 'your local network' }
  if (g0 === 0x2001 && g1 === 0x0db8) return { kind: 'never', why: 'an address for documentation' }
  if (g0 === 0x2001 && g1 < 0x0200) return { kind: 'never', why: 'a tunnel or reserved address' }
  if (g0 === 0x0064 && g1 === 0xff9b) return { kind: 'never', why: 'a reserved address' }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return { kind: 'never', why: 'a reserved address' }
  // Global unicast is 2000::/3; nothing else is on the internet.
  if ((g0 & 0xe000) !== 0x2000) return { kind: 'never', why: 'a reserved address' }
  return { kind: 'public' }
}

/** What an IP address is to the proxy. Anything that is not an IP address is `never`. */
export function classifyAddress(address: string): AddressVerdict {
  if (isIPv4(address)) return classify4(address)
  if (isIPv6(address)) return classify6(address)
  return { kind: 'never', why: 'an address that cannot be read' }
}

/** The same address however it is written (IPv6 in full, lower case), to compare two. */
export function sameAddress(one: string, other: string): boolean {
  if (isIPv4(one) || isIPv4(other)) return one === other
  const a = ipv6Groups(one)
  const b = ipv6Groups(other)
  return a !== undefined && b !== undefined && a.every((group, index) => group === b[index])
}

/**
 * An address in one form, to tell whether two are the same host: an IPv4 address as itself, and as the IPv6 forms
 * that carry it (mapped, NAT64, 6to4, IPv4-compatible); any other IPv6 address in full, in lower case. Not an address:
 * itself.
 */
export function canonicalAddress(address: string): string {
  if (isIPv4(address)) return address
  const g = ipv6Groups(address)
  if (g === undefined) return address
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g
  const zero = (count: number): boolean => g.slice(0, count).every((group) => group === 0)
  if (zero(5) && g5 === 0xffff) return embedded4(g6, g7)
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return embedded4(g6, g7)
  if (zero(6) && !(g6 === 0 && (g7 === 0 || g7 === 1))) return embedded4(g6, g7)
  if (g0 === 0x2002) return embedded4(g1, g2)
  return g.map((group) => group.toString(16)).join(':')
}
