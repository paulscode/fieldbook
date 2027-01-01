// The supervisor's keeper of the Windows sandbox's project permissions (src/windows/project-access.ts), with the
// permissions in memory: the markers the runner waits on, the record, taking back. Windows' own side: test/windows/acl/.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { aclText, parseSddl } from '../src/windows/acl.ts'
import type { RunningCommand, WindowsProjectAccessOptions } from '../src/windows/project-access.ts'
import { WindowsCommandNotes } from '../src/windows/older-commands.ts'
import type { AclBackend, ProjectScan } from '../src/windows/acl.ts'
import type { MoveEvents } from '../src/windows/acl-native.ts'
import { ARRIVALS_PER_MINUTE, changedUnderProtected, classifyChanges, deniedBeforeWrites, FILE_ACTION, GUARDED_ARRIVALS_PER_MINUTE, inheritsHere, insideFolder, LOOKUPS_PER_MINUTE, RELOOK_MS, RELOOK_PATIENCE_MS, RELOOKS_MOST, Relooks, RelookWatch, goneForGood, inDeletedArea, wantedWhileDue } from '../src/windows/move-watch.ts'
import type { Arrival, Existence, NameChange } from '../src/windows/move-watch.ts'
import type { FolderEntry } from '../src/windows/project-access.ts'
import { accessLockFile, accessMarkersDir, commandsRunning, HELD_CHECK_MS, IDLE_BACKOFF_MOST, MOVE_SETTLE_MS, WATCH_IDLE_MS, MOVE_SETTLE_MOST_MS, BACKSTOP_MS, BACKSTOP_IDLE_MS, HELD_BACKOFF_MOST_MS, heldBackoffMs, MAX_HELD, ROTATE_EVERY_MS, ROTATE_RETRY_MS, SHORTER_TIMER_FLOORS, SHORTER_TIMERS_VARIABLE, shorterTimers, runningCommands, accessRecordFile, linkedLookups, openUnderAccessLock, withAccessLock, LINKED_RECORDS_NAME, markerText, readAccessRecord, reapplyAccess, removeAllAccess, WindowsProjectAccess, writeAccessRecord } from '../src/windows/project-access.ts'
import { newGeneration, projectMarkerName, projectWriteSid, WINDOWS_RUNNER_NOTES_NAME } from '../src/windows/runner.ts'
import { LockTimeoutError } from '../src/agent/lock.ts'
import { readAccess, runFileText } from '../windows/fieldbook-sandbox.mjs'
import { testFolder } from './test-folder.ts'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
})

const PERSON = 'S-1-5-21-1-2-3-1003'
const GROUP = 'S-1-5-21-1-2-3-1010'
const PROJECT = 'C:\\Users\\you\\proj'
const OTHER = 'C:\\Users\\you\\other'
const BEFORE = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`

function memoryBackend(initial: Record<string, string>, { failOn }: { failOn?: string } = {}): AclBackend & { readonly state: Map<string, string> } {
  const state = new Map(Object.entries(initial))
  return {
    state,
    async read(path) {
      const text = state.get(path)
      if (text === undefined) throw Object.assign(new Error(`no ${path}`), { code: 'ENOENT' })
      return text
    },
    async write(path, change) {
      if (path === failOn) throw new Error('Access is denied')
      const now = parseSddl(state.get(path) ?? '')
      const dacl = change.dacl ?? (now.dacl === null ? 'D:NO_ACCESS_CONTROL' : aclText('D', now.dacl))
      const label = change.label ?? (now.label === undefined ? '' : aclText('S', now.label))
      state.set(path, `${dacl}${label === 'S:' ? '' : label}`)
    },
  }
}

/**
 * Folder watches as the supervisor's are (acl-native.ts watchMoves), in memory: what a test says was moved out of a
 * watched folder (or could not be told) is told to its watch; `fail` makes one stop working; `refuse` makes the next
 * opens throw.
 */
function fakeWatches(): { readonly open: NonNullable<WindowsProjectAccessOptions['watchMoves']>; readonly move: (folder: string, path: string) => void; readonly arrive: (folder: string, path: string, protectedHere?: boolean) => void; readonly events: (folder: string) => MoveEvents | undefined; readonly unknown: (folder: string) => void; readonly fail: (folder: string) => void; readonly isOpen: (folder: string) => boolean; refuse: boolean; readonly opened: string[] } {
  const live = new Map<string, MoveEvents>()
  const watches = {
    refuse: false,
    opened: [] as string[],
    open: (real: string, events: MoveEvents) => {
      if (watches.refuse) throw new Error('D:\\share is on FAT32, not NTFS')
      if (live.has(real)) throw new Error(`${real} is watched twice`)
      live.set(real, events)
      watches.opened.push(real)
      return { check: () => undefined, close: () => void live.delete(real), cost: { lookups: 0, busyMs: 0, notes: 0, arrivals: 0, arrivalMs: 0 } }
    },
    // As the real watch: nothing is looked at (so nothing told) while the keeper says it does not want it.
    move: (folder: string, path: string) => {
      const events = live.get(folder)
      if (events !== undefined && events.wanted?.() !== false) events.moved(path)
    },
    arrive: (folder: string, path: string, protectedHere?: boolean) => {
      const events = live.get(folder)
      if (events !== undefined && events.wanted?.() !== false) events.arrived?.(path, protectedHere)
    },
    events: (folder: string) => live.get(folder),
    unknown: (folder: string) => live.get(folder)?.unknown("more changed in it at once than Windows' notes could hold"),
    fail: (folder: string) => {
      const events = live.get(folder)
      live.delete(folder)
      events?.failed('Windows error 5')
    },
    isOpen: (folder: string) => live.has(folder),
  }
  return watches
}

function keeper(backend: AclBackend, { scan, groupSid = GROUP, accountSids, lockStepMs, stopped, watches = fakeWatches(), ...extra }: { scan?: (folder: string) => Promise<ProjectScan>; groupSid?: string; accountSids?: readonly string[]; lockStepMs?: number; stopped?: () => boolean; watches?: ReturnType<typeof fakeWatches> } & Partial<Omit<WindowsProjectAccessOptions, 'backend' | 'ids' | 'stateDir' | 'log' | 'scan'>> = {}): { access: WindowsProjectAccess; stateDir: string; marker: (folder: string) => string | undefined; logs: string[]; watches: ReturnType<typeof fakeWatches> } {
  const stateDir = mkdtempSync(join(testFolder(), 'fbwa-'))
  cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
  const logs: string[] = []
  const access = new WindowsProjectAccess({
    watchMoves: watches.open,
    backend,
    ids: async () => ({ groupSid, personSid: PERSON, ...(accountSids === undefined ? {} : { accountSids }) }),
    stateDir,
    log: (line) => logs.push(line),
    realFolder: async (folder) => folder,
    scan: scan ?? (async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] })),
    ...(lockStepMs === undefined ? {} : { lockStepMs }),
    ...(stopped === undefined ? {} : { stopped }),
    ...extra,
  })
  // The markers' folder as the runner reads it: by the folder's SID, in win32 terms, which is one file name here.
  const marker = (folder: string): string | undefined => {
    const file = join(accessMarkersDir(stateDir), projectWriteSid(folder))
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }
  return { access, stateDir, marker, logs, watches }
}

/**
 * Make a file undeletable, as a runner's run file is while it runs: on Windows, held open by a child process with
 * FileShare.ReadWrite but not Delete (Node's own opens share deletion); elsewhere, its folder made read-only.
 * @returns what lets it go.
 */
async function holdUndeletable(file: string, folder: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    chmodSync(folder, 0o500)
    return async () => chmodSync(folder, 0o700)
  }
  const escaped = file.replace(/'/g, "''")
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f = [IO.File]::Open('${escaped}', 'Open', 'ReadWrite', 'ReadWrite'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()`], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  await new Promise<void>((resolve, reject) => {
    let said = ''
    child.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString()
      if (said.includes('held')) resolve()
    })
    child.once('exit', (code) => reject(new Error(`the holder ended (${String(code)}) before it held the file`)))
  })
  return async () => {
    const ended = new Promise((resolve) => child.once('exit', resolve))
    child.stdin.end('\n')
    await ended
  }
}

