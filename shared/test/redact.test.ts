import { describe, expect, it } from 'vitest'
import { LineRedactor, REDACT_LIMIT, redactedTail, redactSecrets } from '../src/redact.ts'

const TOKEN = 'TESTTEST_launchtoken-0123456789abcdefghijkl'
/** A name as dsh gives its cookie: a SHA-256 in base64url, 43 characters. */
const COOKIE_NAME = 'dsh-auth-TESTTEST_0123456789abcdefghijklmnopqrstuvwx'

describe('redactSecrets', () => {
  it.each([
    [`dsh web: http://127.0.0.1:41234/?token=${TOKEN}`, 'dsh web: http://127.0.0.1:41234/?token=<hidden>'],
    [`GET /connect?token=${TOKEN}&interactions=answer`, 'GET /connect?token=<hidden>&interactions=answer'],
    [`"url":"http://127.0.0.1:1/?TOKEN=${TOKEN}"`, '"url":"http://127.0.0.1:1/?TOKEN=<hidden>"'],
    ['cookie: dsh-auth-AbC_d-1=v1.payload.signature; other=1', 'cookie: dsh-auth-AbC_d-1=<hidden>; other=1'],
    [`set-cookie: ${COOKIE_NAME}=v1.payload.signature; Path=/`, `set-cookie: ${COOKIE_NAME}=<hidden>; Path=/`],
    [`Authorization: Bearer lls_TESTTEST_0123456789`, 'Authorization: Bearer <hidden>'],
    ['nothing secret here: token is a word', 'nothing secret here: token is a word'],
    ['apiKey: lls_TESTTEST_0123456789-abc', 'apiKey: <hidden>'],
    ['"headers":{"X-Key":"lls_TESTTEST_x"}', '"headers":{"X-Key":"<hidden>"}'],
    ['a word like walls_x stays', 'a word like walls_x stays'],
  ])('%s', (input, output) => {
    expect(redactSecrets(input)).toBe(output)
  })

  // Before the cookie's name was bounded, the first of these took 90 s: every "dsh-auth-" was read to the end again.
  it.each([
    ['the start of a cookie', 'dsh-auth-'],
    ['the start of a cookie and a letter', 'dsh-auth-a'],
    ['a whole cookie', 'dsh-auth-x=v;'],
    ['the start of a token', 'token='],
    ['a bearer', 'Bearer '],
    ['a bearer and many spaces', `Bearer${' '.repeat(500)}"`],
    ['the start of an Outcrop token', 'lls_'],
  ])('takes time in proportion to the text: 1 MiB of %s over and over', (_case, unit) => {
    const text = unit.repeat(Math.ceil(REDACT_LIMIT / unit.length)).slice(0, REDACT_LIMIT)
    const start = performance.now()
    redactSecrets(text)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  // These compare parts of the result: a failure would otherwise print megabytes.
  it('reads only the first 1 MiB of a longer text, and says how much it left out', () => {
    const text = `token=${TOKEN} ${'x'.repeat(REDACT_LIMIT)} lls_TESTTEST_past-the-limit`
    const note = `… [${text.length - REDACT_LIMIT} more characters left out]`
    for (const result of [redactSecrets(text), redactSecrets(text, 4 * REDACT_LIMIT)]) {
      expect(result.slice(0, 18)).toBe('token=<hidden> xxx')
      expect(result.length).toBe(REDACT_LIMIT - TOKEN.length + '<hidden>'.length + note.length)
      expect(result.slice(-note.length - 3)).toBe(`xxx${note}`)
    }
  })

  it('still hides the part it keeps of a secret that the limit cuts through', () => {
    const before = 'x'.repeat(REDACT_LIMIT - 'token='.length - 10)
    const token = redactSecrets(`${before}token=${TOKEN}`)
    expect(token.startsWith(before)).toBe(true)
    expect(token.slice(before.length)).toBe(`token=<hidden>… [${TOKEN.length - 10} more characters left out]`)
    const shorter = before.slice('Bearer    '.length - 'token='.length)
    const bearer = redactSecrets(`${shorter}Bearer    ${TOKEN}`)
    expect(bearer.startsWith(shorter)).toBe(true)
    expect(bearer.slice(shorter.length)).toBe(`Bearer    <hidden>… [${TOKEN.length - 10} more characters left out]`)
  })

  it('keeps fewer characters when asked to', () => {
    expect(redactSecrets(`token=${TOKEN} and more`, 12)).toBe(`token=<hidden>… [${TOKEN.length + 3} more characters left out]`)
    expect(redactSecrets('short', 12)).toBe('short')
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

  it('leaves out a line too long to hold that comes whole, in one chunk', () => {
    const redactor = new LineRedactor(64)
    const out = redactor.push(`${'x'.repeat(60)} token=${TOKEN}\n${'y'.repeat(64)}\n`)
    expect(out).toBe(`[a line longer than 64 characters was left out]\n${'y'.repeat(64)}\n`)
  })

  it('holds a line of at most 1 MiB, however long it is asked to hold', () => {
    const redactor = new LineRedactor(4 * REDACT_LIMIT)
    expect(redactor.push(`${'x'.repeat(REDACT_LIMIT)}\n`) === `${'x'.repeat(REDACT_LIMIT)}\n`).toBe(true)
    expect(redactor.push(`${'x'.repeat(REDACT_LIMIT + 1)}\nnext\n`)).toBe(`[a line longer than ${REDACT_LIMIT} characters was left out]\nnext\n`)
  })
})

describe('redactedTail', () => {
  it('redacts a short text whole', () => {
    expect(redactedTail(`a\nsee ?token=${TOKEN}`, 2000)).toBe('a\nsee ?token=<hidden>')
  })

  it('keeps the end of a text far longer than redactSecrets reads, redacted, from the start of a line', () => {
    const text = `${'x'.repeat(3 * REDACT_LIMIT)}\nfirst ${'y'.repeat(50)}\nError: bad key lls_TESTTEST_abc at ?token=${TOKEN}`
    const tail = redactedTail(text, 100)
    expect(tail).toBe(`[${text.lastIndexOf('Error')} characters left out]\nError: bad key <hidden> at ?token=<hidden>`)
    expect(tail.length).toBeLessThan(150)
  })

  it('leaves no part of a secret without what it is known by at the cut', () => {
    // The cut goes through a token: the line it is in is left out, not its end shown.
    const cut = redactedTail(`start\nkey lls_TESTTEST_${'a'.repeat(60)}\nlast line`, 40)
    expect(cut).toBe(`[${'start\nkey lls_TESTTEST_'.length + 60 + 1} characters left out]\nlast line`)
    expect(cut).not.toContain('aaa')
    // A bearer token on the line after "Bearer": that line goes too.
    const bearer = redactedTail(`${'x'.repeat(100)}\nAuthorization: Bearer\nSECRETVALUE\nlast line`, 30)
    expect(bearer).not.toContain('SECRETVALUE')
    expect(bearer.endsWith('\nlast line')).toBe(true)
    // No line break in the last part: nothing of it.
    expect(redactedTail(`a\n${'lls_TESTTEST_b'.repeat(20)}`, 50)).toBe(`[${2 + 14 * 20} characters left out]`)
  })
})
