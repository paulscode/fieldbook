import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkWindowsAccess as pluginWindowsAccess } from '../dsh-plugins/fieldbook-guard.mjs'
import { checkOwnerOnly, checkWindowsAccess, NOT_CHECKED_ON_WINDOWS } from '../src/file-access.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-access-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A file (or a folder) of this process's user, of a mode, and what lstat says of it. */
function made(name: string, mode: number, folder = false): { path: string; stats: Stats } {
  const path = join(root, name)
  if (folder) mkdirSync(path)
  else writeFileSync(path, 'x')
  chmodSync(path, mode)
  return { path, stats: lstatSync(path) }
}

const uid = process.getuid?.() ?? 1000

describe('whether a file is the person\'s alone, on each system', () => {
  it.each(['linux', 'darwin'] as const)('on %s, holds a file to its owner and its mode, exactly 0600 or with nothing for others', (platform) => {
    const own = made('own', 0o600)
    expect(checkOwnerOnly(own.path, own.stats, 'exact', { platform, uid })).toEqual({ kind: 'ok' })
    expect(checkOwnerOnly(own.path, own.stats, 'exact', { platform, uid: uid + 1 })).toEqual({ kind: 'refused', what: 'belongs to another user' })
    // Left out, the user ID is this process's.
    expect(checkOwnerOnly(own.path, own.stats, 'exact', { platform })).toEqual({ kind: 'ok' })
    const readable = made('readable', 0o644)
    expect(checkOwnerOnly(readable.path, readable.stats, 'exact', { platform, uid })).toEqual({ kind: 'refused', what: 'has mode 0644, not 0600' })
    expect(checkOwnerOnly(readable.path, readable.stats, 'owner-only', { platform, uid })).toEqual({ kind: 'refused', what: 'has mode 0644, not 0600' })
    const readOnly = made('read-only', 0o400)
    expect(checkOwnerOnly(readOnly.path, readOnly.stats, 'exact', { platform, uid }).kind).toBe('refused')
    expect(checkOwnerOnly(readOnly.path, readOnly.stats, 'owner-only', { platform, uid })).toEqual({ kind: 'ok' })
    const folder = made('folder', 0o700, true)
    expect(checkOwnerOnly(folder.path, folder.stats, 'exact', { platform, uid })).toEqual({ kind: 'ok' })
    const open = made('open', 0o755, true)
    expect(checkOwnerOnly(open.path, open.stats, 'exact', { platform, uid })).toEqual({ kind: 'refused', what: 'has mode 0755, not 0700' })
  })

  it('on Windows, where mode bits and user IDs say nothing, passes nothing as checked: it says the check was not made', () => {
    // Windows reports 0666 for any writable file, whoever may reach it.
    const any = made('any', 0o666)
    const result = checkOwnerOnly(any.path, any.stats, 'exact', { platform: 'win32', uid: undefined })
    expect(result).toEqual({ kind: 'not-checked', what: NOT_CHECKED_ON_WINDOWS })
    expect(checkOwnerOnly(any.path, any.stats, 'owner-only', { platform: 'win32', uid: uid + 1 })).toEqual(result)
    expect(checkWindowsAccess(any.path)).toEqual(result)
    expect(NOT_CHECKED_ON_WINDOWS).toMatch(/checks that on Windows once DeepSeek Harness is installed/)
  })

  it("says the same in the guard plugin as in the core, which has its own copy of the seam", () => {
    expect(pluginWindowsAccess(join(root, 'x'))).toEqual(checkWindowsAccess(join(root, 'x')))
    expect(readFileSync(new URL('../dsh-plugins/fieldbook-guard.mjs', import.meta.url), 'utf8')).toContain("Windows, as Fieldbook's core says it")
  })
})
