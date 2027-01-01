// The Windows sandbox's project permissions (src/windows/acl.ts): which entries go on which paths, read and written as
// SDDL, on any system. What Windows does with them (the label carried down, the deny entries honoured) needs Windows:
// test/windows/acl/, run on the Windows VM.
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join, posix, win32 } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { currentUserSid, handleAclBackend, nativeAclBackend, relativeWinSegments, watchMoves, fileIdInfo } from '../src/windows/acl-native.ts'
import type { HandleSecurityOps, ObjectIdentity, ReparseInfo } from '../src/windows/acl-native.ts'
import {
  ace, aclText, addToPath, grantReads, removeReads, removeFromPath, entryKind, grantProject, isProtectedAtTop, mergeAces, normalSid, OWNER_RIGHTS_SID, parseAce, parseSddl, profileToolFolders, projectAces, projectWayFolders, wayOpen, wayPlan, projectLabel,
  isTooManyInner, LINKED_LABEL, linkedFileAce, lookThrough, MAX_INNER_RECORDS, oneLook, passesIntoProject, relookLinked, restoreInner, settleObjects, plannedGrant, projectPlaces, rewrittenRoot, protectedAces, protectLinkedFiles, restoreLinked, readPlan, refreshProject, removeAces, removeProjectAccess, returnOwnership, RIGHTS, sameAce, scanProject,
} from '../src/windows/acl.ts'
import type { LinkedFiles } from '../src/linked-files.ts'
import type { AclBackend, AclTarget, InnerRecord, LinkedRecord, NameLook, ProjectRecord, ProjectScan } from '../src/windows/acl.ts'
import { accessRecordFile, linkedLookups, removeAllAccess, WindowsProjectAccess, writeAccessRecord } from '../src/windows/project-access.ts'
import { testFolder } from './test-folder.ts'
import { ARRIVALS_PER_MINUTE, deniedBeforeWrites } from '../src/windows/move-watch.ts'

/** An inheritable Modify entry for a SID no account has (a project SID), as a grant gives it: icacls cannot name one. */
function grantUnmappedSid(path: string, sid: string): ReturnType<typeof spawnSync> {
  const quoted = path.replace(/'/g, "''")
  const script = `$a = Get-Acl -LiteralPath '${quoted}'; $a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier '${sid}'), 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); Set-Acl -LiteralPath '${quoted}' -AclObject $a`
  return spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' })
}

/** Whether a DACL (SDDL, as Windows writes it: rights in letters or a number) denies GROUP every right of a protected path. */
function deniesProtected(sddl: string | undefined): boolean {
  return (parseSddl(sddl ?? '').dacl?.aces ?? []).some((entry) => entry.type === 'D' && normalSid(entry.sid) === normalSid(GROUP) && entry.mask !== undefined && (entry.mask & RIGHTS.protectedPath) === RIGHTS.protectedPath)
}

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

describe('one look at a session start', () => {
  it("finds the protected paths as scanProject does, and the hard-linked files, from one walk that lists each folder once", async () => {
    const tree: Record<string, { name: string; directory: boolean; link: boolean }[]> = {
      '/p': [{ name: '.git', directory: true, link: false }, { name: '.envrc', directory: false, link: false }, { name: 'pkg', directory: true, link: false }, { name: 'out', directory: true, link: true }, { name: 'a.js', directory: false, link: false }],
      '/p/.git': [{ name: 'objects', directory: true, link: false }, { name: 'HEAD', directory: false, link: false }],
      '/p/.git/objects': [{ name: 'pack', directory: false, link: false }],
      '/p/pkg': [{ name: 'sub', directory: true, link: false }, { name: 'linked.js', directory: false, link: false }],
      '/p/pkg/sub': [{ name: '.git', directory: false, link: false }],
    }
    const listed: string[] = []
    const fs = {
      async readdir(folder: string) {
        listed.push(folder)
        const entries = tree[folder]
        if (entries === undefined) throw Object.assign(new Error(`no ${folder}`), { code: 'ENOENT' })
        return entries
      },
    }
    const links = async (path: string): Promise<number> => (path === '/p/pkg/linked.js' || path === '/p/.git/objects/pack' ? 2 : 1)
    const scanned = await scanProject('/p', { fs, join: posix.join })
    listed.length = 0
    let looks = 0
    const look = oneLook('/p', async (folder) => {
      looks += 1
      return lookThrough(folder, { fs, join: posix.join, links })
    })
    const both = { scan: await look.scan('/p'), linked: await look.linked('/p') }
    expect(both.scan).toEqual(scanned)
    // Hard links in .git too (a clone --local's objects), which the scan does not look into.
    expect(both.linked.files).toEqual(['/p/pkg/linked.js', '/p/.git/objects/pack'])
    expect(looks).toBe(1)
    expect([...listed].sort()).toEqual(Object.keys(tree).sort())
  })

  it('names the links at protected names (a .git at any depth, a protected name at the top, anything in a protected folder there), never following them; other links are no protected path (F-R7-ARRIVAL-1)', async () => {
    const tree: Record<string, { name: string; directory: boolean; link: boolean }[]> = {
      '/p': [{ name: '.git', directory: true, link: false }, { name: '.husky', directory: true, link: true }, { name: '.envrc', directory: false, link: true }, { name: '.vscode', directory: true, link: false }, { name: 'out', directory: true, link: true }, { name: 'pkg', directory: true, link: false }],
      '/p/.git': [{ name: 'hooks', directory: true, link: true }],
      '/p/.vscode': [{ name: 'settings.json', directory: false, link: true }],
      '/p/pkg': [{ name: '.git', directory: true, link: true }, { name: '.husky', directory: true, link: true }],
    }
    const fs = {
      async readdir(folder: string) {
        const entries = tree[folder]
        if (entries === undefined) throw Object.assign(new Error(`no ${folder}`), { code: 'ENOENT' })
        return entries
      },
    }
    const scanned = await scanProject('/p', { fs, join: posix.join })
    expect(scanned.links?.map((entry) => [entry.path, entry.kind, entry.directory])).toEqual([
      ['/p/.husky', 'top', true],
      ['/p/.envrc', 'top', false],
      ['/p/.vscode/settings.json', 'top', false],
      ['/p/pkg/.git', 'git', true],
    ])
    expect(scanned.paths.map((entry) => entry.path)).toEqual(['/p/.git', '/p/.vscode'])
    const looked = await lookThrough('/p', { fs, join: posix.join, links: async () => 1 })
    expect(looked.scan.links).toEqual(scanned.links)
  })

  it("a protected path's record changes kind with what is at its name: a kept link's entries are not carried to a real folder put there, nor a folder's to a link (sameKind)", async () => {
    const backend = memoryBackend({ '/p': ROOT_BEFORE, '/p/.husky': ROOT_BEFORE })
    const old = `(D;;0x1;;;${GROUP})`
    const base = { folder: '/p', real: '/p', ids: IDS, root: [], label: undefined, grantedAt: 0, refreshedAt: 0 }
    const asFolder = async (): Promise<ProjectScan> => ({ paths: [{ path: '/p/.husky', kind: 'top', directory: true }], folders: 1, partial: false, unreadable: [] })
    const asLink = async (): Promise<ProjectScan> => ({ paths: [{ path: '/p/.husky', kind: 'top', directory: false, link: true, identity: 'v:2' }], folders: 1, partial: false, unreadable: [] })
    const linkRecord: ProjectRecord = { ...base, protected: [{ path: '/p/.husky', added: [old], link: true, identity: 'v:1' }] }
    const folder = (await refreshProject(backend, linkRecord, { scan: asFolder, linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }) })).record.protected[0]
    expect(folder?.added).not.toContain(old)
    expect(folder?.link).toBeUndefined()
    const folderRecord: ProjectRecord = { ...base, protected: [{ path: '/p/.husky', added: [old] }] }
    const link = (await refreshProject(backend, folderRecord, { scan: asLink, linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }) })).record.protected[0]
    expect(link).toMatchObject({ link: true, identity: 'v:2' })
    expect(link?.added).not.toContain(old)
    // Another link at the name (another identity): its own entries, not the one before's.
    const other = (await refreshProject(backend, linkRecord, { scan: asLink, linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }) })).record.protected[0]
    expect(other?.added).not.toContain(old)
  })

  it("M5: taking back a kept link's deny where a real folder or file is at its name now counts it gone (Forget, uninstall); anything else still fails", async () => {
    const notLink = Object.assign(new Error('/p/.husky is not a link now'), { notLink: true })
    const backend: AclBackend = { read: async () => ROOT_BEFORE, write: async () => undefined, open: async () => { throw notLink } }
    expect(await removeFromPath(backend, '/p/.husky', [`(D;;0xd0156;;;${GROUP})`], [], undefined, { root: '/p', link: true })).toBe(0)
    await expect(removeFromPath(backend, '/p/.husky', [`(D;;0xd0156;;;${GROUP})`], [], undefined, { root: '/p' })).rejects.toThrow(/not a link now/)
  })

  it('serves a grant and its refresh from that one look', async () => {
    const backend = memoryBackend({ '/p': ROOT_BEFORE, '/p/.git': ROOT_BEFORE })
    const fs = { async readdir(folder: string) { return folder === '/p' ? [{ name: '.git', directory: true, link: false }] : [] } }
    let looks = 0
    const look = oneLook('/p', async (folder) => {
      looks += 1
      return lookThrough(folder, { fs, join: posix.join, links: async () => 1 })
    })
    const { record, failed } = await grantProject(backend, { folder: '/p', real: '/p', ids: IDS, scan: look.scan, linked: look.linked })
    expect(failed).toEqual([])
    expect(record.protected.map((entry) => entry.path)).toEqual(['/p/.git'])
    expect(looks).toBe(1)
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
    expect((await removeProjectAccess(backend, refreshed.record)).failed).toEqual([])
    expect(backend.state.get(real)).toBe(ROOT_BEFORE)
    for (const path of [git.path, holder.path, nested.path]) expect(backend.state.get(path)).toBe(inherited)
  })

  it("keeps a held generation's entry through a new generation and a group change, takes it off once released (after looking for hard links), and at Forget even past the earlier SIDs kept", async () => {
    const OLD = 'S-1-4-111-222-2'
    const NEW = 'S-1-4-333-444-2'
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [git.path]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: { ...IDS, projectSid: OLD }, now: 1, scan: scanOf([git]) })
    const held = [{ generation: 'a'.repeat(32), sid: OLD, since: 2 }]
    // The next generation, holding the old one: both on the folder, in one write.
    const writes = backend.writes.length
    const second = await grantProject(backend, { folder: real, real, ids: { ...IDS, projectSid: NEW }, earlier: first.record, now: 2, scan: scanOf([git]), held })
    expect(backend.writes.slice(writes).filter((path) => path === real)).toHaveLength(1)
    expect(backend.state.get(real)).toContain(`(A;OICI;0x1301bf;;;${OLD})`)
    expect(backend.state.get(real)).toContain(`(A;OICI;0x1301bf;;;${NEW})`)
    expect(second.record.held).toEqual(held)
    expect(second.record.root).toContain(`(A;OICI;0x1301bf;;;${OLD})`)
    // A group change (setup made the group anew) keeps it.
    const regrouped = await grantProject(backend, { folder: real, real, ids: { ...IDS, groupSid: NEW_GROUP, projectSid: NEW }, earlier: second.record, now: 3, scan: scanOf([git]) })
    expect(backend.state.get(real)).toContain(`(A;OICI;0x1301bf;;;${OLD})`)
    expect(regrouped.record.held).toEqual(held)
    // Released: its entry goes in the refresh's write, after the look for hard links; from the record once written.
    const looked: string[] = []
    const released = await refreshProject(backend, regrouped.record, { now: 4, scan: scanOf([git]), linked: async () => (looked.push('look'), { files: [], count: 0, partial: false, unreadable: [] }), release: [OLD] })
    expect(looked).toEqual(['look'])
    expect(backend.state.get(real)).not.toContain(OLD)
    expect(released.record.held).toBeUndefined()
    expect(released.record.root.some((text) => text.includes(OLD))).toBe(false)
    // Forget takes a held SID back even where the record's earlier SIDs no longer name it.
    const again = await grantProject(backend, { folder: real, real, ids: { ...IDS, groupSid: NEW_GROUP, projectSid: OLD }, earlier: released.record, now: 5, scan: scanOf([git]), held: [{ generation: 'b'.repeat(32), sid: NEW, since: 5 }] })
    expect(backend.state.get(real)).toContain(`(A;OICI;0x1301bf;;;${NEW})`)
    expect((await removeProjectAccess(backend, { ...again.record, earlierSids: [], root: again.record.root.filter((text) => !text.includes(NEW)) }, [GROUP, NEW_GROUP])).failed).toEqual([])
    expect(backend.state.get(real)).not.toContain(NEW)
    expect(backend.state.get(real)).not.toContain(OLD)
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
    const { changed, failed } = await returnOwnership(backend, root, [ACCOUNT], PERSON, { join })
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

