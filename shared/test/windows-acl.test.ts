// The Windows sandbox's project permissions (src/windows/acl.ts): which entries go on which paths, read and written as
// SDDL, on any system. What Windows does with them (the label carried down, the deny entries honoured) needs Windows:
// test/windows/acl/, run on the Windows VM.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ace, aclText, addToPath, entryKind, grantProject, isProtectedAtTop, mergeAces, normalSid, OWNER_RIGHTS_SID, parseAce, parseSddl, profileToolFolders, projectAces, projectLabel,
  protectedAces, readPlan, refreshProject, removeAces, removeProjectAccess, returnOwnership, RIGHTS, sameAce, scanProject,
} from '../src/windows/acl.ts'
import type { AclBackend, ProjectScan } from '../src/windows/acl.ts'
import { testFolder } from './test-folder.ts'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
})

const PERSON = 'S-1-5-21-4075944786-3062019446-399701093-1003'
const GROUP = 'S-1-5-21-4075944786-3062019446-399701093-1010'
const NEW_GROUP = 'S-1-5-21-4075944786-3062019446-399701093-1020'
const PROJECT_SID = 'S-1-4-925122407-490028416-2'
const IDS = { groupSid: GROUP, projectSid: PROJECT_SID, personSid: PERSON }

/** As Windows wrote them on the test machine (W3), before and after Fieldbook's grant. */
const ROOT_BEFORE = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${PERSON})`
const ROOT_AFTER = `D:AI(D;;DTSD;;;${GROUP})(D;OICI;WDWO;;;${GROUP})(A;OICI;0x1301bf;;;${GROUP})(A;OICI;0x1301bf;;;${PROJECT_SID})(A;OICI;RC;;;OW)(A;OICI;RCWDWO;;;${PERSON})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${PERSON})S:AI(ML;OICI;NW;;;LW)`
const GIT_FILE = `D:AI(D;ID;DCLCRPDTCRSD;;;${GROUP})(A;ID;0x1301bf;;;${GROUP})(A;ID;FA;;;SY)S:AI(ML;ID;NW;;;LW)`

describe('SDDL', () => {
  it("reads Windows' own text: flags, masks as numbers or letters, aliases written out, and a label", () => {
    const after = parseSddl(ROOT_AFTER)
    expect(after.dacl?.flags).toBe('AI')
    expect(after.dacl?.aces.map((entry) => [entry.type, entry.flags.join(''), entry.mask, entry.sid])).toEqual([
      ['D', '', RIGHTS.deleteAndChild, GROUP],
      ['D', 'OICI', RIGHTS.writeDac | RIGHTS.writeOwner, GROUP],
      ['A', 'OICI', RIGHTS.modify, GROUP],
      ['A', 'OICI', RIGHTS.modify, PROJECT_SID],
      ['A', 'OICI', RIGHTS.readControl, OWNER_RIGHTS_SID],
      ['A', 'OICI', RIGHTS.readControl | RIGHTS.writeDac | RIGHTS.writeOwner, PERSON],
      ['A', 'OICIID', 0x1f01ff, 'S-1-5-18'],
      ['A', 'OICIID', 0x1f01ff, 'S-1-5-32-544'],
      ['A', 'OICIID', 0x1f01ff, PERSON],
    ])
    expect(after.label?.aces.map((entry) => [entry.type, entry.flags.join(''), entry.mask, entry.sid])).toEqual([['ML', 'OICI', 1, 'S-1-16-4096']])
    // The deny Windows writes in letters is Fieldbook's exact mask.
    expect(parseSddl(GIT_FILE).dacl?.aces[0]?.mask).toBe(RIGHTS.denyWrite)
    expect(normalSid('ow')).toBe(OWNER_RIGHTS_SID)
  })

  it("reads a missing DACL and an empty label as Windows writes them, and refuses what it cannot read", () => {
    expect(parseSddl('D:NO_ACCESS_CONTROL').dacl).toBeNull()
    expect(parseSddl(`${ROOT_BEFORE}S:AINO_ACCESS_CONTROL`).label).toEqual({ flags: 'AI', aces: [] })
    expect(() => parseSddl('D:AI(A;;FA;;;SY')).toThrow(/cannot be read/)
    expect(() => parseSddl('D:XX(A;;FA;;;SY)')).toThrow(/cannot be read/)
    // A conditional entry's parentheses stay with it.
    const conditional = parseSddl('D:(XA;;FX;;;S-1-1-0;(@User.Project Any_of {1, 2}))(A;;FA;;;SY)')
    expect(conditional.dacl?.aces.map((entry) => entry.type)).toEqual(['XA', 'A'])
  })

  it('adds only what is not there, explicit denies first, inherited entries last, and takes out only explicit ones', () => {
    const before = parseSddl(ROOT_BEFORE).dacl
    if (before === null) throw new Error('no DACL')
    const { acl, added } = mergeAces(before, projectAces(IDS))
    expect(added).toHaveLength(6)
    expect(aclText('D', acl)).toBe(`D:AI(D;OICI;0xc0000;;;${GROUP})(D;;0x10040;;;${GROUP})(A;OICI;0x1301bf;;;${GROUP})(A;OICI;0x1301bf;;;${PROJECT_SID})(A;OICI;0x20000;;;${OWNER_RIGHTS_SID})(A;OICI;0xe0000;;;${PERSON})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${PERSON})`)
    // What Windows wrote back counts as there, whatever its letters.
    const again = mergeAces(parseSddl(ROOT_AFTER).dacl ?? before, projectAces(IDS))
    expect(again.added).toEqual([])
    // An inherited entry is not the explicit one: it is added.
    const inheritedOnly = parseSddl(`D:AI(A;OICIID;0x1301bf;;;${GROUP})`).dacl ?? before
    expect(mergeAces(inheritedOnly, [ace('A', ['OI', 'CI'], RIGHTS.modify, GROUP)]).added).toHaveLength(1)
    const { removed } = removeAces(parseSddl(GIT_FILE).dacl ?? before, (entry) => entry.sid === GROUP)
    expect(removed).toEqual([])
    expect(sameAce(parseAce('(A;OICI;RC;;;OW)'), ace('A', ['CI', 'OI'], RIGHTS.readControl, OWNER_RIGHTS_SID))).toBe(true)
    expect(sameAce(parseAce('(A;OICIID;RC;;;OW)'), parseAce('(A;OICI;RC;;;OW)'))).toBe(true)
    expect(sameAce(parseAce('(D;OICI;RC;;;OW)'), parseAce('(A;OICI;RC;;;OW)'))).toBe(false)
  })
})

describe('the plan', () => {
  it("gives the project's folder the group's and the project's Modify, OWNER RIGHTS read only, the person their rights back, no WRITE_DAC, WRITE_OWNER, DELETE or FILE_DELETE_CHILD to the group, and a Low label", () => {
    expect(projectAces(IDS).map((entry) => entry.raw)).toEqual([
      `(A;OICI;0x1301bf;;;${GROUP})`,
      `(A;OICI;0x1301bf;;;${PROJECT_SID})`,
      `(A;OICI;0x20000;;;${OWNER_RIGHTS_SID})`,
      `(A;OICI;0xe0000;;;${PERSON})`,
      `(D;OICI;0xc0000;;;${GROUP})`,
      `(D;;0x10040;;;${GROUP})`,
    ])
    expect(projectLabel().raw).toBe('(ML;OICI;NW;;;S-1-16-4096)')
  })

  it('denies the group writes, WRITE_DAC and WRITE_OWNER on a protected folder (inherited) or file, and DELETE with FILE_DELETE_CHILD on a folder on the way to a .git', () => {
    expect(protectedAces({ path: 'C:\\p\\.git', kind: 'git', directory: true }, GROUP).map((entry) => entry.raw)).toEqual([`(D;OICI;0xd0156;;;${GROUP})`])
    expect(protectedAces({ path: 'C:\\p\\.envrc', kind: 'top', directory: false }, GROUP).map((entry) => entry.raw)).toEqual([`(D;;0xd0156;;;${GROUP})`])
    expect(protectedAces({ path: 'C:\\p\\sub', kind: 'holder', directory: true }, GROUP).map((entry) => entry.raw)).toEqual([`(D;;0x10040;;;${GROUP})`])
    expect(protectedAces({ path: 'C:\\p\\.vscode', kind: 'both', directory: true }, GROUP).map((entry) => entry.raw)).toEqual([`(D;;0x10040;;;${GROUP})`, `(D;OICI;0xd0156;;;${GROUP})`])
    // No read is denied: git must still read HEAD (W1: icacls' (W) took SYNCHRONIZE and READ_CONTROL too).
    expect(RIGHTS.protectedPath & (0x1 | 0x8 | 0x80 | 0x20000 | 0x100000)).toBe(0)
  })

  it("names at the top as Linux protects them, in any case, and VS Code's workspace files", () => {
    for (const name of ['.git', '.vscode', '.ENVRC', '.devcontainer', '.devcontainer.json', '.husky', 'app.code-workspace', '.x.code-workspace']) expect(isProtectedAtTop(name)).toBe(true)
    for (const name of ['src', 'vscode', '.envrc.bak', 'code-workspace']) expect(isProtectedAtTop(name)).toBe(false)
  })

  it('finds each .git at any depth (not looked into), the names at the top, the folders on the way to a .git, and follows no link', async () => {
    const root = mkdtempSync(join(testFolder(), 'fbacl-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const outside = mkdtempSync(join(testFolder(), 'fbacl-out-'))
    cleanup.push(() => rmSync(outside, { recursive: true, force: true }))
    for (const folder of ['.git/objects', 'pkg/sub/.git', 'pkg/other', 'deep/a/b/.GIT', '.vscode', 'src/.vscode', 'src/.envrc']) mkdirSync(join(root, folder), { recursive: true })
    mkdirSync(join(outside, '.git'))
    writeFileSync(join(root, '.envrc'), 'x')
    writeFileSync(join(root, 'w.code-workspace'), '{}')
    mkdirSync(join(root, 'wt'))
    writeFileSync(join(root, 'wt', '.git'), 'gitdir: ../.git/worktrees/wt\n')
    symlinkSync(outside, join(root, 'link'))
    const scan = await scanProject(root, { join: posix.join })
    expect(scan.partial).toBe(false)
    expect(scan.paths.map((entry) => [entry.path.slice(root.length + 1), entry.kind, entry.directory])).toEqual(
      [
        ['.envrc', 'top', false],
        ['.git', 'git', true],
        ['.vscode', 'top', true],
        ['deep', 'holder', true],
        ['deep/a', 'holder', true],
        ['deep/a/b', 'holder', true],
        ['deep/a/b/.GIT', 'git', true],
        ['pkg', 'holder', true],
        ['pkg/sub', 'holder', true],
        ['pkg/sub/.git', 'git', true],
        ['w.code-workspace', 'top', false],
        ['wt', 'holder', true],
        ['wt/.git', 'git', false],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    )
    // Too many folders: what is past the limit is said to be not looked at.
    expect((await scanProject(root, { join: posix.join, maxFolders: 2 })).partial).toBe(true)
  })
})

/** Permissions in memory, as Windows would keep them for each path (what is carried down is not worked out). */
function memoryBackend(initial: Record<string, string>): AclBackend & { readonly state: Map<string, string>; readonly writes: string[] } {
  const state = new Map(Object.entries(initial))
  const writes: string[] = []
  return {
    state,
    writes,
    async read(path) {
      const text = state.get(path)
      if (text === undefined) throw Object.assign(new Error(`no ${path}`), { code: 'ENOENT' })
      return text
    },
    async write(path, change) {
      const now = parseSddl(state.get(path) ?? '')
      const dacl = change.dacl ?? (now.dacl === null ? 'D:NO_ACCESS_CONTROL' : aclText('D', now.dacl))
      const label = change.label ?? (now.label === undefined ? '' : aclText('S', now.label))
      writes.push(path)
      state.set(path, `${dacl}${label === 'S:' ? '' : label}`)
    },
  }
}

const scanOf = (paths: ProjectScan['paths']) => async (): Promise<ProjectScan> => ({ paths, folders: 10, partial: false, unreadable: [] })

describe('granting, refreshing and taking back', () => {
  const real = 'C:\\Users\\you\\proj'
  const git = { path: `${real}\\.git`, kind: 'git' as const, directory: true }
  const nested = { path: `${real}\\sub\\.git`, kind: 'git' as const, directory: true }
  const holder = { path: `${real}\\sub`, kind: 'holder' as const, directory: true }
  const inherited = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`

  it('grants a project once, records each entry it added, adds nothing the second time, and puts every path back as it was when taken back', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [git.path]: inherited, [nested.path]: inherited, [holder.path]: inherited })
    const { record, failed } = await grantProject(backend, { folder: real, real, ids: IDS, now: 1, scan: scanOf([git]) })
    expect(failed).toEqual([])
    expect(record.root).toHaveLength(6)
    expect(record.label).toEqual({ set: '(ML;OICI;NW;;;S-1-16-4096)', before: undefined })
    expect(record.protected).toEqual([{ path: git.path, added: [`(D;OICI;0xd0156;;;${GROUP})`] }])
    expect(backend.state.get(real)).toContain('S:(ML;OICI;NW;;;S-1-16-4096)')
    // Before the next turn: a nested repository the person made since, and the folder holding it.
    const writes = backend.writes.length
    const refreshed = await refreshProject(backend, record, { now: 2, scan: scanOf([git, holder, nested]) })
    expect(refreshed.record.protected.map((entry) => entry.path)).toEqual([git.path, holder.path, nested.path])
    expect(backend.writes.slice(writes)).toEqual([holder.path, nested.path])
    // Nothing new: nothing written.
    const quiet = backend.writes.length
    await refreshProject(backend, refreshed.record, { scan: scanOf([git, holder, nested]) })
    expect(backend.writes.length).toBe(quiet)
    expect(await removeProjectAccess(backend, refreshed.record)).toEqual([])
    expect(backend.state.get(real)).toBe(ROOT_BEFORE)
    for (const path of [git.path, holder.path, nested.path]) expect(backend.state.get(path)).toBe(inherited)
  })

  it("puts back a label the folder had, leaves entries that were there before, and a label the person set since", async () => {
    const withMine = `D:AI(A;OICI;0x1301bf;;;${GROUP})${inherited.slice(4)}S:(ML;OICI;NW;;;S-1-16-8192)`
    const backend = memoryBackend({ [real]: withMine })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    // The group's Modify was there already: not recorded as Fieldbook's, so not taken back.
    expect(record.root).not.toContain(`(A;OICI;0x1301bf;;;${GROUP})`)
    expect(record.label?.before).toBe('(ML;OICI;NW;;;S-1-16-8192)')
    await removeProjectAccess(backend, record)
    expect(backend.state.get(real)).toBe(withMine)
    // The person's own label since: left.
    const second = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    backend.state.set(real, (backend.state.get(real) ?? '').replace(/S:.*$/, 'S:(ML;OICI;NW;;;S-1-16-12288)'))
    await removeProjectAccess(backend, second.record)
    expect(backend.state.get(real)).toMatch(/S:\(ML;OICI;NW;;;S-1-16-12288\)$/)
  })

  it("grants anew under a new group's SID, taking the old group's entries off only once the new ones are on, and never the person's", async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [git.path]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([git]) })
    const states: string[] = []
    const write = backend.write.bind(backend)
    backend.write = async (path, change) => {
      await write(path, change)
      if (path === real) states.push(backend.state.get(real) ?? '')
    }
    const second = await grantProject(backend, { folder: real, real, ids: { ...IDS, groupSid: NEW_GROUP }, earlier: first.record, scan: scanOf([git]) })
    expect(states[0]).toContain(GROUP)
    expect(states[0]).toContain(NEW_GROUP)
    for (const state of states) expect(state).toContain(`(A;OICI;0xe0000;;;${PERSON})`)
    expect(second.record.root).toContain(`(A;OICI;0xe0000;;;${PERSON})`)
    expect(second.record.label).toEqual(first.record.label)
    for (const path of [real, git.path]) {
      expect(backend.state.get(path)).not.toContain(GROUP)
      expect(backend.state.get(path)).toContain(NEW_GROUP)
    }
    expect(second.record.ids.groupSid).toBe(NEW_GROUP)
  })

  it("gives the person what a sandbox account owns in the folder before taking the person's entry back, through no link", async () => {
    const root = mkdtempSync(join(testFolder(), 'fbown-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'made', 'deep'), { recursive: true })
    writeFileSync(join(root, 'made', 'deep', 'f.txt'), 'x')
    writeFileSync(join(root, 'mine.txt'), 'x')
    symlinkSync(join(root, 'made'), join(root, 'link'))
    const ACCOUNT = 'S-1-5-21-1-2-3-1029'
    const owners = new Map<string, string>([[root, PERSON], [join(root, 'made'), ACCOUNT], [join(root, 'made', 'deep'), ACCOUNT], [join(root, 'made', 'deep', 'f.txt'), ACCOUNT], [join(root, 'mine.txt'), PERSON]])
    const set: string[] = []
    const backend: AclBackend = {
      read: async () => ROOT_BEFORE,
      write: async () => undefined,
      owner: async (path) => owners.get(path) ?? 'S-1-5-18',
      setOwner: async (path, sid) => {
        set.push(path)
        owners.set(path, sid)
      },
    }
    const { changed, failed } = await returnOwnership(backend, root, [ACCOUNT], PERSON, { join: posix.join })
    expect(failed).toEqual([])
    expect(changed).toBe(3)
    expect(set.sort()).toEqual([join(root, 'made'), join(root, 'made', 'deep'), join(root, 'made', 'deep', 'f.txt')])
    expect([...owners.values()].every((sid) => sid === PERSON)).toBe(true)
  })

  it('keeps going past a path it cannot change, says so, and refuses a folder with no DACL', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE })
    const { record, failed } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([git]) })
    expect(failed).toEqual([expect.stringContaining(git.path)])
    expect(record.protected).toEqual([])
    await expect(addToPath(memoryBackend({ [real]: 'D:NO_ACCESS_CONTROL' }), real, projectAces(IDS))).rejects.toThrow(/no access control list/)
  })
})