describe('WindowsProjectAccess', () => {
  it('marks a folder pending while it grants it, ready once done, and stale when its last session stops; the runner reads the same marker', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, stateDir, marker } = keeper(backend)
    await access.open()
    const started = access.started(PROJECT, 's1')
    await started
    const generation = /^ready ([0-9a-f]{32})\n$/.exec(marker(PROJECT) ?? '')?.[1] ?? ''
    expect(access.record.projects[0]?.generation).toBe(generation)
    expect(backend.state.get(PROJECT)).toContain(`(A;OICI;0x1301bf;;;${projectWriteSid(PROJECT, generation)})`)
    expect(backend.state.get(`${PROJECT}\\.git`)).toContain(`(D;OICI;0xd0156;;;${GROUP})`)
    // The runner (on Windows, as the person) reads the same file by the folder's own SID, and the generation in it.
    expect(readAccess(accessMarkersDir(stateDir), PROJECT, (file) => readFileSync(file.replaceAll('\\', '/').replace(/^.*\//, `${accessMarkersDir(stateDir)}/`), 'utf8'))).toEqual({ ready: generation })
    // A second session there: the folder stays ready while either runs, under the same generation.
    await access.started(PROJECT, 's2')
    await access.stopped(PROJECT, 's1')
    expect(marker(PROJECT)).toBe(`ready ${generation}\n`)
    await access.stopped(PROJECT, 's2')
    expect(marker(PROJECT)).toBe('stale\n')
    // A stop it never heard start of changes nothing.
    await access.stopped(PROJECT, 'unknown')
    expect(marker(PROJECT)).toBe('stale\n')
    const record = await readAccessRecord(accessRecordFile(stateDir))
    expect(record.projects).toMatchObject([{ folder: PROJECT, generation, ids: { groupSid: GROUP, personSid: PERSON, projectSid: projectWriteSid(PROJECT, generation) } }])
  })

  it('marks every recorded folder stale when it opens: anything may have changed while no supervisor ran', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, stateDir, marker } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^ready [0-9a-f]{32}\n$/)
    const again = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder })
    await again.open()
    expect(marker(PROJECT)).toBe('stale\n')
  })

  it('marks a folder failed, with why, when a protected path cannot be denied, and says so to doctor', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }, { failOn: `${PROJECT}\\.git` })
    const { access, marker } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^failed In C:\\Users\\you\\proj, Fieldbook could not protect .*\.git: Access is denied/)
    expect(access.findings()).toMatchObject([{ code: 'windows-access-incomplete', warning: true }])
    // The group cannot be found (setup undone): failed too.
    const none = keeper(memoryBackend({ [OTHER]: BEFORE }))
    const broken = new WindowsProjectAccess({ backend: memoryBackend({}), ids: async () => Promise.reject(new Error('no group')), stateDir: none.stateDir, log: () => undefined, realFolder: async (folder) => folder })
    await broken.open()
    await broken.started(OTHER, 's1')
    expect(none.marker(OTHER)).toMatch(/^failed Fieldbook could not give the sandbox's accounts what they need in C:\\Users\\you\\other \(the sandbox's group could not be found \(no group\)\)/)
    expect(broken.findings()).toMatchObject([{ code: 'windows-access-failed' }])
  })

  it('grants each folder once, and looks it through again at each start', async () => {
    let scans = 0
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [`${PROJECT}\\sub\\.git`]: BEFORE })
    const { access } = keeper(backend, {
      scan: async (folder) => {
        scans += 1
        return { paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }, ...(scans > 1 ? [{ path: `${folder}\\sub\\.git`, kind: 'git' as const, directory: true }] : [])], folders: 2, partial: false, unreadable: [] }
      },
    })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    expect(backend.state.get(`${PROJECT}\\sub\\.git`)).toBe(BEFORE)
    await access.started(PROJECT, 's1')
    expect(scans).toBe(2)
    expect(backend.state.get(`${PROJECT}\\sub\\.git`)).toContain(`(D;OICI;0xd0156;;;${GROUP})`)
    expect(access.record.projects[0]?.protected.map((entry) => entry.path)).toEqual([`${PROJECT}\\.git`, `${PROJECT}\\sub\\.git`])
  })

  it('gives the folders on the way to a project that the sandbox cannot reach their attributes and SYNCHRONIZE, recorded first, kept at Forget and taken back at uninstall', async () => {
    const home = 'C:\\Users\\you'
    const deep = `${home}\\fb\\tmp\\proj`
    const way = [home, `${home}\\fb`, `${home}\\fb\\tmp`]
    // C:\Users lets Users read it (as Windows has it): left alone.
    const users = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)`
    const backend = memoryBackend({ 'C:\\Users': users, [deep]: BEFORE, [`${deep}\\.git`]: BEFORE, [way[0]!]: BEFORE, [way[1]!]: BEFORE, [way[2]!]: BEFORE })
    const writes: string[] = []
    const watched: AclBackend = { ...backend, write: async (path, change) => { writes.push(path); await backend.write(path, change) } }
    const { access, marker, stateDir } = keeper(watched)
    await access.open()
    await access.started(deep, 's1')
    expect(marker(deep)).toMatch(/^ready [0-9a-f]{32}\n$/)
    expect(backend.state.get('C:\\Users')).toBe(users)
    for (const path of way) expect(backend.state.get(path)).toBe(`D:AI(A;;0x100080;;;${GROUP})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`)
    expect(access.record.reads.map((entry) => entry.path)).toEqual(way)
    expect((await readAccessRecord(accessRecordFile(stateDir))).reads.map((entry) => entry.path)).toEqual(way)
    // Again: nothing to give, nothing written, the record as it was.
    const before = writes.length
    await access.stopped(deep, 's1')
    await access.started(deep, 's2')
    expect(writes.slice(before).filter((path) => way.includes(path))).toEqual([])
    await access.stopped(deep, 's2')
    expect(await access.forget(deep)).toEqual([])
    for (const path of way) expect(backend.state.get(path)).toContain(`(A;;0x100080;;;${GROUP})`)
    const removed = await removeAllAccess(backend, access.record)
    expect(removed.failed).toEqual([])
    for (const path of [...way, deep, `${deep}\\.git`]) expect(backend.state.get(path)).toBe(BEFORE)
  })

  it('records the folders on the way before it writes them: a write that fails leaves them recorded, to take back', async () => {
    const home = 'C:\\Users\\you'
    const deep = `${home}\\src\\proj`
    const backend = memoryBackend({ 'C:\\Users': `D:(A;;0x1200a9;;;BU)`, [home]: BEFORE, [`${home}\\src`]: BEFORE, [deep]: BEFORE, [`${deep}\\.git`]: BEFORE }, { failOn: `${home}\\src` })
    const { access, stateDir } = keeper(backend)
    await access.open()
    await access.started(deep, 's1')
    const recorded = (await readAccessRecord(accessRecordFile(stateDir))).reads
    expect(recorded.find((entry) => entry.path === `${home}\\src`)?.added).toEqual([`(A;;0x100080;;;${GROUP})`])
  })

  it('leaves alone the folders on the way that are, or are in, another recorded project (its grant reaches them)', async () => {
    const outer = 'D:\\work'
    const inner = `${outer}\\a\\inner`
    const backend = memoryBackend({ [outer]: BEFORE, [`${outer}\\.git`]: BEFORE, [`${outer}\\a`]: BEFORE, [inner]: BEFORE, [`${inner}\\.git`]: BEFORE })
    const { access } = keeper(backend)
    await access.open()
    await access.started(outer, 's1')
    await access.started(inner, 's2')
    expect(backend.state.get(`${outer}\\a`)).toBe(BEFORE)
    expect(access.record.reads).toEqual([])
  })

  it("setup gives the folders on the way to each recorded project again, under the group's new SID", async () => {
    const home = 'C:\\Users\\you'
    const deep = `${home}\\src\\proj`
    const backend = memoryBackend({ 'C:\\Users': `D:(A;;0x1200a9;;;BU)`, [home]: BEFORE, [deep]: BEFORE, [`${deep}\\.git`]: BEFORE, [`${home}\\src`]: BEFORE })
    const { access } = keeper(backend)
    await access.open()
    await access.started(deep, 's1')
    await access.settled()
    const newGroup = 'S-1-5-21-1-2-3-2020'
    const again = await reapplyAccess(backend, access.record, { groupSid: newGroup, personSid: PERSON, home, readFolders: [], scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }) })
    expect(again.failed).toEqual([])
    expect(backend.state.get(`${home}\\src`)).toBe(`D:AI(A;;0x100080;;;${newGroup})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`)
    expect(backend.state.get(home)).toBe(`D:AI(A;;0x100080;;;${newGroup})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`)
  })

  it('reads and writes nothing on the way to a project on a share (a mapped drive, whose real path is \\\\server\\share)', async () => {
    const real = '\\\\server\\share\\a\\proj'
    const backend = memoryBackend({ [real]: BEFORE, [`${real}\\.git`]: BEFORE })
    const touched: string[] = []
    const watched: AclBackend = {
      ...backend,
      read: async (path) => (touched.push(path), backend.read(path)),
      write: async (path, change) => (touched.push(`write ${path}`), backend.write(path, change)),
    }
    const stateDir = mkdtempSync(join(testFolder(), 'fbwa-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    const access = new WindowsProjectAccess({ backend: watched, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => (folder === 'Z:\\a\\proj' ? real : folder), scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }) })
    await access.open()
    await access.started('Z:\\a\\proj', 's1')
    expect(touched.filter((path) => !path.replace(/^write /, '').toLowerCase().startsWith(real.toLowerCase()))).toEqual([])
    expect(access.record.reads).toEqual([])
    // Nor setup's grant again.
    touched.length = 0
    const again = await reapplyAccess(watched, access.record, { groupSid: 'S-1-5-21-1-2-3-2020', personSid: PERSON, home: 'C:\\Users\\you', readFolders: [], scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }) })
    expect(touched.filter((path) => !path.replace(/^write /, '').toLowerCase().startsWith(real.toLowerCase()))).toEqual([])
    expect(again.record.reads).toEqual([])
  })

  it('passes over a folder on the way that is a link now (a mount point, a junction): nothing written through it, nothing said', async () => {
    const home = 'C:\\Users\\you'
    const deep = `${home}\\mnt\\proj`
    const backend = memoryBackend({ 'C:\\Users': 'D:(A;;0x1200a9;;;BU)', [home]: BEFORE, [deep]: BEFORE, [`${deep}\\.git`]: BEFORE })
    const writes: string[] = []
    const linked: AclBackend = {
      ...backend,
      read: async (path) => {
        if (path === `${home}\\mnt`) throw Object.assign(new Error(`${path} is a link now`), { link: true })
        return backend.read(path)
      },
      write: async (path, change) => (writes.push(path), backend.write(path, change)),
    }
    const { access } = keeper(linked)
    await access.open()
    await access.started(deep, 's1')
    expect(writes).not.toContain(`${home}\\mnt`)
    expect(access.findings()).toEqual([])
    expect(access.record.reads.map((entry) => entry.path)).toEqual([home])
  })

  it('setup records the folders on the way before it writes them: a setup cut short leaves them recorded', async () => {
    const home = 'C:\\Users\\you'
    const deep = `${home}\\src\\proj`
    const backend = memoryBackend({ 'C:\\Users': 'D:(A;;0x1200a9;;;BU)', [home]: BEFORE, [`${home}\\src`]: BEFORE, [deep]: BEFORE, [`${deep}\\.git`]: BEFORE })
    const { access } = keeper(backend)
    await access.open()
    await access.started(deep, 's1')
    await access.settled()
    const newGroup = 'S-1-5-21-1-2-3-2020'
    const saved: string[][] = []
    // Killed at its first write (the stand-in throws out of the whole run there).
    const killed: AclBackend = { ...backend, write: async (path, change) => { if (change.dacl?.includes(newGroup) === true) throw new Error('killed'); await backend.write(path, change) } }
    await reapplyAccess(killed, access.record, { groupSid: newGroup, personSid: PERSON, home, readFolders: [], save: async (record) => void saved.push(record.reads.flatMap((entry) => entry.added.filter((text) => text.includes(newGroup)).map(() => entry.path))) })
    expect(saved[0]).toEqual([home, `${home}\\src`])
  })

  it('takes a forgotten folder back, its marker with it', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, marker } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    expect(await access.forget(PROJECT)).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    expect(backend.state.get(`${PROJECT}\\.git`)).toBe(BEFORE)
    expect(marker(PROJECT)).toBeUndefined()
    expect(access.record.projects).toEqual([])
  })
})

describe("the live tests' shorter timers (FIELDBOOK_WINDOWS_SHORTER_TIMERS)", () => {
  it('takes each timer shorter, down to its floor, and never longer than Fieldbook\'s own', () => {
    expect(SHORTER_TIMERS_VARIABLE).toBe('FIELDBOOK_WINDOWS_SHORTER_TIMERS')
    expect(shorterTimers('rotateEveryMs=20000,heldCheckMs=2000,retryMs=5000').timers).toEqual({ rotateEveryMs: 20_000, heldCheckMs: 2_000, retryMs: 5_000 })
    // Longer than Fieldbook's own: its own.
    const longer = shorterTimers(`rotateEveryMs=${String(ROTATE_EVERY_MS + 1)}, heldCheckMs=999999999 ,retryMs=${String(ROTATE_RETRY_MS * 10)}`)
    expect(longer.timers).toEqual({ rotateEveryMs: ROTATE_EVERY_MS, heldCheckMs: HELD_CHECK_MS, retryMs: ROTATE_RETRY_MS })
    expect(longer.notes.join('\n')).toMatch(/rotateEveryMs 120000 ms \(Fieldbook's own: 120000 ms; it is never made longer\)/)
    // Under the floor (0 included): the floor.
    const shorter = shorterTimers('rotateEveryMs=0,heldCheckMs=1,retryMs=1999')
    expect(shorter.timers).toEqual({ rotateEveryMs: SHORTER_TIMER_FLOORS.rotateEveryMs, heldCheckMs: SHORTER_TIMER_FLOORS.heldCheckMs, retryMs: SHORTER_TIMER_FLOORS.retryMs })
    expect(shorter.notes.join('\n')).toMatch(/rotateEveryMs 10000 ms \(Fieldbook's own: 120000 ms; never shorter than 10000 ms\)/)
    // Each floor is under, and each value at most, Fieldbook's own.
    for (const [key, floor] of Object.entries(SHORTER_TIMER_FLOORS)) expect(floor).toBeLessThan({ rotateEveryMs: ROTATE_EVERY_MS, heldCheckMs: HELD_CHECK_MS, retryMs: ROTATE_RETRY_MS, watchIdleMs: WATCH_IDLE_MS }[key] ?? 0)
  })

  it('passes over what it does not take, and says so; nothing for no value', () => {
    expect(shorterTimers(undefined)).toEqual({ timers: {}, notes: [] })
    expect(shorterTimers('  ')).toEqual({ timers: {}, notes: [] })
    const odd = shorterTimers('rotateEveryMs=-5,lockWaitMs=1,heldCheckMs=1e3,toString=1,__proto__=1,constructor=5,retryMs=2.5,rotateEveryMs=1000000000000,=,rotateEveryMs')
    expect(odd.timers).toEqual({})
    expect(odd.notes).toHaveLength(10)
    for (const note of odd.notes) expect(note).toMatch(/passed over/)
    // A later entry for the same timer is the one used, within the same bounds.
    expect(shorterTimers('rotateEveryMs=30000,rotateEveryMs=900000').timers).toEqual({ rotateEveryMs: ROTATE_EVERY_MS })
  })

  it('makes an idle folder get its second new generation for moves out on the shorter timer', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches } = keeper(backend, { ...shorterTimers('rotateEveryMs=20000').timers, now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.move(PROJECT, 'one.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    watches.move(PROJECT, 'two.txt')
    const one = access.record.projects[0]?.generation
    clock += 19_999
    await access.rotateIdle()
    expect(access.record.projects[0]?.generation).toBe(one)
    clock += 1
    await access.rotateIdle()
    expect(access.record.projects[0]?.generation).not.toBe(one)
    access.close()
  })
})

describe('generations of a folder (F-R3-SEC3-1)', () => {
  const sidOf = (generation: string | undefined): string => projectWriteSid(PROJECT, generation)
  const grantOf = (sid: string): string => `(A;OICI;0x1301bf;;;${sid})`

  /** A command of a generation, as its run file says it (the runner writes what it is into it). */
  const command = (generation: string | undefined, extra: Partial<RunningCommand> = {}): RunningCommand => ({ file: `${projectMarkerName(PROJECT)}.run-${String(generation)}-${Math.random().toString(16).slice(2)}`, generation, pid: 4242, created: '133000000000000000', session: 'old-session', command: 'npm run dev', at: 1, ...extra })

  it('gives a folder a new generation at its first session since the supervisor started, keeps it for later ones, and gives it the next once idle long enough, in one write, whatever runs: the old SID held on the folder while a command of it runs, and taken off once none does', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const writes: string[] = []
    const watched: AclBackend = { ...backend, write: async (path, change) => (writes.push(path), backend.write(path, change)) }
    let clock = 1_000_000
    let running: RunningCommand[] = []
    const notes = new WindowsCommandNotes()
    const { access, stateDir, marker, watches } = keeper(watched, { now: () => clock, runningCommands: async () => running, notes, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    expect(marker(PROJECT)).toBe(`ready ${String(one)}\n`)
    await access.stopped(PROJECT, 's1')
    // A later session (each prompt after an idle spell is one): the same generation, nothing carried down again.
    writes.length = 0
    await access.started(PROJECT, 's2')
    expect(access.record.projects[0]?.generation).toBe(one)
    expect(writes).not.toContain(PROJECT)
    await access.stopped(PROJECT, 's2')
    // Idle, nothing moved out: kept, however long.
    clock += ROTATE_EVERY_MS * 10
    await access.rotateIdle()
    expect(access.record.projects[0]?.generation).toBe(one)
    // Something moved out, and a command of the folder still runs (a background one): a new generation all the same
    // (F-R4-ROTATE-1), in one write; the old SID's entry stays on the folder for that command (held, recorded), and the
    // folder is stale again (no session). The panel is told of the command.
    watches.move(PROJECT, 'moved.txt')
    clock += MOVE_SETTLE_MS
    running = [command(one)]
    writes.length = 0
    await access.rotateIdle()
    const two = access.record.projects[0]?.generation
    expect(two).not.toBe(one)
    expect(marker(PROJECT)).toBe('stale\n')
    expect(writes.filter((path) => path === PROJECT)).toHaveLength(1)
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(two)))
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(one)))
    expect(access.record.projects[0]?.held).toEqual([{ generation: one, sid: sidOf(one), since: clock }])
    expect((await readAccessRecord(accessRecordFile(stateDir))).projects[0]?.held).toEqual([{ generation: one, sid: sidOf(one), since: clock }])
    expect(notes.older).toEqual([{ folder: PROJECT, commands: [expect.objectContaining({ command: 'npm run dev', session: 'old-session', pid: 4242 })], generations: 1 }])
    // The next session's commands have the new generation alone.
    await access.started(PROJECT, 's3')
    expect(marker(PROJECT)).toBe(`ready ${String(two)}\n`)
    // Taken off at a session's start once no command of it runs (no rotation then).
    running = []
    await access.stopped(PROJECT, 's3')
    await access.started(PROJECT, 's4')
    expect(access.record.projects[0]?.generation).toBe(two)
    expect(backend.state.get(PROJECT)).not.toContain(sidOf(one))
    expect(access.record.projects[0]?.held).toBeUndefined()
    expect(access.record.projects[0]?.root.some((text) => text.includes(sidOf(one)))).toBe(false)
    expect(access.record.projects[0]?.earlierSids).toEqual([sidOf(one)])
    expect(notes.older).toEqual([])
    await access.stopped(PROJECT, 's4')
    // Not again before ROTATE_EVERY_MS more.
    await access.rotateIdle()
    expect(access.record.projects[0]?.generation).toBe(two)
    // Another supervisor: its first session there gives a new one, a command of the last one running or not.
    const next = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => [command(two)], heldCheckMs: 60_000_000 })
    await next.open()
    await next.started(PROJECT, 's5')
    const three = next.record.projects[0]?.generation
    expect(three).not.toBe(two)
    expect(marker(PROJECT)).toBe(`ready ${String(three)}\n`)
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(two)))
    expect(next.record.projects[0]?.held?.map((entry) => entry.generation)).toEqual([two])
    next.close()
    // Uninstall takes back every one, held ones too.
    expect((await removeAllAccess(backend, next.record)).failed).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
  })

  it('takes a held generation off on its timer once its command has ended, in an idle folder only, and from a record read at open', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const notes = new WindowsCommandNotes()
    const { access, stateDir } = keeper(backend, { rotateEveryMs: 60_000_000, heldCheckMs: 20, runningCommands: async () => running, notes })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    // Its next generation begins with a command of this one running (the next supervisor's first session would).
    running = [command(one)]
    const two = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 20, notes })
    await two.open()
    await two.started(PROJECT, 's2')
    expect(two.record.projects[0]?.held?.map((entry) => entry.generation)).toEqual([one])
    // While a session runs there, kept (its start takes them off, or its end's idle timer).
    running = []
    await new Promise((resolve) => setTimeout(resolve, 100))
    await two.settled()
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(one)))
    await two.stopped(PROJECT, 's2')
    await new Promise((resolve) => setTimeout(resolve, 100))
    await two.settled()
    expect(backend.state.get(PROJECT)).not.toContain(sidOf(one))
    expect(two.record.projects[0]?.held).toBeUndefined()
    two.close()
    access.close()
    // A third supervisor, reading a record with a held generation whose command ended while none ran: taken off at open.
    running = [command(two.record.projects[0]?.generation)]
    const third = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 20 })
    await third.open()
    await third.started(PROJECT, 's3')
    const held = third.record.projects[0]?.held?.[0]?.sid
    expect(held).toMatch(/^S-1-4-/)
    await third.stopped(PROJECT, 's3')
    third.close()
    running = []
    const fourth = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 20 })
    await fourth.open()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await fourth.settled()
    fourth.close()
    expect(backend.state.get(PROJECT)).not.toContain(String(held))
    expect((await readAccessRecord(accessRecordFile(stateDir))).projects[0]?.held).toBeUndefined()
  })

  it('gives an idle folder its next generation on a timer, and none once the supervisor stops', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, watches } = keeper(backend, { moveSettleMs: 30, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    watches.move(PROJECT, 'moved.txt')
    await new Promise((resolve) => setTimeout(resolve, 150))
    await access.settled()
    const two = access.record.projects[0]?.generation
    expect(two).not.toBe(one)
    await access.started(PROJECT, 's2')
    watches.move(PROJECT, 'moved-again.txt')
    access.close()
    await access.stopped(PROJECT, 's2')
    await new Promise((resolve) => setTimeout(resolve, 150))
    await access.settled()
    expect(access.record.projects[0]?.generation).toBe(two)
  })

  it("records a new generation's SID, and the one it holds, before writing it: one cut short is taken back at uninstall; the next session finishes it with a newer one, never giving the one before back, while a command from before runs (holding it)", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let refuse = false
    const flaky: AclBackend = { ...backend, write: async (path, change) => (refuse && path === PROJECT ? Promise.reject(new Error('the supervisor was stopped')) : backend.write(path, change)) }
    let clock = 1_000_000
    let running: RunningCommand[] = []
    const { access, stateDir, marker, watches } = keeper(flaky, { now: () => clock, runningCommands: async () => running, retryMs: 60_000_000, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    refuse = true
    running = [command(one)]
    watches.move(PROJECT, 'moved.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(marker(PROJECT)).toMatch(/^failed /)
    const kept = await readAccessRecord(accessRecordFile(stateDir))
    const pending = kept.projects[0]?.pendingProjectSid
    expect(pending).toMatch(/^S-1-4-/)
    expect(pending).not.toBe(sidOf(one))
    // Its entry recorded as Fieldbook's, with the old one's, and the old one recorded as held, before anything was written.
    expect(kept.projects[0]?.root).toEqual(expect.arrayContaining([grantOf(sidOf(one)), grantOf(String(pending))]))
    expect(kept.projects[0]?.held?.map((entry) => entry.sid)).toEqual([sidOf(one)])
    // The write went through after all (cut short after Windows wrote it): uninstall takes both back.
    await backend.write(PROJECT, { dacl: (backend.state.get(PROJECT) ?? '').replace(/^D:AI/, `D:AI${grantOf(String(pending))}`).replace(/S:.*$/, '') })
    const copy = new Map(backend.state)
    expect((await removeAllAccess(backend, kept)).failed).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    for (const [path, text] of copy) backend.state.set(path, text)
    // A later session (not the first since the supervisor started), with the command from before still running: it
    // finishes the generation with a newer one, holding the command's; the unfinished one is gone.
    refuse = false
    await access.started(PROJECT, 's2')
    const three = access.record.projects[0]?.generation
    expect(three).not.toBe(one)
    expect(marker(PROJECT)).toBe(`ready ${String(three)}\n`)
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(one)))
    expect(backend.state.get(PROJECT)).not.toContain(String(pending))
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(three)))
    expect(access.record.projects[0]?.pendingProjectSid).toBeUndefined()
    expect(access.record.projects[0]?.held?.map((entry) => entry.sid)).toEqual([sidOf(one)])
    // Its command ended: the next session takes its entry off.
    running = []
    await access.stopped(PROJECT, 's2')
    await access.started(PROJECT, 's3')
    expect(backend.state.get(PROJECT)).not.toContain(sidOf(one))
    expect(access.record.projects[0]?.generation).toBe(three)
  })

  it('holds what cannot be told: where the run files cannot be read, every generation is held', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: readonly RunningCommand[] | 'unknown' = []
    const { access } = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    running = 'unknown'
    const next = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await writeAccessRecord(accessRecordFile(next.stateDir), access.record)
    await next.access.open()
    await next.access.started(PROJECT, 's2')
    expect(next.access.record.projects[0]?.held?.map((entry) => entry.generation)).toEqual([one])
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(one)))
    // Still not told at the next session: kept.
    await next.access.stopped(PROJECT, 's2')
    await next.access.started(PROJECT, 's3')
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(one)))
    next.access.close()
  })

  it('Forget takes back a held generation with the rest, while its command still runs', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const { access, stateDir } = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    running = [command(one)]
    const next = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await next.open()
    await next.started(PROJECT, 's2')
    expect(next.record.projects[0]?.held?.length).toBe(1)
    await next.stopped(PROJECT, 's2')
    // As after more than 64 generations since: the held SID is no longer among the earlier SIDs the record keeps, and
    // (a record from a write cut short) not among its root's entries either: only `held` names it.
    const heldSid = String(next.record.projects[0]?.held?.[0]?.sid)
    const project = next.record.projects[0]
    if (project === undefined) throw new Error('no record')
    await writeAccessRecord(accessRecordFile(stateDir), { ...next.record, projects: [{ ...project, earlierSids: Array.from({ length: 64 }, (_, at) => `S-1-4-${String(at + 1)}-1-2`), root: project.root.filter((text) => !text.includes(heldSid)) }] })
    next.close()
    const third = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await third.open()
    expect(backend.state.get(PROJECT)).toContain(heldSid)
    expect(await third.forget(PROJECT)).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    third.close()
  })

  it('says to the panel which commands of earlier generations run, and Stop ends those (by process ID and creation time), never one of the present generation', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const ended: RunningCommand[] = []
    const notes = new WindowsCommandNotes()
    const { access, stateDir, logs } = keeper(backend, { runningCommands: async () => running, notes, heldCheckMs: 60_000_000, stopCommand: async (each) => {
      ended.push(each)
      running = running.filter((other) => other.file !== each.file)
      return 'stopped'
    } })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    const old = command(one, { command: 'npm run dev' })
    running = [old]
    const next = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: (line) => logs.push(line), realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, notes, heldCheckMs: 60_000_000, stopCommand: async (each) => {
      ended.push(each)
      running = running.filter((other) => other.file !== each.file)
      return 'stopped'
    } })
    await next.open()
    await next.started(PROJECT, 's2')
    const two = next.record.projects[0]?.generation
    const present = command(two, { command: 'npm test' })
    running = [old, present]
    await next.checkHeld()
    expect(notes.older).toEqual([{ folder: PROJECT, commands: [expect.objectContaining({ id: old.file, command: 'npm run dev' })], generations: 1 }])
    const outcome = await next.stopOlder(PROJECT)
    expect(outcome.stopped.map((each) => each.id)).toEqual([old.file])
    expect(ended).toEqual([old])
    expect(running).toEqual([present])
    expect(notes.older).toEqual([])
    // Stop is not the setting: nothing is said beyond the note going.
    expect(notes.stopped).toEqual([])
    expect(logs.some((line) => line.includes("1 command from before the folder's permissions were renewed stopped (npm run dev)"))).toBe(true)
    next.close()
    access.close()
  })

  it('the setting off: a new session in the folder stops nothing', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const ended: RunningCommand[] = []
    const { access } = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000, stopOlderOnNewSession: async () => false, stopCommand: async (each) => (ended.push(each), 'stopped') })
    await access.open()
    await access.started(PROJECT, 'old-session')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 'old-session')
    running = [command(one)]
    await access.started(PROJECT, 'new-session')
    expect(ended).toEqual([])
    expect(access.record.projects[0]?.generation).toBe(one)
    access.close()
  })

  it("the setting on: a session new to the folder renews it and stops the commands of earlier generations, but a running turn's, an unknown session's and its own; a later turn stops nothing; the panel says what was stopped", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const ended: string[] = []
    const notes = new WindowsCommandNotes()
    const { access, stateDir, logs, marker } = keeper(backend, { runningCommands: async () => running, notes, heldCheckMs: 60_000_000, stopOlderOnNewSession: async () => true, stopCommand: async (each) => {
      ended.push(String(each.session))
      running = running.filter((other) => other.file !== each.file)
      return 'stopped'
    } })
    await access.open()
    // Three sessions there before; `busy` is in a running turn (in another folder too: a turn is a turn).
    for (const id of ['old-session', 'busy', 'mine']) {
      await access.started(PROJECT, id)
      await access.stopped(PROJECT, id)
    }
    const one = access.record.projects[0]?.generation
    await access.started(OTHER, 'busy')
    // Commands of this generation, left running: by an idle session, by the busy one, by one dsh did not name.
    running = [command(one, { session: 'old-session', command: 'npm run dev' }), command(one, { session: 'busy' }), command(one, { session: undefined })]
    // A later turn of a session seen before: nothing stopped, nothing renewed.
    await access.started(PROJECT, 'mine')
    expect(ended).toEqual([])
    expect(access.record.projects[0]?.generation).toBe(one)
    await access.stopped(PROJECT, 'mine')
    // A new session (a subagent of it counts as it): renewed, so that they are of an earlier generation, and the idle
    // session's stopped; the busy session's and the unnamed one's left, held.
    const began = Date.now()
    await access.started(PROJECT, 'fresh')
    const two = access.record.projects[0]?.generation
    expect(two).not.toBe(one)
    expect(ended).toEqual(['old-session'])
    // Its commands run at once: the folder is ready under the new generation once its start is done (no wait for the
    // stopped command's run file inside the folder's queue).
    expect(marker(PROJECT)).toBe(`ready ${String(two)}\n`)
    expect(Date.now() - began).toBeLessThan(2000)
    expect(access.record.projects[0]?.held?.map((entry) => entry.generation)).toEqual([one])
    expect(notes.stopped).toEqual([expect.objectContaining({ folder: PROJECT, commands: [expect.objectContaining({ command: 'npm run dev', session: 'old-session' })] })])
    expect(logs.some((line) => line.includes("a new session began, so 1 command from before the folder's permissions were renewed stopped (npm run dev)"))).toBe(true)
    await access.started(PROJECT, 'fresh-child', { root: 'fresh' })
    expect(ended).toEqual(['old-session'])
    // The person read it: gone in every window.
    expect(notes.dismiss(notes.stopped[0]?.id ?? '')).toBe(true)
    expect(notes.stopped).toEqual([])
    // Seen sessions are kept across supervisors: a later turn of `fresh` after a restart is not a new session.
    access.close()
    const again = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000, stopOlderOnNewSession: async () => true, stopCommand: async (each) => (ended.push(String(each.session)), 'stopped') })
    writeFileSync(join(again.stateDir, 'windows-sessions.json'), readFileSync(join(stateDir, 'windows-sessions.json')))
    await writeAccessRecord(accessRecordFile(again.stateDir), access.record)
    await again.access.open()
    await again.access.started(PROJECT, 'fresh')
    expect(ended).toEqual(['old-session'])
    again.access.close()
  })

  it("over 1,000 of others' things to rewrite at a new generation: said (commands still run), the folder ready, and still said at the next sessions", async () => {
    const objects = Array.from({ length: 1001 }, (_, at) => `${PROJECT}\\f${String(at)}`)
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, ...Object.fromEntries(objects.map((path) => [path, 'D:AI(A;OICI;FA;;;WD)'])) })
    const { access, marker } = keeper(backend, { objects: async () => objects, linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }), runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^ready /)
    expect(access.findings()).toMatchObject([{ code: 'windows-access-incomplete', warning: true }])
    expect(access.findings()[0]?.message).toMatch(/more than 1000 files or folders .* The agent's commands still run here/)
    await access.stopped(PROJECT, 's1')
    await access.started(PROJECT, 's2')
    expect(marker(PROJECT)).toMatch(/^ready /)
    expect(access.findings()).toMatchObject([{ code: 'windows-access-incomplete' }])
    access.close()
  })

  it("Stop ends only the commands the note showed (one started since is left), and does not count one already gone as stopped", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const ended: string[] = []
    const { access } = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000, stopCommand: async (each) => {
      ended.push(each.file)
      running = running.filter((other) => other.file !== each.file)
      return each.command === 'gone' ? 'gone' : 'stopped'
    } })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    const shown = command(one)
    const later = command(one, { command: 'npm test' })
    running = [shown, later]
    expect((await access.stopOlder(PROJECT, [shown.file])).stopped).toEqual([])
    // (The folder's own generation: nothing of it is stopped.)
    expect(ended).toEqual([])
    const next = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000, stopCommand: async (each) => {
      ended.push(each.file)
      running = running.filter((other) => other.file !== each.file)
      return each.command === 'gone' ? 'gone' : 'stopped'
    } })
    await writeAccessRecord(accessRecordFile(next.stateDir), access.record)
    await next.access.open()
    await next.access.started(PROJECT, 's2')
    await next.access.stopped(PROJECT, 's2')
    const outcome = await next.access.stopOlder(PROJECT, [shown.file])
    expect(ended).toEqual([shown.file])
    expect(outcome.stopped.map((each) => each.id)).toEqual([shown.file])
    expect(running).toEqual([later])
    const gone = command(one, { command: 'gone' })
    running = [gone]
    expect((await next.access.stopOlder(PROJECT)).stopped).toEqual([])
    access.close()
    next.access.close()
  })

  it('a timer never grants anew a folder another process took out of the record meanwhile (Forget, uninstall)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    let running: RunningCommand[] = []
    const { access, stateDir, logs, watches } = keeper(backend, { now: () => clock, runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    running = [command(one)]
    watches.move(PROJECT, 'moved.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(access.record.projects[0]?.held).toHaveLength(1)
    // Another process takes it all back and out of the record.
    await removeAllAccess(backend, access.record)
    await writeAccessRecord(accessRecordFile(stateDir), { v: 1, projects: [], reads: [] })
    running = []
    await access.checkHeld()
    watches.move(PROJECT, 'moved-again.txt')
    clock += ROTATE_EVERY_MS
    await access.rotateIdle()
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    expect((await readAccessRecord(accessRecordFile(stateDir))).projects).toEqual([])
    expect(logs.some((line) => line.includes('no longer recorded'))).toBe(true)
    access.close()
  })

  it(`holds at most ${String(MAX_HELD)} earlier generations: past that the oldest one's entry goes (said), and the folder still gets its new generation`, async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const running: RunningCommand[] = []
    const notes = new WindowsCommandNotes()
    const { access, logs, watches } = keeper(backend, { now: () => clock, runningCommands: async () => running, heldCheckMs: 60_000_000, notes })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    const generations: string[] = [String(access.record.projects[0]?.generation)]
    for (let at = 0; at <= MAX_HELD; at += 1) {
      running.push(command(generations.at(-1)))
      // Idle all along: one renewal for each move out its watch tells of (backing off).
      watches.move(PROJECT, `moved-${String(at)}.txt`)
      clock += ROTATE_EVERY_MS * IDLE_BACKOFF_MOST
      await access.rotateIdle()
      generations.push(String(access.record.projects[0]?.generation))
    }
    expect(new Set(generations).size).toBe(MAX_HELD + 2)
    expect(access.record.projects[0]?.held).toHaveLength(MAX_HELD)
    expect(backend.state.get(PROJECT)).not.toContain(sidOf(generations[0]))
    expect(backend.state.get(PROJECT)).toContain(sidOf(generations[1]))
    expect(logs.some((line) => line.includes(`more than ${String(MAX_HELD)} earlier generations held, so the oldest one's entry`))).toBe(true)
    expect(notes.older[0]?.generations).toBe(MAX_HELD)
    access.close()
  })

  it("a refused release keeps the held generation recorded (Forget still takes it back), is said on its own (the folder not failed), and is tried again less and less often", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let refuse = false
    let attempts = 0
    const flaky: AclBackend = { ...backend, write: async (path, change) => {
      if (refuse && path === PROJECT) {
        attempts += 1
        throw new Error('Access is denied')
      }
      return backend.write(path, change)
    } }
    let running: RunningCommand[] = []
    const { access, stateDir, marker } = keeper(flaky, { runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = access.record.projects[0]?.generation
    await access.stopped(PROJECT, 's1')
    running = [command(one)]
    const next = new WindowsProjectAccess({ backend: flaky, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async () => ({ paths: [], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 20, rotateEveryMs: 60_000_000 })
    await next.open()
    await next.started(PROJECT, 's2')
    await next.stopped(PROJECT, 's2')
    running = []
    refuse = true
    await new Promise((resolve) => setTimeout(resolve, 400))
    await next.settled()
    // Doubling from 20 ms: a handful of tries in 400 ms, not twenty.
    expect(attempts).toBeGreaterThan(0)
    expect(attempts).toBeLessThanOrEqual(6)
    expect((await readAccessRecord(accessRecordFile(stateDir))).projects[0]?.held?.map((entry) => entry.generation)).toEqual([one])
    expect(marker(PROJECT)).toBe('stale\n')
    expect(next.findings()).toEqual([expect.objectContaining({ code: 'windows-access-incomplete', message: expect.stringMatching(/could not take an earlier generation of .* off the folder/) })])
    next.close()
    refuse = false
    expect((await removeAllAccess(backend, await readAccessRecord(accessRecordFile(stateDir)))).failed).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    access.close()
  })

  it("the setting never stops a command of a session in Full access whose turn runs, nor renews its folder from under it", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const ended: string[] = []
    const { access } = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000, stopOlderOnNewSession: async () => true, stopCommand: async (each) => (ended.push(String(each.session)), 'stopped') })
    await access.open()
    await access.started(PROJECT, 'full')
    await access.stopped(PROJECT, 'full')
    const one = access.record.projects[0]?.generation
    // Its turn now runs in Full access; a command it left running from before.
    await access.unsandboxedStarted(PROJECT, 'full')
    running = [command(one, { session: 'full' })]
    await access.started(PROJECT, 'fresh')
    expect(ended).toEqual([])
    expect(access.record.projects[0]?.generation).toBe(one)
    // One of an earlier generation already, its session's turn running in Full access: not stopped either.
    running = [command('f'.repeat(32), { session: 'full' })]
    await access.started(PROJECT, 'fresh-too')
    expect(ended).toEqual([])
    await access.stopped(PROJECT, 'fresh-too')
    running = [command(one, { session: 'full' })]
    // Its turn over: the next new session renews the folder and stops it.
    await access.stopped(PROJECT, 'full')
    await access.stopped(PROJECT, 'fresh')
    await access.started(PROJECT, 'fresher')
    expect(ended).toEqual(['full'])
    access.close()
  })

  it('a session whose start failed is still new at its next turn (seen only once it went through)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    let partial = false
    const ended: string[] = []
    const { access, marker } = keeper(backend, { scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 60_000_000, stopOlderOnNewSession: async () => true, stopCommand: async (each) => (ended.push(String(each.session)), 'stopped') })
    await access.open()
    await access.started(PROJECT, 'old-session')
    await access.stopped(PROJECT, 'old-session')
    running = [command(access.record.projects[0]?.generation)]
    partial = true
    await access.started(PROJECT, 'fresh')
    expect(marker(PROJECT)).toMatch(/^failed /)
    expect(ended).toEqual([])
    await access.stopped(PROJECT, 'fresh')
    partial = false
    await access.started(PROJECT, 'fresh')
    expect(ended).toEqual(['old-session'])
    access.close()
  })

  it("knows a subagent's session by its root across supervisors: the setting never stops a command of a session whose root runs a turn", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [OTHER]: BEFORE, [`${OTHER}\\.git`]: BEFORE })
    let running: RunningCommand[] = []
    const ended: string[] = []
    const first = keeper(backend, { runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await first.access.open()
    await first.access.started(PROJECT, 'child', { root: 'parent' })
    await first.access.stopped(PROJECT, 'child')
    const one = first.access.record.projects[0]?.generation
    first.access.close()
    // Another supervisor, with the same state folder: the parent's turn runs (in another folder); the subagent's command
    // from before still runs here; a new session begins here.
    const second = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON }), stateDir: first.stateDir, log: () => undefined, realFolder: async (folder) => folder, scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }), runningCommands: async () => running, heldCheckMs: 60_000_000, stopOlderOnNewSession: async () => true, stopCommand: async (each) => (ended.push(String(each.session)), 'stopped') })
    await second.open()
    await second.started(OTHER, 'parent')
    running = [command(one, { session: 'child' })]
    await second.started(PROJECT, 'fresh')
    expect(ended).toEqual([])
    second.close()
  })

  it('takes a forgotten folder out of the record of sessions seen', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, stateDir } = keeper(backend, { runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    const seen = (): Record<string, unknown> => (JSON.parse(readFileSync(join(stateDir, 'windows-sessions.json'), 'utf8')) as { folders: Record<string, unknown> }).folders
    expect(Object.keys(seen())).toEqual([projectMarkerName(PROJECT)])
    expect(await access.forget(PROJECT)).toEqual([])
    expect(seen()).toEqual({})
    access.close()
  })

  it('reads what each run file says of its command, and takes one that can be deleted for left over', async () => {
    const dir = mkdtempSync(join(testFolder(), 'run-says-'))
    const held = join(dir, 'held')
    cleanup.push(() => {
      if (process.platform !== 'win32') chmodSync(held, 0o700)
      rmSync(dir, { recursive: true, force: true })
    })
    mkdirSync(held)
    const generation = 'c'.repeat(32)
    const name = `${projectMarkerName(PROJECT)}.run-${generation}-abc`
    writeFileSync(join(held, name), runFileText({ pid: 77, created: '133', session: 's-1', command: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-Command', 'npm run dev'], at: 5 }))
    // Not to be deleted: on Windows, held open by another process that shares no deletion (as the runner holds it);
    // elsewhere, its folder read-only.
    const release = await holdUndeletable(join(held, name), held)
    try {
      expect(await runningCommands(held, PROJECT)).toEqual([{ file: name, generation, pid: 77, created: '133', session: 's-1', command: 'npm run dev', at: 5 }])
    } finally {
      await release()
    }
    expect(await runningCommands(held, PROJECT)).toEqual([])
    expect(readdirSync(held)).toEqual([])
  })

  it('records what a folder under one that passes writes in was before its first write, so that a grant cut short puts it back (T2)', async () => {
    const under = `D:AI(A;OICIIOID;GA;;;CO)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`
    const backend = memoryBackend({ [PROJECT]: under, [`${PROJECT}\\.git`]: BEFORE }, { failOn: PROJECT })
    const { access, stateDir, marker } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^failed /)
    const kept = await readAccessRecord(accessRecordFile(stateDir))
    expect(kept.projects[0]?.rootBefore).toBe(under)
    // Granted after all: what it was goes back at uninstall.
    const fine = memoryBackend({ [PROJECT]: under, [`${PROJECT}\\.git`]: BEFORE })
    const { access: again } = keeper(fine)
    await again.open()
    await again.started(PROJECT, 's1')
    expect(fine.state.get(PROJECT)).toMatch(/^D:PAI/)
    expect(fine.state.get(PROJECT)).toContain(`(A;OICIIO;GA;;;${PERSON})`)
    expect(fine.state.get(PROJECT)).not.toContain(';CO)')
    expect(again.record.projects[0]?.rootBefore).toBe(under)
    expect((await removeAllAccess(fine, again.record)).failed).toEqual([])
    expect(fine.state.get(PROJECT)).toBe('D:AI')
  })

  it("gives a record from before generations one at the next start, its folder-only SID's entry taken off", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, stateDir, marker } = keeper(backend)
    const old = projectWriteSid(PROJECT)
    await backend.write(PROJECT, { dacl: `D:AI${grantOf(old)}${BEFORE.slice(4)}` })
    await writeAccessRecord(accessRecordFile(stateDir), { v: 1, projects: [{ folder: PROJECT, real: PROJECT, ids: { groupSid: GROUP, personSid: PERSON, projectSid: old }, root: [grantOf(old)], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }], reads: [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const generation = access.record.projects[0]?.generation
    expect(generation).toMatch(/^[0-9a-f]{32}$/)
    expect(marker(PROJECT)).toBe(`ready ${String(generation)}\n`)
    expect(backend.state.get(PROJECT)).not.toContain(old)
    expect(backend.state.get(PROJECT)).toContain(grantOf(sidOf(generation)))
    expect(newGeneration()).not.toBe(generation)
  })
})

describe('what leaves a folder and what comes into it: moved out, deleted, moved in (move-watch.ts)', () => {
  const ROOT = 'C:\\Users\\you\\proj'
  const NOW = 1_800_000_000_000
  const filetime = (ms: number): bigint => (BigInt(ms) + 11_644_473_600_000n) * 10_000n
  const change = (action: number, fileId: number, name: string, createdMs?: number): NameChange => ({ action, fileId: BigInt(fileId), name, ...(createdMs === undefined ? {} : { created: filetime(createdMs) }) })
  const classify = (changes: readonly NameChange[], found: Record<number, Existence>, { budget = { left: 100 }, arrival }: { budget?: { left: number }; arrival?: (fileId: bigint, name: string) => Arrival } = {}) => classifyChanges(changes, { exists: (id) => found[Number(id)] ?? { state: 'gone' }, inside: (path) => insideFolder(ROOT, path), budget, arrival })

  it('a deleted file or folder (its ID found nowhere) is nothing; one still on the volume outside the folder is moved out', () => {
    expect(classify([change(FILE_ACTION.removed, 1, 'gone.txt'), change(FILE_ACTION.removed, 2, 'dir\\gone')], {}).moved).toEqual([])
    expect(classify([change(FILE_ACTION.removed, 3, 'secret.txt')], { 3: { state: 'names', names: ['C:\\Users\\you\\outside\\secret.txt'] } }).moved).toEqual(['secret.txt'])
    expect(classify([change(FILE_ACTION.renamedOld, 4, 'src')], { 4: { state: 'names', names: ['C:\\Users\\you\\elsewhere\\src'] } }).moved).toEqual(['src'])
  })

  it('a rename or a move inside the folder is nothing: every object that left is looked for, and found with its every name inside', () => {
    const outcome = classify([change(FILE_ACTION.renamedOld, 5, 'a.txt'), change(FILE_ACTION.renamedNew, 5, 'b.txt'), change(FILE_ACTION.removed, 6, 'x\\c.txt'), change(FILE_ACTION.added, 6, 'y\\c.txt')], { 5: { state: 'names', names: [`${ROOT}\\b.txt`] }, 6: { state: 'names', names: [`${ROOT}\\y\\c.txt`] } })
    expect(outcome).toEqual({ moved: [], arrived: [], lookups: 2 })
    expect(classify([change(FILE_ACTION.added, 8, 'came.txt'), change(FILE_ACTION.removed, 8, 'came.txt')], { 8: { state: 'names', names: ['D:\\other\\came.txt'] } }).moved).toEqual(['came.txt'])
  })

  it("a name added for the object in the same batch never cancels it leaving (a command's hard link or rename as the person moves it out)", () => {
    // The person moves secret.txt out; a command renames its hard link .hl to it in the folder at the same moment.
    const batch = [change(FILE_ACTION.removed, 20, 'secret.txt'), change(FILE_ACTION.renamedOld, 20, '.hl'), change(FILE_ACTION.renamedNew, 20, '.hl2')]
    expect(classify(batch, { 20: { state: 'names', names: [`${ROOT}\\.hl2`, 'C:\\Users\\you\\outside\\secret.txt'] } }).moved).toEqual(['.hl'])
    expect(classify([change(FILE_ACTION.removed, 21, 'secret.txt'), change(FILE_ACTION.added, 21, 'sub\\.git\\x')], { 21: { state: 'names', names: [`${ROOT}\\sub\\.git\\x`, 'C:\\Users\\you\\outside\\secret.txt'] } }).moved).toEqual(['secret.txt'])
  })

  it("an editor's save (write a temporary file, rename it over the file) is nothing: the old file is deleted, the new one is in the folder", () => {
    const save = [change(FILE_ACTION.added, 10, 'main.ts.tmp', NOW), change(FILE_ACTION.removed, 9, 'main.ts'), change(FILE_ACTION.renamedOld, 10, 'main.ts.tmp'), change(FILE_ACTION.renamedNew, 10, 'main.ts', NOW)]
    // The temporary file came first (a new file: looked at, and it inherits), then was renamed: nothing.
    expect(classify(save, { 10: { state: 'names', names: [`${ROOT}\\main.ts`] } }, { arrival: () => 'inherits' })).toEqual({ moved: [], arrived: [], lookups: 3 })
  })

  it("a hard link's name removed: nothing while every name it has left is in the folder; moved out where one is outside, or its names cannot all be read", () => {
    expect(classify([change(FILE_ACTION.removed, 11, 'link-a')], { 11: { state: 'names', names: [`${ROOT}\\link-b`] } }).moved).toEqual([])
    expect(classify([change(FILE_ACTION.removed, 12, 'link-a')], { 12: { state: 'names', names: [`${ROOT}\\link-b`, 'C:\\Users\\you\\store\\x'] } }).moved).toEqual(['link-a'])
    expect(classify([change(FILE_ACTION.removed, 13, 'link-a')], { 13: { state: 'names', names: [] } }).moved).toEqual(['link-a'])
    expect(classify([change(FILE_ACTION.removed, 13, 'link-a')], { 13: { state: 'unknown', why: '2 of its 3 names read' } }).moved).toEqual(['link-a'])
  })

  it('what cannot be told (refused, deleted but still held open) counts as moved out; more than the budget at once is unknown, none looked for', () => {
    expect(classify([change(FILE_ACTION.removed, 14, 'held.txt')], { 14: { state: 'unknown', why: 'Windows error 5' } }).moved).toEqual(['held.txt'])
    // A lookup that throws (a Windows call failing in a way not foreseen) is that too, never an error out of the batch.
    const throwing = classifyChanges([change(FILE_ACTION.removed, 15, 'odd.txt'), change(FILE_ACTION.added, 16, 'odd-in.txt', NOW)], { exists: () => { throw new Error('koffi: bad handle') }, inside: () => true, budget: { left: 100 }, arrival: () => { throw new Error('koffi: bad handle') } })
    expect(throwing).toEqual({ moved: ['odd.txt'], movedWhy: ['koffi: bad handle'], arrived: ['odd-in.txt'], lookups: 2 })
    const budget = { left: 2 }
    const lookups: bigint[] = []
    const many = classifyChanges([1, 2, 3].map((id) => change(FILE_ACTION.removed, 100 + id, `f${String(id)}`)), { exists: (id) => (lookups.push(id), { state: 'gone' }), inside: () => true, budget })
    expect(many.unknown).toMatch(/3 names left or came into the folder at once/)
    expect(lookups).toEqual([])
    expect(budget.left).toBe(0)
    expect(LOOKUPS_PER_MINUTE).toBeGreaterThanOrEqual(100_000)
    expect(insideFolder('C:\\a\\b', '\\\\?\\C:\\A\\B\\c')).toBe(true)
    expect(insideFolder('C:\\a\\b', 'C:\\a\\bc')).toBe(false)
  })

  it('with relook, one refused for a reason that may pass (a delete pending) or with no name left (deleted, still held open) waits to be looked for again, not decided; any other that cannot be told is moved out at once', () => {
    const exists = (found: Record<number, Existence>) => (id: bigint): Existence => found[Number(id)] ?? { state: 'gone' }
    const found: Record<number, Existence> = { 30: { state: 'unknown', why: 'Windows error 5', again: true }, 31: { state: 'names', names: [] }, 32: { state: 'unknown', why: '2 of its 3 names read' }, 33: { state: 'names', names: ['C:\\Users\\you\\outside\\x'] }, 34: { state: 'names', names: ['\\\\?\\C:\\$Extend\\$Deleted\\001200000000A1B2'] } }
    // 34: deleted with POSIX semantics (DeleteFileW on Windows 10 1809 and later) while held: its name is in $Extend\$Deleted.
    const batch = [change(FILE_ACTION.removed, 30, 'edited.txt'), change(FILE_ACTION.removed, 31, 'held.txt'), change(FILE_ACTION.removed, 32, 'links.txt'), change(FILE_ACTION.removed, 33, 'out.txt'), change(FILE_ACTION.removed, 34, 'posix.txt')]
    const outcome = classifyChanges(batch, { exists: exists(found), inside: (path) => insideFolder(ROOT, path), budget: { left: 100 }, relook: true })
    expect(outcome.moved).toEqual(['links.txt', 'out.txt'])
    expect(outcome.deferred).toEqual([{ fileId: 30n, name: 'edited.txt' }, { fileId: 31n, name: 'held.txt' }, { fileId: 34n, name: 'posix.txt' }])
    // Without it (as before), they are moved out at once.
    expect(classifyChanges(batch, { exists: exists(found), inside: (path) => insideFolder(ROOT, path), budget: { left: 100 } }).moved).toEqual(['edited.txt', 'held.txt', 'links.txt', 'out.txt', 'posix.txt'])
  })

  it('looked for again RELOOK_MS later: gone by then, a delete; there outside the folder (the delete cleared after the first look) or an error: moved out, saying what was found; still held (delete pending, no name, $Deleted): waits again, then moved past RELOOK_PATIENCE_MS', () => {
    const relooks = new Relooks()
    const state = new Map<bigint, Existence>()
    const looks: bigint[] = []
    const exists = (id: bigint): Existence => (looks.push(id), state.get(id) ?? { state: 'gone' })
    const inside = (path: string): boolean => insideFolder(ROOT, path)
    const budget = { left: 100 }
    for (const [id, name] of [[1n, 'replaced.txt'], [2n, 'kept-pending.txt'], [3n, 'cleared.txt'], [4n, 'nameless.txt'], [5n, 'back-inside.txt'], [6n, 'odd.txt'], [7n, 'still-posix.txt']] as const) expect(relooks.add(id, name, 1000)).toBe(true)
    // The old file was let go by the antivirus: no object of that ID any more.
    // A command keeps the one it moved out delete pending past the look again: still refused, moved out.
    state.set(2n, { state: 'unknown', why: 'Windows error 5', again: true })
    // A command cleared the delete after the first look: the file is outside, under a name of its own.
    state.set(3n, { state: 'names', names: ['C:\\Users\\you\\AppData\\Local\\Temp\\cleared.txt'] })
    state.set(4n, { state: 'names', names: [] })
    state.set(5n, { state: 'names', names: [`${ROOT}\\back-inside.txt`] })
    state.set(6n, { state: 'unknown', why: 'its names could not be read' })
    state.set(7n, { state: 'names', names: ['C:\\$Extend\\$Deleted\\0007'] })
    // Not due yet: nothing looked for, nothing decided.
    expect(relooks.nextDue()).toBe(1000 + RELOOK_MS)
    expect(relooks.decide(1000 + RELOOK_MS - 1, { exists, inside, budget })).toEqual({ moved: [], lookups: 0 })
    expect(looks).toEqual([])
    const decided = relooks.decide(1000 + RELOOK_MS, { exists, inside, budget })
    expect(decided).toEqual({ moved: ['cleared.txt', 'odd.txt'], movedWhy: ['looked for again 1.5 s after the first look: a name outside it', 'looked for again 1.5 s after the first look: its names could not be read'], lookups: 7 })
    expect(budget.left).toBe(93)
    // Still deleted but held: they wait again, RELOOK_MS at a time, until RELOOK_PATIENCE_MS after the first look.
    expect(relooks.size).toBe(3)
    expect(relooks.nextDue()).toBe(1000 + 2 * RELOOK_MS)
    let at = 1000 + RELOOK_MS
    const later: string[] = []
    const why: string[] = []
    while (relooks.size > 0) {
      at = relooks.nextDue() as number
      const each = relooks.decide(at, { exists, inside, budget })
      later.push(...each.moved)
      why.push(...(each.movedWhy ?? []))
    }
    expect(later).toEqual(['kept-pending.txt', 'nameless.txt', 'still-posix.txt'])
    expect(at - 1000).toBeLessThanOrEqual(RELOOK_PATIENCE_MS)
    expect(at - 1000).toBeGreaterThan(RELOOK_PATIENCE_MS - RELOOK_MS)
    expect(why).toEqual([
      'looked for again 30.0 s after the first look: Windows error 5',
      'looked for again 30.0 s after the first look: no name left: deleted, still held open',
      'looked for again 30.0 s after the first look: its one name in $Extend\\$Deleted: deleted, still held open',
    ])
  })

  it('looks again are bounded: in the order they are due, every one at once with `all`, out of the lookups budget (none left: moved, not looked for), at most RELOOKS_MOST waiting', () => {
    const relooks = new Relooks({ delayMs: 100, most: 3 })
    const looks: bigint[] = []
    const exists = (id: bigint): Existence => (looks.push(id), { state: 'gone' })
    expect(relooks.add(1n, 'a', 0)).toBe(true)
    expect(relooks.add(2n, 'b', 50)).toBe(true)
    // Leaving again keeps its first time: decided no later for it.
    expect(relooks.add(1n, 'a', 90)).toBe(true)
    expect(relooks.add(3n, 'c', 60)).toBe(true)
    expect(relooks.add(4n, 'd', 60)).toBe(false)
    expect(relooks.size).toBe(3)
    expect(relooks.decide(100, { exists, inside: () => true, budget: { left: 10 } })).toEqual({ moved: [], lookups: 1 })
    expect(looks).toEqual([1n])
    const empty = { left: 1 }
    expect(relooks.decide(100, { exists, inside: () => true, budget: empty, all: true })).toEqual({ moved: ['c'], movedWhy: ['not looked for again: the budget for looks was spent'], lookups: 1 })
    expect(looks).toEqual([1n, 2n])
    expect(empty.left).toBe(0)
    expect(relooks.nextDue()).toBeUndefined()
    relooks.add(5n, 'e', 0)
    relooks.clear()
    expect(relooks.size).toBe(0)
    expect(RELOOK_MS).toBeGreaterThanOrEqual(1000)
    expect(RELOOK_MS).toBeLessThan(MOVE_SETTLE_MS)
    expect(RELOOKS_MOST).toBeLessThanOrEqual(10_000)
  })

  describe('patience for an object deleted and still held (security review 8, F-R8-ROTATE-1: an indexer or Defender holding an editor\'s old file past RELOOK_MS on Windows 11)', () => {
    const inside = (path: string): boolean => insideFolder(ROOT, path)

    it('still held at the look again, gone at the third look: nothing moved (a delete), no renewal', () => {
      const relooks = new Relooks()
      const looks: string[] = []
      let held = 2
      const exists = (): Existence => (looks.push('look'), held-- > 0 ? { state: 'unknown', why: 'its delete is pending (another program holds it open)', again: true } : { state: 'gone' })
      relooks.add(1n, 'edited.txt', 0)
      expect(relooks.decide(RELOOK_MS, { exists, inside, budget: { left: 10 } })).toEqual({ moved: [], lookups: 1 })
      expect(relooks.size).toBe(1)
      expect(relooks.nextDue()).toBe(2 * RELOOK_MS)
      expect(relooks.decide(2 * RELOOK_MS, { exists, inside, budget: { left: 10 } })).toEqual({ moved: [], lookups: 1 })
      // Each wait as long as it has waited so far: the third look two RELOOK_MS after the second.
      expect(relooks.nextDue()).toBe(4 * RELOOK_MS)
      expect(relooks.decide(3 * RELOOK_MS, { exists, inside, budget: { left: 10 } })).toEqual({ moved: [], lookups: 0 })
      expect(relooks.decide(4 * RELOOK_MS, { exists, inside, budget: { left: 10 } })).toEqual({ moved: [], lookups: 1 })
      expect(relooks.size).toBe(0)
      expect(looks).toHaveLength(3)
    })

    it('still held past RELOOK_PATIENCE_MS: moved out, saying what the last look found; the patience counts from the first look, and leaving again keeps it', () => {
      const relooks = new Relooks({ delayMs: 100, patienceMs: 350 })
      const exists = (): Existence => ({ state: 'names', names: [] })
      relooks.add(1n, 'held.txt', 0)
      // Leaving again keeps its first time.
      relooks.add(1n, 'held.txt', 50)
      const budget = { left: 10 }
      expect(relooks.decide(100, { exists, inside, budget }).moved).toEqual([])
      // Its next wait (200 ms, as long as it has waited) would end past the patience: it ends at the patience instead.
      expect(relooks.decide(200, { exists, inside, budget }).moved).toEqual([])
      expect(relooks.nextDue()).toBe(350)
      expect(relooks.decide(350, { exists, inside, budget })).toEqual({ moved: ['held.txt'], movedWhy: ['looked for again 350 ms after the first look: no name left: deleted, still held open'], lookups: 1 })
      expect(relooks.size).toBe(0)
      expect(RELOOK_PATIENCE_MS).toBe(30_000)
    })

    it('a name outside the folder, or an error that does not pass, at the look again: moved at once, no patience', () => {
      const relooks = new Relooks()
      const found = new Map<bigint, Existence>([[1n, { state: 'names', names: ['C:\\Users\\you\\outside\\x.txt'] }], [2n, { state: 'unknown', why: 'Windows error 1117' }], [3n, { state: 'names', names: [`${ROOT}\\a`, 'D:\\b', 'E:\\c'] }], [4n, { state: 'names', names: ['C:\\$Extend\\$Deleted\\0012', 'C:\\Users\\you\\outside\\w.txt'] }]])
      relooks.add(1n, 'x.txt', 0)
      relooks.add(2n, 'y.txt', 0)
      relooks.add(3n, 'z.txt', 0)
      // One name deleted while held and another outside: moved at once, the deleted one does not make it wait (adversarial L-2).
      relooks.add(4n, 'w.txt', 0)
      const decided = relooks.decide(RELOOK_MS, { exists: (id) => found.get(id) as Existence, inside, budget: { left: 10 } })
      expect(decided.moved).toEqual(['x.txt', 'y.txt', 'z.txt', 'w.txt'])
      expect(decided.movedWhy).toEqual(['looked for again 1.5 s after the first look: a name outside it', 'looked for again 1.5 s after the first look: Windows error 1117', 'looked for again 1.5 s after the first look: 2 of its 3 names outside it', 'looked for again 1.5 s after the first look: 1 of its 2 names outside it'])
      expect(relooks.size).toBe(0)
    })

    it('looked at on late ticks, its last look still comes at the patience, not before it (final pass L-2)', () => {
      const relooks = new Relooks()
      const exists = (): Existence => ({ state: 'unknown', why: 'its delete is pending (another program holds it open)', again: true })
      relooks.add(1n, 'held.txt', 0)
      const looks: number[] = []
      // The watch looks on its 500 ms ticks: each look a little after it is due.
      for (let now = 0; now <= 40_000; now += 500) {
        const due = relooks.nextDue()
        if (due === undefined) break
        if (due > now) continue
        looks.push(now)
        const decided = relooks.decide(now, { exists, inside, budget: { left: 100 } })
        if (decided.moved.length > 0) break
      }
      expect(looks.at(-1)).toBeGreaterThanOrEqual(RELOOK_PATIENCE_MS)
      expect(looks.at(-1)).toBeLessThanOrEqual(RELOOK_PATIENCE_MS + 500)
      expect(looks.length).toBeLessThanOrEqual(9)
    })

    it('a name outside with another whose folder refused the supervisor (an unelevated one and $Extend\\$Deleted): moved at once; only refused or inside, it waits (final pass L-3)', () => {
      const relooks = new Relooks()
      const found = new Map<bigint, Existence>([[1n, { state: 'names', names: ['C:\\Users\\you\\outside\\x.txt'], refused: 1 }], [2n, { state: 'names', names: [], refused: 1 }], [3n, { state: 'names', names: [`${ROOT}\\z.txt`], refused: 1 }]])
      relooks.add(1n, 'x.txt', 0)
      relooks.add(2n, 'y.txt', 0)
      relooks.add(3n, 'z.txt', 0)
      const decided = relooks.decide(RELOOK_MS, { exists: (id) => found.get(id) as Existence, inside, budget: { left: 10 } })
      expect(decided.moved).toEqual(['x.txt'])
      expect(decided.movedWhy).toEqual(['looked for again 1.5 s after the first look: 1 of its 2 names outside it'])
      expect(relooks.size).toBe(2)
      expect(relooks.decide(RELOOK_PATIENCE_MS, { exists: (id) => found.get(id) as Existence, inside, budget: { left: 10 }, all: true }).movedWhy).toEqual(['looked for again 30.0 s after the first look: the folder of its one name refused (Windows error 5)', 'looked for again 30.0 s after the first look: the folders of 1 of its 2 names refused (Windows error 5)'])
    })

    it('with `all` (a drain\'s deadline) or the budget spent, a held one is moved at once, saying so', () => {
      const relooks = new Relooks()
      const exists = (): Existence => ({ state: 'unknown', why: 'Windows error 5', again: true })
      relooks.add(1n, 'a.txt', 0)
      expect(relooks.decide(10, { exists, inside, budget: { left: 10 }, all: true })).toEqual({ moved: ['a.txt'], movedWhy: ['looked for again 10 ms after the first look: Windows error 5'], lookups: 1 })
      relooks.add(2n, 'b.txt', 0)
      expect(relooks.decide(RELOOK_MS, { exists, inside, budget: { left: 10 } }).moved).toEqual([])
      expect(relooks.decide(2 * RELOOK_MS, { exists, inside, budget: { left: 0 } })).toEqual({ moved: ['b.txt'], movedWhy: ['not looked for again: the budget for looks was spent'], lookups: 0 })
    })

    it('one waiting again keeps the order they are due: it does not hold up one due before it, and one added with an earlier time goes before it', () => {
      const relooks = new Relooks({ delayMs: 100 })
      const held = new Set([1n])
      const looks: bigint[] = []
      const exists = (id: bigint): Existence => (looks.push(id), held.has(id) ? { state: 'unknown', why: 'Windows error 5', again: true } : { state: 'gone' })
      relooks.add(1n, 'held.txt', 0)
      relooks.add(2n, 'other.txt', 80)
      // held.txt waits again, due at 200; other.txt is due at 180, before it.
      expect(relooks.decide(100, { exists, inside, budget: { left: 10 } }).moved).toEqual([])
      expect(relooks.nextDue()).toBe(180)
      expect(relooks.decide(180, { exists, inside, budget: { left: 10 } }).moved).toEqual([])
      expect(looks).toEqual([1n, 2n])
      // A clock that went back (one added with an earlier time) is put where it falls, not behind held.txt.
      relooks.add(3n, 'early.txt', 50)
      expect(relooks.nextDue()).toBe(150)
      held.clear()
      expect(relooks.decide(150, { exists, inside, budget: { left: 10 } }).lookups).toBe(1)
      expect(looks).toEqual([1n, 2n, 3n])
      expect(relooks.nextDue()).toBe(200)
    })

    it("through RelookWatch: the watch's timer keeps looking while it is held, and a drain ('wait') decides it at its deadline at once, with what was found told to `moved`", async () => {
      const clock = { now: 0 }
      const told: [string, string | undefined][] = []
      let held = true
      const watch = new RelookWatch({
        delayMs: 1000,
        now: () => clock.now,
        sleep: async (ms) => void (clock.now += ms),
        round: () => ({ exists: () => (held ? { state: 'unknown', why: 'its delete is pending (another program holds it open)', again: true } : { state: 'gone' }), inside, budget: { left: 100 } }),
        moved: (path, why) => void told.push([path, why]),
        undecided: () => undefined,
      })
      watch.defer([{ fileId: 1n, name: 'edited.txt' }])
      for (clock.now = 1000; clock.now <= 5000; clock.now += 1000) watch.due(false)
      expect(told).toEqual([])
      expect(watch.undecided).toBe(1)
      // Let go: the timer's next look (at 8 s: the waits grow, 1, 2, then 4 s) finds it gone (a delete).
      held = false
      clock.now = 8000
      watch.due(false)
      expect(told).toEqual([])
      expect(watch.undecided).toBe(0)
      // Held again, and a session starts: its drain decides it at its deadline, moved, saying why.
      held = true
      clock.now = 10_000
      watch.defer([{ fileId: 2n, name: 'kept.txt' }])
      clock.now = 10_500
      await watch.drain(async () => undefined)
      expect(clock.now).toBe(11_500)
      expect(told).toEqual([['kept.txt', 'looked for again 1.5 s after the first look: its delete is pending (another program holds it open)']])
      expect(watch.undecided).toBe(0)
    })
  })

  it('a file whose delete is pending is gone for good only with no name left, not a folder, its path in $Extend\\$Deleted and its list of names that one name alone (F-R8-ROTATE-1; adversarial M-1: a classic delete pending leaves a name NumberOfLinks does not count)', () => {
    const deleted = 'C:\\$Extend\\$Deleted\\00120000000170C571341270'
    const file = { links: 0, directory: false, path: `\\\\?\\${deleted}`, names: ['00120000000170C571341270'] }
    expect(goneForGood(file, (path) => inDeletedArea(path))).toBe(true)
    expect(goneForGood({ ...file, names: ['00120000000170c571341270'] }, (path) => inDeletedArea(path))).toBe(true)
    // A name left that NumberOfLinks does not count (a classic delete pending on it): its list of names has it.
    expect(goneForGood({ ...file, names: ['00120000000170C571341270', 'f.txt'] }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, names: ['f.txt'] }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, names: [] }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, names: undefined }, (path) => inDeletedArea(path))).toBe(false)
    // Its path a name outside (the measured attack: the path is the Desktop name whose classic delete is pending).
    expect(goneForGood({ ...file, path: 'C:\\Users\\you\\Desktop\\f.txt', names: ['f.txt'] }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, path: undefined }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, links: 1 }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, directory: true }, (path) => inDeletedArea(path))).toBe(false)
    expect(goneForGood({ ...file, path: 'C:\\Temp\\$Extend\\$Deleted\\00120000000170C571341270' }, (path) => inDeletedArea(path))).toBe(false)
  })

  it("$Extend\\$Deleted counts only at a volume's root (a drive letter's, a volume GUID's, or where the folder's volume is mounted), in every form Windows gives a path back; a folder of that name elsewhere is any other (adversarial L1)", () => {
    expect(inDeletedArea('C:\\$Extend\\$Deleted\\0012')).toBe(true)
    expect(inDeletedArea('\\\\?\\c:\\$extend\\$deleted\\0012')).toBe(true)
    expect(inDeletedArea('\\\\?\\Volume{0b1c2d3e-0000-0000-0000-100000000000}\\$Extend\\$Deleted\\0012')).toBe(true)
    expect(inDeletedArea('D:\\mnt\\data\\$Extend\\$Deleted\\0012', ['D:\\mnt\\data\\'])).toBe(true)
    expect(inDeletedArea('\\\\?\\D:\\mnt\\data\\$Extend\\$Deleted\\0012', ['D:\\mnt\\data'])).toBe(true)
    // Made by anyone, anywhere else: not it.
    expect(inDeletedArea('C:\\Users\\you\\AppData\\Local\\Temp\\$Extend\\$Deleted\\x')).toBe(false)
    expect(inDeletedArea(`${ROOT}\\sub\\$Extend\\$Deleted\\x`)).toBe(false)
    expect(inDeletedArea('D:\\mnt\\data\\$Extend\\$Deleted\\0012')).toBe(false)
    expect(inDeletedArea('C:\\$Extend\\$DeletedNot\\x')).toBe(false)
    // So a file moved out to such a folder is moved out at once, not looked for again.
    const outcome = classifyChanges([change(FILE_ACTION.removed, 50, 'x.txt')], { exists: () => ({ state: 'names', names: ['C:\\Users\\you\\Temp\\$Extend\\$Deleted\\x.txt'] }), inside: (path) => insideFolder(ROOT, path), budget: { left: 10 }, relook: true })
    expect(outcome).toMatchObject({ moved: ['x.txt'] })
    expect(outcome.deferred).toBeUndefined()
  })

  describe("the watch's looks again (RelookWatch, as watchMoves uses it: review L5)", () => {
    const make = ({ wanted = () => true, most, round, closed = () => false }: { wanted?: () => boolean; most?: number; round?: () => { exists: (id: bigint) => Existence; inside: (path: string) => boolean; budget: { left: number } }; closed?: () => boolean } = {}) => {
      const clock = { now: 0 }
      const told = { moved: [] as string[], undecided: [] as string[], slept: [] as number[], looks: [] as bigint[], spent: 0 }
      const held = new Set<bigint>()
      const watch = new RelookWatch({
        delayMs: 1000,
        ...(most === undefined ? {} : { most }),
        now: () => clock.now,
        sleep: async (ms) => {
          told.slept.push(ms)
          clock.now += ms
        },
        round: round ?? (() => ({ exists: (id) => (told.looks.push(id), held.has(id) ? { state: 'unknown', why: 'Windows error 5', again: true } : { state: 'gone' }), inside: () => true, budget: { left: 100 } })),
        moved: (path) => void told.moved.push(path),
        undecided: (why) => void told.undecided.push(why),
        wanted,
        closed,
        spent: (lookups) => void (told.spent += lookups),
      })
      return { watch, clock, told, held }
    }

    it("waits for each until it is due, then decides it: let go by then, nothing; still held, waiting again, and moved at the drain's deadline", async () => {
      const { watch, clock, told, held } = make()
      watch.defer([{ fileId: 1n, name: 'gone.txt' }, { fileId: 2n, name: 'held.txt' }])
      held.add(2n)
      expect(watch.undecided).toBe(2)
      clock.now = 300
      let reads = 0
      await watch.drain(async () => void (reads += 1))
      // Due at 1000: gone.txt gone; held.txt still held, so it waits again (due at 2000), and the drain's deadline
      // (1300) decides it at once: moved.
      expect(told.slept).toEqual([700, 300])
      expect(told.moved).toEqual(['held.txt'])
      expect(watch.undecided).toBe(0)
      expect(told.spent).toBe(3)
      expect(reads).toBe(3)
    })

    it('a drain ends at its deadline: what left during it is looked for at once then (moved unless gone already), so a flood cannot keep a session waiting', async () => {
      const { watch, clock, told, held } = make()
      held.add(1n).add(2n)
      watch.defer([{ fileId: 1n, name: 'first.txt' }])
      let reads = 0
      // Each read, something new left (as a command could keep doing).
      await watch.drain(async () => {
        reads += 1
        if (reads === 2) {
          clock.now += 900
          // One still held (moved) and one already let go (gone: a delete, nothing) when the deadline comes.
          watch.defer([{ fileId: 2n, name: 'during.txt' }, { fileId: 3n, name: 'gone-by-then.txt' }])
        }
      })
      expect(clock.now).toBeLessThanOrEqual(1000 + 900)
      expect(told.moved).toEqual(['first.txt', 'during.txt'])
      expect(told.looks).toContain(3n)
      expect(watch.undecided).toBe(0)
    })

    it("while a renewal is due (wanted false), those waiting are let go, not looked for: the renewal begins after and covers them", async () => {
      let wanted = true
      const { watch, clock, told, held } = make({ wanted: () => wanted })
      held.add(1n)
      watch.defer([{ fileId: 1n, name: 'held.txt' }])
      wanted = false
      clock.now = 2000
      watch.due(false)
      expect(watch.undecided).toBe(0)
      expect(told.looks).toEqual([])
      expect(told.moved).toEqual([])
    })

    it('past the most that may wait, the rest are told undecided at once (one message, files or folders); a round that cannot be made lets them go, undecided; clear and closed let them go', async () => {
      const { watch, told } = make({ most: 2 })
      watch.defer([1n, 2n, 3n, 4n].map((fileId) => ({ fileId, name: `f${String(fileId)}` })))
      expect(watch.undecided).toBe(2)
      expect(told.undecided).toEqual(['2 files or folders that left it and could not be told yet, more than Fieldbook looks for again'])
      watch.defer([{ fileId: 5n, name: 'f5' }])
      expect(told.undecided[1]).toMatch(/^1 file or folder that left/)
      watch.clear()
      expect(watch.undecided).toBe(0)
      const broken = make({ round: () => { throw new Error('its path could not be read back') } })
      broken.watch.defer([{ fileId: 9n, name: 'x' }])
      broken.watch.due(true)
      expect(broken.watch.undecided).toBe(0)
      expect(broken.told.undecided).toEqual(['what left it could not be looked for again (its path could not be read back)'])
      expect(broken.told.moved).toEqual([])
      let closed = false
      const ended = make({ closed: () => closed })
      ended.watch.defer([{ fileId: 1n, name: 'x' }])
      closed = true
      await ended.watch.drain(async () => undefined)
      ended.watch.due(true)
      expect(ended.told.looks).toEqual([])
      // A closed watch never looks them up; its end() clears them (the folder renews first, being blind).
      expect(ended.watch.undecided).toBe(1)
      ended.watch.clear()
      expect(ended.watch.undecided).toBe(0)
      expect(ended.told.moved).toEqual([])
    })

    it("a renewal's drains do not wait again: 'covered' lets those waiting go (the renewal covers them), 'leave' decides the due ones and leaves the rest to the timer", async () => {
      const { watch, clock, told, held } = make()
      held.add(1n)
      watch.defer([{ fileId: 1n, name: 'a' }])
      await watch.drain(async () => undefined, 'covered')
      expect(watch.undecided).toBe(0)
      expect(told.slept).toEqual([])
      watch.defer([{ fileId: 2n, name: 'b' }])
      clock.now = 600
      watch.defer([{ fileId: 3n, name: 'c' }])
      clock.now = 1100
      await watch.drain(async () => undefined, 'leave')
      expect(told.slept).toEqual([])
      expect(told.looks).toEqual([2n])
      expect(watch.undecided).toBe(1)
    })
  })

  describe('an arrival whose open is refused (ERROR_ACCESS_DENIED: a delete pending on Windows without POSIX deletes, the owner\'s Server 2019 run) is looked at again', () => {
    it('with relook, one refused not under a protected name is deferred, not arrived; under a protected name (or a short name) it is arrived and protected at once; without relook, arrived as before', () => {
      const protectedName = (name: string): boolean => name.toLowerCase().split('\\').includes('.git')
      const batch = [change(FILE_ACTION.added, 60, 'held-edit.txt'), change(FILE_ACTION.added, 61, '.git\\hooks\\pre-commit'), change(FILE_ACTION.added, 62, 'PROGRA~1\\x'), change(FILE_ACTION.added, 63, 'other.txt')]
      const arrival = (id: bigint): Arrival => (id === 63n ? 'unknown' : 'refused')
      const options = { exists: (): Existence => ({ state: 'gone' }), inside: (path: string) => insideFolder(ROOT, path), budget: { left: 100 }, arrival, protectedName }
      const outcome = classifyChanges(batch, { ...options, relook: true })
      expect(outcome.deferredArrivals).toEqual([{ fileId: 60n, name: 'held-edit.txt' }])
      // Any other error is as before: arrived at once.
      expect(outcome.arrived).toEqual(['other.txt', '.git\\hooks\\pre-commit', 'PROGRA~1\\x'])
      expect(outcome.protectedArrivals).toEqual(['.git\\hooks\\pre-commit', 'PROGRA~1\\x'])
      const before = classifyChanges(batch, { ...options, budget: { left: 100 } })
      expect(before.deferredArrivals).toBeUndefined()
      expect(before.arrived).toEqual(['held-edit.txt', 'other.txt', '.git\\hooks\\pre-commit', 'PROGRA~1\\x'])
    })

    const make = ({ most, round, wanted = () => true }: { most?: number; round?: () => { exists: (id: bigint) => Existence; inside: (path: string) => boolean; budget: { left: number }; arrival?: (id: bigint, name: string) => Arrival }; wanted?: () => boolean } = {}) => {
      const clock = { now: 0 }
      const told = { moved: [] as string[], arrived: [] as [string, boolean][], undecided: [] as string[], looks: [] as bigint[] }
      const now = new Map<bigint, Arrival>()
      const watch = new RelookWatch({
        delayMs: 1000,
        ...(most === undefined ? {} : { most }),
        now: () => clock.now,
        sleep: async (ms) => void (clock.now += ms),
        round: round ?? (() => ({ exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 100 }, arrival: (id) => (told.looks.push(id), now.get(id) ?? 'gone') })),
        moved: (path) => void told.moved.push(path),
        arrived: (path, protectedHere) => void told.arrived.push([path, protectedHere]),
        undecided: (why) => void told.undecided.push(why),
        wanted,
      })
      return { watch, clock, told, now }
    }

    it('RELOOK_MS later: gone, nothing; opens and inherits, nothing; its own, arrived (protected where its own names say so); still refused or unknown, arrived', () => {
      const { watch, clock, told, now } = make()
      watch.deferArrivals([1n, 2n, 3n, 4n, 5n, 6n].map((fileId) => ({ fileId, name: `f${String(fileId)}` })))
      now.set(2n, 'inherits').set(3n, 'own').set(4n, 'refused').set(5n, 'unknown').set(6n, 'ownProtected')
      clock.now = 999
      watch.due(false)
      expect(told.looks).toEqual([])
      expect(watch.undecided).toBe(6)
      clock.now = 1000
      watch.due(false)
      expect(told.looks).toEqual([1n, 2n, 3n, 4n, 5n, 6n])
      expect(told.arrived).toEqual([['f3', false], ['f4', false], ['f5', false], ['f6', true]])
      expect(told.moved).toEqual([])
      expect(watch.undecided).toBe(0)
    })

    it("a session start's drain ('wait') decides them before it ends: still refused at the deadline, arrived; never dropped", async () => {
      const { watch, clock, told, now } = make()
      watch.deferArrivals([{ fileId: 1n, name: 'held-edit.txt' }])
      now.set(1n, 'refused').set(2n, 'refused')
      clock.now = 200
      let reads = 0
      await watch.drain(async () => {
        reads += 1
        // One more refused during the drain: decided at the deadline too.
        if (reads === 1) watch.deferArrivals([{ fileId: 2n, name: 'during.txt' }])
      })
      expect(told.arrived).toEqual([['held-edit.txt', false], ['during.txt', false]])
      expect(clock.now).toBeLessThanOrEqual(1200)
      expect(watch.undecided).toBe(0)
      // Gone by then (the Server 2019 case): nothing.
      const gone = make()
      gone.watch.deferArrivals([{ fileId: 1n, name: 'held-edit.txt' }])
      await gone.watch.drain(async () => undefined)
      expect(gone.told.looks).toEqual([1n])
      expect(gone.told.arrived).toEqual([])
      expect(gone.watch.undecided).toBe(0)
    })

    it("past the most that may wait, arrived at once; the budget spent or a round that cannot be made, arrived; a renewal due (wanted false) or begun ('covered') still decides them", async () => {
      const full = make({ most: 1 })
      full.watch.defer([{ fileId: 9n, name: 'left.txt' }])
      full.watch.deferArrivals([{ fileId: 1n, name: 'a' }, { fileId: 2n, name: 'b' }])
      expect(full.told.arrived).toEqual([['a', false], ['b', false]])
      expect(full.watch.undecided).toBe(1)
      const spent = make({ round: () => ({ exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 0 }, arrival: () => 'gone' }) })
      spent.watch.deferArrivals([{ fileId: 1n, name: 'a' }])
      spent.watch.due(true)
      expect(spent.told.arrived).toEqual([['a', false]])
      const broken = make({ round: () => { throw new Error('its path could not be read back') } })
      broken.watch.deferArrivals([{ fileId: 1n, name: 'a' }])
      broken.watch.due(true)
      expect(broken.told.arrived).toEqual([['a', false]])
      expect(broken.told.undecided).toEqual([])
      expect(broken.watch.undecided).toBe(0)
      let wanted = true
      const due = make({ wanted: () => wanted })
      due.watch.defer([{ fileId: 9n, name: 'left.txt' }])
      due.watch.deferArrivals([{ fileId: 1n, name: 'a' }])
      due.now.set(1n, 'own')
      wanted = false
      due.clock.now = 1000
      due.watch.due(false)
      expect(due.told.arrived).toEqual([['a', false]])
      expect(due.told.moved).toEqual([])
      expect(due.watch.undecided).toBe(0)
      const covered = make()
      covered.watch.defer([{ fileId: 9n, name: 'left.txt' }])
      covered.watch.deferArrivals([{ fileId: 1n, name: 'a' }, { fileId: 2n, name: 'b' }])
      covered.now.set(1n, 'refused')
      await covered.watch.drain(async () => undefined, 'covered')
      expect(covered.told.looks).toEqual([1n, 2n])
      expect(covered.told.arrived).toEqual([['a', false]])
      expect(covered.told.moved).toEqual([])
      expect(covered.watch.undecided).toBe(0)
    })

    it('Relooks keeps one that left and one that came apart, even for the same ID; without an arrival look, one that came is arrived', () => {
      const relooks = new Relooks({ delayMs: 10 })
      expect(relooks.add(1n, 'out', 0)).toBe(true)
      expect(relooks.add(1n, 'in', 0, true)).toBe(true)
      expect(relooks.size).toBe(2)
      expect(relooks.decide(10, { exists: () => ({ state: 'names', names: ['C:\\elsewhere\\out'] }), inside: (path) => insideFolder(ROOT, path), budget: { left: 10 } })).toEqual({ moved: ['out'], movedWhy: ['looked for again 10 ms after the first look: a name outside it'], arrived: [{ name: 'in', protectedHere: false }], lookups: 1 })
    })
  })

  it('every object that comes in is looked at, however new its creation time says it is (a command can set it: F-R6-ARRIVAL-1); with permissions of its own it is an arrival; one that also left a name in the batch is not looked at', () => {
    const asked: string[] = []
    const arrival = (_id: bigint, name: string): Arrival => (asked.push(name), name.startsWith('own') ? 'own' : 'inherits')
    const old = NOW - 3_600_000
    const outcome = classify([change(FILE_ACTION.added, 30, 'own-hook', old), change(FILE_ACTION.renamedNew, 31, 'fine.txt', old), change(FILE_ACTION.added, 32, 'own-new.txt', NOW - 10), change(FILE_ACTION.removed, 33, 'a\\moved'), change(FILE_ACTION.added, 33, 'b\\moved', old)], { 33: { state: 'names', names: [`${ROOT}\\b\\moved`] } }, { arrival })
    expect(outcome.arrived).toEqual(['own-hook', 'own-new.txt'])
    expect(asked).toEqual(['own-hook', 'fine.txt', 'own-new.txt'])
    // Made "just now" by its creation time (one a command set), or with none: looked at all the same.
    expect(classify([change(FILE_ACTION.added, 34, 'own-reset.txt', NOW + 5_000)], {}, { arrival }).arrived).toEqual(['own-reset.txt'])
    expect(classify([change(FILE_ACTION.added, 35, 'own-no-time.txt')], {}, { arrival }).arrived).toEqual(['own-no-time.txt'])
    expect(classify([change(FILE_ACTION.added, 36, 'x', old)], {}, { arrival: () => 'unknown' }).arrived).toEqual(['x'])
    // A fresh file that inherits is no arrival (nothing due).
    expect(classify([change(FILE_ACTION.added, 37, 'made-here.txt', NOW)], {}, { arrival: () => 'inherits' })).toEqual({ moved: [], arrived: [], lookups: 1 })
  })

  it("an object that comes to a name under a protected path is looked at however new, and even when it was in the folder (a project's file moved into .git\\hooks has the project's write and no deny)", () => {
    const asked: string[] = []
    const protectedName = (name: string): boolean => name.toLowerCase().split('\\').includes('.git')
    const outcome = classifyChanges([change(FILE_ACTION.renamedOld, 40, 'scripts\\hook.ps1'), change(FILE_ACTION.renamedNew, 40, '.git\\hooks\\pre-commit', NOW - 1000), change(FILE_ACTION.added, 41, '.git\\index.lock', NOW)], { exists: () => ({ state: 'names', names: [`${ROOT}\\.git\\hooks\\pre-commit`] }), inside: (path) => insideFolder(ROOT, path), budget: { left: 100 }, arrival: (_id, name) => (asked.push(name), name.endsWith('pre-commit') ? 'own' : 'inherits'), protectedName })
    expect(outcome.moved).toEqual([])
    expect(outcome.arrived).toEqual(['.git\\hooks\\pre-commit'])
    expect(asked).toEqual(['.git\\hooks\\pre-commit', '.git\\index.lock'])
  })

  it('arrivals have a budget of their own (each costs about half a millisecond): past it the batch cannot be told; what comes under a protected name is looked at whatever is left', () => {
    const protectedName = (name: string): boolean => name.toLowerCase().split('\\').includes('.git')
    const asked: string[] = []
    const arrival = (_id: bigint, name: string): Arrival => (asked.push(name), 'inherits')
    const arrivalBudget = { left: 2 }
    const many = classifyChanges([1, 2, 3].map((id) => change(FILE_ACTION.added, 200 + id, `n${String(id)}.js`)), { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 100 }, arrivalBudget, arrival, protectedName })
    expect(many.unknown).toMatch(/3 files or folders came into the folder at once/)
    expect(asked).toEqual([])
    expect(arrivalBudget.left).toBe(0)
    classifyChanges([change(FILE_ACTION.renamedNew, 210, '.git\\hooks\\pre-commit')], { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 100 }, arrivalBudget, arrival, protectedName })
    expect(asked).toEqual(['.git\\hooks\\pre-commit'])
    const some = { left: 5 }
    classifyChanges([change(FILE_ACTION.added, 220, 'a.js'), change(FILE_ACTION.added, 221, 'b.js')], { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 100 }, arrivalBudget: some, arrival, protectedName })
    expect(some.left).toBe(3)
    expect(ARRIVALS_PER_MINUTE).toBeGreaterThanOrEqual(1_000)
  })

  it("under a protected path, an allow for any SID the commands' token may hold in its first check (Users, Authenticated Users, INTERACTIVE, LOCAL, the machine's None) before the group's deny lets it pass: not as the folder gives (F-R6 ARR-1)", () => {
    const project = 'S-1-4-1-2-3'
    const group = 'S-1-5-21-1-2-3-1010'
    const person = 'S-1-5-21-1-2-3-1001'
    const after = `(D;ID;0xd0156;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;RC;;;OW)(A;ID;FA;;;SY)`
    const opts = { projectSids: [project], groupSid: group, personSid: person, protectedHere: true, owner: person }
    for (const sid of ['AU', 'BU', 'IU', 'S-1-2-0', 'S-1-5-21-1-2-3-513', 'S-1-5-21-9-9-9-1234']) {
      expect(inheritsHere(`D:AI(A;;0x1301bf;;;${sid})${after}`, opts), sid).toBe(false)
      expect(deniedBeforeWrites(`D:AI(A;;0x1301bf;;;${sid})${after}`, { groupSid: group, personSid: person, owner: person }), sid).toBe(false)
    }
    // The person's, SYSTEM's and the Administrators' do not: no command holds them.
    for (const sid of [person, 'SY', 'BA']) expect(inheritsHere(`D:AI(A;;FA;;;${sid})${after}`, opts), sid).toBe(true)
    // Reads only, before the deny: fine.
    expect(inheritsHere(`D:AI(A;;FR;;;AU)${after}`, opts)).toBe(true)
  })

  it('inherit-only (IO) entries apply to nothing on the object: neither the protected deny nor OWNER RIGHTS counts (F-R6 ARR-4/5)', () => {
    const project = 'S-1-4-1-2-3'
    const group = 'S-1-5-21-1-2-3-1010'
    const account = 'S-1-5-21-1-2-3-1011'
    expect(inheritsHere(`D:AI(D;OICIIOID;0xd0156;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;RC;;;OW)`, { projectSids: [project], groupSid: group, protectedHere: true, owner: 'S-1-5-21-1-2-3-1001' })).toBe(false)
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;${project})(A;OICIIOID;RC;;;OW)`, { projectSids: [project], groupSid: group, accountSids: [account], protectedHere: false, owner: account })).toBe(false)
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;${project})(A;OICIID;RC;;;OW)`, { projectSids: [project], groupSid: group, accountSids: [account], protectedHere: false, owner: account })).toBe(true)
  })

  it('WRITE RESTRICTED (S-1-5-33) and RESTRICTED (S-1-5-12) count as SIDs a command may hold', () => {
    const project = 'S-1-4-1-2-3'
    const group = 'S-1-5-21-1-2-3-1010'
    for (const sid of ['S-1-5-33', 'S-1-5-12', 'WR', 'RC']) expect(inheritsHere(`D:AI(A;;FA;;;${sid})(A;ID;0x1301bf;;;${project})`, { projectSids: [project], groupSid: group, protectedHere: false, owner: 'S-1-5-21-1-2-3-1001' }), sid).toBe(false)
  })

  it('a batch past a budget still looks at what came under a protected name; one that cannot be looked at there gets its deny (F-R6 ARR-2)', () => {
    const protectedName = (name: string): boolean => name.toLowerCase().split('\\').includes('.git')
    const asked: string[] = []
    const arrival = (_id: bigint, name: string): Arrival => (asked.push(name), name.includes('cannot') ? 'unknown' : name.endsWith('pre-commit') ? 'ownProtected' : 'inherits')
    const batch = [change(FILE_ACTION.added, 300, 'n1.js'), change(FILE_ACTION.added, 301, 'n2.js'), change(FILE_ACTION.added, 302, 'n3.js'), change(FILE_ACTION.renamedNew, 303, '.git\\hooks\\pre-commit'), change(FILE_ACTION.renamedNew, 304, '.git\\hooks\\cannot')]
    const overArrivals = classifyChanges(batch, { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 100 }, arrivalBudget: { left: 2 }, arrival, protectedName })
    expect(overArrivals.unknown).toMatch(/3 files or folders came/)
    expect(asked).toEqual(['.git\\hooks\\pre-commit', '.git\\hooks\\cannot'])
    expect(overArrivals.protectedArrivals).toEqual(['.git\\hooks\\pre-commit', '.git\\hooks\\cannot'])
    asked.length = 0
    const overLookups = classifyChanges(batch, { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 1 }, arrival, protectedName })
    expect(overLookups.unknown).toMatch(/3 names left or came/)
    expect(asked).toEqual(['.git\\hooks\\pre-commit', '.git\\hooks\\cannot'])
    // Past their own budget, those are not looked at either: the batch cannot be told (the protected paths are then
    // looked through again: project-access.ts).
    asked.length = 0
    const guardedBudget = { left: 1 }
    const overGuarded = classifyChanges(batch, { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 100 }, arrivalBudget: { left: 100 }, guardedBudget, arrival, protectedName })
    expect(overGuarded.unknown).toMatch(/2 names came under a protected path/)
    expect(asked).toEqual(['n1.js', 'n2.js', 'n3.js'])
    expect(guardedBudget.left).toBe(0)
    expect(GUARDED_ARRIVALS_PER_MINUTE).toBeGreaterThan(ARRIVALS_PER_MINUTE)
  })

  it('an object moved in and renamed inside in one batch is looked at; one renamed inside and moved into a recorded project inside the folder is too (F-R6 ARR-6)', () => {
    const asked: string[] = []
    const arrival = (_id: bigint, name: string): Arrival => (asked.push(name), 'own')
    const inMoved = classifyChanges([change(FILE_ACTION.added, 400, 'vendor\\tmp'), change(FILE_ACTION.renamedOld, 400, 'vendor\\tmp'), change(FILE_ACTION.renamedNew, 400, 'vendor\\out.js')], { exists: () => ({ state: 'names', names: [`${ROOT}\\vendor\\out.js`] }), inside: (path) => insideFolder(ROOT, path), budget: { left: 100 }, arrival })
    expect(inMoved.arrived).toEqual(['vendor\\out.js'])
    asked.length = 0
    const region = (name: string): string => (name.toLowerCase().startsWith('packages\\app\\') ? 'C:\\Users\\you\\proj\\packages\\app' : '')
    const intoNested = classifyChanges([change(FILE_ACTION.renamedOld, 401, 'x.js'), change(FILE_ACTION.renamedNew, 401, 'packages\\app\\x.js')], { exists: () => ({ state: 'names', names: [`${ROOT}\\packages\\app\\x.js`] }), inside: (path) => insideFolder(ROOT, path), budget: { left: 100 }, arrival, region })
    expect(intoNested.arrived).toEqual(['packages\\app\\x.js'])
    const sameRegion = classifyChanges([change(FILE_ACTION.renamedOld, 402, 'a.js'), change(FILE_ACTION.renamedNew, 402, 'b.js')], { exists: () => ({ state: 'names', names: [`${ROOT}\\b.js`] }), inside: (path) => insideFolder(ROOT, path), budget: { left: 100 }, arrival, region })
    expect(sameRegion.arrived).toEqual([])
  })

  it('while the folder is due for a renewal anyway, only what comes under a protected name is looked at (its deny now; the renewal is not done yet)', () => {
    const protectedName = (name: string): boolean => name.toLowerCase().split('\\').includes('.git')
    const batch = [change(FILE_ACTION.removed, 60, 'gone.txt'), change(FILE_ACTION.added, 61, 'src\\new.ts'), change(FILE_ACTION.renamedNew, 62, '.git\\hooks\\pre-commit'), change(FILE_ACTION.added, 63, 'GIT~1\\x'), change(FILE_ACTION.renamedOld, 64, '.git\\hooks\\old')]
    expect(wantedWhileDue(batch, protectedName).map((each) => each.name)).toEqual(['.git\\hooks\\pre-commit', 'GIT~1\\x'])
  })

  it('an object that comes to what may be a short (8.3) name is looked at too: what it is, its own names say', () => {
    const asked: string[] = []
    classifyChanges([change(FILE_ACTION.renamedNew, 50, 'GIT~1\\hooks\\pre-commit', NOW)], { exists: () => ({ state: 'gone' }), inside: () => true, budget: { left: 10 }, arrival: (_id, name) => (asked.push(name), 'inherits') })
    expect(asked).toEqual(['GIT~1\\hooks\\pre-commit'])
  })

  it("tells a DACL as the folder gives it: the project's SID inherited, and under a protected path the group's deny inherited", () => {
    const project = 'S-1-4-1-2-3'
    const group = 'S-1-5-21-1-2-3-1010'
    const person = 'S-1-5-21-1-2-3-1001'
    const account = 'S-1-5-21-1-2-3-1011'
    // What a file made in the project inherits from its folder (projectAces), owned by the sandbox account that made it.
    const fresh = `D:AI(D;ID;WDWO;;;${group})(A;ID;0x1301bf;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;RC;;;OW)(A;ID;RCWDWO;;;${person})(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${person})`
    const opts = { projectSids: [project], groupSid: group, accountSids: [account], protectedHere: false, owner: account }
    expect(inheritsHere(fresh, opts)).toBe(true)
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;${project})(A;ID;FA;;;SY)`, { projectSids: [project], groupSid: group, protectedHere: false, owner: person })).toBe(true)
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;S-1-4-9-9-9)(A;ID;FA;;;SY)`, { projectSids: [project], groupSid: group, protectedHere: false, owner: person })).toBe(false)
    expect(inheritsHere(`D:AI(A;;0x1301bf;;;${project})`, { projectSids: [project], groupSid: group, protectedHere: false, owner: person })).toBe(false)
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;${project})`, { projectSids: [project], groupSid: group, protectedHere: true, owner: person })).toBe(false)
    expect(inheritsHere(`D:AI(D;ID;DCLCRPDTCRSDWDWO;;;${group})(A;ID;0x1301bf;;;${project})`, { projectSids: [project], groupSid: group, protectedHere: true, owner: person })).toBe(true)
    // The root's own deny (WRITE_DAC, WRITE_OWNER), which everything in the project inherits, is not a protected path's.
    expect(inheritsHere(`D:AI(D;ID;WDWO;;;${group})(A;ID;0x1301bf;;;${project})`, { projectSids: [project], groupSid: group, protectedHere: true, owner: person })).toBe(false)
    // An unreadable DACL, or none (everything allowed), is not as the folder gives.
    expect(inheritsHere('D:NO_ACCESS_CONTROL', opts)).toBe(false)
    expect(inheritsHere('garbage(', opts)).toBe(false)
  })

  it('an entry that lets any command write, explicit or written with the inherited flag, is not as the folder gives (F-R6-ARRIVAL-2)', () => {
    const project = 'S-1-4-1-2-3'
    const group = 'S-1-5-21-1-2-3-1010'
    const person = 'S-1-5-21-1-2-3-1001'
    const account = 'S-1-5-21-1-2-3-1011'
    const base = `(D;ID;WDWO;;;${group})(A;ID;0x1301bf;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;RC;;;OW)(A;ID;FA;;;SY)(A;ID;FA;;;${person})`
    const opts = { projectSids: [project], groupSid: group, accountSids: [account], protectedHere: false, owner: account }
    expect(inheritsHere(`D:AI${base}`, opts)).toBe(true)
    for (const extra of [
      '(A;;FA;;;WD)', // Everyone, explicit (the review's case)
      '(A;ID;FA;;;WD)', // Everyone, with a forged inherited flag
      '(A;;0x2;;;WD)', // the write of data alone
      '(A;;WD;;;WD)', // WRITE_DAC alone
      '(A;;SD;;;WD)', // DELETE alone
      '(A;;GW;;;WD)', // GENERIC_WRITE
      '(A;;GA;;;WD)', // GENERIC_ALL
      '(A;;FA;;;OW)', // OWNER RIGHTS, the owner a sandbox account
      '(A;ID;0x1301bf;;;OW)',
      '(A;ID;FA;;;S-1-5-5-0-123456)', // a logon session's
      `(A;;FA;;;${account})`, // the sandbox account's
      `(A;ID;0x1301bf;;;${account})`,
      '(A;ID;0x1301bf;;;S-1-4-9-9-2)', // another project's SID, inherited (moved in from it)
      '(A;;0x1301bf;;;S-1-4-9-9-2)',
      `(A;;0x1301bf;;;${project})`, // this project's, explicit (stays on it past a new generation)
      '(A;OICI;FA;;;CO)', // CREATOR OWNER carried down: what a command makes there would be its own
    ]) {
      expect(inheritsHere(`D:AI${extra}${base}`, opts), extra).toBe(false)
    }
    // OWNER RIGHTS' write on a file the person owns (not carried down) passes no command's check.
    expect(inheritsHere(`D:AI(A;;FA;;;OW)${base}`, { ...opts, owner: person })).toBe(true)
    // Reads alone for Everyone are fine.
    expect(inheritsHere(`D:AI(A;;FR;;;WD)${base}`, opts)).toBe(true)
    // Owned by a sandbox account without OWNER RIGHTS' entry: the owner could change its permissions.
    expect(inheritsHere(`D:AI(D;ID;WDWO;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;FA;;;SY)`, opts)).toBe(false)
    expect(inheritsHere(`D:AI(D;ID;WDWO;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;FA;;;SY)`, { ...opts, owner: undefined })).toBe(false)
  })

  it("under a protected path, the group's denies must cover the whole protected mask and come before any allow that lets a command write", () => {
    const project = 'S-1-4-1-2-3'
    const group = 'S-1-5-21-1-2-3-1010'
    const person = 'S-1-5-21-1-2-3-1001'
    const opts = { projectSids: [project], groupSid: group, protectedHere: true, owner: person }
    const rest = `(A;ID;0x1301bf;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;RC;;;OW)(A;ID;FA;;;SY)`
    // As Fieldbook gives a .git's contents: the path's deny (0xd0156), then the root's.
    expect(inheritsHere(`D:AI(D;ID;0xd0156;;;${group})(D;ID;WDWO;;;${group})${rest}`, opts)).toBe(true)
    // Split over two denies (the path's write deny and the root's WRITE_DAC/WRITE_OWNER): covered.
    expect(inheritsHere(`D:AI(D;ID;0x10156;;;${group})(D;ID;WDWO;;;${group})${rest}`, opts)).toBe(true)
    // A partial mask (the write of data alone, the review's 0x6): not covered.
    expect(inheritsHere(`D:AI(D;ID;0x6;;;${group})(D;ID;WDWO;;;${group})${rest}`, opts)).toBe(false)
    // The deny after an allow that lets the group or the project write: it takes nothing away.
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;${group})(D;ID;0xd0156;;;${group})(A;ID;0x1301bf;;;${project})(A;ID;RC;;;OW)`, opts)).toBe(false)
    expect(inheritsHere(`D:AI(A;ID;0x1301bf;;;${project})(D;ID;0xd0156;;;${group})(A;ID;RC;;;OW)`, opts)).toBe(false)
    // The review's fixture: explicit Everyone Full, the expected inherited allow and a write-data deny.
    expect(inheritsHere(`D:AI(A;;FA;;;WD)(A;ID;0x6;;;${project})(D;ID;0x6;;;${group})`, opts)).toBe(false)
  })
})