describe('hard-linked files in a project (SEC3)', () => {
  const real = 'C:\\Users\\you\\proj'
  const linkedPath = `${real}\\node_modules\\.pnpm\\pkg\\index.js`
  const inherited = `D:AI(A;ID;0x1200a9;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;${PERSON})`
  const linkedOf = (files: readonly string[], extra: Partial<LinkedFiles> = {}) => async (): Promise<LinkedFiles> => ({ files, count: files.length, partial: false, unreadable: [], ...extra })

  it('protects each hard-linked file (its own entries kept, writes denied, reads and DELETE given, Medium label) before the folder carries anything down, and puts it back at Forget', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const { record, failed } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    expect(failed).toEqual([])
    expect(backend.writes.indexOf(linkedPath)).toBeLessThan(backend.writes.indexOf(real))
    expect(backend.state.get(linkedPath)).toBe(`D:P(D;;0xc0116;;;${GROUP})(A;;0x1200a9;;;BU)(A;;FA;;;SY)(A;;FA;;;${PERSON})(A;;0x1200a9;;;${GROUP})${LINKED_LABEL}`)
    expect(record.linked).toEqual([{ path: linkedPath, original: inherited }])
    const mask = linkedFileAce(GROUP).mask ?? 0
    expect(mask & RIGHTS.delete).toBe(0)
    expect(mask & 0x2).toBe(0x2)
    // Forget: the folder's entries taken back first, the file put back last (its own entries, unprotected: what it
    // inherits is worked out where it is written).
    const writes = backend.writes.length
    expect((await removeProjectAccess(backend, record, [GROUP], [], { linked: linkedOf([linkedPath]) })).failed).toEqual([])
    expect(backend.writes.slice(writes).at(-1)).toBe(linkedPath)
    expect(backend.writes.slice(writes).indexOf(real)).toBeLessThan(backend.writes.slice(writes).lastIndexOf(linkedPath))
    expect(backend.state.get(linkedPath)).toBe('D:AI')
  })

  it("fails closed: a look cut short, a folder or a file it could not read, or a file it could not protect, keeps the folder's commands waiting and grants nothing", async () => {
    for (const extra of [{ partial: true }, { partial: true, unreadable: [`${real}\\locked: EPERM`] }]) {
      const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
      const refused = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath], extra) })
      expect(refused.failed.length).toBeGreaterThan(0)
      for (const line of refused.failed) expect(line.startsWith('could not look in') || line.includes('were not looked through'), line).toBe(false)
      expect(backend.state.get(real)).toBe(ROOT_BEFORE)
      expect(refused.record.linkedAgain).toBe(true)
      // Looked for again, whole this time: granted.
      const again = await grantProject(backend, { folder: real, real, ids: IDS, earlier: refused.record, scan: scanOf([]), linked: linkedOf([linkedPath]) })
      expect(again.failed).toEqual([])
      expect(backend.state.get(real)).toContain(GROUP)
    }
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const write = backend.write.bind(backend)
    backend.write = async (path, change) => {
      if (path === linkedPath) throw Object.assign(new Error('Access is denied'), { code: 5 })
      await write(path, change)
    }
    const refused = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    expect(refused.failed[0]).toMatch(/hard link that could not be kept from commands: Access is denied/)
    expect(backend.state.get(real)).toBe(ROOT_BEFORE)
  })

  it('looks for hard links in a folder before anything is carried down through it after the grant (a new nested .git), and in a grant from before SEC3', async () => {
    const nested = `${real}\\node_modules\\pkg`
    const git = { path: `${nested}\\.git`, kind: 'git' as const, directory: true }
    const later = `${git.path}\\objects\\ab`
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [git.path]: inherited, [later]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([]) })
    const looked: (string | undefined)[] = []
    const finder = async (folder: string): Promise<LinkedFiles> => {
      looked.push(folder)
      return { files: folder === real ? [] : [later], count: folder === real ? 0 : 1, partial: false, unreadable: [] }
    }
    const writes = backend.writes.length
    const refreshed = await refreshProject(backend, first.record, { scan: scanOf([git]), linked: finder })
    expect(looked).toEqual([real, git.path])
    expect(backend.writes.slice(writes)).toEqual([later, git.path])
    expect(backend.state.get(later)).toContain('D:P')
    expect(refreshed.record.linked?.map((entry) => entry.path)).toEqual([later])
    // Every refresh looks again, so a link made between scans is protected before the next command.
    await refreshProject(backend, refreshed.record, { scan: scanOf([git]), linked: finder })
    expect(looked).toEqual([real, git.path, real])
    // A record from before SEC3 (no `linked`): looked for through the whole folder again.
    await refreshProject(backend, { ...refreshed.record, linked: undefined }, { scan: scanOf([git]), linked: finder })
    expect(looked).toEqual([real, git.path, real, real])
  })

  it('protects anew under a new group from what each file was; one no longer linked stays protected while the folder is granted (no name outside it known), and is put back at Forget', async () => {
    const other = `${real}\\other.js`
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited, [other]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath, other]) })
    const second = await grantProject(backend, { folder: real, real, ids: { ...IDS, groupSid: NEW_GROUP }, earlier: first.record, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    expect(second.failed).toEqual([])
    expect(backend.state.get(linkedPath)).toBe(`D:P(D;;0xc0116;;;${NEW_GROUP})(A;;0x1200a9;;;BU)(A;;FA;;;SY)(A;;FA;;;${PERSON})(A;;0x1200a9;;;${NEW_GROUP})${LINKED_LABEL}`)
    expect(second.record.linked?.map((entry) => [entry.path, entry.original])).toEqual([[linkedPath, inherited], [other, inherited]])
    // other.js no longer found linked, and no name of it outside the projects known: never put back through the
    // project's own name while that is granted.
    expect(backend.state.get(other)).toContain('D:P')
    expect((await removeProjectAccess(backend, second.record, [GROUP, NEW_GROUP], [], { linked: linkedOf([linkedPath]) })).failed).toEqual([])
    expect(backend.state.get(other)).toBe('D:AI')
  })

  it('puts a linked file back through its other name, by identity (what it inherits worked out from its own folder), even once the project name is gone; and leaves one another project still links', async () => {
    const fs = virtualNtfs()
    const store = 'C:\\Users\\you\\store'
    const storeFile = `${store}\\pkg.js`
    const storeDacl = `D:AI(A;OICIID;0x1200a9;;;BU)(A;OICIID;FA;;;${PERSON})`
    fs.put('C:\\', { kind: 'dir', dacl: storeDacl, label: '', owner: PERSON })
    fs.put('C:\\Users', { kind: 'dir', dacl: storeDacl, label: '', owner: PERSON })
    fs.put('C:\\Users\\you', { kind: 'dir', dacl: storeDacl, label: '', owner: PERSON })
    fs.put(real, { kind: 'dir', dacl: ROOT_BEFORE, label: '', owner: PERSON })
    fs.put(`${real}\\node_modules`, { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put(store, { kind: 'dir', dacl: storeDacl, label: '', owner: PERSON })
    fs.put(storeFile, { kind: 'file', dacl: `D:AI(A;ID;0x1200a9;;;BU)(A;ID;FA;;;${PERSON})`, label: '', owner: PERSON })
    const projectName = `${real}\\node_modules\\pkg.js`
    fs.link(projectName, storeFile)
    const finder = linkedOf([projectName])
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: finder })
    expect(first.failed).toEqual([])
    const entry = first.record.linked?.[0]
    expect(entry?.identity).toMatch(/^[0-9a-f]+:[0-9a-f]+$/)
    expect(entry?.names).toEqual([storeFile.toLowerCase()])
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
    // A second project linking the same file takes what it was from the first one's record, not Fieldbook's protection.
    const identity = entry?.identity ?? ''
    const real2 = 'C:\\Users\\you\\proj2'
    fs.put(real2, { kind: 'dir', dacl: ROOT_BEFORE, label: '', owner: PERSON })
    fs.link(`${real2}\\pkg.js`, storeFile)
    const second = await grantProject(fs.backend, { folder: real2, real: real2, ids: { ...IDS, projectSid: 'S-1-4-1-2-2' }, scan: scanOf([]), linked: linkedOf([`${real2}\\pkg.js`]), knownOriginal: (one) => (one === identity ? entry?.original : undefined) })
    expect(second.record.linked?.[0]?.original).toBe(entry?.original)
    fs.unlink(`${real2}\\pkg.js`)
    // Another project linking the same file: kept protected when this one is forgotten.
    expect((await removeProjectAccess(fs.backend, first.record, [GROUP], [], { linked: finder, keep: (one) => one === identity })).failed).toEqual([])
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
    // The project's name removed (a reinstall), then forgotten: put back through the store's name.
    fs.unlink(projectName)
    expect((await removeProjectAccess(fs.backend, first.record, [GROUP], [], { linked: linkedOf([]) })).failed).toEqual([])
    expect(fs.get(storeFile)?.dacl).toBe('D:AI')
    expect(fs.openCount()).toBe(0)
  })

  it('works out what a file was where Fieldbook protected it and no record says (its own entries taken off)', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: `D:P(D;;0xc0116;;;${GROUP})(A;;FA;;;${PERSON})(A;;0x1200a9;;;${GROUP})${LINKED_LABEL}` })
    // No identity from this backend: the protection there is taken as Fieldbook's, and what it was worked out.
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]), knownOriginal: () => inherited })
    expect(record.linked?.[0]?.original).toBe(`D:AI(A;;FA;;;${PERSON})`)
  })

  /** A store with one file F that a project names twice (p1, p2), as pnpm does for identical files. */
  function storeTree() {
    const fs = virtualNtfs()
    const store = 'C:\\Users\\you\\store'
    const storeFile = `${store}\\f.js`
    const storeDacl = `D:AI(A;OICIID;0x1200a9;;;BU)(A;OICIID;FA;;;${PERSON})`
    for (const folder of ['C:\\', 'C:\\Users', 'C:\\Users\\you', store]) fs.put(folder, { kind: 'dir', dacl: storeDacl, label: '', owner: PERSON })
    fs.put(real, { kind: 'dir', dacl: ROOT_BEFORE, label: '', owner: PERSON })
    fs.put(`${real}\\a`, { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put(storeFile, { kind: 'file', dacl: `D:AI(A;ID;0x1200a9;;;BU)(A;ID;FA;;;${PERSON})`, label: '', owner: PERSON })
    const p1 = `${real}\\a\\LICENSE`
    const p2 = `${real}\\a\\LICENSE.md`
    fs.link(p1, storeFile)
    fs.link(p2, storeFile)
    return { fs, store, storeFile, p1, p2 }
  }

  it('keeps a file protected while a path the look found still names it, though another of its recorded names is gone (no write through the grant)', async () => {
    const { fs, storeFile, p1, p2 } = storeTree()
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1, p2]) })
    expect(first.failed).toEqual([])
    // The second name takes the first's record of what the file was, not Fieldbook's protection.
    expect(first.record.linked?.map((entry) => entry.original)).toEqual([first.record.linked?.[0]?.original, first.record.linked?.[0]?.original])
    fs.unlink(p1)
    const again = await refreshProject(fs.backend, { ...first.record, linkedAgain: true }, { scan: scanOf([]), linked: linkedOf([p2]) })
    expect(again.failed).toEqual([])
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
    expect(again.record.linked?.map((entry) => entry.path).sort()).toEqual([p1, p2].sort())
  })

  it('never puts a file back through a name in a recorded project, nor through its own while granted; it stays protected and recorded', async () => {
    const { fs, storeFile, p1 } = storeTree()
    const other = 'C:\\Users\\you\\other'
    fs.put(other, { kind: 'dir', dacl: ROOT_BEFORE, label: '', owner: PERSON })
    fs.link(`${other}\\f.js`, storeFile)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]), projectRoots: [real, other] })
    const entry = first.record.linked?.[0]
    expect(entry?.names?.[0]).toBe(storeFile.toLowerCase())
    // Its store name gone: only the other project's name and its own are left.
    fs.unlink(storeFile)
    fs.unlink(`${real}\\a\\LICENSE.md`)
    expect(await restoreLinked(fs.backend, entry as LinkedRecord, real, [GROUP], { projectRoots: [real, other], rootGranted: true })).toBe('kept')
    expect(fs.get(p1)?.dacl).toContain('D:P')
    // Forget: the grant taken off first, then through its own name.
    expect((await removeProjectAccess(fs.backend, first.record, [GROUP], [], { linked: linkedOf([p1]), projectRoots: [real, other] })).failed).toEqual([])
    expect(fs.get(p1)?.dacl).not.toContain('D:P')
  })

  it('keeps the record of a file replaced at its path (a reinstall) and puts that file back, and takes the next name when one cannot be opened', async () => {
    const { fs, storeFile, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    const old = first.record.linked?.[0] as LinkedRecord
    // A dead name first: the next is tried.
    const withDead = { ...first.record, linked: [{ ...old, names: ['C:\\Users\\you\\gone\\f.js', ...(old.names ?? [])] }] }
    // Reinstalled: another file at p1, linked to a new store file.
    fs.unlink(p1)
    fs.put('C:\\Users\\you\\store\\g.js', { kind: 'file', dacl: `D:AI(A;ID;FA;;;${PERSON})`, label: '', owner: PERSON })
    fs.link(p1, 'C:\\Users\\you\\store\\g.js')
    const again = await refreshProject(fs.backend, { ...withDead, linkedAgain: true }, { scan: scanOf([]), linked: linkedOf([p1]) })
    expect(again.failed).toEqual([])
    // The old store file put back (through its store name, the dead name passed over); the new one protected.
    expect(fs.get(storeFile)?.dacl).toBe('D:AI')
    expect(fs.get(p1)?.dacl).toContain('D:P')
    expect(again.record.linked?.length).toBe(1)
  })

  it('returns what is still protected when Forget cannot finish, the links it found since included (kept recorded)', async () => {
    const later = `${real}\\later.js`
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited, [later]: inherited })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    const write = backend.write.bind(backend)
    backend.write = async (path, change) => {
      if (path === real) throw Object.assign(new Error('Access is denied'), { code: 5 })
      await write(path, change)
    }
    const removal = await removeProjectAccess(backend, record, [GROUP], [], { linked: linkedOf([linkedPath, later]) })
    expect(removal.failed.length).toBeGreaterThan(0)
    expect(removal.linked.map((entry) => entry.path).sort()).toEqual([later, linkedPath].sort())
    expect(removal.linked.find((entry) => entry.path === later)?.original).toBe(inherited)
  })

  it("is done with a record whose file is gone from every name it had (a pruned store, a plain copy at its path), and never puts one back through a name in a project that holds this one", async () => {
    const { fs, storeFile, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    const entry = first.record.linked?.[0] as LinkedRecord
    // Nested: this project inside an outer one still granted; its store name gone.
    const outer = 'C:\\Users\\you'
    fs.unlink(storeFile)
    expect(await restoreLinked(fs.backend, entry, real, [GROUP], { projectRoots: [real, outer], rootGranted: false })).toBe('kept')
    expect(fs.get(p1)?.dacl).toContain('D:P')
    // The store pruned and a plain copy at its path here: nothing of it is left to put back.
    fs.unlink(p1)
    fs.put(p1, { kind: 'file', dacl: inherited, label: '', owner: PERSON })
    expect(await restoreLinked(fs.backend, entry, real, [GROUP], { projectRoots: [real], rootGranted: false })).toBe('done')
    expect(fs.get(p1)?.dacl).toBe(inherited)
  })

  it('tells a name inside a project by the identities of its folders, though spelled another way (a volume reached by a drive and by a folder mount)', async () => {
    const { fs, storeFile, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    // The project's folder also reached as D:\proj (another spelling of the same folder), and the file named there too.
    fs.put('D:\\', { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.link('D:\\proj', real)
    fs.link('D:\\proj\\a', `${real}\\a`)
    fs.link('D:\\proj\\a\\LICENSE', p1)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    const entry = { ...(first.record.linked?.[0] as LinkedRecord), names: ['D:\\proj\\a\\LICENSE'] }
    fs.unlink(storeFile)
    // D:\proj\a\LICENSE is in the project (by identity), the folder still granted: never put back through it.
    expect(await projectPlaces(fs.backend, [real]).inside('D:\\proj\\a\\LICENSE')).toBe(true)
    expect(await projectPlaces(fs.backend, [real]).inside(storeFile)).toBe(false)
    expect(await restoreLinked(fs.backend, entry, real, [GROUP], { projectRoots: [real], rootGranted: true })).toBe('kept')
    expect(fs.get(p1)?.dacl).toContain('D:P')
  })

  it("leaves to another project's record a file it no longer finds (kept, never dropped), and keeps one record of a file a path names again", async () => {
    const { fs, storeFile, p1, p2 } = storeTree()
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1, p2]) })
    const identity = first.record.linked?.[0]?.identity as string
    fs.unlink(p1)
    fs.unlink(p2)
    const after = await refreshProject(fs.backend, { ...first.record, linkedAgain: true }, { scan: scanOf([]), linked: linkedOf([]), keep: (one) => one === identity })
    expect(after.record.linked?.map((entry) => entry.identity)).toEqual([identity, identity])
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
    // p1 to another file, then back to the first: one record of it, no orphan left over.
    const { fs: fs2, p1: q1 } = storeTree()
    fs2.unlink(`${real}\\a\\LICENSE.md`)
    const a = await grantProject(fs2.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([q1]) })
    const firstFile = fs2.get(q1)
    fs2.unlink(q1)
    fs2.put(q1, { kind: 'file', dacl: inherited, label: '', owner: PERSON })
    fs2.link(`${real}\\a\\other`, q1)
    const b = await refreshProject(fs2.backend, { ...a.record, linkedAgain: true }, { scan: scanOf([]), linked: linkedOf([q1]) })
    fs2.unlink(q1)
    fs2.link(q1, 'C:\\Users\\you\\store\\f.js')
    expect(fs2.get(q1)).toBe(firstFile)
    const c = await refreshProject(fs2.backend, { ...b.record, linkedAgain: true }, { scan: scanOf([]), linked: linkedOf([q1]) })
    expect(c.record.linked?.filter((entry) => entry.identity === a.record.linked?.[0]?.identity)).toHaveLength(1)
  })

  it('never writes a record with no identity onto a file whose identity can be told, nor takes it for gone (it stays)', async () => {
    const { fs, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    const { identity: _identity, names: _names, ...noIdentity } = first.record.linked?.[0] as LinkedRecord
    // Not written (it cannot be told to be this file), and not taken for gone (no name of it is known).
    expect(await restoreLinked(fs.backend, noIdentity, real, [GROUP], { projectRoots: [real], rootGranted: false })).toBe('kept')
    // Nor where every name it had is gone: where it is cannot be told without its identity.
    expect(await restoreLinked(fs.backend, { ...noIdentity, names: ['C:\\Users\\you\\gone\\x.js'] }, real, [GROUP], { projectRoots: [real], rootGranted: false })).toBe('kept')
    expect(fs.get(p1)?.dacl).toContain('D:P')
  })

  /** Two granted projects A (`real`) and B, each naming one store file X. */
  async function twoProjects() {
    const { fs, storeFile } = storeTree()
    const b = 'C:\\Users\\you\\b'
    fs.put(b, { kind: 'dir', dacl: ROOT_BEFORE, label: '', owner: PERSON })
    const inA = `${real}\\a\\LICENSE`
    const inB = `${b}\\LICENSE`
    fs.unlink(`${real}\\a\\LICENSE.md`)
    fs.link(inB, storeFile)
    const roots = [real, b]
    const finder = (folder: string) => linkedOf(folder.toLowerCase() === real.toLowerCase() ? [inA] : [inB])()
    const a = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: finder, projectRoots: roots })
    const bb = await grantProject(fs.backend, { folder: b, real: b, ids: { ...IDS, projectSid: 'S-1-4-9-9-2' }, scan: scanOf([]), linked: finder, projectRoots: roots })
    return { fs, storeFile, b, inA, inB, finder, records: [a.record, bb.record] }
  }

  it("uninstall that cannot finish A keeps A's record of a file B also links, so B's turn leaves it protected", async () => {
    const { fs, storeFile, finder, records } = await twoProjects()
    // A's own folder cannot be written (its grant cannot be taken back).
    fs.hooks.onBeforeWrite = (node) => {
      if (node === fs.get(real)) throw Object.assign(new Error('Access is denied'), { code: 5 })
    }
    const { record } = await removeAllAccess(fs.backend, { v: 1, projects: records, reads: [] }, { linked: finder })
    expect(record.projects.map((project) => project.real)).toEqual([real])
    expect(record.projects[0]?.linked?.map((entry) => entry.identity)).toEqual([records[0]?.linked?.[0]?.identity])
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
  })

  it("Forget of one folder recorded twice (two names for it) that cannot finish keeps each record's file protected for the other", async () => {
    const { fs, storeFile } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const p1 = `${real}\\a\\LICENSE`
    const finder = linkedOf([p1])
    const one = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: finder })
    // The same folder recorded again under another name for it (a link to it that a session ran in).
    const two = { ...one.record, folder: 'C:\\Users\\you\\alias', ids: { ...IDS, projectSid: 'S-1-4-9-9-2' } }
    const stateDir = mkdtempSync(join(testFolder(), 'forget-keep-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    await writeAccessRecord(accessRecordFile(stateDir), { v: 1, projects: [one.record, two], reads: [] })
    const access = new WindowsProjectAccess({ backend: fs.backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON, accountSids: [] }), stateDir, log: () => undefined, realFolder: async (folder) => (folder === 'C:\\Users\\you\\alias' ? real : folder), linked: finder })
    await access.open()
    // Its grant cannot be taken back: neither record finishes.
    fs.hooks.onBeforeWrite = (node) => {
      if (node === fs.get(real)) throw Object.assign(new Error('Access is denied'), { code: 5 })
    }
    const result = await access.forgetUnlessRunning(real)
    expect(result !== 'busy' && result.failed.length > 0).toBe(true)
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
    expect(access.record.projects.map((project) => project.linked?.length)).toEqual([1, 1])
  })

  it("is not done with a file it cannot find at a name it knows while the file is still there under another (asked by its ID)", async () => {
    const { fs, storeFile, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    // No name of it recorded; its name here now holds another file; the store's file lives on under an unrecorded name.
    const { names: _names, ...entry } = first.record.linked?.[0] as LinkedRecord
    fs.link('C:\\Users\\you\\elsewhere.js', storeFile)
    fs.unlink(storeFile)
    fs.unlink(p1)
    fs.put(p1, { kind: 'file', dacl: inherited, label: '', owner: PERSON })
    expect(await restoreLinked(fs.backend, entry, real, [GROUP], { projectRoots: [real], rootGranted: true })).toBe('kept')
    // Gone everywhere (its last name removed): done.
    fs.unlink('C:\\Users\\you\\elsewhere.js')
    expect(await restoreLinked(fs.backend, entry, real, [GROUP], { projectRoots: [real], rootGranted: true })).toBe('done')
  })

  it('takes a name to be inside a project when a folder on the way (or a project folder) cannot be read', async () => {
    const { fs } = storeTree()
    fs.put('D:\\', { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put('D:\\x', { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    expect(await projectPlaces(fs.backend, [real]).inside('D:\\x\\f.js')).toBe(false)
    fs.hooks.onOpen = (node) => (node === fs.get('D:\\x') ? ERROR_SHARING_VIOLATION : undefined)
    expect(await projectPlaces(fs.backend, [real]).inside('D:\\x\\f.js')).toBe(true)
    fs.hooks.onOpen = (node) => (node === fs.get(real) ? 5 : undefined)
    expect(await projectPlaces(fs.backend, [real]).inside('D:\\x\\f.js')).toBe(true)
  })

  it('reads names until a few outside every project are had, not all of them', async () => {
    const { fs, storeFile, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    for (const at of [1, 2, 3, 4, 5, 6]) fs.link(`C:\\Users\\you\\store\\copy${String(at)}.js`, storeFile)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    expect(first.record.linked?.[0]?.names).toHaveLength(3)
  })

  it('keeps one record of a file: no orphan beside a found record of it, nor two orphans of one file', async () => {
    const { fs, p1 } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([p1]) })
    const x = first.record.linked?.[0] as LinkedRecord
    const twice = await protectLinkedFiles(fs.backend, real, GROUP, [x, { ...x }], linkedOf([p1]))
    expect(twice.linked).toHaveLength(1)
    // Y: another file, still there under a name not recorded, its path here now X's: kept, once.
    const other = fs.put('C:\\Users\\you\\store\\y.js', { kind: 'file', dacl: inherited, label: '', owner: PERSON })
    const yIdentity = `${other.volume.toString(16)}:${other.id.toString(16)}`
    const y = { path: p1, identity: yIdentity, original: inherited }
    const orphaned = await protectLinkedFiles(fs.backend, real, GROUP, [x, y, { ...y }], linkedOf([p1]))
    expect(orphaned.linked.filter((entry) => entry.identity === yIdentity)).toHaveLength(1)
  })

  it("returns every record when Forget's look is not whole, and keeps a project whose drive is not there", async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    const partial = await removeProjectAccess(backend, record, [GROUP], [], { linked: linkedOf([linkedPath], { partial: true }) })
    expect(partial.linked).toEqual(record.linked)
    const granted = backend.state.get(real)
    const unplugged = await removeProjectAccess(backend, record, [GROUP], [], { linked: linkedOf([linkedPath]), volumePresent: () => false })
    expect(unplugged.failed[0]).toMatch(/drive is not there/)
    expect(unplugged.linked).toEqual(record.linked)
    expect(backend.state.get(real)).toBe(granted)
  })

  it('reads each project folder once for all the files Forget puts back', async () => {
    const { fs, storeFile } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const files = [1, 2, 3, 4, 5].map((at) => `${real}\\a\\f${String(at)}.js`)
    for (const [at, path] of files.entries()) {
      fs.put(`C:\\Users\\you\\store\\g${String(at)}.js`, { kind: 'file', dacl: `D:AI(A;ID;FA;;;${PERSON})`, label: '', owner: PERSON })
      fs.link(path, `C:\\Users\\you\\store\\g${String(at)}.js`)
    }
    void storeFile
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf(files), projectRoots: [real, 'C:\\Users\\you\\other'] })
    let rootOpens = 0
    fs.hooks.onOpen = (node) => {
      if (node === fs.get(real)) rootOpens += 1
      return undefined
    }
    const removal = await removeProjectAccess(fs.backend, first.record, [GROUP], [], { linked: linkedOf(files), projectRoots: [real, 'C:\\Users\\you\\other'] })
    expect(removal.failed).toEqual([])
    // Its own walks and writes open it a few times; the places check once, not once per file.
    expect(rootOpens).toBeLessThanOrEqual(5)
  })

  /** A WindowsProjectAccess over the virtual file system, its record as given. */
  async function accessOver(fs: ReturnType<typeof virtualNtfs>, backend: AclBackend, records: readonly ProjectRecord[], finder: (folder: string) => Promise<LinkedFiles>) {
    const stateDir = mkdtempSync(join(testFolder(), 'linked-lock-'))
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }))
    await writeAccessRecord(accessRecordFile(stateDir), { v: 1, projects: records, reads: [] })
    const access = new WindowsProjectAccess({ backend, ids: async () => ({ groupSid: GROUP, personSid: PERSON, accountSids: [] }), stateDir, log: () => undefined, realFolder: async (folder) => folder, linked: finder, scan: scanOf([]) })
    await access.open()
    void fs
    return access
  }

  it("never lets one folder's Forget put back a file while another folder's grant of it is under way (one lock for all)", async () => {
    const { fs, storeFile, b, finder, records } = await twoProjects()
    // B not granted yet: only A recorded. B's grant will stop before writing its folder until let go.
    let letGo: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { letGo = resolve })
    const open = fs.backend.open as NonNullable<AclBackend['open']>
    const gated: AclBackend = {
      ...fs.backend,
      open: async (path, options) => {
        const target = await open(path, options)
        if (path.toLowerCase() !== b.toLowerCase()) return target
        return { ...target, write: async (change) => { await gate; await target.write(change) } }
      },
    }
    const access = await accessOver(fs, gated, [records[0] as ProjectRecord], finder)
    const granting = access.started(b, 'session-b')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const forgetting = access.forget(real)
    await new Promise((resolve) => setTimeout(resolve, 50))
    letGo()
    await Promise.all([granting, forgetting])
    await access.settled()
    // B still links X and is granted: X stays protected.
    expect(access.record.projects.map((project) => project.real)).toEqual([b])
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
  })

  it('Forget of a folder and one inside it, both linking a file: the last of them puts the file back', async () => {
    const { fs, storeFile } = storeTree()
    fs.unlink(`${real}\\a\\LICENSE.md`)
    const inner = `${real}\\a`
    const p1 = `${real}\\a\\LICENSE`
    const finder = linkedOf([p1])
    const outer = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: finder, projectRoots: [real, inner] })
    const innerGrant = await grantProject(fs.backend, { folder: inner, real: inner, ids: { ...IDS, projectSid: 'S-1-4-9-9-2' }, scan: scanOf([]), linked: finder, projectRoots: [real, inner] })
    const access = await accessOver(fs, fs.backend, [outer.record, innerGrant.record], finder)
    const result = await access.forgetUnlessRunning(real)
    expect(result !== 'busy' && result.failed).toEqual([])
    expect(access.record.projects).toEqual([])
    expect(fs.get(storeFile)?.dacl).not.toContain('D:P')
  })

  it('when two projects both stop linking a file, the last to look puts it back (one kept only for the other does not count)', async () => {
    const { fs, storeFile, inA, inB, records } = await twoProjects()
    fs.unlink(inA)
    fs.unlink(inB)
    const none = linkedOf([])
    const [a, b] = records as [ProjectRecord, ProjectRecord]
    const roots = [real, b.real]
    const a1 = await refreshProject(fs.backend, { ...a, linkedAgain: true }, { scan: scanOf([]), linked: none, keep: linkedLookups([b]).keep, projectRoots: roots })
    expect(fs.get(storeFile)?.dacl).toContain('D:P')
    expect(a1.record.linked?.[0]?.stale).toBe(true)
    const b1 = await refreshProject(fs.backend, { ...b, linkedAgain: true }, { scan: scanOf([]), linked: none, keep: linkedLookups([a1.record]).keep, projectRoots: roots })
    expect(fs.get(storeFile)?.dacl).not.toContain('D:P')
    expect(b1.record.linked).toEqual([])
    const a2 = await refreshProject(fs.backend, { ...a1.record, linkedAgain: true }, { scan: scanOf([]), linked: none, keep: linkedLookups([b1.record]).keep, projectRoots: roots })
    expect(a2.record.linked).toEqual([])
  })

  it('takes nothing back at Forget when its look for hard links is not whole', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    const granted = backend.state.get(real)
    const failed = (await removeProjectAccess(backend, record, [GROUP], [], { linked: linkedOf([linkedPath], { partial: true }) })).failed
    expect(failed.at(-1)).toMatch(/nothing taken back/)
    expect(backend.state.get(real)).toBe(granted)
    expect(backend.state.get(linkedPath)).toContain('D:P')
  })

  it('looks for a new hard link on every refresh, even where no link was recorded before', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([]) })
    let looked = 0
    const finder = async (): Promise<LinkedFiles> => {
      looked += 1
      return { files: [linkedPath], count: 1, partial: false, unreadable: [] }
    }
    await refreshProject(backend, first.record, { scan: scanOf([]), linked: finder })
    expect(looked).toBe(1)
    expect(backend.state.get(linkedPath)).toContain(LINKED_LABEL)
    const second = await refreshProject(backend, first.record, { scan: scanOf([]), linked: finder })
    expect(looked).toBe(2)
    expect(second.record.linked).toHaveLength(1)
  })

  it('restores a linked file Medium label before writing again', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    const moved = `D:(A;OICI;0x1301bf;;;${PROJECT_SID})(D;OICIID;WDWO;;;${GROUP})S:AI(ML;OICI;NW;;;LW)`
    backend.state.set(linkedPath, moved)
    const earlier = { ...first.record, linked: [{ path: linkedPath, original: inherited }] }
    const again = await refreshProject(backend, earlier, { scan: scanOf([]), linked: linkedOf([linkedPath]) })
    expect(again.failed).toEqual([])
    expect(backend.state.get(linkedPath)).toContain(LINKED_LABEL)
    const low = parseSddl(backend.state.get(linkedPath) ?? '')
    expect(low.label?.aces.some((entry) => entry.sid === 'S-1-16-4096')).toBe(false)
  })

  it('protects again a linked file whose DACL is still protected but whose label is Low or not no-write-up, and finds its record again (no longer kept for another only)', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    const protectedDacl = (backend.state.get(linkedPath) ?? '').replace(/S:.*$/, '')
    expect(protectedDacl).toMatch(/^D:P\(/)
    // Fieldbook's protected DACL kept whole, its label Low (moved out of a granted folder and linked back), or Medium
    // with no-read-up alone: either lets a Low command write it.
    for (const label of ['S:(ML;;NW;;;LW)', 'S:(ML;;NR;;;ME)', 'S:(ML;OICIIO;NW;;;ME)']) {
      backend.state.set(linkedPath, `${protectedDacl}${label}`)
      const earlier = { ...first.record, linked: [{ path: linkedPath, original: inherited, stale: true as const }] }
      const again = await refreshProject(backend, earlier, { scan: scanOf([]), linked: linkedOf([linkedPath]) })
      expect(again.failed).toEqual([])
      expect(backend.state.get(linkedPath)).toBe(`${protectedDacl}${LINKED_LABEL}`)
      expect(again.record.linked).toEqual([{ path: linkedPath, original: inherited }])
    }
  })

  it("under a new project SID alone, writes the folder once (the old SID's entry off, the new one's on), after its hard-linked files, which keep no project's SID", async () => {
    const NEXT_SID = 'S-1-4-111-222-2'
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: inherited })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([]) })
    // A file of the folder's, moved out by the person and hard-linked back: its inherited entries name the old SID.
    const moved = `D:AI(A;ID;0x1301bf;;;${GROUP})(A;ID;0x1301bf;;;${PROJECT_SID})(D;ID;0xc0000;;;${GROUP})(A;ID;FA;;;SY)S:AI(ML;ID;NW;;;LW)`
    backend.state.set(linkedPath, moved)
    const writes = backend.writes.length
    const second = await grantProject(backend, { folder: real, real, ids: { ...IDS, projectSid: NEXT_SID }, earlier: first.record, scan: scanOf([]), linked: linkedOf([linkedPath]) })
    expect(second.failed).toEqual([])
    expect(backend.writes.slice(writes)).toEqual([linkedPath, real])
    const root = backend.state.get(real) ?? ''
    expect(root).toContain(`(A;OICI;0x1301bf;;;${NEXT_SID})`)
    expect(root).not.toContain(PROJECT_SID)
    expect(second.record.root).toContain(`(A;OICI;0x1301bf;;;${NEXT_SID})`)
    expect(second.record.root.join('')).not.toContain(PROJECT_SID)
    // The linked file: protected, Medium, and no entry for any project's SID (nor the group's Modify) of its own.
    const file = backend.state.get(linkedPath) ?? ''
    expect(file).toBe(`D:P(D;;0xc0116;;;${GROUP})(A;;FA;;;SY)(A;;0x1200a9;;;${GROUP})${LINKED_LABEL}`)
    expect((await removeProjectAccess(backend, second.record, [GROUP], [], { linked: linkedOf([linkedPath]) })).failed).toEqual([])
    expect(backend.state.get(real)).toBe(ROOT_BEFORE)
  })

  it('takes a record from before this design ({ path, added }) back gracefully at Forget', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [linkedPath]: `D:AI(D;;0xc0116;;;${GROUP})(A;ID;FA;;;SY)` })
    const { record } = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: linkedOf([]) })
    const legacy = { ...record, linked: [{ path: linkedPath, added: [`(D;;0xc0116;;;${GROUP})`] } as unknown as LinkedRecord] }
    expect((await removeProjectAccess(backend, legacy, [GROUP], [], { linked: linkedOf([]) })).failed).toEqual([])
    expect(backend.state.get(linkedPath)).toBe('D:AI(A;ID;FA;;;SY)')
  })
})

