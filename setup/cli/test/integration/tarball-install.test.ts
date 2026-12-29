// The pin installed both ways, and the two trees compared: npm ci --ignore-scripts (as install-dsh.ts runs it) and
// Fieldbook's own installer (tarball-install.ts), each into a folder of its own from pin/, from nothing (empty caches).
// Every path must be the same, every file's SHA-256, every link's target, and off Windows every mode
// (scripts/compare-trees.mjs). Fieldbook's installer is then run again from its cache, as setup run again would be.
// Each part's time goes to the output, for the CHANGELOG's figures.
//
// The pin gate's dsh-install-compare job runs it on Ubuntu and Windows (on C:, where setup installs), so every move of
// the pin proves the installer still makes npm's tree. Needs FIELDBOOK_TARBALL_COMPARE, a folder to work in (emptied
// first), and the network; skipped without it. Run it with the pinned Node first on PATH: its npm is the one compared.
//
// And for every system npm could install the pin on (Linux x64 and arm64 with glibc and musl, macOS x64 and arm64,
// Windows x64 and arm64), the installer's checks without unpacking (checkTarget): npm's tree for that system, every
// tarball in it downloaded and checked, and what each holds read by that system's rules (Windows' names, case
// folding on Windows and macOS). A refusal for any of them fails the gate, since an install there would be refused.
// Needs FIELDBOOK_TARBALL_TARGETS, a folder to work in; the Ubuntu leg runs it.
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error: a script of the repository's, without types
import { compareTrees } from '../../../../scripts/compare-trees.mjs'
import { npmCliOf } from '../../src/install-dsh.ts'
import { checkTarget, installFromTarballs, npmCiArgs } from '../../src/tarball-install.ts'
import type { Target } from '../../src/tarball-install.ts'

const BASE = process.env['FIELDBOOK_TARBALL_COMPARE']
const TARGETS_BASE = process.env['FIELDBOOK_TARBALL_TARGETS']
const PIN = resolve(import.meta.dirname, '..', '..', '..', '..', 'pin')

function pinInto(folder: string): void {
  mkdirSync(folder, { recursive: true })
  for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(PIN, file), join(folder, file))
}

function npmCi(folder: string, cache: string): Promise<void> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [npmCliOf(process.execPath), ...npmCiArgs(cache)], { cwd: folder, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, npm_config_update_notifier: 'false' } })
    child.once('error', failed)
    child.once('close', (code) => (code === 0 ? done() : failed(new Error(`npm ci ended with ${String(code)}`))))
  })
}

async function timed(what: string, work: () => Promise<unknown>): Promise<number> {
  const started = Date.now()
  await work()
  const seconds = (Date.now() - started) / 1000
  console.log(`${what}: ${seconds.toFixed(1)} s`)
  return seconds
}

describe.skipIf(BASE === undefined)(`the pin installed by npm ci and by Fieldbook's installer${BASE === undefined ? ' (skipped: FIELDBOOK_TARBALL_COMPARE names no folder)' : ''}`, () => {
  it('makes the same tree both ways, every path, SHA-256, link and (off Windows) mode', async () => {
    const base = resolve(BASE ?? '')
    rmSync(base, { recursive: true, force: true })
    const byNpm = join(base, 'npm')
    const byTarballs = join(base, 'tarballs')
    const again = join(base, 'tarballs-again')
    const cacheDir = join(base, 'cache')
    for (const folder of [byNpm, byTarballs, again]) pinInto(folder)
    const npmSeconds = await timed('npm ci, cold cache', () => npmCi(byNpm, join(base, 'npm-cache')))
    const parts: string[] = []
    const run = (folder: string): Promise<unknown> => {
      let since = Date.now()
      return installFromTarballs({
        folder,
        cacheDir,
        nodePath: process.execPath,
        env: process.env,
        onOutput: (line) => console.log(`  ${line}`),
        took: (what) => {
          const now = Date.now()
          parts.push(`${what}: ${((now - since) / 1000).toFixed(1)} s`)
          console.log(`  ${parts.at(-1) ?? ''}`)
          since = now
        },
      })
    }
    const cold = await timed("Fieldbook's installer, cold cache", () => run(byTarballs))
    const warm = await timed("Fieldbook's installer, tarballs in the cache", () => run(again))
    console.log(`npm ci ${npmSeconds.toFixed(1)} s; Fieldbook's installer ${cold.toFixed(1)} s cold, ${warm.toFixed(1)} s warm (${process.platform} ${process.arch})`)
    const compared = (await compareTrees(byNpm, byTarballs)) as { a: number; b: number; differences: string[] }
    console.log(`compare: npm ${compared.a} entries, Fieldbook's installer ${compared.b} entries, ${compared.differences.length} differences`)
    for (const line of compared.differences.slice(0, 200)) console.log(`  ${line}`)
    expect(compared.differences).toEqual([])
    expect(compared.a).toBeGreaterThan(30_000)
    const warmCompared = (await compareTrees(byTarballs, again)) as { differences: string[] }
    expect(warmCompared.differences).toEqual([])
  }, 40 * 60_000)
})

/** Every system npm could install the pin on, with its rules. */
const TARGETS: (Target & { readonly os: NodeJS.Platform })[] = [
  { os: 'linux', cpu: 'x64', libc: 'glibc' },
  { os: 'linux', cpu: 'x64', libc: 'musl' },
  { os: 'linux', cpu: 'arm64', libc: 'glibc' },
  { os: 'linux', cpu: 'arm64', libc: 'musl' },
  { os: 'darwin', cpu: 'x64' },
  { os: 'darwin', cpu: 'arm64' },
  { os: 'win32', cpu: 'x64' },
  { os: 'win32', cpu: 'arm64' },
]

describe.skipIf(TARGETS_BASE === undefined)(`the pin checked by Fieldbook's installer for every system${TARGETS_BASE === undefined ? ' (skipped: FIELDBOOK_TARBALL_TARGETS names no folder)' : ''}`, () => {
  it.each(TARGETS.map((target) => [`${target.os} ${target.cpu}${target.libc === undefined ? '' : ` ${target.libc}`}`, target] as const))('would install on %s without a refusal', async (name, target) => {
    const base = resolve(TARGETS_BASE ?? '')
    const folder = join(base, name.replaceAll(' ', '-'))
    rmSync(folder, { recursive: true, force: true })
    pinInto(folder)
    const found = await checkTarget({ folder, cacheDir: join(base, 'cache'), nodePath: process.execPath, env: process.env, target, onOutput: (line) => console.log(`  ${line}`), took: (what) => console.log(`  ${name}: ${what}`) })
    console.log(`${name}: ${found.packages} packages (${found.leftOut} left out), ${found.tarballs} tarballs, ${found.files} files, none refused`)
    expect(found.packages).toBeGreaterThan(500)
  }, 10 * 60_000)
})
