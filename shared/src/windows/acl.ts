// The Windows sandbox's permissions on a project (WINDOWS-W1 §2.3 and §3, D3): what is added to a folder's security so
// that the agent's commands, which run as a sandbox account with a write-restricted token at Low integrity
// (shared/windows/fieldbook-sandbox.mjs), may write in it, and not in what other programs run code from.
//
// On the project's own folder, each inheritable (OI)(CI), so that Windows carries it to everything in it:
// - Modify for the sandbox accounts' group (WINDOWS_SANDBOX_GROUP), never for an account: the account's own access
//   check. A grant to an account would let every project's commands write in every project (its SID is one of the
//   restricted token's);
// - Modify for the project's own SID (projectWriteSid, of the folder and its generation), which only the tokens of
//   that folder's commands carry: the restricted token's second check. So a command writes only in its own session's
//   folder. A file or folder moved out of the project keeps the entries it inherited there, this one's and the Low
//   label's (measured on Server 2019: a command of the folder's then wrote it by its path, and through a hard link, a
//   junction or a symbolic link back into the project, F-R3-SEC3-1). So the folder gets a new generation, a new SID,
//   when something is moved out of it (its watch tells a move out from a delete; project-access.ts says when, and how
//   long what was moved out stays writable meanwhile), the
//   old SID's entry taken off in the same write as the new one's is added (grantProject, writeRoot): Windows works out
//   again what everything in the folder inherits, and what was moved out keeps only an SID that no command started
//   since carries. Where a command of the old generation still runs, its SID's entry is kept on the folder (held:
//   ProjectRecord.held, recorded before that write) so that the command keeps working there, and taken off once no
//   command of it runs (refreshProject's `release`, which looks for hard links first as any write that carries entries
//   down); until then what was moved out stays writable through that command (by it, and by later commands that change
//   what it runs or reloads: project-access.ts says so in full). At a new generation, each thing in the folder is
//   looked at too (settleObjects: its owner, DACL and label in one read): what a command made that has entries of its
//   own inherits only, and what another owner's own entries would pass a write in (as below) is rewritten as the
//   folder is, and put back at Forget;
// - READ_CONTROL alone for OWNER RIGHTS (S-1-3-4): what a sandbox account makes there belongs to it, and an owner may
//   otherwise always change its file's permissions (measured in W1: it gave itself access back after its grant went);
// - READ_CONTROL, WRITE_DAC and WRITE_OWNER for the person: what OWNER RIGHTS takes from every owner, the person
//   included, given back to the person by name, so that they (and Fieldbook, as them) can still change the permissions
//   of their own files, take back these entries, and set the label below;
// - an explicit Low mandatory label, no-write-up: Low programs may write only what is labelled Low, so this is what lets
//   the commands write here at all (they are refused everything else of the account's, whoever the DACL lets write).
//   Set through the API: Windows carries an inheritable label to what is in the folder as it does a DACL (icacls does
//   not, on what exists already);
// - WRITE_DAC and WRITE_OWNER denied to the group, inherited: nothing Fieldbook grants gives them, but a folder above
//   may (Everyone: Full, as on drives formatted elsewhere or C:\tools-style folders; Everyone is one of the restricted
//   token's SIDs), and with them a command could rewrite a protected path's permissions;
// - DELETE and FILE_DELETE_CHILD denied to the group on the folder itself (not inherited): commands cannot move the
//   project, nor remove or rename what is at its top through the folder's own FILE_DELETE_CHILD (which a parent's
//   Everyone: Full would give, and which lets a child go whatever the child's own entries say).
// Where an entry the folder has (inherited, or its own) would pass a write to another project's commands, the folder's
// DACL is rewritten in the same write (rewrittenRoot). The restricted check passes for an entry naming any of the
// token's restricting SIDs, and a command cannot do without the account's or Everyone (fieldbook-sandbox.mjs). Measured
// on Server 2019: T2, a project in a folder made at the top of C: inherits CREATOR OWNER: Full from it, so what a
// command makes there gets an entry for the sandbox account that made it, and a command of another project wrote it
// (an inheritable OWNER RIGHTS write does the same: what a command makes is its account's, measured too);
// T3, under a folder that gives Everyone a write, a command of another project wrote what is in the project. Rewritten,
// it is protected (nothing carried down from above any more), what it inherited kept as its own, but CREATOR OWNER's
// and OWNER RIGHTS' writes become the same entry for the person, Everyone's writes Authenticated Users' (every
// signed-in account keeps them, the restricted check not), and the sandbox accounts' entries go, as do those of a
// project it is in (so that project's commands no longer write in this one); Windows then works out again what
// everything in it inherits, so what a command made before loses its account's entry. What the DACL was is recorded
// before it is written (rootBefore), and put back at Forget and uninstall (inheriting again): onto the folder it rewrote alone
// (rootIdentity), and only while it is still as Fieldbook wrote it (rootWritten); one the person changed since keeps
// their changes, Fieldbook's entries alone taken off. Entries of that kind set inside the project (the person's own,
// an archive's) are rewritten at the folder's next generation (settleObjects), not at each session.
//
// On each `.git` at any depth (a folder, or a file in a worktree or submodule), and on each of the names at the top that
// other programs run what is in (the Linux list, PROTECTED_IN_PROJECTS, and VS Code's workspace files there): the
// writes denied to the group with the exact mask PROTECTED (W1: icacls' (W) deny includes SYNCHRONIZE and READ_CONTROL
// and so stops git from even reading HEAD), WRITE_DAC and WRITE_OWNER with them. Inheritable on a folder. And DELETE
// and FILE_DELETE_CHILD denied to the group on each folder on the way from the project to a `.git` (W1's gap: a command
// renamed the folder holding one, and could put a new folder of its own making in its place; and a folder's
// FILE_DELETE_CHILD would let its `.git` be renamed). Windows' permissions cannot refuse a name that is not there yet,
// so a `.git` made later is covered from the next refresh on (before each turn: WindowsProjectAccess).
//
// Each file in the project that is a hard link (a file with more than one name: pnpm's node_modules link into its
// store, outside the project) is protected before anything is carried down to it (SEC3, measured: the grant's
// inherited entries and Low label landed on the one file, which is the store's too, and a command then changed the
// store's copy through the project's name): its DACL protected (P: nothing is ever carried down to it), its entries as
// they were kept as its own (but any of Fieldbook's: a file moved out of a granted folder and linked back has that
// folder's entries, inherited, which would otherwise outlive its generation), writes, WRITE_DAC and WRITE_OWNER denied
// to the group and reads given to it, and an explicit Medium label (so the project's Low label does not apply: a
// command can neither change nor delete it, by any name). What it was is recorded (LinkedRecord: with its identity
// and its other names); at Forget, once the folder's own entries are taken back, it is put back through another of its
// names where it still has one (what it inherits is then worked out from its own folder, as before), unless another
// granted project still links it. Where no other name can be told to be that file still (a build or an install
// replaced them: seen on Server 2019 after a reinstall of node_modules broke three of its hard-link pairs) and its name
// here cannot be written safely, it is left as protected (readable by commands, not changeable), said, and recorded
// (restoreLinked: 'kept'); the guide says how to put it back. Links are looked for before every write that carries
// entries down: a first grant, a grant again, a refresh that writes the folder's entries or a folder's in it (a new
// .git), and Forget. And between
// that look and the folder's own write, and just after it, the folders changed since (by their modification times)
// are looked at again (relookLinked), so that a link made meanwhile (the person's own pnpm install) is kept from
// commands too. Not seen that way: a hard link the person makes from outside the project to a file already in it
// (its folder in the project does not change), between one look and the next; the harm is the project's own file,
// which the folder's commands may change anyway, written through its outside name. A look that is not whole keeps
// the folder's commands waiting.
//
// What is added is recorded (AccessRecord), so that it can all be taken back (removeProjectAccess): at uninstall, when
// the person forgets the folder, and when setup's group was made anew (its SID changes, so the grants are made again).
//
// The decisions here are made on SDDL text (parseSddl, mergeAces, removeAces): Windows reads and writes it
// (acl-native.ts), and tests can check it on any system.
import { existsSync } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import { win32 } from 'node:path'
import { findLinkedFiles } from '../linked-files.ts'
import type { LinkedFiles, LinkFs } from '../linked-files.ts'
import { PROTECTED_IN_PROJECTS } from '../sandbox-runner.ts'
import { isProjectSid } from './runner.ts'

/** Access rights (winnt.h), as Windows' SDDL writes them. */
export const RIGHTS = {
  /** FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE: what icacls calls (M). */
  modify: 0x1301bf,
  /** FILE_GENERIC_READ | FILE_GENERIC_EXECUTE: (RX). */
  readExecute: 0x1200a9,
  /** WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteChild: no write of any kind, reads kept. */
  denyWrite: 0x10156,
  /** denyWrite, WRITE_DAC and WRITE_OWNER: what a protected path denies the group. */
  protectedPath: 0xd0156,
  /** WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, WRITE_DAC, WRITE_OWNER: a hard-linked file's (not DELETE). */
  linkedFile: 0xc0116,
  delete: 0x10000,
  /** DELETE and FILE_DELETE_CHILD: the folder cannot be moved, nor what is in it removed through it. */
  deleteAndChild: 0x10040,
  deleteChild: 0x40,
  readControl: 0x20000,
  writeDac: 0x40000,
  writeOwner: 0x80000,
  /**
   * FILE_READ_ATTRIBUTES and SYNCHRONIZE: what the group has on each folder on the way to Fieldbook's Node in the
   * profile (readPlan). Not FILE_READ_ATTRIBUTES alone: where Windows has no GetFileInformationByName (before Windows 11
   * 24H2 and Server 2025), Node's lstat opens the folder with CreateFileW, which asks for SYNCHRONIZE as well (measured
   * on Server 2019, build 17763: refused with the attributes alone, EPERM). SYNCHRONIZE only lets a handle be waited on.
   */
  folderOnTheWay: 0x100080,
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

/**
 * A DACL written exactly, its auto-inherited flag (AI) kept: NtSetSecurityObject sets it only where the descriptor
 * also asks for it (SE_DACL_AUTO_INHERIT_REQ, SDDL's AR), and otherwise clears it (measured on CI's Windows: an exact
 * write of D:PAI left D:P). The person's folders keep the flags they had.
 */
function keepingAutoInherited<T extends { readonly dacl?: string | undefined }>(change: T): T {
  const dacl = change.dacl?.replace(/^D:([A-Z]*)(?=\(|$)/, (whole, flags: string) => (flags.includes('AI') && !flags.includes('AR') ? `D:${flags.replace('AI', 'ARAI')}` : whole))
  return { ...change, dacl }
}

/**
 * Whether adding or taking off these entries changes only the object itself: none is carried down (no OI or CI), so
 * what is in a folder inherits the same either way, and the change may be written exactly (writeExact).
 */
export function isFlatChange(entries: readonly Ace[]): boolean {
  return entries.length > 0 && entries.every((entry) => entry.type !== 'ML' && !entry.flags.includes('OI') && !entry.flags.includes('CI'))
}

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
    ace('D', INHERIT, RIGHTS.writeDac | RIGHTS.writeOwner, ids.groupSid),
    ace('D', [], RIGHTS.deleteAndChild, ids.groupSid),
  ]
}

/** The label on the project's own folder: Low, no write up, inherited by what is in it. */
export function projectLabel(): Ace {
  return ace('ML', INHERIT, 1, LOW_LABEL_SID)
}

/** A path in a project that commands must not change, or must not move. */
export interface ProtectedPath {
  readonly path: string
  readonly kind: 'git' | 'top' | 'holder' | 'both'
  readonly directory: boolean
  /**
   * A link (a junction, a symbolic link) the person made, left at its protected name (project-access.ts, F-R7-ARRIVAL-1):
   * the deny is on the link itself, never carried to what it leads to, so that no command can change where it leads,
   * rename it or remove it. `identity`: the link's (volume:file ID), to tell it from another put at its name later.
   */
  readonly link?: true | undefined
  readonly identity?: string | undefined
}

/** The DACL entries for a protected path. */
export function protectedAces(entry: ProtectedPath, groupSid: string): Ace[] {
  // A link's deny is on the link alone (nothing in it to carry anything to).
  if (entry.link === true) return [ace('D', [], RIGHTS.protectedPath, groupSid)]
  if (entry.kind === 'holder') return [ace('D', [], RIGHTS.deleteAndChild, groupSid)]
  if (entry.kind === 'both') return [ace('D', [], RIGHTS.deleteAndChild, groupSid), ace('D', entry.directory ? INHERIT : [], RIGHTS.protectedPath, groupSid)]
  return [ace('D', entry.directory ? INHERIT : [], RIGHTS.protectedPath, groupSid)]
}

/** CREATOR OWNER: an inheritable entry for it gives whoever makes a file or folder below that entry, for its maker. */
export const CREATOR_OWNER_SID = 'S-1-3-0'

/** Everyone: one of the restricted token's SIDs (the command needs it, fieldbook-sandbox.mjs). */
export const EVERYONE_SID = 'S-1-1-0'

/** Authenticated Users: every signed-in account, never one of the restricted token's SIDs. */
export const AUTHENTICATED_USERS_SID = 'S-1-5-11'

/**
 * The rights that change something: write, append, extended attributes, delete a child, attributes, DELETE,
 * WRITE_DAC, WRITE_OWNER, MAXIMUM_ALLOWED, GENERIC_ALL and GENERIC_WRITE.
 */
const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x2000000 | 0x10000000 | 0x40000000

const ALLOW_TYPES = new Set(['A', 'OA', 'XA', 'ZA'])

/** Whether an entry allows a write of some kind (rights this cannot read are taken as one). */
export function allowsWrite(entry: Ace): boolean {
  return ALLOW_TYPES.has(entry.type) && (entry.mask === undefined || (entry.mask & WRITE_RIGHTS) !== 0)
}

function inheritable(entry: Ace): boolean {
  return entry.flags.includes('OI') || entry.flags.includes('CI')
}

/**
 * Whether an entry on a project's folder would let another project's command write there or in what is in it: the
 * restricted token's second check passes for any entry naming one of its SIDs (T2 and T3, measured on Server 2019).
 * CREATOR OWNER's, carried down (Windows' default at a drive's top, so on any folder made there, C:\dev): what a
 * command makes gets an entry for the sandbox account that made it, which every project's commands carry. Everyone's
 * writes. And any allow for a sandbox account itself.
 */
export function passesIntoProject(entry: Ace, accountSids: ReadonlySet<string>): boolean {
  if (accountSids.has(entry.sid)) return ALLOW_TYPES.has(entry.type)
  if (!allowsWrite(entry)) return false
  // OWNER RIGHTS', carried down: what a command makes belongs to its account, one of the token's SIDs (measured on
  // Server 2019: under an inheritable OWNER RIGHTS: Modify, another project's command wrote a command's file).
  if (entry.sid === CREATOR_OWNER_SID || entry.sid === OWNER_RIGHTS_SID) return inheritable(entry)
  return entry.sid === EVERYONE_SID
}