describe('a project under a folder that passes writes in (T2, T3)', () => {
  const real = 'C:\\dev\\proj'
  const ACCOUNT = 'S-1-5-21-4075944786-3062019446-399701093-1031'
  // As Windows gives a folder made at the top of C: (CREATOR OWNER carried down: a command's file gets an entry for the
  // account that made it), and one under a folder that gives Everyone Full control.
  const UNDER_DRIVE = 'D:AI(A;OICIIOID;GA;;;CO)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;CIID;LC;;;BU)(A;CIIOID;DC;;;BU)(A;OICIID;0x1200a9;;;BU)'
  const UNDER_EVERYONE = 'D:AI(A;OICIID;FA;;;WD)(A;OICIID;FA;;;SY)(A;OICIID;0x1200a9;;;WD)'
  const rewrite = { personSid: PERSON, accountSids: [ACCOUNT] }

  it("rewrites the folder's DACL where CREATOR OWNER's, Everyone's or an account's entry would pass a write in: protected, CREATOR OWNER's for the person, Everyone's writes for Authenticated Users, the accounts' gone", () => {
    const under = parseSddl(UNDER_DRIVE).dacl
    if (under === null) throw new Error('no DACL')
    expect(aclText('D', rewrittenRoot(under, rewrite) ?? under)).toBe(`D:PAI(A;OICIIO;GA;;;${PERSON})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;LC;;;BU)(A;CIIO;DC;;;BU)(A;OICI;0x1200a9;;;BU)`)
    const everyone = parseSddl(UNDER_EVERYONE).dacl ?? under
    // Everyone's reads stay Everyone's: they give nothing to write.
    expect(aclText('D', rewrittenRoot(everyone, rewrite) ?? everyone)).toBe('D:PAI(A;OICI;FA;;;S-1-5-11)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;WD)')
    // An account's own entry (allowed anything) goes; a deny stays first, an explicit entry stays as it was.
    const mixed = parseSddl(`D:AI(A;OICI;0x1301bf;;;${GROUP})(A;;FA;;;${ACCOUNT})(D;OICIID;WD;;;BU)(A;OICIID;FA;;;SY)`).dacl ?? under
    expect(aclText('D', rewrittenRoot(mixed, rewrite) ?? mixed)).toBe(`D:PAI(D;OICI;WD;;;BU)(A;OICI;0x1301bf;;;${GROUP})(A;OICI;FA;;;SY)`)
    // In another project (nested): what it inherits of that project's (its group's, its SID's) is not kept as its own.
    const nested = parseSddl(`D:AI(A;OICIID;0x1301bf;;;${GROUP})(A;OICIID;0x1301bf;;;${PROJECT_SID})(A;OICIIOID;GA;;;CO)(A;OICIID;FA;;;SY)`).dacl ?? under
    expect(aclText('D', rewrittenRoot(nested, { ...rewrite, groupSids: [GROUP] }) ?? nested)).toBe(`D:PAI(A;OICIIO;GA;;;${PERSON})(A;OICIID;FA;;;SY)`.replace('OICIID', 'OICI'))
    // Nothing that passes in: left as it is (a project in the profile, CREATOR OWNER's reads, one not carried down).
    for (const text of [ROOT_BEFORE, 'D:AI(A;OICIIOID;GR;;;CO)(A;OICIID;FA;;;SY)', 'D:AI(A;;FA;;;CO)(A;OICIID;FA;;;SY)', 'D:AI(A;OICIID;0x1200a9;;;WD)']) {
      expect(rewrittenRoot(parseSddl(text).dacl ?? under, rewrite)).toBeUndefined()
    }
    expect(passesIntoProject(parseAce('(A;OICIIO;GA;;;CO)'), new Set())).toBe(true)
    expect(passesIntoProject(parseAce('(A;OICI;0x100;;;WD)'), new Set())).toBe(true)
    expect(passesIntoProject(parseAce(`(A;;0x1200a9;;;${ACCOUNT})`), new Set([ACCOUNT]))).toBe(true)
    expect(passesIntoProject(parseAce('(D;OICI;FA;;;WD)'), new Set())).toBe(false)
  })

  it('grants such a project with its DACL rewritten in the same write, records what it was, and puts that back at Forget', async () => {
    for (const before of [UNDER_DRIVE, UNDER_EVERYONE]) {
      const backend = memoryBackend({ [real]: before })
      const writes: { path: string; dacl?: string | undefined }[] = []
      const watched: AclBackend = { ...backend, write: async (path, change) => (writes.push({ path, dacl: change.dacl }), backend.write(path, change)) }
      const planned = await plannedGrant(watched, real, IDS, { accountSids: [ACCOUNT] })
      expect(planned.rootBefore).toBe(before)
      const { record, failed } = await grantProject(watched, { folder: real, real, ids: IDS, scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }), accountSids: [ACCOUNT] })
      expect(failed).toEqual([])
      expect(writes.filter((write) => write.path === real)).toHaveLength(1)
      const dacl = parseSddl(backend.state.get(real) ?? '').dacl
      expect(dacl?.flags).toBe('PAI')
      expect(dacl?.aces.some((entry) => !entry.flags.includes('ID') && passesIntoProject(entry, new Set([ACCOUNT])))).toBe(false)
      expect(dacl?.aces.some((entry) => entry.flags.includes('ID'))).toBe(false)
      expect(backend.state.get(real)).toContain(`(A;OICI;0x1301bf;;;${PROJECT_SID})`)
      expect(record.rootBefore).toBe(before)
      // A refresh: nothing passes in any more, nothing written.
      const quiet = writes.length
      const again = await refreshProject(watched, record, { scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }), accountSids: [ACCOUNT] })
      expect(writes.length).toBe(quiet)
      expect(again.record.rootBefore).toBe(before)
      // Forget: written as it was (its own entries, inheriting again: Windows works out the rest), once.
      expect((await removeProjectAccess(watched, again.record)).failed).toEqual([])
      expect(writes.slice(quiet)).toEqual([{ path: real, dacl: 'D:AI' }])
    }
  })

  it('rewrites at a refresh where a folder above passes a write in since the grant, and records what it was', async () => {
    const backend = memoryBackend({ [real]: ROOT_BEFORE })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }), accountSids: [ACCOUNT] })
    expect(first.record.rootBefore).toBeUndefined()
    expect(backend.state.get(real)).not.toMatch(/^D:P/)
    // The folder above gives Everyone Full control now: the folder inherits it.
    backend.state.set(real, (backend.state.get(real) ?? '').replace(/\(A;OICIID;FA;;;SY\)/, '(A;OICIID;FA;;;WD)(A;OICIID;FA;;;SY)'))
    const again = await refreshProject(backend, first.record, { scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }), accountSids: [ACCOUNT] })
    expect(again.failed).toEqual([])
    expect(backend.state.get(real)).toMatch(/^D:PAI/)
    expect(backend.state.get(real)).not.toContain(';WD)')
    expect(backend.state.get(real)).toContain('(A;OICI;FA;;;S-1-5-11)')
    // What it was: the folder's DACL then, Fieldbook's own entries out.
    expect(again.record.rootBefore).toBe('D:AI(A;OICIID;FA;;;WD)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-4075944786-3062019446-399701093-1003)')
  })
})

describe("settleObjects on what a sandbox account made", () => {
  it("keeps only the group's own denies of it, never an allow of its own for the group (which would come before an inherited deny)", async () => {
    const real = 'C:\\Users\\you\\proj'
    const path = `${real}\\made`
    const account = 'S-1-5-21-4075944786-3062019446-399701093-2001'
    const written: string[] = []
    const target: AclTarget = {
      read: async () => `D:AI(A;;FA;;;${GROUP})(D;;0x10156;;;${GROUP})(A;ID;0x1301bf;;;${PROJECT_SID})`,
      readWithOwner: async () => ({ security: `D:AI(A;;FA;;;${GROUP})(D;;0x10156;;;${GROUP})(A;ID;0x1301bf;;;${PROJECT_SID})`, owner: account }),
      write: async (change) => void written.push(change.dacl ?? ''),
      close: () => undefined,
    }
    const backend: AclBackend = { read: async () => '', write: async () => undefined, open: async () => target }
    const outcome = await settleObjects(backend, real, [path], { accountSids: [account], personSid: PERSON, groupSids: [GROUP], skip: new Set() })
    expect(outcome.failed).toEqual([])
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(`(D;;0x10156;;;${GROUP})`)
    expect(written[0]).not.toContain(`(A;;FA;;;${GROUP})`)
  })
})

describe('settleObjects with the one read of owner and DACL', () => {
  it('passes over a thing with no DACL whose owner cannot be read, as it did with two reads (the one read failing falls back to them)', async () => {
    const real = 'C:\\Users\\you\\proj'
    const path = `${real}\\no-dacl`
    const target: AclTarget = {
      read: async () => 'D:NO_ACCESS_CONTROL',
      write: async () => undefined,
      owner: async () => {
        throw new Error('GetSecurityInfo failed (Windows error 5)')
      },
      readWithOwner: async () => {
        throw new Error('GetSecurityInfo failed (Windows error 5)')
      },
      close: () => undefined,
    }
    const backend: AclBackend = { read: async () => 'D:NO_ACCESS_CONTROL', write: async () => undefined, open: async () => target }
    const outcome = await settleObjects(backend, real, [path], { accountSids: [], personSid: PERSON, groupSids: [GROUP], skip: new Set() })
    expect(outcome.failed).toEqual([])
    expect(outcome.notes.join(' ')).toMatch(/looked at the owner and permissions of 1 files and folders/)
  })
})

