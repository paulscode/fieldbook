// Fieldbook's own installer of the pin (tarball-install.ts): its reading of tarballs and what it refuses, the layout
// check, npm's settings and proxy, and whole installs of a small lockfile of the test's own, with npm's own modules from
// the npm beside this Node and a stand-in for the registry.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { fieldbookPaths } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkDshInstall, DshInstallError, installDsh, REFUSED_FIX, TAMPER_FIX } from '../src/install-dsh.ts'
import type { DshInstaller } from '../src/install-dsh.ts'
import { checkLayout, checkTarget, installFromTarballs, retryHeld, NpmFallback, npmRootOf, proxyFor, REGISTRY, TarballRefused, TARBALLS, tarFiles, unfollowedSettings } from '../src/tarball-install.ts'
import type { Get, Response, TarballInstallOptions, Target } from '../src/tarball-install.ts'

// ---------------------------------------------------------------------------------------------------------------------
// Tarballs made here.

interface Entry {
  readonly name: string
  /** The type flag: '0' a file (the default), '5' a folder, '2' a symbolic link, and so on. */
  readonly type?: string
  readonly mode?: number
  readonly data?: string | Buffer
  /** The ustar prefix field. */
  readonly prefix?: string
  readonly linkname?: string
  /** The header's size, for an entry that is not a file (its data, if any, is what follows in the tar). */
  readonly size?: number
  /** A header whose checksum is wrong. */
  readonly badChecksum?: boolean
}

function header(entry: Entry, size: number): Buffer {
  const block = Buffer.alloc(512)
  block.write(entry.name, 0, 100, 'utf8')
  block.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 8, 'latin1')
  block.write('0000000\0', 108, 8, 'latin1')
  block.write('0000000\0', 116, 8, 'latin1')
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1')
  block.write(`${(1_700_000_000).toString(8).padStart(11, '0')}\0`, 136, 12, 'latin1')
  block.write(entry.type ?? '0', 156, 1, 'latin1')
  if (entry.linkname !== undefined) block.write(entry.linkname, 157, 100, 'utf8')
  block.write('ustar\u000000', 257, 8, 'latin1')
  if (entry.prefix !== undefined) block.write(entry.prefix, 345, 155, 'utf8')
  block.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  if (entry.badChecksum === true) sum += 1
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1')
  return block
}

function pad(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
}

/** A pax record: `<length> <key>=<value>\n`, its length counting itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  const bytes = Buffer.byteLength(body)
  let length = bytes + 1
  while (String(length).length + bytes !== length) length += 1
  return `${length}${body}`
}

function tar(entries: readonly (Entry | { readonly pax: Record<string, string>; readonly global?: boolean } | { readonly longName: string })[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    if ('pax' in entry) {
      const data = Buffer.from(Object.entries(entry.pax).map(([key, value]) => paxRecord(key, value)).join(''), 'utf8')
      blocks.push(header({ name: 'PaxHeader', type: entry.global === true ? 'g' : 'x' }, data.length), pad(data))
    } else if ('longName' in entry) {
      const data = Buffer.from(`${entry.longName}\0`, 'utf8')
      blocks.push(header({ name: '././@LongLink', type: 'L' }, data.length), pad(data))
    } else {
      const data = typeof entry.data === 'string' ? Buffer.from(entry.data) : (entry.data ?? Buffer.alloc(0))
      const type = entry.type ?? '0'
      const isFile = type === '0' || type === '7' || type === ''
      blocks.push(header(entry, entry.size ?? (isFile ? data.length : 0)), pad(isFile ? data : Buffer.alloc(0)))
    }
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

/** The files tarFiles finds, by path, with their contents and modes. */
function read(archive: Buffer, platform: NodeJS.Platform = 'linux'): Record<string, { data: string; mode: string }> {
  return Object.fromEntries(tarFiles(archive, 'test', platform).map((file) => [file.path, { data: archive.subarray(file.offset, file.offset + file.size).toString('utf8'), mode: file.mode.toString(8) }]))
}

