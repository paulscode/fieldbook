import { describe, expect, it } from 'vitest'
import { canonicalAddress, classifyAddress, ipv6Groups, sameAddress } from '../../src/proxy/addresses.ts'

describe('classifyAddress', () => {
  it.each([
    // On the internet.
    ['93.184.216.34', 'public'],
    ['1.1.1.1', 'public'],
    ['172.32.0.1', 'public'],
    ['100.128.0.1', 'public'],
    ['2606:4700::1111', 'public'],
    ['2a00:1450:4001:80b::200e', 'public'],
    ['::ffff:8.8.8.8', 'public'],
    ['64:ff9b::808:808', 'public'],
    ['2002:808:808::1', 'public'],
    // The person's own network.
    ['10.1.2.3', 'lan'],
    ['172.16.0.1', 'lan'],
    ['172.31.255.255', 'lan'],
    ['192.168.1.20', 'lan'],
    ['100.64.0.1', 'lan'],
    ['fd12:3456::1', 'lan'],
    ['fc00::1', 'lan'],
    ['::ffff:192.168.1.1', 'lan'],
    ['2002:c0a8:101::1', 'lan'],
    // Never.
    ['127.0.0.1', 'never'],
    ['127.255.0.9', 'never'],
    ['0.0.0.0', 'never'],
    ['169.254.169.254', 'never'],
    ['169.254.0.1', 'never'],
    ['100.100.100.200', 'never'],
    ['224.0.0.1', 'never'],
    ['255.255.255.255', 'never'],
    ['240.0.0.1', 'never'],
    ['192.0.2.1', 'never'],
    ['198.18.0.1', 'never'],
    ['::1', 'never'],
    ['::', 'never'],
    ['0:0:0:0:0:0:0:1', 'never'],
    ['::ffff:127.0.0.1', 'never'],
    ['::ffff:7f00:1', 'never'],
    ['64:ff9b::7f00:1', 'never'],
    ['64:ff9b::a9fe:a9fe', 'never'],
    ['2002:7f00:1::', 'never'],
    ['fe80::1', 'never'],
    ['fe80::1%eth0', 'never'],
    ['fd00:ec2::254', 'never'],
    ['ff02::1', 'never'],
    ['2001:db8::1', 'never'],
    ['2001::1', 'never'],
    ['::127.0.0.1', 'never'],
    ['100::1', 'never'],
    ['4000::1', 'never'],
    ['localhost', 'never'],
    ['not an address', 'never'],
  ])('%s is %s', (address, kind) => {
    expect(classifyAddress(address).kind).toBe(kind)
  })

  it('says why an address is never reached', () => {
    expect(classifyAddress('127.0.0.1').why).toBe('this computer')
    expect(classifyAddress('169.254.169.254').why).toMatch(/link-local/)
    expect(classifyAddress('192.168.0.1').why).toBe('your local network')
  })
})

describe('ipv6Groups and sameAddress', () => {
  it('reads every way of writing an IPv6 address', () => {
    expect(ipv6Groups('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
    expect(ipv6Groups('::ffff:1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304])
    expect(ipv6Groups('1:2:3:4:5:6:7:8')).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(ipv6Groups('1.2.3.4')).toBeUndefined()
  })

  it('compares addresses however they are written', () => {
    expect(sameAddress('::1', '0:0:0:0:0:0:0:1')).toBe(true)
    expect(sameAddress('FD00::1', 'fd00:0::1')).toBe(true)
    expect(sameAddress('10.0.0.1', '10.0.0.1')).toBe(true)
    expect(sameAddress('10.0.0.1', '10.0.0.2')).toBe(false)
    expect(sameAddress('10.0.0.1', '::ffff:10.0.0.1')).toBe(false)
  })
})

describe('canonicalAddress', () => {
  it('writes an IPv4 address the same way in every IPv6 form that carries it', () => {
    for (const form of ['203.0.114.7', '::ffff:203.0.114.7', '::ffff:cb00:7207', '0:0:0:0:0:ffff:cb00:7207', '64:ff9b::cb00:7207', '2002:cb00:7207::1', '::203.0.114.7']) expect(canonicalAddress(form), form).toBe('203.0.114.7')
  })

  it('writes an IPv6 address in full, and leaves loopback and the unspecified address as IPv6', () => {
    expect(canonicalAddress('2001:DB8::1')).toBe('2001:db8:0:0:0:0:0:1')
    expect(canonicalAddress('::1')).toBe('0:0:0:0:0:0:0:1')
    expect(canonicalAddress('not an address')).toBe('not an address')
  })
})
