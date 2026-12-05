import { describe, expect, it } from 'vitest'
import { noFollowAnyFlag, noFollowMethod, samePlace } from '../src/no-follow.ts'

describe('how links on the way are kept out, on each system', () => {
  it('is /proc on Linux, O_NOFOLLOW_ANY on macOS only where Node has it, and real paths otherwise', () => {
    expect(noFollowMethod({ platform: 'linux', constants: { O_NOFOLLOW_ANY: 0x20000000 } })).toEqual({ kind: 'proc' })
    expect(noFollowMethod({ platform: 'darwin', constants: { O_NOFOLLOW_ANY: 0x20000000 } })).toEqual({ kind: 'nofollow-any', flag: 0x20000000 })
    // Node's constants for macOS, as far as is known, have no O_NOFOLLOW_ANY: real paths, then.
    expect(noFollowMethod({ platform: 'darwin', constants: { O_NOFOLLOW: 0x100 } })).toEqual({ kind: 'realpath' })
    expect(noFollowMethod({ platform: 'darwin', constants: { O_NOFOLLOW_ANY: 0 } })).toEqual({ kind: 'realpath' })
    expect(noFollowMethod({ platform: 'win32', constants: {} })).toEqual({ kind: 'realpath' })
    expect(noFollowMethod({ platform: 'freebsd', constants: {} })).toEqual({ kind: 'realpath' })
    expect(noFollowAnyFlag({ kind: 'nofollow-any', flag: 0x20000000 })).toBe(0x20000000)
    expect(noFollowAnyFlag({ kind: 'realpath' })).toBe(0)
    expect(noFollowAnyFlag({ kind: 'proc' })).toBe(0)
  })

  it('compares real paths byte for byte on Linux, and without regard to case on macOS and Windows', () => {
    expect(samePlace('/p/Src/a', '/p/src/a', 'linux')).toBe(false)
    expect(samePlace('/p/src/a', '/p/src/a', 'linux')).toBe(true)
    expect(samePlace('/p/Src/a', '/p/src/a', 'darwin')).toBe(true)
    expect(samePlace('C:\\Users\\You\\p', 'c:\\users\\you\\p', 'win32')).toBe(true)
    expect(samePlace('C:\\Users\\You\\p', 'C:\\Users\\You\\q', 'win32')).toBe(false)
  })
})
