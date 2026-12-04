import { describe, expect, it } from 'vitest'
import type { SiteAnswer } from '@fieldbook/shared'
import { answeredSiteKey, answeredSiteViews, SessionSites } from '../../src/host/approvals/session-sites.ts'

const kept = (host: string, extra: Partial<SiteAnswer> = {}): SiteAnswer => ({ site: { host, port: 443 }, label: host, allowed: true, denied: false, internet: true, lan: false, addresses: [], at: '', ...extra })
const log = { info: () => undefined, warn: () => undefined }

describe('"Sites this session" in the host', () => {
  it('names a site as the agent keys it, and draws hidden characters as their code points', () => {
    expect(answeredSiteKey({ host: 'registry.npmjs.org', port: 443 })).toBe('registry.npmjs.org:443')
    expect(answeredSiteKey({ host: '2606:4700::1', port: 8443 })).toBe('[2606:4700::1]:8443')
    expect(answeredSiteViews([kept('evil‮.example')])[0]?.label).not.toContain('‮')
  })

  it("keeps no list asked for a session the panel no longer shows, and forgets only for the session it listed", async () => {
    const lists = new Map<string, (sites: readonly SiteAnswer[]) => void>()
    const forgotten: string[] = []
    let changed = 0
    const sites = new SessionSites({
      list: (sessionId) => new Promise((resolve) => lists.set(sessionId, resolve)),
      forget: async (sessionId, site) => {
        forgotten.push(`${sessionId} ${site.host}`)
        return 'forgotten'
      },
      changed: () => (changed += 1),
      notice: () => undefined,
      log,
    })
    sites.questionsChanged('per-site')
    sites.follow('s1')
    sites.follow('s2')
    lists.get('s1')?.([kept('one.example')])
    await Promise.resolve()
    expect(sites.view?.sites).toEqual([])
    expect(changed).toBe(0)
    lists.get('s2')?.([kept('two.example')])
    await Promise.resolve()
    expect(sites.view?.sites.map((site) => site.key)).toEqual(['two.example:443'])
    expect(changed).toBe(1)
    expect(await sites.forget('s2', 'one.example:443')).toBe('unknown')
    expect(await sites.forget('s1', 'two.example:443')).toBe('unknown')
    expect(await sites.forget('s2', 'two.example:443')).toBe('forgotten')
    expect(forgotten).toEqual(['s2 two.example'])
  })
})
