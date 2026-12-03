import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { COOKIE_SECRET_RECORD, CredentialsError, readCookieSecret, readToken, removeCookieSecret, removeToken, TOKEN_REF, writeToken } from '../src/credentials.ts'
import { shellQuote } from '../src/shell.ts'

// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
const OLD_TOKEN = 'lls_TESTTEST_OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLD'
const COOKIE_SECRET = 'TESTTEST-not-a-real-secret-0123456789abcdefg'

/** The file as the pinned dsh leaves it after its first start: our token, and a record of its own. */
const AS_DSH_WRITES_IT = `version: 1
refs:
  ${TOKEN_REF}: ${OLD_TOKEN}
records:
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: ${COOKIE_SECRET}
`

let folder = ''
let file = ''
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'fieldbook-credentials-'))
  file = join(folder, 'dsh-home', '.credentials.yaml')
})
afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

async function existing(text: string, mode = 0o600): Promise<void> {
  await writeToken(file, OLD_TOKEN)
  await writeFile(file, text)
  await chmod(file, mode)
}

async function failure(action: () => Promise<unknown>): Promise<CredentialsError> {
  try {
    await action()
  } catch (error) {
    expect(error).toBeInstanceOf(CredentialsError)
    return error as CredentialsError
  }
  throw new Error('expected a CredentialsError, and nothing was thrown')
}

function expectNoSecret(error: Error): void {
  for (const secret of [TOKEN, OLD_TOKEN, COOKIE_SECRET, 'TESTTEST']) {
    expect(error.message).not.toContain(secret)
    expect(String(error.stack)).not.toContain(secret)
  }
}

