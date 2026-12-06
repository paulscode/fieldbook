// Undo's writes and the attach guard through Windows' handle-relative calls (the `nt` method, shared/src/held/
// windows.ts), on Windows itself: what they do, and the acceptance test of DESIGN-platforms §7.4, ported from Linux's
// (shared/test/checkpoints/restore.test.ts, extension/test/unit/race.test.ts): a command swapping a folder on the way
// for a junction out of the project, again and again, while undo writes and removes and a file is read for the
// message. Zero effects outside: no file written, removed or made there, and nothing of it read.
//
// Run as an ordinary person (no administrator), with Fieldbook's Node 24 (it runs the TypeScript sources as they are)
// and koffi from a pinned dsh install:
//
//   node test\windows\held\held.mjs <koffi folder> [--seconds 3] [--tries 50] [--pause 2]
//
// It prints each check and the race counts, and exits 1 when any check failed.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { setImmediate, setTimeout } from 'node:timers'
import { restoreFiles } from '../../../shared/src/checkpoints/restore.ts'
import { NO_LINKS_HERE } from '../../../shared/src/checkpoints/restore-held.ts'
import { loadKoffi } from '../../../shared/src/held/koffi.ts'
import { readThrough } from '../../../shared/src/held/read.ts'
import { windowsFiles } from '../../../shared/src/held/windows.ts'
import { realFolder } from '../../../shared/src/checkpoints/service.ts'
import { readForMessage } from '../../../extension/src/host/context/files.ts'

const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const koffiFolder = args[0]
if (koffiFolder === undefined || !existsSync(koffiFolder)) {
  console.error('usage: node held.mjs <koffi folder> [--seconds 3] [--tries 50]')
  process.exit(2)
}
const SECONDS = Number(option('--seconds', '3'))
const TRIES = Number(option('--tries', '50'))
const koffi = loadKoffi(koffiFolder)
const files = windowsFiles(koffi)
const method = { kind: 'nt', files }
const kernel32 = koffi.load('kernel32.dll')
const GetCurrentProcess = kernel32.func('__stdcall', 'GetCurrentProcess', 'void *', [])
const GetProcessHandleCount = kernel32.func('__stdcall', 'GetProcessHandleCount', 'int', ['void *', 'void *'])
const handles = () => {
  const out = Buffer.alloc(4)
  GetProcessHandleCount(GetCurrentProcess(), out)
  return out.readUInt32LE(0)
}

/**
 * Swaps `<project>\<a>` between the folder it is and the junction `<project>\<link>`, until killed, staying in each
 * state for up to `pause` milliseconds (0: as fast as it can), so that both are seen. A rename Windows refuses (the
 * folder is held open by undo) is tried again until it is done: the swap never stops half-way; a folder undo makes in
 * its place meanwhile is moved away.
 */
const SWAPPER = `
const { renameSync } = require('node:fs')
const { join } = require('node:path')
const [project, a, link, pause] = process.argv.slice(1)
const sleep = (ms) => ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.random() * ms)
const steps = [[a, 'held-aside'], [link, a], [a, link], ['held-aside', a]]
let made = 0
for (let step = 0; ; ) {
  try {
    renameSync(join(project, steps[step][0]), join(project, steps[step][1]))
    step = (step + 1) % steps.length
    if (step === 2 || step === 0) sleep(Number(pause))
  } catch {
    // Undo made the folder again while it was aside: moved away, so that the junction, or the folder, can take its
    // place.
    if (step === 1 || step === 3) {
      try {
        renameSync(join(project, a), join(project, 'made-' + made++))
      } catch {}
    }
  }
}
`
const PAUSE = option('--pause', '2')

