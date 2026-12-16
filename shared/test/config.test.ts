import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  canonicalJson,
  ConfigError,
  configHash,
  defaultConfig,
  DEFAULT_MODEL,
  DEFAULT_OPTIONS,
  loadConfig,
  normalizeServer,
  parseConfig,
  saveConfig,
  ServerAddressError,
  validateConfig,
} from '../src/config.ts'
import type { FieldbookConfig } from '../src/config.ts'

const GOOD: FieldbookConfig = {
  version: 1,
  server: { url: 'http://YOUR-SERVER.local:8080' },
  model: { id: 'qwen3.8-flash-next', contextWindow: 262144, images: true },
  options: { commandsNetwork: 'ask', useAgentsHome: false },
}

describe('normalizeServer', () => {
  const accepted: [input: string, result: string][] = [
    ['YOUR-SERVER.local', 'http://YOUR-SERVER.local:8080'],
    ['YOUR-SERVER.local:8080', 'http://YOUR-SERVER.local:8080'],
    ['YOUR-SERVER.local:9000', 'http://YOUR-SERVER.local:9000'],
    ['http://YOUR-SERVER.local', 'http://YOUR-SERVER.local:8080'],
    ['http://YOUR-SERVER.local:8080', 'http://YOUR-SERVER.local:8080'],
    ['http://YOUR-SERVER.local:80', 'http://YOUR-SERVER.local:80'],
    ['https://YOUR-SERVER.local', 'https://YOUR-SERVER.local'],
    ['https://YOUR-SERVER.local:8443', 'https://YOUR-SERVER.local:8443'],
    ['https://YOUR-SERVER.local:443', 'https://YOUR-SERVER.local:443'],
    // A trailing slash or /v1, in every form.
    ['YOUR-SERVER.local/', 'http://YOUR-SERVER.local:8080'],
    ['YOUR-SERVER.local/v1', 'http://YOUR-SERVER.local:8080'],
    ['YOUR-SERVER.local:9000/v1/', 'http://YOUR-SERVER.local:9000'],
    ['http://YOUR-SERVER.local/', 'http://YOUR-SERVER.local:8080'],
    ['http://YOUR-SERVER.local:8080/v1', 'http://YOUR-SERVER.local:8080'],
    ['https://YOUR-SERVER.local/', 'https://YOUR-SERVER.local'],
    ['https://YOUR-SERVER.local/v1', 'https://YOUR-SERVER.local'],
    ['https://YOUR-SERVER.local:8443/v1/', 'https://YOUR-SERVER.local:8443'],
    // Spaces around it, a scheme in capitals, a port with leading zeros.
    ['  YOUR-SERVER.local  ', 'http://YOUR-SERVER.local:8080'],
    ['YOUR-SERVER.local\n', 'http://YOUR-SERVER.local:8080'],
    ['HTTPS://YOUR-SERVER.local', 'https://YOUR-SERVER.local'],
    ['YOUR-SERVER.local:08080', 'http://YOUR-SERVER.local:8080'],
    // Other kinds of name.
    ['outcrop', 'http://outcrop:8080'],
    ['my_server.lan', 'http://my_server.lan:8080'],
    ['localhost:8188', 'http://localhost:8188'],
    ['192.0.2.7', 'http://192.0.2.7:8080'],
    ['192.0.2.7:8188', 'http://192.0.2.7:8188'],
    ['[2001:db8::7]', 'http://[2001:db8::7]:8080'],
    ['https://[2001:db8::7]:8443/v1', 'https://[2001:db8::7]:8443'],
  ]
  it.each(accepted)('accepts %s', (input, result) => {
    expect(normalizeServer(input)).toBe(result)
  })

  it.each(accepted)('gives back its own result unchanged for %s', (input) => {
    const once = normalizeServer(input)
    expect(normalizeServer(once)).toBe(once)
  })

  const refused: [input: string, message: RegExp][] = [
    ['', /Give the server's name or address/],
    ['   ', /Give the server's name or address/],
    ['YOUR SERVER.local', /no spaces/],
    ['YOUR-SERVER.local\tx', /no spaces/],
    ['ftp://YOUR-SERVER.local', /starts with http:\/\/ or https:\/\//],
    ['ws://YOUR-SERVER.local:8080', /starts with http:\/\/ or https:\/\//],
    ['file:///etc/passwd', /starts with http:\/\/ or https:\/\//],
    ['http://you@YOUR-SERVER.local', /user name or a password/],
    ['http://you:secret@YOUR-SERVER.local:8080', /user name or a password/],
    ['you@YOUR-SERVER.local', /user name or a password/],
    ['http://YOUR-SERVER.local:8080?x=1', /must not contain "\?"/],
    ['http://YOUR-SERVER.local:8080/?', /must not contain "\?"/],
    ['YOUR-SERVER.local/v1?key=abc', /must not contain "\?"/],
    ['http://YOUR-SERVER.local:8080#top', /must not contain "#"/],
    ['http://YOUR-SERVER.local:8080/api', /must not contain a path/],
    ['http://YOUR-SERVER.local:8080/v1/chat/completions', /must not contain a path/],
    ['http://YOUR-SERVER.local:8080/v2', /must not contain a path/],
    ['YOUR-SERVER.local//', /must not contain a path/],
    ['http://YOUR-SERVER.local:8080/V1', /must not contain a path/],
    ['YOUR-SERVER.local:0', /port must be a number from 1 to 65535/],
    ['YOUR-SERVER.local:65536', /port must be a number from 1 to 65535/],
    ['YOUR-SERVER.local:http', /port must be a number from 1 to 65535/],
    ['YOUR-SERVER.local:', /port must be a number from 1 to 65535/],
    ['https://YOUR-SERVER.local:-1', /port must be a number from 1 to 65535/],
    ['2001:db8::7', /IPv6 address in square brackets/],
    ['[2001:db8::7', /not a server name or address/],
    ['[not-an-address]', /not a server name or address/],
    ['[fe80::1%eth0]', /not a server name or address/],
    ['http://', /not a server name or address/],
    ['http:///v1', /not a server name or address/],
    ['.local', /not a server name or address/],
    ['YOUR-SERVER.local.', /not a server name or address/],
    ['-server.local', /not a server name or address/],
    ['server-.local', /not a server name or address/],
    ['300.1.1.1', /not a server name or address/],
    ['1.2.3', /not a server name or address/],
    ['0x7f.1', /not a server name or address/],
    ['server.5', /not a server name or address/],
    ['sérveur.local', /not a server name or address/],
    ['a'.repeat(64) + '.local', /not a server name or address/],
    ['<script>', /not a server name or address/],
    ['YOUR-SERVER.local\\v1', /not a server name or address/],
    // A token pasted into the address field: one of Outcrop's, or any word with "_" in it.
    ['lls_TESTTEST_0123456789', /looks like a token, not a server/],
    ['LLS_TESTTEST_0123456789', /looks like a token, not a server/],
    ['http://lls_TESTTEST_0123456789:8080', /looks like a token, not a server/],
    ['https://lls_TESTTEST.example/v1', /looks like a token, not a server/],
    ['sk_TESTTEST_0123456789', /looks like a token, not a server/],
    ['my_server', /looks like a token, not a server/],
  ]
  it.each(refused)('refuses %j', (input, message) => {
    expect(() => normalizeServer(input)).toThrow(ServerAddressError)
    expect(() => normalizeServer(input)).toThrow(message)
  })

  it('does not repeat what was typed in its messages', () => {
    const pasted = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
    for (const input of [`${pasted} x`, `ftp://${pasted}`, `http://${pasted}@host`, `host/${pasted}`, `host:${pasted}`, `host?${pasted}`, `${pasted}.`, pasted, `${pasted}:8080`, `https://${pasted}/v1`]) {
      let message = ''
      try {
        normalizeServer(input)
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).not.toBe('')
      expect(message).not.toContain(pasted)
      expect(message).not.toContain('TESTTEST')
    }
  })
})

describe('validateConfig', () => {
  it('accepts a complete configuration and returns it', () => {
    expect(validateConfig(GOOD)).toEqual({ ok: true, config: GOOD })
  })

  it('fills in everything but the server', () => {
    const result = validateConfig({ version: 1, server: { url: 'https://YOUR-SERVER.local' } })
    expect(result).toEqual({
      ok: true,
      config: { version: 1, server: { url: 'https://YOUR-SERVER.local' }, model: DEFAULT_MODEL, options: DEFAULT_OPTIONS },
    })
  })

  it('fills in single keys that are left out', () => {
    const result = parseConfig({ ...GOOD, model: { id: 'other-model' }, options: { commandsNetwork: 'allow' } })
    expect(result.model).toEqual({ ...DEFAULT_MODEL, id: 'other-model' })
    expect(result.options).toEqual({ ...DEFAULT_OPTIONS, commandsNetwork: 'allow' })
  })

  it('has the defaults the plan states', () => {
    expect(DEFAULT_MODEL).toEqual({ id: 'qwen3.8-flash-next', contextWindow: 262144, images: true })
    expect(DEFAULT_OPTIONS).toEqual({ commandsNetwork: 'per-site', useAgentsHome: false })
    expect(defaultConfig('YOUR-SERVER.local')).toEqual({ ...GOOD, options: { ...GOOD.options, commandsNetwork: 'per-site' } })
  })

  const invalid: [name: string, value: unknown, field: string, message: RegExp][] = [
    ['not an object', 'http://YOUR-SERVER.local:8080', '', /must be a JSON object/],
    ['an array', [GOOD], '', /must be a JSON object/],
    ['null', null, '', /must be a JSON object/],
    ['no version', { server: GOOD.server }, 'version', /version is missing/],
    ['a later version', { ...GOOD, version: 2 }, 'version', /version is 2, and this Fieldbook reads version 1/],
    ['a version in quotes', { ...GOOD, version: '1' }, 'version', /version is "1"/],
    ['no server', { version: 1 }, 'server', /server must be an object/],
    ['a server that is a string', { ...GOOD, server: 'YOUR-SERVER.local' }, 'server', /server must be an object/],
    ['no address', { ...GOOD, server: {} }, 'server.url', /server\.url must be the server's address/],
    ['an address that is a number', { ...GOOD, server: { url: 8080 } }, 'server.url', /server\.url must be the server's address/],
    ['a trailing slash', { ...GOOD, server: { url: 'http://YOUR-SERVER.local:8080/' } }, 'server.url', /server\.url must be written as "http:\/\/YOUR-SERVER\.local:8080"/],
    ['a /v1 path', { ...GOOD, server: { url: 'http://YOUR-SERVER.local:8080/v1' } }, 'server.url', /server\.url must be written as "http:\/\/YOUR-SERVER\.local:8080"/],
    ['no scheme', { ...GOOD, server: { url: 'YOUR-SERVER.local' } }, 'server.url', /server\.url must be written as "http:\/\/YOUR-SERVER\.local:8080"/],
    ['http without a port', { ...GOOD, server: { url: 'http://YOUR-SERVER.local' } }, 'server.url', /server\.url must be written as "http:\/\/YOUR-SERVER\.local:8080"/],
    ['an address with a password', { ...GOOD, server: { url: 'http://a:b@YOUR-SERVER.local:8080' } }, 'server.url', /server\.url is not a server address.*user name or a password/],
    ['an address with a path', { ...GOOD, server: { url: 'http://YOUR-SERVER.local:8080/api' } }, 'server.url', /server\.url is not a server address.*path/],
    ['an unknown server key', { ...GOOD, server: { url: GOOD.server.url, token: 'x' } }, 'server.token', /server\.token is not a setting Fieldbook knows/],
    ['a model that is a string', { ...GOOD, model: 'qwen' }, 'model', /model must be an object/],
    ['an empty model id', { ...GOOD, model: { ...GOOD.model, id: '' } }, 'model.id', /model\.id must be the model's name/],
    ['a model id with a space', { ...GOOD, model: { ...GOOD.model, id: 'qwen 3' } }, 'model.id', /model\.id must be the model's name/],
    ['a model id with a line break', { ...GOOD, model: { ...GOOD.model, id: 'qwen\nx' } }, 'model.id', /model\.id must be the model's name/],
    ['a model id that is a number', { ...GOOD, model: { ...GOOD.model, id: 3 } }, 'model.id', /model\.id must be the model's name/],
    ['a window of zero', { ...GOOD, model: { ...GOOD.model, contextWindow: 0 } }, 'model.contextWindow', /model\.contextWindow must be a whole number of tokens, 1 or more \(found 0\)/],
    ['a window with a fraction', { ...GOOD, model: { ...GOOD.model, contextWindow: 262144.5 } }, 'model.contextWindow', /model\.contextWindow must be a whole number/],
    ['a window in quotes', { ...GOOD, model: { ...GOOD.model, contextWindow: '262144' } }, 'model.contextWindow', /model\.contextWindow must be a whole number.*found "262144"/],
    ['images as a word', { ...GOOD, model: { ...GOOD.model, images: 'yes' } }, 'model.images', /model\.images must be true or false \(found "yes"\)/],
    ['an unknown model key', { ...GOOD, model: { ...GOOD.model, maxTokens: 4096 } }, 'model.maxTokens', /model\.maxTokens is not a setting Fieldbook knows/],
    ['options that are a list', { ...GOOD, options: [] }, 'options', /options must be an object/],
    ['an unknown network setting', { ...GOOD, options: { ...GOOD.options, commandsNetwork: 'deny' } }, 'options.commandsNetwork', /options\.commandsNetwork must be "per-site", "every-site", "ask" or "allow" \(found "deny"\)/],
    ['a network setting that is true', { ...GOOD, options: { ...GOOD.options, commandsNetwork: true } }, 'options.commandsNetwork', /options\.commandsNetwork must be "per-site", "every-site", "ask" or "allow" \(found true\)/],
    ['useAgentsHome as a number', { ...GOOD, options: { ...GOOD.options, useAgentsHome: 1 } }, 'options.useAgentsHome', /options\.useAgentsHome must be true or false \(found 1\)/],
    ['webSearch as a word', { ...GOOD, options: { ...GOOD.options, webSearch: 'on' } }, 'options.webSearch', /options\.webSearch must be true or false \(found "on"\)/],
    ['a misspelt option', { ...GOOD, options: { ...GOOD.options, commandNetwork: 'ask' } }, 'options.commandNetwork', /options\.commandNetwork is not a setting Fieldbook knows/],
    ['an unknown section', { ...GOOD, telemetry: true }, 'telemetry', /telemetry is not a setting Fieldbook knows/],
  ]
  it.each(invalid)('refuses %s, naming the field', (_name, value, field, message) => {
    const result = validateConfig(value)
    expect(result.ok).toBe(false)
    if (result.ok) return
    const problem = result.problems.find((candidate) => candidate.field === field)
    expect(problem, JSON.stringify(result.problems)).toBeDefined()
    expect(problem?.message).toMatch(message)
    expect(() => parseConfig(value)).toThrow(ConfigError)
    expect(() => parseConfig(value)).toThrow(message)
  })

  it('takes checkpoint settings, each optional, and refuses wrong ones', () => {
    const base = { version: 1, server: { url: 'http://box.local:8080' } }
    const ok = validateConfig({ ...base, checkpoints: { enabled: false, maxFileMB: 2.5, keepDays: 7 } })
    expect(ok.ok && ok.config.checkpoints).toEqual({ enabled: false, maxFileMB: 2.5, keepDays: 7 })
    const none = validateConfig(base)
    expect(none.ok && none.config.checkpoints).toBeUndefined()
    const bad = validateConfig({ ...base, checkpoints: { enabled: 'yes', maxFileMB: 0, keepDays: 1.5, other: 1 } })
    expect(bad.ok ? [] : bad.problems.map((problem) => problem.field).sort()).toEqual(['checkpoints.enabled', 'checkpoints.keepDays', 'checkpoints.maxFileMB', 'checkpoints.other'])
  })

  it("takes Windows' setting (a new session stops older commands), off when left out, outside what dsh is started with", () => {
    const base = { version: 1, server: { url: 'http://box.local:8080' } }
    const on = validateConfig({ ...base, windows: { stopOlderCommandsOnNewSession: true } })
    expect(on.ok && on.config.windows).toEqual({ stopOlderCommandsOnNewSession: true })
    const none = validateConfig(base)
    expect(none.ok && none.config.windows).toBeUndefined()
    if (on.ok && none.ok) expect(configHash(on.config)).toBe(configHash(none.config))
    const bad = validateConfig({ ...base, windows: { stopOlderCommandsOnNewSession: 'yes', other: 1 } })
    expect(bad.ok ? [] : bad.problems.map((problem) => problem.field).sort()).toEqual(['windows.other', 'windows.stopOlderCommandsOnNewSession'])
    expect(validateConfig({ ...base, windows: 1 }).ok).toBe(false)
  })

  it('reports every problem at once', () => {
    const result = validateConfig({ version: 3, server: { url: 'x y' }, model: { images: 0 }, options: { commandsNetwork: 'no' } })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.problems.map((problem) => problem.field)).toEqual(['version', 'server.url', 'model.images', 'options.commandsNetwork'])
  })

  it('names a token in the address as such, and does not print it', () => {
    for (const url of ['lls_TESTTEST_0123456789', 'http://lls_TESTTEST_0123456789:8080', 'TESTTEST_0123456789']) {
      const result = validateConfig({ ...GOOD, server: { url } })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.problems.map((problem) => problem.message)).toEqual([expect.stringMatching(/^server\.url is not a server address\. That looks like a token, not a server/)])
      expect(JSON.stringify(result.problems)).not.toContain('TESTTEST')
    }
  })

  it('does not print a long wrong value in full', () => {
    const result = validateConfig({ ...GOOD, options: { ...GOOD.options, commandsNetwork: 'x'.repeat(500) } })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.problems[0]?.message.length).toBeLessThan(140)
  })
})

describe('loadConfig and saveConfig', () => {
  let folder = ''
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'fieldbook-config-'))
  })
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  it('returns nothing when there is no file yet', async () => {
    expect(await loadConfig(join(folder, 'config.json'))).toBeUndefined()
  })

  it('writes the file and reads it back', async () => {
    const file = join(folder, 'config', 'config.json')
    await saveConfig(file, GOOD)
    expect(await loadConfig(file)).toEqual(GOOD)
    expect(await readFile(file, 'utf8')).toBe(`${JSON.stringify(GOOD, null, 2)}\n`)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(join(folder, 'config'))).mode & 0o777).toBe(0o700)
  })

  it('writes the keys in one order whatever order they were given in', async () => {
    const file = join(folder, 'config.json')
    const shuffled = {
      options: { useAgentsHome: false, commandsNetwork: 'ask' },
      model: { images: true, contextWindow: 262144, id: 'qwen3.8-flash-next' },
      server: { url: 'http://YOUR-SERVER.local:8080' },
      version: 1,
    } as FieldbookConfig
    await saveConfig(file, shuffled)
    expect(await readFile(file, 'utf8')).toBe(`${JSON.stringify(GOOD, null, 2)}\n`)
  })

  it('replaces the file in one step and leaves no temporary file', async () => {
    const file = join(folder, 'config.json')
    await saveConfig(file, GOOD)
    const before = (await stat(file)).ino
    await saveConfig(file, { ...GOOD, options: { ...GOOD.options, commandsNetwork: 'allow' } })
    expect((await stat(file)).ino).not.toBe(before)
    expect(await readdir(folder)).toEqual(['config.json'])
    expect((await loadConfig(file))?.options.commandsNetwork).toBe('allow')
  })

  it('narrows a file that others could read', async () => {
    const file = join(folder, 'config.json')
    await writeFile(file, '{}', { mode: 0o644 })
    await saveConfig(file, GOOD)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('refuses to write a configuration that is not valid, and leaves the file alone', async () => {
    const file = join(folder, 'config.json')
    await saveConfig(file, GOOD)
    const bad = { ...GOOD, server: { url: 'http://YOUR-SERVER.local:8080/v1' } }
    await expect(saveConfig(file, bad)).rejects.toThrow(ConfigError)
    expect(await loadConfig(file)).toEqual(GOOD)
    expect(await readdir(folder)).toEqual(['config.json'])
  })

  it('says which file is wrong and why', async () => {
    const file = join(folder, 'config.json')
    await writeFile(file, JSON.stringify({ ...GOOD, options: { commandsNetwork: 'never' } }))
    await expect(loadConfig(file)).rejects.toThrow(ConfigError)
    await expect(loadConfig(file)).rejects.toThrow(`${file} is not valid:\n- options.commandsNetwork must be "per-site", "every-site", "ask" or "allow" (found "never").`)
  })

  it('reads the file only as a plain file, or a link to one, without waiting on anything else there', async () => {
    const file = join(folder, 'config.json')
    execFileSync('mkfifo', ['-m', '600', file])
    await expect(loadConfig(file)).rejects.toThrow(new ConfigError([{ field: '', message: 'It is a named pipe, not a plain file.' }], file))
    await rm(file)
    await writeFile(file, `${JSON.stringify(GOOD)}${' '.repeat(1024 * 1024)}`)
    await expect(loadConfig(file)).rejects.toThrow(`${file} is not valid:\n- It is larger than 1 MiB.`)
    await rm(file)
    // A person may keep it with their other settings, and link it here.
    await saveConfig(join(folder, 'kept.json'), GOOD)
    await symlink(join(folder, 'kept.json'), file)
    expect(await loadConfig(file)).toEqual(GOOD)
  }, 5000)

  it('says so when the file is not JSON', async () => {
    const file = join(folder, 'config.json')
    await writeFile(file, '{ "version": 1, ')
    await expect(loadConfig(file)).rejects.toThrow(ConfigError)
    await expect(loadConfig(file)).rejects.toThrow(/config\.json is not valid:\n- It is not JSON/)
  })

  it('reads a file that starts with a byte-order mark', async () => {
    const file = join(folder, 'config.json')
    await writeFile(file, `\uFEFF${JSON.stringify(GOOD)}`)
    expect(await loadConfig(file)).toEqual(GOOD)
  })
})

describe('configHash', () => {
  it('is a SHA-256 in hexadecimal', () => {
    expect(configHash(GOOD)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is the same for the same configuration, whatever the order of its keys', () => {
    const shuffled = {
      options: { useAgentsHome: false, commandsNetwork: 'ask' },
      model: { images: true, contextWindow: 262144, id: 'qwen3.8-flash-next' },
      server: { url: 'http://YOUR-SERVER.local:8080' },
      version: 1,
    } as FieldbookConfig
    expect(configHash(shuffled)).toBe(configHash(GOOD))
    expect(configHash(GOOD, { dsh: '0.2.2-rc.5', app: '0.1.0' })).toBe(configHash(GOOD, { app: '0.1.0', dsh: '0.2.2-rc.5' }))
  })

  it('is fixed: a hash written by one release is understood by the next', () => {
    expect(canonicalJson({ config: GOOD, extra: null })).toBe(
      '{"config":{"model":{"contextWindow":262144,"id":"qwen3.8-flash-next","images":true},"options":{"commandsNetwork":"ask","useAgentsHome":false},"server":{"url":"http://YOUR-SERVER.local:8080"},"version":1},"extra":null}',
    )
    // sha256sum of that text, worked out outside this code.
    expect(configHash(GOOD)).toBe('c9c1fcd778c970bce346af3f6439d62ed75c075e5564546cef73ccc25d551608')
  })

  it('changes when any field changes', () => {
    const variants: FieldbookConfig[] = [
      { ...GOOD, server: { url: 'https://YOUR-SERVER.local' } },
      { ...GOOD, model: { ...GOOD.model, id: 'other' } },
      { ...GOOD, model: { ...GOOD.model, contextWindow: 131072 } },
      { ...GOOD, model: { ...GOOD.model, images: false } },
      { ...GOOD, options: { ...GOOD.options, commandsNetwork: 'allow' } },
      { ...GOOD, options: { ...GOOD.options, useAgentsHome: true } },
      { ...GOOD, options: { ...GOOD.options, webSearch: true } },
    ]
    const hashes = new Set([configHash(GOOD), ...variants.map((variant) => configHash(variant))])
    expect(hashes.size).toBe(variants.length + 1)
  })

  it('reads webSearch as off when it is left out, and keeps the hash of a file without it', async () => {
    expect(validateConfig(GOOD)).toMatchObject({ ok: true, config: { options: { commandsNetwork: 'ask', useAgentsHome: false } } })
    const parsed = validateConfig({ ...GOOD, options: { ...GOOD.options, webSearch: true } })
    expect(parsed).toMatchObject({ ok: true, config: { options: { webSearch: true } } })
    expect(Object.keys(validateConfig(GOOD).ok ? (validateConfig(GOOD) as { config: FieldbookConfig }).config.options : {})).toEqual(['commandsNetwork', 'useAgentsHome'])
    expect(configHash({ ...GOOD, options: { ...GOOD.options, webSearch: undefined } })).toBe(configHash(GOOD))
  })

  it('does not change with the checkpoint settings, which change nothing of dsh\'s', () => {
    expect(configHash({ ...GOOD, checkpoints: { keepDays: 3 } })).toBe(configHash(GOOD))
  })

  it('reads allowSwitch, true or false, and does not change the hash with it: it changes nothing of dsh\'s', () => {
    expect(validateConfig({ ...GOOD, options: { ...GOOD.options, allowSwitch: true } })).toMatchObject({ ok: true, config: { options: { allowSwitch: true } } })
    expect(validateConfig({ ...GOOD, options: { ...GOOD.options, allowSwitch: 'yes' } })).toMatchObject({ ok: false })
    expect(configHash({ ...GOOD, options: { ...GOOD.options, allowSwitch: true } })).toBe(configHash(GOOD))
  })

  it('changes with the other facts', () => {
    expect(configHash(GOOD, { dsh: '0.2.2-rc.5' })).not.toBe(configHash(GOOD))
    expect(configHash(GOOD, { dsh: '0.2.2-rc.5' })).not.toBe(configHash(GOOD, { dsh: '0.2.3' }))
    expect(configHash(GOOD, ['a', 'b'])).not.toBe(configHash(GOOD, ['b', 'a']))
  })
})

describe('canonicalJson', () => {
  it('sorts keys at every depth and keeps the order of lists', () => {
    expect(canonicalJson({ b: [3, { z: 1, a: 2 }], a: null })).toBe('{"a":null,"b":[3,{"a":2,"z":1}]}')
  })

  it('leaves out keys that have no value', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
  })

  it('refuses what JSON cannot hold', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError)
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(TypeError)
    expect(() => canonicalJson(undefined)).toThrow(TypeError)
    expect(() => canonicalJson([undefined])).toThrow(TypeError)
    expect(() => canonicalJson({ a: () => 1 })).toThrow(TypeError)
    expect(() => canonicalJson(new Date(0))).toThrow(TypeError)
    expect(() => canonicalJson(new Map())).toThrow(TypeError)
    expect(() => canonicalJson(10n)).toThrow(TypeError)
  })
})