/** The SID an entry that passes in (passesIntoProject) is given instead; `undefined` for one that goes. */
function insteadOf(entry: Ace, personSid: string, accounts: ReadonlySet<string>): string | undefined {
  if (accounts.has(entry.sid)) return undefined
  if (!allowsWrite(entry)) return entry.sid
  if ((entry.sid === CREATOR_OWNER_SID || entry.sid === OWNER_RIGHTS_SID) && inheritable(entry)) return personSid
  if (entry.sid === EVERYONE_SID) return AUTHENTICATED_USERS_SID
  return entry.sid
}

/** An entry's text without the inherited flag (an explicit copy of it), and with another SID where one is given. */
function copiedAs(entry: Ace, sid: string): Ace {
  const inner = entry.raw.slice(1, -1)
  const fields = inner.split(';')
  const flags = (fields[1] ?? '').match(/../g) ?? []
  fields[1] = flags.filter((flag) => flag.toUpperCase() !== 'ID').join('')
  if (sid !== entry.sid) fields[5] = sid
  return parseAce(`(${fields.join(';')})`)
}

/**
 * A project's folder's DACL rewritten so that nothing from above it passes a write to another project's commands,
 * where something would (passesIntoProject); `undefined` where nothing would (the DACL is then left inheriting as it
 * did). Protected (P: nothing carried down to it from its own folder any more), each entry it inherited kept as its
 * own, but: CREATOR OWNER's that allow a write become the same entry for the person (who then owns, in effect, what is
 * made there, as they would have themselves); Everyone's that allow a write become Authenticated Users' (so the person
 * and every other account keep them, but not the restricted check); and the sandbox accounts' entries go, and those
 * it inherits from a project it is in (its group's and any project SID's: the outer project's, whose next generation
 * would not reach them here, and which are not this one's to keep). Denies first, then allows, each in the order they
 * were.
 */
export function rewrittenRoot(dacl: Acl, { personSid, accountSids, groupSids = [] }: { readonly personSid: string; readonly accountSids: readonly string[]; readonly groupSids?: readonly string[] }): Acl | undefined {
  const accounts = new Set(accountSids.map(normalSid))
  if (!dacl.aces.some((entry) => passesIntoProject(entry, accounts))) return undefined
  const groups = new Set(groupSids.map(normalSid))
  const denies: Ace[] = []
  const allows: Ace[] = []
  for (const entry of dacl.aces) {
    if (accounts.has(entry.sid)) continue
    if (!isExplicit(entry) && (groups.has(entry.sid) || isProjectSid(entry.sid))) continue
    const sid = ALLOW_TYPES.has(entry.type) ? (insteadOf(entry, personSid, accounts) ?? entry.sid) : entry.sid
    const copy = isExplicit(entry) && sid === entry.sid ? entry : copiedAs(entry, sid)
    ;(ALLOW_TYPES.has(entry.type) ? allows : denies).push(copy)
  }
  return { flags: `P${dacl.flags.includes('AI') ? 'AI' : ''}`, aces: [...denies, ...allows] }
}

/** How a project's folder is rewritten where something passes in (rewrittenRoot), and what of its DACL is Fieldbook's. */
export interface RootRewrite {
  readonly personSid: string
  readonly accountSids: readonly string[]
  /** Fieldbook's groups: what the folder inherits of theirs (from a project it is in) is not kept. */
  readonly groupSids?: readonly string[]
  /** Fieldbook's own entries on the folder: never part of what it was. */
  readonly ours: (entry: Ace) => boolean
  /** What the folder's DACL was before Fieldbook first rewrote it, where the record says (kept, never worked out again). */
  readonly before?: string | undefined
}

/** A folder's DACL as it was, Fieldbook's own entries taken out: what Forget and uninstall put back. */
function rootAsItWas(dacl: Acl, ours: (entry: Ace) => boolean): string {
  return aclText('D', removeAces(dacl, ours).acl)
}

/** The entries on a project's folder that are Fieldbook's: those it recorded adding, and any of its groups' or a project SID's. */
export function oursOnRoot(root: readonly string[], groupSids: readonly string[]): (entry: Ace) => boolean {
  const added = root.map(parseAce)
  const groups = new Set(groupSids.map(normalSid))
  return (entry) => added.some((one) => sameAce(one, entry)) || groups.has(entry.sid) || isProjectSid(entry.sid)
}

/**
 * Write the project's own folder: `drop` taken off (SDDL, compared as grants: what an earlier grant of the folder added
 * that this one does not want, an earlier project SID's entry) and `wanted` added, in one write, which Windows carries
 * to everything in the folder (so what is in it inherits from the folder as it now is, once), with the label.
 * @returns the entries added and taken off (SDDL), and the label it had before, where one was set.
 */
export async function writeRoot(backend: AclBackend, real: string, { wanted, drop = [], label, before, rewrite }: { readonly wanted: readonly Ace[]; readonly drop?: readonly string[]; readonly label?: Ace | undefined; readonly before?: (() => Promise<void>) | undefined; readonly rewrite?: RootRewrite | undefined }): Promise<{ readonly added: readonly string[]; readonly removed: readonly string[]; readonly labelBefore: string | undefined; readonly labelSet: boolean; readonly rootBefore: string | undefined; readonly written: string | undefined; readonly identity: string | undefined }> {
  return withTarget(backend, real, { root: real }, async (target) => {
    const identity = target.identity?.()
    const now = parseSddl(await target.read())
    if (now.dacl === null) throw new Error(`${real} has no access control list (anyone may do anything there): Fieldbook leaves it as it is`)
    // Where something from above would pass a write to another project's commands, the folder's DACL is rewritten
    // first (rewrittenRoot), and what it was kept to put back.
    const rewritten = rewrite === undefined ? undefined : rewrittenRoot(now.dacl, rewrite)
    const rootBefore = rewritten === undefined || rewrite === undefined ? undefined : (rewrite.before ?? rootAsItWas(now.dacl, rewrite.ours))
    const dropped = drop.map(parseAce)
    // Never an entry this grant wants too (it would only be added back).
    const taken = removeAces(rewritten ?? now.dacl, (entry) => dropped.some((one) => sameAce(one, entry)) && !wanted.some((one) => sameAce(one, entry)))
    const merged = mergeAces(taken.acl, wanted)
    const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
    const labelSet = label !== undefined && (explicitLabel === undefined || !sameAce(explicitLabel, label))
    if (rewritten === undefined && merged.added.length === 0 && taken.removed.length === 0 && !labelSet) return { added: [], removed: [], labelBefore: undefined, labelSet: false, rootBefore: undefined, written: undefined, identity }
    await before?.()
    const changed = rewritten !== undefined || merged.added.length > 0 || taken.removed.length > 0
    const written = changed ? aclText('D', merged.acl) : undefined
    await target.write({ dacl: written, label: labelSet && label !== undefined ? `S:${label.raw}` : undefined })
    return { added: merged.added.map((entry) => entry.raw), removed: taken.removed.map((entry) => entry.raw), labelBefore: labelSet ? explicitLabel?.raw : undefined, labelSet, rootBefore, written, identity }
  })
}

/** What Fieldbook rewrote of one thing in a project (settleObjects), to put back. */
export interface InnerRecord {
  readonly path: string
  /** Its identity (volume and file ID), where the backend can tell: put back onto that object alone. */
  readonly identity?: string | undefined
  /** Its DACL before (SDDL `D:…`). */
  readonly before: string
  /** Its DACL as Fieldbook wrote it: put back only while it is still this. */
  readonly written: string
}

/** How long settleObjects works on at most before it lets the event loop go (its reads are on this thread). */
const SETTLE_YIELD_MS = 20

/** The most things in one project whose own entries Fieldbook rewrites and records (above it, the folder waits). */
export const MAX_INNER_RECORDS = 1000

/** What settleObjects did. */
export interface SettleOutcome {
  readonly inner: InnerRecord[]
  readonly failed: string[]
  readonly notes: string[]
}

/**
 * Whether two DACLs say the same of their own: their flags' protection, and the same explicit entries in the same order
 * (what is inherited is worked out from the folder above, and is not what Fieldbook wrote).
 */
function sameDacl(a: string, b: string): boolean {
  const [one, two] = [parseSddl(a).dacl, parseSddl(b).dacl]
  if (one === null || two === null) return one === two
  const [mine, theirs] = [one.aces.filter(isExplicit), two.aces.filter(isExplicit)]
  return one.flags.includes('P') === two.flags.includes('P') && mine.length === theirs.length && mine.every((entry, at) => sameAce(entry, theirs[at] as Ace))
}

/**
 * At a new generation, after the folder's write (which Windows carries to everything in it): each thing in the
 * project (`objects`, full paths, links not among them) looked at for entries of its own that would keep it writable by
 * other projects' commands, or once moved out by this one's whatever its generation:
 * - one a sandbox account owns (a command made it), with entries of its own or a protected DACL, inherits only from
 *   now on (its own entries go, but Fieldbook's group's denies: a `.git` a command made keeps its deny). Commands cannot give
 *   what they make a DACL of its own (measured on Server 2019: refused at creation and after), so this is for what
 *   came some other way;
 * - one anyone else owns (the person: an archive unpacked, a folder they protected) whose own entries pass a write in
 *   as rewrittenRoot says (CREATOR OWNER's or OWNER RIGHTS' carried down, Everyone's, a sandbox account's) has those
 *   entries rewritten the same way. What each was is recorded (InnerRecord, through `record`, kept before anything is
 *   written: a pass cut short leaves nothing of the person's changed and unrecorded) to put back at Forget; above
 *   MAX_INNER_RECORDS in all, none of those is rewritten (it is said: tooManyInnerMessage), and the folder's commands
 *   still run: keeping them from running would not keep other folders' commands from writing those things.
 * Two passes: one reads every owner and DACL, then (once what will be rewritten is recorded) one writes, each thing
 * only while it is still as read. Hard-linked files (`skip`, protected by Fieldbook) and every other recorded project
 * (`otherRoots`, nested in this one: its own new generation looks after what is in it) are passed over. Each pass opens
 * through one walk (each folder once).
 */