describe('renewal for what is moved out, and nothing for deletes (F-R5-ROTATE-1)', () => {
  const generation = (access: WindowsProjectAccess): string | undefined => access.record.projects[0]?.generation

  it('a folder that stays idle with nothing moved out keeps its generation (no renewal on a timer); a move out while idle renews it once its moves settle, once', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const writes: string[] = []
    const counted: AclBackend = { ...backend, write: async (path, change) => (writes.push(path), backend.write(path, change)) }
    let clock = 1_000_000
    const { access, watches, logs } = keeper(counted, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    clock += 5 * 60_000
    await access.stopped(PROJECT, 's1')
    clock += 60 * 60_000 - 1
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    writes.length = 0
    watches.move(PROJECT, 'secret.txt')
    expect(logs.some((line) => line.includes('secret.txt was moved out of it, so its permissions are renewed again'))).toBe(true)
    clock += MOVE_SETTLE_MS - 1
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    clock += 1
    await access.rotateIdle()
    const two = generation(access)
    expect(two).not.toBe(one)
    expect(writes.filter((path) => path === PROJECT)).toHaveLength(1)
    clock += 60 * 60_000
    await access.rotateIdle()
    expect(generation(access)).toBe(two)
    access.close()
  })

  it("the log line of a move out says what the watch's look found (F-R8-ROTATE-1), the path relative as before", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.events(PROJECT)?.moved('edited.txt', 'looked for again 30.0 s after the first look: its delete is pending (another program holds it open)')
    expect(logs).toContain(`windows access: ${PROJECT}: edited.txt was moved out of it (looked for again 30.0 s after the first look: its delete is pending (another program holds it open)), so its permissions are renewed again (before its next session's commands run, at the latest)`)
    access.close()
  })

  it('by its timers: a move out while idle gives exactly one renewal, and none after', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, watches } = keeper(backend, { moveSettleMs: 20, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    await new Promise((resolve) => setTimeout(resolve, 200))
    await access.settled()
    expect(generation(access)).toBe(one)
    watches.move(PROJECT, 'secret.txt')
    await new Promise((resolve) => setTimeout(resolve, 300))
    await access.settled()
    const two = generation(access)
    expect(two).not.toBe(one)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await access.settled()
    expect(generation(access)).toBe(two)
    access.close()
  })

  it('a move out during a session renews the folder as soon as that session ends (its moves settled), not two minutes later', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    expect(watches.isOpen(PROJECT)).toBe(true)
    clock += 30_000
    watches.move(PROJECT, 'moved-during.txt')
    expect(logs.some((line) => line.includes('moved-during.txt was moved out of it, so its permissions are renewed once the session there ends'))).toBe(true)
    // Not while the session runs.
    clock += 60_000
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    await access.stopped(PROJECT, 's1')
    expect(logs.some((line) => line.includes(`${PROJECT}: no session runs there now: renewed soon`))).toBe(true)
    await access.rotateIdle()
    expect(generation(access)).not.toBe(one)
    access.close()
  })

  it('a session that begins while a renewal for a move out is due renews first; one after a delete (nothing told) keeps the generation', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches, marker, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    // Files deleted, renamed, saved over while the person types: the watch tells nothing of them; the next turn keeps.
    clock += 60_000
    await access.started(PROJECT, 's2')
    expect(generation(access)).toBe(one)
    await access.stopped(PROJECT, 's2')
    clock += 1000
    watches.move(PROJECT, 'moved-out.txt')
    await access.started(PROJECT, 's3')
    const two = generation(access)
    expect(two).not.toBe(one)
    expect(marker(PROJECT)).toBe(`ready ${String(two)}\n`)
    expect(logs.some((line) => line.includes("renewed before this session's commands run: moved-out.txt was moved out of it"))).toBe(true)
    await access.stopped(PROJECT, 's3')
    await access.started(PROJECT, 's4')
    expect(generation(access)).toBe(two)
    access.close()
  })

  it("a session's start waits for its watch to decide what it looks for again (drain): a delete there keeps the generation, a move renews first, and what it leaves undecided counts as moved", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    // As the real watch: the drain decides what waits to be looked for again (after a while), or, here, may not.
    let events: MoveEvents | undefined
    let waiting: 'gone' | 'moved' | 'left undecided' | undefined
    let undecided = 0
    const modes: string[] = []
    const watchMoves = (_real: string, told: MoveEvents) => {
      events = told
      return {
        check: () => undefined,
        drain: async (mode?: string) => {
          modes.push(mode ?? 'wait')
          await new Promise((resolve) => setTimeout(resolve, 20))
          if (waiting === 'moved') events?.moved('kept-pending.txt')
          undecided = waiting === 'left undecided' ? 1 : 0
          waiting = undefined
        },
        close: () => undefined,
        cost: { lookups: 0, busyMs: 0, notes: 0, arrivals: 0, arrivalMs: 0 },
        get undecided() {
          return undecided
        },
      }
    }
    const { access, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [], watchMoves })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    expect(events).toBeDefined()
    modes.length = 0
    clock += 60_000
    // A file replaced while an antivirus held it: gone when looked for again; the session keeps the generation.
    waiting = 'gone'
    await access.started(PROJECT, 's2')
    expect(generation(access)).toBe(one)
    await access.stopped(PROJECT, 's2')
    clock += 60_000
    // A command kept the file it moved out delete pending: still held when looked for again, moved out, renewed first.
    waiting = 'moved'
    modes.length = 0
    await access.started(PROJECT, 's3')
    const two = generation(access)
    expect(two).not.toBe(one)
    expect(logs.some((line) => line.includes("renewed before this session's commands run: kept-pending.txt was moved out of it"))).toBe(true)
    // A renewing start waits once (its first drain); the renewal's own drains do not wait again (review L1).
    expect(modes).toEqual(['wait', 'covered', 'leave'])
    await access.stopped(PROJECT, 's3')
    clock += 60_000
    // A watch that leaves one undecided after its drain: moved, never a session started on it.
    waiting = 'left undecided'
    await access.started(PROJECT, 's4')
    expect(generation(access)).not.toBe(two)
    expect(logs.some((line) => line.includes('1 file or folder that left it or came into it could not be looked at again in time'))).toBe(true)
    access.close()
  })

  it('what its watch could not decide when looked for again (undecided) renews like a move, without looking through the protected paths again (that is for what came in unseen: unknown)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const listed: string[] = []
    const { access, watches, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [], protectedRecheckMs: 0, listFolder: async (path) => (listed.push(path), []) })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    watches.events(PROJECT)?.undecided?.('2 files or folders that left it and could not be told yet, more than Fieldbook looks for again')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(listed).toEqual([])
    clock += 60_000
    await access.started(PROJECT, 's2')
    expect(generation(access)).not.toBe(one)
    expect(logs.some((line) => line.includes('more than Fieldbook looks for again'))).toBe(true)
    await access.stopped(PROJECT, 's2')
    // The other: the protected paths are looked through again.
    watches.unknown(PROJECT)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(listed.length).toBeGreaterThan(0)
    access.close()
  })

  it('what its watch cannot tell (its notes overflowed, too many at once: an npm install) renews the folder once the session ends, and first at the next where that has not come', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    watches.unknown(PROJECT)
    expect(logs.some((line) => line.includes("what left it could not be told: more changed in it at once than Windows' notes could hold"))).toBe(true)
    await access.stopped(PROJECT, 's1')
    await access.started(PROJECT, 's2')
    const two = generation(access)
    expect(two).not.toBe(one)
    await access.stopped(PROJECT, 's2')
    watches.unknown(PROJECT)
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).not.toBe(two)
    access.close()
  })

  it('a move out told while a renewal runs counts toward the next one (it may have left after the new SID reached it)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    let during: (() => void) | undefined
    const hooked: AclBackend = { ...backend, write: async (path, change) => (path === PROJECT ? during?.() : undefined, backend.write(path, change)) }
    const { access, watches } = keeper(hooked, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.move(PROJECT, 'first.txt')
    during = () => watches.move(PROJECT, 'moved-meanwhile.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    during = undefined
    const renewed = generation(access)
    await access.started(PROJECT, 's2')
    expect(generation(access)).not.toBe(renewed)
    access.close()
  })

  it('repeated moves out while it stays idle back off: the second renewal no sooner than two minutes after the first', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.move(PROJECT, 'one.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    const first = generation(access)
    watches.move(PROJECT, 'two.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).toBe(first)
    clock += ROTATE_EVERY_MS - MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).not.toBe(first)
    access.close()
  })

  it("a move out of a .git counts like any other (the note's name is not trusted for an exemption: a command can name the object there in the same batch)", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, watches } = keeper(backend, { runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    watches.move(PROJECT, '.git\\objects\\pack')
    await access.started(PROJECT, 's2')
    expect(generation(access)).not.toBe(one)
    access.close()
  })

  it("tells each watch what is given where: a project inside another, whose permissions were not rewritten, inherits the outer one's SIDs as well as its own; the outer watch knows the inner project and its SIDs; a move into it makes it due too (F-R6 ARR-6)", async () => {
    const inner = `${PROJECT}\\packages\\app`
    const backend = memoryBackend({ [PROJECT]: BEFORE, [inner]: BEFORE })
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [] })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.started(inner, 's2')
    const sidOf = (real: string): string | undefined => access.record.projects.find((project) => project.real === real)?.ids.projectSid
    const [outerSid, innerSid] = [sidOf(PROJECT), sidOf(inner)]
    expect(innerSid).toBeDefined()
    expect(watches.events(PROJECT)?.expected?.()?.nested).toEqual([{ root: inner, projectSids: [innerSid, outerSid] }])
    expect(watches.events(PROJECT)?.expected?.()?.projectSids).toEqual([outerSid])
    expect(watches.events(inner)?.expected?.()?.projectSids).toEqual([innerSid, outerSid])
    expect(watches.events(inner)?.expected?.()?.nested).toEqual([])
    await access.stopped(PROJECT, 's1')
    await access.stopped(inner, 's2')
    // Something the outer watch saw come into the inner project with permissions of its own: both are due.
    watches.arrive(PROJECT, 'packages\\app\\x.js')
    await access.started(inner, 's3')
    expect(sidOf(inner)).not.toBe(innerSid)
    access.close()
  })

  it('a watch is told nothing to judge by (so it cannot tell, never "as it should be") until the sandbox accounts are read', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE })
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const watches = fakeWatches()
    const stateDir = mkdtempSync(join(testFolder(), 'fbwa-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    const access = new WindowsProjectAccess({ watchMoves: watches.open, backend, ids: async () => (await gate, { groupSid: GROUP, personSid: PERSON, accountSids: [] }), stateDir, log: () => undefined, runningCommands: async () => [] })
    await access.open()
    const started = access.started(PROJECT, 's1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(watches.events(PROJECT)?.expected?.()).toBeUndefined()
    release?.()
    await started
    expect(watches.events(PROJECT)?.expected?.()).toBeDefined()
    access.close()
  })

  it('something moved in with permissions of its own (an arrival) renews the folder like a move out', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [], accountSids: ['S-1-5-21-1-2-3-1011', 'S-1-5-21-1-2-3-1012'] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    // What the watch asks to tell an arrival by: the folder's project SID, the group, the sandbox accounts (an entry
    // for one lets its commands write), the projects recorded inside it (none here), and the protected names.
    const events = watches.events(PROJECT)
    expect(events?.expected?.()).toEqual({ projectSids: [projectWriteSid(PROJECT, one)], groupSid: GROUP, accountSids: ['S-1-5-21-1-2-3-1011', 'S-1-5-21-1-2-3-1012'], personSid: PERSON, nested: [] })
    expect(['.git\\hooks\\pre-commit', '.husky\\x', 'sub\\.GIT\\config', 'App.code-workspace'].map((name) => events?.protectedName?.(name))).toEqual([true, true, true, true])
    expect(['src\\a.ts', 'sub\\.husky\\x'].map((name) => events?.protectedName?.(name))).toEqual([false, false])
    await access.stopped(PROJECT, 's1')
    watches.arrive(PROJECT, '.git\\hooks\\pre-commit')
    expect(logs.some((line) => line.includes('.git\\hooks\\pre-commit came into it with permissions of its own'))).toBe(true)
    await access.started(PROJECT, 's2')
    expect(generation(access)).not.toBe(one)
    access.close()
  })

  it("a renewal at a session's start that fails is tried again once the folder is idle (not only at the next session)", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let refuse = false
    const flaky: AclBackend = { ...backend, write: async (path, change) => (refuse && path === PROJECT ? Promise.reject(new Error('Access is denied')) : backend.write(path, change)) }
    let clock = 1_000_000
    const { access, watches } = keeper(flaky, { now: () => clock, runningCommands: async () => [], retryMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    // Due at the next session for no move told (its watch failed: blind), and that renewal fails.
    watches.fail(PROJECT)
    refuse = true
    await access.started(PROJECT, 's2')
    refuse = false
    await access.stopped(PROJECT, 's2')
    clock += MOVE_SETTLE_MOST_MS
    await access.rotateIdle()
    expect(generation(access)).not.toBe(one)
    expect(access.record.projects[0]?.pendingProjectSid).toBeUndefined()
    access.close()
  })

  it('a backstop renewal comes once the generation is four hours old and the folder has been idle a minute; never during a session', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    clock += BACKSTOP_MS
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    await access.stopped(PROJECT, 's1')
    clock += BACKSTOP_IDLE_MS - 1
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    clock += 1
    await access.rotateIdle()
    const two = generation(access)
    expect(two).not.toBe(one)
    clock += BACKSTOP_MS - 1
    await access.rotateIdle()
    expect(generation(access)).toBe(two)
    access.close()
  })

  it("a failed watch's later close is not said (its idle timer goes with it), and a folder that cannot be watched is said once, not at every session", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [OTHER]: BEFORE, [`${OTHER}\\.git`]: BEFORE })
    const watches = fakeWatches()
    const { access, logs } = keeper(backend, { runningCommands: async () => [], watchIdleMs: 100, watches })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.fail(PROJECT)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(logs.some((line) => line.includes(`${PROJECT}: idle for`))).toBe(false)
    watches.refuse = true
    for (const session of ['s2', 's3', 's4']) {
      await access.started(OTHER, session)
      await access.stopped(OTHER, session)
    }
    expect(logs.filter((line) => line.includes(`${OTHER}: could not be watched`))).toHaveLength(1)
    access.close()
  })

  it('a look at held generations backs off to ten minutes at most, whatever the move timers are', () => {
    expect(heldBackoffMs(30_000, 0)).toBe(30_000)
    expect(heldBackoffMs(30_000, 3)).toBe(240_000)
    expect(heldBackoffMs(30_000, 10)).toBe(HELD_BACKOFF_MOST_MS)
    expect(HELD_BACKOFF_MOST_MS).toBe(10 * 60_000)
  })

  it('a renewal whose marker cannot be written (or that throws) leaves what it was to cover due, and tries again', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches, stateDir } = keeper(backend, { now: () => clock, runningCommands: async () => [], retryMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    watches.move(PROJECT, 'moved.txt')
    // The marker's name taken by a folder: its write fails (as a file held by another program would).
    const marker = join(accessMarkersDir(stateDir), projectWriteSid(PROJECT))
    rmSync(marker, { force: true })
    mkdirSync(marker)
    writeFileSync(join(marker, 'x'), 'x')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    rmSync(marker, { recursive: true, force: true })
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).not.toBe(one)
    access.close()
  })

  it('a session that joins while another session runs a turn in the folder does not renew it mid-turn; it is renewed once that turn ends', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    watches.move(PROJECT, 'moved-during.txt')
    // A subagent, or a second session, begins while s1's turn runs.
    await access.started(PROJECT, 'sub')
    expect(generation(access)).toBe(one)
    expect(logs.some((line) => line.includes("not renewed now, as another session's turn runs there: renewed once it ends"))).toBe(true)
    await access.stopped(PROJECT, 'sub')
    await access.stopped(PROJECT, 's1')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).not.toBe(one)
    access.close()
  })

  it('tells the watch every SID a thing may inherit while a renewal runs or a command of an older generation is held: the generation\'s, the pending one, the held ones', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    let running: RunningCommand[] = []
    const { access, watches } = keeper(backend, { now: () => clock, runningCommands: async () => running, heldCheckMs: 60_000_000 })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = String(generation(access))
    await access.stopped(PROJECT, 's1')
    running = [{ file: `${projectMarkerName(PROJECT)}.run-${one}-x`, generation: one }]
    let during: readonly string[] | undefined
    const events = watches.events(PROJECT)
    watches.move(PROJECT, 'moved.txt')
    clock += MOVE_SETTLE_MS
    const original = backend.write
    backend.write = async (path, change) => {
      if (path === PROJECT && during === undefined) during = events?.expected?.()?.projectSids
      return original(path, change)
    }
    await access.rotateIdle()
    const two = String(generation(access))
    expect(during).toEqual(expect.arrayContaining([projectWriteSid(PROJECT, one), access.record.projects[0]?.ids.projectSid ?? '']))
    expect(events?.expected?.()?.projectSids).toEqual([projectWriteSid(PROJECT, two), projectWriteSid(PROJECT, one)])
    access.close()
  })

  it('no renewal while a session in Full access runs a turn in the folder, nor a backstop where the folder is not watched', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const { access, watches } = keeper(backend, { now: () => clock, runningCommands: async () => [] })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    await access.unsandboxedStarted(PROJECT, 'full')
    watches.move(PROJECT, 'moved.txt')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    expect(generation(access)).toBe(one)
    await access.stopped(PROJECT, 'full')
    await access.rotateIdle()
    const two = generation(access)
    expect(two).not.toBe(one)
    // Its watch failed: the next session renews it first, so no backstop meanwhile.
    watches.fail(PROJECT)
    clock += BACKSTOP_MS + BACKSTOP_IDLE_MS
    await access.rotateIdle()
    expect(generation(access)).toBe(two)
    access.close()
  })

  it("when its watch cannot tell what came, looks through the folder's protected paths again at once and denies what lacks its deny (F-R6 ARR-2)", async () => {
    const envrc = `${PROJECT}\\.envrc`
    const backend = memoryBackend({ [PROJECT]: BEFORE, [envrc]: `D:AI(A;;FA;;;AU)(A;ID;0x1301bf;;;S-1-4-1-2-3)` })
    const listFolder = async (path: string): Promise<readonly FolderEntry[]> => (path === PROJECT ? [{ name: '.envrc', kind: 'file' }, { name: 'src', kind: 'directory' }] : [])
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [], accountSids: [], listFolder, kindOf: async () => undefined })
    await access.open()
    await access.started(PROJECT, 's1')
    watches.unknown(PROJECT)
    await access.settled()
    expect(backend.state.get(envrc)).toMatch(new RegExp(`^D:AI\\(D;;0xd0156;;;${GROUP}\\)`))
    expect(access.record.projects[0]?.protected.some((entry) => entry.path === envrc)).toBe(true)
    expect(logs.some((line) => line.includes('protected paths were looked through again: 1 denied'))).toBe(true)
    await access.stopped(PROJECT, 's1')
    access.close()
  })

  it('a folder that came under a protected name: what is in it with entries of its own that let a write before the deny gets the deny too', async () => {
    const husky = `${PROJECT}\\.husky`
    const hook = `${husky}\\pre-commit`
    const plain = `${husky}\\inherits.sh`
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [husky]: `D:AI(A;ID;0x1301bf;;;S-1-4-1-2-3)`, [hook]: `D:AI(A;;FA;;;AU)(A;ID;0x1301bf;;;S-1-4-1-2-3)`, [plain]: `D:AI(D;ID;0xd0156;;;${GROUP})(A;ID;0x1301bf;;;S-1-4-1-2-3)` })
    const listFolder = async (path: string): Promise<readonly FolderEntry[]> => (path === husky ? [{ name: 'pre-commit', kind: 'file' }, { name: 'inherits.sh', kind: 'file' }] : [])
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [], listFolder, kindOf: async (path) => (path === husky ? 'directory' : 'file') })
    await access.open()
    await access.started(PROJECT, 's1')
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(backend.state.get(husky)).toContain(`(D;OICI;0xd0156;;;${GROUP})`)
    expect(backend.state.get(hook)).toMatch(new RegExp(`^D:AI\\(D;;0xd0156;;;${GROUP}\\)`))
    expect(backend.state.get(plain)).toBe(`D:AI(D;ID;0xd0156;;;${GROUP})(A;ID;0x1301bf;;;S-1-4-1-2-3)`)
    await access.stopped(PROJECT, 's1')
    access.close()
  })

  it("gives the deny at once even while another folder's work holds the lock all folders share (F-R6 ARR-3), and records it again in the folder's own turn", async () => {
    const other = 'C:\\Users\\you\\other'
    const hook = `${PROJECT}\\.git\\hooks\\pre-commit`
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const base = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [hook]: `D:AI(A;ID;0x1301bf;;;S-1-4-1-2-3)`, [other]: BEFORE })
    let blocking = false
    const backend: AclBackend & { readonly state: Map<string, string> } = { ...base, state: base.state, read: base.read, write: async (path, change) => { if (blocking && path === other) await held; return base.write(path, change) } }
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [], kindOf: async () => 'file' })
    await access.open()
    await access.started(PROJECT, 's1')
    blocking = true
    const otherStarted = access.started(other, 'o1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    watches.arrive(PROJECT, '.git\\hooks\\pre-commit', true)
    for (let wait = 0; wait < 50 && !(backend.state.get(hook) ?? '').includes(GROUP); wait += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(backend.state.get(hook)).toMatch(new RegExp(`\\(D;;[^;]*;;;${GROUP}\\)`))
    release?.()
    await otherStarted
    await access.settled()
    expect(access.record.projects.find((project) => project.real === PROJECT)?.protected.some((entry) => entry.path === hook)).toBe(true)
    access.close()
  })

  it('says, once the folder is renewed, what came in with permissions of its own that the renewal did not change (F-R6 ARR-7)', async () => {
    const odd = `${PROJECT}\\odd.txt`
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [odd]: `D:PAI(A;ID;FA;;;WD)` })
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [], accountSids: [], kindOf: async () => 'file' })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.arrive(PROJECT, 'odd.txt')
    await access.started(PROJECT, 's2')
    await access.settled()
    expect(logs.some((line) => line.includes("keep permissions of their own that a renewal does not change") && line.includes('odd.txt'))).toBe(true)
    expect(access.findings().find((finding) => finding.message.includes('odd.txt'))?.code).toBe('windows-access-incomplete')
    await access.stopped(PROJECT, 's2')
    access.close()
  })

  it('gives what came under a protected name its deny at once (recorded, for Forget), not through a link', async () => {
    const hook = `${PROJECT}\\.git\\hooks\\pre-commit`
    const linked = `${PROJECT}\\.envrc`
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [hook]: `D:AI(A;ID;0x1301bf;;;S-1-4-1-2-3)`, [linked]: BEFORE })
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [], kindOf: async (path) => (path === linked ? 'link' : 'file') })
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    watches.arrive(PROJECT, '.git\\hooks\\pre-commit', true)
    watches.arrive(PROJECT, '.envrc', true)
    await access.settled()
    expect(backend.state.get(hook)).toMatch(new RegExp(`\\(D;;[^;]*;;;${GROUP}\\)`))
    expect(access.record.projects[0]?.protected.some((entry) => entry.path === hook)).toBe(true)
    expect(backend.state.get(linked)).toBe(BEFORE)
    expect(logs.some((line) => line.includes('came under a protected name: denied to the sandbox now'))).toBe(true)
    expect((await removeAllAccess(backend, access.record)).failed).toEqual([])
    expect(backend.state.get(hook)).not.toContain(GROUP)
    access.close()
  })

  it("where a folder cannot be watched: by default each first turn after an idle spell renews it first (not one that joins a running turn), and doctor says so; at renewAfterTurns no turn waits, and it is renewed once each turn ends", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    let mode: 'renewBeforeCommands' | 'renewAfterTurns' = 'renewBeforeCommands'
    const watches = fakeWatches()
    watches.refuse = true
    const { access } = keeper(backend, { now: () => clock, runningCommands: async () => [], watches, unwatchedFolders: async () => mode })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    expect(access.findings().find((finding) => finding.code === 'windows-access-unwatched')?.message).toMatch(/renewBeforeCommands \(the default\).*0\.4 ms a file.*NTFS/)
    await access.started(PROJECT, 'sub')
    expect(generation(access)).toBe(one)
    await access.stopped(PROJECT, 'sub')
    await access.stopped(PROJECT, 's1')
    clock += 60_000
    await access.started(PROJECT, 's2')
    const two = generation(access)
    expect(two).not.toBe(one)
    await access.stopped(PROJECT, 's2')
    mode = 'renewAfterTurns'
    clock += 60_000
    await access.started(PROJECT, 's3')
    expect(generation(access)).toBe(two)
    expect(access.findings().find((finding) => finding.code === 'windows-access-unwatched')?.message).toMatch(/renewAfterTurns.*stays writable by the next turn/)
    await access.stopped(PROJECT, 's3')
    clock += MOVE_SETTLE_MS
    await access.rotateIdle()
    const three = generation(access)
    expect(three).not.toBe(two)
    clock += 60_000
    await access.started(PROJECT, 's4')
    expect(generation(access)).toBe(three)
    access.close()
  })

  it('watches a folder from its first session on, through its sessions, one watch; closed once idle an hour (the next session renews first, watched again), at Forget and when the supervisor stops', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [OTHER]: BEFORE, [`${OTHER}\\.git`]: BEFORE })
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [], watchIdleMs: 100 })
    await access.open()
    expect(watches.isOpen(PROJECT)).toBe(false)
    await access.started(PROJECT, 's1')
    await access.started(PROJECT, 's2')
    expect(watches.isOpen(PROJECT)).toBe(true)
    await access.stopped(PROJECT, 's1')
    await access.stopped(PROJECT, 's2')
    expect(access.watching(PROJECT)).toBe(true)
    await access.started(PROJECT, 's3')
    const kept = generation(access)
    await access.stopped(PROJECT, 's3')
    expect(watches.opened).toEqual([PROJECT])
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(watches.isOpen(PROJECT)).toBe(false)
    expect(logs.some((line) => line.includes('no longer watched (the folders above it can be renamed again)'))).toBe(true)
    await access.started(PROJECT, 's4')
    expect(generation(access)).not.toBe(kept)
    expect(watches.isOpen(PROJECT)).toBe(true)
    expect(logs.some((line) => line.includes("renewed before this session's commands run: it was not watched for a while"))).toBe(true)
    await access.stopped(PROJECT, 's4')
    expect(await access.forget(PROJECT)).toEqual([])
    expect(watches.isOpen(PROJECT)).toBe(false)
    await access.started(OTHER, 's5')
    await access.stopped(OTHER, 's5')
    expect(watches.isOpen(OTHER)).toBe(true)
    access.close()
    expect(watches.isOpen(OTHER)).toBe(false)
  })

  it("where a folder cannot be watched (not NTFS), doctor says so and each session there renews first; a watch that fails makes the next session renew first, and is opened again", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let clock = 1_000_000
    const watches = fakeWatches()
    watches.refuse = true
    const { access, logs } = keeper(backend, { now: () => clock, runningCommands: async () => [], watches })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(access.findings().map((finding) => finding.code)).toContain('windows-access-unwatched')
    expect(logs.some((line) => line.includes('could not be watched for what is moved out of it'))).toBe(true)
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    clock += 1000
    await access.started(PROJECT, 's2')
    const two = generation(access)
    expect(two).not.toBe(one)
    await access.stopped(PROJECT, 's2')
    watches.refuse = false
    await access.started(PROJECT, 's3')
    const three = generation(access)
    expect(three).not.toBe(two)
    expect(access.findings().map((finding) => finding.code)).not.toContain('windows-access-unwatched')
    await access.stopped(PROJECT, 's3')
    await access.started(PROJECT, 's4')
    expect(generation(access)).toBe(three)
    await access.stopped(PROJECT, 's4')
    watches.fail(PROJECT)
    expect(logs.some((line) => line.includes('its watch stopped (Windows error 5)'))).toBe(true)
    await access.started(PROJECT, 's5')
    expect(generation(access)).not.toBe(three)
    expect(watches.isOpen(PROJECT)).toBe(true)
    access.close()
  })

  it('without a watch at all, every session after a pause renews first (the safe side)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access } = keeper(backend, { runningCommands: async () => [], watchMoves: undefined })
    await access.open()
    await access.started(PROJECT, 's1')
    const one = generation(access)
    await access.stopped(PROJECT, 's1')
    await access.started(PROJECT, 's2')
    expect(generation(access)).not.toBe(one)
    access.close()
  })
})

