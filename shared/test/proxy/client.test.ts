import { describe, expect, it } from 'vitest'
import { parseSiteAnswer } from '../../src/proxy/client.ts'

describe('parseSiteAnswer', () => {
  it('reads what the supervisor keeps of a site, and nothing that is not that', () => {
    const kept = { site: { host: 'registry.example', port: 443 }, label: 'registry.example', allowed: false, denied: true, internet: false, lan: false, addresses: [], at: '2026-12-04T09:00:00.000Z' }
    expect(parseSiteAnswer(kept)).toEqual(kept)
    expect(parseSiteAnswer({ ...kept, denied: 'yes', extra: 1 })).toEqual({ ...kept, denied: false })
    for (const bad of [null, 'registry.example', { ...kept, site: undefined }, { ...kept, site: { host: '', port: 443 } }, { ...kept, site: { host: 'a', port: 70_000 } }, { ...kept, label: '' }, { ...kept, addresses: [1] }]) {
      expect(parseSiteAnswer(bad)).toBeUndefined()
    }
  })
})
