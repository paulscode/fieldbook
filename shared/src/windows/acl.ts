// The Windows sandbox's permissions on a project (WINDOWS-W1 §2.3 and §3, D3): what is added to a folder's security so
// that the agent's commands, which run as a sandbox account with a write-restricted token at Low integrity
// (shared/windows/fieldbook-sandbox.mjs), may write in it, and not in what other programs run code from.
//
// On the project's own folder, each inheritable (OI)(CI), so that Windows carries it to everything in it:
// - Modify for the sandbox accounts' group (WINDOWS_SANDBOX_GROUP), never for an account: the account's own access
//   check. A grant to an account would let every project's commands write in every project (its SID is one of the
//   restricted token's);
// - Modify for the project's own SID (projectWriteSid), which only the tokens of that folder's commands carry: the
//   restricted token's second check. So a command writes only in its own session's folder;
// - READ_CONTROL alone for OWNER RIGHTS (S-1-3-4): what a sandbox account makes there belongs to it, and an owner may
//   otherwise always change its file's permissions (measured in W1: it gave itself access back after its grant went);
// - READ_CONTROL, WRITE_DAC and WRITE_OWNER for the person: what OWNER RIGHTS takes from every owner, the person
//   included, given back to the person by name, so that they (and Fieldbook, as them) can still change the permissions
//   of their own files, take back these entries, and set the label below;
// - an explicit Low mandatory label, no-write-up: Low programs may write only what is labelled Low, so this is what lets
//   the commands write here at all (they are refused everything else of the account's, whoever the DACL lets write).
//   Set through the API: Windows carries an inheritable label to what is in the folder as it does a DACL (icacls does
//   not, on what exists already);
// - DELETE denied to the group on the folder itself (not inherited): commands cannot move the project.
// On each `.git` at any depth (a folder, or a file in a worktree or submodule), and on each of the names at the top that
// other programs run what is in (the Linux list, PROTECTED_IN_PROJECTS, and VS Code's workspace files there): the
// writes denied to the group with the exact mask DENY_WRITE (W1: icacls' (W) deny includes SYNCHRONIZE and READ_CONTROL
// and so stops git from even reading HEAD). Inheritable on a folder. And DELETE denied to the group on each folder on
// the way from the project to a `.git` (W1's gap: a command renamed the folder holding one, and could put a new folder
// of its own making in its place). Windows' permissions cannot refuse a name that is not there yet, so a `.git` made
// later is covered from the next refresh on (before each turn: WindowsProjectAccess).
//
// What is added is recorded (AccessRecord), so that it can all be taken back (removeProjectAccess): at uninstall, when
// the person forgets the folder, and when setup's group was made anew (its SID changes, so the grants are made again).
//
// The decisions here are made on SDDL text (parseSddl, mergeAces, removeAces): Windows reads and writes it
// (acl-native.ts), and tests can check it on any system.
import { lstat, opendir } from 'node:fs/promises'
import { win32 } from 'node:path'
import { PROTECTED_IN_PROJECTS } from '../sandbox-runner.ts'

/** Access rights (winnt.h), as Windows' SDDL writes them. */
export const RIGHTS = {
  /** FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE: what icacls calls (M). */
  modify: 0x1301bf,
  /** FILE_GENERIC_READ | FILE_GENERIC_EXECUTE: (RX). */
  readExecute: 0x1200a9,
  /** WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteChild: no write of any kind, reads kept. */
  denyWrite: 0x10156,
  delete: 0x10000,
  readControl: 0x20000,
  writeDac: 0x40000,
  writeOwner: 0x80000,
  readAttributes: 0x80,
} as const

/** OWNER RIGHTS: an entry for it replaces what every owner may do by being the owner. */
export const OWNER_RIGHTS_SID = 'S-1-3-4'

/** Low mandatory level. */
export const LOW_LABEL_SID = 'S-1-16-4096'

/** VS Code's workspace files at the top of a folder: its own folder settings, which it runs tasks from. */
const WORKSPACE_FILE = /^\.?[^\\/]*\.code-workspace$/i

/** The most folders a scan of a project reads before it says the project is too big to look through. */
export const MAX_SCANNED_FOLDERS = 200_000

// ---------------------------------------------------------------------------------------------------------------------
// SDDL
// ---------------------------------------------------------------------------------------------------------------------

/** An access control entry, as SDDL has it, read enough to compare (`raw` is written back unchanged). */
export interface Ace {
  /** A (allow), D (deny), ML (mandatory label), or another SDDL type. */
  readonly type: string
  /** Its flags (OI, CI, NP, IO, ID, SA, FA), each once, in a fixed order. */
  readonly flags: readonly string[]
  /** Its access mask; `undefined` where SDDL names rights this does not know. */
  readonly mask: number | undefined
  /** Its SID, aliases written out where they are well known (OW → S-1-3-4). */
  readonly sid: string
  /** The entry as it was written. */
  readonly raw: string
}