describe('writeToken', () => {
  it('creates the folder for the owner alone and the file with mode 0600', async () => {
    await writeToken(file, TOKEN)
    expect((await stat(join(folder, 'dsh-home'))).mode & 0o777).toBe(0o700)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readFile(file, 'utf8')).toBe(`version: 1\nrefs:\n  ${TOKEN_REF}: ${TOKEN}\n`)
  })

  it('leaves nothing beside the file: no temporary file, no lock', async () => {
    await writeToken(file, TOKEN)
    await writeToken(file, OLD_TOKEN)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })

  it("replaces the token and keeps dsh's own record, byte for byte", async () => {
    await existing(AS_DSH_WRITES_IT)
    await writeToken(file, TOKEN)
    expect(await readFile(file, 'utf8')).toBe(AS_DSH_WRITES_IT.replace(OLD_TOKEN, TOKEN))
  })

  it('keeps every other key, other references and comments', async () => {
    const before = `# Written by dsh. Do not share.
version: 1
refs:
  # another service
  OTHER_KEY: other-value
  ${TOKEN_REF}: ${OLD_TOKEN} # the server
records:
  client-connection/browser-session: { kind: grant, payload: { version: 1, secret: ${COOKIE_SECRET} } }
  plugin/big: { kind: grant, payload: { serial: 12345678901234567890 } }
somethingNew:
  - kept: true
`
    await existing(before)
    await writeToken(file, TOKEN)
    const after = await readFile(file, 'utf8')
    expect(after).toBe(before.replace(OLD_TOKEN, TOKEN))
    expect(parse(after, { intAsBigInt: true })).toEqual({
      version: 1n,
      refs: { OTHER_KEY: 'other-value', [TOKEN_REF]: TOKEN },
      records: {
        'client-connection/browser-session': { kind: 'grant', payload: { version: 1n, secret: COOKIE_SECRET } },
        'plugin/big': { kind: 'grant', payload: { serial: 12345678901234567890n } },
      },
      somethingNew: [{ kept: true }],
    })
  })

  it('adds the token to a file that has records and no references', async () => {
    await existing(`version: 1\nrecords:\n  a/b:\n    kind: grant\n    payload: 1\n`)
    await writeToken(file, TOKEN)
    expect(parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      records: { 'a/b': { kind: 'grant', payload: 1 } },
      refs: { [TOKEN_REF]: TOKEN },
    })
  })

  it.each([
    ['an empty file', ''],
    ['a file of comments', '# nothing yet\n'],
    ['an empty references section', 'version: 1\nrefs:\n'],
    ['a references section that is {}', 'version: 1\nrefs: {}\n'],
  ])('fills %s', async (_name, text) => {
    await existing(text)
    await writeToken(file, TOKEN)
    expect(parse(await readFile(file, 'utf8'))).toEqual({ version: 1, refs: { [TOKEN_REF]: TOKEN } })
    expect(await readToken(file)).toBe(TOKEN)
  })

  it('narrows a file that others could read', async () => {
    await existing(AS_DSH_WRITES_IT, 0o644)
    await writeToken(file, TOKEN)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readToken(file)).toBe(TOKEN)
  })

  it('writes a token that YAML would read as something else in quotes', async () => {
    for (const odd of ['12345', 'true', 'null', '0x1F', '-', '~', '[a]', '{a}', 'a:b', '#a', "it's", '"q"', '1e3', '@a', '`a`', '!a', '%a', '&a', '*a', '|', '>']) {
      await writeToken(file, odd)
      expect(await readToken(file)).toBe(odd)
      expect(parse(await readFile(file, 'utf8'))).toEqual({ version: 1, refs: { [TOKEN_REF]: odd } })
    }
  })

  it.each([
    ['nothing', ''],
    ['a space', 'lls_TESTTEST_a b'],
    ['a line break', 'lls_TESTTEST_a\nb'],
    ['a line break at the end', `${TOKEN}\n`],
    ['a tab', 'lls_TESTTEST_a\tb'],
    ['a letter outside ASCII', 'lls_TESTTEST_é'],
    ['far too much', 'x'.repeat(4097)],
  ])('refuses a token with %s, without repeating it', async (_name, bad) => {
    const error = await failure(() => writeToken(file, bad))
    expect(error.code).toBe('bad-token')
    if (bad !== '') expect(error.message).not.toContain(bad.slice(0, 12))
    expectNoSecret(error)
    await expect(stat(file)).rejects.toThrow(/ENOENT/)
  })

  it.each([
    ['broken YAML', `version: 1\nrefs:\n  ${TOKEN_REF}: "${OLD_TOKEN}\n`, /not valid YAML \([A-Z_]+ at line \d+, column \d+/],
    ['the same key twice', `version: 1\nrefs:\n  ${TOKEN_REF}: ${OLD_TOKEN}\n  ${TOKEN_REF}: ${COOKIE_SECRET}\n`, /not valid YAML \(DUPLICATE_KEY at line 4, column 3\)/],
    ['a list', `- ${OLD_TOKEN}\n`, /it is not a mapping/],
    ['a bare value', `${OLD_TOKEN}\n`, /it is not a mapping/],
    ['the old layout with no version', `${TOKEN_REF}: ${OLD_TOKEN}\n`, /it is not a version 1 credentials file/],
    ['a later version', `version: 2\nrefs:\n  ${TOKEN_REF}: ${OLD_TOKEN}\n`, /it is not a version 1 credentials file/],
    ['references that are a list', `version: 1\nrefs:\n  - ${OLD_TOKEN}\n`, /its "refs" section is not a mapping/],
    ['references that are text', `version: 1\nrefs: ${OLD_TOKEN}\n`, /its "refs" section is not a mapping/],
  ])('leaves a file with %s as it is, and says why without quoting it', async (_name, text, why) => {
    await existing(text)
    for (const action of [() => writeToken(file, TOKEN), () => removeToken(file), () => readToken(file), () => readCookieSecret(file), () => removeCookieSecret(file)]) {
      const error = await failure(action)
      expect(error.code).toBe('not-understood')
      expect(error.message).toMatch(why)
      expect(error.message).toContain(file)
      expectNoSecret(error)
    }
    expect(await readFile(file, 'utf8')).toBe(text)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })
})