/** A link as the stand-in for AclBackend.linkAt has it: its owner, whether it leads to a folder, its identity. */
interface FakeLink {
  readonly owner?: string | undefined
  readonly directory: boolean
  readonly identity?: string
}

/**
 * A memory backend with links (AclBackend.linkAt as the native one: what is at the name itself, and what `decide` says
 * done to it); `hold` makes removing or renaming one fail (a command holding it open without sharing its removal).
 * What a link leads to is in `state` under its own path, never touched by linkAt.
 */
function withLinks(backend: ReturnType<typeof memoryBackend>, links: Map<string, FakeLink>, { hold, directories = new Set(), unlooked }: { hold?: (path: string) => boolean; directories?: ReadonlySet<string>; unlooked?: (path: string) => boolean } = {}): ReturnType<typeof memoryBackend> {
  return {
    ...backend,
    state: backend.state,
    async linkAt(path, _root, decide) {
      if (unlooked?.(path) === true) throw Object.assign(new Error('Windows error 32 (a sharing violation) on a folder on the way'), { code: 32 })
      const link = links.get(path)
      if (link === undefined) return backend.state.has(path) ? { found: { link: false, directory: directories.has(path) }, done: 'kept' } : 'gone'
      const found = { link: true, directory: link.directory, owner: link.owner, ...(link.identity === undefined ? {} : { identity: link.identity }) }
      const action = await decide(found)
      if (action === 'keep') return { found, done: 'kept' }
      if (hold?.(path) === true) throw Object.assign(new Error('Windows error 32 (a sharing violation)'), { code: 32 })
      links.delete(path)
      if (action !== 'remove') links.set(`${path.slice(0, path.lastIndexOf('\\'))}\\${action.aside}`, link)
      return { found, done: action === 'remove' ? 'removed' : 'aside' }
    },
  }
}