/** An ACL: its control flags in SDDL (P, AI, AR) and its entries in order; `null` for a missing (null) DACL. */
export interface Acl {
  readonly flags: string
  readonly aces: readonly Ace[]
}

/** What a security descriptor's text says, of what this reads (its DACL and its label). */
export interface SecurityText {
  /** The DACL; `null` when the object has none at all (everyone may do anything: left alone). */
  readonly dacl: Acl | null
  /** The SACL's label part, as Windows gives it with LABEL_SECURITY_INFORMATION. */
  readonly label: Acl | undefined
}

const FLAG_ORDER = ['OI', 'CI', 'NP', 'IO', 'ID', 'SA', 'FA']

const RIGHT_CODES: Readonly<Record<string, number>> = {
  GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000,
  RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
  RP: 0x10, WP: 0x20, CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, LO: 0x80, DT: 0x40, CR: 0x100,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a9,
  KA: 0xf003f, KR: 0x20019, KW: 0x20006, KX: 0x20019,
  NR: 0x2, NW: 0x1, NX: 0x4,
}

/** The well-known SIDs SDDL writes as two letters, that do not depend on the computer or the domain. */
const SID_ALIASES: Readonly<Record<string, string>> = {
  WD: 'S-1-1-0', CO: 'S-1-3-0', CG: 'S-1-3-1', OW: 'S-1-3-4', NU: 'S-1-5-2', IU: 'S-1-5-4', SU: 'S-1-5-6', AN: 'S-1-5-7',
  PS: 'S-1-5-10', AU: 'S-1-5-11', RC: 'S-1-5-12', SY: 'S-1-5-18', LS: 'S-1-5-19', NS: 'S-1-5-20', WR: 'S-1-5-33',
  BA: 'S-1-5-32-544', BU: 'S-1-5-32-545', BG: 'S-1-5-32-546', PU: 'S-1-5-32-547', AO: 'S-1-5-32-548',
  SO: 'S-1-5-32-549', PO: 'S-1-5-32-550', BO: 'S-1-5-32-551', RE: 'S-1-5-32-552', RU: 'S-1-5-32-554',
  RD: 'S-1-5-32-555', NO: 'S-1-5-32-556', AC: 'S-1-15-2-1',
  LW: 'S-1-16-4096', ME: 'S-1-16-8192', MP: 'S-1-16-8448', HI: 'S-1-16-12288', SI: 'S-1-16-16384',
}

/** An access mask from SDDL's rights field: a number (0x… or decimal) or two-letter codes. */
function parseMask(text: string): number | undefined {
  if (/^0x[0-9a-f]+$/i.test(text)) return Number.parseInt(text.slice(2), 16) >>> 0
  if (/^[0-9]+$/.test(text)) return Number(text) >>> 0
  if (text.length % 2 !== 0) return undefined
  let mask = 0
  for (let at = 0; at < text.length; at += 2) {
    const code = RIGHT_CODES[text.slice(at, at + 2).toUpperCase()]
    if (code === undefined) return undefined
    mask = (mask | code) >>> 0
  }
  return mask
}

function parseFlags(text: string): string[] | undefined {
  const flags = new Set<string>()
  for (let at = 0; at < text.length; at += 2) flags.add(text.slice(at, at + 2).toUpperCase())
  if (text.length % 2 !== 0) return undefined
  return FLAG_ORDER.filter((flag) => flags.has(flag)).concat([...flags].filter((flag) => !FLAG_ORDER.includes(flag)))
}

/** A SID as text, with SDDL's well-known two-letter aliases written out. */
export function normalSid(text: string): string {
  const upper = text.toUpperCase()
  return SID_ALIASES[upper] ?? upper
}

/** One entry from its SDDL text, with its parentheses. Entries this cannot read keep their text, with no mask. */
export function parseAce(raw: string): Ace {
  const inner = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1) : raw
  const fields = inner.split(';')
  const type = (fields[0] ?? '').toUpperCase()
  const flags = parseFlags(fields[1] ?? '') ?? []
  const mask = parseMask(fields[2] ?? '')
  const sid = normalSid(fields[5] ?? '')
  return { type, flags, mask, sid, raw }
}

/** The entries of an ACL's text: each `(…)`, parentheses inside (conditional entries) kept with it. */
function splitAces(text: string): string[] | undefined {
  const aces: string[] = []
  let depth = 0
  let start = -1
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (char === '(') {
      if (depth === 0) start = at
      depth += 1
    } else if (char === ')') {
      depth -= 1
      if (depth < 0) return undefined
      if (depth === 0) aces.push(text.slice(start, at + 1))
    } else if (depth === 0) return undefined
  }
  return depth === 0 ? aces : undefined
}