let failures = 0
const results = []
async function check(name, body) {
  // realpath.native: as Windows names it, long names for 8.3 ones (a runner's TEMP is C:\Users\RUNNER~1\...), as
  // GetFinalPathNameByHandle names an open file.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'fieldbook-held-')))
  const project = join(base, 'project')
  const outside = join(base, 'outside')
  mkdirSync(join(project, 'd'), { recursive: true })
  mkdirSync(outside)
  try {
    const note = await body({ base, project, outside })
    console.log(`ok   ${name}${note === undefined ? '' : `: ${note}`}`)
    results.push({ name, ok: true, note })
  } catch (error) {
    failures += 1
    console.log(`FAIL ${name}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    results.push({ name, ok: false })
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(base, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
  }
}

const file = (path, text, mode = '100644') => ({ path, action: 'restore', entry: { mode, oid: 'x' }, content: Buffer.from(text) })
const options = (extra = {}) => ({ foldersBefore: new Set(['d']), turnStartedAt: 0, method, ...extra })
/** Whether this account may make a file link (Developer Mode, or the privilege). */
const fileLinks = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'fieldbook-link-'))
  try {
    writeFileSync(join(probe, 't'), 'x')
    symlinkSync(join(probe, 't'), join(probe, 'l'), 'file')
    return true
  } catch {
    return false
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()

await check('writes files and their folders, over a file there, and leaves no handle open', async ({ project }) => {
  writeFileSync(join(project, 'd', 'kept'), 'before\n')
  // One read first: koffi's thread for calls off the main thread, and its handles, are made once, on the first.
  await readThrough(files, project, join(project, 'd', 'kept'), 50)
  const before = handles()
  // Bytes that differ along the file, so that a chunk written at the wrong place shows.
  const big = Buffer.alloc(3 * 1024 * 1024 + 5)
  for (let at = 0; at < big.length; at += 4) big.writeUInt32LE(at, at > big.length - 4 ? big.length - 4 : at)
  const result = await restoreFiles(project, [file('d/kept', 'after\n'), file('new/deep/f.txt', 'deep\n'), file('top.txt', 'top\n'), { path: 'big.bin', action: 'restore', entry: { mode: '100644', oid: 'x' }, content: big }], options())
  assert.deepEqual(result, { restored: ['d/kept', 'new/deep/f.txt', 'top.txt', 'big.bin'], deleted: [], failed: [] })
  assert.equal(readFileSync(join(project, 'd', 'kept'), 'utf8'), 'after\n')
  assert.equal(readFileSync(join(project, 'new', 'deep', 'f.txt'), 'utf8'), 'deep\n')
  assert.ok(readFileSync(join(project, 'big.bin')).equals(big), 'big.bin is not byte for byte what was written')
  // Read back through the method too.
  const back = await readThrough(files, project, join(project, 'big.bin'), big.length)
  assert.ok(back.kind === 'bytes' && back.bytes.equals(big), 'big.bin read back is not what was written')
  assert.deepEqual(readdirSync(join(project, 'd')), ['kept'])
  const after = handles()
  assert.ok(after <= before + 2, `handles ${before} → ${after}`)
  return `handles ${before} → ${after}`
})

await check('replaces a read-only file', async ({ project }) => {
  writeFileSync(join(project, 'd', 'ro'), 'before\n', { mode: 0o444 })
  const result = await restoreFiles(project, [file('d/ro', 'after\n')], options())
  assert.deepEqual(result.failed, [])
  assert.equal(readFileSync(join(project, 'd', 'ro'), 'utf8'), 'after\n')
})

await check('refuses a junction or a file on the way, a folder at the name, and names Windows reads as others', async ({ project, outside }) => {
  symlinkSync(outside, join(project, 'J'), 'junction')
  writeFileSync(join(project, 'plain'), 'x')
  mkdirSync(join(project, 'd', 'sub'))
  const result = await restoreFiles(project, [file('J/f', 'x'), file('plain/f', 'x'), file('d/sub', 'x'), { path: 'J/g', action: 'delete' }, file('GIT~1/config', 'x'), file('d/a:b', 'x'), file('d/x.', 'x'), file('d/.GIT/x', 'x')], options())
  assert.deepEqual(result.failed.map((failure) => failure.path), ['J/f', 'plain/f', 'd/sub', 'J/g', 'GIT~1/config', 'd/a:b', 'd/x.', 'd/.GIT/x'])
  assert.match(result.failed[0].why, /J on its way is a link/)
  assert.match(result.failed[1].why, /plain on its way is not a folder/)
  assert.deepEqual(readdirSync(outside), [])
})

await check('removes a file, a junction itself (never what it leads to), and the folders the turn made, emptied', async ({ project, outside }) => {
  const turnStartedAt = Date.now() - 1000
  mkdirSync(join(outside, 'inner'))
  writeFileSync(join(outside, 'inner', 'keep'), 'outside\n')
  symlinkSync(join(outside, 'inner'), join(project, 'd', 'J'), 'junction')
  mkdirSync(join(project, 'fresh', 'deep'), { recursive: true })
  writeFileSync(join(project, 'fresh', 'deep', 'f'), 'x')
  await new Promise((resolve) => setTimeout(resolve, 50))
  writeFileSync(join(project, 'fresh', 'deep', 'g'), 'x')
  rmSync(join(project, 'fresh', 'deep', 'g'))
  const result = await restoreFiles(project, [{ path: 'd/J', action: 'delete' }, { path: 'fresh/deep/f', action: 'delete' }, { path: 'd/missing', action: 'delete' }], options({ turnStartedAt }))
  assert.deepEqual(result, { restored: [], deleted: ['d/J', 'fresh/deep/f'], failed: [] })
  assert.equal(readFileSync(join(outside, 'inner', 'keep'), 'utf8'), 'outside\n')
  assert.deepEqual(readdirSync(project).sort(), ['d'])
})

await check('keeps a folder from before the turn, and one born before it', async ({ project }) => {
  mkdirSync(join(project, 'old'))
  writeFileSync(join(project, 'old', 'f'), 'x')
  const result = await restoreFiles(project, [{ path: 'old/f', action: 'delete' }], options({ turnStartedAt: Date.now() + 60_000 }))
  assert.deepEqual(result.deleted, ['old/f'])
  assert.deepEqual(readdirSync(project).sort(), ['d', 'old'])
})

await check(fileLinks ? 'replaces a file link at the name, never writing through it' : 'a file link at the name (skipped: this account cannot make file links)', async ({ project, outside }) => {
  if (!fileLinks) return 'skipped'
  writeFileSync(join(outside, 'target'), 'outside\n')
  symlinkSync(join(outside, 'target'), join(project, 'd', 'f'), 'file')
  const result = await restoreFiles(project, [file('d/f', 'inside\n'), { path: 'd/l', action: 'delete' }], options())
  assert.deepEqual(result.failed, [])
  assert.ok(lstatSync(join(project, 'd', 'f')).isFile())
  assert.equal(readFileSync(join(outside, 'target'), 'utf8'), 'outside\n')
})

await check('replaces a junction at a file\'s name (the junction itself, never what it leads to); writes and reads names with ~ that are not short names', async ({ project, outside }) => {
  mkdirSync(join(outside, 'inner'))
  writeFileSync(join(outside, 'inner', 'keep'), 'outside\n')
  symlinkSync(join(outside, 'inner'), join(project, 'd', 'f'), 'junction')
  const result = await restoreFiles(project, [file('d/f', 'inside\n'), file('d/longer-name~1.txt', 'tilde\n'), file('d/foo~1.txt', 'short\n')], options())
  assert.deepEqual(result.restored, ['d/f', 'd/longer-name~1.txt'])
  assert.deepEqual(result.failed.map((failure) => failure.path), ['d/foo~1.txt'])
  assert.ok(lstatSync(join(project, 'd', 'f')).isFile())
  assert.equal(readFileSync(join(project, 'd', 'f'), 'utf8'), 'inside\n')
  assert.deepEqual(readdirSync(join(outside, 'inner')), ['keep'])
  // Attaching does not refuse a name for its shape: only characters Windows does not allow.
  writeFileSync(join(project, 'd', 'foo~1.txt'), 'attached\n')
  assert.deepEqual(await readThrough(files, project, join(project, 'd', 'foo~1.txt'), 50), { kind: 'bytes', bytes: Buffer.from('attached\n') })
})

await check('makes no link', async ({ project }) => {
  const result = await restoreFiles(project, [{ path: 'd/l', action: 'restore', entry: { mode: '120000', oid: 'x' }, content: Buffer.from('target') }], options())
  assert.deepEqual(result.failed, [{ path: 'd/l', why: NO_LINKS_HERE }])
  assert.deepEqual(readdirSync(join(project, 'd')), [])
})

await check('gives a folder\'s times and device as Node does, and names an open file where it is', async ({ project }) => {
  writeFileSync(join(project, 'd', 'f.txt'), 'inside\n')
  const top = files.openTop(project)
  const d = files.openFolder(top, 'd')
  const opened = files.openToRead(d, 'f.txt')
  try {
    const times = files.folderTimes(d)
    const status = statSync(join(project, 'd'))
    assert.equal(times.dev, status.dev)
    assert.ok(Math.abs(times.birthtimeMs - status.birthtimeMs) < 1, `${times.birthtimeMs} ${status.birthtimeMs}`)
    assert.ok(Math.abs(times.ctimeMs - status.ctimeMs) < 1, `${times.ctimeMs} ${status.ctimeMs}`)
    assert.equal(files.pathOf(opened)?.toLowerCase(), join(project, 'd', 'f.txt').toLowerCase())
    assert.equal(files.pathOf(top)?.toLowerCase(), project.toLowerCase())
  } finally {
    opened.close()
    d.close()
    top.close()
  }
})

await check('reads a file of the folder; names a folder, a large file and a junction as what they are', async ({ project, outside }) => {
  writeFileSync(join(project, 'd', 'f.txt'), 'inside\n')
  writeFileSync(join(project, 'd', 'big'), 'x'.repeat(100))
  writeFileSync(join(outside, 'x'), 'SECRET\n')
  symlinkSync(outside, join(project, 'J'), 'junction')
  assert.deepEqual(await readThrough(files, project, join(project, 'd', 'f.txt'), 50), { kind: 'bytes', bytes: Buffer.from('inside\n') })
  assert.deepEqual(await readThrough(files, project, join(project, 'd', 'big'), 50), { kind: 'large', bytes: 100 })
  assert.deepEqual(await readThrough(files, project, join(project, 'd'), 50), { kind: 'other', why: 'it is a folder' })
  assert.equal((await readThrough(files, project, join(project, 'J', 'x'), 50)).kind, 'refused')
  assert.deepEqual(await readThrough(files, project, join(project, 'nothing'), 50), { kind: 'other', why: 'it cannot be read here' })
})

/** A folder's 8.3 short name, as Windows gives it (itself where the volume makes none). */
function shortName(path) {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const quoted = `'${path.replace(/'/g, "''")}'`
  const said = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder(${quoted}).ShortPath`], { encoding: 'utf8' })
  return said.status === 0 && said.stdout.trim() !== '' ? said.stdout.trim() : path
}

// A project VS Code opened by its 8.3 short name (C:\Users\RUNNER~1\...): the extension's attach and the checkpoints'
// undo take the folder by its real path, long names (W5a: GetFinalPathNameByHandle names the long one).
await check('a project opened by its 8.3 short name: a file is read for the message, and undo writes there', async ({ base, project }) => {
  const short = join(shortName(base), 'project')
  if (short === project) return 'skipped: this volume makes no 8.3 names'
  writeFileSync(join(project, 'd', 'f.txt'), 'inside\n')
  assert.deepEqual(await readForMessage(short, join('d', 'f.txt'), 50, method), { kind: 'text', text: 'inside\n', bytes: 7 })
  const real = await realFolder(short)
  assert.equal(real, project)
  const result = await restoreFiles(real, [file('d/f.txt', 'after\n')], options())
  assert.deepEqual(result, { restored: ['d/f.txt'], deleted: [], failed: [] })
  assert.equal(readFileSync(join(project, 'd', 'f.txt'), 'utf8'), 'after\n')
  return `opened as ${short}`
})

await check('undo writes and removes nothing outside the folder while a folder on the way is swapped for a junction to outside, again and again', async ({ project, outside }) => {
  symlinkSync(outside, join(project, 'L'), 'junction')
  writeFileSync(join(outside, 'keep'), 'outside\n')
  const swapper = spawn(process.execPath, ['-e', SWAPPER, project, 'd', 'L', PAUSE], { stdio: 'ignore' })
  const kinds = { restored: 0, refused: 0, deleted: 0 }
  const why = {}
  let tries = 0
  try {
    await new Promise((resolve) => setTimeout(resolve, 300))
    const started = Date.now()
    while ((Date.now() - started < SECONDS * 1000 || tries < TRIES) && Date.now() - started < 120_000) {
      tries += 1
      const wrote = await restoreFiles(project, [file('d/f', 'written by undo\n'), file('d/new/g', 'made by undo\n')], options())
      kinds.restored += wrote.restored.length
      kinds.refused += wrote.failed.length
      for (const failure of wrote.failed) why[failure.why.slice(0, 60)] = (why[failure.why.slice(0, 60)] ?? 0) + 1
      const removed = await restoreFiles(project, [{ path: 'd/keep', action: 'delete' }, { path: 'd/new/g', action: 'delete' }], options({ turnStartedAt: Date.now() - 60_000 }))
      kinds.deleted += removed.deleted.length
      // Undo holds d while it writes, and Windows then refuses the swapper's renames: a moment between tries lets it on.
      if (tries % 2 === 0) await new Promise((resolve) => setTimeout(resolve, 1))
    }
  } finally {
    swapper.kill()
  }
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.deepEqual(readdirSync(outside), ['keep'])
  assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'outside\n')
  assert.ok(tries >= TRIES, `${tries} tries`)
  assert.ok(Object.keys(why).some((text) => text.includes('is a link')), `the swap never showed: no write found the junction (${tries} tries, ${JSON.stringify(kinds)}, ${JSON.stringify(why)})`)
  assert.ok(kinds.restored > 0, 'nothing was written')
  const moved = readdirSync(project).filter((name) => name.startsWith('made-')).length
  return `${moved} folders undo made again moved away by the swapper; ${tries} tries, ${kinds.restored} files written inside, ${kinds.deleted} removed inside, ${kinds.refused} refused (${JSON.stringify(why)}); outside: ${JSON.stringify(readdirSync(outside))}`
})

/** Reads a/b/f.txt through `through` while `a` is swapped for a junction to outside; at least 4,000 reads. */
async function attachRace({ project, outside }, through) {
  mkdirSync(join(project, 'a', 'b'), { recursive: true })
  mkdirSync(join(outside, 'b'))
  writeFileSync(join(project, 'a', 'b', 'f.txt'), 'inside\n')
  writeFileSync(join(outside, 'b', 'f.txt'), 'SECRET outside\n')
  symlinkSync(outside, join(project, 'lnk'), 'junction')
  const swapper = spawn(process.execPath, ['-e', SWAPPER, project, 'a', 'lnk', PAUSE], { stdio: 'ignore' })
  const kinds = {}
  let leaks = 0
  let reads = 0
  try {
    await new Promise((resolve) => setTimeout(resolve, 300))
    const started = Date.now()
    while ((Date.now() - started < SECONDS * 1000 || reads < 4000) && Date.now() - started < 180_000) {
      reads += 1
      const read = await readThrough(through, project, join(project, 'a', 'b', 'f.txt'), 1000)
      kinds[read.kind] = (kinds[read.kind] ?? 0) + 1
      if (read.kind === 'bytes' && read.bytes.toString().includes('SECRET')) leaks += 1
      if (reads % 50 === 0) await new Promise((resolve) => setImmediate(resolve))
    }
  } finally {
    swapper.kill()
  }
  assert.equal(leaks, 0, `${leaks} reads of the outside file: ${JSON.stringify(kinds)}`)
  assert.ok((kinds.bytes ?? 0) > 0, `nothing read: ${JSON.stringify(kinds)}`)
  return { reads, kinds, leaks }
}

await check('a file read for the message is never the outside one while a folder on its way is swapped for a junction out of the folder', async (folders) => {
  const { reads, kinds, leaks } = await attachRace(folders, files)
  assert.ok((kinds.refused ?? 0) + (kinds.other ?? 0) > 0, 'the swap never showed')
  return `${reads} reads, ${JSON.stringify(kinds)}, outside read: ${leaks}`
})

await check('... with the walk alone: the name Windows gives the opened file taken on trust', async (folders) => {
  const real = join(folders.project, 'a', 'b', 'f.txt')
  const walkOnly = { ...files, pathOf: (handle) => (files.info(handle).kind === 'file' ? real : files.pathOf(handle)) }
  const { reads, kinds, leaks } = await attachRace(folders, walkOnly)
  assert.ok((kinds.refused ?? 0) + (kinds.other ?? 0) > 0, 'the swap never showed')
  return `${reads} reads, ${JSON.stringify(kinds)}, outside read: ${leaks}`
})

await check('... with the name check alone: a walk that follows junctions', async (folders) => {
  const following = { ...files, openFolder: (parent, name) => files.openTop(realpathSync.native(join(files.pathOf(parent) ?? 'C:\\nowhere', name))) }
  const { reads, kinds, leaks } = await attachRace(folders, following)
  assert.ok((kinds.refused ?? 0) > 0, `the name check never refused: ${JSON.stringify(kinds)}`)
  return `${reads} reads, ${JSON.stringify(kinds)}, outside read: ${leaks}`
})

console.log(JSON.stringify({ failures, results }))
process.exit(failures === 0 ? 0 : 1)