describe("reading a package's tarball as pacote and node-tar would unpack it", () => {
  it('strips the first part of each path, resolves . parts away, and keeps only files', () => {
    const archive = tar([
      { name: 'package/', type: '5', mode: 0o755 },
      { name: 'package/package.json', data: '{}' },
      { name: 'package/./dist/index.js', data: 'a' },
      { name: 'package/lib/b.js', data: 'b' },
      { name: 'package/empty-folder/', type: '5' },
      { name: 'package/link', type: '2', linkname: '/etc/passwd' },
      { name: 'package/hard', type: '1', linkname: 'package/package.json' },
      { name: 'package/fifo', type: '6' },
      { name: 'package/folder-as-file/', data: '' },
      { name: 'top-level-file', data: 'skipped, as npm skips it' },
    ])
    expect(Object.keys(read(archive)).sort()).toEqual(['dist/index.js', 'lib/b.js', 'package.json'])
  })

  it("strips whatever the first part is called, as npm does (not only 'package/')", () => {
    expect(Object.keys(read(tar([{ name: 'node-pty/package.json', data: '{}' }, { name: './x/y.js', data: '' }])))).toEqual(['package.json', 'x/y.js'])
  })

  it('gives each file its mode with 0o666 added, as pacote has node-tar open it (the umask takes from it later)', () => {
    const files = read(tar([{ name: 'package/run.sh', mode: 0o755 }, { name: 'package/ro.txt', mode: 0o400 }, { name: 'package/x-owner', mode: 0o744 }, { name: 'package/suid', mode: 0o4755 }]))
    expect(Object.fromEntries(Object.entries(files).map(([path, file]) => [path, file.mode]))).toEqual({ 'run.sh': '777', 'ro.txt': '666', 'x-owner': '766', suid: '4777' })
  })

  it('writes a .gitignore as .npmignore unless an .npmignore came before it, and refuses a path twice unless alike', () => {
    expect(read(tar([{ name: 'package/.gitignore', data: 'git' }]))).toEqual({ '.npmignore': { data: 'git', mode: '666' } })
    expect(read(tar([{ name: 'package/.npmignore', data: 'npm' }, { name: 'package/.gitignore', data: 'git' }]))).toEqual({ '.npmignore': { data: 'npm', mode: '666' } })
    // (node-tar would write the later's bytes keeping the earlier's mode, off Windows: refused instead.)
    expect(() => tarFiles(tar([{ name: 'package/.gitignore', data: 'git' }, { name: 'package/.npmignore', data: 'npm' }]), 'pkg')).toThrow(/"\.npmignore" twice, not alike/)
    expect(() => tarFiles(tar([{ name: 'package/a', data: 'first' }, { name: 'package/a', data: 'second' }]), 'pkg')).toThrow(/"a" twice, not alike/)
    expect(() => tarFiles(tar([{ name: 'package/a', data: 'same', mode: 0o644 }, { name: 'package/a', data: 'same', mode: 0o755 }]), 'pkg')).toThrow(/"a" twice, not alike/)
    // Alike, as in two packages of the pin (dist/index.js and ./dist/index.js): one file.
    expect(read(tar([{ name: 'package/./dist/index.js', data: 'same' }, { name: 'package/dist/index.js', data: 'same' }]))).toEqual({ 'dist/index.js': { data: 'same', mode: '666' } })
  })

  it('refuses an entry whose size node-tar would read otherwise, so that both find the same entries', () => {
    const hidden = { name: 'package/hidden.js', data: 'x'.repeat(100) }
    // A folder with a size: node-tar takes it as 0 and writes hidden.js; skipping the size would hide it.
    expect(() => tarFiles(tar([{ name: 'package/d/', type: '5', size: 1024 }, hidden]), 'pkg')).toThrow(/not a file \(type "5"\) has a size/)
    // A pax size on a link: node-tar skips that much; ignoring it would write hidden.js.
    expect(() => tarFiles(tar([{ pax: { size: '512' } }, { name: 'package/l', type: '2', linkname: 'x' }, hidden]), 'pkg')).toThrow(/not a file \(type "2"\) has a size/)
    // A file named with a trailing slash and a size: node-tar takes it for a folder of size 0.
    expect(() => tarFiles(tar([{ name: 'package/e/', type: '0', size: 512 }, hidden]), 'pkg')).toThrow(/not a file \(type "0"\) has a size/)
    // A link with a size of its own, and a pax header before a long name.
    expect(() => tarFiles(tar([{ name: 'package/l', type: '2', linkname: 'x', size: 512 }, hidden]), 'pkg')).toThrow(/has a size/)
    expect(() => tarFiles(tar([{ pax: { path: 'package/x' } }, { longName: 'package/y' }, hidden]), 'pkg')).toThrow(/followed by another header/)
    // The same entries without sizes are read as node-tar reads them.
    expect(Object.keys(read(tar([{ name: 'package/d/', type: '5' }, { name: 'package/l', type: '2', linkname: 'x' }, { name: 'package/e/', type: '0' }, hidden])))).toEqual(['hidden.js'])
  })

  it.each([['a newline', 'package/a\nb.js'], ['a carriage return', 'package/a\rb'], ['an escape', 'package/\u001b[31mred'], ['a C1 control', 'package/a\u0085b'], ['DEL', 'package/a\u007f']])(
    'refuses a control character (%s) on every system: it could add lines to the list of the install\'s files',
    (_what, name) => {
      for (const platform of ['linux', 'win32', 'darwin'] as const) expect(() => tarFiles(tar([{ pax: { path: name } }, { name: 'short', data: 'x' }]), 'pkg', platform)).toThrow(/a control character/)
    },
  )

  it("refuses, on Windows, a name that could be an 8.3 short name (NODE_M~1), and takes it elsewhere", () => {
    const archive = tar([{ name: 'package/NODE_M~1/b/x.js', data: 'x' }])
    expect(() => tarFiles(archive, 'pkg', 'win32')).toThrow(/8\.3/)
    expect(tarFiles(archive, 'pkg', 'linux').map((file) => file.path)).toEqual(['NODE_M~1/b/x.js'])
    expect(tarFiles(tar([{ name: 'package/backup~', data: '' }, { name: 'package/a~b', data: '' }]), 'pkg', 'win32')).toHaveLength(2)
  })

  it('takes long paths from a pax header, a GNU long name and the ustar prefix', () => {
    const long = `package/${'d'.repeat(120)}/${'f'.repeat(120)}.js`
    expect(Object.keys(read(tar([{ pax: { path: long } }, { name: 'ignored-short-name', data: 'x' }])))).toEqual([long.slice('package/'.length)])
    expect(Object.keys(read(tar([{ longName: long }, { name: 'ignored-short-name', data: 'x' }])))).toEqual([long.slice('package/'.length)])
    expect(Object.keys(read(tar([{ name: 'file.js', prefix: 'package/deep/er', data: 'x' }])))).toEqual(['deep/er/file.js'])
    // A pax size and mode are taken too.
    expect(read(tar([{ pax: { mode: '0755' } }, { name: 'package/bin.js', mode: 0o644, data: 'x' }]))['bin.js']?.mode).toBe('777')
  })

  it.each([
    ['an absolute path', '/etc/passwd', /an absolute path/],
    ['an absolute path with the prefix', '/package/x.js', /an absolute path/],
    ['an empty part', 'package//etc/passwd', /an empty part/],
    ['an empty part further in', 'package/lib//b.js', /an empty part/],
    ["'..'", 'package/../../outside', /'\.\.'/],
    ["'..' further in", 'package/lib/../../outside', /'\.\.'/],
    ['a drive', 'package/C:/Windows/x', /a drive/],
    ['a drive letter alone', 'package/c:x', /a drive/],
    ['a backslash (a UNC path, or a separator on Windows)', 'package/\\\\server\\share\\x', /a backslash/],
  ])('refuses %s, on every system', (_what, name, said) => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) expect(() => tarFiles(tar([{ name, data: 'x' }]), 'pkg', platform)).toThrow(said)
  })

  it.each([['CON'], ['nul.txt'], ['Com1.js'], ['lpt9'], ['CONIN$'], ['trailing-dot.'], ['trailing space '], ['a:b'], ['star*'], ['what?'], ['pipe|'], ['quote"'], ['less<']])(
    "refuses a name Windows cannot hold on Windows (%j), and takes it elsewhere, as npm there writes it",
    (name) => {
      const archive = tar([{ name: `package/lib/${name}`, data: 'x' }])
      expect(() => tarFiles(archive, 'pkg', 'win32')).toThrow(TarballRefused)
      expect(tarFiles(archive, 'pkg', 'linux').map((file) => file.path)).toEqual([`lib/${name}`])
    },
  )

  it('takes names Windows can hold that look like reserved ones', () => {
    for (const name of ['console.js', 'conf', 'nul-test.js', 'com10', 'aux_', '.hidden', 'a.b.c']) expect(tarFiles(tar([{ name: `package/${name}`, data: '' }]), 'pkg', 'win32').map((file) => file.path)).toEqual([name])
  })

  it('refuses a header whose checksum is wrong, an unknown type, a tar cut short, and a global pax header that sets a path', () => {
    expect(() => tarFiles(tar([{ name: 'package/a', data: 'x', badChecksum: true }]), 'pkg')).toThrow(/checksum/)
    expect(() => tarFiles(tar([{ name: 'package/a', type: 'Z' }]), 'pkg')).toThrow(/type this installer does not know/)
    const whole = tar([{ name: 'package/a', data: 'x'.repeat(2000) }])
    expect(() => tarFiles(whole.subarray(0, 1024), 'pkg')).toThrow(/ends inside an entry/)
    expect(() => tarFiles(tar([{ pax: { path: 'package/elsewhere' }, global: true }, { name: 'package/a', data: 'x' }]), 'pkg')).toThrow(/global pax header sets path/)
  })
})