describe('links at protected names (F-R7-ARRIVAL-1)', () => {
  const SANDBOX = 'S-1-5-21-1-2-3-1020'
  const TARGET = `${PROJECT}\\hook-target`
  const TARGET_DACL = `D:AI(A;ID;0x1301bf;;;S-1-4-1-2-3)`

  it('removes a junction a command made at .husky as soon as the watch tells it came, never what it leads to; said in the log and in doctor', async () => {
    const husky = `${PROJECT}\\.husky`
    const links = new Map<string, FakeLink>([[husky, { owner: SANDBOX, directory: true }]])
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [TARGET]: TARGET_DACL }), links)
    const { access, watches, logs } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], readLink: async () => TARGET })
    await access.open()
    await access.started(PROJECT, 's1')
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(links.has(husky)).toBe(false)
    expect(backend.state.get(TARGET)).toBe(TARGET_DACL)
    expect(logs.some((line) => line.includes('.husky (to "C:\\Users\\you\\proj\\hook-target"): a link a command made, removed'))).toBe(true)
    expect(access.findings().find((finding) => finding.code === 'windows-access-link')?.message).toContain('Fieldbook removed the link (not what it led to)')
    await access.stopped(PROJECT, 's1')
    access.close()
  })

  it("moves aside a link of the person's that comes to a protected name while watched (a command can rename one there); keeps the one found as a session starts, its deny on the link itself, and says so", async () => {
    const vscode = `${PROJECT}\\.vscode`
    const husky = `${PROJECT}\\.husky`
    const links = new Map<string, FakeLink>([[vscode, { owner: PERSON, directory: true, identity: 'v:1' }]])
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [vscode]: BEFORE }), links)
    const scan = async (folder: string): Promise<ProjectScan> => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [], links: [...links.keys()].filter((path) => path === vscode).map((path) => ({ path, kind: 'top' as const, directory: true })) })
    const { access, watches, marker } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], scan, readLink: async () => 'D:\\shared\\settings' })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^ready /)
    expect(links.has(vscode)).toBe(true)
    // Its deny on the link itself, not carried down (it has nothing in it), recorded as a link's, with its identity.
    expect(backend.state.get(vscode)).toMatch(new RegExp(`^D:AI\\(D;;0xd0156;;;${GROUP}\\)`))
    expect(access.record.projects[0]?.protected.find((entry) => entry.path === vscode)).toMatchObject({ link: true, identity: 'v:1' })
    expect(access.findings().some((finding) => finding.code === 'windows-access-link' && finding.message.includes('.vscode is a link at a protected name that was there when Fieldbook first prepared the folder'))).toBe(true)
    // The same link told again (its name added back): kept. Another of the person's renamed to .husky: moved aside.
    watches.arrive(PROJECT, '.vscode', true)
    links.set(husky, { owner: PERSON, directory: true, identity: 'h:2' })
    // (The folder is due by now: as the real watch, what comes under a protected name is still told: wantedWhileDue.)
    watches.events(PROJECT)?.arrived?.('.husky', true)
    await access.settled()
    expect(links.has(vscode)).toBe(true)
    expect(links.has(husky)).toBe(false)
    expect([...links.keys()].some((path) => path.startsWith(`${husky}.fieldbook-quarantine-`))).toBe(true)
    await access.stopped(PROJECT, 's1')
    // Forget takes the link's deny back, from the link itself.
    expect((await removeAllAccess(backend, access.record)).failed).toEqual([])
    expect(backend.state.get(vscode)).not.toContain(GROUP)
    access.close()
  })

  it("removes, as a session starts, a link a command made at a protected name while no watch saw it (a .git link at any depth), before the folder's commands run", async () => {
    const nested = `${PROJECT}\\packages\\app\\.git`
    const links = new Map<string, FakeLink>([[nested, { owner: SANDBOX, directory: true }]])
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }), links)
    const scan = async (folder: string): Promise<ProjectScan> => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 3, partial: false, unreadable: [], links: links.has(nested) ? [{ path: nested, kind: 'git', directory: true }] : [] })
    const { access, marker } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], scan })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(links.has(nested)).toBe(false)
    expect(marker(PROJECT)).toMatch(/^ready /)
    access.close()
  })

  it("stops the folder's commands and keeps new ones from running where a command's link cannot be taken off its name (held open without sharing its removal); a session's start that can take it off lets them run again", async () => {
    const husky = `${PROJECT}\\.husky`
    const links = new Map<string, FakeLink>([[husky, { owner: SANDBOX, directory: true }]])
    let holding = true
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }), links, { hold: () => holding })
    const generationNow = (): string => access.record.projects[0]?.generation ?? ''
    const running: RunningCommand[] = []
    const ended: string[] = []
    const scan = async (folder: string): Promise<ProjectScan> => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [], links: links.has(husky) ? [{ path: husky, kind: 'top', directory: true }] : [] })
    const { access, watches, marker, logs } = keeper(backend, { runningCommands: async () => running, accountSids: [SANDBOX], scan, stopCommand: async (each) => (ended.push(each.file), 'stopped') })
    await access.open()
    links.delete(husky)
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^ready /)
    running.push({ file: 'r1', generation: generationNow(), command: 'pwsh -c loop' } as RunningCommand)
    links.set(husky, { owner: SANDBOX, directory: true })
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(links.has(husky)).toBe(true)
    expect(ended).toContain('r1')
    expect(marker(PROJECT)).toMatch(/^failed /)
    expect(logs.some((line) => line.includes('could not be taken off it'))).toBe(true)
    await access.stopped(PROJECT, 's1')
    // Still held at the next session's start: its commands do not run.
    running.splice(0)
    await access.started(PROJECT, 's2')
    expect(marker(PROJECT)).toMatch(/^failed /)
    await access.stopped(PROJECT, 's2')
    holding = false
    await access.started(PROJECT, 's3')
    expect(links.has(husky)).toBe(false)
    expect(marker(PROJECT)).toMatch(/^ready /)
    access.close()
  }, 20_000)

  it("removes a command's link found when its watch could not tell what came (a top protected name), and one in a folder that came under a protected name", async () => {
    const envrc = `${PROJECT}\\.envrc`
    const devcontainer = `${PROJECT}\\.devcontainer`
    const inner = `${devcontainer}\\devcontainer.json`
    const links = new Map<string, FakeLink>([[envrc, { owner: SANDBOX, directory: false }], [inner, { owner: undefined, directory: false }]])
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [devcontainer]: `D:AI(A;ID;0x1301bf;;;S-1-4-1-2-3)` }), links, { directories: new Set([devcontainer]) })
    const listFolder = async (path: string): Promise<readonly FolderEntry[]> => (path === PROJECT ? [{ name: '.envrc', kind: 'link' }] : path === devcontainer ? [{ name: 'devcontainer.json', kind: 'link' }] : [])
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], listFolder, kindOf: async (path) => (path === devcontainer ? 'directory' : 'file') })
    await access.open()
    await access.started(PROJECT, 's1')
    watches.unknown(PROJECT)
    watches.events(PROJECT)?.arrived?.('.devcontainer', true)
    await access.settled()
    expect(links.has(envrc)).toBe(false)
    // Its owner could not be read: taken for a command's.
    expect(links.has(inner)).toBe(false)
    expect(backend.state.get(devcontainer)).toContain(`(D;OICI;0xd0156;;;${GROUP})`)
    await access.stopped(PROJECT, 's1')
    access.close()
  })
})

