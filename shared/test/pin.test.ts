import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lockfileDigest, lockfileEntries, PIN_FILES, pinDigest } from '../src/pin.ts'

const PIN = fileURLToPath(new URL('../../pin', import.meta.url))
const LOCK = readFileSync(join(PIN, 'package-lock.json'), 'utf8')

describe('the lockfile digest in pin.json', () => {
  it('is the digest of what pin/package-lock.json installs: move the pin with scripts/pin-lockfile.mjs', () => {
    const pin = JSON.parse(readFileSync(join(PIN, 'pin.json'), 'utf8')) as { lockfile?: { packages?: number; sha256?: string } }
    expect(pin.lockfile).toEqual({ packages: lockfileEntries(LOCK).length, sha256: lockfileDigest(LOCK) })
  })

  it("covers each package's path, name, version, address and hash, and nothing else", () => {
    const lock = JSON.parse(LOCK) as { packages: Record<string, Record<string, unknown>> }
    const [path] = Object.keys(lock.packages).filter((key) => key !== '')
    if (path === undefined) throw new Error('an empty lockfile')
    const changed = (key: string, value: unknown): string => JSON.stringify({ ...lock, packages: { ...lock.packages, [path]: { ...lock.packages[path], [key]: value } } })
    for (const [key, value] of [
      ['version', '9.9.9'],
      ['resolved', 'https://registry.example.invalid/x.tgz'],
      ['integrity', 'sha512-TESTTEST'],
      ['name', 'an-alias'],
    ] as const) {
      expect(lockfileDigest(changed(key, value)), key).not.toBe(lockfileDigest(LOCK))
    }
    expect(lockfileDigest(changed('license', 'Other'))).toBe(lockfileDigest(LOCK))
    // The order of the packages in the file does not matter; the project itself is not a package.
    const reversed = JSON.stringify({ ...lock, packages: Object.fromEntries(Object.entries(lock.packages).reverse()) })
    expect(lockfileDigest(reversed)).toBe(lockfileDigest(LOCK))
    expect(lockfileEntries(LOCK).some((entry) => entry.path === '')).toBe(false)
  })

  it('names a package by its folder, or by the name the lockfile gives an alias', () => {
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': { version: '1.0.0' }, 'node_modules/@scope/a': { version: '1.0.0' }, 'node_modules/b/node_modules/c': { name: 'real-c', version: '2.0.0', resolved: 'r', integrity: 'i' } } })
    expect(lockfileEntries(lock)).toEqual([
      { path: 'node_modules/@scope/a', name: '@scope/a', version: '1.0.0', resolved: null, integrity: null },
      { path: 'node_modules/b/node_modules/c', name: 'real-c', version: '2.0.0', resolved: 'r', integrity: 'i' },
    ])
    expect(() => lockfileEntries('{"lockfileVersion": 1, "dependencies": {}}')).toThrow('not a package-lock.json')
  })
})

describe('pinDigest', () => {
  let copy = ''
  beforeEach(() => {
    copy = mkdtempSync(join(tmpdir(), 'fieldbook-pin-'))
    for (const name of PIN_FILES) cpSync(join(PIN, name), join(copy, name))
  })
  afterEach(() => {
    rmSync(copy, { recursive: true, force: true })
  })

  it('is one value for the five files, the same for the same bytes, another when any of them changes', async () => {
    const digest = await pinDigest(PIN)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(await pinDigest(copy)).toBe(digest)
    for (const name of PIN_FILES) {
      const original = readFileSync(join(copy, name))
      writeFileSync(join(copy, name), Buffer.concat([original, Buffer.from(' ')]))
      expect(await pinDigest(copy), name).not.toBe(digest)
      writeFileSync(join(copy, name), original)
    }
    expect(await pinDigest(copy)).toBe(digest)
  })

  it('cannot be made the same by moving bytes from one file to the next', async () => {
    const digest = await pinDigest(copy)
    const first = readFileSync(join(copy, 'pin.json'))
    const second = readFileSync(join(copy, 'package-lock.json'))
    writeFileSync(join(copy, 'pin.json'), first.subarray(0, first.length - 1))
    writeFileSync(join(copy, 'package-lock.json'), Buffer.concat([first.subarray(first.length - 1), second]))
    expect(await pinDigest(copy)).not.toBe(digest)
  })

  it('says so when a file is missing', async () => {
    rmSync(join(copy, 'optional-modules.json'))
    await expect(pinDigest(copy)).rejects.toThrow(/optional-modules\.json/)
  })
})