describe('the layout of all the packages, checked before anything is written', () => {
  const packages = (files: Record<string, string[]>): { location: string; files: string[] }[] => Object.entries(files).map(([location, inside]) => ({ location, files: inside }))

  it('takes packages nested as npm places them', () => {
    expect(() => checkLayout(packages({ 'node_modules/a': ['index.js', 'lib/x.js'], 'node_modules/a/node_modules/b': ['index.js'], 'node_modules/@s/c': ['index.js'] }), 'win32')).not.toThrow()
  })

  it('refuses a path two packages give, a file where a folder is needed, and a file inside another package', () => {
    expect(() => checkLayout(packages({ 'node_modules/a': ['node_modules/b/index.js'], 'node_modules/a/node_modules/b': ['package.json'] }))).toThrow(/inside node_modules\/a\/node_modules\/b, which is another package/)
    expect(() => checkLayout(packages({ 'node_modules/a': ['node_modules/@s/b/x.js'], 'node_modules/a/node_modules/@s/b': ['package.json'] }))).toThrow(/which is another package/)
    expect(() => checkLayout(packages({ 'node_modules/a': ['node_modules'], 'node_modules/a/node_modules/b': ['index.js'] }))).toThrow(/where node_modules\/a\/node_modules\/b needs a folder/)
    expect(() => checkLayout(packages({ 'node_modules/a': ['lib', 'lib/x.js'] }))).toThrow(/needs a folder/)
    expect(() => checkLayout(packages({ 'node_modules/a': ['lib/x.js', 'lib'] }))).toThrow(/needs a folder/)
  })

  it('refuses, on Windows and macOS only, two paths that differ only by case or Unicode form', () => {
    const byCase = packages({ 'node_modules/a': ['README.md', 'readme.md'] })
    expect(() => checkLayout(byCase, 'win32')).toThrow(/differ only by case/)
    expect(() => checkLayout(byCase, 'darwin')).toThrow(/differ only by case/)
    expect(() => checkLayout(byCase, 'linux')).not.toThrow()
    expect(() => checkLayout(packages({ 'node_modules/JSONStream': ['index.js'], 'node_modules/jsonstream': ['index.js'] }), 'win32')).toThrow(/differ only by case/)
    expect(() => checkLayout(packages({ 'node_modules/a': ['Lib/x.js', 'lib/y.js'] }), 'win32')).toThrow(/differ only by case/)
    expect(() => checkLayout(packages({ 'node_modules/a': ['caf\u00e9.js', 'cafe\u0301.js'] }), 'darwin')).toThrow(/Unicode form/)
  })
})