function parseAcl(text: string): Acl | undefined {
  const open = text.indexOf('(')
  const flags = open === -1 ? text : text.slice(0, open)
  if (!/^(P|AI|AR)*$/.test(flags)) return undefined
  const aces = splitAces(open === -1 ? '' : text.slice(open))
  return aces === undefined ? undefined : { flags, aces: aces.map(parseAce) }
}

/**
 * A security descriptor's text as Windows writes it for DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION
 * (`D:…S:…`; an owner or group part is read past).
 * @throws when it is not text this can read whole: nothing is then changed.
 */
export function parseSddl(text: string): SecurityText {
  const parts = new Map<string, string>()
  const marks: { key: string; at: number }[] = []
  // Each part starts at its letter and a colon, outside an entry's parentheses (no SID's text holds a colon).
  let depth = 0
  for (let at = 0; at < text.length; at++) {
    const char = text[at] ?? ''
    if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    else if (depth === 0 && 'OGDS'.includes(char) && text[at + 1] === ':') marks.push({ key: char, at })
  }
  marks.forEach((mark, index) => parts.set(mark.key, text.slice(mark.at + 2, marks[index + 1]?.at ?? text.length)))
  if (marks.length === 0 && text !== '') throw new Error(`the security descriptor's text cannot be read: ${text.slice(0, 200)}`)
  const daclText = parts.get('D')
  let dacl: Acl | null
  if (daclText === undefined || daclText === 'NO_ACCESS_CONTROL' || /^(P|AI|AR)*NO_ACCESS_CONTROL$/.test(daclText)) dacl = null
  else {
    const parsed = parseAcl(daclText)
    if (parsed === undefined) throw new Error(`the DACL's text cannot be read: ${daclText.slice(0, 200)}`)
    dacl = parsed
  }
  // A SACL with nothing in it is written NO_ACCESS_CONTROL, as a missing DACL is.
  const saclText = parts.get('S')?.replace(/NO_ACCESS_CONTROL$/, '')
  const label = saclText === undefined ? undefined : parseAcl(saclText)
  if (saclText !== undefined && label === undefined) throw new Error(`the label's text cannot be read: ${saclText.slice(0, 200)}`)
  return { dacl, label }
}

/** An entry's SDDL text, as Fieldbook writes its own. */
export function aceText(type: 'A' | 'D' | 'ML', flags: readonly string[], mask: number, sid: string): string {
  const rights = type === 'ML' ? (mask === 1 ? 'NW' : `0x${mask.toString(16)}`) : `0x${mask.toString(16)}`
  return `(${type};${flags.join('')};${rights};;;${sid})`
}

/** An entry Fieldbook adds. */
export function ace(type: 'A' | 'D' | 'ML', flags: readonly string[], mask: number, sid: string): Ace {
  return parseAce(aceText(type, flags, mask, sid))
}

/** Whether two entries are the same grant (type, flags but ID, mask, SID). */
export function sameAce(a: Ace, b: Ace): boolean {
  const own = (flags: readonly string[]): string => flags.filter((flag) => flag !== 'ID').join('')
  return a.type === b.type && a.mask !== undefined && a.mask === b.mask && a.sid === b.sid && own(a.flags) === own(b.flags)
}

const isExplicit = (entry: Ace): boolean => !entry.flags.includes('ID')

/** An ACL's text. */
export function aclText(prefix: 'D' | 'S', acl: Acl): string {
  return `${prefix}:${acl.flags}${acl.aces.map((entry) => entry.raw).join('')}`
}

/**
 * An ACL with entries added where the same is not there already as an explicit entry: explicit denies first, then
 * explicit allows, then what is inherited, in Windows' own order.
 * @returns the ACL, and the entries added.
 */
export function mergeAces(acl: Acl, wanted: readonly Ace[]): { readonly acl: Acl; readonly added: readonly Ace[] } {
  const added = wanted.filter((entry, index) => !acl.aces.some((there) => isExplicit(there) && sameAce(there, entry)) && wanted.findIndex((other) => sameAce(other, entry)) === index)
  if (added.length === 0) return { acl, added }
  const explicit = acl.aces.filter(isExplicit)
  const inherited = acl.aces.filter((entry) => !isExplicit(entry))
  const denies = [...added.filter((entry) => entry.type === 'D'), ...explicit.filter((entry) => entry.type === 'D')]
  const others = [...explicit.filter((entry) => entry.type !== 'D'), ...added.filter((entry) => entry.type !== 'D')]
  return { acl: { flags: acl.flags, aces: [...denies, ...others, ...inherited] }, added }
}