describe('links at protected names: the reviews of the fix (REVIEW-links-systematic, -adversarial)', () => {
  it('H2: of the notes, takes the attribute changes under a protected name (one per object), not git\'s own churn in .git, nor ordinary names', () => {
    const protectedName = (path: string): boolean => path.toLowerCase().split('\\').includes('.git') || path.toLowerCase().startsWith('.husky')
    const notes: NameChange[] = [
      { action: FILE_ACTION.modified, fileId: 1n, name: '.husky' },
      { action: FILE_ACTION.modified, fileId: 1n, name: '.husky' },
      { action: FILE_ACTION.modified, fileId: 2n, name: '.git\\hooks' },
      { action: FILE_ACTION.modified, fileId: 3n, name: '.git\\objects\\ab\\cdef' },
      { action: FILE_ACTION.modified, fileId: 4n, name: 'src\\a.js' },
      { action: FILE_ACTION.added, fileId: 5n, name: '.husky\\pre-commit' },
    ]
    expect(changedUnderProtected(notes, protectedName).map((note) => note.name)).toEqual(['.husky', '.git\\hooks'])
  })

  const SANDBOX = 'S-1-5-21-1-2-3-1020'
  const HUSKY = `${PROJECT}\\.husky`
  const scanOf = (links: Map<string, FakeLink>) => async (folder: string): Promise<ProjectScan> => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [], links: [...links.keys()].filter((path) => path.slice(0, path.lastIndexOf('\\')) === folder).map((path) => ({ path, kind: 'top' as const, directory: true })) })

  it('ADV-1 / H1: a link not made by a command, new at a later session start (its removal held off before), is not kept: moved aside or, held, the folder stays failed', async () => {
    const links = new Map<string, FakeLink>()
    let holding = true
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [HUSKY]: BEFORE }), links, { hold: () => holding })
    const running: RunningCommand[] = []
    const { access, watches, marker } = keeper(backend, { runningCommands: async () => running, accountSids: [SANDBOX], scan: scanOf(links), stopCommand: async () => 'stopped' as const })
    await access.open()
    await access.started(PROJECT, 's1')
    running.push({ file: 'r1', generation: access.record.projects[0]?.generation ?? '', command: 'x' } as RunningCommand)
    links.set(HUSKY, { owner: PERSON, directory: true, identity: 'p:9' })
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(marker(PROJECT)).toMatch(/^failed /)
    await access.stopped(PROJECT, 's1')
    running.splice(0)
    await access.started(PROJECT, 's2')
    expect(marker(PROJECT)).toMatch(/^failed /)
    expect(access.record.projects[0]?.protected.some((entry) => entry.path === HUSKY && entry.link === true)).toBe(false)
    await access.stopped(PROJECT, 's2')
    holding = false
    await access.started(PROJECT, 's3')
    expect(links.has(HUSKY)).toBe(false)
    expect([...links.keys()].some((path) => path.startsWith(`${HUSKY}.fieldbook-quarantine-`))).toBe(true)
    expect(marker(PROJECT)).toMatch(/^ready /)
    await access.stopped(PROJECT, 's3')
    access.close()
  }, 30_000)

  it('ADV-2: where the folder cannot be watched, a link of the person\'s a command renamed to .husky is moved aside at the next session start', async () => {
    const links = new Map<string, FakeLink>()
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [HUSKY]: BEFORE }), links)
    const { access, marker } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], scan: scanOf(links), watchMoves: () => { throw new Error('not NTFS') } })
    await access.open()
    await access.started(PROJECT, 's1')
    links.set(HUSKY, { owner: PERSON, directory: true, identity: 'p:9' })
    await access.stopped(PROJECT, 's1')
    await access.started(PROJECT, 's2')
    expect(links.has(HUSKY)).toBe(false)
    expect(marker(PROJECT)).toMatch(/^ready /)
    await access.stopped(PROJECT, 's2')
    access.close()
  })

  it('ADV-3 / M6: a look through the protected paths asked for within the cooldown (a second flood) waits for its end, and is not dropped', async () => {
    const links = new Map<string, FakeLink>()
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }), links)
    const listFolder = async (path: string): Promise<readonly FolderEntry[]> => (path === PROJECT && links.has(HUSKY) ? [{ name: '.husky', kind: 'link' }] : [])
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], listFolder, kindOf: async () => 'directory', protectedRecheckMs: 300 })
    await access.open()
    await access.started(PROJECT, 's1')
    watches.unknown(PROJECT)
    await access.settled()
    links.set(HUSKY, { owner: SANDBOX, directory: true })
    watches.events(PROJECT)?.unknown('a second flood')
    await access.settled()
    expect(links.has(HUSKY)).toBe(true)
    for (let wait = 0; wait < 40 && links.has(HUSKY); wait += 1) await new Promise((resolve) => setTimeout(resolve, 25))
    expect(links.has(HUSKY)).toBe(false)
    await access.stopped(PROJECT, 's1')
    access.close()
  })

  it('M3: a link that could not even be looked at as a session starts keeps the folder failed (fail safe)', async () => {
    const links = new Map<string, FakeLink>([[HUSKY, { owner: SANDBOX, directory: true }]])
    let unreadable = true
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }), links, { unlooked: (path) => unreadable && path === HUSKY })
    const { access, marker } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], scan: scanOf(links), kindOf: async () => 'link' })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^failed /)
    await access.stopped(PROJECT, 's1')
    unreadable = false
    await access.started(PROJECT, 's2')
    expect(links.has(HUSKY)).toBe(false)
    expect(marker(PROJECT)).toMatch(/^ready /)
    access.close()
  }, 20_000)

  it('M4: a stuck link is tried again once the folder\'s commands are stopped; where they cannot be told, none is stopped and the folder stays failed', async () => {
    const links = new Map<string, FakeLink>()
    let holding = true
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }), links, { hold: () => holding })
    let running: RunningCommand[] | 'unknown' = []
    const ended: string[] = []
    const { access, watches, marker, logs } = keeper(backend, { runningCommands: async () => running, accountSids: [SANDBOX], scan: scanOf(links), stopCommand: async (each) => ((holding = false), ended.push(each.file), 'stopped' as const) })
    await access.open()
    await access.started(PROJECT, 's1')
    running = [{ file: 'r1', generation: access.record.projects[0]?.generation ?? '', command: 'x' } as RunningCommand]
    links.set(HUSKY, { owner: SANDBOX, directory: true })
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(ended).toContain('r1')
    expect(links.has(HUSKY)).toBe(false)
    expect(logs.some((line) => line.includes('taken off its protected name once the folder\'s commands were stopped'))).toBe(true)
    await access.stopped(PROJECT, 's1')
    await access.started(PROJECT, 's2')
    expect(marker(PROJECT)).toMatch(/^ready /)
    holding = true
    running = 'unknown'
    ended.length = 0
    links.set(HUSKY, { owner: SANDBOX, directory: true })
    watches.events(PROJECT)?.arrived?.('.husky', true)
    await access.settled()
    expect(ended).toEqual([])
    expect(links.has(HUSKY)).toBe(true)
    expect(marker(PROJECT)).toMatch(/^failed /)
    await access.stopped(PROJECT, 's2')
    access.close()
  }, 30_000)

  it('low 8: a link owned by another account (not a sandbox one) is moved aside, never deleted', async () => {
    const links = new Map<string, FakeLink>()
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE }), links)
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], scan: scanOf(links) })
    await access.open()
    await access.started(PROJECT, 's1')
    links.set(HUSKY, { owner: 'S-1-5-21-1-2-3-1500', directory: true, identity: 'o:1' })
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(links.has(HUSKY)).toBe(false)
    expect([...links.values()].some((link) => link.identity === 'o:1')).toBe(true)
    await access.stopped(PROJECT, 's1')
    access.close()
  })

  it('H2: a protected folder made a junction in place (no name changed) is taken off its name by the look again after its deny, and by the look as a session ends', async () => {
    const links = new Map<string, FakeLink>()
    const backend = withLinks(memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [HUSKY]: `D:AI(A;ID;0x1301bf;;;S-1-4-1-2-3)` }), links, { directories: new Set([HUSKY]) })
    const listFolder = async (path: string): Promise<readonly FolderEntry[]> => (path === PROJECT ? [{ name: '.husky', kind: links.has(HUSKY) ? 'link' : 'directory' }] : [])
    const { access, watches } = keeper(backend, { runningCommands: async () => [], accountSids: [SANDBOX], scan: scanOf(links), listFolder })
    await access.open()
    await access.started(PROJECT, 's1')
    watches.arrive(PROJECT, '.husky', true)
    await access.settled()
    expect(backend.state.get(HUSKY)).toContain(`(D;OICI;0xd0156;;;${GROUP})`)
    // Through the handle the command kept: made a junction, its name unchanged (no note).
    links.set(HUSKY, { owner: SANDBOX, directory: true })
    for (let wait = 0; wait < 80 && links.has(HUSKY); wait += 1) await new Promise((resolve) => setTimeout(resolve, 25))
    expect(links.has(HUSKY)).toBe(false)
    // Again, after the looks again: the session's end finds it.
    links.set(HUSKY, { owner: SANDBOX, directory: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await access.stopped(PROJECT, 's1')
    expect(links.has(HUSKY)).toBe(false)
    access.close()
  }, 20_000)
})