describe('readToken', () => {
  it('returns the token', async () => {
    await existing(AS_DSH_WRITES_IT)
    expect(await readToken(file)).toBe(OLD_TOKEN)
  })

  it.each([
    ['there is no file', undefined],
    ['the file is empty', ''],
    ['there are no references', 'version: 1\nrecords: {}\n'],
    ['the references are empty', 'version: 1\nrefs:\n'],
    ['the references hold only other things', 'version: 1\nrefs:\n  OTHER_KEY: x\n'],
  ])('returns nothing when %s', async (_name, text) => {
    if (text !== undefined) await existing(text)
    expect(await readToken(file)).toBeUndefined()
  })

  it.each([0o644, 0o640, 0o604, 0o660, 0o666, 0o620, 0o602, 0o610, 0o601])('refuses a file with mode %o and says how to fix it', async (mode) => {
    await existing(AS_DSH_WRITES_IT, mode)
    const error = await failure(() => readToken(file))
    expect(error.code).toBe('readable-by-others')
    expect(error.message).toContain(`its mode is ${mode.toString(8)}`)
    expect(error.message).toContain(`Fix it with: chmod 600 '${file}'`)
    expectNoSecret(error)
  })

  it.each([0o600, 0o400])('reads a file with mode %o', async (mode) => {
    await existing(AS_DSH_WRITES_IT, mode)
    expect(await readToken(file)).toBe(OLD_TOKEN)
  })

  it('gives a command that works for a path with spaces and quotes in it', async () => {
    const awkward = join(folder, "it's a folder", '.credentials.yaml')
    await writeToken(awkward, TOKEN)
    await chmod(awkward, 0o644)
    const error = await failure(() => readToken(awkward))
    const command = /Fix it with: (chmod 600 .*)$/.exec(error.message)?.[1]
    expect(command).toBe(`chmod 600 ${shellQuote(awkward)}`)
    expect(spawnSync('sh', ['-c', String(command)]).status).toBe(0)
    expect(await readToken(awkward)).toBe(TOKEN)
  })

  it.each([
    ['a number', `version: 1\nrefs:\n  ${TOKEN_REF}: 12345\n`],
    ['empty text', `version: 1\nrefs:\n  ${TOKEN_REF}: ''\n`],
    ['a mapping', `version: 1\nrefs:\n  ${TOKEN_REF}:\n    value: ${OLD_TOKEN}\n`],
    ['nothing', `version: 1\nrefs:\n  ${TOKEN_REF}:\n`],
  ])('refuses a token entry that is %s', async (_name, text) => {
    await existing(text)
    const error = await failure(() => readToken(file))
    expect(error.code).toBe('not-understood')
    expect(error.message).toContain(`its ${TOKEN_REF} entry is not text`)
    expectNoSecret(error)
  })
})

describe('readCookieSecret', () => {
  it("returns the secret dsh signs its sign-in cookies with, from dsh's own record", async () => {
    expect(COOKIE_SECRET_RECORD).toBe('client-connection/browser-session')
    await existing(AS_DSH_WRITES_IT)
    expect(await readCookieSecret(file)).toBe(COOKIE_SECRET)
  })

  it.each([
    ['there is no file', undefined],
    ['the file is empty', ''],
    ['there are no records', `version: 1\nrefs:\n  ${TOKEN_REF}: ${OLD_TOKEN}\n`],
    ['the records are empty', 'version: 1\nrecords: {}\n'],
    ['the records hold only others', 'version: 1\nrecords:\n  plugin/other: { kind: grant, payload: { version: 1, secret: not-this-one } }\n'],
    ['the record has no payload', `version: 1\nrecords:\n  ${COOKIE_SECRET_RECORD}: { kind: grant }\n`],
    ['its secret is not text', `version: 1\nrecords:\n  ${COOKIE_SECRET_RECORD}: { kind: grant, payload: { version: 1, secret: 12345 } }\n`],
  ])('returns nothing when %s', async (_name, text) => {
    if (text !== undefined) await existing(text)
    expect(await readCookieSecret(file)).toBeUndefined()
  })

  it('refuses a file others can read, as readToken does, without quoting it', async () => {
    await existing(AS_DSH_WRITES_IT, 0o640)
    const error = await failure(() => readCookieSecret(file))
    expect(error.code).toBe('readable-by-others')
    expectNoSecret(error)
  })
})