describe('review 4 of generations and rewrites', () => {
  const real = 'C:\\dev\\proj'
  const ACCOUNT = 'S-1-5-21-4075944786-3062019446-399701093-1031'
  const none = async (): Promise<LinkedFiles> => ({ files: [], count: 0, partial: false, unreadable: [] })

  it("takes an inheritable OWNER RIGHTS write for one that passes in (a command's files belong to its account), and gives it to the person", () => {
    const dacl = parseSddl('D:AI(A;OICIID;0x1301bf;;;OW)(A;OICIID;FA;;;SY)').dacl
    if (dacl === null) throw new Error('no DACL')
    expect(passesIntoProject(parseAce('(A;OICI;0x1301bf;;;OW)'), new Set())).toBe(true)
    // Fieldbook's own (read only) and one on the folder alone do not pass in.
    expect(passesIntoProject(parseAce('(A;OICI;RC;;;OW)'), new Set())).toBe(false)
    expect(passesIntoProject(parseAce('(A;;0x1301bf;;;OW)'), new Set())).toBe(false)
    expect(aclText('D', rewrittenRoot(dacl, { personSid: PERSON, accountSids: [] }) ?? dacl)).toBe(`D:PAI(A;OICI;0x1301bf;;;${PERSON})(A;OICI;FA;;;SY)`)
  })

  it('puts a rewritten folder back only onto the folder it rewrote, and only while it is as Fieldbook wrote it; otherwise takes off its own entries alone, leaving the rest', async () => {
    const under = 'D:AI(A;OICIIOID;GA;;;CO)(A;OICIID;FA;;;SY)'
    const backend = memoryBackend({ [real]: under })
    let identity = '1:1'
    const identified: AclBackend = { ...backend, open: async (path) => ({ read: () => backend.read(path), write: (change) => backend.write(path, change), identity: () => identity, close: () => undefined }) }
    const { record } = await grantProject(identified, { folder: real, real, ids: IDS, scan: scanOf([]), linked: none })
    expect(record.rootIdentity).toBe('1:1')
    expect(record.rootWritten).toBe((backend.state.get(real) ?? '').replace(/S:.*$/, ''))
    // Another folder at its name now: left.
    identity = '1:2'
    const granted = backend.state.get(real)
    const other = await removeProjectAccess(identified, record)
    expect(other.failed).toEqual([])
    expect(other.notes?.[0]).toMatch(/not the folder whose permissions Fieldbook rewrote/)
    expect(backend.state.get(real)).toBe(granted)
    // The person gave someone an entry since: Fieldbook's entries go, theirs and the protection stay.
    identity = '1:1'
    backend.state.set(real, (granted ?? '').replace('D:PAI', `D:PAI(A;OICI;FA;;;S-1-5-21-1-2-3-4444)`))
    const changed = await removeProjectAccess(identified, record)
    expect(changed.notes?.[0]).toMatch(/changed since Fieldbook rewrote them: only Fieldbook's entries were taken off/)
    const left = parseSddl(backend.state.get(real) ?? '').dacl
    expect(left?.flags).toBe('PAI')
    expect(left?.aces.map((entry) => entry.sid)).toEqual(['S-1-5-21-1-2-3-4444', PERSON, 'S-1-5-18'])
    // As Fieldbook wrote it: put back.
    backend.state.set(real, granted ?? '')
    expect((await removeProjectAccess(identified, record)).notes).toEqual([])
    expect(backend.state.get(real)).toBe('D:AI')
  })

  it('keeps from commands a hard link made between the look and the write that carries the folder down, and one made during it', async () => {
    const early = `${real}\\node_modules\\early.js`
    const late = `${real}\\node_modules\\late.js`
    const backend = memoryBackend({ [real]: ROOT_BEFORE, [early]: 'D:AI(A;ID;FA;;;SY)', [late]: 'D:AI(A;ID;FA;;;SY)' })
    const order: string[] = []
    const watched: AclBackend = { ...backend, write: async (path, change) => (order.push(path), backend.write(path, change)) }
    const found = [[early], [late]]
    const { record, failed, notes } = await grantProject(watched, { folder: real, real, ids: IDS, scan: scanOf([]), linked: none, relook: async () => { const files = found.shift() ?? []; return { files, count: files.length, partial: false, unreadable: [] } } })
    expect(failed).toEqual([])
    expect(order.indexOf(early)).toBeLessThan(order.indexOf(real))
    expect(order.indexOf(late)).toBeGreaterThan(order.indexOf(real))
    for (const path of [early, late]) expect(backend.state.get(path)).toContain(LINKED_LABEL)
    expect(record.linked?.map((entry) => entry.path)).toEqual([early, late])
    expect(notes?.join('; ')).toMatch(/1 hard-linked files made since the folder was looked through looked after; 1 hard-linked files made while/)
    // One that cannot be kept from commands: nothing carried down.
    const plainBackend = memoryBackend({ [real]: ROOT_BEFORE, [early]: 'D:AI(A;ID;FA;;;SY)' })
    const refused: AclBackend = { ...plainBackend, write: async (path, change) => (path === early ? Promise.reject(new Error('Access is denied')) : plainBackend.write(path, change)) }
    await expect(grantProject(refused, { folder: real, real, ids: IDS, scan: scanOf([]), linked: none, relook: async () => ({ files: [early], count: 1, partial: false, unreadable: [] }) })).rejects.toThrow(/could not all be kept from commands/)
    expect(await refused.read(real)).toBe(ROOT_BEFORE)
  })

  it('finds the hard links in folders changed since a look, by their times, and in a folder new since', async () => {
    const tree: Record<string, { name: string; directory: boolean; link: boolean }[]> = { '/p': [{ name: 'a', directory: true, link: false }], '/p/a': [{ name: 'x.js', directory: false, link: false }] }
    const times: Record<string, number> = { '/p': 1, '/p/a': 1 }
    const fs = { readdir: async (folder: string) => tree[folder] ?? [], mtime: async (folder: string) => times[folder] ?? 0 }
    const links = async (path: string): Promise<number> => (path.endsWith('linked.js') ? 2 : 1)
    const mtimes = new Map<string, number | undefined>([['/p', 1], ['/p/a', 1]])
    expect((await relookLinked(mtimes, { fs, join: posix.join, links })).files).toEqual([])
    tree['/p/a']?.push({ name: 'linked.js', directory: false, link: false })
    tree['/p']?.push({ name: 'new', directory: true, link: false })
    tree['/p/new'] = [{ name: 'also-linked.js', directory: false, link: false }]
    times['/p/a'] = 2
    times['/p'] = 2
    expect([...(await relookLinked(mtimes, { fs, join: posix.join, links })).files].sort()).toEqual(['/p/a/linked.js', '/p/new/also-linked.js'])
    // Nothing changed since: nothing read.
    expect((await relookLinked(mtimes, { fs: { ...fs, readdir: async () => { throw new Error('read again') } }, join: posix.join, links })).files).toEqual([])
  })

  it("at a new generation, gives an object under a protected path whose own entries still let a write once rewritten (Everyone's become Authenticated Users') the group's deny first, so that the deny it inherits is not passed (F-R6 ARR-1)", async () => {
    const hook = `${real}\\.git\\hooks\\pre-commit`
    const outside = `${real}\\src\\a.js`
    const state: Record<string, { sddl: string; owner: string }> = {
      [hook]: { sddl: `D:AI(A;;FA;;;WD)(D;ID;0xd0156;;;${GROUP})(A;ID;0x1301bf;;;S-1-4-1-2-2)`, owner: PERSON },
      [outside]: { sddl: 'D:AI(A;;FA;;;WD)(A;ID;FA;;;SY)', owner: PERSON },
    }
    const backend: AclBackend = {
      read: async (path) => state[path]?.sddl ?? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })),
      write: async (path, change) => { if (change.dacl !== undefined && state[path] !== undefined) state[path] = { ...state[path], sddl: change.dacl } },
      open: async (path) => ({ read: async () => state[path]?.sddl ?? '', write: async (change) => { if (change.dacl !== undefined && state[path] !== undefined) state[path] = { ...state[path], sddl: change.dacl } }, owner: async () => state[path]?.owner ?? '', identity: () => `id:${path}`, close: () => undefined }),
    }
    const outcome = await settleObjects(backend, real, [hook, outside], { accountSids: [], personSid: PERSON, groupSids: [GROUP], skip: new Set() })
    expect(outcome.failed).toEqual([])
    expect(state[hook]?.sddl).toBe(`D:AI(D;;0xd0156;;;${GROUP})(A;;FA;;;S-1-5-11)`)
    expect(deniedBeforeWrites(`${state[hook]?.sddl ?? ''}(D;ID;0xd0156;;;${GROUP})(A;ID;0x1301bf;;;S-1-4-1-2-2)`, { groupSid: GROUP, personSid: PERSON, owner: PERSON })).toBe(true)
    // Not under a protected path: rewritten as before, no deny.
    expect(state[outside]?.sddl).toBe('D:AI(A;;FA;;;S-1-5-11)')
  })

  it("at a new generation, makes what a command made inherit only, and rewrites what others' own entries pass in, recording it; puts it back at Forget", async () => {
    const made = `${real}\\made.txt`
    const kept = `${real}\\.git`
    const unpacked = `${real}\\vendor`
    const plain = `${real}\\plain.txt`
    const linked = `${real}\\linked.js`
    const state: Record<string, { sddl: string; owner: string }> = {
      [real]: { sddl: ROOT_BEFORE, owner: PERSON },
      [made]: { sddl: `D:PAI(A;;FA;;;WD)(A;;FA;;;${ACCOUNT})`, owner: ACCOUNT },
      [kept]: { sddl: `D:AI(D;OICI;0xd0156;;;${GROUP})(A;OICIID;FA;;;SY)`, owner: ACCOUNT },
      [unpacked]: { sddl: 'D:AI(A;OICI;FA;;;WD)(A;OICIID;FA;;;SY)', owner: PERSON },
      [plain]: { sddl: 'D:AI(A;ID;FA;;;SY)', owner: PERSON },
      [linked]: { sddl: `D:P(A;;FA;;;WD)`, owner: ACCOUNT },
    }
    const backend: AclBackend = {
      read: async (path) => state[path]?.sddl ?? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })),
      write: async (path, change) => { if (change.dacl !== undefined && state[path] !== undefined) state[path] = { ...state[path], sddl: change.dacl } },
      owner: async (path) => state[path]?.owner ?? '',
      open: async (path) => ({ read: async () => state[path]?.sddl ?? '', write: async (change) => { if (change.dacl !== undefined && state[path] !== undefined) state[path] = { ...state[path], sddl: change.dacl } }, owner: async () => state[path]?.owner ?? '', identity: () => `id:${path}`, close: () => undefined }),
    }
    const outcome = await settleObjects(backend, real, [made, kept, unpacked, plain, linked], { accountSids: [ACCOUNT], personSid: PERSON, groupSids: [GROUP], skip: new Set([linked.toLowerCase()]) })
    expect(outcome.failed).toEqual([])
    expect(state[made]?.sddl).toBe('D:AI')
    // A .git a command made keeps Fieldbook's deny (and is otherwise as it was: nothing of its own but that).
    expect(state[kept]?.sddl).toBe(`D:AI(D;OICI;0xd0156;;;${GROUP})(A;OICIID;FA;;;SY)`)
    expect(state[unpacked]?.sddl).toBe('D:AI(A;OICI;FA;;;S-1-5-11)')
    expect(state[plain]?.sddl).toBe('D:AI(A;ID;FA;;;SY)')
    expect(state[linked]?.sddl).toBe('D:P(A;;FA;;;WD)')
    expect(outcome.inner).toEqual([{ path: unpacked, identity: `id:${unpacked}`, before: 'D:AI(A;OICI;FA;;;WD)', written: 'D:AI(A;OICI;FA;;;S-1-5-11)' }])
    expect(outcome.notes[0]).toMatch(/looked at the owner and permissions of 4 files and folders in \d+ ms \(1 made by commands set to inherit only, 1 of others' rewritten, 2 written\)/)
    // As written, its inherited entries aside (they come from the folder above, and change with it).
    state[unpacked] = { sddl: 'D:AI(A;OICI;FA;;;S-1-5-11)(A;OICIID;FA;;;SY)', owner: PERSON }
    expect((await restoreInner(backend, real, outcome.inner)).notes).toEqual([])
    expect(state[unpacked]?.sddl).toBe('D:AI(A;OICI;FA;;;WD)')
    // Above the most it records: none of others' rewritten (nor recorded), said, and what a command made still set to
    // inherit only; the words say the folder's commands still run (they do: nothing keeps them).
    const many = Array.from({ length: MAX_INNER_RECORDS }, (_, at) => ({ path: `${real}\\x${String(at)}`, before: 'D:', written: 'D:' }))
    state[made] = { sddl: `D:PAI(A;;FA;;;WD)(A;;FA;;;${ACCOUNT})`, owner: ACCOUNT }
    const recorded: unknown[] = []
    const over = await settleObjects(backend, real, [unpacked, made], { accountSids: [ACCOUNT], personSid: PERSON, groupSids: [GROUP], skip: new Set(), earlier: many, record: async (inner) => void recorded.push(inner) })
    expect(over.failed).toHaveLength(1)
    expect(isTooManyInner(over.failed[0] ?? '')).toBe(true)
    expect(over.failed[0]).toMatch(/more than 1000 files or folders whose own permissions let others' commands write them .* The agent's commands still run here/)
    expect(over.failed[0]).not.toMatch(/do not run/)
    expect(state[unpacked]?.sddl).toBe('D:AI(A;OICI;FA;;;WD)')
    expect(state[made]?.sddl).toBe('D:AI')
    expect(recorded).toEqual([])
    expect(over.inner).toEqual(many)
  })

  it("records what it will rewrite of others' things before writing any, writes each only while it is as read, and skips a project nested in this one", async () => {
    const vendor = `${real}\\vendor`
    const nested = `${real}\\inner`
    const nestedFile = `${real}\\inner\\made.txt`
    const changing = `${real}\\changing`
    const state: Record<string, { sddl: string; owner: string }> = {
      [vendor]: { sddl: 'D:AI(A;OICI;FA;;;WD)', owner: PERSON },
      [changing]: { sddl: 'D:AI(A;OICI;FA;;;WD)', owner: PERSON },
      [nested]: { sddl: `D:PAI(A;OICI;0x1301bf;;;S-1-4-9-9-2)`, owner: ACCOUNT },
      [nestedFile]: { sddl: `D:P(A;;FA;;;${ACCOUNT})`, owner: ACCOUNT },
    }
    const events: string[] = []
    const target = (path: string) => ({ read: async () => state[path]?.sddl ?? '', write: async (change: { dacl?: string | undefined }) => { events.push(`write ${path}`); if (change.dacl !== undefined && state[path] !== undefined) state[path] = { ...state[path], sddl: change.dacl } }, owner: async () => state[path]?.owner ?? '', identity: () => `id:${path}`, close: () => undefined })
    const backend: AclBackend = { read: async (path) => state[path]?.sddl ?? '', write: async () => undefined, open: async (path) => target(path) }
    let recorded: InnerRecord[] = []
    const outcome = await settleObjects(backend, real, [vendor, changing, nested, nestedFile], {
      accountSids: [ACCOUNT], personSid: PERSON, groupSids: [GROUP], skip: new Set(), otherRoots: [real, nested],
      record: async (inner) => {
        events.push('record')
        recorded = inner
        // The person changes one between the look and the write: it is left as they made it.
        state[changing] = { sddl: 'D:AI(A;OICI;FA;;;BU)', owner: PERSON }
      },
    })
    expect(events).toEqual(['record', `write ${vendor}`])
    expect(recorded.map((entry) => entry.path)).toEqual([vendor, changing])
    expect(state[changing]?.sddl).toBe('D:AI(A;OICI;FA;;;BU)')
    // The nested project's folder and what is in it: its own project's to look after.
    expect(state[nested]?.sddl).toBe('D:PAI(A;OICI;0x1301bf;;;S-1-4-9-9-2)')
    expect(state[nestedFile]?.sddl).toBe(`D:P(A;;FA;;;${ACCOUNT})`)
    // Forget: the one written is put back; the one recorded and never written is as it was already (not said).
    state[changing] = { sddl: 'D:AI(A;OICI;FA;;;WD)', owner: PERSON }
    const back = await restoreInner(backend, real, outcome.inner)
    expect(back.notes).toEqual([])
    expect(state[vendor]?.sddl).toBe('D:AI(A;OICI;FA;;;WD)')
  })

  it("keeps a rewritten folder's record of what Fieldbook wrote through a new group, so that Forget puts it back", async () => {
    const backend = memoryBackend({ [real]: 'D:AI(A;OICIIOID;GA;;;CO)(A;OICIID;FA;;;SY)' })
    const first = await grantProject(backend, { folder: real, real, ids: IDS, scan: scanOf([]), linked: none })
    const second = await grantProject(backend, { folder: real, real, ids: { ...IDS, groupSid: NEW_GROUP }, earlier: first.record, scan: scanOf([]), linked: none })
    expect(second.failed).toEqual([])
    const removal = await removeProjectAccess(backend, second.record, [GROUP, NEW_GROUP])
    expect(removal.notes).toEqual([])
    expect(backend.state.get(real)).toBe('D:AI')
  })

  it("Forget takes off what a command named of this folder's SIDs (its earlier generations' too), never another project's", async () => {
    const root = mkdtempSync(join(testFolder(), 'fbown2-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, 'a.txt'), 'x')
    const NESTED = 'S-1-4-7-7-2'
    const OLD = 'S-1-4-5-5-2'
    const file = join(root, 'a.txt')
    const state: Record<string, string> = { [root]: ROOT_BEFORE, [file]: `D:AI(A;;FA;;;${NESTED})(A;;FA;;;${OLD})(A;;FA;;;${PROJECT_SID})` }
    const owners: Record<string, string> = { [root]: PERSON, [file]: ACCOUNT }
    const backend: AclBackend = {
      read: async (path) => state[path] ?? '',
      write: async (path, change) => { if (change.dacl !== undefined) state[path] = change.dacl },
      owner: async (path) => owners[path] ?? PERSON,
      setOwner: async (path, sid) => { owners[path] = sid },
    }
    await returnOwnership(backend, root, [ACCOUNT], PERSON, { join, strip: [GROUP, PROJECT_SID, OLD] })
    expect(state[file]).toBe(`D:AI(A;;FA;;;${NESTED})`)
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
    expect((await removeProjectAccess(backend, record, [GROUP], ['S-1-5-21-1-2-3-1029'])).failed).toEqual([])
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
    expect(await returnOwnership(withOwners, root, [ACCOUNT], PERSON, { join, strip: [GROUP, PROJECT_SID] })).toEqual({ changed: 1, failed: [] })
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
      [`${home}\\AppData`, `(A;;0x100080;;;${GROUP})`],
      [`${home}\\AppData\\Local`, `(A;;0x100080;;;${GROUP})`],
      [`${home}\\AppData\\Local\\Fieldbook`, `(A;;0x100080;;;${GROUP})`],
      [data, `(A;;0x100080;;;${GROUP})`],
      [`${data}\\dsh`, `(A;OICI;0x1200a9;;;${GROUP})`],
      [`${data}\\windows`, `(A;OICI;0x1200a9;;;${GROUP})`],
      ['C:\\Program Files\\Tool', `(A;OICI;0x1200a9;;;${GROUP})`],
    ])
  })

  it('gives each folder on the way what CreateFileW asks for to read its attributes, and nothing that lists, reads or traverses it', () => {
    // FILE_READ_ATTRIBUTES | SYNCHRONIZE: CreateFileW adds both to every open, which Node's lstat makes where Windows
    // has no GetFileInformationByName (Server 2019, build 17763: refused, EPERM, with FILE_READ_ATTRIBUTES alone).
    expect(RIGHTS.folderOnTheWay).toBe(0x80 | 0x100000)
    // Not FILE_LIST_DIRECTORY (1), FILE_READ_DATA's, FILE_READ_EA (8), FILE_TRAVERSE (0x20), READ_CONTROL or a generic right.
    expect(RIGHTS.folderOnTheWay & (0x1 | 0x8 | 0x20 | 0x20000 | 0xf0000000)).toBe(0)
    const step = readPlan(home, [`${home}\\AppData\\Local\\Fieldbook\\data\\node`], GROUP).find((entry) => entry.path === `${home}\\AppData`)
    expect(step?.aces.map((entry) => [entry.mask, entry.flags.join('')])).toEqual([[0x100080, '']])
  })

  it('gives the folders on the way to a folder in the profile, below the profile and above the folder, and none outside it', () => {
    expect(wayPlan(home, `${home}\\fb\\tmp\\proj\\`, GROUP).map((step) => [step.path, step.aces.map((entry) => entry.raw).join('')])).toEqual([
      [`${home}\\fb`, `(A;;0x100080;;;${GROUP})`],
      [`${home}\\fb\\tmp`, `(A;;0x100080;;;${GROUP})`],
    ])
    expect(wayPlan(home, `${home}\\proj`, GROUP)).toEqual([])
    expect(wayPlan(home, home, GROUP)).toEqual([])
    expect(wayPlan(home, 'D:\\src\\proj', GROUP)).toEqual([])
    expect(wayPlan('\\\\server\\home\\you', '\\\\server\\home\\you\\AppData\\Local\\Fieldbook\\data\\node', GROUP)).toEqual([])
    // Not a folder that only starts with the profile's name.
    expect(wayPlan(home, `${home}2\\a\\b`, GROUP)).toEqual([])
    expect(wayPlan(`${home}\\`, `${home.toUpperCase()}\\A\\B`, GROUP).map((step) => step.path)).toEqual([`${home}\\A`])
  })

  it('tells which folders on the way the sandbox accounts already reach, by their DACL', () => {
    // C:\Users as Windows has it, a drive's folder anyone may read, and folders kept to their owner.
    expect(wayOpen('D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)', GROUP)).toBe(true)
    expect(wayOpen('D:AI(A;OICIID;GR;;;AU)', GROUP)).toBe(true)
    // The group's own entry does not count: such a folder is planned again (no change), and so recorded again.
    expect(wayOpen(`D:(A;;0x100080;;;${GROUP})(A;;FA;;;${PERSON})`, GROUP)).toBe(false)
    expect(wayOpen(`D:(A;;0x100080;;;${GROUP})(D;;0x100000;;;${GROUP})(A;;FA;;;BU)`, GROUP)).toBe(false)
    expect(wayOpen(`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${PERSON})`, GROUP)).toBe(false)
    // The attributes without SYNCHRONIZE (an earlier setup's), inherit-only, or for a SID the accounts do not hold.
    expect(wayOpen(`D:(A;;0x80;;;${GROUP})`, GROUP)).toBe(false)
    expect(wayOpen('D:(A;OICIIO;GR;;;BU)', GROUP)).toBe(false)
    expect(wayOpen('D:(A;;FA;;;S-1-5-32-547)', GROUP)).toBe(false)
    // Denied: not open, whatever else allows it.
    expect(wayOpen('D:(D;;0x100000;;;WD)(A;;FA;;;BU)', GROUP)).toBe(false)
    expect(wayOpen('D:NO_ACCESS_CONTROL', GROUP)).toBe(true)
  })

  it('lists the folders on the way to a project, below the drive and above the project, but those of another project', () => {
    expect(projectWayFolders('C:\\Users\\you\\fb\\tmp\\proj\\', [])).toEqual(['C:\\Users', 'C:\\Users\\you', 'C:\\Users\\you\\fb', 'C:\\Users\\you\\fb\\tmp'])
    expect(projectWayFolders('D:\\proj', [])).toEqual([])
    // Never on a share (a mapped drive's real path), nor a \\?\ or \\.\ path: nothing there is read or written.
    expect(projectWayFolders('\\\\server\\share\\a\\b\\proj', [])).toEqual([])
    expect(projectWayFolders('\\\\?\\C:\\Users\\you\\proj', [])).toEqual([])
    expect(projectWayFolders('\\\\?\\UNC\\server\\share\\proj', [])).toEqual([])
    expect(projectWayFolders('\\\\.\\C:\\a\\proj', [])).toEqual([])
    expect(projectWayFolders('D:\\work\\a\\inner', ['D:\\Work', 'D:\\work\\a\\inner'])).toEqual([])
    expect(projectWayFolders('D:\\work\\a\\inner', ['D:\\work\\a\\inner', 'D:\\wor'])).toEqual(['D:\\work', 'D:\\work\\a'])
  })

  it("takes back the group's entries that are not carried down, never a project's own grant on the same folder", async () => {
    // A folder on the way that is a project too, whose own removal was held back (its hard-linked files): its grant
    // stays until that project's own turn; the way's entry goes, exactly.
    const projectGrant = `(A;OICI;0x1301bf;;;${GROUP})`
    const state = new Map<string, string>([['D:\\work', `D:AI(A;;0x100080;;;${GROUP})${projectGrant}(A;OICIID;FA;;;${PERSON})`]])
    const used: string[] = []
    const backend: AclBackend = {
      read: async (path) => state.get(path) ?? 'D:',
      write: async (path, change) => void (used.push(`write ${path}`), change.dacl !== undefined && state.set(path, change.dacl)),
      open: async (path) => ({
        read: async () => state.get(path) ?? 'D:',
        write: async (change) => void (used.push(`write ${path}`), change.dacl !== undefined && state.set(path, change.dacl)),
        writeExact: async (change) => void (used.push(`exact ${path}`), change.dacl !== undefined && state.set(path, change.dacl)),
        close: () => undefined,
      }),
    }
    expect(await removeReads(backend, [{ path: 'D:\\work', added: [`(A;;0x100080;;;${GROUP})`] }], [GROUP])).toEqual([])
    // Written exactly, asking Windows to keep AI (AR: keepingAutoInherited).
    expect(state.get('D:\\work')).toBe(`D:ARAI${projectGrant}(A;OICIID;FA;;;${PERSON})`)
    expect(used).toEqual(['exact D:\\work'])
    // A read's own carried-down entry (Fieldbook's Node), named in the record, still goes.
    state.set('C:\\fb\\node', `D:AI(A;OICI;0x1200a9;;;${GROUP})(A;OICIID;FA;;;${PERSON})`)
    expect(await removeReads(backend, [{ path: 'C:\\fb\\node', added: [`(A;OICI;0x1200a9;;;${GROUP})`] }], [GROUP])).toEqual([])
    expect(state.get('C:\\fb\\node')).toBe(`D:AI(A;OICIID;FA;;;${PERSON})`)
  })

  it('writes an entry that is not carried down exactly, and one that is the way that carries it down', async () => {
    const state = new Map<string, string>([['C:\\a', `D:AI(A;OICIID;FA;;;${PERSON})`]])
    const used: string[] = []
    const write = (how: string) => async (path: string, change: { dacl?: string | undefined }) => {
      used.push(`${how} ${path}`)
      if (change.dacl !== undefined) state.set(path, change.dacl)
    }
    const backend: AclBackend = {
      read: async (path) => state.get(path) ?? 'D:',
      write: write('write'),
      open: async (path) => ({ read: async () => state.get(path) ?? 'D:', write: (change) => write('write')(path, change), writeExact: (change) => write('exact')(path, change), close: () => undefined }),
    }
    const reads = await grantReads(backend, [], [{ path: 'C:\\a', aces: [ace('A', [], RIGHTS.folderOnTheWay, GROUP)] }, { path: 'C:\\b', aces: [ace('A', ['OI', 'CI'], RIGHTS.readExecute, GROUP)] }])
    expect(reads.failed).toEqual([])
    expect(used).toEqual(['exact C:\\a', 'write C:\\b'])
    // Written exactly, asking Windows to keep AI (AR: keepingAutoInherited).
    expect(state.get('C:\\a')).toBe(`D:ARAI(A;;0x100080;;;${GROUP})(A;OICIID;FA;;;${PERSON})`)
    used.length = 0
    expect(await removeReads(backend, reads.reads, [GROUP])).toEqual([])
    expect(used).toEqual(['exact C:\\a', 'write C:\\b'])
    expect(state.get('C:\\a')).toBe(`D:ARAI(A;OICIID;FA;;;${PERSON})`)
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

const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const FILE_SHARE_DELETE = 0x4
const FILE_OPEN_REPARSE_POINT = 0x200000
const IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003
const IO_REPARSE_TAG_SYMLINK = 0xa000000c
const IO_REPARSE_TAG_CLOUD = 0x9000001a
const WRITE_OWNER_RIGHT = 0x80000
const DACL_INFO = 0x4
const LABEL_INFO = 0x10
const ERROR_FILE_NOT_FOUND = 2
const ERROR_ACCESS_DENIED = 5
const ERROR_SHARING_VIOLATION = 32

interface VirtualNode {
  readonly id: bigint
  readonly volume: number
  kind: 'dir' | 'file' | 'junction' | 'symlink' | 'cloud'
  target?: string | undefined
  dacl: string
  label: string
  owner: string
  /** Whether WRITE_OWNER is blocked until the person's DACL entry is added (folder outside profile). */
  needsDaclForWriteOwner?: boolean | undefined
  /** Number of currently open handles that did not share DELETE. */
  pinned: number
}

interface VirtualHandle {
  readonly hid: number
  readonly node: VirtualNode
  readonly shareDelete: boolean
  /** The name it was opened by (a hard-linked node has several): what GetFinalPathNameByHandleW gives. */
  readonly opened?: string | undefined
  closed: boolean
}

/**
 * Deterministic in-memory model of NTFS handle-relative opens, reparse points, non-delete-shared pinning, object
 * identity (volume + fileId), GetSecurityInfo, SetSecurityInfo, and NtSetSecurityObject.
 */
function virtualNtfs() {
  const nodes = new Map<string, VirtualNode>()
  const key = (path: string): string => win32.normalize(path).replace(/(?<=.{3})\\+$/, '').toLowerCase()
  const pathOfNode = (target: VirtualNode): string | undefined => {
    for (const [k, node] of nodes) if (node === target) return k
    return undefined
  }
  let nextId = 100n
  let nextHid = 1
  const openHandles = new Set<VirtualHandle>()

  const put = (path: string, spec: Omit<VirtualNode, 'id' | 'volume' | 'pinned'>): VirtualNode => {
    const node: VirtualNode = { id: nextId++, volume: 0x12345678, pinned: 0, ...spec }
    nodes.set(key(path), node)
    return node
  }

  /** Resolve a path, optionally stopping on a leaf reparse point (FILE_OPEN_REPARSE_POINT). */
  const lookup = (path: string, openReparseLeaf: boolean): VirtualNode | undefined => {
    const norm = win32.normalize(path).replace(/(?<=.{3})\\+$/, '')
    const parts = norm.split('\\')
    let current = `${parts[0]}\\`
    for (let index = 1; index < parts.length; index += 1) {
      const part = parts[index] as string
      current = current.endsWith('\\') ? `${current}${part}` : `${current}\\${part}`
      const node = nodes.get(key(current))
      if (node === undefined) return undefined
      const isLast = index === parts.length - 1
      if ((node.kind === 'junction' || node.kind === 'symlink') && node.target !== undefined && (!isLast || !openReparseLeaf)) {
        current = node.target
      }
    }
    return nodes.get(key(current))
  }

  /** Rename a path (refused with ERROR_SHARING_VIOLATION if any handle holds it without FILE_SHARE_DELETE). */
  const rename = (from: string, to: string): void => {
    const fromKey = key(from)
    const node = nodes.get(fromKey)
    if (node === undefined) throw new Error(`missing ${from}`)
    if (node.pinned > 0) throw Object.assign(new Error(`sharing violation on ${from}`), { code: ERROR_SHARING_VIOLATION })
    const toKey = key(to)
    const prefix = `${fromKey}\\`
    const moved: [string, VirtualNode][] = []
    for (const [k, entry] of nodes) {
      if (k === fromKey || k.startsWith(prefix)) moved.push([k, entry])
    }
    for (const [k] of moved) nodes.delete(k)
    for (const [k, entry] of moved) nodes.set(k === fromKey ? toKey : `${toKey}${k.slice(fromKey.length)}`, entry)
  }

  const swapForJunction = (path: string, aside: string, target: string): void => {
    rename(path, aside)
    put(path, { kind: 'junction', target, dacl: 'D:AI', label: '', owner: PERSON })
  }

  let opens = 0
  const openNode = (node: VirtualNode, access: number, share: number, opened?: string): VirtualHandle | number => {
    opens += 1
    const refused = hooks.onOpen?.(node, access)
    if (refused !== undefined) return refused
    if ((access & WRITE_OWNER_RIGHT) !== 0 && node.needsDaclForWriteOwner === true && !node.dacl.includes(`;${PERSON})`)) {
      return ERROR_ACCESS_DENIED
    }
    const shareDelete = (share & FILE_SHARE_DELETE) !== 0
    const handle: VirtualHandle = { hid: nextHid++, node, shareDelete, opened, closed: false }
    if (!shareDelete) node.pinned += 1
    openHandles.add(handle)
    return handle
  }

  const hooks: {
    onOpen?: (node: VirtualNode, access: number) => number | undefined
    onOpenRelative?: (parentPath: string, name: string) => void
    onAfterRead?: (node: VirtualNode) => void
    onBeforeWrite?: (node: VirtualNode, info: number) => void
    onReopen?: (handle: VirtualHandle, access: number, real: () => VirtualHandle | number) => VirtualHandle | number
    overrideFinalPath?: (handle: VirtualHandle, real: string | undefined) => string | number | undefined
  } = {}

  const ops: HandleSecurityOps<VirtualHandle> = {
    openAbsolute(path, access, share, options) {
      const node = lookup(path, (options & FILE_OPEN_REPARSE_POINT) !== 0)
      if (node === undefined) return ERROR_FILE_NOT_FOUND
      return openNode(node, access, share, (options & FILE_OPEN_REPARSE_POINT) !== 0 && node.kind === 'file' ? key(path) : undefined)
    },
    openRelative(parent, name, access, share, options) {
      const parentPath = pathOfNode(parent.node)
      if (parentPath === undefined) return ERROR_FILE_NOT_FOUND
      hooks.onOpenRelative?.(parentPath, name)
      const childPath = parentPath.endsWith('\\') ? `${parentPath}${name}` : `${parentPath}\\${name}`
      const node = nodes.get(key(childPath))
      if (node === undefined) return ERROR_FILE_NOT_FOUND
      if ((node.kind === 'junction' || node.kind === 'symlink') && (options & FILE_OPEN_REPARSE_POINT) === 0) return 'link'
      return openNode(node, access, share, key(childPath))
    },
    reopen(handle, access, share) {
      const real = (): VirtualHandle | number => openNode(handle.node, access, share, handle.opened)
      return hooks.onReopen !== undefined ? hooks.onReopen(handle, access, real) : real()
    },
    tag(handle): ReparseInfo {
      switch (handle.node.kind) {
        case 'dir':
          return { attributes: FILE_ATTRIBUTE_DIRECTORY, tag: 0 }
        case 'file':
          return { attributes: FILE_ATTRIBUTE_NORMAL, tag: 0 }
        case 'junction':
          return { attributes: FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT, tag: IO_REPARSE_TAG_MOUNT_POINT }
        case 'symlink':
          return { attributes: FILE_ATTRIBUTE_NORMAL | FILE_ATTRIBUTE_REPARSE_POINT, tag: IO_REPARSE_TAG_SYMLINK }
        case 'cloud':
          return { attributes: FILE_ATTRIBUTE_NORMAL | FILE_ATTRIBUTE_REPARSE_POINT, tag: IO_REPARSE_TAG_CLOUD }
      }
    },
    identity(handle): ObjectIdentity {
      return { volume: handle.node.volume, fileId: handle.node.id }
    },
    names(path, enough) {
      const node = nodes.get(key(path))
      const found: string[] = []
      if (node === undefined) return found
      // As the native one: one name at a time, until it has enough.
      for (const [name, each] of nodes.entries()) {
        if (each !== node) continue
        found.push(name)
        if (enough?.(found) === true) break
      }
      return found
    },
    existsById(_near, volume, fileId) {
      return [...nodes.values()].some((each) => each.volume === volume && each.id === fileId) ? 'present' : 'gone'
    },
    finalPath(handle) {
      const real = handle.opened !== undefined && nodes.get(handle.opened) === handle.node ? handle.opened : pathOfNode(handle.node)
      return hooks.overrideFinalPath !== undefined ? hooks.overrideFinalPath(handle, real) : real
    },
    async readSecurity(handle) {
      const sddl = `${handle.node.dacl}${handle.node.label}`
      hooks.onAfterRead?.(handle.node)
      return sddl
    },
    async readOwner(handle) {
      return handle.node.owner
    },
    async writeSecurity(handle, info, sddl) {
      hooks.onBeforeWrite?.(handle.node, info)
      const parsed = parseSddl(sddl)
      if ((info & DACL_INFO) !== 0 && parsed.dacl !== null) handle.node.dacl = aclText('D', parsed.dacl)
      if ((info & LABEL_INFO) !== 0) {
        handle.node.label = parsed.label !== undefined && parsed.label.aces.length > 0 ? aclText('S', parsed.label) : ''
      }
      return 0
    },
    async writeOwner(handle, sid) {
      handle.node.owner = sid
      return 0
    },
    close(handle) {
      if (handle.closed) return
      handle.closed = true
      if (!handle.shareDelete) handle.node.pinned -= 1
      openHandles.delete(handle)
    },
  }

  return {
    ops,
    backend: handleAclBackend(ops),
    put,
    get: (path: string) => nodes.get(key(path)),
    rename,
    swapForJunction,
    hooks,
    openCount: () => openHandles.size,
    opens: () => opens,
    /** A hard link: `path` names the node `existing` names. */
    link: (path: string, existing: string) => {
      const node = nodes.get(key(existing))
      if (node === undefined) throw new Error(`missing ${existing}`)
      nodes.set(key(path), node)
    },
    unlink: (path: string) => nodes.delete(key(path)),
  }
}

describe('handle-relative Windows ACL safety and deterministic TOCTOU races (F-W3-1)', () => {
  const real = 'C:\\Users\\you\\proj'
  const outside = 'C:\\Users\\you\\outside'
  const outsideSecret = `${outside}\\secret`
  const inherited = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`
  const outsideDacl = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${PERSON})`

  function setupTree() {
    const fs = virtualNtfs()
    fs.put('C:\\', { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put('C:\\Users', { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put('C:\\Users\\you', { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put(real, { kind: 'dir', dacl: ROOT_BEFORE, label: '', owner: PERSON })
    fs.put(`${real}\\sub`, { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put(`${real}\\sub\\.git`, { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
    fs.put(outside, { kind: 'dir', dacl: outsideDacl, label: '', owner: PERSON })
    fs.put(outsideSecret, { kind: 'dir', dacl: outsideDacl, label: '', owner: PERSON })
    fs.put(`${outside}\\.git`, { kind: 'dir', dacl: outsideDacl, label: '', owner: PERSON })
    return fs
  }

  it('refuses a nested .git swapped for a junction to outside after scanProject, leaving outside untouched', async () => {
    const fs = setupTree()
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    expect(first.failed).toEqual([])
    expect(fs.openCount()).toBe(0)

    const nested = { path: `${real}\\sub\\.git`, kind: 'git' as const, directory: true }
    const holder = { path: `${real}\\sub`, kind: 'holder' as const, directory: true }
    const refreshed = await refreshProject(fs.backend, first.record, {
      scan: async () => {
        // Race window: after scan discovers sub\.git, attacker swaps it for a junction to outsideSecret.
        fs.swapForJunction(`${real}\\sub\\.git`, `${real}\\sub\\git-aside`, outsideSecret)
        return { paths: [holder, nested], folders: 2, partial: false, unreadable: [] }
      },
    })
    expect(refreshed.failed).toEqual([expect.stringContaining('is a link now')])
    expect(fs.get(outsideSecret)?.dacl).toBe(outsideDacl)
    expect(fs.get(outsideSecret)?.label).toBe('')
    expect(fs.openCount()).toBe(0)
  })

  it('refuses an intermediate folder swapped for a junction to outside (containing a real .git), leaving outside\\.git untouched', async () => {
    const fs = setupTree()
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    const nested = { path: `${real}\\sub\\.git`, kind: 'git' as const, directory: true }
    const refreshed = await refreshProject(fs.backend, first.record, {
      scan: async () => {
        // Race window: attacker swaps intermediate `sub` for a junction to `outside`, which holds a real `.git`.
        fs.swapForJunction(`${real}\\sub`, `${real}\\sub-aside`, outside)
        return { paths: [nested], folders: 2, partial: false, unreadable: [] }
      },
    })
    expect(refreshed.failed).toEqual([expect.stringContaining('is a link now')])
    expect(fs.get(`${outside}\\.git`)?.dacl).toBe(outsideDacl)
    expect(fs.get(`${outside}\\.git`)?.label).toBe('')
    expect(fs.openCount()).toBe(0)
  })

  it('pins intermediate folders without FILE_SHARE_DELETE during walk and refuses a leaf swapped mid-walk', async () => {
    const fs = setupTree()
    const first = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    let subRenameBlocked = false
    fs.hooks.onOpenRelative = (parentPath, name) => {
      if (parentPath.toLowerCase() === `${real}\\sub`.toLowerCase() && name === '.git') {
        // While `sub` is held without FILE_SHARE_DELETE, renaming `sub` itself is blocked by the OS.
        try {
          fs.swapForJunction(`${real}\\sub`, `${real}\\sub-aside`, outside)
        } catch (error) {
          subRenameBlocked = (error as { code?: number }).code === ERROR_SHARING_VIOLATION
        }
        // Swapping `.git` inside `sub` right before NtCreateFile opens it is caught by FILE_OPEN_REPARSE_POINT.
        fs.swapForJunction(`${real}\\sub\\.git`, `${real}\\sub\\git-aside`, outsideSecret)
      }
    }
    const nested = { path: `${real}\\sub\\.git`, kind: 'git' as const, directory: true }
    const refreshed = await refreshProject(fs.backend, first.record, { scan: scanOf([nested]) })
    expect(subRenameBlocked).toBe(true)
    expect(refreshed.failed).toEqual([expect.stringContaining('is a link now')])
    expect(fs.get(outsideSecret)?.dacl).toBe(outsideDacl)
    expect(fs.get(outsideSecret)?.label).toBe('')
    expect(fs.openCount()).toBe(0)
  })

  it('keeps read-modify-write on the same pinned handle and rejects object-identity mismatch on reopen', async () => {
    const fs = setupTree()
    const nestedPath = `${real}\\sub\\.git`
    const originalNode = fs.get(nestedPath)
    let swapBlocked = false
    fs.hooks.onAfterRead = (node) => {
      if (node === originalNode) {
        try {
          fs.swapForJunction(nestedPath, `${real}\\sub\\git-aside`, outsideSecret)
        } catch (error) {
          swapBlocked = (error as { code?: number }).code === ERROR_SHARING_VIOLATION
        }
      }
    }
    const added = await addToPath(fs.backend, nestedPath, protectedAces({ path: nestedPath, kind: 'git', directory: true }, GROUP), undefined, { root: real })
    expect(swapBlocked).toBe(true)
    expect(added.added).toHaveLength(1)
    expect(fs.get(outsideSecret)?.dacl).toBe(outsideDacl)
    expect(fs.openCount()).toBe(0)

    // Defense in depth: even if reopen ever returned a handle to a different object (outsideSecret), identity check rejects it.
    const fs2 = setupTree()
    const outsideNode = fs2.get(outsideSecret)
    fs2.hooks.onReopen = (_handle, access, _real) => {
      if (outsideNode === undefined) throw new Error('missing outside')
      return fs2.ops.openAbsolute(outsideSecret, access, 0, FILE_OPEN_REPARSE_POINT)
    }
    await expect(addToPath(fs2.backend, nestedPath, protectedAces({ path: nestedPath, kind: 'git', directory: true }, GROUP), undefined, { root: real })).rejects.toThrow(/changed object identity/)
    expect(fs2.get(outsideSecret)?.dacl).toBe(outsideDacl)
    expect(fs2.get(outsideSecret)?.label).toBe('')
    expect(fs2.openCount()).toBe(0)
  })

  it('applies DACL then Low label on the same handle when WRITE_OWNER initially returns ACCESS_DENIED, never touching outside', async () => {
    const fs = setupTree()
    const rootNode = fs.get(real)
    if (rootNode === undefined) throw new Error('missing root')
    // Folder outside profile: WRITE_OWNER fails ACCESS_DENIED until the person's DACL entry is written.
    rootNode.dacl = 'D:AI(A;OICIID;FA;;;SY)'
    rootNode.needsDaclForWriteOwner = true
    const writes: number[] = []
    let swapBlocked = false
    fs.hooks.onBeforeWrite = (node, info) => {
      writes.push(info)
      if (node === rootNode && (info & DACL_INFO) !== 0) {
        try {
          fs.swapForJunction(real, 'C:\\Users\\you\\proj-aside', outsideSecret)
        } catch (error) {
          swapBlocked = (error as { code?: number }).code === ERROR_SHARING_VIOLATION
        }
      }
    }
    const { record, failed } = await grantProject(fs.backend, { folder: real, real, ids: IDS, scan: scanOf([]) })
    expect(failed).toEqual([])
    expect(swapBlocked).toBe(true)
    expect(writes).toEqual([DACL_INFO | 0x20000000, LABEL_INFO])
    expect(rootNode.dacl).toContain(`(A;OICI;0xe0000;;;${PERSON})`)
    expect(rootNode.label).toBe('S:(ML;OICI;NW;;;S-1-16-4096)')
    expect(record.label).toEqual({ set: '(ML;OICI;NW;;;S-1-16-4096)', before: undefined })
    expect(fs.get(outsideSecret)?.dacl).toBe(outsideDacl)
    expect(fs.get(outsideSecret)?.label).toBe('')
    expect(fs.openCount()).toBe(0)
  })

  it('refuses a symlink swap during returnOwnership and never modifies outside owner, DACL, or label', async () => {
    const fs = setupTree()
    const ACCOUNT = 'S-1-5-21-1-2-3-1029'
    const madePath = `${real}\\made.txt`
    const victimPath = `${outside}\\victim.txt`
    fs.put(madePath, { kind: 'file', dacl: `D:(A;;FA;;;${ACCOUNT})(A;;FA;;;${GROUP})`, label: 'S:(ML;;NW;;;S-1-16-4096)', owner: ACCOUNT })
    fs.put(victimPath, { kind: 'file', dacl: outsideDacl, label: '', owner: ACCOUNT })
    const result = await returnOwnership(fs.backend, real, [ACCOUNT], PERSON, {
      strip: [GROUP, PROJECT_SID],
      fs: {
        async readdir(folder) {
          if (folder.toLowerCase() === real.toLowerCase()) {
            // Attacker replaces made.txt with a symlink to outside\victim.txt right after listing.
            fs.rename(madePath, `${real}\\made-aside.txt`)
            fs.put(madePath, { kind: 'symlink', target: victimPath, dacl: 'D:AI', label: '', owner: ACCOUNT })
            return [{ name: 'made.txt', directory: false, link: false }]
          }
          return []
        },
      },
    })
    expect(result.changed).toBe(0)
    expect(result.failed).toEqual([expect.stringContaining('is a link now')])
    expect(fs.get(victimPath)?.owner).toBe(ACCOUNT)
    expect(fs.get(victimPath)?.dacl).toBe(outsideDacl)
    expect(fs.get(victimPath)?.label).toBe('')
    expect(fs.openCount()).toBe(0)
  })

  it('gives back ownership through one walk: each folder opened once, not once for every file in it', async () => {
    const fs = setupTree()
    const ACCOUNT = 'S-1-5-21-1-2-3-1029'
    const names = ['a', 'b', 'c', 'd', 'e', 'f']
    for (const folder of ['x', 'x\\y']) {
      fs.put(`${real}\\${folder}`, { kind: 'dir', dacl: inherited, label: '', owner: PERSON })
      for (const name of names) fs.put(`${real}\\${folder}\\${name}`, { kind: 'file', dacl: inherited, label: '', owner: ACCOUNT })
    }
    const listing = (folder: string) => {
      const lower = folder.toLowerCase()
      if (lower === real.toLowerCase()) return [{ name: 'x', directory: true, link: false }]
      const files = names.map((name) => ({ name, directory: false, link: false }))
      if (lower === `${real}\\x`.toLowerCase()) return [...files, { name: 'y', directory: true, link: false }]
      if (lower === `${real}\\x\\y`.toLowerCase()) return files
      return []
    }
    const before = fs.opens()
    const result = await returnOwnership(fs.backend, real, [ACCOUNT], PERSON, { fs: { readdir: async (folder) => listing(folder) } })
    expect(result).toEqual({ changed: 12, failed: [] })
    // 15 targets (the folder, x, y, 12 files): each opened once and reopened once to change its owner, plus the walk's
    // root and the two folders on the way, each opened once (the per-path way opens them for every target: 40 more).
    expect(fs.opens() - before).toBeLessThanOrEqual(15 + 12 + 1 + 2 + 2)
    expect(fs.openCount()).toBe(0)
  })

  it('tries an open refused for sharing again for a moment, then says why; says why a path could not be verified; refuses a closed target', async () => {
    const fs = setupTree()
    const gitPath = `${real}\\sub\\.git`
    let refusals = 3
    fs.hooks.onOpen = (node) => (node === fs.get(gitPath) && refusals-- > 0 ? ERROR_SHARING_VIOLATION : undefined)
    const added = await addToPath(fs.backend, gitPath, protectedAces({ path: gitPath, kind: 'git', directory: true }, GROUP), undefined, { root: real })
    expect(added.added).toHaveLength(1)
    fs.hooks.onOpen = (node) => (node === fs.get(gitPath) ? ERROR_SHARING_VIOLATION : undefined)
    await expect(fs.backend.read(gitPath)).rejects.toThrow(/sharing violation/)
    fs.hooks.onOpen = undefined
    fs.hooks.overrideFinalPath = () => 6
    await expect(addToPath(fs.backend, gitPath, [], undefined, { root: real })).rejects.toThrow(/GetFinalPathNameByHandleW: Windows error 6/)
    fs.hooks.overrideFinalPath = undefined
    const target = await (fs.backend.open as NonNullable<AclBackend['open']>)(gitPath, { root: real })
    target.close()
    await expect(target.read()).rejects.toThrow(/already closed/)
    expect(fs.openCount()).toBe(0)
  })

  it("takes a read grant's folder that is a link now as gone, so that uninstall does not keep failing on it", async () => {
    const fs = setupTree()
    const tool = 'C:\\Users\\you\\tool'
    fs.put(tool, { kind: 'symlink', target: outside, dacl: 'D:AI', label: '', owner: PERSON })
    expect(await removeFromPath(fs.backend, tool, [`(A;OICI;0x1200a9;;;${GROUP})`], [GROUP])).toBe(0)
    // In a project (with its root), a link is still refused, never taken as gone.
    fs.put(`${real}\\linked`, { kind: 'symlink', target: outside, dacl: 'D:AI', label: '', owner: PERSON })
    await expect(removeFromPath(fs.backend, `${real}\\linked`, [], [GROUP], undefined, { root: real })).rejects.toThrow(/link now/)
    expect(fs.get(outside)?.dacl).toBe(outsideDacl)
  })

  it('allows non-surrogate reparse points (OneDrive cloud placeholders) while refusing junctions, symlinks, escapes, and streams', async () => {
    const fs = setupTree()
    const cloudPath = `${real}\\.envrc`
    fs.put(cloudPath, { kind: 'cloud', dacl: inherited, label: '', owner: PERSON })
    const added = await addToPath(fs.backend, cloudPath, protectedAces({ path: cloudPath, kind: 'top', directory: false }, GROUP), undefined, { root: real })
    expect(added.added).toHaveLength(1)
    expect(fs.get(cloudPath)?.dacl).toContain(GROUP)
    expect(fs.openCount()).toBe(0)

    expect(() => relativeWinSegments(real, outsideSecret)).toThrow(/outside/)
    expect(() => relativeWinSegments(real, `${real}\\sub\\..\\outside\\.git`)).toThrow(/\.\./)
    expect(() => relativeWinSegments(real, `${real}\\.git:stream`)).toThrow(/invalid path segment/)

    // Final-path verification catches unexpected redirection even if openRelative returned a handle.
    fs.hooks.overrideFinalPath = (handle, realPath) => (realPath?.endsWith('\\.git') ? outsideSecret : realPath)
    await expect(addToPath(fs.backend, `${real}\\sub\\.git`, protectedAces({ path: `${real}\\sub\\.git`, kind: 'git', directory: true }, GROUP), undefined, { root: real })).rejects.toThrow(/resolved to/)
    expect(fs.openCount()).toBe(0)
  })
})

const KOFFI = process.env['FIELDBOOK_TEST_KOFFI']
const WINDOWS = process.platform === 'win32'

/**
 * Kernel32 calls the native look-again tests use, and an unelevated token as the supervisor has under UAC (the
 * process's own, filtered: LUA_TOKEN, every privilege but SeChangeNotify gone, Administrators deny-only; Medium
 * integrity), to make the watch's looks as it (`asLua`: on this thread, synchronously).
 */
function nativeLooks(koffiFolder: string) {
  type Fn = (...args: unknown[]) => unknown
  const k = createRequire(import.meta.url)(join(koffiFolder, 'index.cjs')) as { load(name: string): { func(convention: string, name: string, result: string, args: string[]): Fn } }
  const kernel32 = k.load('kernel32.dll')
  const advapi32 = k.load('advapi32.dll')
  const CreateFileW = kernel32.func('__stdcall', 'CreateFileW', 'uintptr_t', ['str16', 'uint32', 'uint32', 'void *', 'uint32', 'uint32', 'void *'])
  const SetFileInformationByHandle = kernel32.func('__stdcall', 'SetFileInformationByHandle', 'int', ['uintptr_t', 'int', 'void *', 'uint32'])
  const CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', ['uintptr_t'])
  const GetLastError = kernel32.func('__stdcall', 'GetLastError', 'uint32', [])
  const GetCurrentProcess = kernel32.func('__stdcall', 'GetCurrentProcess', 'uintptr_t', [])
  const OpenProcessToken = advapi32.func('__stdcall', 'OpenProcessToken', 'int', ['uintptr_t', 'uint32', 'void *'])
  const CreateRestrictedToken = advapi32.func('__stdcall', 'CreateRestrictedToken', 'int', ['uintptr_t', 'uint32', 'uint32', 'void *', 'uint32', 'void *', 'uint32', 'void *', 'void *'])
  const DuplicateTokenEx = advapi32.func('__stdcall', 'DuplicateTokenEx', 'int', ['uintptr_t', 'uint32', 'void *', 'int', 'int', 'void *'])
  const SetTokenInformation = advapi32.func('__stdcall', 'SetTokenInformation', 'int', ['uintptr_t', 'int', 'void *', 'uint32'])
  const SetThreadToken = advapi32.func('__stdcall', 'SetThreadToken', 'int', ['void *', 'uintptr_t'])
  const RevertToSelf = advapi32.func('__stdcall', 'RevertToSelf', 'int', [])
  const CheckTokenMembership = advapi32.func('__stdcall', 'CheckTokenMembership', 'int', ['uintptr_t', 'uintptr_t', 'void *'])
  const ConvertStringSidToSidW = advapi32.func('__stdcall', 'ConvertStringSidToSidW', 'int', ['str16', 'void *'])
  const handleOf = (value: unknown): bigint => BigInt(value as bigint | number)
  const sid = (text: string): bigint => {
    const out = Buffer.alloc(8)
    expect(ConvertStringSidToSidW(text, out), `ConvertStringSidToSidW: ${String(GetLastError())}`).not.toBe(0)
    return out.readBigUInt64LE(0)
  }
  const admins = sid('S-1-5-32-544')
  const isMember = (token: bigint): boolean => {
    const out = Buffer.alloc(4)
    expect(CheckTokenMembership(token, admins, out), `CheckTokenMembership: ${String(GetLastError())}`).not.toBe(0)
    return out.readInt32LE(0) !== 0
  }
  // An unelevated token, as the supervisor has under UAC: the process's own, filtered (LUA_TOKEN, every privilege
  // but SeChangeNotify gone, Administrators deny-only), at Medium integrity, to impersonate.
  const own = Buffer.alloc(8)
  expect(OpenProcessToken(GetCurrentProcess(), 0x8b, own), `OpenProcessToken: ${String(GetLastError())}`).not.toBe(0)
  const disable = Buffer.alloc(16)
  disable.writeBigUInt64LE(admins, 0)
  const filteredOut = Buffer.alloc(8)
  expect(CreateRestrictedToken(own.readBigUInt64LE(0), 0x1 | 0x4, 1, disable, 0, null, 0, null, filteredOut), `CreateRestrictedToken: ${String(GetLastError())}`).not.toBe(0)
  const impersonationOut = Buffer.alloc(8)
  expect(DuplicateTokenEx(filteredOut.readBigUInt64LE(0), 0xf01ff, null, 2, 2, impersonationOut), `DuplicateTokenEx: ${String(GetLastError())}`).not.toBe(0)
  const lua = impersonationOut.readBigUInt64LE(0)
  const medium = Buffer.alloc(16)
  medium.writeBigUInt64LE(sid('S-1-16-8192'), 0)
  medium.writeUInt32LE(0x20, 8)
  expect(SetTokenInformation(lua, 25, medium, 16), `SetTokenInformation (Medium): ${String(GetLastError())}`).not.toBe(0)
  cleanup.push(() => {
    CloseHandle(lua)
    CloseHandle(filteredOut.readBigUInt64LE(0))
    CloseHandle(own.readBigUInt64LE(0))
  })
  const elevated = isMember(0n)
  expect(isMember(lua), 'the filtered token is in Administrators').toBe(false)
  /** Something done as the filtered token (on this thread, synchronously), then as the process again. */
  const asLua = <T,>(work: () => T): T => {
    expect(SetThreadToken(null, lua), `SetThreadToken: ${String(GetLastError())}`).not.toBe(0)
    try {
      return work()
    } finally {
      RevertToSelf()
    }
  }
  return { CreateFileW, SetFileInformationByHandle, CloseHandle, GetLastError, handleOf, elevated, asLua }
}

describe.skipIf(!WINDOWS || KOFFI === undefined)("native Windows handle-relative ACL backend (koffi)", () => {
  it('grants, propagates, refreshes, refuses swapped junctions (leaf and intermediate), and removes access without touching outside', async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const personSid = currentUserSid(koffi)
    // Synthetic group/project SIDs are valid Windows SIDs for DACL write/read round-trips without requiring local accounts.
    const testIds = { groupSid: 'S-1-5-21-999999999-888888888-777777777-5555', projectSid: 'S-1-4-925122407-490028416-99', personSid }
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-w3-native-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const outside = join(base, 'outside')
    const outsideSecret = join(outside, 'secret')
    const outsideGit = join(outside, '.git')
    mkdirSync(join(project, 'sub', '.git'), { recursive: true })
    mkdirSync(join(project, 'mid', '.git'), { recursive: true })
    mkdirSync(outsideSecret, { recursive: true })
    mkdirSync(outsideGit, { recursive: true })
    writeFileSync(join(project, 'sub', '.git', 'config'), '[core]\n')
    writeFileSync(join(outsideSecret, 'canary.txt'), 'outside\n')
    writeFileSync(join(outsideGit, 'config'), '[core]\n')

    const secretBefore = await backend.read(outsideSecret)
    const secretCanaryBefore = await backend.read(join(outsideSecret, 'canary.txt'))
    const outsideGitBefore = await backend.read(outsideGit)

    // 1. Grant project: DACL and Low label propagate to children through SetSecurityInfo on the verified handle.
    const first = await grantProject(backend, { folder: project, real: project, ids: testIds, scan: scanOf([]) })
    expect(first.failed).toEqual([])
    const rootAfter = await backend.read(project)
    expect(rootAfter).toContain(testIds.groupSid)
    expect(rootAfter).toContain(testIds.projectSid)
    expect(rootAfter).toMatch(/S:.*ML;.*LW/)
    const childAfter = await backend.read(join(project, 'sub', '.git', 'config'))
    expect(childAfter).toContain(testIds.groupSid)
    expect(childAfter).toMatch(/S:.*ML;.*LW/)

    // A pre-existing junction below the project must not make SetSecurityInfo's automatic inheritance reach its target.
    const junctionProject = join(base, 'junction-project')
    const junctionOutside = join(base, 'junction-outside')
    mkdirSync(junctionProject, { recursive: true })
    mkdirSync(join(junctionOutside, 'child'), { recursive: true })
    writeFileSync(join(junctionOutside, 'child', 'canary.txt'), 'outside\n')
    symlinkSync(junctionOutside, join(junctionProject, 'escape'), 'junction')
    const junctionChildBefore = await backend.read(join(junctionOutside, 'child'))
    const junctionCanaryBefore = await backend.read(join(junctionOutside, 'child', 'canary.txt'))
    const junctionGrant = await grantProject(backend, { folder: junctionProject, real: junctionProject, ids: testIds, scan: scanOf([]) })
    expect(junctionGrant.failed).toEqual([])
    expect(await backend.read(join(junctionOutside, 'child'))).toBe(junctionChildBefore)
    expect(await backend.read(join(junctionOutside, 'child', 'canary.txt'))).toBe(junctionCanaryBefore)
    expect((await removeProjectAccess(backend, junctionGrant.record)).failed).toEqual([])

    // 2. Deterministic leaf swap race: swap sub\.git for a junction to outsideSecret right after scanProject returns.
    const leafRace = await refreshProject(backend, first.record, {
      scan: async (folder) => {
        const scanned = await scanProject(folder)
        renameSync(join(project, 'sub', '.git'), join(project, 'sub', 'git-aside'))
        symlinkSync(outsideSecret, join(project, 'sub', '.git'), 'junction')
        return scanned
      },
    })
    expect(leafRace.failed.some((line) => line.includes('is a link now'))).toBe(true)
    expect(await backend.read(outsideSecret)).toBe(secretBefore)
    expect(await backend.read(join(outsideSecret, 'canary.txt'))).toBe(secretCanaryBefore)

    // 3. Deterministic intermediate directory swap race: swap mid for a junction to outside (which holds a real .git).
    const midRace = await refreshProject(backend, leafRace.record, {
      scan: async (folder) => {
        const scanned = await scanProject(folder)
        renameSync(join(project, 'mid'), join(project, 'mid-aside'))
        symlinkSync(outside, join(project, 'mid'), 'junction')
        return scanned
      },
    })
    expect(midRace.failed.some((line) => line.includes('is a link now'))).toBe(true)
    expect(await backend.read(outsideGit)).toBe(outsideGitBefore)

    // 4. Single-object setOwner via NtSetSecurityObject works on a real file and refuses a junction.
    const ownFile = join(project, 'own.txt')
    writeFileSync(ownFile, 'x')
    await expect(backend.setOwner?.(ownFile, personSid)).resolves.toBeUndefined()
    expect(await backend.owner?.(ownFile)).toBe(personSid)
    await expect(backend.setOwner?.(join(project, 'sub', '.git'), personSid)).rejects.toThrow(/is a link now/)

    // 5. Clean up project access and verify outside remains untouched.
    rmSync(join(project, 'sub', '.git'), { recursive: true, force: true })
    rmSync(join(project, 'mid'), { recursive: true, force: true })
    expect((await removeProjectAccess(backend, midRace.record)).failed).toEqual([])
    expect(await backend.read(outsideSecret)).toBe(secretBefore)
    expect(await backend.read(outsideGit)).toBe(outsideGitBefore)
  })

  it("under a new generation, what is in the project has the new SID and not the old, and what was moved out of it (or is behind a junction) keeps the old alone (F-R3-SEC3-1)", async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const personSid = currentUserSid(koffi)
    const group = 'S-1-5-21-999999999-888888888-777777777-5555'
    const [one, two] = ['S-1-4-11-12-2', 'S-1-4-21-22-2']
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-generation-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const outside = join(base, 'outside')
    for (const folder of [join(project, 'stays'), join(project, 'leaves'), outside, join(base, 'behind', 'child')]) mkdirSync(folder, { recursive: true })
    for (const file of [join(project, 'stays', 'a.txt'), join(project, 'leaves', 'b.txt'), join(project, 'c.txt'), join(base, 'behind', 'child', 'd.txt')]) writeFileSync(file, 'x')
    symlinkSync(join(base, 'behind'), join(project, 'junction'), 'junction')
    const first = await grantProject(backend, { folder: project, real: project, ids: { groupSid: group, projectSid: one, personSid }, scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }) })
    expect(first.failed).toEqual([])
    expect(await backend.read(join(project, 'stays', 'a.txt'))).toContain(one)
    const behindBefore = await backend.read(join(base, 'behind', 'child', 'd.txt'))
    expect(behindBefore).not.toContain(one)
    // The person moves a file and a folder out of the project (the same volume: their entries go with them).
    renameSync(join(project, 'c.txt'), join(outside, 'c.txt'))
    renameSync(join(project, 'leaves'), join(outside, 'leaves'))
    const second = await grantProject(backend, { folder: project, real: project, ids: { groupSid: group, projectSid: two, personSid }, earlier: first.record, scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }) })
    expect(second.failed).toEqual([])
    for (const path of [project, join(project, 'stays'), join(project, 'stays', 'a.txt')]) {
      const text = await backend.read(path)
      expect(text).toContain(two)
      expect(text).not.toContain(one)
    }
    for (const path of [join(outside, 'c.txt'), join(outside, 'leaves'), join(outside, 'leaves', 'b.txt')]) {
      const text = await backend.read(path)
      expect(text).toContain(one)
      expect(text).not.toContain(two)
    }
    expect(await backend.read(join(base, 'behind', 'child', 'd.txt'))).toBe(behindBefore)
    expect((await removeProjectAccess(backend, second.record)).failed).toEqual([])
    expect(await backend.read(join(project, 'stays', 'a.txt'))).not.toContain(two)
  })

  it("rewrites a project under a folder that gives CREATOR OWNER and Everyone a write: nothing in it keeps Everyone's write, and Forget puts the folder and what is in it back exactly (T2, T3)", async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const personSid = currentUserSid(koffi)
    const ids = { groupSid: 'S-1-5-21-999999999-888888888-777777777-5555', projectSid: 'S-1-4-31-32-2', personSid }
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-rewrite-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const above = join(base, 'above')
    const project = join(above, 'project')
    mkdirSync(join(project, 'sub'), { recursive: true })
    writeFileSync(join(project, 'sub', 'made.txt'), 'x')
    // The folder above: CREATOR OWNER and Everyone given Full control, carried down (a C:\tools-style folder).
    await addToPath(backend, above, [ace('A', ['OI', 'CI', 'IO'], 0x10000000, 'S-1-3-0'), ace('A', ['OI', 'CI'], 0x1f01ff, 'S-1-1-0')])
    const paths = [project, join(project, 'sub'), join(project, 'sub', 'made.txt')]
    const before = await Promise.all(paths.map((path) => backend.read(path)))
    expect(before[2]).toMatch(/\(A;ID;FA;;;WD\)/)
    const granted = await grantProject(backend, { folder: project, real: project, ids, scan: scanOf([]), linked: async () => ({ files: [], count: 0, partial: false, unreadable: [] }) })
    expect(granted.failed).toEqual([])
    expect(granted.record.rootBefore).toBeDefined()
    expect(await backend.read(project)).toMatch(/^D:PAI/)
    for (const path of paths) {
      const text = await backend.read(path)
      expect(parseSddl(text).dacl?.aces.some((entry) => entry.sid === 'S-1-1-0' || entry.sid === 'S-1-3-0')).toBe(false)
      expect(text).toContain(ids.projectSid)
    }
    expect(await backend.read(join(project, 'sub', 'made.txt'))).toMatch(/\(A;ID;FA;;;AU\)/)
    expect((await removeProjectAccess(backend, granted.record)).failed).toEqual([])
    const after = await Promise.all(paths.map((path) => backend.read(path)))
    // As before, the DACLs' auto-inherited flag aside (taking entries back leaves it set, as run.ps1 says), and with no
    // label (taking the Low label back leaves an empty label part, S:AINO_ACCESS_CONTROL, where there was none).
    const plain = (text: string): string => text.replace(/^D:(P?)AI/, 'D:$1').replace(/S:.*$/, '')
    expect(after.map(plain)).toEqual(before.map(plain))
    for (const text of after) expect(parseSddl(text).label?.aces ?? []).toEqual([])
  })

  it("at a new generation rewrites a person's file whose own entry gives Everyone a write, reads every owner and DACL (said with its time), and Forget puts it back", async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const personSid = currentUserSid(koffi)
    const ids = { groupSid: 'S-1-5-21-999999999-888888888-777777777-5555', projectSid: 'S-1-4-41-42-2', personSid }
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-settle-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    mkdirSync(join(project, 'vendor'), { recursive: true })
    for (let at = 0; at < 50; at += 1) writeFileSync(join(project, 'vendor', `f${String(at)}.txt`), 'x')
    const open = join(project, 'vendor', 'f0.txt')
    await addToPath(backend, open, [ace('A', [], 0x1f01ff, 'S-1-1-0')])
    const before = await backend.read(open)
    expect(before).toMatch(/\(A;;FA;;;WD\)/)
    const look = oneLook(project)
    const granted = await grantProject(backend, { folder: project, real: project, ids, scan: look.scan, linked: look.linked, relook: look.relook, objects: look.objects })
    expect(granted.failed).toEqual([])
    expect(granted.notes?.join('; ')).toMatch(/looked at the owner and permissions of 51 files and folders in \d+ ms \(0 made by commands set to inherit only, 1 of others' rewritten, 1 written\)/)
    expect(await backend.read(open)).not.toMatch(/;WD\)/)
    expect(await backend.read(open)).toMatch(/\(A;;FA;;;AU\)/)
    expect(granted.record.inner?.map((entry) => entry.path)).toEqual([open])
    expect((await removeProjectAccess(backend, granted.record)).failed).toEqual([])
    expect((await backend.read(open)).replace(/S:.*$/, '')).toBe(before.replace(/S:.*$/, ''))
  })

  it('writes an entry on the way exactly: what is in the folder is not worked out again (SetSecurityInfo would)', async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-way-native-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const folder = join(base, 'way')
    const child = join(folder, 'child')
    mkdirSync(child, { recursive: true })
    const other = 'S-1-5-21-999999999-888888888-777777777-6666'
    const group = 'S-1-5-21-999999999-888888888-777777777-5555'
    // The child inherits an entry; then it is taken off the child alone, exactly: the child no longer has what its
    // folder would give it, which any write that works inheritance out again puts back.
    await addToPath(backend, folder, [ace('A', ['OI', 'CI'], RIGHTS.readExecute, other)])
    expect(await backend.read(child)).toContain(other)
    const target = await backend.open!(child)
    try {
      const now = parseSddl(await target.read())
      await target.writeExact!({ dacl: aclText('D', { flags: now.dacl!.flags, aces: now.dacl!.aces.filter((entry) => entry.sid !== other) }) })
    } finally {
      target.close()
    }
    const childBefore = await backend.read(child)
    expect(childBefore).not.toContain(other)
    const folderFlags = /^D:([A-Z]*)\(/.exec(await backend.read(folder))?.[1]
    // The entry on the way, given and taken back: the folder has it, then not; the child is as it was throughout.
    const granted = await grantReads(backend, [], [{ path: folder, aces: [ace('A', [], RIGHTS.folderOnTheWay, group)] }])
    expect(granted.failed).toEqual([])
    expect(await backend.read(folder)).toMatch(new RegExp(`\\(A;;0x100080;;;${group}\\)`))
    expect(await backend.read(folder)).not.toMatch(/^D:P/)
    expect(/^D:([A-Z]*)\(/.exec(await backend.read(folder))?.[1]).toBe(folderFlags)
    expect(await backend.read(child)).toBe(childBefore)
    expect(await removeReads(backend, granted.reads, [group])).toEqual([])
    expect(await backend.read(folder)).not.toContain(group)
    expect(await backend.read(child)).toBe(childBefore)
    // The control: the same entry written the way that works inheritance out puts the child's entry back.
    await addToPath(backend, folder, [ace('A', [], RIGHTS.folderOnTheWay, group)])
    expect(await backend.read(child)).toContain(other)
  })

  /** The native backend as it was before the one read of owner, DACL and label (two reads on koffi's thread). */
  const withoutOneRead = (backend: AclBackend): AclBackend => ({
    ...backend,
    walk: (root, body) => (backend.walk as NonNullable<AclBackend['walk']>)(root, (open) => body(async (path) => ({ ...(await open(path)), readWithOwner: undefined }) satisfies AclTarget)),
  })

  /** A project tree: `folders` folders of `files` files, and the first `open` files given an Everyone write of their own. */
  const makeTree = async (backend: AclBackend, root: string, folders: number, files: number, open: number): Promise<void> => {
    for (let folder = 0; folder < folders; folder += 1) {
      mkdirSync(join(root, `d${String(folder)}`, 'sub'), { recursive: true })
      for (let file = 0; file < files; file += 1) writeFileSync(join(root, `d${String(folder)}`, file % 2 === 0 ? `f${String(file)}.txt` : join('sub', `f${String(file)}.txt`)), 'x')
    }
    for (let at = 0; at < open; at += 1) await addToPath(backend, join(root, `d${String(at)}`, 'f0.txt'), [ace('A', [], 0x1f01ff, 'S-1-1-0')])
  }

  it('settleObjects reads each owner, DACL and label in one call, and comes to exactly what it came to with two reads (said with its time, before and after)', async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const before = withoutOneRead(backend)
    const personSid = currentUserSid(koffi)
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-settle-one-read-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    // Each read alike, object by object: the one call's text is the DACL and label as read() gives them, its owner
    // owner()'s.
    const same = join(base, 'same')
    mkdirSync(same)
    await makeTree(backend, same, 4, 6, 2)
    const objects = (await lookThrough(same)).objects
    expect(objects.length).toBeGreaterThan(30)
    await (backend.walk as NonNullable<AclBackend['walk']>)(same, async (open) => {
      for (const path of objects) {
        const target = await open(path)
        try {
          const both = await (target.readWithOwner as NonNullable<AclTarget['readWithOwner']>)()
          expect(both.security).toBe(await target.read())
          expect(both.owner).toBe(await (target.owner as NonNullable<AclTarget['owner']>)())
        } finally {
          target.close()
        }
      }
    })
    // settleObjects through each, on two trees made alike, for others' entries rewritten (accountSids: none) and for
    // what a sandbox account made set to inherit only (whoever owns what this process makes taken for one: the person,
    // or the Administrators on a runner, whose token makes them the owner): the same outcome, the same DACLs.
    const maker = await (backend.owner as NonNullable<AclBackend['owner']>)(join(same, 'd0', 'f0.txt'))
    for (const accountSids of [[], [maker]]) {
      const trees = await Promise.all(['two-reads', 'one-read'].map(async (name) => {
        const root = join(base, `${name}-${String(accountSids.length)}`)
        mkdirSync(root)
        await makeTree(backend, root, 6, 10, 3)
        return root
      }))
      const outcomes = []
      for (const [at, root] of trees.entries()) {
        const found = (await lookThrough(root)).objects
        const outcome = await settleObjects(at === 0 ? before : backend, root, found, { accountSids, personSid, groupSids: ['S-1-5-21-999999999-888888888-777777777-5555'], skip: new Set() })
        const relative = (path: string): string => path.slice(root.length)
        const dacls = await Promise.all(found.map(async (path) => [relative(path), (await backend.read(path)).replace(new RegExp(root.replace(/\\/g, '\\\\'), 'gi'), '')]))
        outcomes.push({ inner: outcome.inner.map((entry) => ({ ...entry, path: relative(entry.path), identity: undefined })), failed: outcome.failed, notes: outcome.notes.map((note) => note.replace(/ in \d+ ms/, '')), dacls })
      }
      expect(outcomes[1]).toEqual(outcomes[0])
      expect(outcomes[0]?.notes.join(' ')).toMatch(accountSids.length === 0 ? /3 of others' rewritten, 3 written/ : /[1-9]\d* made by commands set to inherit only, 0 of others' rewritten, [1-9]\d* written/)
    }
    // Its time, before and after, on one tree (nothing to rewrite: the walk and the reads alone), each way three times
    // in turn: what the CI log says (shared/test/README or the run's log: "settleObjects timing").
    const timed = join(base, 'timed')
    mkdirSync(timed)
    await makeTree(backend, timed, 100, 40, 0)
    const all = (await lookThrough(timed)).objects
    const times: Record<'two reads' | 'one read', number[]> = { 'two reads': [], 'one read': [] }
    for (let round = 0; round < 3; round += 1) {
      for (const [name, through] of [['two reads', before], ['one read', backend]] as const) {
        const started = performance.now()
        const outcome = await settleObjects(through, timed, all, { accountSids: [], personSid, groupSids: ['S-1-5-21-999999999-888888888-777777777-5555'], skip: new Set() })
        times[name].push(performance.now() - started)
        expect(outcome.failed).toEqual([])
      }
    }
    const median = (values: number[]): number => [...values].sort((a, b) => a - b)[1] as number
    const say = (name: 'two reads' | 'one read'): string => `${name} ${String(Math.round(median(times[name])))} ms (${String(Math.round((median(times[name]) * 1000) / all.length))} us per object; ${times[name].map((ms) => String(Math.round(ms))).join(', ')})`
    console.log(`settleObjects timing: ${String(all.length)} objects: ${say('two reads')}; ${say('one read')}`)
  }, 600_000)

  it('tells a move out of a watched folder from a delete or a move inside it, by the object\'s file ID, case by case (said in the log)', async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-moves-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const parent = join(base, 'parent')
    const project = join(parent, 'project')
    const outside = join(base, 'outside')
    mkdirSync(join(project, 'sub', 'deep'), { recursive: true })
    mkdirSync(join(project, 'stays'), { recursive: true })
    mkdirSync(outside)
    const moved: string[] = []
    const unknown: string[] = []
    const failures: string[] = []
    const watch = watchMoves(koffi, project, { moved: (path) => void moved.push(path), unknown: (why) => void unknown.push(why), failed: (why) => void failures.push(why) }, { pollMs: 50 })
    const results: string[] = []
    /** One case: done, then what the watch told of it (waited for a little), said, and checked. */
    const scenario = async (name: string, act: () => void, expected: 'moved' | 'nothing' | 'either'): Promise<void> => {
      moved.length = 0
      unknown.length = 0
      act()
      for (let wait = 0; wait < 25; wait += 1) {
        watch.check()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      watch.check()
      const said = moved.length > 0 ? `moved (${moved.join(', ')})` : unknown.length > 0 ? `unknown (${unknown.join('; ')})` : 'nothing'
      results.push(`${name}: ${said}`)
      if (expected === 'moved') expect(moved.length > 0 || unknown.length > 0, `${name}: ${said}`).toBe(true)
      if (expected === 'nothing') expect(said, name).toBe('nothing')
    }
    const file = (relative: string, text = 'x'): string => {
      const path = join(project, relative)
      writeFileSync(path, text)
      return path
    }
    await scenario('a file made, written, the folder\'s permissions carried down', () => {
      file('made.txt')
      writeFileSync(join(project, 'made.txt'), 'changed')
    }, 'nothing')
    await addToPath(backend, project, [ace('A', ['OI', 'CI'], RIGHTS.readExecute, 'S-1-5-21-999999999-888888888-777777777-6666')])
    await scenario('permissions carried down', () => undefined, 'nothing')
    file('out.txt')
    await scenario('a file moved out (same volume)', () => renameSync(join(project, 'out.txt'), join(outside, 'out.txt')), 'moved')
    mkdirSync(join(project, 'out-dir'))
    file(join('out-dir', 'child.txt'))
    await scenario('a folder moved out', () => renameSync(join(project, 'out-dir'), join(outside, 'out-dir')), 'moved')
    file(join('sub', 'deep', 'deep-out.txt'))
    await scenario('a file moved out from deep down', () => renameSync(join(project, 'sub', 'deep', 'deep-out.txt'), join(outside, 'deep-out.txt')), 'moved')
    file('inside.txt')
    await scenario('a file renamed inside', () => renameSync(join(project, 'inside.txt'), join(project, 'inside-renamed.txt')), 'nothing')
    file(join('sub', 'travels.txt'))
    await scenario('a file moved between folders inside', () => renameSync(join(project, 'sub', 'travels.txt'), join(project, 'stays', 'travels.txt')), 'nothing')
    mkdirSync(join(project, 'sub', 'dir-travels'))
    await scenario('a folder moved between folders inside', () => renameSync(join(project, 'sub', 'dir-travels'), join(project, 'stays', 'dir-travels')), 'nothing')
    file('deleted.txt')
    await scenario('a file deleted', () => rmSync(join(project, 'deleted.txt')), 'nothing')
    mkdirSync(join(project, 'gone-dir', 'inner'), { recursive: true })
    for (let at = 0; at < 20; at += 1) file(join('gone-dir', 'inner', `f${String(at)}.txt`))
    await scenario('a folder deleted with what is in it', () => rmSync(join(project, 'gone-dir'), { recursive: true }), 'nothing')
    file('main.ts', 'one')
    await scenario("an editor's save (a temporary file renamed over the file)", () => {
      file('main.ts.tmp', 'two')
      renameSync(join(project, 'main.ts.tmp'), join(project, 'main.ts'))
    }, 'nothing')
    file('held-open.txt')
    const holder = openSync(join(project, 'held-open.txt'), 'r')
    await scenario('a file deleted while another handle holds it open', () => rmSync(join(project, 'held-open.txt')), 'either')
    closeSync(holder)
    file('link-a.txt')
    linkSync(join(project, 'link-a.txt'), join(project, 'stays', 'link-b.txt'))
    await scenario("a hard link's name removed, its other name inside", () => rmSync(join(project, 'link-a.txt')), 'nothing')
    file('link-c.txt')
    linkSync(join(project, 'link-c.txt'), join(outside, 'link-d.txt'))
    await scenario("a hard link's name removed, its other name outside", () => rmSync(join(project, 'link-c.txt')), 'moved')
    file('many-names.txt')
    for (let at = 0; at < 70; at += 1) linkSync(join(project, 'many-names.txt'), join(project, 'stays', `many-${String(at)}.txt`))
    await scenario('a name removed of a file with more than 64 names (all inside): not looked at one by one, counted as moved', () => rmSync(join(project, 'many-names.txt')), 'moved')
    for (let at = 0; at < 70; at += 1) rmSync(join(project, 'stays', `many-${String(at)}.txt`))
    watch.check()
    // Links moved out: judged as themselves (opened not through them), not as what they lead to (here, in the folder).
    symlinkSync(join(project, 'stays'), join(project, 'junction-out'), 'junction')
    await scenario('a junction (to a folder inside) moved out', () => renameSync(join(project, 'junction-out'), join(outside, 'junction-out')), 'moved')
    file('symlink-target.txt')
    let symlinkMade = true
    try {
      symlinkSync(join(project, 'symlink-target.txt'), join(project, 'symlink-out.txt'), 'file')
    } catch {
      symlinkMade = false
    }
    if (symlinkMade) await scenario('a file symbolic link (to a file inside) moved out', () => renameSync(join(project, 'symlink-out.txt'), join(outside, 'symlink-out.txt')), 'moved')
    else results.push('a file symbolic link moved out: not tried (no right to make one)')
    // Everything Windows kept between two reads is read at one check(): a move out after many deletes is told at once.
    for (let at = 0; at < 400; at += 1) file(join('stays', `churn-${String(at)}.txt`))
    file('after-churn.txt')
    watch.check()
    moved.length = 0
    for (let at = 0; at < 400; at += 1) rmSync(join(project, 'stays', `churn-${String(at)}.txt`))
    renameSync(join(project, 'after-churn.txt'), join(outside, 'after-churn.txt'))
    watch.check()
    results.push(`a move out after 400 deletes, at one check: ${moved.includes('after-churn.txt') ? 'told' : unknown.length > 0 ? `cannot tell (${unknown[0] ?? ''})` : 'NOT told'}`)
    expect(moved.includes('after-churn.txt') || unknown.length > 0).toBe(true)
    expect(failures).toEqual([])
    // What a watched folder's handle keeps the person from: renaming the folders above it (the folder itself can be).
    let renamedAbove = 'renamed'
    try {
      renameSync(parent, `${parent}-renamed`)
      renameSync(`${parent}-renamed`, parent)
    } catch (error) {
      renamedAbove = `refused (${(error as NodeJS.ErrnoException).code ?? String(error)})`
    }
    results.push(`the folder above, renamed while watched: ${renamedAbove}`)
    console.log(`move watch: ${results.join('; ')}; looked for ${String(watch.cost.lookups)} objects by ID, ${String(watch.cost.notes)} notes, ${watch.cost.busyMs.toFixed(1)} ms`)
    watch.close()
    watch.close()
    moved.length = 0
    renameSync(join(project, 'stays', 'travels.txt'), join(outside, 'travels.txt'))
    watch.check()
    expect(moved).toEqual([])
    // Nothing held: the folder above can be renamed and removed now.
    renameSync(parent, `${parent}-after`)
    rmSync(`${parent}-after`, { recursive: true })
  }, 120_000)

  it('takes a file deleted or replaced while another program holds it open (a delete pending, its one name in $Extend\\$Deleted, none left) as gone at once, held through a drain too, elevated or not (F-R8-ROTATE-1); a folder removed while held still waits, and a drain decides it, moved; which check said so, in the log', async () => {
    const { CreateFileW, SetFileInformationByHandle, CloseHandle, GetLastError, handleOf, elevated, asLua } = nativeLooks(KOFFI as string)

    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-relook-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    mkdirSync(project)
    const moved: string[] = []
    const unknown: string[] = []
    const names = new Map<bigint, string>()
    const said = new Map<string, string[]>()
    const whys: string[] = []
    const watch = watchMoves(KOFFI as string, project, { moved: (path, why) => void (moved.push(path), whys.push(why ?? '')), unknown: (why) => void unknown.push(why), failed: (why) => void unknown.push(`failed: ${why}`) }, {
      pollMs: 60_000,
      raw: (changes) => {
        for (const change of changes) if (change.action === 2 || change.action === 4) names.set(change.fileId, change.name)
      },
      looked: (fileId, found) => {
        const name = names.get(fileId) ?? fileId.toString(16)
        said.set(name, [...(said.get(name) ?? []), found.state === 'unknown' ? `unknown${found.again === true ? ' (again)' : ''}: ${found.why}` : found.state === 'names' ? `names: ${found.names.join(' | ')}` : 'gone'])
      },
    })
    const results: string[] = [`the process ${elevated ? 'is' : 'is not'} in Administrators; the filtered token is not`]
    const check = (unelevated = false): void => (unelevated ? asLua(() => watch.check()) : watch.check())
    /** The first look, made while the file is held (read for a while). */
    const firstLook = async (unelevated = false): Promise<string> => {
      for (let wait = 0; wait < 10; wait += 1) {
        check(unelevated)
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      check(unelevated)
      return `at once: moved ${JSON.stringify(moved)}, cannot tell ${String(unknown.length)}, waiting ${String(watch.undecided ?? 0)}`
    }
    const drained = async (): Promise<number> => {
      const started = performance.now()
      await (watch.drain as () => Promise<void>)()
      return performance.now() - started
    }
    const made = (name: string): void => {
      writeFileSync(join(project, name), 'x')
      watch.check()
    }

    // An editor's save over a file an antivirus still has open, as a rename with POSIX semantics makes it (Node's own
    // rename, MoveFileExW, is refused over a file held open on GitHub's runners): FileRenameInfoEx, replace if exists.
    made('edited.txt')
    let holder = openSync(join(project, 'edited.txt'), 'r')
    writeFileSync(join(project, 'edited.txt.tmp'), 'two')
    const source = handleOf(CreateFileW(join(project, 'edited.txt.tmp'), 0x00110000, 7, null, 3, 0, null))
    expect(source !== 0xffffffffffffffffn, `CreateFileW: ${String(GetLastError())}`).toBe(true)
    const target = Buffer.from(`\\??\\${join(project, 'edited.txt')}`, 'utf16le')
    const info = Buffer.alloc(20 + target.length + 2)
    info.writeUInt32LE(0x1 | 0x2, 0)
    info.writeUInt32LE(target.length, 16)
    target.copy(info, 20)
    const renamed = SetFileInformationByHandle(source, 22, info, info.length) !== 0
    const renameError = renamed ? 0 : (GetLastError() as number)
    CloseHandle(source)
    expect(renamed, `FileRenameInfoEx (POSIX, replace) over a file held open: Windows error ${String(renameError)}`).toBe(true)
    // Its one name in $Extend\$Deleted and none left: gone at the first look, held or not (F-R8-ROTATE-1: it cannot come
    // back out, acl-native.ts exists()), so nothing waits and nothing is moved.
    const replacedAtOnce = await firstLook()
    closeSync(holder)
    results.push(`replaced (POSIX rename) while held: ${replacedAtOnce}`)
    expect(moved, replacedAtOnce).toEqual([])
    expect(unknown, replacedAtOnce).toEqual([])
    expect(watch.undecided ?? 0, replacedAtOnce).toBe(0)
    expect(said.get('edited.txt'), replacedAtOnce).toEqual(['gone'])

    // A plain delete of a file held open, still held through a drain (a session's start): gone at once, nothing moved.
    made('kept.txt')
    holder = openSync(join(project, 'kept.txt'), 'r')
    rmSync(join(project, 'kept.txt'))
    const keptAtOnce = await firstLook()
    expect(watch.undecided ?? 0, keptAtOnce).toBe(0)
    expect(said.get('kept.txt'), keptAtOnce).toEqual(['gone'])
    const took = await drained()
    closeSync(holder)
    results.push(`deleted while held, still held at a drain: ${keptAtOnce}; after drain (${took.toFixed(0)} ms): moved ${JSON.stringify(moved)}`)
    expect(moved, keptAtOnce).toEqual([])
    expect(unknown, keptAtOnce).toEqual([])
    expect(watch.undecided ?? 0, keptAtOnce).toBe(0)

    // The same as an unelevated supervisor sees it (systematic review M1): the look made as the filtered token.
    made('unelevated-kept.txt')
    holder = openSync(join(project, 'unelevated-kept.txt'), 'r')
    rmSync(join(project, 'unelevated-kept.txt'))
    const unelevatedAtOnce = await firstLook(true)
    // Decided by the unelevated look itself, before any drain (whose looks are the test process's own).
    expect(watch.undecided ?? 0, unelevatedAtOnce).toBe(0)
    expect(said.get('unelevated-kept.txt'), unelevatedAtOnce).toEqual(['gone'])
    await drained()
    closeSync(holder)
    results.push(`unelevated, deleted while held, still held at a drain: ${unelevatedAtOnce}; after drain: moved ${JSON.stringify(moved)}`)
    expect(moved, unelevatedAtOnce).toEqual([])
    expect(unknown, unelevatedAtOnce).toEqual([])
    expect(watch.undecided ?? 0, unelevatedAtOnce).toBe(0)

    // A folder removed while held open is not such a file: looked for again, still waiting after the first look, and a
    // drain (a session's start) decides it at once while it is held: moved, saying what was found (the patience,
    // RELOOK_PATIENCE_MS); the same as an unelevated supervisor first sees it. (It relies on Node's rmSync deleting the
    // folder with POSIX semantics, as on GitHub's runners: with a classic delete, Windows tells of its removal only once
    // the last handle closes, after the drain, and this fails loudly, nothing waiting.)
    for (const unelevated of [false, true]) {
      const name = unelevated ? 'held-folder-unelevated' : 'held-folder'
      mkdirSync(join(project, name))
      watch.check()
      const folderHandle = handleOf(CreateFileW(join(project, name), 0x80, 7, null, 3, 0x02000000, null))
      expect(folderHandle !== 0xffffffffffffffffn, `CreateFileW (${name}): ${String(GetLastError())}`).toBe(true)
      let folderAtOnce = ''
      let folderTook = 0
      try {
        rmSync(join(project, name), { recursive: true })
        folderAtOnce = await firstLook(unelevated)
        expect(moved, `${name}: ${folderAtOnce}`).toEqual([])
        expect(watch.undecided, `${name}: ${folderAtOnce}`).toBe(1)
        folderTook = await drained()
      } finally {
        CloseHandle(folderHandle)
      }
      results.push(`${name}, removed while held, still held at a drain: ${folderAtOnce}; after drain (${folderTook.toFixed(0)} ms): moved ${JSON.stringify(moved)}`)
      expect(moved).toEqual([name])
      expect(unknown).toEqual([])
      expect(watch.undecided ?? 0).toBe(0)
      expect(folderTook).toBeLessThan(5_000)
      expect(whys.at(-1)).toMatch(/^looked for again .*: (its delete is pending|no name left|its one name in \$Extend|a name of it in \$Extend|Windows error 5|the folders? of .* refused)/)
      moved.length = 0
    }
    results.push(`which check said what (first look, look again): ${[...said].map(([name, looks]) => `${name}: ${looks.join(' / ')}`).join('; ')}; moved out with: ${whys.join(' / ')}`)
    console.log(`move watch, looked for again: ${results.join('; ')}`)
    watch.close()
  }, 60_000)

  it("looks again at an arrival whose open is refused (ERROR_ACCESS_DENIED, as Server 2019 refuses a file whose delete is pending), as an unelevated supervisor: deferred at once; gone by then, nothing; still refused at the look again, arrived; under a protected name, arrived at once", async () => {
    const { CreateFileW, CloseHandle, GetLastError, handleOf, elevated, asLua } = nativeLooks(KOFFI as string)
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-relook-arrival-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const outside = join(base, 'outside')
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(outside)
    const arrived: string[] = []
    const unknown: string[] = []
    const watch = watchMoves(KOFFI as string, project, { moved: () => undefined, arrived: (path) => void arrived.push(path), unknown: (why) => void unknown.push(why), failed: (why) => void unknown.push(`failed: ${why}`), expected: () => ({ projectSids: ['S-1-4-111-222-3'], groupSid: 'S-1-5-21-999999999-888888888-777777777-5555' }), protectedName: (path) => path.toLowerCase().split('\\').includes('.git') }, { pollMs: 60_000 })
    /** Whether a path opens for READ_CONTROL (the arrival's look), or the Windows error. */
    const opens = (path: string): string => {
      const handle = handleOf(CreateFileW(path, 0x20000, 7, null, 3, 0x02000000, null))
      if (handle === 0xffffffffffffffffn) return `refused (Windows error ${String(GetLastError())})`
      CloseHandle(handle)
      return 'opens'
    }
    /**
     * A file outside that refuses its permissions' read to everyone, its owner too (OWNER RIGHTS: an owner may read them
     * otherwise), moved in: the arrival's open (READ_CONTROL) is refused to the unelevated token, as on Server 2019 to
     * any for a delete pending. (An elevated process may open it all the same: Administrators may hold backup rights.)
     */
    const refusing = (name: string, to = name): string => {
      const path = join(outside, name)
      writeFileSync(path, 'x')
      const denied = spawnSync('icacls.exe', [path, '/deny', '*S-1-1-0:(RC)', '*S-1-3-4:(RC)'], { encoding: 'utf8' })
      expect(denied.status, `${denied.stdout}${denied.stderr}`).toBe(0)
      const how = `${name}: as the process ${opens(path)}, unelevated ${asLua(() => opens(path))}`
      expect(asLua(() => opens(path)), how).toMatch(/^refused \(Windows error 5\)/)
      renameSync(path, join(project, to))
      return how
    }
    const check = (): void => asLua(() => watch.check())
    const firstLook = async (): Promise<string> => {
      for (let wait = 0; wait < 10; wait += 1) {
        check()
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      check()
      return `at once: arrived ${JSON.stringify(arrived)}, cannot tell ${String(unknown.length)}, waiting ${String(watch.undecided ?? 0)}`
    }
    const lookedAgain = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 1_800))
      check()
    }
    const results: string[] = [`the process ${elevated ? 'is' : 'is not'} in Administrators`]
    results.push(refusing('held-edit.txt'))
    const goneAtOnce = await firstLook()
    expect(arrived, goneAtOnce).toEqual([])
    expect(watch.undecided, goneAtOnce).toBe(1)
    // Gone before the look again (the held file's delete done): nothing.
    rmSync(join(project, 'held-edit.txt'))
    await lookedAgain()
    results.push(`gone by the look again: ${goneAtOnce}; after: arrived ${JSON.stringify(arrived)}`)
    expect(arrived).toEqual([])
    expect(unknown).toEqual([])
    expect(watch.undecided).toBe(0)
    // Still refused at the look again (moved in by someone else, its permissions refusing the supervisor): arrived.
    results.push(refusing('refuses.txt'))
    const keptAtOnce = await firstLook()
    expect(arrived, keptAtOnce).toEqual([])
    expect(watch.undecided, keptAtOnce).toBe(1)
    await lookedAgain()
    results.push(`still refused: ${keptAtOnce}; after: arrived ${JSON.stringify(arrived)}`)
    expect(arrived).toEqual(['refuses.txt'])
    expect(watch.undecided).toBe(0)
    // Under a protected name: arrived (and protected) at once, never deferred.
    arrived.length = 0
    results.push(refusing('x.txt', '.git\\x.txt'))
    const guardedAtOnce = await firstLook()
    results.push(`under .git: ${guardedAtOnce}`)
    expect(arrived, guardedAtOnce).toEqual(['.git\\x.txt'])
    expect(watch.undecided, guardedAtOnce).toBe(0)
    expect(unknown).toEqual([])
    console.log(`move watch, an arrival refused: ${results.join('; ')}`)
    watch.close()
  }, 60_000)

  it('tells an object moved in from elsewhere with permissions of its own (not those the folder gives), at any path length, however new its creation time says it is (F-R6-ARRIVAL-1); one made in the folder inherits, and is nothing', async () => {
    const koffi = KOFFI as string
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-moves-in-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    // A project at a path longer than MAX_PATH.
    const project = join(base, ...Array.from({ length: 6 }, (_, at) => `folder-with-a-long-name-${String(at)}-${'x'.repeat(30)}`))
    const outside = join(base, 'outside')
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    mkdirSync(outside)
    expect(project.length).toBeGreaterThan(260)
    // The folder gives a project SID, as a grant does (given at the first of its folders, a short path, and carried
    // down): what is made in it inherits that; what is outside does not.
    const granted = grantUnmappedSid(join(base, 'folder-with-a-long-name-0-' + 'x'.repeat(30)), 'S-1-4-111-222-3')
    expect(granted.status, `${String(granted.stdout)}${String(granted.stderr)}`).toBe(0)
    const arrived: string[] = []
    const moved: string[] = []
    const watch = watchMoves(koffi, project, { moved: (path) => void moved.push(path), arrived: (path) => void arrived.push(path), unknown: () => undefined, failed: () => undefined, expected: () => ({ projectSids: ['S-1-4-111-222-3'], groupSid: 'S-1-5-21-999999999-888888888-777777777-5555' }), protectedName: (path) => path.toLowerCase().split('\\').includes('.git') }, { pollMs: 50 })
    const old = join(outside, 'hook.ps1')
    writeFileSync(old, 'x')
    // Made long ago (a file the person had elsewhere).
    const set = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${old.replace(/'/g, "''")}').CreationTime = '2020-01-01'`], { encoding: 'utf8' })
    expect(set.status).toBe(0)
    // Made outside just now, its creation time saying so (as a command can set it): looked at all the same.
    const recent = join(outside, 'recent.txt')
    writeFileSync(recent, 'x')
    writeFileSync(join(project, 'made-here.txt'), 'x')
    renameSync(old, join(project, '.git', 'hooks', 'pre-commit'))
    renameSync(recent, join(project, 'recent.txt'))
    for (let wait = 0; wait < 25; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    renameSync(join(project, 'made-here.txt'), join(outside, 'made-here.txt'))
    for (let wait = 0; wait < 25 && moved.length === 0; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    console.log(`move watch: arrivals at a ${String(project.length)}-character path: ${JSON.stringify(arrived)}; moved out there: ${JSON.stringify(moved)}`)
    expect([...arrived].sort()).toEqual(['.git\\hooks\\pre-commit', 'recent.txt'])
    expect(moved).toEqual(['made-here.txt'])
    watch.close()
  }, 120_000)

  it('while the folder is due anyway (wanted false), still looks at what comes under a protected name, and at nothing else; a file made in a project inside another inherits both projects\' SIDs (F-R6 ARR-2, ARR-6)', async () => {
    const koffi = KOFFI as string
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-moves-due-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const inner = join(project, 'packages', 'app')
    const outside = join(base, 'outside')
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    mkdirSync(inner, { recursive: true })
    mkdirSync(outside)
    for (const [path, sid] of [[project, 'S-1-4-111-222-3'], [inner, 'S-1-4-111-333-3']] as const) {
      const granted = grantUnmappedSid(path, sid)
      expect(granted.status, `${String(granted.stdout)}${String(granted.stderr)}`).toBe(0)
    }
    const arrived: string[] = []
    const expected = { projectSids: ['S-1-4-111-222-3'], groupSid: 'S-1-5-21-999999999-888888888-777777777-5555', accountSids: [], nested: [{ root: inner, projectSids: ['S-1-4-111-333-3', 'S-1-4-111-222-3'] }] }
    let wanted = false
    const watch = watchMoves(koffi, project, { moved: () => undefined, arrived: (path) => void arrived.push(path), unknown: () => undefined, failed: () => undefined, wanted: () => wanted, expected: () => expected, protectedName: (path) => path.toLowerCase().split('\\').includes('.git') }, { pollMs: 50 })
    writeFileSync(join(outside, 'hook'), 'x')
    writeFileSync(join(outside, 'plain.txt'), 'x')
    renameSync(join(outside, 'hook'), join(project, '.git', 'hooks', 'pre-commit'))
    renameSync(join(outside, 'plain.txt'), join(project, 'plain.txt'))
    for (let wait = 0; wait < 25; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(arrived).toEqual(['.git\\hooks\\pre-commit'])
    wanted = true
    writeFileSync(join(inner, 'made.js'), 'x')
    for (let wait = 0; wait < 25; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    console.log(`move watch while due: arrivals ${JSON.stringify(arrived)}`)
    expect(arrived).toEqual(['.git\\hooks\\pre-commit'])
    watch.close()
  }, 120_000)

  it('takes a junction at a protected name off it (removed, or renamed aside) through its own handle, never touching what it leads to; a folder is no link; the deny of a link kept is on the link alone (F-R7-ARRIVAL-1)', async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-links-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const target = join(project, 'hook-target')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'pre-commit'), 'original')
    const targetBefore = await backend.read(target)
    const husky = join(project, '.husky')
    symlinkSync(target, husky, 'junction')
    const seen: NameLook[] = []
    const removed = await backend.linkAt?.(husky, project, (found) => (seen.push(found), 'remove'))
    expect(removed).toMatchObject({ done: 'removed', found: { link: true, directory: true } })
    // Made by this process: owned by its user, or by the Administrators where it runs elevated (as GitHub's runners do).
    expect([normalSid(currentUserSid(koffi)), 'S-1-5-32-544']).toContain(normalSid(seen[0]?.owner ?? ''))
    expect(existsSync(husky)).toBe(false)
    expect(readFileSync(join(target, 'pre-commit'), 'utf8')).toBe('original')
    const vscode = join(project, '.vscode')
    symlinkSync(target, vscode, 'junction')
    expect(await backend.linkAt?.(vscode, project, () => ({ aside: '.vscode.fieldbook-quarantine-test' }))).toMatchObject({ done: 'aside' })
    expect(existsSync(vscode)).toBe(false)
    expect(lstatSync(join(project, '.vscode.fieldbook-quarantine-test')).isSymbolicLink()).toBe(true)
    const devcontainer = join(project, '.devcontainer')
    mkdirSync(devcontainer)
    let asked = false
    expect(await backend.linkAt?.(devcontainer, project, () => ((asked = true), 'remove'))).toMatchObject({ done: 'kept', found: { link: false, directory: true } })
    expect(asked).toBe(false)
    expect(existsSync(devcontainer)).toBe(true)
    expect(await backend.linkAt?.(join(project, '.envrc'), project, () => 'remove')).toBe('gone')
    // A link the person keeps: its deny on the link itself, never through it; refused without asking for the link.
    const kept = join(project, '.husky')
    symlinkSync(target, kept, 'junction')
    const aces = protectedAces({ path: kept, kind: 'top', directory: false, link: true }, GROUP)
    await expect(addToPath(backend, kept, aces, undefined, { root: project })).rejects.toThrow(/link/)
    await addToPath(backend, kept, aces, undefined, { root: project, link: true })
    const opened = await backend.open?.(kept, { root: project, link: true })
    try {
      expect(deniesProtected(await opened?.read())).toBe(true)
    } finally {
      opened?.close()
    }
    expect(await backend.read(target)).toBe(targetBefore)
    expect(await removeFromPath(backend, kept, aces.map((entry) => entry.raw), [], undefined, { root: project, link: true })).toBe(1)
  }, 120_000)

  it('tells a junction that comes to .husky, and a hard link made at .envrc to a file of the project, as under a protected name; the deny given through .envrc is on the file itself, so its other name has it too (F-R7-ARRIVAL-1)', async () => {
    const koffi = KOFFI as string
    const backend = nativeAclBackend(koffi)
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-links-in-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const target = join(project, 'hook-target')
    mkdirSync(target, { recursive: true })
    const granted = grantUnmappedSid(project, 'S-1-4-111-222-3')
    expect(granted.status, `${String(granted.stdout)}${String(granted.stderr)}`).toBe(0)
    const plain = join(project, 'plain.txt')
    writeFileSync(plain, 'x')
    const arrived: [string, boolean | undefined][] = []
    const protectedName = (path: string): boolean => { const first = path.split('\\')[0]?.toLowerCase(); return path.toLowerCase().split('\\').includes('.git') || first === '.husky' || first === '.envrc' }
    const watch = watchMoves(koffi, project, { moved: () => undefined, arrived: (path, here) => void arrived.push([path, here]), unknown: () => undefined, failed: () => undefined, expected: () => ({ projectSids: ['S-1-4-111-222-3'], groupSid: GROUP, accountSids: [] }), protectedName }, { pollMs: 50 })
    symlinkSync(target, join(project, '.husky'), 'junction')
    linkSync(plain, join(project, '.envrc'))
    for (let wait = 0; wait < 25 && new Set(arrived.map((each) => each[0])).size < 2; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    watch.close()
    console.log(`links arriving: ${JSON.stringify(arrived)}`)
    // A junction made is told twice now (its name, then its reparse point's attribute note): once each is what counts.
    expect([...new Set(arrived.map((each) => JSON.stringify(each)))].sort()).toEqual([JSON.stringify(['.envrc', true]), JSON.stringify(['.husky', true])])
    // The deny project-access.ts gives .envrc (#denyPath): through that name, on the file, which plain.txt is too.
    await addToPath(backend, join(project, '.envrc'), protectedAces({ path: join(project, '.envrc'), kind: 'top', directory: false }, GROUP), undefined, { root: project })
    expect(deniesProtected(await backend.read(plain))).toBe(true)
  }, 120_000)

  it('H2: a protected folder a command made, turned into a junction in place through a handle it kept (FSCTL_SET_REPARSE_POINT, no name changed), is told as a protected arrival by its attribute note; whether Windows gives that note, said in the log', async () => {
    const koffiFolder = KOFFI as string
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-links-inplace-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const target = join(project, 'hook-target')
    mkdirSync(target, { recursive: true })
    const granted = grantUnmappedSid(project, 'S-1-4-111-222-3')
    expect(granted.status, `${String(granted.stdout)}${String(granted.stderr)}`).toBe(0)
    const koffi = createRequire(import.meta.url)(join(koffiFolder, 'index.cjs')) as { load(name: string): { func(convention: string, name: string, result: string, args: string[]): (...args: unknown[]) => unknown } }
    const kernel32 = koffi.load('kernel32.dll')
    const CreateFileW = kernel32.func('__stdcall', 'CreateFileW', 'uintptr_t', ['str16', 'uint32', 'uint32', 'void *', 'uint32', 'uint32', 'void *'])
    const DeviceIoControl = kernel32.func('__stdcall', 'DeviceIoControl', 'int', ['uintptr_t', 'uint32', 'void *', 'uint32', 'void *', 'uint32', 'void *', 'void *'])
    const CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', ['uintptr_t'])
    const GetLastError = kernel32.func('__stdcall', 'GetLastError', 'uint32', [])
    const notes: string[] = []
    const arrived: [string, boolean | undefined][] = []
    const protectedName = (path: string): boolean => path.split('\\')[0]?.toLowerCase() === '.husky' || path.toLowerCase().split('\\').includes('.git')
    const watch = watchMoves(koffiFolder, project, { moved: () => undefined, arrived: (path, here) => void arrived.push([path, here]), unknown: () => undefined, failed: () => undefined, expected: () => ({ projectSids: ['S-1-4-111-222-3'], groupSid: GROUP, accountSids: [] }), protectedName }, { pollMs: 50, raw: (changes) => notes.push(...changes.map((change) => `${String(change.action)}:${change.name}`)) })
    const husky = join(project, '.husky')
    mkdirSync(husky)
    // The command's handle, kept from before the deny: GENERIC_WRITE, sharing everything, the folder itself.
    const handle = BigInt(CreateFileW(husky, 0x40000000, 7, null, 3, 0x02200000, null) as bigint | number)
    expect(handle !== 0xffffffffffffffffn && handle !== 0n, `CreateFileW: ${String(GetLastError())}`).toBe(true)
    for (let wait = 0; wait < 15; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const before = arrived.length
    // A mount point to the folder the command writes: \??\<target>, then the name shown.
    const substitute = Buffer.from(`\\??\\${target}\0`, 'utf16le')
    const shown = Buffer.from(`${target}\0`, 'utf16le')
    const data = Buffer.alloc(8 + 8 + substitute.length + shown.length)
    data.writeUInt32LE(0xa0000003, 0)
    data.writeUInt16LE(8 + substitute.length + shown.length, 4)
    data.writeUInt16LE(0, 8)
    data.writeUInt16LE(substitute.length - 2, 10)
    data.writeUInt16LE(substitute.length, 12)
    data.writeUInt16LE(shown.length - 2, 14)
    substitute.copy(data, 16)
    shown.copy(data, 16 + substitute.length)
    const set = DeviceIoControl(handle, 0x900a4, data, data.length, null, 0, Buffer.alloc(4), null) as number
    const setError = set === 0 ? GetLastError() : 0
    CloseHandle(handle)
    expect(set, `FSCTL_SET_REPARSE_POINT: Windows error ${String(setError)}`).not.toBe(0)
    expect(lstatSync(husky).isSymbolicLink()).toBe(true)
    for (let wait = 0; wait < 25 && arrived.length === before; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    watch.close()
    const attributeNote = notes.some((note) => note === '3:.husky')
    console.log(`in-place junction: FILE_NOTIFY_CHANGE_ATTRIBUTES ${attributeNote ? 'gives' : 'does not give'} a note for FSCTL_SET_REPARSE_POINT on a folder; notes: ${notes.join(', ')}; arrivals: ${JSON.stringify(arrived)}`)
    expect(attributeNote).toBe(true)
    expect(arrived.slice(before)).toContainEqual(['.husky', true])
  }, 120_000)

  it('probe: whether NTFS takes .gıt (dotless i) and .huſky (long s) for .git and .husky, said in the log', () => {
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-names-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    mkdirSync(join(base, '.git'))
    mkdirSync(join(base, '.husky'))
    const same = (name: string): string => {
      try {
        mkdirSync(join(base, name))
        return 'a name of its own'
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'the same name' : `error ${(error as NodeJS.ErrnoException).code ?? ''}`
      }
    }
    const [dotless, longS, upper] = [same('.gıt'), same('.huſky'), same('.GIT')]
    console.log(`NTFS names: .gıt is ${dotless} as .git; .huſky is ${longS} as .husky; .GIT is ${upper} as .git`)
    // Fieldbook compares these names as NTFS does (sameNameOnWindows): if NTFS ever folds them, this says so.
    expect(upper).toBe('the same name')
    expect(isProtectedAtTop('.huſky')).toBe(longS === 'the same name')
    expect(isProtectedAtTop('.gıt')).toBe(dotless === 'the same name')
  })

  it.skipIf(process.env['FIELDBOOK_TEST_DEV_DRIVE'] === undefined)('on a ReFS Dev Drive: what Windows reports (file IDs in the notes against the files\' 128-bit IDs, lookups by the 64-bit ID), said in the log', async () => {
    const koffi = KOFFI as string
    const drive = process.env['FIELDBOOK_TEST_DEV_DRIVE'] as string
    const base = mkdtempSync(join(drive, 'fb-refs-'))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const outside = join(base, 'outside')
    mkdirSync(project)
    mkdirSync(outside)
    let refused = ''
    try {
      watchMoves(koffi, project, { moved: () => undefined, unknown: () => undefined, failed: () => undefined }).close()
    } catch (error) {
      refused = error instanceof Error ? error.message : String(error)
    }
    // Whether Windows gives the notes the watch needs there at all: extended (2) and, on newer builds, full (3).
    const classes: string[] = []
    const notes: string[] = []
    const moved: string[] = []
    let open: ReturnType<typeof watchMoves> | undefined
    for (const infoClass of [2, 3]) {
      try {
        const watch = watchMoves(koffi, project, { moved: (path) => void moved.push(path), unknown: (why) => void moved.push(`unknown: ${why}`), failed: () => undefined }, { pollMs: 50, anyFileSystem: true, infoClass, raw: (changes) => notes.push(...changes.map((change) => `${String(change.action)}:${change.name}:${change.fileId.toString(16)}`)) })
        classes.push(`${String(infoClass)}: opened`)
        if (infoClass === 2) open = watch
        else watch.close()
      } catch (error) {
        classes.push(`${String(infoClass)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const name of ['moved.txt', 'deleted.txt']) writeFileSync(join(project, name), 'x')
    const ids = ['moved.txt', 'deleted.txt'].map((name) => `${name} ${JSON.stringify(fileIdInfo(koffi, join(project, name)))}`)
    renameSync(join(project, 'moved.txt'), join(outside, 'moved.txt'))
    rmSync(join(project, 'deleted.txt'))
    for (let wait = 0; wait < 25 && open !== undefined; wait += 1) {
      open.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    open?.close()
    console.log(`ReFS Dev Drive: watchMoves as the product calls it: ${refused || 'opened'}; ReadDirectoryChangesExW by information class: ${classes.join('; ')}; files: ${ids.join('; ')}; notes (action:name:64-bit id): ${notes.join(', ') || 'none'}; classified with the 64-bit IDs: ${JSON.stringify(moved)}`)
    expect(refused).toMatch(/not NTFS/)
  }, 120_000)

  it('stays cheap while a turn removes many files (an install): what it looked for, how long it took, said in the log; past its budget it says it cannot tell', async () => {
    const koffi = KOFFI as string
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-moves-churn-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    const count = 20_000
    for (let folder = 0; folder < 200; folder += 1) {
      mkdirSync(join(project, 'node_modules', `p${String(folder)}`), { recursive: true })
      for (let at = 0; at < count / 200; at += 1) writeFileSync(join(project, 'node_modules', `p${String(folder)}`, `f${String(at)}.js`), 'x')
    }
    let moved = 0
    const unknown: string[] = []
    const watch = watchMoves(koffi, project, { moved: () => void (moved += 1), unknown: (why) => void unknown.push(why), failed: () => undefined }, { pollMs: 50 })
    // Deleted in steps, as an install does, the watch read between them (as its timer does).
    const started = performance.now()
    for (let folder = 0; folder < 200; folder += 1) {
      rmSync(join(project, 'node_modules', `p${String(folder)}`), { recursive: true })
      watch.check()
      if (folder % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    }
    for (let wait = 0; wait < 10; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const total = performance.now() - started
    console.log(`move watch churn: ${String(count)} files deleted in 200 folders in ${total.toFixed(0)} ms; the watch read ${String(watch.cost.notes)} notes, looked for ${String(watch.cost.lookups)} objects by ID in ${watch.cost.busyMs.toFixed(0)} ms (${watch.cost.lookups > 0 ? ((watch.cost.busyMs * 1000) / watch.cost.lookups).toFixed(1) : '-'} us each); moved ${String(moved)}, cannot tell ${String(unknown.length)} (${unknown[0] ?? ''})`)
    expect(moved).toBe(0)
    watch.close()
  }, 600_000)

  it('looks at the files an install makes in the folder (each an arrival: F-R6-ARRIVAL-1) up to its budget, and finds each inherits: what that costs, said in the log', async () => {
    const koffi = KOFFI as string
    const counts = (process.env['FIELDBOOK_TEST_ARRIVAL_COUNTS'] ?? '20000').split(',').map(Number)
    for (const count of counts) {
      const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-arrivals-')))
      cleanup.push(() => rmSync(base, { recursive: true, force: true }))
      const project = join(base, 'project')
      mkdirSync(project)
      const granted = grantUnmappedSid(project, 'S-1-4-111-222-3')
      expect(granted.status, `${String(granted.stdout)}${String(granted.stderr)}`).toBe(0)
      const arrived: string[] = []
      const unknown: string[] = []
      // On its own timer, as in the supervisor; the files made by another process (as an install is).
      const watch = watchMoves(koffi, project, { moved: () => undefined, arrived: (path) => void arrived.push(path), unknown: (why) => void unknown.push(why), failed: () => undefined, expected: () => ({ projectSids: ['S-1-4-111-222-3'], groupSid: 'S-1-5-21-999999999-888888888-777777777-5555' }), protectedName: () => false })
      const started = performance.now()
      const script = `const { mkdirSync, writeFileSync } = require('node:fs'); const { join } = require('node:path'); const [root, count] = [process.argv[1], Number(process.argv[2])]; for (let folder = 0; folder < count / 100; folder += 1) { const dir = join(root, 'node_modules', 'p' + folder); mkdirSync(dir, { recursive: true }); for (let at = 0; at < 100; at += 1) writeFileSync(join(dir, 'f' + at + '.js'), 'x') }`
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, project, String(count)], { stdio: 'ignore' })
        child.on('error', reject)
        child.on('exit', () => resolve())
      })
      const made = performance.now() - started
      for (let wait = 0; wait < 20; wait += 1) {
        watch.check()
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const { notes, lookups, busyMs, arrivals, arrivalMs } = watch.cost
      console.log(`move watch arrivals: ${String(count)} files (and ${String(count / 100)} folders) made in ${made.toFixed(0)} ms by another process; the watch read ${String(notes)} notes, looked at ${String(arrivals)} arrivals in ${arrivalMs.toFixed(0)} ms (${arrivals > 0 ? ((arrivalMs * 1000) / arrivals).toFixed(1) : '-'} us each), ${String(lookups)} lookups in all, busy ${busyMs.toFixed(0)} ms; arrivals with permissions of their own ${String(arrived.length)} (${arrived.slice(0, 3).join(', ')}); cannot tell ${String(unknown.length)} (${[...new Set(unknown)].slice(0, 3).join(' | ')})`)
      // Each file looked at inherits: none is an arrival. Past the arrivals' budget (or when Windows' notes overflow)
      // the rest cannot be told, and the folder is renewed, as an install of many thousands of files makes it anyway.
      expect(arrived).toEqual([])
      // The budget is a minute's: one more for each minute the run took (its refill).
      expect(arrivals).toBeLessThanOrEqual(ARRIVALS_PER_MINUTE * (1 + Math.floor((performance.now() - started) / 60_000)))
      watch.close()
      // Removed here, not in afterEach (whose hook has ten seconds).
      rmSync(base, { recursive: true, force: true })
    }
  }, 900_000)

  it("tells a watch that fails when the folder it watches is removed (its watch then is no more), and refuses a folder that is not on NTFS where there is one", async () => {
    const koffi = KOFFI as string
    const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-moves-gone-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const project = join(base, 'project')
    mkdirSync(project)
    const failures: string[] = []
    const watch = watchMoves(koffi, project, { moved: () => undefined, unknown: () => undefined, failed: (why) => void failures.push(why) }, { pollMs: 50 })
    try {
      rmSync(project, { recursive: true })
    } catch (error) {
      console.log(`move watch: its folder could not be removed while watched: ${(error as NodeJS.ErrnoException).code ?? String(error)}`)
      watch.close()
      return
    }
    for (let wait = 0; wait < 100 && failures.length === 0; wait += 1) {
      watch.check()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    console.log(`move watch: its folder removed: failed ${JSON.stringify(failures)}`)
    expect(failures.length).toBeGreaterThan(0)
    watch.close()
  })

  // Review 3 (F-R3-WAY-1, measured on Server 2019): the DACL's control flags, the owner, the label and what is in the
  // folder kept through an exact add and an exact removal, for a protected folder (a profile's root) and an unprotected
  // one. The starting DACL is made with the propagating writer, apart from the operation under test.
  for (const flags of ['PAI', 'AI'] as const) {
    it(`keeps ${flags === 'PAI' ? 'a protected' : 'an unprotected'} DACL's flags (D:${flags}), owner, label and contents through an exact add and removal`, async () => {
      const koffi = KOFFI as string
      const backend = nativeAclBackend(koffi)
      const personSid = currentUserSid(koffi)
      const base = realpathSync.native(mkdtempSync(join(testFolder(), 'fb-way-flags-')))
      cleanup.push(() => rmSync(base, { recursive: true, force: true }))
      const folder = join(base, 'profile')
      const child = join(folder, 'child')
      mkdirSync(child, { recursive: true })
      const group = 'S-1-5-21-999999999-888888888-777777777-5555'
      const target = await backend.open!(folder)
      try {
        await target.write({ dacl: `D:${flags}(A;OICI;FA;;;SY)(A;OICI;FA;;;${personSid})`, label: 'S:(ML;OICI;NW;;;S-1-16-8192)' })
      } finally {
        target.close()
      }
      const before = await backend.read(folder)
      expect(before).toMatch(new RegExp(`^D:${flags}\\(`))
      const ownerBefore = await backend.owner?.(folder)
      const childBefore = await backend.read(child)
      expect(childBefore).toContain('(A;OICIID;FA;;;SY)')
      const granted = await grantReads(backend, [], [{ path: folder, aces: [ace('A', [], RIGHTS.folderOnTheWay, group)] }])
      expect(granted.failed).toEqual([])
      const after = await backend.read(folder)
      expect(after).toMatch(new RegExp(`^D:${flags}\\(`))
      expect(after).toMatch(new RegExp(`\\(A;;0x100080;;;${group}\\)`))
      expect(after).toContain('S:AI(ML;OICI;NW;;;ME)')
      expect(await backend.read(child)).toBe(childBefore)
      expect(await backend.owner?.(folder)).toBe(ownerBefore)
      expect(await removeReads(backend, granted.reads, [group])).toEqual([])
      expect(await backend.read(folder)).toBe(before)
      expect(await backend.read(child)).toBe(childBefore)
      expect(await backend.owner?.(folder)).toBe(ownerBefore)
    })
  }
})