export async function settleObjects(backend: AclBackend, real: string, objects: readonly string[], { accountSids, personSid, groupSids, skip, otherRoots = [], earlier = [], record, now = Date.now }: { readonly accountSids: readonly string[]; readonly personSid: string; readonly groupSids: readonly string[]; readonly skip: ReadonlySet<string>; readonly otherRoots?: readonly string[]; readonly earlier?: readonly InnerRecord[]; readonly record?: ((inner: InnerRecord[]) => Promise<void>) | undefined; readonly now?: () => number }): Promise<SettleOutcome> {
  const accounts = new Set(accountSids.map(normalSid))
  const groups = new Set(groupSids.map(normalSid))
  const others = otherRoots.filter((root) => root.toLowerCase() !== real.toLowerCase())
  const started = now()
  const failed: string[] = []
  const inner = new Map(earlier.map((entry) => [entry.path.toLowerCase(), entry]))
  // What the first pass found to write: each thing's DACL as read, and as it is to be.
  const planned: { path: string; read: string; write: string; reset: boolean }[] = []
  let looked = 0
  const each = async (body: (open: (path: string) => Promise<AclTarget>) => Promise<void>): Promise<void> => {
    if (backend.walk !== undefined) await backend.walk(real, body)
    else await body((path) => openIn(backend, path, real))
  }
  const passedOver = (path: string): boolean => skip.has(path.toLowerCase()) || insideAny(path, others)
  // The native backend opens and reads each thing on this thread (one call for its owner, DACL and label): the event
  // loop is let go about every SETTLE_YIELD_MS, so that a big project does not keep the supervisor from anything else.
  let yielded = performance.now()
  if (objects.length > 0) {
    await each(async (open) => {
      for (const path of objects) {
        if (passedOver(path)) continue
        if (performance.now() - yielded > SETTLE_YIELD_MS) {
          await new Promise((resolve) => setImmediate(resolve))
          yielded = performance.now()
        }
        try {
          const target = await open(path)
          try {
            looked += 1
            // One read of both where it goes; where it cannot (an owner that cannot be read), the two reads as before:
            // a thing with no DACL is then passed over without its owner read.
            const both = target.readWithOwner === undefined ? undefined : await target.readWithOwner().catch(() => undefined)
            const text = both?.security ?? (await target.read())
            const dacl = parseSddl(text).dacl
            if (dacl === null) continue
            const owner = both !== undefined ? normalSid(both.owner) : target.owner === undefined ? undefined : normalSid(await target.owner())
            const own = dacl.aces.filter(isExplicit)
            if (owner !== undefined && accounts.has(owner)) {
              // Fieldbook's group's denies alone (a `.git` a command made keeps its deny): an allow of its own for the
              // group would come before an inherited deny, so it goes too.
              const kept = own.filter((entry) => groups.has(entry.sid) && entry.type === 'D')
              if (!dacl.flags.includes('P') && kept.length === own.length) continue
              const flags = dacl.flags.replace('P', '')
              planned.push({ path, read: text, write: aclText('D', { flags: flags.includes('AI') ? flags : `${flags}AI`, aces: kept }), reset: true })
              continue
            }
            if (!own.some((entry) => passesIntoProject(entry, accounts))) continue
            const rewritten = own.flatMap((entry) => {
              if (!ALLOW_TYPES.has(entry.type)) return [entry]
              const sid = insteadOf(entry, personSid, accounts)
              return sid === undefined ? [] : [sid === entry.sid ? entry : copiedAs(entry, sid)]
            })
            // Under a protected path, an entry of its own that still lets a write (Everyone's become Authenticated
            // Users', which the commands' token holds in its first check) would come before the deny it inherits, and so
            // pass: the group's deny is given to it as its own, first (put back at Forget with the rest).
            const deny = groupSids[0] !== undefined && inProtectedPath(real, path) && rewritten.some((entry) => allowsWrite(entry) && normalSid(entry.sid) !== normalSid(personSid) && !groups.has(normalSid(entry.sid))) ? [ace('D', [], RIGHTS.protectedPath, groupSids[0])] : []
            const aces = [...deny, ...rewritten]
            const written = aclText('D', { flags: dacl.flags, aces })
            const recorded = inner.get(path.toLowerCase())
            inner.set(path.toLowerCase(), { path, identity: target.identity?.(), before: recorded?.before ?? aclText('D', { flags: dacl.flags, aces: own }), written })
            planned.push({ path, read: text, write: written, reset: false })
          } finally {
            target.close()
          }
        } catch (error) {
          if (isGone(error)) continue
          failed.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
  }
  // Too many of others' things to record: none of them is rewritten (what was recorded before stays recorded), and it
  // is said; what commands made is still set to inherit only (nothing of it is recorded), and commands still run.
  const tooMany = inner.size > MAX_INNER_RECORDS
  if (tooMany) failed.push(tooManyInnerMessage(real, planned.find((entry) => !entry.reset)?.path ?? ''))
  // Recorded before any of it is written.
  const rewrites = tooMany ? [] : planned.filter((entry) => !entry.reset)
  const writes = tooMany ? planned.filter((entry) => entry.reset) : planned
  if (rewrites.length > 0) await record?.([...inner.values()])
  let written = 0
  if (writes.length > 0) {
    await each(async (open) => {
      for (const entry of writes) {
        try {
          const target = await open(entry.path)
          try {
            // Changed since it was read: left (it is looked at again at the next generation).
            if (!sameDacl(await target.read(), entry.read)) continue
            await target.write({ dacl: entry.write })
            written += 1
          } finally {
            target.close()
          }
        } catch (error) {
          if (isGone(error)) continue
          failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
  }
  const reset = planned.filter((entry) => entry.reset).length
  const notes = [`looked at the owner and permissions of ${String(looked)} files and folders in ${String(now() - started)} ms (${String(reset)} made by commands set to inherit only, ${String(rewrites.length)} of others' rewritten, ${String(written)} written)`]
  return { inner: tooMany ? [...earlier] : [...inner.values()], failed, notes }
}

/**
 * What settleObjects says where a project has more than MAX_INNER_RECORDS things of others' whose own entries pass a
 * write in: they are left as they are (Fieldbook does not record that many), and the folder's commands still run.
 */
export function tooManyInnerMessage(real: string, example: string): string {
  return `${real} has more than ${String(MAX_INNER_RECORDS)} files or folders whose own permissions let others' commands write them (${example}, and others). Fieldbook does not change that many, so they stay as they are: the agent's commands of other folders can write them, and this folder's commands can write those of them moved out of it. The agent's commands still run here. Change those files' permissions (let them inherit from their folder), and Fieldbook looks at them again at the folder's next generation`
}

/** Whether a problem a grant said is tooManyInnerMessage's (which keeps no command from running). */
export function isTooManyInner(line: string): boolean {
  return line.includes(`more than ${String(MAX_INNER_RECORDS)} files or folders whose own permissions let others' commands write them`)
}

/** Put back what settleObjects rewrote, where each is the same object and still as written. @returns notes. */
export async function restoreInner(backend: AclBackend, real: string, inner: readonly InnerRecord[]): Promise<{ readonly failed: string[]; readonly notes: string[] }> {
  const failed: string[] = []
  const notes: string[] = []
  for (const entry of inner) {
    try {
      const target = await openIn(backend, entry.path, real)
      try {
        const identity = target.identity?.()
        if (entry.identity !== undefined && identity !== undefined && identity !== entry.identity) {
          notes.push(`${entry.path} is not the one whose permissions Fieldbook changed: left as it is`)
          continue
        }
        const text = await target.read()
        // Recorded and never written (a pass cut short): as it was already.
        if (sameDacl(text, entry.before)) continue
        if (!sameDacl(text, entry.written)) {
          notes.push(`${entry.path}'s permissions were changed since Fieldbook changed them: left as they are`)
          continue
        }
        await target.write({ dacl: entry.before })
      } finally {
        target.close()
      }
    } catch (error) {
      if (!isGone(error)) failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { failed, notes }
}

/** The DACL entry on a hard-linked file in a project: on that file alone. */
export function linkedFileAce(groupSid: string): Ace {
  return ace('D', [], RIGHTS.linkedFile, groupSid)
}

/** Whether a name at the top of a project is one other programs run what is in (any case: NTFS does not tell). */
export function isProtectedAtTop(name: string): boolean {
  return PROTECTED_IN_PROJECTS.some((protectedName) => sameNameOnWindows(protectedName, name)) || WORKSPACE_FILE.test(name)
}

/** Whether a path in a project is, or is in, one of its protected paths (a `.git` at any depth, or a protected name at its top). */
export function inProtectedPath(real: string, path: string): boolean {
  const lower = real.replace(/[\\/]+$/, '').toLowerCase()
  if (!path.toLowerCase().startsWith(`${lower}\\`)) return false
  const segments = path.slice(lower.length + 1).split(/[\\/]+/).filter((segment) => segment !== '')
  return segments.some((segment) => sameNameOnWindows(segment, '.git')) || (segments[0] !== undefined && isProtectedAtTop(segments[0]))
}

/**
 * Whether two names are one to Windows, for the ASCII names compared here (NTFS compares names upper-cased by its own
 * table): measured on GitHub's Windows runners (Server 2025), `.GIT` is `.git` there, but `.gıt` (dotless ı) and
 * `.huſky` (long ſ) are names of their own, which neither git nor Windows takes for `.git` or `.husky`; so JavaScript's
 * upper-casing, which would take them so, is not used.
 */
export function sameNameOnWindows(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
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
  /**
   * The links (junctions, symbolic links: what Node calls links) at a protected name: a `.git` at any depth, a protected
   * name at the top, or anything in a protected folder at the top. Not followed; project-access.ts decides on each
   * (F-R7-ARRIVAL-1). Directory: whether Node says it leads to a folder (a junction, a folder's link).
   */
  readonly links?: readonly ProtectedPath[]
}

/** How a scan reads folders: node:fs by default (tests give their own). */
export interface ScanFs {
  readdir(folder: string): Promise<{ readonly name: string; readonly directory: boolean; readonly link: boolean }[]>
  /** A folder's last modification time (a name made or removed in it changes it), where it can be told. */
  mtime?(folder: string): Promise<number>
}

/**
 * What a folder's entry is. On Windows, Node's directory listing calls every reparse point a link: a OneDrive
 * placeholder, a deduplicated file, an app alias as much as a symbolic link or a junction. Those it calls links are
 * looked at again (lstat, which says link only of a symbolic link or a junction), so that a synced project is not
 * passed over whole.
 */
export async function entryKind(entry: { isDirectory(): boolean; isSymbolicLink(): boolean }, lstatOf: () => Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>): Promise<{ readonly directory: boolean; readonly link: boolean }> {
  if (!entry.isSymbolicLink()) return { directory: entry.isDirectory(), link: false }
  try {
    const found = await lstatOf()
    return { directory: found.isDirectory() && !found.isSymbolicLink(), link: found.isSymbolicLink() }
  } catch {
    // Gone, or not to be read: a link as far as anything here goes (not followed, not protected).
    return { directory: false, link: true }
  }
}

const nodeScanFs: ScanFs = {
  async readdir(folder) {
    const entries: { name: string; directory: boolean; link: boolean }[] = []
    const dir = await opendir(folder, { bufferSize: 256 })
    for await (const entry of dir) entries.push({ name: entry.name, ...(await entryKind(entry, () => lstat(win32.join(folder, entry.name)))) })
    return entries
  },
  async mtime(folder) {
    return (await lstat(folder)).mtimeMs
  },
}

/** The hard-linked files of a project, on Windows: links (and other reparse points that are links) not followed. */
const nodeLinkFs: LinkFs = {
  async readdir(folder) {
    return nodeScanFs.readdir(folder)
  },
  async links(path) {
    return (await lstat(path)).nlink
  },
}

/** The hard-linked files in a project, as Windows names them. */
export function findProjectLinkedFiles(project: string): Promise<LinkedFiles> {
  return findLinkedFiles(project, { fs: nodeLinkFs, join: win32.join, limit: Number.POSITIVE_INFINITY })
}

/**
 * Look through a project for what commands must not change: each `.git` at any depth (not looked into), the protected
 * names at the top, and each folder on the way to a `.git`. Links (on Windows: symbolic links and junctions, which Node
 * reads as links) are neither followed nor protected: what they lead to is not the project's.
 * @param join - how paths are put together: win32's by default.
 */
export async function scanProject(project: string, { fs = nodeScanFs, join = win32.join, maxFolders = MAX_SCANNED_FOLDERS }: { fs?: ScanFs; join?: (...parts: string[]) => string; maxFolders?: number } = {}): Promise<ProjectScan> {
  const found = new Map<string, ProtectedPath>()
  const links: ProtectedPath[] = []
  const unreadable: string[] = []
  const queue: { folder: string; chain: readonly string[] }[] = [{ folder: project, chain: [] }]
  let folders = 0
  let partial = false
  const add = (entry: ProtectedPath): void => {
    const key = entry.path.toLowerCase()
    const there = found.get(key)
    // A path both on the way to a .git and protected for itself (.git in .git's place, or a protected folder holding a
    // repository): it gets both entries.
    if (there === undefined) found.set(key, entry)
    else if (there.kind !== entry.kind && there.kind !== 'both') found.set(key, { ...there, kind: 'both' })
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
      const path = join(next.folder, entry.name)
      if (entry.link) {
        if (linkAtProtectedName(project, path)) links.push({ path, kind: sameNameOnWindows(entry.name, '.git') ? 'git' : 'top', directory: entry.directory })
        continue
      }
      if (sameNameOnWindows(entry.name, '.git')) {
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
  return { paths: [...found.values()].sort((a, b) => a.path.localeCompare(b.path)), folders, partial, unreadable, links }
}

/**
 * Whether a link found at `path` in a project is at a protected name: a `.git` at any depth, a protected name at the
 * top, or anything in a protected folder at the top (where a command could only have made it in the moment before that
 * folder's deny). Any separator.
 */
export function linkAtProtectedName(project: string, path: string): boolean {
  const rest = path.slice(project.replace(/[\\/]+$/, '').length)
  const segments = rest.split(/[\\/]+/).filter((segment) => segment !== '')
  return segments.some((segment) => sameNameOnWindows(segment, '.git')) || (segments[0] !== undefined && isProtectedAtTop(segments[0]))
}

/**
 * One look through a project for both what it needs at a session's start: its hard-linked files (findLinkedFiles, as
 * findProjectLinkedFiles) and its protected paths (as scanProject finds them), each folder listed once. The protected
 * paths are worked out from the listings the hard-link walk reads (which also goes into each `.git`, where the scan does
 * not look); a folder it could not read is named in both.
 */
export async function lookThrough(project: string, { fs = nodeScanFs, join = win32.join, maxFolders = Number.POSITIVE_INFINITY, links = nodeLinkFs.links }: { fs?: ScanFs; join?: (...parts: string[]) => string; maxFolders?: number; links?: LinkFs['links'] } = {}): Promise<Look> {
  const found = new Map<string, ProtectedPath>()
  const protectedLinks: ProtectedPath[] = []
  // Every folder listed, with its modification time just before it was (relook), and every thing in the project that
  // is not a link (settleObjects).
  const mtimes = new Map<string, number | undefined>()
  const objects: string[] = []
  const unreadable: string[] = []
  let folders = 0
  let partial = false
  const separator = join('a', 'b').charAt(1)
  const add = (entry: ProtectedPath): void => {
    const key = entry.path.toLowerCase()
    const there = found.get(key)
    if (there === undefined) found.set(key, entry)
    else if (there.kind !== entry.kind && there.kind !== 'both') found.set(key, { ...there, kind: 'both' })
  }
  // The folders from the project's own down to this one, or `undefined` for one in a `.git` (not the scan's).
  const chainOf = (folder: string): string[] | undefined => {
    const parts = folder.length > project.length ? folder.slice(project.length + 1).split(separator) : []
    if (parts.some((part) => sameNameOnWindows(part, '.git'))) return undefined
    const chain = [project]
    for (const part of parts) chain.push(join(chain.at(-1) ?? project, part))
    return chain
  }
  const listed = (folder: string, entries: Awaited<ReturnType<ScanFs['readdir']>>): void => {
    const chain = chainOf(folder)
    if (chain === undefined) return
    if (folders >= maxFolders) {
      partial = true
      return
    }
    folders += 1
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.link) {
        if (linkAtProtectedName(project, path)) protectedLinks.push({ path, kind: sameNameOnWindows(entry.name, '.git') ? 'git' : 'top', directory: entry.directory })
        continue
      }
      if (sameNameOnWindows(entry.name, '.git')) {
        add({ path, kind: 'git', directory: entry.directory })
        for (const holder of chain) add({ path: holder, kind: 'holder', directory: true })
        continue
      }
      if (folder === project && isProtectedAtTop(entry.name)) add({ path, kind: 'top', directory: entry.directory })
    }
  }
  const tapped: LinkFs = {
    async readdir(folder) {
      try {
        mtimes.set(folder, await fs.mtime?.(folder).catch(() => undefined))
        const entries = await fs.readdir(folder)
        listed(folder, entries)
        for (const entry of entries) if (!entry.link) objects.push(join(folder, entry.name))
        return entries
      } catch (error) {
        if (unreadable.length < 20 && chainOf(folder) !== undefined) unreadable.push(`${folder}: ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    },
    links,
  }
  const linked = await findLinkedFiles(project, { fs: tapped, join, limit: Number.POSITIVE_INFINITY })
  found.delete(project.toLowerCase())
  return { scan: { paths: [...found.values()].sort((a, b) => a.path.localeCompare(b.path)), folders, partial: partial || linked.partial, unreadable, links: protectedLinks }, linked, mtimes, objects }
}

/** What one look through a project found (lookThrough). */
export interface Look {
  readonly scan: ProjectScan
  readonly linked: LinkedFiles
  /** Each folder listed, and its modification time just before (undefined where it could not be told). */
  readonly mtimes: ReadonlyMap<string, number | undefined>
  /** Each file and folder in the project, links not among them. */
  readonly objects: readonly string[]
}

/**
 * The hard-linked files in what changed since a look (E: the person's own `pnpm install` between the look and a write
 * that carries entries down): each folder looked at again whose modification time is not what it was (or could not
 * be told), its files' link counts read, and a folder new in it looked through whole. The times are then the new ones,
 * so that the next call finds only what changed since this one. Cheap where nothing changed: one lstat a folder.
 */
export async function relookLinked(mtimes: Map<string, number | undefined>, { fs = nodeScanFs, join = win32.join, links = nodeLinkFs.links }: { fs?: ScanFs; join?: (...parts: string[]) => string; links?: LinkFs['links'] } = {}): Promise<LinkedFiles> {
  const files: string[] = []
  const unreadable: string[] = []
  let partial = false
  for (const [folder, before] of [...mtimes]) {
    let now: number | undefined
    try {
      now = await fs.mtime?.(folder)
    } catch (error) {
      if (isGone(error)) {
        mtimes.delete(folder)
        continue
      }
    }
    if (now !== undefined && now === before) continue
    mtimes.set(folder, now)
    let entries: Awaited<ReturnType<ScanFs['readdir']>>
    try {
      entries = await fs.readdir(folder)
    } catch (error) {
      if (isGone(error)) continue
      partial = true
      if (unreadable.length < 20) unreadable.push(`${folder}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    for (const entry of entries) {
      if (entry.link) continue
      const path = join(folder, entry.name)
      if (entry.directory) {
        if (mtimes.has(path)) continue
        const deeper = await findLinkedFiles(path, { fs: { readdir: (each) => fs.readdir(each), links }, join, limit: Number.POSITIVE_INFINITY })
        files.push(...deeper.files)
        unreadable.push(...deeper.unreadable)
        partial ||= deeper.partial
        continue
      }
      try {
        const count = await links(path)
        if ((typeof count === 'number' ? count : count.links) > 1) files.push(path)
      } catch (error) {
        if (!isGone(error)) {
          partial = true
          if (unreadable.length < 20) unreadable.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  return { files, count: files.length, partial, unreadable: unreadable.slice(0, 20) }
}

/**
 * The look of one session's start in one project (lookThrough), shared: what a grant and its refresh ask of the
 * project's own folder (its hard-linked files, then its protected paths) comes from one walk. A folder in it (a new
 * `.git`'s, before its entry is written) is looked through on its own.
 */
export function oneLook(project: string, look: (folder: string) => Promise<Look> = (folder) => lookThrough(folder), again: (mtimes: Map<string, number | undefined>) => Promise<LinkedFiles> = (mtimes) => relookLinked(mtimes)): { readonly scan: (folder: string) => Promise<ProjectScan>; readonly linked: (folder: string) => Promise<LinkedFiles>; readonly relook: () => Promise<LinkedFiles>; readonly objects: () => Promise<readonly string[]> } {
  let whole: Promise<Look> | undefined
  let times: Map<string, number | undefined> | undefined
  const same = (folder: string): boolean => folder.toLowerCase() === project.toLowerCase()
  const looked = (): Promise<Look> => (whole ??= look(project))
  return {
    scan: async (folder) => (same(folder) ? (await looked()).scan : scanProject(folder)),
    linked: async (folder) => (same(folder) ? (await looked()).linked : findProjectLinkedFiles(folder)),
    relook: async () => again((times ??= new Map((await looked()).mtimes))),
    objects: async () => (await looked()).objects,
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Applying it, and taking it back
// ---------------------------------------------------------------------------------------------------------------------

/** An opened, identity-verified target on Windows: held open so its read, write and ownership changes hit one object. */
export interface AclTarget {
  /** The DACL and the label of this opened object, as SDDL (`D:…S:…`). */
  read(): Promise<string>
  /** Write this opened object's DACL and/or label (as SetSecurityInfo does: inheritable entries carry down). */
  write(change: { readonly dacl?: string | undefined; readonly label?: string | undefined }): Promise<void>
  /** This opened object's owner's SID. */
  owner?(): Promise<string>
  /**
   * Its DACL and label (as `read` gives them) and its owner's SID (as `owner` does), read at once: one call where two
   * would be (settleObjects reads both of every object in a project). Where the backend has it.
   */
  readWithOwner?(): Promise<{ readonly security: string; readonly owner: string }>
  /** Make a SID this opened object's owner, this object alone (nothing carried down). */
  setOwner?(sid: string): Promise<void>
  /**
   * Write this opened object's DACL and/or label exactly as given: nothing worked out from its folder, nothing carried
   * down (a protected DACL, which inherits nothing). Where the backend has it.
   */
  writeExact?(change: { readonly dacl?: string | undefined; readonly label?: string | undefined }): Promise<void>
  /** The opened object's identity (volume and file ID), where the backend can tell. */
  identity?(): string
  /** Release the held handle(s). */
  close(): void
}

/** How permissions are read and written: Windows' API (acl-native.ts), or a stand-in in tests. */
export interface AclBackend {
  /** The DACL and the label of a path, as SDDL (`D:…S:…`). Not through a link at the path. */
  read(path: string): Promise<string>
  /**
   * Write a path's DACL (SDDL `D:…`) and/or its label (`S:…`), as Windows' SetSecurityInfo does: what is
   * inheritable is carried to what is in a folder, and what is inherited there comes from its folder.
   */
  write(path: string, change: { readonly dacl?: string | undefined; readonly label?: string | undefined }): Promise<void>
  /** A path's owner's SID (for giving the person back what a sandbox account made: returnOwnership). */
  owner?(path: string): Promise<string>
  /** Make a SID a path's owner, that path alone (nothing carried to what is in a folder). */
  setOwner?(path: string, sid: string): Promise<void>
  /**
   * Open `path` with reparse-point-safe, handle-relative semantics (relative to `root` when given) and hold it open so
   * read, write and owner changes operate on the same verified object.
   */
  open?(path: string, options?: { readonly root?: string | undefined; readonly link?: boolean | undefined }): Promise<AclTarget>
  /**
   * What is at `path` itself (relative to `root`: each folder on the way opened in the one before it, held so that none
   * can be renamed meanwhile, never through a link): `gone`, or what it is. Where it is a link (a name-surrogate reparse
   * point: a junction, a symbolic link, WSL's), `decide` is asked what to do with it, and that is done through the same
   * handle: removed (the link itself, never what it leads to), renamed aside in the same folder, or kept.
   */
  linkAt?(path: string, root: string, decide: (found: NameLook) => LinkAction | Promise<LinkAction>): Promise<LinkOutcome>
  /**
   * Open many paths under `root`, one after another (never two at once), as `open` does with that root, keeping the
   * root and the folders on the way to the last one open between them: a walk through a big folder opens each folder
   * once, not once for every file in it.
   */
  walk?<T>(root: string, body: (open: (path: string) => Promise<AclTarget>) => Promise<T>): Promise<T>
  /**
   * Every name of a file (its hard links), as absolute paths; where the backend can tell. With `enough`, reading stops
   * once it says the names read so far will do.
   */
  names?(path: string, enough?: (names: readonly string[]) => boolean): Promise<string[]>
  /**
   * Whether the file of this identity is still on the volume `near` is on (opened by its ID): 'unknown' where the
   * volume is not there (a drive unplugged) or cannot be told. Where the backend can tell.
   */
  exists?(identity: string, near: string): Promise<'present' | 'gone' | 'unknown'>
}

/** What AclBackend.linkAt found at a name. */
export interface NameLook {
  /** A name-surrogate reparse point: a junction, a symbolic link (what leads elsewhere). */
  readonly link: boolean
  readonly directory: boolean
  /** Its owner's SID; undefined where it could not be read. */
  readonly owner?: string | undefined
  /** Its volume and file ID, as AclTarget.identity gives them. */
  readonly identity?: string | undefined
}

/** What to do with a link at a protected name: remove it, rename it to `aside` (in the same folder), or keep it. */
export type LinkAction = 'remove' | { readonly aside: string } | 'keep'

/** What AclBackend.linkAt did. */
export type LinkOutcome = 'gone' | { readonly found: NameLook; readonly done: 'removed' | 'aside' | 'kept' }

/** A path's DACL and label (SDDL) and its owner where the backend tells it, opened as `open` does (relative to `root`, never through a link). */
export async function readSecurityOf(backend: AclBackend, path: string, root: string): Promise<{ readonly security: string; readonly owner: string | undefined }> {
  return withTarget(backend, path, { root }, async (target) => {
    const both = target.readWithOwner === undefined ? undefined : await target.readWithOwner().catch(() => undefined)
    if (both !== undefined) return both
    const security = await target.read()
    const owner = target.owner === undefined ? undefined : await target.owner().catch(() => undefined)
    return { security, owner }
  })
}

async function withTarget<T>(backend: AclBackend, path: string, options: { readonly root?: string | undefined; readonly link?: boolean | undefined } | undefined, body: (target: AclTarget) => Promise<T>): Promise<T> {
  if (backend.open !== undefined) {
    const target = await backend.open(path, options)
    try {
      return await body(target)
    } finally {
      target.close()
    }
  }
  const fallback: AclTarget = {
    read: () => backend.read(path),
    write: (change) => backend.write(path, change),
    owner: backend.owner === undefined ? undefined : () => (backend.owner as (target: string) => Promise<string>)(path),
    setOwner: backend.setOwner === undefined ? undefined : (sid) => (backend.setOwner as (target: string, ownerSid: string) => Promise<void>)(path, sid),
    close: () => undefined,
  }
  return body(fallback)
}

/** What was added to one path, to take back. */
export interface PathRecord {
  readonly path: string
  /** The entries added, as SDDL. */
  readonly added: readonly string[]
  /** On a link the person made, the link itself (ProtectedPath.link), and its identity. */
  readonly link?: true | undefined
  readonly identity?: string | undefined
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
  /**
   * The hard-linked files in it, and what each was given; `undefined` where they were never looked for (a record from
   * before SEC3: looked for at the next refresh).
   */
  readonly linked?: readonly LinkedRecord[] | undefined
  /** One of them could not be given its entry: looked for again at the next refresh. */
  readonly linkedAgain?: boolean | undefined
  /** A grant under this group's SID was begun and not finished (the record before it is kept whole meanwhile). */
  readonly pendingGroupSid?: string | undefined
  /**
   * The generation of the folder's permissions (runner.ts newGeneration), whose SID (projectWriteSid of the folder and
   * it) is ids.projectSid; `undefined` in a record from before generations (its SID the folder's own): a new one is
   * made at the next session's start.
   */
  readonly generation?: string | undefined
  /** A grant under this project SID (a new generation) was begun and not finished: its entries are in `root` already. */
  readonly pendingProjectSid?: string | undefined
  /**
   * The folder's DACL (SDDL `D:…`, Fieldbook's entries out) before Fieldbook rewrote it so that nothing from above it
   * passes a write to another project's commands (rewrittenRoot); recorded before the rewrite is written, and put back
   * as it was at Forget and uninstall. `undefined` where it was never rewritten.
   */
  readonly rootBefore?: string | undefined
  /** The identity (volume and file ID) of the folder whose DACL rootBefore is: put back onto that object alone. */
  readonly rootIdentity?: string | undefined
  /** The folder's DACL as Fieldbook last wrote it while rewritten: put back as it was only while it is still this. */
  readonly rootWritten?: string | undefined
  /** This folder's earlier generations' SIDs (the last of them): what a command named of them is taken off at Forget. */
  readonly earlierSids?: readonly string[] | undefined
  /**
   * Earlier generations whose entries are kept on the folder alongside this one's, because a command started under one
   * still runs (its run file, project-access.ts): those commands keep working in the project, and no command started
   * since carries their SID. Recorded before the write that keeps them (a new generation's), taken off the folder once
   * no command of theirs runs, and at Forget and uninstall with the rest.
   */
  readonly held?: readonly HeldGeneration[] | undefined
  /** What in the folder Fieldbook rewrote as it does the folder (settleObjects), to put back at Forget. */
  readonly inner?: readonly InnerRecord[] | undefined
  /**
   * At its last new generation, more than MAX_INNER_RECORDS of others' things in it had entries of their own that pass
   * a write in, and were left as they were (tooManyInnerMessage): doctor says so from here.
   */
  readonly tooManyInner?: true | undefined
  /** When it was granted, and last refreshed (ms). */
  readonly grantedAt: number
  readonly refreshedAt: number
}

/** An earlier generation of a folder's permissions whose entry stays on the folder while a command of it runs. */
export interface HeldGeneration {
  /** The generation (runner.ts newGeneration), as its commands' run files name it. */
  readonly generation: string
  /** Its project SID (projectWriteSid of the folder and it): the entry kept on the folder. */
  readonly sid: string
  /** When the folder's next generation began while a command of this one still ran (ms). */
  readonly since: number
}

/** The entry a held generation keeps on the project's folder: its SID's, as projectAces gives a generation's. */
export function heldAce(sid: string): Ace {
  return ace('A', INHERIT, RIGHTS.modify, sid)
}

/** Every SID of a folder's own that its record names: its generation's, one cut short, earlier ones, and held ones. */
export function ownProjectSids(record: ProjectRecord): string[] {
  return unique([record.ids.projectSid, ...(record.pendingProjectSid === undefined ? [] : [record.pendingProjectSid]), ...(record.held ?? []).map((entry) => entry.sid), ...(record.earlierSids ?? [])])
}

/** Everything Fieldbook added to permissions on this computer, kept in the state folder (windows-access.json). */
export interface AccessRecord {
  readonly v: 1
  /** How many times the record was written (each write one more): a writer that finds another number read it again. */
  readonly revision?: number | undefined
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
export async function addToPath(backend: AclBackend, path: string, wanted: readonly Ace[], label?: Ace, { root, before, exactIfFlat = false, link = false }: { readonly root?: string | undefined; readonly before?: (() => Promise<void>) | undefined; readonly exactIfFlat?: boolean; readonly link?: boolean | undefined } = {}): Promise<{ readonly added: readonly string[]; readonly labelBefore: string | undefined; readonly labelSet: boolean }> {
  return withTarget(backend, path, root === undefined ? undefined : { root, ...(link ? { link } : {}) }, async (target) => {
    const now = parseSddl(await target.read())
    if (now.dacl === null) throw new Error(`${path} has no access control list (anyone may do anything there): Fieldbook leaves it as it is`)
    const merged = mergeAces(now.dacl, wanted)
    const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
    const labelSet = label !== undefined && (explicitLabel === undefined || !sameAce(explicitLabel, label))
    if (merged.added.length === 0 && !labelSet) return { added: [], labelBefore: undefined, labelSet: false }
    // What must be done before entries are carried down from here (the hard-linked files in it protected).
    await before?.()
    const change = { dacl: merged.added.length > 0 ? aclText('D', merged.acl) : undefined, label: labelSet && label !== undefined ? `S:${label.raw}` : undefined }
    // exactIfFlat: nothing added that is carried down (isFlatChange) is written exactly, where the backend can, so that
    // Windows does not work out again what everything under the folder inherits (SetSecurityInfo walks all of it).
    if (exactIfFlat && !labelSet && isFlatChange(merged.added) && target.writeExact !== undefined) await target.writeExact(keepingAutoInherited(change))
    else await target.write(change)
    return { added: merged.added.map((entry) => entry.raw), labelBefore: labelSet ? explicitLabel?.raw : undefined, labelSet }
  })
}

/**
 * Take entries off a path's DACL: those named (SDDL, compared as grants), and any explicit entry for one of `sids`.
 * A path that is gone is left. @returns how many were taken off.
 */
export async function removeFromPath(backend: AclBackend, path: string, named: readonly string[], sids: readonly string[] = [], label?: { readonly set: string; readonly before: string | undefined }, { rewrite = false, root, before, exactIfFlat = false, sidsFlatOnly = false, link = false }: { readonly rewrite?: boolean; readonly root?: string | undefined; readonly before?: (() => Promise<void>) | undefined; readonly exactIfFlat?: boolean; readonly sidsFlatOnly?: boolean; readonly link?: boolean | undefined } = {}): Promise<number> {
  try {
    return await withTarget(backend, path, root === undefined ? undefined : { root, ...(link ? { link } : {}) }, async (target) => {
      const text = await target.read()
      const now = parseSddl(text)
      const wanted = named.map(parseAce)
      const theirs = new Set(sids.map(normalSid))
      const { acl, removed } = now.dacl === null ? { acl: null, removed: [] } : removeAces(now.dacl, (entry) => wanted.some((one) => sameAce(one, entry)) || (theirs.has(entry.sid) && (!sidsFlatOnly || isFlatChange([entry]))))
      let labelText: string | undefined
      if (label !== undefined) {
        const set = parseAce(label.set)
        const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
        // Only Fieldbook's own label goes: one the person set since is theirs.
        if (explicitLabel !== undefined && sameAce(explicitLabel, set)) labelText = `S:${label.before ?? ''}`
        // A grant cut short may have carried its label into what is inside before the folder had it: written again too.
        else if (explicitLabel === undefined && rewrite) labelText = `S:AI${label.before ?? ''}`
      }
      if (removed.length === 0 && labelText === undefined && !(rewrite && acl !== null)) return 0
      // rewrite: written again even with nothing to take off, so that Windows carries the folder's entries down afresh
      // (a grant cut short in its propagation leaves some of what is inside with entries the folder no longer has).
      // Written again, it says its entries are inherited the automatic way (AI), so that Windows carries them down anew.
      const written = acl !== null && rewrite && !acl.flags.includes('AI') && !acl.flags.includes('P') ? { ...acl, flags: `${acl.flags}AI` } : acl
      await before?.()
      const change = { dacl: (removed.length > 0 || rewrite) && written !== null ? aclText('D', written) : undefined, label: labelText }
      if (exactIfFlat && !rewrite && labelText === undefined && isFlatChange(removed) && target.writeExact !== undefined) await target.writeExact(keepingAutoInherited(change))
      else await target.write(change)
      return removed.length
    })
  } catch (error) {
    // Gone; or, outside a project (a read grant's tool folder), a link now: what was granted is no longer at that
    // path, and the link is never changed (taken as gone, so that uninstall does not keep failing on it).
    // A kept link's entries (`link`), where no link is at the name now (the person made it a real folder or file): they
    // went with the link.
    if (isGone(error) || (root === undefined && isLinkNow(error)) || (link && (error as { notLink?: unknown }).notLink === true)) return 0
    throw error
  }
}

/** Whether a change was refused because a link is at the path now (acl-native.ts says so). */
function isLinkNow(error: unknown): boolean {
  return (error as { link?: unknown }).link === true
}

function isGone(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 2 || code === 3 || code === 267
}

/** What Fieldbook did to one hard-linked file in a project (SEC3), to put it back. */
export interface LinkedRecord {
  /** Its name in the project. */
  readonly path: string
  /** Its identity (volume and file ID) when it was protected, where the backend can tell. */
  readonly identity?: string | undefined
  /** Its DACL and label before Fieldbook protected it (SDDL `D:…S:…`). */
  readonly original: string
  /** Its other names when it was protected (outside the project: pnpm's store), to put it back through. */
  readonly names?: readonly string[] | undefined
  /**
   * Not found in the project at its last whole look, and kept only because another project's record has the file:
   * it does not count for that one in turn (so that the last to lose it puts it back).
   */
  readonly stale?: true | undefined
}

/** The label Fieldbook gives a hard-linked file: Medium, explicit, so the project's inherited Low label does not apply. */
export const LINKED_LABEL = 'S:(ML;;NW;;;S-1-16-8192)'

/**
 * A hard-linked file's DACL while its project is granted: protected (nothing is carried down to it), its entries as
 * they were (those it inherited kept as its own), writes denied to the group, and reads given to it. With its Medium
 * label (LINKED_LABEL), a command (Low) can neither change nor delete it, by any of its names: the project's name for
 * it is removed or replaced (`rm -r node_modules`, a reinstall) outside the sandbox (measured: DELETE given in the DACL
 * is still refused by the label, which also keeps the person's own Low programs from it).
 */
export function protectedLinkedDacl(original: string, groupSid: string, groupSids: readonly string[] = [groupSid]): string | undefined {
  const dacl = parseSddl(original).dacl
  if (dacl === null) return undefined
  // None of Fieldbook's own kept (those of any of its groups, and any project's SID: a file moved out of a granted
  // folder and linked back carries that folder's entries, inherited, which would become its own here and outlive the
  // folder's next generation).
  const ours = new Set([groupSid, ...groupSids].map(normalSid))
  const own = dacl.aces
    .filter((entry) => !(entry.flags.includes('IO')))
    .map((entry) => (isExplicit(entry) ? entry : parseAce(entry.raw.replace(/^\(([^;]*);([^;]*)/, (_all, type: string, flags: string) => `(${type};${flags.replace(/ID/g, '')}`))))
  const { acl } = mergeAces({ flags: 'P', aces: own.filter((entry) => !((ours.has(entry.sid) && (entry.type === 'A' || entry.type === 'D')) || isProjectSid(entry.sid))) }, [linkedFileAce(groupSid), ace('A', [], RIGHTS.readExecute, groupSid)])
  return aclText('D', acl)
}

/**
 * Whether the file has LINKED_LABEL's kind of label: explicit, on the file itself (not inherit-only), Medium, and
 * no-write-up (NW). A Medium label without NW (no-read-up alone) does not keep a Low command from writing.
 */
function hasLinkedMediumLabel(sddl: string): boolean {
  return parseSddl(sddl).label?.aces.some((entry) => isExplicit(entry) && entry.type === 'ML' && !entry.flags.includes('IO') && entry.sid === 'S-1-16-8192' && entry.mask !== undefined && (entry.mask & 1) === 1) === true
}

/** Whether a file is protected by Fieldbook for one of these groups, including the Medium label Low commands cannot write through. */
function protectedFor(sddl: string, groupSids: readonly string[]): boolean {
  const now = parseSddl(sddl)
  const dacl = now.dacl
  if (dacl === null || !dacl.flags.includes('P')) return false
  const sids = new Set(groupSids.map(normalSid))
  const denied = dacl.aces.some((entry) => isExplicit(entry) && entry.type === 'D' && entry.mask === RIGHTS.linkedFile && sids.has(entry.sid))
  return denied && hasLinkedMediumLabel(sddl)
}

/** What a protected file was before, worked out from it where no record says (a record lost): Fieldbook's entries off. */
function unprotectedGuess(sddl: string, groupSids: readonly string[]): string {
  const now = parseSddl(sddl)
  const sids = new Set(groupSids.map(normalSid))
  const aces = (now.dacl?.aces ?? []).filter((entry) => !sids.has(entry.sid))
  return `D:AI${aces.map((entry) => entry.raw).join('')}`
}

/** A file's DACL and label as they were before (its explicit entries; what it inherits is worked out where it is written). */
function originalWrite(original: string): { readonly dacl: string | undefined; readonly label: string } {
  const was = parseSddl(original)
  const label = `S:${(was.label?.aces ?? []).filter((entry) => entry.type === 'ML' && isExplicit(entry)).map((entry) => entry.raw).join('')}`
  if (was.dacl === null) return { dacl: undefined, label }
  const flags = was.dacl.flags.includes('P') ? was.dacl.flags : was.dacl.flags.includes('AI') ? was.dacl.flags : `${was.dacl.flags}AI`
  return { dacl: `D:${flags}${was.dacl.aces.filter(isExplicit).map((entry) => entry.raw).join('')}`, label }
}

/** Open one path of a project, for a walk where the backend has none. */
async function openIn(backend: AclBackend, path: string, root: string): Promise<AclTarget> {
  if (backend.open !== undefined) return backend.open(path, { root })
  return {
    read: () => backend.read(path),
    write: (change) => backend.write(path, change),
    close: () => undefined,
  }
}

/** Open an absolute path outside any project (another name of a linked file), never through a link at it. */
async function openOutside(backend: AclBackend, path: string): Promise<AclTarget> {
  if (backend.open !== undefined) return backend.open(path)
  return { read: () => backend.read(path), write: (change) => backend.write(path, change), close: () => undefined }
}

/** What looking after a project's hard-linked files did. */
export interface LinkedOutcome {
  readonly linked: LinkedRecord[]
  readonly failed: string[]
  readonly found: LinkedFiles
  /** Every file found was protected, and the folder looked through whole: no need to look again before the next write. */
  readonly whole: boolean
}

/**
 * Protect each hard-linked file in a project, or in one folder of it (`under`), before entries are carried down to it
 * (protectedLinkedDacl, LINKED_LABEL), recording what it was (or, where another project protected it first, what that
 * one recorded: `knownOriginal`). Opened through one walk (each folder once). With no `under` and a whole look, files
 * recorded before and no longer linked are put back (restoreLinked) and dropped from the record.
 *
 * Fails closed: a folder or file that could not be looked at, a look cut short, or a file that could not be protected
 * is named in `failed` with words that keep the folder's commands waiting (never "could not look in"), and `whole` is
 * false (the record then says to look again).
 */
export async function protectLinkedFiles(backend: AclBackend, real: string, groupSid: string, earlier: readonly LinkedRecord[], find: (path: string) => Promise<LinkedFiles> = findProjectLinkedFiles, { under, knownOriginal, keep, groupSids = [groupSid], projectRoots = [real] }: { readonly under?: string | undefined; readonly knownOriginal?: ((identity: string) => string | undefined) | undefined; readonly keep?: ((identity: string) => boolean) | undefined; readonly groupSids?: readonly string[]; readonly projectRoots?: readonly string[] } = {}): Promise<LinkedOutcome> {
  const folder = under ?? real
  const found = await find(folder)
  const failed = found.unreadable.map((line) => `could not look for hard links in ${line}`)
  if (found.partial && found.unreadable.length === 0) failed.push(`${folder} is too big to look through whole for hard links`)
  let whole = !found.partial && found.unreadable.length === 0
  const ours = unique([groupSid, ...groupSids])
  // The record for each path now, and those no longer for any path's file (replaced by another file at their path, or a
  // second for one path): kept until their file is put back.
  const current = new Map<string, LinkedRecord>()
  const orphans: LinkedRecord[] = []
  const addOrphan = (entry: LinkedRecord): void => {
    // Only one record of a file (by identity); and one that cannot be told from another file is not kept as an orphan.
    if (entry.identity === undefined || orphans.some((each) => each.identity === entry.identity)) return
    orphans.push(entry)
  }
  for (const entry of earlier) {
    if (current.has(entry.path.toLowerCase())) addOrphan(entry)
    else current.set(entry.path.toLowerCase(), entry)
  }
  // What each file (by identity) was, by this project's own records: a second name of one file takes the first's.
  const ownOriginal = new Map<string, string>()
  for (const entry of earlier) if (entry.identity !== undefined && typeof entry.original === 'string' && !ownOriginal.has(entry.identity)) ownOriginal.set(entry.identity, entry.original)
  const foundIdentities = new Set<string>()
  const visit = async (open: (path: string) => Promise<AclTarget>): Promise<void> => {
    for (const path of found.files) {
      try {
        const target = await open(path)
        try {
          const identity = target.identity?.()
          if (identity !== undefined) foundIdentities.add(identity)
          let was = current.get(path.toLowerCase())
          // Another file at this path now (a reinstall): the record of the one before is kept, to put it back.
          if (was !== undefined && was.identity !== undefined && identity !== undefined && was.identity !== identity) {
            addOrphan(was)
            current.delete(path.toLowerCase())
            was = undefined
          }
          // A record from before this design (no original): taken as none.
          if (was !== undefined && typeof was.original !== 'string') was = undefined
          const now = await target.read()
          // Protected means both its DACL and its Medium label (protectedFor): one with either gone (a Low label after a
          // move out and back, F-R3-SEC3-1) is protected again below, from what its record says it was.
          if (was !== undefined && protectedFor(now, [groupSid])) {
            // Found again: no longer kept for another's sake only.
            if (was.stale === true) {
              const { stale: _stale, ...held } = was
              current.set(path.toLowerCase(), held)
            }
            continue
          }
          const original =
            was?.original ??
            (identity === undefined ? undefined : (ownOriginal.get(identity) ?? knownOriginal?.(identity))) ??
            (protectedFor(now, ours) ? unprotectedGuess(now, ours) : withoutOurs(now, ours))
          const dacl = protectedLinkedDacl(original, groupSid, ours)
          if (dacl === undefined) throw new Error('it has no access control list (anyone may do anything to it): Fieldbook cannot keep commands from it')
          // Exactly as given where the backend can (it inherits nothing, so nothing need be worked out: quicker).
          await (target.writeExact ?? target.write)({ dacl, label: LINKED_LABEL })
          // Recorded at once (its names may yet fail to be read): protected and not recorded would be protected for good.
          const record: LinkedRecord = { path, identity, original }
          current.set(path.toLowerCase(), record)
          if (identity !== undefined && !ownOriginal.has(identity)) ownOriginal.set(identity, original)
          try {
            // Read until one outside every project is had (a store file may have hundreds of names).
            // Read until a few outside every project (by text) are had: a store file may have hundreds of names, and a
            // name that looks outside may be inside a project reached another way (told by identity when it is used).
            const names = ((await backend.names?.(path, (read) => read.filter((name) => !insideAny(name, projectRoots)).length >= OUTSIDE_NAMES)) ?? []).filter((name) => name.toLowerCase() !== path.toLowerCase())
            // Those outside every project first: what it is put back through.
            const outside = names.filter((name) => !insideAny(name, projectRoots))
            const ordered = [...outside, ...names.filter((name) => !outside.includes(name))].slice(0, 32)
            if (ordered.length > 0) current.set(path.toLowerCase(), { ...record, names: ordered })
          } catch {
            // No names: put back through the project's name once the folder's grant is gone.
          }
        } finally {
          target.close()
        }
      } catch (error) {
        if (isGone(error)) continue
        whole = false
        failed.push(`${path}: a hard link that could not be kept from commands: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (found.files.length > 0) {
    if (backend.walk !== undefined) await backend.walk(real, visit)
    else await visit((path) => openIn(backend, path, real))
  }
  // After a whole look: records whose file no path found holds any more are put back (only through a name outside every
  // project: the folder is still granted), and dropped once they are. One whose file a found path still holds (pnpm
  // gives one file several names in a project) stays as it is, protected.
  let kept = [...orphans]
  if (under === undefined && whole) {
    const foundPaths = new Set(found.files.map((path) => path.toLowerCase()))
    const gone = [...current.values()].filter((entry) => !foundPaths.has(entry.path.toLowerCase()))
    for (const entry of gone) current.delete(entry.path.toLowerCase())
    // An orphan of a file a found path now names again is that path's record's: not kept twice.
    const recorded = new Set([...current.values()].flatMap((entry) => (entry.identity === undefined ? [] : [entry.identity])))
    kept = []
    const places = projectPlaces(backend, projectRoots)
    // (An orphan's path may be a found path's, whose record now is another file's: that one stays in `current`.)
    for (const entry of [...gone, ...orphans.filter((orphan) => orphan.identity === undefined || !recorded.has(orphan.identity))]) {
      const held = entry.identity !== undefined ? foundIdentities.has(entry.identity) : foundPaths.has(entry.path.toLowerCase())
      if (held) {
        kept.push(entry)
        continue
      }
      // Another granted project's record has it (and what it was): that one puts it back, in its turn. Kept here too,
      // never dropped: two projects deciding at once must not each leave it to the other.
      if (entry.identity !== undefined && keep?.(entry.identity) === true) {
        kept.push({ ...entry, stale: true })
        continue
      }
      try {
        if ((await restoreLinked(backend, entry, real, ours, { projectRoots, rootGranted: true, places })) === 'kept') kept.push(entry)
      } catch {
        kept.push(entry)
      }
    }
  }
  return { linked: [...current.values(), ...kept], failed, found, whole }
}

/** How many names outside every project (by text) are read and recorded for a linked file. */
const OUTSIDE_NAMES = 3

/** Whether a path is in (or is) one of these folders. */
function insideAny(path: string, folders: readonly string[]): boolean {
  const lower = path.toLowerCase().replace(/\//g, '\\')
  return folders.some((folder) => {
    const root = folder.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '')
    return lower === root || lower.startsWith(`${root}\\`)
  })
}

/** A file's DACL and label without Fieldbook's explicit entries (any of its groups', any project's), as what it was. */
function withoutOurs(sddl: string, groupSids: readonly string[]): string {
  const now = parseSddl(sddl)
  if (now.dacl === null) return sddl
  const sids = new Set(groupSids.map(normalSid))
  const { acl } = removeAces(now.dacl, (entry) => sids.has(entry.sid) || isProjectSid(entry.sid))
  return `${aclText('D', acl)}${now.label === undefined ? '' : aclText('S', now.label)}`
}

/** Where a path is, as to the recorded projects: by its text, and by the identity of the folders it is in. */
interface ProjectPlaces {
  inside(path: string): Promise<boolean>
}

/**
 * Whether paths are inside any of these projects: by text first, then (where the backend can tell identities) by
 * whether any folder on the way to the path is one of the projects' folders. A volume reached both by a drive letter
 * and through a folder it is mounted in (or subst, a mapped drive) spells one place two ways: the identities agree.
 * Each folder's identity read once.
 */
export function projectPlaces(backend: AclBackend, roots: readonly string[]): ProjectPlaces {
  // Each folder's identity, or 'gone', or 'refused' (it could not be read: taken as inside, never as outside).
  const identities = new Map<string, Promise<string | 'gone' | 'refused'>>()
  const identityOf = (path: string): Promise<string | 'gone' | 'refused'> => {
    const key = path.toLowerCase()
    let found = identities.get(key)
    if (found === undefined) {
      found = (async () => {
        try {
          const target = await openOutside(backend, path)
          try {
            return target.identity?.() ?? 'refused'
          } finally {
            target.close()
          }
        } catch (error) {
          return isGone(error) ? 'gone' : 'refused'
        }
      })()
      identities.set(key, found)
    }
    return found
  }
  let rootIdentities: Promise<readonly (string | 'gone' | 'refused')[]> | undefined
  return {
    async inside(path) {
      if (insideAny(path, roots)) return true
      if (backend.open === undefined || roots.length === 0) return false
      rootIdentities ??= Promise.all(roots.map(identityOf))
      const all = await rootIdentities
      // A project's folder that could not be read: where it is cannot be told, so nothing is taken to be outside it.
      if (all.includes('refused')) return true
      const known = new Set(all.filter((identity) => identity !== 'gone'))
      if (known.size === 0) return false
      for (let folder = win32.dirname(path), steps = 0; steps < 128; steps += 1) {
        const identity = await identityOf(folder)
        if (identity === 'refused' || known.has(identity)) return true
        const up = win32.dirname(folder)
        if (up === folder) break
        folder = up
      }
      return false
    },
  }
}

/**
 * Put a hard-linked file back as it was: its own entries and label, unprotected as before, written through another of
 * its names outside every recorded project where one is still it (pnpm's store: what it inherits is then worked out
 * from its own folder there, as before); through the project's own name only once that folder's grant is gone
 * (`rootGranted` false) and the name is in no other recorded project (projects may be nested). A record with no
 * identity is never written onto a file whose identity can be told. @returns 'done' (put back, gone from every name
 * known, or no longer Fieldbook's), or 'kept' where no safe name is left (it stays protected, its record kept).
 */
export async function restoreLinked(backend: AclBackend, entry: LinkedRecord, real: string, groupSids: readonly string[], { projectRoots = [real], rootGranted = false, places }: { readonly projectRoots?: readonly string[]; readonly rootGranted?: boolean; readonly places?: ProjectPlaces | undefined } = {}): Promise<'done' | 'kept'> {
  // A record from before this design ({ path, added }): its entries taken off, once the folder's grant is gone.
  if (typeof entry.original !== 'string') {
    if (rootGranted) return 'kept'
    const added = (entry as { readonly added?: readonly string[] }).added ?? []
    await removeFromPath(backend, entry.path, added, groupSids, undefined, { root: real })
    return 'done'
  }
  const where = places ?? projectPlaces(backend, projectRoots)
  const { dacl, label } = originalWrite(entry.original)
  const isIt = (target: AclTarget): boolean => {
    const identity = target.identity?.()
    return entry.identity === undefined ? identity === undefined : identity === undefined || identity === entry.identity
  }
  const put = async (target: AclTarget): Promise<void> => {
    if (protectedFor(await target.read(), groupSids)) await target.write({ dacl, label })
  }
  // Whether every other name it had is gone (none refused, none in a project): then where it is, if anywhere, is unknown.
  let everyNameGone = true
  for (const name of entry.names ?? []) {
    try {
      if (await where.inside(name)) {
        everyNameGone = false
        continue
      }
      const target = await openOutside(backend, name)
      try {
        // Another file at that name now: this one is not there.
        if (!isIt(target)) continue
        await put(target)
        return 'done'
      } finally {
        target.close()
      }
    } catch (error) {
      // This name is not to be had (gone, a link now, refused): the next.
      if (!isGone(error)) everyNameGone = false
    }
  }
  // Not at any name known: done only once it is known to be gone (asked by its identity, where the backend can; a name
  // never recorded may still hold it), never because no name is known.
  const gone = async (): Promise<'done' | 'kept'> => {
    if (entry.identity !== undefined && backend.exists !== undefined) return (await backend.exists(entry.identity, entry.path)) === 'gone' ? 'done' : 'kept'
    // A record with no identity where the backend can tell identities (only after a failure): never taken for gone.
    if (entry.identity === undefined && backend.exists !== undefined) return 'kept'
    return everyNameGone && (entry.names?.length ?? 0) > 0 ? 'done' : 'kept'
  }
  let target: AclTarget
  try {
    target = await openIn(backend, entry.path, real)
  } catch (error) {
    if (!isGone(error)) throw error
    // Not at its name here either (pnpm's store pruned, the project's name removed).
    return gone()
  }
  try {
    // Another file at its name here (a plain copy, a reinstall): it is not here; as above.
    if (!isIt(target)) return await gone()
    if (rootGranted) return 'kept'
    // In a project that holds this one (nested), still granted: never through its name there.
    const others = projectRoots.filter((root) => root.toLowerCase() !== real.toLowerCase())
    if (others.length > 0 && (await projectPlaces(backend, others).inside(entry.path))) return 'kept'
    await put(target)
    return 'done'
  } finally {
    target.close()
  }
}

/** How a grant or refresh finds hard-linked files, and what another project recorded of one (by identity). */
export interface LinkedOptions {
  readonly linked?: ((path: string) => Promise<LinkedFiles>) | undefined
  /** What a file another granted project protected first was before (its record): never Fieldbook's own protection. */
  readonly knownOriginal?: ((identity: string) => string | undefined) | undefined
  /** Every recorded project's folder (this one's too): a linked file is never put back through a name in one. */
  readonly projectRoots?: readonly string[] | undefined
  /** Whether another recorded project's record has a file (by identity): that one puts it back, in its turn. */
  readonly keep?: ((identity: string) => boolean) | undefined
  /** The hard-linked files in what changed since the look (oneLook's relook): looked after around a write (E). */
  readonly relook?: (() => Promise<LinkedFiles>) | undefined
  /** Every file and folder of the look (oneLook's objects): what settleObjects looks at, at a new generation. */
  readonly objects?: (() => Promise<readonly string[]>) | undefined
}

/** What a grant or refresh needs to rewrite the project's folder where something from above passes in (rewrittenRoot). */
export interface RootOptions {
  /** The sandbox accounts' SIDs (their entries on the folder go); none known, and only CREATOR OWNER's and Everyone's count. */
  readonly accountSids?: readonly string[] | undefined
  /** What the folder's DACL was before Fieldbook first rewrote it, as recorded before this write (plannedGrant). */
  readonly rootBefore?: string | undefined
  /** The identity (volume and file ID) of the folder whose DACL rootBefore is: put back onto that object alone. */
  readonly rootIdentity?: string | undefined
  /** The folder's DACL as Fieldbook last wrote it while rewritten: put back as it was only while it is still this. */
  readonly rootWritten?: string | undefined
  /** This folder's earlier generations' SIDs (the last of them): what a command named of them is taken off at Forget. */
  readonly earlierSids?: readonly string[] | undefined
  /** What in the folder Fieldbook rewrote as it does the folder (settleObjects), to put back at Forget. */
  readonly inner?: readonly InnerRecord[] | undefined
}

/** How many of a folder's earlier generations' SIDs its record keeps (earlierSids). */
const EARLIER_SIDS_KEPT = 64

/** What granting or refreshing a project did. */
export interface GrantOutcome {
  /** What is worth saying in the log (how long a look took, what was found between the look and the write). */
  readonly notes?: readonly string[]
  readonly record: ProjectRecord
  /** Paths that could not be changed, with why. */
  readonly failed: readonly string[]
  readonly scan: ProjectScan
}

/**
 * Grant a project to the sandbox (first time; again under a new generation, its new project SID; or again where the
 * group or the person changed): the folder's own entries and label, then each protected path's. With a record of an
 * earlier grant under another project SID alone, that SID's entries go in the same write as the new one's come, so
 * that Windows works out once what everything in the folder inherits: what is in the folder then has the new SID, and
 * what was moved out of it keeps only the old one, which no command's token carries any more (F-R3-SEC3-1). Under
 * another group or person, the earlier grant's entries that the new one does not keep are taken off after the new
 * ones are on, never before: in a folder outside the person's profile, what a sandbox account made belongs to it, and
 * the person may change its permissions only through the entry this grant gives them (measured on the test machine:
 * taking that entry off first left the person unable to give such a file its new entries).
 */
export async function grantProject(backend: AclBackend, { folder, real, ids, earlier, generation = earlier?.generation, now = Date.now(), scan = (path: string) => scanProject(path), linked: findLinked = findProjectLinkedFiles, knownOriginal, keep, projectRoots = [real], accountSids = [], rootBefore = earlier?.rootBefore, relook, objects, recordInner, held = earlier?.held ?? [] }: { folder: string; real: string; ids: AccessIds; earlier?: ProjectRecord | undefined; generation?: string | undefined; now?: number; scan?: (path: string) => Promise<ProjectScan>; recordInner?: ((inner: InnerRecord[]) => Promise<void>) | undefined; held?: readonly HeldGeneration[] } & LinkedOptions & RootOptions): Promise<GrantOutcome> {
  const wanted = projectAces(ids)
  // Earlier generations a command of which still runs: their entries stay on the folder (never this one's own SID).
  const holding = held.filter((entry) => normalSid(entry.sid) !== normalSid(ids.projectSid))
  const heldSids = new Set(holding.map((entry) => normalSid(entry.sid)))
  const isHeld = (text: string): boolean => heldSids.has(parseAce(text).sid)
  const changed = earlier !== undefined && !sameIds(earlier.ids, ids)
  const regrouped = earlier !== undefined && (earlier.ids.groupSid !== ids.groupSid || earlier.ids.personSid !== ids.personSid)
  // The hard-linked files first: the folder's entries are carried down to everything in it as soon as it has them.
  // Under a new group they are protected anew for it, from what they were before (their records kept).
  const groupSids = unique([ids.groupSid, ...(earlier === undefined ? [] : [earlier.ids.groupSid])])
  const links = await protectLinkedFiles(backend, real, ids.groupSid, earlier?.linked ?? [], findLinked, { knownOriginal, keep, groupSids, projectRoots })
  if (!links.whole) {
    // Nothing is granted while they are not all kept from commands: the folder's commands wait, and it is tried again.
    const kept: ProjectRecord = earlier ?? { folder, real, ids, root: [], label: undefined, protected: [], grantedAt: now, refreshedAt: 0 }
    return { record: { ...kept, linked: links.linked, linkedAgain: true }, failed: [...links.failed, `${real}: not granted while hard links in it are not all kept from commands`], scan: { paths: [], folders: 0, partial: true, unreadable: [] } }
  }
  // What the earlier grant added that this one asks for too stays Fieldbook's (the person's entry, OWNER RIGHTS', and
  // the label, when only the group changed); the rest of it goes: with the new entries' write where the group and the
  // person are the same (an earlier project SID's, a grant cut short's), after the new grant is on where not.
  const earlierRoot = earlier?.root ?? []
  const keptRoot = earlierRoot.filter((text) => wanted.some((entry) => sameAce(entry, parseAce(text))))
  // A held generation's entry is neither dropped now nor after: it goes once no command of it runs (refreshProject).
  const heldRoot = unique([...earlierRoot.filter((text) => !keptRoot.includes(text) && isHeld(text)), ...holding.map((entry) => heldAce(entry.sid).raw)])
  const dropNow = regrouped ? [] : earlierRoot.filter((text) => !keptRoot.includes(text) && !isHeld(text))
  const rewrite: RootRewrite = { personSid: ids.personSid, accountSids, groupSids, ours: oursOnRoot(earlierRoot, groupSids), before: rootBefore }
  // Hard links made since the look (the person's own install meanwhile) are kept from commands too, just before the
  // write that carries the folder's entries down, and once more just after it (E).
  let linkedNow = links.linked
  const notes: string[] = []
  const linkedSince = async (when: string): Promise<void> => {
    if (relook === undefined) return
    const since = await relook()
    if (since.files.length === 0 && !since.partial) return
    const caught = await protectLinkedFiles(backend, real, ids.groupSid, linkedNow, async () => since, { under: real, knownOriginal, keep, groupSids, projectRoots })
    linkedNow = caught.linked
    notes.push(`${String(since.files.length)} hard-linked files made ${when} looked after`)
    if (!caught.whole) throw new Error(`hard links made ${when} could not all be kept from commands (${caught.failed.slice(0, 3).join('; ')})`)
  }
  const root = await writeRoot(backend, real, { wanted, drop: dropNow, label: projectLabel(), rewrite, before: () => linkedSince('since the folder was looked through') })
  const failedSince: string[] = []
  if (root.written !== undefined || root.labelSet) await linkedSince('while the folder\'s permissions were written').catch((error: unknown) => failedSince.push(`${real}: ${error instanceof Error ? error.message : String(error)}`))
  const label = root.labelSet ? { set: projectLabel().raw, before: root.labelBefore } : earlier?.label
  // A new generation (or a first grant): what in the folder keeps entries of its own that would outlive it is put
  // right (settleObjects), once Windows has carried the new entries down.
  const renewed = earlier === undefined || earlier.ids.projectSid !== ids.projectSid
  const settled = renewed && objects !== undefined ? await settleObjects(backend, real, await objects(), { accountSids, personSid: ids.personSid, groupSids, skip: new Set(linkedNow.map((entry) => entry.path.toLowerCase())), otherRoots: projectRoots, earlier: earlier?.inner ?? [], record: recordInner }) : undefined
  const rootIsRewritten = (rootBefore ?? root.rootBefore) !== undefined
  const base: ProjectRecord = {
    ...(earlier ?? {}),
    folder,
    real,
    ids,
    generation,
    pendingGroupSid: undefined,
    pendingProjectSid: undefined,
    rootBefore: rootBefore ?? root.rootBefore,
    rootIdentity: rootIsRewritten ? (earlier?.rootIdentity ?? root.identity) : undefined,
    rootWritten: rootIsRewritten ? (root.written ?? earlier?.rootWritten) : undefined,
    earlierSids: earlier === undefined || earlier.ids.projectSid === ids.projectSid ? earlier?.earlierSids : unique([...(earlier.earlierSids ?? []), earlier.ids.projectSid, ...(earlier.pendingProjectSid === undefined || earlier.pendingProjectSid === ids.projectSid ? [] : [earlier.pendingProjectSid])]).slice(-EARLIER_SIDS_KEPT),
    held: holding.length === 0 ? undefined : holding,
    inner: settled?.inner ?? earlier?.inner,
    tooManyInner: settled === undefined ? earlier?.tooManyInner : settled.failed.some(isTooManyInner) ? true : undefined,
    root: unique([...keptRoot, ...heldRoot, ...root.added, ...(regrouped ? earlierRoot.filter((text) => !keptRoot.includes(text) && !isHeld(text)) : [])]),
    label,
    protected: regrouped ? [] : (earlier?.protected ?? []),
    linked: linkedNow,
    linkedAgain: false,
    grantedAt: changed ? now : (earlier?.grantedAt ?? now),
    refreshedAt: now,
  }
  // The look for hard links just made is the refresh's too (nothing was carried down between them but this grant).
  const refreshed = await refreshProject(backend, base, { now, scan, linked: findLinked, knownOriginal, keep, projectRoots, looked: { ...links, linked: linkedNow }, accountSids, relook })
  const outcome = { ...refreshed, failed: unique([...links.failed, ...failedSince, ...(settled?.failed ?? []), ...refreshed.failed]), notes: [...notes, ...(settled?.notes ?? []), ...(refreshed.notes ?? [])] }
  if (!regrouped) return outcome
  const failed = [...outcome.failed]
  for (const entry of earlier.protected) {
    try {
      await removeFromPath(backend, entry.path, entry.added.filter((text) => !text.endsWith(`;${ids.groupSid})`)), [earlier.ids.groupSid].filter((sid) => sid !== ids.groupSid), undefined, { root: real, link: entry.link === true })
    } catch (error) {
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const gone = earlierRoot.filter((text) => !keptRoot.includes(text) && !isHeld(text))
  try {
    await removeFromPath(backend, real, gone, [], undefined, { root: real })
    // A rewritten folder: what Fieldbook wrote is now this, which Forget compares with before putting it back.
    const rootWritten = outcome.record.rootBefore === undefined ? outcome.record.rootWritten : await withTarget(backend, real, { root: real }, async (target) => aclText('D', parseSddl(await target.read()).dacl ?? { flags: '', aces: [] }))
    return { ...outcome, record: { ...outcome.record, rootWritten, root: outcome.record.root.filter((text) => !gone.includes(text)) }, failed }
  } catch (error) {
    failed.push(`${real}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { ...outcome, failed }
}

/**
 * What a first grant is about to add to the project's folder, read before anything is written: kept in the record
 * first (project-access.ts), so that a grant cut short (the supervisor killed) is still taken back as Fieldbook's.
 */
export async function plannedGrant(backend: AclBackend, real: string, ids: AccessIds, { earlier, accountSids = [] }: { readonly earlier?: ProjectRecord | undefined; readonly accountSids?: readonly string[] } = {}): Promise<{ readonly root: readonly string[]; readonly label: { readonly set: string; readonly before: string | undefined } | undefined; readonly rootBefore: string | undefined }> {
  const now = parseSddl(await withTarget(backend, real, { root: real }, (target) => target.read()))
  if (now.dacl === null) return { root: [], label: undefined, rootBefore: undefined }
  const { added } = mergeAces(now.dacl, projectAces(ids))
  const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
  const label = projectLabel()
  const labelSet = explicitLabel === undefined || !sameAce(explicitLabel, label)
  // What the folder was, where the grant will rewrite it (something from above passes in) and no record says yet.
  const ours = oursOnRoot(earlier?.root ?? [], unique([ids.groupSid, ...(earlier === undefined ? [] : [earlier.ids.groupSid])]))
  const rootBefore = earlier?.rootBefore === undefined && rewrittenRoot(now.dacl, { personSid: ids.personSid, accountSids }) !== undefined ? rootAsItWas(now.dacl, ours) : undefined
  return { root: added.map((entry) => entry.raw), label: labelSet ? { set: label.raw, before: explicitLabel?.raw } : undefined, rootBefore }
}

/**
 * Before a turn: look through the project again, and deny the group what it must not change on each protected path
 * (new ones, and those whose entries are gone), the folder's own entries checked again too. A path recorded before and
 * not found now has its entries taken off where it still is (it was renamed, or is no longer a repository), and stays
 * in the record where that fails or the folder could not be looked through whole.
 */
export async function refreshProject(backend: AclBackend, record: ProjectRecord, { now = Date.now(), scan = (path: string) => scanProject(path), linked: findLinked = findProjectLinkedFiles, knownOriginal, keep, projectRoots = [record.real], looked, accountSids = [], rootBefore: plannedBefore, relook, release = [] }: { now?: number; scan?: (path: string) => Promise<ProjectScan>; looked?: LinkedOutcome | undefined; release?: readonly string[] } & LinkedOptions & RootOptions = {}): Promise<GrantOutcome> {
  const failed: string[] = []
  // Held generations no command of which runs any more (`release`, their SIDs): their entries go in the folder's write
  // (after the look for hard links, as any write that carries entries down), and from the record once written.
  const releasing = new Set(release.map(normalSid).filter((sid) => sid !== normalSid(record.ids.projectSid)))
  const released = (text: string): boolean => releasing.has(parseAce(text).sid)
  const drop = releasing.size === 0 ? [] : unique([...record.root.filter(released), ...[...releasing].map((sid) => heldAce(sid).raw)])
  let held = record.held
  let root = record.root
  let label = record.label
  let rootBefore = record.rootBefore ?? plannedBefore
  let rootWritten = record.rootWritten
  let rootIdentity = record.rootIdentity
  const notes: string[] = []
  let linked = record.linked
  let linkedAgain = record.linkedAgain
  // The hard-linked files in a folder, kept from commands before anything is carried down through it (a write to a
  // folder carries its inheritable entries to all in it, a link made since the grant included). Where they could not
  // all be, the write is not made (and the folder's commands wait): it throws.
  const linkedUnder = async (folder: string | undefined): Promise<void> => {
    const links = await protectLinkedFiles(backend, record.real, record.ids.groupSid, linked ?? [], findLinked, { under: folder, knownOriginal, keep, projectRoots })
    linked = links.linked
    failed.push(...links.failed)
    if (folder === undefined || !links.whole) linkedAgain = !links.whole
    if (!links.whole) throw new Error(`${folder ?? record.real}: not written while hard links in it are not all kept from commands`)
  }
  // A link may have appeared after the previous scan, including the first hard link in a project. Always look before
  // marking the folder ready: skipping this when linked is already [] lets a moved granted file stay writable
  // through its new name (F-R3-SEC3-1). A grant that has just looked (`looked`, whole) is not looked through again.
  try {
    if (looked === undefined) await linkedUnder(undefined)
  } catch (error) {
    failed.push(`${record.real}: ${error instanceof Error ? error.message : String(error)}`)
    // Nothing is carried down while they are not: the record as it was, the folder's commands waiting.
    return { record: { ...record, linked, linkedAgain: true, refreshedAt: now }, failed: unique(failed), scan: { paths: [], folders: 0, partial: true, unreadable: [] } }
  }
  try {
    // The folder's own entries checked again, and rewritten where something from above passes in now (a folder above
    // it given Everyone's write since, say).
    // Hard links made since the look are kept from commands just before a write that carries entries down, and once
    // more just after it (E).
    const linkedSince = async (when: string): Promise<void> => {
      if (relook === undefined) return
      const since = await relook()
      if (since.files.length === 0 && !since.partial) return
      const caught = await protectLinkedFiles(backend, record.real, record.ids.groupSid, linked ?? [], async () => since, { under: record.real, knownOriginal, keep, projectRoots })
      linked = caught.linked
      notes.push(`${String(since.files.length)} hard-linked files made ${when} looked after`)
      if (!caught.whole) throw new Error(`hard links made ${when} could not all be kept from commands (${caught.failed.slice(0, 3).join('; ')})`)
    }
    const again = await writeRoot(backend, record.real, { wanted: projectAces(record.ids), drop, label: projectLabel(), rewrite: { personSid: record.ids.personSid, accountSids, groupSids: [record.ids.groupSid], ours: oursOnRoot(record.root, [record.ids.groupSid]), before: rootBefore }, before: () => linkedSince('since the folder was looked through') })
    if (again.written !== undefined || again.labelSet) await linkedSince("while the folder's permissions were written")
    if (again.written !== undefined && (rootBefore ?? again.rootBefore) !== undefined) {
      rootWritten = again.written
      rootIdentity ??= again.identity
    }
    root = unique([...root.filter((text) => !released(text)), ...again.added])
    if (releasing.size > 0) {
      const left = (held ?? []).filter((entry) => !releasing.has(normalSid(entry.sid)))
      held = left.length === 0 ? undefined : left
      notes.push(`${String(releasing.size)} earlier generation${releasing.size === 1 ? "'s" : "s'"} entries taken off (no command of ${releasing.size === 1 ? 'it' : 'them'} runs any more)`)
    }
    rootBefore ??= again.rootBefore
    if (again.labelSet) label = { set: projectLabel().raw, before: label?.before ?? again.labelBefore }
  } catch (error) {
    failed.push(`${record.real}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const found = await scan(record.real)
  failed.push(...found.unreadable.map((line) => `could not look in ${line}`))
  if (found.partial) failed.push(`${record.real} could not be looked through whole (too many files and folders): a .git past what was looked at would have no deny entry, so commands do not run there`)
  const before = new Map(record.protected.map((entry) => [entry.path.toLowerCase(), entry]))
  const paths: PathRecord[] = []
  const seen = new Set<string>()
  for (const entry of found.paths) {
    const earlier = before.get(entry.path.toLowerCase())
    seen.add(entry.path.toLowerCase())
    try {
      // A link the person made (left at its name): the deny on the link itself, nothing carried down.
      const link = entry.link === true
      // A record of a link (or not) at this name, where it is no longer that: its entries are on another object now.
      const sameKind = earlier !== undefined && (earlier.link === true) === link && (!link || earlier.identity === entry.identity)
      const { added } = await addToPath(backend, entry.path, protectedAces(entry, record.ids.groupSid), undefined, { root: record.real, before: entry.directory && !link ? () => linkedUnder(entry.path) : undefined, link })
      paths.push({ path: entry.path, added: unique([...(sameKind ? (earlier?.added ?? []) : []), ...added]), ...(link ? { link: true as const, ...(entry.identity === undefined ? {} : { identity: entry.identity }) } : {}) })
    } catch (error) {
      if (earlier !== undefined) paths.push(earlier)
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const whole = !found.partial && found.unreadable.length === 0
  for (const earlier of record.protected) {
    if (seen.has(earlier.path.toLowerCase())) continue
    if (!whole) {
      paths.push(earlier)
      continue
    }
    try {
      await removeFromPath(backend, earlier.path, earlier.added, [], undefined, { root: record.real, before: earlier.link === true ? undefined : () => linkedUnder(earlier.path), link: earlier.link === true })
    } catch (error) {
      paths.push(earlier)
      failed.push(`${earlier.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { record: { ...record, root, held, label, rootBefore, rootWritten, rootIdentity, protected: paths, linked, linkedAgain, refreshedAt: now }, failed: unique(failed), scan: found, notes }
}

/**
 * Give the person what a sandbox account made in a folder: its ownership. What a command made belongs to the account,
 * and where the folder is outside the person's profile, the person may change its permissions only through the entry
 * Fieldbook's grant gives them: so before that entry goes, the person becomes the owner (WRITE_OWNER, which that entry
 * holds, lets them). Links are neither followed nor changed. @returns how many changed hands, and what could not.
 */
export async function returnOwnership(backend: AclBackend, folder: string, owners: readonly string[], personSid: string, { fs = nodeScanFs, join = win32.join, strip = [] }: { fs?: ScanFs; join?: (...parts: string[]) => string; strip?: readonly string[] } = {}): Promise<{ readonly changed: number; readonly failed: readonly string[] }> {
  const failed: string[] = []
  if ((backend.owner === undefined || backend.setOwner === undefined) && backend.open === undefined) return { changed: 0, failed }
  if (owners.length === 0) return { changed: 0, failed }
  const theirs = new Set(owners.map(normalSid))
  // A command may also have given what it made entries or a label of its own (explicit, so not taken back with the
  // folder's): those naming the group, the accounts or a project (of any generation) go, and an explicit Low label.
  const named = new Set([...owners, ...strip].map(normalSid))
  const ours = (sid: string): boolean => named.has(sid)
  let changed = 0
  const visit = async (open: (path: string) => Promise<AclTarget>): Promise<void> => {
    const give = async (path: string): Promise<void> => {
      try {
        const target = await open(path)
        try {
          if (target.owner === undefined || target.setOwner === undefined) return
          if (!theirs.has(normalSid(await target.owner()))) return
          await target.setOwner(personSid)
          changed += 1
          const now = parseSddl(await target.read())
          const { acl, removed } = now.dacl === null ? { acl: null, removed: [] } : removeAces(now.dacl, (entry) => ours(entry.sid))
          const low = now.label?.aces.some((entry) => entry.type === 'ML' && isExplicit(entry) && entry.sid === LOW_LABEL_SID) === true
          if (removed.length > 0 || low) await target.write({ dacl: removed.length > 0 && acl !== null ? aclText('D', acl) : undefined, label: low ? 'S:' : undefined })
        } finally {
          target.close()
        }
      } catch (error) {
        if (!isGone(error) && failed.length < 20) failed.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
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
        // A folder that is gone has nothing to give back.
        if (!isGone(error) && failed.length < 20) failed.push(`${next}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      for (const entry of entries) {
        if (entry.link) continue
        const path = join(next, entry.name)
        await give(path)
        if (entry.directory) queue.push(path)
      }
    }
  }
  // Through one walk where the backend has it (each folder opened once, its files one after another), else each path
  // opened from the folder anew.
  const one = async (path: string): Promise<AclTarget> => {
    if (backend.open !== undefined) return backend.open(path, { root: folder })
    return {
      read: () => backend.read(path),
      write: (change) => backend.write(path, change),
      owner: backend.owner === undefined ? undefined : () => (backend.owner as (target: string) => Promise<string>)(path),
      setOwner: backend.setOwner === undefined ? undefined : (sid) => (backend.setOwner as (target: string, ownerSid: string) => Promise<void>)(path, sid),
      close: () => undefined,
    }
  }
  try {
    if (backend.walk !== undefined) await backend.walk(folder, visit)
    else await visit(one)
  } catch (error) {
    // The folder itself could not be opened for the walk (gone, or a link now).
    if (!isGone(error)) failed.push(`${folder}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { changed, failed }
}

/**
 * Take back what Fieldbook added to a project: its protected paths' entries, then the folder's own entries and label.
 * `groupSids`: every group SID Fieldbook's grants ever named (an earlier setup's too), whose entries on the protected
 * paths go whatever the record says. With `owners` (the sandbox accounts' SIDs), what they own there is the person's
 * first (returnOwnership). @returns what could not be taken back.
 */
export async function removeProjectAccess(backend: AclBackend, record: ProjectRecord, groupSids: readonly string[] = [record.ids.groupSid], owners: readonly string[] = [], { linked: findLinked = findProjectLinkedFiles, keep, knownOriginal, projectRoots = [record.real], volumePresent = defaultVolumePresent }: LinkedOptions & { readonly keep?: ((identity: string) => boolean) | undefined; readonly volumePresent?: ((path: string) => boolean) | undefined } = {}): Promise<RemovalOutcome> {
  // A project on a drive that is not there (unplugged): not taken for gone (its grant comes back with the drive).
  if (!volumePresent(record.real)) return { failed: [`${record.real}: its drive is not there; Fieldbook takes its permissions back once it is`], linked: [...(record.linked ?? [])] }
  const failed: string[] = []
  const notes: string[] = []
  const inner = record.inner ?? []
  // This folder's own SIDs (its generation's, one cut short, held ones, its earlier ones'), never another project's:
  // one nested in it keeps what names its own.
  const projectSids = ownProjectSids(record)
  if (owners.length > 0) failed.push(...(await returnOwnership(backend, record.real, owners, record.ids.personSid, { strip: [...groupSids, ...projectSids] })).failed)
  // Taking entries back carries the folder's entries down again: hard links made since the grant are protected (and
  // recorded) first, so that they too are put back as they were, never left with entries worked out from the project.
  // A look that is not whole takes nothing back (it is said, and the project stays recorded to try again).
  let linked = [...(record.linked ?? [])]
  try {
    const links = await protectLinkedFiles(backend, record.real, record.ids.groupSid, linked, findLinked, { knownOriginal, keep, groupSids, projectRoots })
    linked = links.linked
    failed.push(...links.failed)
    if (!links.whole) return { failed: [...failed, `${record.real}: nothing taken back while hard links in it are not all kept from commands`], linked }
  } catch (error) {
    if (!isGone(error)) return { failed: [...failed, `${record.real}: nothing taken back: ${error instanceof Error ? error.message : String(error)}`], linked }
  }
  for (const entry of record.protected) {
    try {
      await removeFromPath(backend, entry.path, entry.added, groupSids, undefined, { root: record.real, link: entry.link === true })
    } catch (error) {
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let rootGranted = true
  try {
    // Rewritten so that nothing from above passed in: its DACL put back as it was (inheriting again, so Windows carries
    // down afresh what it now inherits), with the label; Fieldbook's entries go with it.
    if (inner.length > 0) {
      const back = await restoreInner(backend, record.real, inner)
      failed.push(...back.failed)
      notes.push(...back.notes)
    }
    if (record.rootBefore !== undefined) notes.push(...(await restoreRoot(backend, record, groupSids, projectSids)))
    // A grant never finished (cut short): the folder is written again whatever is on it now. Any entry of its project
    // SIDs' goes, recorded or not (a new generation's write cut short).
    else await removeFromPath(backend, record.real, record.root, projectSids, record.label, { rewrite: record.refreshedAt === 0 || record.pendingGroupSid !== undefined || record.pendingProjectSid !== undefined, root: record.real })
    rootGranted = false
  } catch (error) {
    failed.push(`${record.real}: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Last, once nothing more is carried down: each hard-linked file as it was, but one another granted project still
  // links (it stays protected for that one). Through the project's own name only if its grant is gone.
  const left: LinkedRecord[] = []
  const places = projectPlaces(backend, projectRoots)
  for (const entry of linked) {
    // Another granted project still has it: not put back, and so still this project's too (kept with it if this
    // project is kept, so that it goes on counting for the other's turn).
    if (entry.identity !== undefined && keep?.(entry.identity) === true) {
      left.push(entry)
      continue
    }
    try {
      if ((await restoreLinked(backend, entry, record.real, groupSids, { projectRoots, rootGranted, places })) === 'kept') {
        left.push(entry)
        failed.push(
          rootGranted
            ? `${entry.path}: left protected: the folder's grant could not be taken back, and the file has no name outside the projects to be put back through`
            : `${entry.path}: left protected: none of its other names could be opened, and its name here is in another granted project or could not be written`,
        )
      }
    } catch (error) {
      left.push(entry)
      failed.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { failed, linked: left, notes }
}

/**
 * Put a project's folder's DACL back as it was before Fieldbook rewrote it (rootBefore: its own entries, its flags, so
 * that what it inherits, and what is in it, is worked out again from the folder above), and its label as
 * removeFromPath does (Fieldbook's own only): onto the folder it rewrote alone (rootIdentity), and only while its DACL
 * is still what Fieldbook last wrote (rootWritten). Where it is not (the person changed it since), only Fieldbook's
 * own entries go, and the rest is left as the person made it. A folder that is gone is left. @returns what to log.
 */
async function restoreRoot(backend: AclBackend, record: ProjectRecord, groupSids: readonly string[], projectSids: readonly string[]): Promise<string[]> {
  const real = record.real
  try {
    return await withTarget(backend, real, { root: real }, async (target) => {
      const identity = target.identity?.()
      if (record.rootIdentity !== undefined && identity !== undefined && identity !== record.rootIdentity) return [`${real} is not the folder whose permissions Fieldbook rewrote (another is at its name now): left as it is`]
      const text = await target.read()
      const now = parseSddl(text)
      let labelText: string | undefined
      if (record.label !== undefined) {
        const explicitLabel = now.label?.aces.find((entry) => entry.type === 'ML' && isExplicit(entry))
        if (explicitLabel !== undefined && sameAce(explicitLabel, parseAce(record.label.set))) labelText = `S:${record.label.before ?? ''}`
      }
      if (record.rootWritten === undefined || sameDacl(text, record.rootWritten)) {
        await target.write({ dacl: originalWrite(record.rootBefore ?? 'D:').dacl, label: labelText })
        return []
      }
      // Changed since: Fieldbook's entries alone taken off.
      if (now.dacl === null) return []
      const theirs = new Set(projectSids.map(normalSid))
      const ours = oursOnRoot(record.root, groupSids)
      const { acl } = removeAces(now.dacl, (entry) => ours(entry) && (!isProjectSid(entry.sid) || theirs.has(entry.sid)))
      await target.write({ dacl: aclText('D', acl), label: labelText })
      return [`${real}'s permissions were changed since Fieldbook rewrote them: only Fieldbook's entries were taken off, and the rest left as it is (it no longer inherits from the folder above)`]
    })
  } catch (error) {
    if (isGone(error)) return []
    throw error
  }
}

/** Whether the volume a path is on is there (Windows: its drive's root exists); elsewhere (tests' paths) always. */
function defaultVolumePresent(path: string): boolean {
  if (process.platform !== 'win32') return true
  return existsSync(win32.parse(path).root)
}

/** What taking a project back did: what failed, and its hard-linked files not put back (to keep recorded). */
export interface RemovalOutcome {
  readonly failed: string[]
  readonly linked: LinkedRecord[]
  /** What is worth saying in the log (a folder or file the person changed since, left as they made it). */
  readonly notes?: string[]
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
 * The folders on the way to one of Fieldbook's folders inside the person's profile (below the profile, above the
 * folder), each with FILE_READ_ATTRIBUTES and SYNCHRONIZE for the group (RIGHTS.folderOnTheWay: not inherited, no
 * listing): Node's realpath lstat's each one (W1: EPERM otherwise). Nothing for a folder outside the profile: "Users"
 * may read the folders on the way there. `home` and the folder are compared as given: setup gives both resolved.
 */
export function wayPlan(home: string, folder: string, groupSid: string): { readonly path: string; readonly aces: readonly Ace[] }[] {
  const homeKey = trimmed(home).toLowerCase()
  const target = trimmed(folder)
  if (!onDrive(target) || !onDrive(trimmed(home)) || !target.toLowerCase().startsWith(`${homeKey}\\`)) return []
  const steps: { path: string; aces: Ace[] }[] = []
  let at = trimmed(home)
  for (const part of target.slice(homeKey.length + 1).split('\\').slice(0, -1)) {
    at = win32.join(at, part)
    steps.push({ path: at, aces: [ace('A', [], RIGHTS.folderOnTheWay, groupSid)] })
  }
  return steps
}

/** The SIDs every sandbox account's token holds (Everyone, Authenticated Users, Users, INTERACTIVE). */
const EVERY_ACCOUNT_SIDS = new Set(['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4'])

const DENY_ACE_TYPES = new Set(['D', 'OD', 'XD'])

/** GENERIC_ALL, GENERIC_READ and GENERIC_EXECUTE: each, for a folder, gives FILE_READ_ATTRIBUTES and SYNCHRONIZE. */
const GENERIC_WAY = 0x10000000 | 0x80000000 | 0x20000000

/**
 * Whether a folder's DACL already lets the sandbox accounts reach it on the way to a project, by others' entries: an
 * entry that applies to the folder itself (not inherit-only) allows FILE_READ_ATTRIBUTES and SYNCHRONIZE (or a generic
 * read) to a SID every account holds, and none denies either to those or to the group. The group's own allow does not
 * count: such a folder is planned all the same (granting it again changes nothing), so that an entry written and not
 * recorded (a setup cut short) is recorded again.
 */
export function wayOpen(sddl: string, groupSid: string): boolean {
  const { dacl } = parseSddl(sddl)
  if (dacl === null) return true
  const group = normalSid(groupSid)
  let allowed = false
  for (const entry of dacl.aces) {
    if (entry.flags.includes('IO') || !(EVERY_ACCOUNT_SIDS.has(entry.sid) || entry.sid === group)) continue
    if (entry.mask === undefined) return false
    const generic = (entry.mask & GENERIC_WAY) !== 0
    if (DENY_ACE_TYPES.has(entry.type) && (generic || (entry.mask & RIGHTS.folderOnTheWay) !== 0)) return false
    if (entry.type === 'A' && entry.sid !== group && (generic || (entry.mask & RIGHTS.folderOnTheWay) === RIGHTS.folderOnTheWay)) allowed = true
  }
  return allowed
}

/** A plain path on a drive (`X:\…`): never a share (`\\server\share`), nor a `\\?\` or `\\.\` path. */
function onDrive(path: string): boolean {
  return /^[A-Za-z]:\\/.test(path)
}

/**
 * The folders on the way to a project, from the one under the top of its drive to the one holding it, but those that
 * are, or are in, a recorded project (`projectRoots`: they have that project's grant, inherited, and a command there
 * could put a link on the way to them).
 */
export function projectWayFolders(folder: string, projectRoots: readonly string[]): string[] {
  const target = trimmed(folder)
  // Not on a share (a mapped drive's real path is one: \\server\share\…): nothing there is read or written, so that
  // no folder name is ever taken for a server to connect to as the person.
  if (!onDrive(target)) return []
  const roots = projectRoots.map((root) => trimmed(root).toLowerCase())
  const inProject = (path: string): boolean => roots.some((root) => path.toLowerCase() === root || path.toLowerCase().startsWith(`${root}\\`))
  const folders: string[] = []
  let at = target.slice(0, 3)
  for (const part of target.slice(3).split('\\').filter((each) => each !== '').slice(0, -1)) {
    at = win32.join(at, part)
    if (!inProject(at)) folders.push(at)
  }
  return folders
}

/**
 * What the group needs on the way to a project, anywhere (W17763: Windows PowerShell takes no location from a folder,
 * and Node's realpath fails, where a folder on the way cannot be looked at; measured on Server 2019 for a project deep
 * in the profile): RIGHTS.folderOnTheWay on each folder on the way (projectWayFolders) whose DACL does not already let
 * the accounts reach it (wayOpen): the profile's folders, or a folder kept to its owner elsewhere. Read, not written.
 * @returns the steps (for grantReads), and the folders whose permissions could not be read.
 */
export async function projectWayPlan(backend: AclBackend, folder: string, groupSid: string, projectRoots: readonly string[]): Promise<{ readonly steps: readonly { readonly path: string; readonly aces: readonly Ace[] }[]; readonly failed: readonly string[] }> {
  const steps: { path: string; aces: Ace[] }[] = []
  const failed: string[] = []
  for (const path of projectWayFolders(folder, projectRoots)) {
    try {
      if (!wayOpen(await backend.read(path), groupSid)) steps.push({ path, aces: [ace('A', [], RIGHTS.folderOnTheWay, groupSid)] })
    } catch (error) {
      // Gone (a recorded project removed since): nothing to reach. A link (a mount point, a junction): never written
      // through, and not said each time either (the runner names a folder it cannot reach).
      if (isGone(error) || isLinkNow(error)) continue
      failed.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { steps, failed }
}

/** Reads with the steps' entries recorded as added, before they are written (a grant cut short is still taken back). */
export function withPlannedReads(reads: readonly PathRecord[], steps: readonly { readonly path: string; readonly aces: readonly Ace[] }[]): PathRecord[] {
  const byPath = new Map(reads.map((entry) => [entry.path.toLowerCase(), entry]))
  for (const step of steps) {
    const earlier = byPath.get(step.path.toLowerCase())
    byPath.set(step.path.toLowerCase(), { path: earlier?.path ?? step.path, added: unique([...(earlier?.added ?? []), ...step.aces.map((entry) => entry.raw)]) })
  }
  return [...byPath.values()]
}

/**
 * What the group may read outside projects: each folder whole (RX, inherited), and the folders on the way to it in
 * the person's profile (wayPlan).
 */
export function readPlan(home: string, folders: readonly string[], groupSid: string): { readonly path: string; readonly aces: readonly Ace[] }[] {
  const plan = new Map<string, { readonly path: string; readonly aces: readonly Ace[] }>()
  for (const folder of folders) {
    const target = trimmed(folder)
    plan.set(target.toLowerCase(), { path: target, aces: [ace('A', INHERIT, RIGHTS.readExecute, groupSid)] })
    for (const step of wayPlan(home, target, groupSid)) if (!plan.has(step.path.toLowerCase())) plan.set(step.path.toLowerCase(), step)
  }
  return [...plan.values()]
}

/**
 * Grant reads (readPlan), adding to what was recorded. @returns the new record's reads, and what failed.
 * @param own - Fieldbook's own folders among the plan's (its Node, DeepSeek Harness and the runner's folder: never the
 * person's): there an explicit entry of the plan's that is there already is recorded as added too. Setup gives
 * DeepSeek Harness's folder its entry before npm writes into it (install-dsh.ts, prepareFolder), so that each file
 * inherits it as it is made rather than all 95,000 being written again here; that entry is Fieldbook's, and is taken
 * back as one added here would be. On a folder of the person's, an entry that was there is theirs, and stays.
 */
export async function grantReads(backend: AclBackend, reads: readonly PathRecord[], plan: readonly { readonly path: string; readonly aces: readonly Ace[] }[], { own = [] }: { readonly own?: readonly string[] } = {}): Promise<{ readonly reads: PathRecord[]; readonly failed: string[] }> {
  const byPath = new Map(reads.map((entry) => [entry.path.toLowerCase(), entry]))
  const ours = new Set(own.map((folder) => trimmed(folder).toLowerCase()))
  const failed: string[] = []
  for (const step of plan) {
    try {
      const { added } = await addToPath(backend, step.path, step.aces, undefined, { exactIfFlat: true })
      const earlier = byPath.get(step.path.toLowerCase())
      // Once addToPath has written, every entry of the step is there as an explicit one: added now, or already.
      const recorded = ours.has(trimmed(step.path).toLowerCase()) ? step.aces.map((entry) => entry.raw) : added
      byPath.set(step.path.toLowerCase(), { path: step.path, added: unique([...(earlier?.added ?? []), ...recorded]) })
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
      // The entries Fieldbook added, and its group's entries that are not carried down (the attributes on the folders
      // on the way): never a carried-down one of the group's that was not added here (a project's own grant, where the
      // folder is a project as well, whose removal may have been held back for its hard-linked files).
      await removeFromPath(backend, entry.path, entry.added, groupSids, undefined, { exactIfFlat: true, sidsFlatOnly: true })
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