describe("npm's settings and proxy, as this installer follows them", () => {
  const layers = (data: Record<string, Record<string, unknown>>, source = '/home/you/.npmrc') => ({ data: new Map(Object.entries(data).map(([where, values]) => [where, { data: values, source: where === 'env' ? 'environment' : source }])) })
  const known = new Set(['loglevel', 'init-author-name', 'save-exact', 'proxy', 'registry', 'cache', 'update-notifier', 'fund', 'audit', 'user-agent', 'cafile', 'strict-ssl', 'os', 'omit', 'install-strategy', 'engine-strict', 'umask', 'format-package-lock', 'node-version', 'npm-version'])
  const context = { known, nodeVersion: 'v24.22.3', npmVersion: '11.19.1', scopes: new Set(['@img', '@deepseek-ai']) }

  it("follows npm's defaults, how it prints, where its files are, and the proxy", () => {
    expect(unfollowedSettings(layers({ user: { loglevel: 'silent', 'init-author-name': 'You', 'save-exact': true, proxy: 'http://proxy.invalid:3128/', registry: 'https://registry.npmjs.org' }, env: { cache: '/tmp/x', 'update-notifier': false, fund: false, audit: false, 'user-agent': 'npm/11' } }), context)).toEqual([])
  })

  it('takes settings old or other tools leave that no npm ci of the pin reads, and npm ci\'s own values', () => {
    const left = { python: 'C:\\Python27\\python.exe', msvs_version: '2017', 'unsafe-perm': true, 'metrics-registry': 'https://registry.npmjs.org/', '@corp:registry': 'https://corp.invalid/' }
    expect(unfollowedSettings(layers({ user: left, env: { 'node-version': 'v24.22.3', 'npm-version': '11.19.1', 'format-package-lock': true } }), context)).toEqual([])
    expect(unfollowedSettings(layers({ env: { 'node-version': 'v22.0.0', 'npm-version': '10.0.0', 'format-package-lock': false, '@img:registry': 'https://mirror.invalid/' } }), context)).toEqual([
      'node-version (in the environment (npm_config_*))',
      'npm-version (in the environment (npm_config_*))',
      'format-package-lock (in the environment (npm_config_*))',
      'the registry for @img (in the environment (npm_config_*))',
    ])
  })

  it('names, without their values, the settings that would change what npm ci installs or how it reaches the registry', () => {
    const found = unfollowedSettings(
      layers({
        user: { registry: 'https://mirror.invalid/', '//registry.npmjs.org/:_authToken': 'secret-token', '//registry.npmjs.org/:ab12cd34ef': 'x', cafile: '/etc/ca.pem', 'strict-ssl': false, '@deepseek-ai:registry': 'https://corp.invalid/' },
        env: { os: 'darwin', omit: ['optional'], 'install-strategy': 'linked', 'engine-strict': true, umask: 0o77, 'some-new-setting': 'x', npm_AbCdEf0123456789secret: true, 'abcdef12-3456-7890-abcd-ef1234567890': true },
      }),
      context,
    )
    expect(found).toEqual([
      'registry (in /home/you/.npmrc)',
      "a registry's _authToken (in /home/you/.npmrc)",
      "a registry's setting (in /home/you/.npmrc)",
      'cafile (in /home/you/.npmrc)',
      'strict-ssl (in /home/you/.npmrc)',
      'the registry for @deepseek-ai (in /home/you/.npmrc)',
      'os (in the environment (npm_config_*))',
      'omit (in the environment (npm_config_*))',
      'install-strategy (in the environment (npm_config_*))',
      'engine-strict (in the environment (npm_config_*))',
      'umask (in the environment (npm_config_*))',
      'a setting Fieldbook does not know (in the environment (npm_config_*))',
      'a setting Fieldbook does not know (in the environment (npm_config_*))',
      'a setting Fieldbook does not know (in the environment (npm_config_*))',
    ])
    expect(found.join(' ')).not.toMatch(/secret|mirror\.invalid|corp\.invalid|ab12cd34ef|abcdef12|some-new/)
  })

  it('says an npmrc that could not be read', () => {
    const config = { data: new Map([['user', { data: {}, source: '/home/you/.npmrc', loadError: Object.assign(new Error('denied'), { code: 'EACCES' }) }]]) }
    expect(unfollowedSettings(config, context)).toEqual(['/home/you/.npmrc could not be read (EACCES)'])
  })

  it("chooses the proxy as npm's agent does: https-proxy, proxy, then HTTPS_PROXY; never HTTP_PROXY for the registry", () => {
    expect(proxyFor({}, {})).toEqual({})
    expect(proxyFor({}, { HTTP_PROXY: 'http://plain.invalid:8080' })).toEqual({})
    expect(proxyFor({}, { HTTPS_PROXY: 'http://env.invalid:8080' }).url?.host).toBe('env.invalid:8080')
    expect(proxyFor({}, { https_proxy: 'http://lower.invalid:8080' }).url?.host).toBe('lower.invalid:8080')
    expect(proxyFor({ proxy: 'http://npm.invalid:1' }, { HTTPS_PROXY: 'http://env.invalid:8080' }).url?.host).toBe('npm.invalid:1')
    expect(proxyFor({ httpsProxy: 'http://npms.invalid:2', proxy: 'http://npm.invalid:1' }, {}).url?.host).toBe('npms.invalid:2')
    expect(proxyFor({ httpsProxy: 'http://user:pass@npms.invalid:2' }, {}).url?.username).toBe('user')
  })

  it('leaves the proxy out where NO_PROXY or noproxy covers the registry, by npm’s rule', () => {
    for (const noProxy of ['registry.npmjs.org', 'npmjs.org', '.npmjs.org', 'example.invalid, npmjs.org']) expect(proxyFor({}, { HTTPS_PROXY: 'http://p.invalid:1', NO_PROXY: noProxy })).toEqual({})
    expect(proxyFor({ noProxy: 'npmjs.org' }, { HTTPS_PROXY: 'http://p.invalid:1' })).toEqual({})
    expect(proxyFor({}, { HTTPS_PROXY: 'http://p.invalid:1', NO_PROXY: 'jsr.io,pmjs.org' }).url?.host).toBe('p.invalid:1')
  })

  it('cannot use a socks proxy, or one that is not an address', () => {
    expect(proxyFor({}, { HTTPS_PROXY: 'socks5://p.invalid:1080' }).unsupported).toBe('a socks5 proxy')
    expect(proxyFor({ httpsProxy: 'not an address' }, {}).unsupported).toBe('the proxy setting is not an address')

    // A setting with no scheme parses with its first part as one, which may be a secret: never repeated.
    const said = proxyFor({ httpsProxy: 'secrettoken1234:x@p.invalid:3128' }, {}).unsupported ?? ''
    expect(said).toBe('a proxy that is not an http or https address')
    expect(said).not.toContain('secrettoken1234')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Whole installs of a lockfile of the test's own, with a stand-in for the registry.

interface FakePackage {
  readonly location: string
  readonly version: string
  readonly files: Record<string, string>
  readonly modes?: Record<string, number>
  readonly entry?: Record<string, unknown>
}

/** A package's tarball: package.json and its files under package/. */
function tarballOf(pkg: FakePackage): Buffer {
  return gzipSync(tar(Object.entries(pkg.files).map(([name, data]) => ({ name: `package/${name}`, data, mode: pkg.modes?.[name] ?? 0o644 }))))
}

const name = (location: string): string => location.replace(/^.*node_modules\//, '')

function sri(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

/**
 * The test's pin: dsh (with a bin), yaml, a package nested under dsh, an optional package for macOS with a dependency
 * only it needs, and optional packages for musl and for arm64.
 */
function fakePin(): FakePackage[] {
  const manifest = (location: string, version: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ name: name(location), version, ...extra })
  return [
    {
      location: 'node_modules/@deepseek-ai/dsh',
      version: '0.2.2-rc.5',
      files: { 'package.json': manifest('node_modules/@deepseek-ai/dsh', '0.2.2-rc.5', { bin: { dsh: 'lib/bin.js' }, dependencies: { yaml: '2.7.0', ms: '2.1.3' }, optionalDependencies: { 'mac-only': '1.0.0', 'musl-only': '1.0.0', 'arm-only': '1.0.0' } }), 'lib/bin.js': '#!/usr/bin/env node\r\nconsole.log(1)\n', 'lib/run.sh': 'echo', '.gitignore': 'x' },
      modes: { 'lib/run.sh': 0o755 },
      entry: { dependencies: { yaml: '2.7.0', ms: '2.1.3' }, optionalDependencies: { 'mac-only': '1.0.0', 'musl-only': '1.0.0', 'arm-only': '1.0.0' }, bin: { dsh: 'lib/bin.js' } },
    },
    { location: 'node_modules/yaml', version: '2.7.0', files: { 'package.json': manifest('node_modules/yaml', '2.7.0'), 'index.js': 'module.exports = 1\n' } },
    { location: 'node_modules/ms', version: '1.0.0', files: { 'package.json': manifest('node_modules/ms', '1.0.0'), 'index.js': '' } },
    { location: 'node_modules/@deepseek-ai/dsh/node_modules/ms', version: '2.1.3', files: { 'package.json': manifest('node_modules/ms', '2.1.3'), 'index.js': 'nested' } },
    {
      location: 'node_modules/mac-only',
      version: '1.0.0',
      files: { 'package.json': manifest('node_modules/mac-only', '1.0.0'), 'index.js': '' },
      entry: { optional: true, os: ['darwin'], dependencies: { 'only-for-mac': '1.0.0' } },
    },
    { location: 'node_modules/only-for-mac', version: '1.0.0', files: { 'package.json': manifest('node_modules/only-for-mac', '1.0.0'), 'index.js': '' }, entry: { optional: true } },
    { location: 'node_modules/musl-only', version: '1.0.0', files: { 'package.json': manifest('node_modules/musl-only', '1.0.0'), 'index.js': '' }, entry: { optional: true, os: ['linux'], libc: ['musl'] } },
    { location: 'node_modules/arm-only', version: '1.0.0', files: { 'package.json': manifest('node_modules/arm-only', '1.0.0'), 'index.js': '' }, entry: { optional: true, cpu: ['arm64'] } },
  ]
}

function lockOf(pkgs: readonly FakePackage[], tarballs: ReadonlyMap<string, Buffer>): Record<string, unknown> {
  const packages: Record<string, unknown> = { '': { name: 'fieldbook-dsh', version: '0.0.0', dependencies: { '@deepseek-ai/dsh': '0.2.2-rc.5', ms: '1.0.0' } } }
  for (const pkg of pkgs) {
    const bytes = tarballs.get(pkg.location) as Buffer
    packages[pkg.location] = { version: pkg.version, resolved: `${REGISTRY}${name(pkg.location)}/-/${name(pkg.location).replace(/^@[^/]+\//, '')}-${pkg.version}.tgz`, integrity: sri(bytes), ...(pkg.entry ?? {}) }
  }
  return { name: 'fieldbook-dsh', version: '0.0.0', lockfileVersion: 3, requires: true, packages }
}

/** A stand-in for the registry: serves each tarball at its lockfile address, and counts the requests. */
class Registry {
  readonly served = new Map<string, Buffer>()
  readonly requests: string[] = []
  /** What to do instead for an address, once each (then it serves as usual). */
  readonly instead = new Map<string, (() => Promise<Response>)[]>()

  get: Get = async (url, signal) => {
    this.requests.push(url)
    const special = this.instead.get(url)?.shift()
    if (special !== undefined) return special()
    const bytes = this.served.get(url)
    return respond(bytes === undefined ? 404 : 200, bytes ?? Buffer.alloc(0), {}, signal)
  }
}

/** A response with these bytes, which ends early (destroyed) when the signal aborts. */
function respond(statusCode: number, bytes: Buffer, headers: Record<string, string> = {}, signal?: AbortSignal): Response {
  const stream = new PassThrough()
  stream.end(bytes)
  signal?.addEventListener('abort', () => stream.destroy(signal.reason as Error), { once: true })
  return Object.assign(stream, { statusCode, headers: { 'content-length': String(bytes.length), ...headers } })
}

/** A response that sends its headers and then nothing, for ever: what a stalled connection looks like. */
function stalled(destroyed: { value: boolean }): PassThrough & Response {
  const stream = new PassThrough()
  const original = stream.destroy.bind(stream)
  stream.destroy = ((error?: Error) => {
    destroyed.value = true
    return original(error)
  }) as typeof stream.destroy
  return Object.assign(stream, { statusCode: 200, headers: {} })
}

let root = ''
let folder = ''
let cacheDir = ''
let lock: Record<string, unknown> = {}
let registry: Registry
let pin: FakePackage[] = []
const env = (): NodeJS.ProcessEnv => ({ PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'], HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), npm_config_userconfig: join(root, 'home', '.npmrc'), npm_config_globalconfig: join(root, 'home', 'global-npmrc') })
const resolvedOf = (location: string): string => (lock['packages'] as Record<string, { resolved: string }>)[location]?.resolved ?? ''

function writePin(where: string): void {
  mkdirSync(where, { recursive: true })
  writeFileSync(join(where, 'package.json'), JSON.stringify({ name: 'fieldbook-dsh', version: '0.0.0', private: true, dependencies: { '@deepseek-ai/dsh': '0.2.2-rc.5', ms: '1.0.0' } }, null, 2))
  writeFileSync(join(where, 'package-lock.json'), JSON.stringify(lock, null, 2))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-tarballs-'))
  mkdirSync(join(root, 'home'))
  folder = join(root, 'install')
  cacheDir = join(root, 'cache')
  pin = fakePin()
  const tarballs = new Map(pin.map((pkg) => [pkg.location, tarballOf(pkg)]))
  lock = lockOf(pin, tarballs)
  registry = new Registry()
  for (const pkg of pin) registry.served.set(resolvedOf(pkg.location), tarballs.get(pkg.location) as Buffer)
  writePin(folder)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function install(extra: Partial<TarballInstallOptions> = {}, output: string[] = []): ReturnType<typeof installFromTarballs> {
  return installFromTarballs({ folder, cacheDir, nodePath: process.execPath, env: env(), onOutput: (line) => output.push(line), took: (what) => output.push(`${what}: 0.0 s`), get: registry.get, backoffMs: 1, ...extra })
}

const installed = (): string[] => readdirSync(join(folder, 'node_modules'), { recursive: true, encoding: 'utf8' }).map((path) => path.replaceAll('\\', '/')).filter((path) => !path.includes('/') || /\/package\.json$/.test(path)).filter((path) => path.endsWith('package.json')).map((path) => path.slice(0, -'/package.json'.length)).sort()
const onlyThePin = (): void => expect(readdirSync(folder).sort()).toEqual(['package-lock.json', 'package.json'])

describe('installing a lockfile from its tarballs', () => {
  const glibc: Target = { libc: 'glibc' }

  it('installs what npm ci would, where the lockfile places it, with npm\'s bin links and hidden lockfile', async () => {
    const output: string[] = []
    const result = await install({ target: { os: 'linux', cpu: 'x64', libc: 'glibc' } }, output)
    // The optional packages for other systems are left out, and so is what only they need (only-for-mac).
    expect(installed()).toEqual(['@deepseek-ai/dsh', '@deepseek-ai/dsh/node_modules/ms', 'ms', 'yaml'])
    expect(result).toMatchObject({ packages: 4, leftOut: 4, downloaded: 4, fromCache: 0, files: 10 })
    expect(readFileSync(join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', 'ms', 'index.js'), 'utf8')).toBe('nested')
    // pacote's .gitignore rule.
    expect(existsSync(join(folder, 'node_modules', '@deepseek-ai', 'dsh', '.npmignore'))).toBe(true)
    const hidden = JSON.parse(readFileSync(join(folder, 'node_modules', '.package-lock.json'), 'utf8')) as { packages: Record<string, unknown> }
    expect(Object.keys(hidden.packages)).toEqual(['node_modules/@deepseek-ai/dsh', 'node_modules/yaml', 'node_modules/ms', 'node_modules/@deepseek-ai/dsh/node_modules/ms'])
    if (process.platform === 'win32') {
      expect(readdirSync(join(folder, 'node_modules', '.bin')).sort()).toEqual(['dsh', 'dsh.cmd', 'dsh.ps1'])
    } else {
      expect(lstatSync(join(folder, 'node_modules', '.bin', 'dsh')).isSymbolicLink()).toBe(true)
      const umask = process.umask()
      expect(statSync(join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'run.sh')).mode & 0o777).toBe(0o777 & ~umask)
      expect(statSync(join(folder, 'node_modules', 'yaml', 'index.js')).mode & 0o777).toBe(0o666 & ~umask)
      // bin-links makes the bin executable, and takes the \r off its #! line, as npm does.
      expect(statSync(join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')).mode & 0o111).not.toBe(0)
    }
    expect(readFileSync(join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'utf8')).toBe('#!/usr/bin/env node\nconsole.log(1)\n')
    // Each part's time, for the log.
    expect(output.filter((line) => line.endsWith(': 0.0 s')).map((line) => line.replace(/: .*$/, ''))).toEqual([
      "the install planned by npm's own tree",
      'tarballs downloaded',
      "tarballs checked against the lockfile's sha512, and what each holds",
      'files unpacked',
      "bin links made by npm's bin-links",
    ])
  })

  it.each([
    ['macOS', { os: 'darwin', cpu: 'x64' }, ['mac-only', 'only-for-mac'], ['musl-only', 'arm-only']],
    ['Linux with musl', { os: 'linux', cpu: 'x64', libc: 'musl' }, ['musl-only'], ['mac-only', 'only-for-mac', 'arm-only']],
    ['Linux on arm64', { os: 'linux', cpu: 'arm64', libc: 'glibc' }, ['arm-only'], ['mac-only', 'only-for-mac', 'musl-only']],
    ['Windows', { os: 'win32', cpu: 'x64' }, [], ['mac-only', 'only-for-mac', 'musl-only', 'arm-only']],
  ])('leaves out, on %s, the optional packages npm ci leaves out there, and what only they need', async (_where, target: Target, kept, left) => {
    await install({ target })
    const there = installed()
    for (const pkg of kept) expect(there).toContain(pkg)
    for (const pkg of left) expect(there).not.toContain(pkg)
  })

  it('refuses a tarball whose sha512 is not the lockfile’s, writes nothing, keeps nothing of it, and falls back to nothing', async () => {
    registry.served.set(resolvedOf('node_modules/yaml'), gzipSync(tar([{ name: 'package/index.js', data: 'evil' }])))
    const refused = await install({ target: glibc }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(TarballRefused)
    expect((refused as TarballRefused).integrity).toBe(true)
    expect((refused as Error).message).toMatch(/the tarball of yaml from .* is not the one the lockfile names: its sha512 differs/)
    onlyThePin()
    expect(readdirSync(join(cacheDir, TARBALLS)).filter((file) => !file.endsWith('.tgz'))).toEqual([])
    expect(readdirSync(join(cacheDir, TARBALLS)).some((file) => file.startsWith(createHash('sha512').update(registry.served.get(resolvedOf('node_modules/yaml')) as Buffer).digest('hex')))).toBe(false)
  })

  it('reuses the cache, checking each tarball again, and fetches again one that does not match, or is cut short', async () => {
    await install({ target: glibc })
    expect(registry.requests).toHaveLength(4)
    const cache = join(cacheDir, TARBALLS)
    const files = readdirSync(cache).sort()
    expect(files).toHaveLength(4)
    // A second install takes them all from the cache.
    rmSync(folder, { recursive: true })
    writePin(folder)
    expect(await install({ target: glibc })).toMatchObject({ downloaded: 0, fromCache: 4 })
    expect(registry.requests).toHaveLength(4)
    // One changed, one cut short: each refused and fetched again, then used.
    const [first, second] = files as [string, string]
    writeFileSync(join(cache, first), 'not a tarball')
    writeFileSync(join(cache, second), readFileSync(join(cache, second)).subarray(0, 10))
    rmSync(folder, { recursive: true })
    writePin(folder)
    const output: string[] = []
    await install({ target: glibc }, output)
    expect(registry.requests).toHaveLength(6)
    expect(output.filter((line) => /did not match the lockfile's sha512: removed, and fetched again/.test(line))).toHaveLength(2)
    expect(installed()).toContain('yaml')
  })

  it('keeps only this pin’s tarballs in the cache, and never reads a download cut short', async () => {
    const cache = join(cacheDir, TARBALLS)
    mkdirSync(cache, { recursive: true })
    const yaml = registry.served.get(resolvedOf('node_modules/yaml')) as Buffer
    const hex = createHash('sha512').update(yaml).digest('hex')
    // A download a kill cut short, with the right bytes even, under its temporary name; and another pin's tarball.
    writeFileSync(join(cache, `${hex}.0123456789ab.part`), yaml)
    writeFileSync(join(cache, `${'0'.repeat(128)}.tgz`), 'another pin')
    await install({ target: glibc })
    expect(registry.requests).toContain(resolvedOf('node_modules/yaml'))
    expect(readdirSync(cache).sort()).toEqual([...readdirSync(cache)].filter((file) => /^[0-9a-f]{128}\.tgz$/.test(file)).sort())
    expect(readdirSync(cache)).toHaveLength(4)
  })

  it('tries a download again after a failure that may pass, with a wait, and falls back to npm when it keeps failing', async () => {
    const yaml = resolvedOf('node_modules/yaml')
    const reset = (): Promise<Response> => Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
    registry.instead.set(yaml, [reset, () => Promise.resolve(respond(503, Buffer.alloc(0)))])
    const output: string[] = []
    await install({ target: glibc }, output)
    expect(registry.requests.filter((url) => url === yaml)).toHaveLength(3)
    expect(output.filter((line) => line.startsWith('the download of yaml failed'))).toEqual(['the download of yaml failed (socket hang up); trying again', 'the download of yaml failed (the registry answered 503); trying again'])
    rmSync(folder, { recursive: true })
    rmSync(cacheDir, { recursive: true })
    writePin(folder)
    registry.instead.set(yaml, [reset, reset, reset])
    const failed = await install({ target: glibc, retries: 2 }).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(NpmFallback)
    expect((failed as Error).message).toBe('the download of the packages failed: socket hang up')
    onlyThePin()
  })

  it('does not try again what will not pass: an address not found, or a redirect away from the registry', async () => {
    const yaml = resolvedOf('node_modules/yaml')
    registry.instead.set(yaml, [() => Promise.resolve(respond(404, Buffer.alloc(0)))])
    expect(await install({ target: glibc }).catch((error: unknown) => (error as Error).message)).toBe('the download of the packages failed: the registry answered 404')
    expect(registry.requests.filter((url) => url === yaml)).toHaveLength(1)
    registry.instead.set(yaml, [() => Promise.resolve(respond(302, Buffer.alloc(0), { location: 'https://elsewhere.invalid/yaml.tgz' }))])
    expect(await install({ target: glibc }).catch((error: unknown) => (error as Error).message)).toBe(`the download of the packages failed: redirected away from ${REGISTRY} (to https://elsewhere.invalid)`)
    onlyThePin()
    // A redirect within the registry is followed.
    registry.instead.set(yaml, [() => Promise.resolve(respond(301, Buffer.alloc(0), { location: '/yaml/-/yaml-2.7.0.tgz' }))])
    registry.served.set(`${REGISTRY}yaml/-/yaml-2.7.0.tgz`, registry.served.get(yaml) as Buffer)
    await install({ target: glibc })
    expect(installed()).toContain('yaml')
  })

  it('ends a download that stalls when its time is up, and tries it again', async () => {
    const yaml = resolvedOf('node_modules/yaml')
    const destroyed = { value: false }
    registry.instead.set(yaml, [() => Promise.resolve(stalled(destroyed))])
    const output: string[] = []
    await install({ target: glibc, timeoutMs: 100 }, output)
    expect(destroyed.value).toBe(true)
    expect(output).toContain('the download of yaml failed (no answer for 0.1 s); trying again')
    expect(installed()).toContain('yaml')
    // Past its tries, setup uses npm instead; nothing is left running, or written.
    rmSync(folder, { recursive: true })
    rmSync(cacheDir, { recursive: true })
    writePin(folder)
    const again = { value: false }
    registry.instead.set(yaml, [() => Promise.resolve(stalled(again))])
    const failed = await install({ target: glibc, timeoutMs: 100, retries: 0 }).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(NpmFallback)
    expect(again.value).toBe(true)
    onlyThePin()
    expect(readdirSync(join(cacheDir, TARBALLS)).filter((file) => file.endsWith('.part'))).toEqual([])
  })

  it('stops when it is told to, mid-download, leaving nothing of the packages and no download cut short', async () => {
    const stop = new AbortController()
    const yaml = resolvedOf('node_modules/yaml')
    const destroyed = { value: false }
    registry.instead.set(yaml, [
      () => {
        setTimeout(() => stop.abort(new Error('stopped')), 20)
        return Promise.resolve(stalled(destroyed))
      },
    ])
    await expect(install({ target: glibc, signal: stop.signal })).rejects.toThrow('stopped')
    expect(destroyed.value).toBe(true)
    onlyThePin()
    expect(readdirSync(join(cacheDir, TARBALLS)).filter((file) => file.endsWith('.part'))).toEqual([])
  })

  it.each([
    ['a registry of its own in ~/.npmrc', { npmrc: 'registry=https://mirror.invalid/\n' }, /npm's settings have what this installer does not follow: registry \(in .*\.npmrc\)/],
    ['strict-ssl off in the environment', { env: { npm_config_strict_ssl: 'false' } }, /strict-ssl \(in the environment/],
    ['a token for the registry', { npmrc: '//registry.npmjs.org/:_authToken=npm_secret\n' }, /a registry's _authToken \(in /],
    ['a cafile', { npmrc: 'cafile=/etc/corp-ca.pem\n' }, /cafile \(in /],
    ['a socks proxy', { env: { HTTPS_PROXY: 'socks5://127.0.0.1:1080' } }, /the proxy is one this installer cannot use \(a socks5 proxy\)/],
    ['os set for npm', { env: { npm_config_os: 'darwin' } }, /os \(in the environment/],
  ])('falls back to npm, before anything is written, with %s, and never says a value', async (_what, given: { npmrc?: string; env?: Record<string, string> }, said) => {
    if (given.npmrc !== undefined) writeFileSync(join(root, 'home', '.npmrc'), given.npmrc)
    const failed = await install({ target: glibc, env: { ...env(), ...(given.env ?? {}) } }).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(NpmFallback)
    expect((failed as Error).message).toMatch(said)
    expect((failed as Error).message).not.toMatch(/npm_secret|mirror\.invalid|corp-ca/)
    expect(registry.requests).toEqual([])
    onlyThePin()
  })

  it('falls back to npm where npm beside the Node has not its modules, and where its tree needs the network', async () => {
    // (A Node with no npm beside it: its modules are looked for before the Node itself is run.)
    await expect(install({ nodePath: join(root, 'other-node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node') })).rejects.toThrow(/npm's own modules could not be loaded from/)
    // A lockfile that does not hold dsh's dependency: npm would have to look it up.
    const broken = structuredClone(lock) as { packages: Record<string, unknown> }
    delete broken.packages['node_modules/yaml']
    writeFileSync(join(folder, 'package-lock.json'), JSON.stringify(broken))
    await expect(install({ target: glibc })).rejects.toThrow(/npm's tree of the install could not be made from the lockfile alone/)
    onlyThePin()
  })

  it('refuses a lockfile entry with no sha512, or from another registry, before downloading anything', async () => {
    const changed = structuredClone(lock) as { packages: Record<string, Record<string, unknown>> }
    ;(changed.packages['node_modules/yaml'] as Record<string, unknown>)['integrity'] = 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk='
    writeFileSync(join(folder, 'package-lock.json'), JSON.stringify(changed))
    await expect(install({ target: glibc })).rejects.toThrow(/the lockfile's node_modules\/yaml has no sha512/)
    ;(changed.packages['node_modules/yaml'] as Record<string, unknown>)['integrity'] = (lock['packages'] as Record<string, Record<string, unknown>>)['node_modules/yaml']?.['integrity']
    ;(changed.packages['node_modules/yaml'] as Record<string, unknown>)['resolved'] = 'http://registry.npmjs.org/yaml/-/yaml-2.7.0.tgz'
    writeFileSync(join(folder, 'package-lock.json'), JSON.stringify(changed))
    await expect(install({ target: glibc })).rejects.toThrow(/the lockfile's node_modules\/yaml is not from https:\/\/registry\.npmjs\.org\//)
    expect(registry.requests).toEqual([])
    onlyThePin()
  })

  it('refuses an unsafe tarball before writing any package’s file', async () => {
    const yaml = pin.find((pkg) => pkg.location === 'node_modules/yaml') as FakePackage
    const evil = gzipSync(tar([{ name: 'package/package.json', data: '{}' }, { name: 'package/../../escape.js', data: 'x' }]))
    ;(lock['packages'] as Record<string, Record<string, unknown>>)[yaml.location] = { version: yaml.version, resolved: resolvedOf(yaml.location), integrity: sri(evil) }
    writePin(folder)
    registry.served.set(resolvedOf(yaml.location), evil)
    await expect(install({ target: glibc })).rejects.toThrow(/yaml: the tar has "package\/\.\.\/\.\.\/escape\.js", a path with '\.\.'/)
    onlyThePin()
    expect(existsSync(join(root, 'escape.js'))).toBe(false)
  })

  it('writes a file whose path is longer than Windows’ old limit of 260', async () => {
    const yaml = pin.find((pkg) => pkg.location === 'node_modules/yaml') as FakePackage
    const deep = `${'deep-folder-name/'.repeat(16)}file.js`
    const long = gzipSync(tar([{ name: 'package/package.json', data: JSON.stringify({ name: 'yaml', version: '2.7.0' }) }, { pax: { path: `package/${deep}` } }, { name: 'short', data: 'far down' }]))
    ;(lock['packages'] as Record<string, Record<string, unknown>>)[yaml.location] = { version: yaml.version, resolved: resolvedOf(yaml.location), integrity: sri(long) }
    writePin(folder)
    registry.served.set(resolvedOf(yaml.location), long)
    await install({ target: glibc })
    const file = join(folder, 'node_modules', 'yaml', ...deep.split('/'))
    expect(file.length).toBeGreaterThan(260)
    expect(readFileSync(file, 'utf8')).toBe('far down')
  })
})

/** Put another tarball in place of a package's, in the lockfile (written to `where`) and at the registry. */
function replaceTarball(location: string, bytes: Buffer, where: string): void {
  const pkg = pin.find((item) => item.location === location) as FakePackage
  ;(lock['packages'] as Record<string, Record<string, unknown>>)[location] = { ...(lock['packages'] as Record<string, Record<string, unknown>>)[location], version: pkg.version, resolved: resolvedOf(location), integrity: sri(bytes) }
  writePin(where)
  registry.served.set(resolvedOf(location), bytes)
}

describe('downloads, the cache and other systems: the limits', () => {
  const glibc: Target = { libc: 'glibc' }

  it('ends a download that sends more than its content-length, or says it is bigger than a tarball may be, at once', async () => {
    const yaml = resolvedOf('node_modules/yaml')
    const bytes = registry.served.get(yaml) as Buffer
    registry.instead.set(yaml, [() => Promise.resolve(respond(200, bytes, { 'content-length': '10' }))])
    expect(await install({ target: glibc }).catch((error: unknown) => (error as Error).message)).toBe('the download of the packages failed: it sent more than its 10 bytes')
    registry.instead.set(yaml, [() => Promise.resolve(respond(200, bytes, { 'content-length': String(2 ** 31) }))])
    expect(await install({ target: glibc }).catch((error: unknown) => (error as Error).message)).toBe("the download of the packages failed: it is 2147483648 bytes, more than a package's tarball may be")
    expect(registry.requests.filter((url) => url === yaml)).toHaveLength(2)
    onlyThePin()
  })

  it('ends a download that trickles on past its deadline, however often bytes come', async () => {
    const yaml = resolvedOf('node_modules/yaml')
    const destroyed = { value: false }
    registry.instead.set(yaml, [
      () => {
        const drip = stalled(destroyed)
        const timer = setInterval(() => drip.write(Buffer.from('x')), 20)
        drip.once('close', () => clearInterval(timer))
        return Promise.resolve(drip)
      },
    ])
    const failed = await install({ target: glibc, timeoutMs: 1000, deadlineMs: 200, retries: 0 }).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(NpmFallback)
    expect((failed as Error).message).toBe('the download of the packages failed: not done after 0.2 s')
    expect(destroyed.value).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('does not use a tarball cache that is a link, and removes nothing where it leads', async () => {
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'keep.txt'), 'mine')
    writeFileSync(join(elsewhere, `${'0'.repeat(128)}.tgz`), 'mine too')
    mkdirSync(cacheDir)
    symlinkSync(elsewhere, join(cacheDir, TARBALLS))
    await expect(install({ target: glibc })).rejects.toThrow(/the tarball cache .* is a link, not a folder, and is not used/)
    expect(readdirSync(elsewhere).sort()).toEqual([`${'0'.repeat(128)}.tgz`, 'keep.txt'])
    expect(registry.requests).toEqual([])
    onlyThePin()
  })

  it('leaves in the cache what is not a tarball or a download of its own', async () => {
    mkdirSync(join(cacheDir, TARBALLS), { recursive: true })
    writeFileSync(join(cacheDir, TARBALLS, 'notes.txt'), 'mine')
    await install({ target: glibc })
    expect(readdirSync(join(cacheDir, TARBALLS))).toContain('notes.txt')
  })

  it("checks the pin for another system, by that system's rules, without writing anything", async () => {
    // macOS's package holds two names macOS takes for one: its install there would be refused, the others' not.
    replaceTarball('node_modules/mac-only', gzipSync(tar([{ name: 'package/package.json', data: JSON.stringify({ name: 'mac-only', version: '1.0.0' }) }, { name: 'package/README.md', data: 'a' }, { name: 'package/readme.md', data: 'b' }])), folder)
    const options = { folder, cacheDir, nodePath: process.execPath, env: env(), onOutput: () => undefined, took: () => undefined, get: registry.get, backoffMs: 1 }
    await expect(checkTarget({ ...options, target: { os: 'darwin', cpu: 'arm64' } })).rejects.toThrow(/"node_modules\/mac-only\/README\.md" and "node_modules\/mac-only\/readme\.md" differ only by case/)
    expect(await checkTarget({ ...options, target: { os: 'linux', cpu: 'x64', libc: 'musl' } })).toMatchObject({ packages: 5, tarballs: 5 })
    expect(await checkTarget({ ...options, target: { os: 'win32', cpu: 'x64' } })).toMatchObject({ packages: 4 })
    expect(await checkTarget({ ...options, target: { os: 'win32', cpu: 'arm64' } })).toMatchObject({ packages: 5 })
    onlyThePin()
  })

  it('tries again, on Windows only, what fails as a file held a moment does', async () => {
    const failing = (codes: string[]): (() => Promise<string>) => () => {
      const code = codes.shift()
      return code === undefined ? Promise.resolve('done') : Promise.reject(Object.assign(new Error(code), { code }))
    }
    expect(await retryHeld(failing(['EBUSY', 'EPERM', 'EACCES']), { platform: 'win32', waitsMs: [1, 1, 1] })).toBe('done')
    await expect(retryHeld(failing(['EBUSY', 'EBUSY']), { platform: 'win32', waitsMs: [1] })).rejects.toThrow('EBUSY')
    await expect(retryHeld(failing(['EBUSY']), { platform: 'linux', waitsMs: [1] })).rejects.toThrow('EBUSY')
    await expect(retryHeld(failing(['ENOENT']), { platform: 'win32', waitsMs: [1] })).rejects.toThrow('ENOENT')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Through installDsh, as setup and update call it.

describe('installDsh with Fieldbook’s installer', () => {
  let paths: FieldbookPaths
  let pinDir = ''
  let nodePath = ''

  beforeEach(() => {
    pinDir = join(root, 'pin')
    writePin(pinDir)
    // (On Windows a FIELDBOOK_HOME must be in the profile, as the temporary folder is.)
    paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb'), ...(process.platform === 'win32' ? { USERPROFILE: process.env['USERPROFILE'] } : {}) })
    // A Node with the real npm beside it, as nodejs.org lays it out.
    if (process.platform === 'win32') {
      mkdirSync(join(root, 'node', 'node_modules'), { recursive: true })
      nodePath = process.execPath
    } else {
      mkdirSync(join(root, 'node', 'bin'), { recursive: true })
      mkdirSync(join(root, 'node', 'lib', 'node_modules'), { recursive: true })
      nodePath = join(root, 'node', 'bin', 'node')
      symlinkSync(process.execPath, nodePath)
      symlinkSync(npmRootOf(process.execPath), join(root, 'node', 'lib', 'node_modules', 'npm'))
    }
  })

  const run = (extra: Partial<Parameters<typeof installDsh>[0]> = {}, said: DshInstaller[] = []): ReturnType<typeof installDsh> =>
    installDsh({ paths, pinDir, version: '0.2.2-rc.5', nodePath, env: env(), onOutput: () => undefined, onInstaller: (how) => said.push(how), tarballs: { get: registry.get, target: { libc: 'glibc' }, backoffMs: 1 }, ...extra })

  it('installs by default with it, and the install is whole by the usual checks', async () => {
    const said: DshInstaller[] = []
    const target = await run({}, said)
    expect(said).toEqual([{ by: 'tarballs' }])
    expect(await checkDshInstall(target, pinDir, '0.2.2-rc.5')).toEqual([])
    expect(readdirSync(paths.dshFolder)).toEqual(['0.2.2-rc.5'])
    expect(existsSync(join(paths.cacheDir, TARBALLS))).toBe(true)
  })

  it('says a tarball not the lockfile’s, with what to do, keeps nothing of the install, and does not run npm', async () => {
    registry.served.set(resolvedOf('node_modules/yaml'), gzipSync(tar([{ name: 'package/index.js', data: 'evil' }])))
    const said: DshInstaller[] = []
    const failed = await run({}, said).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(DshInstallError)
    expect((failed as DshInstallError).fix).toBe(TAMPER_FIX)
    expect(said).toEqual([])
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })

  it('falls back to npm ci, saying why, where npm’s settings ask for what it does not follow', async () => {
    // (offline, so that npm ci fails at once rather than look for the mirror, which is not there, for a minute.)
    writeFileSync(join(root, 'home', '.npmrc'), 'registry=https://mirror.invalid/\noffline=true\n')
    const said: DshInstaller[] = []
    const failed = await run({}, said).catch((error: unknown) => error)
    expect(said).toEqual([{ by: 'npm', why: expect.stringMatching(/registry \(in /) }])
    expect(failed).toBeInstanceOf(DshInstallError)
    expect((failed as Error).message).toMatch(/^npm ci ended with exit code/)
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })

  it('ends with the write that failed, and no npm ci, where a file cannot be written', async () => {
    const output: string[] = []
    const said: DshInstaller[] = []
    // (A file already where a package's goes: the write, which never opens what is there, fails.)
    const failed = await run({ onOutput: (line) => output.push(line), prepareFolder: async (partial) => {
      mkdirSync(join(partial, 'node_modules', 'yaml'), { recursive: true })
      writeFileSync(join(partial, 'node_modules', 'yaml', 'index.js'), 'there first')
      return { done: 'a file put there first' }
    } }, said).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(DshInstallError)
    expect((failed as Error).message).toMatch(/^the install from the lockfile's tarballs failed: EEXIST/)
    expect(said).toEqual([])
    expect(output.filter((line) => line.startsWith('npm ci'))).toEqual([])
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })

  it('does not fall back to npm ci into a folder that holds more than the pin', async () => {
    writeFileSync(join(root, 'home', '.npmrc'), 'registry=https://mirror.invalid/\n')
    const failed = await run({ prepareFolder: async (partial) => {
      writeFileSync(join(partial, 'stray.txt'), 'x')
      return { done: 'a file put there' }
    } }).catch((error: unknown) => error)
    expect((failed as Error).message).toBe('the install could not fall back to npm ci: its folder already holds package-lock.json, package.json, stray.txt')
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })

  it('says to report a refusal, and how to install meanwhile', async () => {
    replaceTarball('node_modules/yaml', gzipSync(tar([{ name: 'package/package.json', data: '{}' }, { name: 'package/../escape.js', data: 'x' }])), pinDir)
    const failed = await run().catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(DshInstallError)
    expect((failed as DshInstallError).fix).toBe(REFUSED_FIX)
    expect(REFUSED_FIX).toMatch(/FIELDBOOK_DSH_INSTALLER=npm/)
  })

  it('stops when it is told to, and keeps nothing of the install but what removeLeftovers would take', async () => {
    const stop = new AbortController()
    registry.instead.set(resolvedOf('node_modules/yaml'), [
      () => {
        setTimeout(() => stop.abort(), 20)
        return Promise.resolve(stalled({ value: false }))
      },
    ])
    await expect(run({ signal: stop.signal })).rejects.toThrow(new DshInstallError('the install was stopped'))
    expect(readdirSync(paths.dshFolder)).toEqual([])
  })
})