/** An ACL without the explicit entries the predicate picks. @returns the ACL, and the entries taken out. */
export function removeAces(acl: Acl, pick: (entry: Ace) => boolean): { readonly acl: Acl; readonly removed: readonly Ace[] } {
  const removed = acl.aces.filter((entry) => isExplicit(entry) && pick(entry))
  return { acl: { flags: acl.flags, aces: acl.aces.filter((entry) => !removed.includes(entry)) }, removed }
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan: which entries on which paths
// ---------------------------------------------------------------------------------------------------------------------

/** Who the entries name. */
export interface AccessIds {
  /** The sandbox accounts' group (WINDOWS_SANDBOX_GROUP), as setup made it last. */
  readonly groupSid: string
  /** The project's own SID: projectWriteSid of the folder as dsh gives it to the runner. */
  readonly projectSid: string
  /** The person, whose Fieldbook this is. */
  readonly personSid: string
}

const INHERIT = ['OI', 'CI']

/** The DACL entries on the project's own folder. */
export function projectAces(ids: AccessIds): Ace[] {
  return [
    ace('A', INHERIT, RIGHTS.modify, ids.groupSid),
    ace('A', INHERIT, RIGHTS.modify, ids.projectSid),
    ace('A', INHERIT, RIGHTS.readControl, OWNER_RIGHTS_SID),
    ace('A', INHERIT, RIGHTS.readControl | RIGHTS.writeDac | RIGHTS.writeOwner, ids.personSid),
    ace('D', [], RIGHTS.delete, ids.groupSid),
  ]
}

/** The label on the project's own folder: Low, no write up, inherited by what is in it. */
export function projectLabel(): Ace {
  return ace('ML', INHERIT, 1, LOW_LABEL_SID)
}

/** A path in a project that commands must not change, or must not move. */
export interface ProtectedPath {
  readonly path: string
  readonly kind: 'git' | 'top' | 'holder'
  readonly directory: boolean
}

/** The DACL entries for a protected path. */
export function protectedAces(entry: ProtectedPath, groupSid: string): Ace[] {
  if (entry.kind === 'holder') return [ace('D', [], RIGHTS.delete, groupSid)]
  return [ace('D', entry.directory ? INHERIT : [], RIGHTS.denyWrite, groupSid)]
}

/** Whether a name at the top of a project is one other programs run what is in (any case: NTFS does not tell). */
export function isProtectedAtTop(name: string): boolean {
  const lower = name.toLowerCase()
  return PROTECTED_IN_PROJECTS.some((protectedName) => protectedName.toLowerCase() === lower) || WORKSPACE_FILE.test(name)
}

/** What a scan found. */
export interface ProjectScan {
  readonly paths: readonly ProtectedPath[]
  /** Folders read. */
  readonly folders: number
  /** The scan stopped at MAX_SCANNED_FOLDERS: what is past that was not looked at. */
  readonly partial: boolean
  /** Folders that could not be read (and so not looked into), with why: at most 20. */
  readonly unreadable: readonly string[]
}

/** How a scan reads folders: node:fs by default (tests give their own). */
export interface ScanFs {
  readdir(folder: string): Promise<{ readonly name: string; readonly directory: boolean; readonly link: boolean }[]>
}

const nodeScanFs: ScanFs = {
  async readdir(folder) {
    const entries: { name: string; directory: boolean; link: boolean }[] = []
    const dir = await opendir(folder, { bufferSize: 256 })
    for await (const entry of dir) entries.push({ name: entry.name, directory: entry.isDirectory(), link: entry.isSymbolicLink() })
    return entries
  },
}

/**
 * Look through a project for what commands must not change: each `.git` at any depth (not looked into), the protected
 * names at the top, and each folder on the way to a `.git`. Links (on Windows: symbolic links and junctions, which Node
 * reads as links) are neither followed nor protected: what they lead to is not the project's.
 * @param join - how paths are put together: win32's by default.
 */
export async function scanProject(project: string, { fs = nodeScanFs, join = win32.join, maxFolders = MAX_SCANNED_FOLDERS }: { fs?: ScanFs; join?: (...parts: string[]) => string; maxFolders?: number } = {}): Promise<ProjectScan> {
  const found = new Map<string, ProtectedPath>()
  const unreadable: string[] = []
  const queue: { folder: string; chain: readonly string[] }[] = [{ folder: project, chain: [] }]
  let folders = 0
  let partial = false
  const add = (entry: ProtectedPath): void => {
    const key = entry.path.toLowerCase()
    const there = found.get(key)
    // A path that is both on the way to a .git and protected for itself gets the stronger entry: the write deny, whose
    // mask holds DELETE.
    if (there === undefined || (there.kind === 'holder' && entry.kind !== 'holder')) found.set(key, entry)
  }
  while (queue.length > 0) {
    const next = queue.shift()
    if (next === undefined) break
    if (folders >= maxFolders) {
      partial = true
      break
    }
    folders += 1
    let entries: Awaited<ReturnType<ScanFs['readdir']>>
    try {
      entries = await fs.readdir(next.folder)
    } catch (error) {
      if (unreadable.length < 20) unreadable.push(`${next.folder}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const top = next.folder === project
    for (const entry of entries) {
      if (entry.link) continue
      const path = join(next.folder, entry.name)
      if (entry.name.toLowerCase() === '.git') {
        add({ path, kind: 'git', directory: entry.directory })
        for (const holder of [...next.chain, next.folder]) add({ path: holder, kind: 'holder', directory: true })
        continue
      }
      if (top && isProtectedAtTop(entry.name)) add({ path, kind: 'top', directory: entry.directory })
      if (entry.directory) queue.push({ folder: path, chain: [...next.chain, next.folder] })
    }
  }
  // The project's own folder is not a protected path: its own entries say what it gets.
  found.delete(project.toLowerCase())
  return { paths: [...found.values()].sort((a, b) => a.path.localeCompare(b.path)), folders, partial, unreadable }
}

// ---------------------------------------------------------------------------------------------------------------------
// Applying it, and taking it back
// ---------------------------------------------------------------------------------------------------------------------

/** How permissions are read and written: Windows' API (acl-native.ts), or a stand-in in tests. */
export interface AclBackend {
  /** The DACL and the label of a path, as SDDL (`D:…S:…`). Not through a link at the path. */
  read(path: string): Promise<string>
  /**
   * Write a path's DACL (SDDL `D:…`) and/or its label (`S:…`), as Windows' SetNamedSecurityInfo does: what is
   * inheritable is carried to what is in a folder, and what is inherited there comes from its folder.
   */
  write(path: string, change: { readonly dacl?: string | undefined; readonly label?: string | undefined }): Promise<void>
  /** A path's owner's SID (for giving the person back what a sandbox account made: returnOwnership). */
  owner?(path: string): Promise<string>
  /** Make a SID a path's owner, that path alone (nothing carried to what is in a folder). */
  setOwner?(path: string, sid: string): Promise<void>
}

/** What was added to one path, to take back. */
export interface PathRecord {
  readonly path: string
  /** The entries added, as SDDL. */
  readonly added: readonly string[]
}

/** What Fieldbook did to one project. */
export interface ProjectRecord {
  /** The folder as dsh gives it to the runner (whose SID is projectSid). */
  readonly folder: string
  /** The folder whose permissions were changed (the same folder, its links followed). */
  readonly real: string
  readonly ids: AccessIds
  /** The entries on the folder itself. */
  readonly root: readonly string[]
  /** The label set on it, and the explicit one it had before (to put back), if any. */
  readonly label: { readonly set: string; readonly before: string | undefined } | undefined
  /** The protected paths in it, and what each was given. */
  readonly protected: readonly PathRecord[]
  /** When it was granted, and last refreshed (ms). */
  readonly grantedAt: number
  readonly refreshedAt: number
}

/** Everything Fieldbook added to permissions on this computer, kept in the state folder (windows-access.json). */
export interface AccessRecord {
  readonly v: 1
  readonly projects: readonly ProjectRecord[]
  /** Read grants to the group (Fieldbook's Node, dsh and runner; tool folders the person chose). */
  readonly reads: readonly PathRecord[]
}

export const EMPTY_RECORD: AccessRecord = { v: 1, projects: [], reads: [] }

/**
 * Add entries to a path's DACL (and, where given, set its label), writing only what changes.
 * @returns the entries added (SDDL), and the label it had before, where one was set.
 * @throws where the path has no DACL (null DACL: everyone may do anything there; it is left as it is), or Windows refused.
 */
export async function addToPath(backend: AclBackend, path: string, wanted: readonly Ace[], label?: Ace): Promise<{ readonly added: readonly string[]; readonly labelBefore: string | undefined; readonly labelSet: boolean }> {
  const now = parseSddl(await backend.read(path))
  if (now.dacl === null) throw new Error(`${path} has no access control list (anyone may do anything there): Fieldbook leaves it as it is`)
  const merged = mergeAces(now.dacl, wanted)
  const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
  const labelSet = label !== undefined && (explicitLabel === undefined || !sameAce(explicitLabel, label))
  if (merged.added.length === 0 && !labelSet) return { added: [], labelBefore: undefined, labelSet: false }
  await backend.write(path, {
    dacl: merged.added.length > 0 ? aclText('D', merged.acl) : undefined,
    label: labelSet && label !== undefined ? `S:${label.raw}` : undefined,
  })
  return { added: merged.added.map((entry) => entry.raw), labelBefore: labelSet ? explicitLabel?.raw : undefined, labelSet }
}

/**
 * Take entries off a path's DACL: those named (SDDL, compared as grants), and any explicit entry for one of `sids`.
 * A path that is gone is left. @returns how many were taken off.
 */
export async function removeFromPath(backend: AclBackend, path: string, named: readonly string[], sids: readonly string[] = [], label?: { readonly set: string; readonly before: string | undefined }): Promise<number> {
  let text: string
  try {
    text = await backend.read(path)
  } catch (error) {
    if (isGone(error)) return 0
    throw error
  }
  const now = parseSddl(text)
  const wanted = named.map(parseAce)
  const theirs = new Set(sids.map(normalSid))
  const { acl, removed } = now.dacl === null ? { acl: null, removed: [] } : removeAces(now.dacl, (entry) => wanted.some((one) => sameAce(one, entry)) || theirs.has(entry.sid))
  let labelText: string | undefined
  if (label !== undefined) {
    const set = parseAce(label.set)
    const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
    // Only Fieldbook's own label goes: one the person set since is theirs.
    if (explicitLabel !== undefined && sameAce(explicitLabel, set)) labelText = `S:${label.before ?? ''}`
  }
  if (removed.length === 0 && labelText === undefined) return 0
  await backend.write(path, { dacl: removed.length > 0 && acl !== null ? aclText('D', acl) : undefined, label: labelText })
  return removed.length
}

function isGone(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 2 || code === 3
}

/** What granting or refreshing a project did. */
export interface GrantOutcome {
  readonly record: ProjectRecord
  /** Paths that could not be changed, with why. */
  readonly failed: readonly string[]
  readonly scan: ProjectScan
}

/**
 * Grant a project to the sandbox (first time, or again where the group or the person changed): the folder's own
 * entries and label, then each protected path's. With a record of an earlier grant under other SIDs, its entries that
 * the new grant does not keep are taken off after the new ones are on, never before: in a folder outside the
 * person's profile, what a sandbox account made belongs to it, and the person may change its permissions only through
 * the entry this grant gives them (measured on the test machine: taking that entry off first left the person unable
 * to give such a file its new entries).
 */
export async function grantProject(backend: AclBackend, { folder, real, ids, earlier, now = Date.now(), scan = (path: string) => scanProject(path) }: { folder: string; real: string; ids: AccessIds; earlier?: ProjectRecord | undefined; now?: number; scan?: (path: string) => Promise<ProjectScan> }): Promise<GrantOutcome> {
  const wanted = projectAces(ids)
  const root = await addToPath(backend, real, wanted, projectLabel())
  // What the earlier grant added that this one asks for too stays Fieldbook's (the person's entry, OWNER RIGHTS', and
  // the label, when only the group changed); the rest of it goes once the new grant is on.
  const earlierRoot = earlier?.root ?? []
  const keptRoot = earlierRoot.filter((text) => wanted.some((entry) => sameAce(entry, parseAce(text))))
  const label = root.labelSet ? { set: projectLabel().raw, before: root.labelBefore } : earlier?.label
  const changed = earlier !== undefined && !sameIds(earlier.ids, ids)
  const base: ProjectRecord = {
    folder,
    real,
    ids,
    root: unique([...keptRoot, ...root.added]),
    label,
    protected: changed ? [] : (earlier?.protected ?? []),
    grantedAt: changed ? now : (earlier?.grantedAt ?? now),
    refreshedAt: now,
  }
  const outcome = await refreshProject(backend, base, { now, scan })
  if (!changed) return outcome
  const failed = [...outcome.failed]
  for (const entry of earlier.protected) {
    try {
      await removeFromPath(backend, entry.path, entry.added.filter((text) => !text.endsWith(`;${ids.groupSid})`)), [earlier.ids.groupSid].filter((sid) => sid !== ids.groupSid))
    } catch (error) {
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    await removeFromPath(backend, real, earlierRoot.filter((text) => !keptRoot.includes(text)))
  } catch (error) {
    failed.push(`${real}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { ...outcome, failed }
}

/**
 * Before a turn: look through the project again, and deny the group what it must not change on each protected path
 * (new ones, and those whose entries are gone); drop paths no longer there from the record.
 */
export async function refreshProject(backend: AclBackend, record: ProjectRecord, { now = Date.now(), scan = (path: string) => scanProject(path) }: { now?: number; scan?: (path: string) => Promise<ProjectScan> } = {}): Promise<GrantOutcome> {
  const found = await scan(record.real)
  const failed: string[] = found.unreadable.map((line) => `could not look in ${line}`)
  if (found.partial) failed.push(`${record.real} has more than ${MAX_SCANNED_FOLDERS} folders: those past them were not looked through`)
  const before = new Map(record.protected.map((entry) => [entry.path.toLowerCase(), entry]))
  const paths: PathRecord[] = []
  for (const entry of found.paths) {
    const earlier = before.get(entry.path.toLowerCase())
    try {
      const { added } = await addToPath(backend, entry.path, protectedAces(entry, record.ids.groupSid))
      paths.push({ path: entry.path, added: unique([...(earlier?.added ?? []), ...added]) })
    } catch (error) {
      if (earlier !== undefined) paths.push(earlier)
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { record: { ...record, protected: paths, refreshedAt: now }, failed, scan: found }
}

/**
 * Give the person what a sandbox account made in a folder: its ownership. What a command made belongs to the account,
 * and where the folder is outside the person's profile, the person may change its permissions only through the entry
 * Fieldbook's grant gives them: so before that entry goes, the person becomes the owner (WRITE_OWNER, which that entry
 * holds, lets them). Links are neither followed nor changed. @returns how many changed hands, and what could not.
 */
export async function returnOwnership(backend: AclBackend, folder: string, owners: readonly string[], personSid: string, { fs = nodeScanFs, join = win32.join }: { fs?: ScanFs; join?: (...parts: string[]) => string } = {}): Promise<{ readonly changed: number; readonly failed: readonly string[] }> {
  const failed: string[] = []
  if (backend.owner === undefined || backend.setOwner === undefined || owners.length === 0) return { changed: 0, failed }
  const theirs = new Set(owners.map(normalSid))
  let changed = 0
  const give = async (path: string): Promise<void> => {
    try {
      if (!theirs.has(normalSid(await (backend.owner as (path: string) => Promise<string>)(path)))) return
      await (backend.setOwner as (path: string, sid: string) => Promise<void>)(path, personSid)
      changed += 1
    } catch (error) {
      if (failed.length < 20) failed.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  await give(folder)
  const queue = [folder]
  for (let folders = 0; queue.length > 0 && folders < MAX_SCANNED_FOLDERS; folders += 1) {
    const next = queue.shift() as string
    let entries: Awaited<ReturnType<ScanFs['readdir']>>
    try {
      entries = await fs.readdir(next)
    } catch (error) {
      if (failed.length < 20) failed.push(`${next}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    for (const entry of entries) {
      if (entry.link) continue
      const path = join(next, entry.name)
      await give(path)
      if (entry.directory) queue.push(path)
    }
  }
  return { changed, failed }
}

/**
 * Take back what Fieldbook added to a project: its protected paths' entries, then the folder's own entries and label.
 * `groupSids`: every group SID Fieldbook's grants ever named (an earlier setup's too), whose entries on the protected
 * paths go whatever the record says. With `owners` (the sandbox accounts' SIDs), what they own there is the person's
 * first (returnOwnership). @returns what could not be taken back.
 */
export async function removeProjectAccess(backend: AclBackend, record: ProjectRecord, groupSids: readonly string[] = [record.ids.groupSid], owners: readonly string[] = []): Promise<string[]> {
  const failed: string[] = []
  if (owners.length > 0) failed.push(...(await returnOwnership(backend, record.real, owners, record.ids.personSid)).failed)
  for (const entry of record.protected) {
    try {
      await removeFromPath(backend, entry.path, entry.added, groupSids)
    } catch (error) {
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    await removeFromPath(backend, record.real, record.root, [], record.label)
  } catch (error) {
    failed.push(`${record.real}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return failed
}

function sameIds(a: AccessIds, b: AccessIds): boolean {
  return a.groupSid === b.groupSid && a.projectSid === b.projectSid && a.personSid === b.personSid
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)]
}

// ---------------------------------------------------------------------------------------------------------------------
// Read grants: Fieldbook's own folders, and tool folders in the person's profile
// ---------------------------------------------------------------------------------------------------------------------

/**
 * What the group may read outside projects: each folder whole (RX, inherited), and on each folder on the way to it
 * inside the person's profile its attributes alone (not inherited, no listing), which Node's realpath looks at (W1:
 * it fails EPERM otherwise). Folders outside the profile need nothing: "Users" may read them.
 */
export function readPlan(home: string, folders: readonly string[], groupSid: string): { readonly path: string; readonly aces: readonly Ace[] }[] {
  const plan = new Map<string, { path: string; aces: Ace[] }>()
  const homeKey = trimmed(home).toLowerCase()
  for (const folder of folders) {
    const target = trimmed(folder)
    plan.set(target.toLowerCase(), { path: target, aces: [ace('A', INHERIT, RIGHTS.readExecute, groupSid)] })
    if (!target.toLowerCase().startsWith(`${homeKey}\\`)) continue
    const parts = target.slice(homeKey.length + 1).split('\\')
    let at = trimmed(home)
    for (const part of parts.slice(0, -1)) {
      at = win32.join(at, part)
      const key = at.toLowerCase()
      if (!plan.has(key)) plan.set(key, { path: at, aces: [ace('A', [], RIGHTS.readAttributes, groupSid)] })
    }
  }
  return [...plan.values()]
}

/** Grant reads (readPlan), adding to what was recorded. @returns the new record's reads, and what failed. */
export async function grantReads(backend: AclBackend, reads: readonly PathRecord[], plan: readonly { readonly path: string; readonly aces: readonly Ace[] }[]): Promise<{ readonly reads: PathRecord[]; readonly failed: string[] }> {
  const byPath = new Map(reads.map((entry) => [entry.path.toLowerCase(), entry]))
  const failed: string[] = []
  for (const step of plan) {
    try {
      const { added } = await addToPath(backend, step.path, step.aces)
      const earlier = byPath.get(step.path.toLowerCase())
      byPath.set(step.path.toLowerCase(), { path: step.path, added: unique([...(earlier?.added ?? []), ...added]) })
    } catch (error) {
      failed.push(`${step.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { reads: [...byPath.values()], failed }
}

/** Take back read grants. @returns what could not be. */
export async function removeReads(backend: AclBackend, reads: readonly PathRecord[], groupSids: readonly string[]): Promise<string[]> {
  const failed: string[] = []
  for (const entry of reads) {
    try {
      // Only the entries Fieldbook added, and its group's: the attributes entries on the person's own folders are
      // matched by SID, never everything on those folders.
      await removeFromPath(backend, entry.path, entry.added, groupSids)
    } catch (error) {
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return failed
}

/**
 * Tool folders the commands cannot use (D8): the folders on the person's PATH inside their profile (where the sandbox
 * accounts cannot read), but for Fieldbook's own and Windows' app aliases (WindowsApps: links to Store apps, which no
 * other account can start whatever its rights). Each is given as the folder to grant: a tool manager's whole folder
 * where its PATH entry holds only shims or links into it (scoop, cargo with rustup, nvm-windows, pyenv-win, volta),
 * else the PATH entry itself. Doctor lists them; a grant is made only for a folder the person chooses
 * (toolFolderPlan), never on its own: it lets every command read what is in it.
 */
export function profileToolFolders(pathVariable: string, home: string, exclude: readonly string[] = []): { readonly entry: string; readonly grant: readonly string[] }[] {
  const homeKey = trimmed(home).toLowerCase()
  const excluded = exclude.map((folder) => trimmed(folder).toLowerCase())
  const seen = new Set<string>()
  const found: { entry: string; grant: string[] }[] = []
  for (const raw of pathVariable.split(';')) {
    const entry = trimmed(raw.trim().replace(/^"(.*)"$/, '$1'))
    const key = entry.toLowerCase()
    if (entry === '' || !win32.isAbsolute(entry) || !key.startsWith(`${homeKey}\\`) || seen.has(key)) continue
    seen.add(key)
    if (excluded.some((folder) => key === folder || key.startsWith(`${folder}\\`))) continue
    if (/\\appdata\\local\\microsoft\\windowsapps$/.test(key)) continue
    found.push({ entry, grant: toolRoots(entry, home) })
  }
  return found
}

/** The folders to grant for a PATH entry in the profile. */
function toolRoots(entry: string, home: string): string[] {
  const rest = entry.slice(trimmed(home).length + 1)
  const lower = rest.toLowerCase()
  const at = (...parts: string[]): string => win32.join(trimmed(home), ...parts)
  if (lower === 'scoop\\shims' || lower.startsWith('scoop\\')) return [at('scoop')]
  if (lower === '.cargo\\bin') return [at('.cargo'), at('.rustup')]
  if (lower.startsWith('appdata\\roaming\\nvm')) return [at('AppData', 'Roaming', 'nvm')]
  if (lower.startsWith('.pyenv\\')) return [at('.pyenv')]
  if (lower.startsWith('appdata\\local\\volta\\') || lower.startsWith('appdata\\local\\volta')) return [at('AppData', 'Local', 'Volta')]
  return [entry]
}

function trimmed(path: string): string {
  return path.replace(/(?<=.{3})\\+$/, '')
}

/** Whether a path exists as a folder, not through a link (for doctor's list). */
export async function isPlainFolder(path: string): Promise<boolean> {
  try {
    const found = await lstat(path)
    return found.isDirectory() && !found.isSymbolicLink()
  } catch {
    return false
  }
}
