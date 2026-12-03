import { describe, expect, it } from 'vitest'
import { LineRedactor, redactSecrets } from '../src/redact.ts'

const TOKEN = 'TESTTEST_launchtoken-0123456789abcdefghijkl'

describe('redactSecrets', () => {
  it.each([
    [`dsh web: http://127.0.0.1:41234/?token=${TOKEN}`, 'dsh web: http://127.0.0.1:41234/?token=<hidden>'],
    [`GET /connect?token=${TOKEN}&interactions=answer`, 'GET /connect?token=<hidden>&interactions=answer'],
    [`"url":"http://127.0.0.1:1/?TOKEN=${TOKEN}"`, '"url":"http://127.0.0.1:1/?TOKEN=<hidden>"'],
    ['cookie: dsh-auth-AbC_d-1=v1.payload.signature; other=1', 'cookie: dsh-auth-AbC_d-1=<hidden>; other=1'],
    [`Authorization: Bearer lls_TESTTEST_0123456789`, 'Authorization: Bearer <hidden>'],
    ['nothing secret here: token is a word', 'nothing secret here: token is a word'],
    ['apiKey: lls_TESTTEST_0123456789-abc', 'apiKey: <hidden>'],
    ['"headers":{"X-Key":"lls_TESTTEST_x"}', '"headers":{"X-Key":"<hidden>"}'],
    ['a word like walls_x stays', 'a word like walls_x stays'],
  ])('%s', (input, output) => {
    expect(redactSecrets(input)).toBe(output)
  })
})

describe('LineRedactor', () => {
  it('catches a token split across two chunks', () => {
    const redactor = new LineRedactor()
    const line = `dsh web: http://127.0.0.1:41234/?token=${TOKEN}\n`
    const cut = line.indexOf(TOKEN) + 10
    const out = redactor.push(line.slice(0, cut)) + redactor.push(line.slice(cut)) + redactor.flush()
    expect(out).toBe('dsh web: http://127.0.0.1:41234/?token=<hidden>\n')
  })

  it('lets complete lines out at once and holds the rest of a line for its end', () => {
    const redactor = new LineRedactor()
    expect(redactor.push('one\ntwo\nthr')).toBe('one\ntwo\n')
    expect(redactor.push('ee')).toBe('')
    expect(redactor.flush()).toBe('three')
    expect(redactor.flush()).toBe('')
  })

  it('leaves out a line too long to hold, rather than cut a secret in two', () => {
    const redactor = new LineRedactor(64)
    let out = redactor.push(`${'x'.repeat(60)} token=${TOKEN.slice(0, 10)}`)
    out += redactor.push(`${TOKEN.slice(10)} more\nnext line\n`)
    expect(out).toBe('[a line longer than 64 characters was left out]\nnext line\n')
    expect(out).not.toContain(TOKEN.slice(10))
  })
})