describe("the runner's notes", () => {
  it('go to the log, oldest first, each once, and anything else in their folder is left alone', async () => {
    const { access, stateDir, logs } = keeper(memoryBackend({}))
    expect(await access.collectRunnerNotes()).toBe(0)
    const folder = join(accessMarkersDir(stateDir), WINDOWS_RUNNER_NOTES_NAME)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '1700000000500-0a0b0c0d.txt'), "the sandbox's second stage ended before it started the command (exit code 0xC0000142)\n")
    writeFileSync(join(folder, '1700000000000-01020304.txt'), 'koffi cannot be loaded\n')
    writeFileSync(join(folder, 'other.txt'), 'not a note')
    expect(await access.collectRunnerNotes()).toBe(2)
    expect(logs).toEqual([
      'windows runner: a command did not run (2023-11-14T22:13:20.000Z): koffi cannot be loaded',
      "windows runner: a command did not run (2023-11-14T22:13:20.500Z): the sandbox's second stage ended before it started the command (exit code 0xC0000142)",
    ])
    expect(readdirSync(folder)).toEqual(['other.txt'])
    expect(await access.collectRunnerNotes()).toBe(0)
    expect(logs).toHaveLength(2)
  })

  it('says at most 20 at each look, counts the rest, and removes them all', async () => {
    const { access, stateDir, logs } = keeper(memoryBackend({}))
    const folder = join(accessMarkersDir(stateDir), WINDOWS_RUNNER_NOTES_NAME)
    mkdirSync(folder, { recursive: true })
    for (let index = 0; index < 25; index += 1) writeFileSync(join(folder, `${String(1700000000000 + index)}-0000000${String(index % 10)}.txt`), `failure ${String(index)}\n`)
    expect(await access.collectRunnerNotes()).toBe(20)
    expect(logs).toHaveLength(21)
    expect(logs[0]).toMatch(/: failure 0$/)
    expect(logs[19]).toMatch(/: failure 19$/)
    expect(logs[20]).toBe('windows runner: and 5 more commands did not run, not said one by one')
    expect(readdirSync(folder)).toEqual([])
  })
})

describe('setup and uninstall', () => {
  it("re-applies every recorded folder under the group's new SID with the reads, and uninstall takes all of it back", async () => {
    // C:\Users as Windows has it (Users may read it); the profile, the person's alone: the way to PROJECT is given it.
    const backend = memoryBackend({ 'C:\\Users': 'D:(A;;0x1200a9;;;BU)', 'C:\\Users\\you': BEFORE, [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, 'C:\\Users\\you\\AppData': BEFORE, 'C:\\Users\\you\\AppData\\Local': BEFORE, 'C:\\Users\\you\\AppData\\Local\\Fieldbook': BEFORE, 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data': BEFORE, 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node': BEFORE })
    const { access } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    await access.settled()
    const newGroup = 'S-1-5-21-1-2-3-2020'
    const home = 'C:\\Users\\you'
    const scan = async (folder: string): Promise<ProjectScan> => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] })
    const { record, failed } = await reapplyAccess(backend, access.record, { groupSid: newGroup, personSid: PERSON, home, readFolders: [`${home}\\AppData\\Local\\Fieldbook\\data\\node`], scan })
    expect(failed).toEqual([])
    for (const text of backend.state.values()) expect(text).not.toContain(GROUP)
    expect(backend.state.get(PROJECT)).toContain(newGroup)
    expect(backend.state.get(`${home}\\AppData`)).toContain(`(A;;0x100080;;;${newGroup})`)
    // AppData, Local, Fieldbook, data and node (the reads), and the profile (on the way to PROJECT).
    expect(record.reads.map((entry) => entry.path)).toContain('C:\\Users\\you')
    expect(record.reads).toHaveLength(6)
    const removed = await removeAllAccess(backend, record)
    expect(removed.failed).toEqual([])
    expect(removed.record).toEqual({ v: 1, projects: [], reads: [] })
    for (const [path, text] of backend.state) expect(text).toBe(path === 'C:\\Users' ? 'D:(A;;0x1200a9;;;BU)' : BEFORE)
  })

  it('adds SYNCHRONIZE on the folders on the way where an earlier setup gave their attributes alone, and uninstall takes both back', async () => {
    const home = 'C:\\Users\\you'
    const way = [`${home}\\AppData`, `${home}\\AppData\\Local`, `${home}\\AppData\\Local\\Fieldbook`, `${home}\\AppData\\Local\\Fieldbook\\data`]
    const node = `${home}\\AppData\\Local\\Fieldbook\\data\\node`
    // What a setup before this change left: FILE_READ_ATTRIBUTES alone on each folder on the way, recorded.
    const earlier = `D:AI(A;;0x80;;;${GROUP})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`
    const backend = memoryBackend({ ...Object.fromEntries(way.map((path) => [path, earlier])), [node]: `D:AI(A;OICI;0x1200a9;;;${GROUP})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})` })
    const record = { v: 1 as const, projects: [], reads: [...way.map((path) => ({ path, added: [`(A;;0x80;;;${GROUP})`] })), { path: node, added: [`(A;OICI;0x1200a9;;;${GROUP})`] }] }
    const again = await reapplyAccess(backend, record, { groupSid: GROUP, personSid: PERSON, home, readFolders: [node] })
    expect(again.failed).toEqual([])
    for (const path of way) {
      expect(backend.state.get(path)).toContain(`(A;;0x100080;;;${GROUP})`)
      expect(again.record.reads.find((entry) => entry.path === path)?.added).toEqual([`(A;;0x80;;;${GROUP})`, `(A;;0x100080;;;${GROUP})`])
    }
    const removed = await removeAllAccess(backend, again.record)
    expect(removed.failed).toEqual([])
    for (const path of way) expect(backend.state.get(path)).toBe(BEFORE)
  })

  it('writes markers the runner reads, and reads a record it cannot read as empty', async () => {
    expect(markerText({ ready: 'a'.repeat(32) })).toBe(`ready ${'a'.repeat(32)}\n`)
    expect(markerText('stale')).toBe('stale\n')
    expect(markerText({ failed: 'why\nnot' })).toBe('failed why not\n')
    expect(await readAccessRecord('/nonexistent/windows-access.json')).toEqual({ v: 1, projects: [], reads: [] })
  })
})