describe('removeCookieSecret', () => {
  it("removes dsh's cookie record and nothing else: the token stays", async () => {
    await existing(AS_DSH_WRITES_IT)
    expect(await removeCookieSecret(file)).toBe(true)
    expect(await readCookieSecret(file)).toBeUndefined()
    expect(await readToken(file)).toBe(OLD_TOKEN)
    expect(await readFile(file, 'utf8')).toBe(`version: 1\nrefs:\n  ${TOKEN_REF}: ${OLD_TOKEN}\nrecords: {}\n`)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })

  it('keeps every other record, key and comment as it was', async () => {
    const before = `# Written by dsh. Do not share.
version: 1
refs:
  ${TOKEN_REF}: ${OLD_TOKEN} # the server
records:
  client-connection/browser-session: { kind: grant, payload: { version: 1, secret: ${COOKIE_SECRET} } }
  plugin/big: { kind: grant, payload: { serial: 12345678901234567890 } }
somethingNew:
  - kept: true
`
    await existing(before)
    expect(await removeCookieSecret(file)).toBe(true)
    expect(await readFile(file, 'utf8')).toBe(before.replace(/^ {2}client-connection\/browser-session: .*\n/m, ''))
  })

  it("takes the comment above the record with it, as dsh does, and leaves the next record's", async () => {
    await existing(`version: 1\nrecords:\n  # dsh's own\n  ${COOKIE_SECRET_RECORD}:\n    kind: grant\n    payload: { version: 1, secret: ${COOKIE_SECRET} }\n  # a plugin's\n  plugin/other:\n    kind: grant\n    payload: 1\n`)
    expect(await removeCookieSecret(file)).toBe(true)
    expect(await readFile(file, 'utf8')).toBe("version: 1\nrecords:\n  # a plugin's\n  plugin/other:\n    kind: grant\n    payload: 1\n")
  })

  it('says there was nothing to remove, and changes nothing', async () => {
    expect(await removeCookieSecret(file)).toBe(false)
    await expect(stat(join(folder, 'dsh-home'))).rejects.toThrow(/ENOENT/)
    for (const text of [`version: 1\nrefs:\n  ${TOKEN_REF}: ${OLD_TOKEN}\n`, 'version: 1\nrecords: {}\n', 'version: 1\nrecords:\n  plugin/other: { kind: grant, payload: 1 }\n', '']) {
      await existing(text)
      const before = (await stat(file)).ino
      expect(await removeCookieSecret(file)).toBe(false)
      expect((await stat(file)).ino).toBe(before)
      expect(await readFile(file, 'utf8')).toBe(text)
    }
  })

  it('lets dsh make a record again, and removes that one too', async () => {
    await existing(AS_DSH_WRITES_IT)
    await removeCookieSecret(file)
    // As dsh writes one when it starts and finds none.
    await writeFile(file, `version: 1\nrefs:\n  ${TOKEN_REF}: ${OLD_TOKEN}\nrecords:\n  ${COOKIE_SECRET_RECORD}:\n    kind: grant\n    payload:\n      version: 1\n      secret: TESTTEST-a-later-secret-0123456789abcdefgh\n`)
    expect(await readCookieSecret(file)).toBe('TESTTEST-a-later-secret-0123456789abcdefgh')
    expect(await removeCookieSecret(file)).toBe(true)
    expect(await readCookieSecret(file)).toBeUndefined()
  })
})

describe('removeToken', () => {
  it('removes the token and nothing else', async () => {
    await existing(AS_DSH_WRITES_IT)
    expect(await removeToken(file)).toBe(true)
    expect(await readToken(file)).toBeUndefined()
    expect(parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      refs: {},
      records: { 'client-connection/browser-session': { kind: 'grant', payload: { version: 1, secret: COOKIE_SECRET } } },
    })
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })

  it('keeps other references', async () => {
    await existing(`version: 1\nrefs:\n  OTHER_KEY: x\n  ${TOKEN_REF}: ${OLD_TOKEN}\n`)
    expect(await removeToken(file)).toBe(true)
    expect(await readFile(file, 'utf8')).toBe('version: 1\nrefs:\n  OTHER_KEY: x\n')
  })

  it('says there was nothing to remove, and changes nothing', async () => {
    expect(await removeToken(file)).toBe(false)
    await expect(stat(join(folder, 'dsh-home'))).rejects.toThrow(/ENOENT/)
    const text = 'version: 1\nrefs:\n  OTHER_KEY: x\n'
    await existing(text)
    const before = (await stat(file)).ino
    expect(await removeToken(file)).toBe(false)
    expect((await stat(file)).ino).toBe(before)
    expect(await readFile(file, 'utf8')).toBe(text)
  })

  it('lets a new token be written afterwards', async () => {
    await existing(AS_DSH_WRITES_IT)
    await removeToken(file)
    await writeToken(file, TOKEN)
    expect(await readToken(file)).toBe(TOKEN)
    expect(parse(await readFile(file, 'utf8')).records).toBeDefined()
  })
})

