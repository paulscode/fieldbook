import { describe, expect, it } from 'vitest'
import { noFollowMethod } from '../src/no-follow.ts'

describe('how links on the way are kept out, on each system', () => {
  it('is /proc on Linux, and not available yet anywhere else', () => {
    expect(noFollowMethod('linux')).toEqual({ kind: 'proc' })
    for (const platform of ['darwin', 'win32', 'freebsd'] as const) expect(noFollowMethod(platform)).toEqual({ kind: 'unavailable' })
    expect(noFollowMethod()).toEqual({ kind: 'proc' })
  })
})
