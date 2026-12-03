import { describe, expect, it } from 'vitest'
import { contentSecurityPolicy, newNonce, panelHtml } from '../../src/host/panel/html.ts'

const SOURCE = 'https://*.vscode-cdn.net'

describe("the panel's page", () => {
  it('lets in only its own nonce script, its own styles and fonts, and images from itself or data:', () => {
    const policy = contentSecurityPolicy(SOURCE, 'abcdefghijklmnopqrstuvwx')
    const rules = new Map(policy.split('; ').map((rule) => [rule.split(' ')[0], rule.split(' ').slice(1).join(' ')]))
    expect(rules.get('default-src')).toBe("'none'")
    expect(rules.get('script-src')).toBe("'nonce-abcdefghijklmnopqrstuvwx'")
    expect(rules.get('style-src')).toBe(SOURCE)
    expect(rules.get('font-src')).toBe(SOURCE)
    expect(rules.get('img-src')).toBe(`${SOURCE} data:`)
    expect(rules.get('connect-src')).toBe("'none'")
    expect(rules.get('frame-src')).toBe("'none'")
    expect(rules.get('form-action')).toBe("'none'")
    expect(rules.get('base-uri')).toBe("'none'")
    expect(policy).not.toContain('unsafe')
  })

  it('makes a new nonce each time, usable as it is in the policy', () => {
    const first = newNonce()
    expect(first).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(newNonce()).not.toBe(first)
    expect(() => contentSecurityPolicy(SOURCE, first)).not.toThrow()
  })

  it("takes VS Code's own source list, quoted keywords and all", () => {
    expect(contentSecurityPolicy("'self' https://*.vscode-cdn.net", newNonce())).toContain("style-src 'self' https://*.vscode-cdn.net; ")
  })

  it('refuses a nonce or a source that could change the policy', () => {
    expect(() => contentSecurityPolicy(SOURCE, "x'; script-src *")).toThrow()
    expect(() => contentSecurityPolicy(`${SOURCE}; script-src *`, newNonce())).toThrow()
    expect(() => contentSecurityPolicy('', newNonce())).toThrow()
    expect(() => contentSecurityPolicy(`${SOURCE}, script-src *`, newNonce())).toThrow()
  })

  it('carries the policy, the style sheet and the one script with its nonce', () => {
    const nonce = newNonce()
    const html = panelHtml({ cspSource: SOURCE, scriptUri: 'https://file+.vscode-resource/x/dist/webview.js', styleUri: 'https://file+.vscode-resource/x/dist/webview.css', nonce })
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(SOURCE, nonce).replace(/'/g, "'")}">`)
    expect(html).toContain(`<script nonce="${nonce}" src="https://file+.vscode-resource/x/dist/webview.js"></script>`)
    expect(html).toContain('<link rel="stylesheet" href="https://file+.vscode-resource/x/dist/webview.css">')
    expect(html.match(/<script/g)).toHaveLength(1)
    expect(html).not.toMatch(/<style/)
  })

  it('escapes what it puts in attributes', () => {
    const html = panelHtml({ cspSource: SOURCE, scriptUri: 'https://x/a"onload="b', styleUri: 'https://x/<s>', nonce: newNonce() })
    expect(html).toContain('a&quot;onload=&quot;b')
    expect(html).toContain('&lt;s&gt;')
  })
})