describe("the review's cases", () => {
  it('records what a first grant will add before writing it, so that a grant cut short is still taken back', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE })
    const { access, stateDir, marker } = keeper(backend, { scan: async () => Promise.reject(new Error('the supervisor was stopped')) })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^failed /)
    // The folder's own entries and label were written before the scan failed: the record names them.
    const record = await readAccessRecord(accessRecordFile(stateDir))
    expect(record.projects[0]?.root.length).toBe(6)
    expect(record.projects[0]?.label).toEqual({ set: '(ML;OICI;NW;;;S-1-16-4096)', before: undefined })
    expect(backend.state.get(PROJECT)).not.toBe(BEFORE)
    const removed = await removeAllAccess(backend, record)
    expect(removed.failed).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    // Cut short before the folder itself was written (Windows writes what is inside first): it is written again all the
    // same at removal, so that what is inside takes its entries from it afresh.
    const writes: { path: string; dacl?: string | undefined; label?: string | undefined }[] = []
    const watching: typeof backend = { ...backend, write: async (path, change) => (writes.push({ path, ...change }), backend.write(path, change)) }
    expect(await removeAllAccess(watching, record)).toMatchObject({ failed: [] })
    // Its DACL and its label both, marked as inherited the automatic way (seen on the VM: without AI, Windows did not
    // carry them down again).
    expect(writes).toEqual([{ path: PROJECT, dacl: `D:AI${BEFORE.slice(4)}`, label: 'S:AI' }])
  })

  it("grants and marks the folder as Windows names it, with that folder's SID, and keeps an earlier real folder's grant to take back with the folder", async () => {
    const LINKED = 'C:\\Users\\you\\link'
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [OTHER]: BEFORE, [`${OTHER}\\.git`]: BEFORE })
    let target = PROJECT
    const stateDir = mkdtempSync(join(testFolder(), 'fbwa-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    const access = new WindowsProjectAccess({
      backend,
      ids: async () => ({ groupSid: GROUP, personSid: PERSON }),
      stateDir,
      log: () => undefined,
      realFolder: async (folder) => (folder === LINKED ? target : folder),
      scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }),
    })
    await access.open()
    await access.started(LINKED, 's1')
    await access.settled()
    expect(existsSync(join(accessMarkersDir(stateDir), projectWriteSid(PROJECT)))).toBe(true)
    expect(existsSync(join(accessMarkersDir(stateDir), projectWriteSid(LINKED)))).toBe(false)
    expect(backend.state.get(PROJECT)).toContain(`(A;OICI;0x1301bf;;;${projectWriteSid(PROJECT, access.record.projects[0]?.generation)})`)
    await access.stopped(LINKED, 's1')
    await access.settled()
    // The link now leads elsewhere (after the folder's lookup has expired).
    await new Promise((resolve) => setTimeout(resolve, 1100))
    target = OTHER
    await access.started(LINKED, 's2')
    await access.settled()
    expect(access.record.projects.map((project) => project.real).sort()).toEqual([OTHER, PROJECT].sort())
    expect(await access.forget(LINKED)).toEqual([])
    expect(access.record.projects).toEqual([])
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    expect(backend.state.get(OTHER)).toBe(BEFORE)
  })

  it("a window's forget: refused while a session runs in the folder, one that holds it or one inside it; then every related recorded folder", async () => {
    const SUB = `${PROJECT}\\app`
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [SUB]: BEFORE, [`${SUB}\\.git`]: BEFORE, [OTHER]: BEFORE, [`${OTHER}\\.git`]: BEFORE })
    const { access, marker } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    await access.started(OTHER, 's2')
    await access.stopped(OTHER, 's2')
    // A session runs in the folder that holds it: refused, and nothing taken back.
    expect(await access.forgetUnlessRunning(SUB)).toBe('busy')
    expect(await access.forgetUnlessRunning(PROJECT.toUpperCase())).toBe('busy')
    expect(backend.state.get(PROJECT)).not.toBe(BEFORE)
    await access.stopped(PROJECT, 's1')
    // Opened by a folder inside the recorded one: the grant above is what covers it, and is taken back. OTHER stays.
    expect(await access.forgetUnlessRunning(SUB)).toEqual({ folders: [PROJECT], failed: [] })
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    expect(marker(PROJECT)).toBeUndefined()
    expect(access.record.projects.map((project) => project.real)).toEqual([OTHER])
    // Nothing recorded for it, one that holds it, or one inside it.
    expect(await access.forgetUnlessRunning('C:\\Users\\you\\elsewhere')).toEqual({ folders: [], failed: [] })
  })

  it("a window's forget says what failed, never forgotten: an error while taking back is in failed", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    backend.read = async () => {
      throw new Error('the disk went away')
    }
    backend.write = async () => {
      throw new Error('the disk went away')
    }
    const outcome = await access.forgetUnlessRunning(PROJECT)
    expect(outcome).not.toBe('busy')
    expect(outcome === 'busy' ? [] : outcome.failed).not.toEqual([])
    expect(access.record.projects.map((project) => project.real)).toEqual([PROJECT])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)("a window's forget whose work throws (the record cannot be written) says so in failed", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, stateDir } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    await access.stopped(PROJECT, 's1')
    chmodSync(stateDir, 0o500)
    cleanup.unshift(() => chmodSync(stateDir, 0o700))
    const outcome = await access.forgetUnlessRunning(PROJECT)
    expect(outcome === 'busy' ? [] : outcome.failed.join(' ')).toMatch(/EACCES|permission/i)
  })

  it('drops a forgotten folder that is gone from the record', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access } = keeper(backend)
    await access.open()
    await access.started(PROJECT, 's1')
    backend.state.clear()
    expect(await access.forget(PROJECT)).toEqual([])
    expect(access.record.projects).toEqual([])
  })
})

describe("a project's hard-linked files' records (SEC3)", () => {
  it('are kept in a file of their own, each original once, read back whole, and gone with their project', async () => {
    const stateDir = mkdtempSync(join(testFolder(), 'linked-record-'))
    try {
      const file = accessRecordFile(stateDir)
      const ids = { groupSid: 'S-1-5-21-1-2-3-1010', projectSid: 'S-1-4-5-6-2', personSid: 'S-1-5-21-1-2-3-1003' }
      const original = 'D:AI(A;ID;FA;;;SY)'
      const linked = Array.from({ length: 3 }, (_, at) => ({ path: `C:\\p\\node_modules\\f${String(at)}.js`, original, identity: `1:${String(at)}`, names: [`C:\\store\\f${String(at)}.js`] }))
      const project = { folder: 'C:\\p', real: 'C:\\p', ids, root: [], label: undefined, protected: [], linked, grantedAt: 1, refreshedAt: 1 }
      await writeAccessRecord(file, { v: 1, projects: [project], reads: [] })
      expect(readFileSync(file, 'utf8')).not.toContain('node_modules')
      // Named by the folder's own SID, whatever its generation's.
      const side = join(stateDir, LINKED_RECORDS_NAME, `${projectMarkerName('C:\\p')}.json`)
      expect(JSON.parse(readFileSync(side, 'utf8')).originals).toEqual([original])
      const back = await readAccessRecord(file)
      expect(back.projects[0]?.linked).toEqual(linked)
      const { knownOriginal, keep } = linkedLookups(back.projects)
      expect(knownOriginal('1:2')).toBe(original)
      expect(keep('1:9')).toBe(false)
      // Its file lost: looked for again (never taken as "none").
      rmSync(side)
      expect((await readAccessRecord(file)).projects[0]).toMatchObject({ linked: undefined, linkedAgain: true })
      await writeAccessRecord(file, { v: 1, projects: [project], reads: [] })
      await writeAccessRecord(file, { v: 1, projects: [], reads: [] })
      expect(existsSync(side)).toBe(false)
      expect(existsSync(join(stateDir, LINKED_RECORDS_NAME))).toBe(false)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('uninstall that cannot finish a project (SEC3)', () => {
  it('keeps the project with what is still protected of it, links found since included', async () => {
    const linked = `${PROJECT}\\node_modules\\a.js`
    const backend = memoryBackend({ [PROJECT]: `D:AI(A;OICI;0x1301bf;;;${GROUP})(A;OICIID;FA;;;SY)`, [linked]: BEFORE }, { failOn: PROJECT })
    const ids = { groupSid: GROUP, projectSid: 'S-1-4-5-6-2', personSid: PERSON }
    const project = { folder: PROJECT, real: PROJECT, ids, root: [`(A;OICI;0x1301bf;;;${GROUP})`], label: undefined, protected: [], linked: [], grantedAt: 1, refreshedAt: 1 }
    const { record, failed } = await removeAllAccess(backend, { v: 1, projects: [project], reads: [] }, { linked: async () => ({ files: [linked], count: 1, partial: false, unreadable: [] }) })
    expect(failed.length).toBeGreaterThan(0)
    expect(record.projects[0]?.linked?.map((entry) => [entry.path, entry.original])).toEqual([[linked, BEFORE]])
  })
})

describe('the access lock, across processes (SEC4)', () => {
  /** A state folder of its own, and a keeper whose first read (open) says what the record held then. */
  function stateWithRecord(text: string): { readonly stateDir: string; readonly opened: string[]; readonly access: { open: () => Promise<void> } } {
    const stateDir = mkdtempSync(join(testFolder(), 'access-lock-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    writeFileSync(accessRecordFile(stateDir), text)
    const opened: string[] = []
    return { stateDir, opened, access: { open: async () => void opened.push(`${readFileSync(accessRecordFile(stateDir), 'utf8')} (${existsSync(accessLockFile(stateDir)) ? 'locked' : 'unlocked'})`) } }
  }

  it("the supervisor's first read of the record waits while setup holds the lock, and reads what setup wrote", async () => {
    const { stateDir, opened, access } = stateWithRecord('old')
    let release!: () => void
    const held = withAccessLock(stateDir, async () => {
      await new Promise<void>((resolve) => (release = resolve))
      writeFileSync(accessRecordFile(stateDir), 'new')
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const said: string[] = []
    const opening = openUnderAccessLock(access, stateDir, { waitMs: 10_000, stepMs: 50, log: (line) => said.push(line) })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(opened).toEqual([])
    release()
    await held
    await opening
    expect(opened).toEqual(['new (locked)'])
    expect(said).toEqual([`windows access: waiting for ${accessLockFile(stateDir)} (fieldbook setup, update or uninstall is changing the sandbox's permissions)`])
    expect(existsSync(accessLockFile(stateDir))).toBe(false)
  })

  it('takes over a lock whose holder is gone at once, and reads the record without it after the whole wait where the holder cannot be told gone', async () => {
    const gone = stateWithRecord('kept')
    // A process ID no process has (above Linux's pid_max, and odd, which Windows' never are).
    writeFileSync(accessLockFile(gone.stateDir), '4194305\n')
    await openUnderAccessLock(gone.access, gone.stateDir, { waitMs: 60_000, stepMs: 50 })
    expect(gone.opened).toEqual(['kept (locked)'])
    // Named by this very process, as a holder whose ID went to another process would be: never taken for gone.
    const stuck = stateWithRecord('kept')
    writeFileSync(accessLockFile(stuck.stateDir), `${process.pid}\n`)
    const said: string[] = []
    await openUnderAccessLock(stuck.access, stuck.stateDir, { waitMs: 200, stepMs: 50, log: (line) => said.push(line) })
    expect(stuck.opened).toEqual(['kept (locked)'])
    expect(said.at(-1)).toBe(`windows access: ${accessLockFile(stuck.stateDir)} was held for 0 s; the record is read without it`)
  })

  it('never brings back what a writer holding the lock took out, however often a supervisor that read without the lock saves (B saves, A removes, B saves again)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE, [OTHER]: BEFORE, [`${OTHER}\\.git`]: BEFORE })
    const { access, stateDir, marker, logs } = keeper(backend, { lockStepMs: 20 })
    const gone = ['C:\\Users\\you\\r1', 'C:\\Users\\you\\r2', 'C:\\Users\\you\\r3'].map((real) => ({ folder: real, real, ids: { groupSid: GROUP, personSid: PERSON, projectSid: projectWriteSid(real) }, root: [], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }))
    await writeAccessRecord(accessRecordFile(stateDir), { v: 1, projects: gone, reads: [] })
    // A (setup, uninstall, or the review's stand-in for them) takes the lock and reads the record, and keeps the lock.
    let removeNow!: () => void
    let removed!: () => void
    const wasRemoved = new Promise<void>((resolve) => (removed = resolve))
    const writer = withAccessLock(stateDir, async () => {
      const seen = await readAccessRecord(accessRecordFile(stateDir))
      await new Promise<void>((resolve) => (removeNow = resolve))
      await writeAccessRecord(accessRecordFile(stateDir), { ...seen, projects: [] })
      removed()
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // B, the supervisor, waits for the lock for its first read, then reads without it.
    await openUnderAccessLock(access, stateDir, { waitMs: 50, stepMs: 10 })
    expect(access.record.projects).toHaveLength(3)
    // B's session begins: it saves (or, holding to the lock, waits to), while A still holds the lock.
    const first = access.started(PROJECT, 's1')
    await Promise.race([first, new Promise((resolve) => setTimeout(resolve, 300))])
    // Nothing granted, and its commands waiting, while it cannot save.
    expect(marker(PROJECT)).toBe('pending\n')
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    // A takes the three projects out, and lets the lock go.
    removeNow()
    await wasRemoved
    await writer
    await first
    // B saves again: a second session, in another folder.
    await access.started(OTHER, 's2')
    await access.settled()
    const kept = await readAccessRecord(accessRecordFile(stateDir))
    expect(kept.projects.map((project) => project.real).sort()).toEqual([OTHER, PROJECT])
    expect(access.record.projects.map((project) => project.real).sort()).toEqual([OTHER, PROJECT])
    expect(marker(PROJECT)).toMatch(/^ready/)
    expect(marker(OTHER)).toMatch(/^ready/)
    expect(logs.some((line) => line.includes('changed by another process'))).toBe(true)
  })

  it('writes each record one revision past the one kept, whatever the record given says, and says which it wrote', async () => {
    const stateDir = mkdtempSync(join(testFolder(), 'access-revision-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    const file = accessRecordFile(stateDir)
    // Setup's way: one read, then a planned record and a record it builds anew, each written in turn.
    const read = await readAccessRecord(file)
    expect(await writeAccessRecord(file, { ...read, reads: [{ path: 'C:\\planned', added: [] }] })).toBe(1)
    expect(await writeAccessRecord(file, { v: 1, projects: [], reads: [] })).toBe(2)
    expect(await writeAccessRecord(file, read)).toBe(3)
    expect((await readAccessRecord(file)).revision).toBe(3)
  })

  it('gives up a save that waits for the lock when the supervisor stops, having changed no permission', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let stopping = false
    const { access, stateDir, marker } = keeper(backend, { lockStepMs: 20, stopped: () => stopping })
    await access.open()
    writeFileSync(accessLockFile(stateDir), `${process.pid}\n`)
    const started = access.started(PROJECT, 's1')
    await new Promise((resolve) => setTimeout(resolve, 100))
    stopping = true
    await started
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    expect(marker(PROJECT)).toMatch(/^failed .*Another process holds/)
    rmSync(accessLockFile(stateDir))
  })

  it("keeps another process's change to the record made while a grant is under way (between the start's catching up and its save)", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const other = { folder: OTHER, real: OTHER, ids: { groupSid: GROUP, personSid: PERSON, projectSid: projectWriteSid(OTHER) }, root: [], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
    let stateDir = ''
    const { access, stateDir: dir } = keeper(backend, {
      // The grant takes seconds: meanwhile setup (another process, holding the lock) records another folder.
      scan: async (folder) => {
        await withAccessLock(stateDir, async () => {
          const seen = await readAccessRecord(accessRecordFile(stateDir))
          await writeAccessRecord(accessRecordFile(stateDir), { ...seen, projects: [...seen.projects, other] })
        })
        return { paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }
      },
    })
    stateDir = dir
    await access.open()
    await access.started(PROJECT, 's1')
    const kept = await readAccessRecord(accessRecordFile(stateDir))
    expect(kept.projects.map((project) => project.real).sort()).toEqual([OTHER, PROJECT])
  })

  it("never writes over another generation given the folder by another process while a grant was under way", async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let stateDir = ''
    let theirs = ''
    const { access, stateDir: dir, marker } = keeper(backend, {
      scan: async (folder) => {
        // Another supervisor, meanwhile, gives the folder a generation of its own and records it.
        await withAccessLock(stateDir, async () => {
          const seen = await readAccessRecord(accessRecordFile(stateDir))
          const generation = newGeneration()
          theirs = projectWriteSid(PROJECT, generation)
          await writeAccessRecord(accessRecordFile(stateDir), { ...seen, projects: seen.projects.map((project) => ({ ...project, generation, ids: { ...project.ids, projectSid: theirs }, pendingProjectSid: undefined })) })
        })
        return { paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 1, partial: false, unreadable: [] }
      },
    })
    stateDir = dir
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^failed .*given another generation by another process meanwhile/)
    expect((await readAccessRecord(accessRecordFile(stateDir))).projects[0]?.ids.projectSid).toBe(theirs)
  })

  it('waits for the lock for a bounded time, then says the folder failed, with the lock file and what to do', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, stateDir, marker } = keeper(backend, { lockStepMs: 20, lockWaitMs: 150 })
    await access.open()
    writeFileSync(accessLockFile(stateDir), `${process.pid}\n`)
    await access.started(PROJECT, 's1')
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
    expect(marker(PROJECT)).toMatch(/^failed .*windows-access\.lock has been held by another process for 0 s.*If no fieldbook setup, update or uninstall is running, delete that file/)
    expect(access.findings()).toMatchObject([{ code: 'windows-access-failed' }])
    rmSync(accessLockFile(stateDir))
  })

  it('writes nothing, once it has the lock, when the supervisor is stopping (uninstall may have just emptied the state folder)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    let stopping = false
    const { access, stateDir } = keeper(backend, { stopped: () => stopping })
    await access.open()
    stopping = true
    await access.started(PROJECT, 's1')
    expect(existsSync(accessRecordFile(stateDir))).toBe(false)
    expect(backend.state.get(PROJECT)).toBe(BEFORE)
  })

  it('does not say a folder is ready that could not be looked through whole (a .git past what was looked at)', async () => {
    const backend = memoryBackend({ [PROJECT]: BEFORE, [`${PROJECT}\\.git`]: BEFORE })
    const { access, marker } = keeper(backend, { scan: async (folder) => ({ paths: [{ path: `${folder}\\.git`, kind: 'git', directory: true }], folders: 200_000, partial: true, unreadable: [] }) })
    await access.open()
    await access.started(PROJECT, 's1')
    expect(marker(PROJECT)).toMatch(/^failed .*could not be looked through whole/)
  })

  it('tells a command of a folder runs by a run file that cannot be deleted; one that can is left over, and goes', async () => {
    const dir = mkdtempSync(join(testFolder(), 'run-files-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const prefix = `${projectMarkerName(PROJECT)}.run-`
    expect(await commandsRunning(dir, PROJECT)).toBe(false)
    writeFileSync(join(dir, `${prefix}${'a'.repeat(32)}-1`), '')
    writeFileSync(join(dir, `${projectMarkerName(OTHER)}.run-${'a'.repeat(32)}-1`), '')
    expect(await commandsRunning(dir, PROJECT)).toBe(false)
    expect(readdirSync(dir)).toEqual([`${projectMarkerName(OTHER)}.run-${'a'.repeat(32)}-1`])
    // One that cannot be deleted (here a folder of that name; on Windows a run file a runner holds): running.
    mkdirSync(join(dir, `${prefix}${'b'.repeat(32)}-2`))
    expect(await commandsRunning(dir, PROJECT)).toBe(true)
    expect(await commandsRunning(join(dir, 'none'), PROJECT)).toBe(false)
  })

  it('gives up waiting when the supervisor stops, and reads nothing', async () => {
    const { stateDir, opened, access } = stateWithRecord('kept')
    writeFileSync(accessLockFile(stateDir), `${process.pid}\n`)
    await expect(openUnderAccessLock(access, stateDir, { waitMs: 60_000, stepMs: 50, stopped: () => true })).rejects.toBeInstanceOf(LockTimeoutError)
    expect(opened).toEqual([])
  })
})

describe("the reads of Fieldbook's own folders: given ahead of DeepSeek Harness's install, left at uninstall", () => {
  const home = 'C:\\Users\\you'
  const data = `${home}\\AppData\\Local\\Fieldbook\\data`
  const dsh = `${data}\\dsh\\0.2.2`
  const node = `${data}\\node\\24.22.3`
  const READ = `(A;OICI;0x1200a9;;;${GROUP})`
  const folders = (extra: Record<string, string> = {}): Record<string, string> => {
    const all: Record<string, string> = {}
    for (const path of [home, `${home}\\AppData`, `${home}\\AppData\\Local`, `${home}\\AppData\\Local\\Fieldbook`, data, `${data}\\dsh`, `${data}\\node`, dsh, node]) all[path] = BEFORE
    return { ...all, ...extra }
  }

  it("records the entry DeepSeek Harness's folder was given before npm wrote into it, and writes nothing there", async () => {
    // As grantDshReadAhead leaves it: the entry of its own, and what it inherits.
    const backend = memoryBackend(folders({ [dsh]: `D:AI${READ}(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})` }))
    const written: string[] = []
    const watched: AclBackend = { ...backend, write: async (path, change) => { written.push(path); await backend.write(path, change) } }
    const { record, failed } = await reapplyAccess(watched, { v: 1, projects: [], reads: [] }, { groupSid: GROUP, personSid: PERSON, home, readFolders: [node, dsh] })
    expect(failed).toEqual([])
    expect(written).not.toContain(dsh)
    expect(written).toContain(node)
    // Recorded as Fieldbook's, as one given after the install would be: uninstall takes it back, doctor counts it.
    expect(record.reads.find((entry) => entry.path === dsh)?.added).toEqual([READ])
    expect(record.reads.find((entry) => entry.path === node)?.added).toEqual([READ])
  })

  it("leaves a matching entry on a folder of the person's unrecorded: theirs, not Fieldbook's", async () => {
    const { grantReads, ace, RIGHTS } = await import('../src/windows/acl.ts')
    const backend = memoryBackend({ 'C:\\tools': `D:AI${READ}(A;OICIID;FA;;;SY)` })
    const granted = await grantReads(backend, [], [{ path: 'C:\\tools', aces: [ace('A', ['OI', 'CI'], RIGHTS.readExecute, GROUP)] }], { own: [dsh] })
    expect(granted.reads).toEqual([{ path: 'C:\\tools', added: [] }])
  })

  it('at uninstall, takes back every project and the other reads, and leaves the reads kept, in the record', async () => {
    const backend = memoryBackend(folders({ [PROJECT]: `D:AI(A;OICI;0x1301bf;;;${GROUP})(A;OICIID;FA;;;SY)`, [dsh]: `D:AI${READ}(A;OICIID;FA;;;SY)`, [home]: `D:AI(A;;0x100080;;;${GROUP})(A;OICIID;FA;;;SY)` }))
    const written: string[] = []
    const watched: AclBackend = { ...backend, write: async (path, change) => { written.push(path); await backend.write(path, change) } }
    const project = { folder: PROJECT, real: PROJECT, ids: { groupSid: GROUP, personSid: PERSON, projectSid: 'S-1-4-1-2-2' }, root: [`(A;OICI;0x1301bf;;;${GROUP})`], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
    const reads = [{ path: home, added: [`(A;;0x100080;;;${GROUP})`] }, { path: dsh, added: [READ] }]
    const times: string[] = []
    const removed = await removeAllAccess(watched, { v: 1, projects: [project], reads }, { keepReads: (path) => path === dsh, timed: (path) => times.push(path) })
    expect(removed.failed).toEqual([])
    expect(written).toContain(PROJECT)
    expect(written).toContain(home)
    expect(written).not.toContain(dsh)
    expect(backend.state.get(dsh)).toContain(READ)
    expect(backend.state.get(PROJECT)).not.toContain(GROUP)
    expect(removed.record).toEqual({ v: 1, projects: [], reads: [{ path: dsh, added: [READ] }] })
    expect(times).toEqual([PROJECT, home])
  })
})