describe("the writer lock, shared with dsh's own writes", () => {
  const lock = (): string => `${file}.lock`

  it('waits for a running writer and gives up after the time allowed, leaving the file alone', async () => {
    await existing(AS_DSH_WRITES_IT)
    // This test's own process is certainly running.
    await writeFile(lock(), `${process.pid}\n`)
    for (const action of [() => writeToken(file, TOKEN, { lockWaitMs: 80 }), () => removeToken(file, { lockWaitMs: 80 }), () => removeCookieSecret(file, { lockWaitMs: 80 })]) {
      const started = Date.now()
      const error = await failure(action)
      expect(error.code).toBe('locked')
      expect(error.message).toContain(lock())
      expect(Date.now() - started).toBeGreaterThanOrEqual(80)
      expectNoSecret(error)
    }
    expect(await readFile(file, 'utf8')).toBe(AS_DSH_WRITES_IT)
    expect(await readFile(lock(), 'utf8')).toBe(`${process.pid}\n`)
  })

  it('goes ahead as soon as the other writer finishes', async () => {
    await existing(AS_DSH_WRITES_IT)
    await writeFile(lock(), `${process.pid}\n`)
    const release = setTimeout(() => void rm(lock()), 60)
    try {
      await writeToken(file, TOKEN, { lockWaitMs: 5000 })
    } finally {
      clearTimeout(release)
    }
    expect(await readToken(file)).toBe(TOKEN)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })

  it('takes over the lock of a writer that no longer exists', async () => {
    await existing(AS_DSH_WRITES_IT)
    const gone = spawnSync(process.execPath, ['-e', ''])
    expect(gone.status).toBe(0)
    await writeFile(lock(), `${gone.pid}\n`)
    await writeToken(file, TOKEN, { lockWaitMs: 2000 })
    expect(await readToken(file)).toBe(TOKEN)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })

  it('does not take over a lock it cannot read a process from', async () => {
    await existing(AS_DSH_WRITES_IT)
    for (const content of ['', '12345', 'not a pid\n', '0\n', '-1\n']) {
      await writeFile(lock(), content)
      const error = await failure(() => writeToken(file, TOKEN, { lockWaitMs: 40 }))
      expect(error.code).toBe('locked')
      expect(await readFile(lock(), 'utf8')).toBe(content)
    }
    expect(await readFile(file, 'utf8')).toBe(AS_DSH_WRITES_IT)
  })

  it('releases the lock when the write fails', async () => {
    await existing('- not a credentials file\n')
    await failure(() => writeToken(file, TOKEN))
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })

  it('lets two writes at the same moment both finish, one after the other', async () => {
    await existing(AS_DSH_WRITES_IT)
    const tokens = Array.from({ length: 8 }, (_unused, index) => `lls_TESTTEST_writer${index}`)
    await Promise.all(tokens.map((token) => writeToken(file, token)))
    expect(tokens).toContain(await readToken(file))
    expect(parse(await readFile(file, 'utf8')).records).toEqual(parse(AS_DSH_WRITES_IT).records)
    expect(await readdir(join(folder, 'dsh-home'))).toEqual(['.credentials.yaml'])
  })
})

describe('shellQuote', () => {
  it.each([
    ['', "''"],
    ['plain', "'plain'"],
    ['/home/you/My Files/x', "'/home/you/My Files/x'"],
    ["it's", "'it'\\''s'"],
    ["''", "''\\'''\\'''"],
    ['$HOME `id` "q" \\ * ? ; & | > <', "'$HOME `id` \"q\" \\ * ? ; & | > <'"],
  ])('quotes %j as %s', (word, quoted) => {
    expect(shellQuote(word)).toBe(quoted)
  })

  it('gives the shell back exactly the word it was given', () => {
    const words = ['', ' ', 'a b', "it's", "'", "''", "a'b'c", '$HOME', '`id`', '$(id)', '"', '\\', '\\n', '-n', '--', 'a\tb', '*', '~', '!', '#x', 'é', '日本', 'a;b|c&d', '>out']
    for (const word of words) {
      const result = spawnSync('sh', ['-c', `printf '%s' ${shellQuote(word)}`], { encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stdout).toBe(word)
    }
  })

  it.each(['a\nb', 'a\rb', 'a\0b', '\n'])('refuses %j', (word) => {
    expect(() => shellQuote(word)).toThrow(/line break/)
  })
})