describe("the review's cases", () => {
  const real = 'C:\\Users\\you\\proj'
  const inherited = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`

  it("looks again at what the listing calls a link, and passes over only symbolic links and junctions (a OneDrive placeholder is looked into)", async () => {
    const listed = { isDirectory: () => false, isSymbolicLink: () => true }
    const as = (directory: boolean, link: boolean) => async () => ({ isDirectory: () => directory, isSymbolicLink: () => link })
    expect(await entryKind(listed, as(true, false))).toEqual({ directory: true, link: false })
    expect(await entryKind(listed, as(false, false))).toEqual({ directory: false, link: false })
    expect(await entryKind(listed, as(false, true))).toEqual({ directory: false, link: true })
    expect(await entryKind(listed, async () => Promise.reject(new Error('gone')))).toEqual({ directory: false, link: true })
    expect(await entryKind({ isDirectory: () => true, isSymbolicLink: () => false }, async () => Promise.reject(new Error('not asked')))).toEqual({ directory: true, link: false })
  })

  it("takes a path's entries off when it is no longer protected but still there, and keeps it where the folder was not looked through whole", async () => {
    const git = { path: `${real}\\old\\.git`, kind: 'git' as const, directory: true }
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [git.path]: inherited })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([git]) })
    const partial = await refreshProject(backend, record, { scan: async () => ({ paths: [], folders: 1, partial: true, unreadable: [] }) })
    expect(partial.record.protected.map((entry) => entry.path)).toEqual([git.path])
    expect(backend.state.get(git.path)).toContain(GROUP)
    const whole = await refreshProject(backend, partial.record, { scan: scanOf([]) })
    expect(whole.record.protected).toEqual([])
    expect(backend.state.get(git.path)).toBe(inherited)
  })

  it("checks the folder's own entries again at each refresh", async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    backend.state.set(real, ROOT_BEFORE)
    const again = await refreshProject(backend, record, { scan: scanOf([]) })
    expect(backend.state.get(real)).toContain(`(A;OICI;0x1301bf;;;${PROJECT_SID})`)
    expect(backend.state.get(real)).toContain('S:(ML;OICI;NW;;;S-1-16-4096)')
    await removeProjectAccess(backend, again.record)
    expect(backend.state.get(real)).toBe(ROOT_BEFORE)
  })

  it('takes nothing back, and fails nothing, where the folder is gone', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    backend.state.delete(real)
    expect(await removeProjectAccess(backend, record, [GROUP], ['S-1-5-21-1-2-3-1029'])).toEqual([])
  })

  it("strips what a command gave the files it made (entries naming the group, the accounts or the project, and a Low label) once they are the person's", async () => {
    const root = mkdtempSync(join(testFolder(), 'fbstrip-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, 'made.txt'), 'x')
    const ACCOUNT = 'S-1-5-21-1-2-3-1029'
    const made = join(root, 'made.txt')
    const backend = memoryBackend({ [root]: inherited, [made]: `D:(A;;FA;;;${ACCOUNT})(A;;FA;;;${GROUP})(A;;FA;;;${PROJECT_SID})(A;ID;FA;;;SY)S:(ML;;NW;;;LW)` })
    const owners = new Map([[made, ACCOUNT]])
    const withOwners: AclBackend = { ...backend, owner: async (path) => owners.get(path) ?? PERSON, setOwner: async (path, sid) => void owners.set(path, sid) }
    expect(await returnOwnership(withOwners, root, [ACCOUNT], PERSON, { join: posix.join, strip: [GROUP, PROJECT_SID] })).toEqual({ changed: 1, failed: [] })
    expect(backend.state.get(made)).toBe('D:(A;ID;FA;;;SY)')
  })
})

describe('read grants and tool folders', () => {
  const home = 'C:\\Users\\you'
  it("gives the group Fieldbook's folders to read, and only the attributes of each folder on the way to them in the profile", () => {
    const data = `${home}\\AppData\\Local\\Fieldbook\\data`
    const plan = readPlan(home, [`${data}\\node`, `${data}\\dsh`, `${data}\\windows`, 'C:\\Program Files\\Tool'], GROUP)
    expect(plan.map((step) => [step.path, step.aces.map((entry) => entry.raw).join('')])).toEqual([
      [`${data}\\node`, `(A;OICI;0x1200a9;;;${GROUP})`],
      [`${home}\\AppData`, `(A;;0x80;;;${GROUP})`],
      [`${home}\\AppData\\Local`, `(A;;0x80;;;${GROUP})`],
      [`${home}\\AppData\\Local\\Fieldbook`, `(A;;0x80;;;${GROUP})`],
      [data, `(A;;0x80;;;${GROUP})`],
      [`${data}\\dsh`, `(A;OICI;0x1200a9;;;${GROUP})`],
      [`${data}\\windows`, `(A;OICI;0x1200a9;;;${GROUP})`],
      ['C:\\Program Files\\Tool', `(A;OICI;0x1200a9;;;${GROUP})`],
    ])
  })

  it("lists the PATH's folders in the profile, a tool manager's whole folder where its entry holds shims, and leaves out Fieldbook's and the app aliases", () => {
    const path = [
      'C:\\Windows\\System32',
      `${home}\\scoop\\shims`,
      `"${home}\\.cargo\\bin"`,
      `${home}\\AppData\\Local\\Programs\\Python\\Python312\\`,
      `${home}\\AppData\\Local\\Microsoft\\WindowsApps`,
      `${home}\\AppData\\Local\\Fieldbook\\data\\node`,
      `${home}\\AppData\\Roaming\\nvm`,
      `${home}\\scoop\\shims`,
      '',
      'relative\\bin',
    ].join(';')
    expect(profileToolFolders(path, home, [`${home}\\AppData\\Local\\Fieldbook`])).toEqual([
      { entry: `${home}\\scoop\\shims`, grant: [`${home}\\scoop`] },
      { entry: `${home}\\.cargo\\bin`, grant: [`${home}\\.cargo`, `${home}\\.rustup`] },
      { entry: `${home}\\AppData\\Local\\Programs\\Python\\Python312`, grant: [`${home}\\AppData\\Local\\Programs\\Python\\Python312`] },
      { entry: `${home}\\AppData\\Roaming\\nvm`, grant: [`${home}\\AppData\\Roaming\\nvm`] },
    ])
  })
})
