// "Always allow" (PLAN §4.5, A13): rules the person makes, each for one file in one folder, under which the host
// answers "Allow once" for them when the agent's file tools ask to change that file in "Ask before edits".
//
// dsh has no such thing at the pin (its approvals are one-shot: `allowed-once` or `rejected`), so the rule is
// Fieldbook's: kept in VS Code's global storage (outside every project, where the agent's sandboxed commands cannot
// write), made only in VS Code's own dialog, listed and removed with "Fieldbook: Manage Always-Allow Rules". A rule
// covers an edit or a write by the file tools, never a command (A13: an approved command runs whatever the project's
// scripts say at that moment), never a change outside the folder, never a file other programs run on their own
// (`.git`, `.vscode`, … — the guard's list), and never in another mode: in "Edit this folder" such a change does not
// ask, and in Plan nothing should change.
import { lstat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isSafeRelative } from '@fieldbook/shared'
import type { ApprovalItem, Mode } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'
import { isInside, realPathOf } from '../paths.ts'
import { isProtectedPath } from './protected.ts'
import type { Confirmation } from './confirm.ts'

/** Where the rules are remembered: VS Code's global storage, for every window. */
export const RULES_KEY = 'fieldbook.alwaysAllowRules'

/** Where the approvals a rule answered are remembered, so that the transcript says so when the session is read again. */
export const BY_RULE_KEY = 'fieldbook.allowedByRule'

/** Where the web asks answered for the person in a folder that searches without asking are remembered. */
export const BY_FOLDER_KEY = 'fieldbook.allowedByFolder'

/** The most rules kept; the oldest go first. */
export const MAX_RULES = 200

/** The file tools a rule covers: dsh's `edit` and `write` (Fieldbook's presets mount no other that changes a file). */
export const RULE_TOOLS: readonly string[] = ['edit', 'write']

/** The one mode a rule works in. */
export const RULE_MODE: Mode = 'askBeforeEdits'

/** One rule: a file, by its path relative to the folder, in one folder, by the folder's real path. */
export interface AlwaysAllowRule {
  readonly folder: string
  readonly path: string
  /** When it was made, in ms since 1970. */
  readonly created: number
}

/** The rules, from what VS Code's global storage holds: only entries in the rule's form, at most MAX_RULES. */
export function parseRules(saved: string | undefined): AlwaysAllowRule[] {
  if (saved === undefined) return []
  let value: unknown
  try {
    value = JSON.parse(saved)
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const rules: AlwaysAllowRule[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const { folder, path, created } = entry as Record<string, unknown>
    if (typeof folder !== 'string' || !isAbsolute(folder) || typeof path !== 'string' || !isSafeRelative(path) || isProtectedPath(path, undefined) || isProtectedPath(path.toLowerCase(), undefined)) continue
    if (rules.some((rule) => rule.folder === folder && rule.path === path)) continue
    rules.push({ folder, path, created: typeof created === 'number' && Number.isFinite(created) ? created : 0 })
  }
  return rules.slice(-MAX_RULES)
}

/** The rules as VS Code's global storage keeps them. */
export function serializeRules(rules: readonly AlwaysAllowRule[]): string {
  return JSON.stringify(rules.slice(-MAX_RULES))
}

/**
 * Whether an approval, as the panel shows it, is one a rule can be made of, or answered by: by what its item says.
 * The host also looks at the file on disk (ruleTarget) before it makes a rule or answers by one.
 */
export function ruleCandidate(item: ApprovalItem, mode: Mode | undefined): boolean {
  return (
    item.state === 'waiting' &&
    item.callKnown &&
    mode === RULE_MODE &&
    RULE_TOOLS.includes(item.toolName) &&
    item.confirmation === undefined &&
    !item.fullAccess &&
    item.runsIn === undefined &&
    item.path !== undefined &&
    isAbsolute(item.path) &&
    !item.outsideFolder &&
    item.realPath === undefined &&
    item.pathUnclear !== true
  )
}

/**
 * The file a rule is for, as it is on disk now: its path relative to the session's folder, both real; or why not.
 * Refused: a path that leads outside the folder, or through a link anywhere on the way (a rule is for one file, not
 * where a link leads), a file that is not a plain file, a file other programs run (`.git`, `.vscode`, …), and a folder
 * that holds VS Code's global storage, the folder above this extension's own (`storage`), where the rules themselves are.
 */
export async function ruleTarget(path: string, sessionFolder: string, storage: string | undefined): Promise<{ readonly folder: string; readonly path: string } | { readonly refused: string }> {
  if (!isAbsolute(path) || !isAbsolute(sessionFolder)) return { refused: 'its path is not absolute' }
  // dsh lets the system walk a `..` through any link on the way: what it names cannot be told by its spelling.
  if (/(?:^|\/)\.\.(?:\/|$)/.test(path)) return { refused: 'its path has a ".." in it, so where it lands cannot be told from its name' }
  const [folder, real] = await Promise.all([realPathOf(sessionFolder), realPathOf(path)])
  if (folder === undefined || real === undefined) return { refused: "the session's folder cannot be found" }
  // VS Code keeps the rules in its global state (state.vscdb), in the folder above this extension's own storage.
  if (storage !== undefined && isInside(dirname(storage), folder)) return { refused: "this folder holds VS Code's global storage, where the rules are kept" }
  // As written and as it really is, the same place in the folder: no link on the way, nor the file itself a link.
  const named = relative(sessionFolder, path).split(sep).join('/')
  const inFolder = relative(folder, real).split(sep).join('/')
  if (named !== inFolder || !isSafeRelative(inFolder)) return { refused: 'it is outside the folder, or reached through a link' }
  try {
    const status = await lstat(join(folder, ...inFolder.split('/')))
    if (!status.isFile()) return { refused: 'it is not a plain file' }
  } catch (error) {
    // A file the tool would make: its folder was looked at above.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { refused: 'it cannot be looked at' }
  }
  // Named in any case, as the guard names them (a file system may not tell the cases apart).
  if (isProtectedPath(inFolder, undefined) || isProtectedPath(inFolder.toLowerCase(), undefined)) return { refused: 'other programs run what is in it' }
  return { folder, path: inFolder }
}

/** Whether a rule covers a file. */
export function covers(rules: readonly AlwaysAllowRule[], target: { readonly folder: string; readonly path: string }): boolean {
  return rules.some((rule) => rule.folder === target.folder && rule.path === target.path)
}

/** VS Code's dialog in which the person makes a rule. */
export function ruleConfirmation(target: { readonly folder: string; readonly path: string }): Confirmation {
  const path = showControls(target.path)
  return {
    message: `Always allow the agent to change ${path}?`,
    detail: [
      `In ${showControls(target.folder)}, whenever a session is in "Ask before edits" and the agent's file tools ask to edit or write ${path}, Fieldbook will answer "Allow once" for you, and the conversation will say "Allowed by your rule". This change is allowed now too.`,
      '',
      'A rule never covers a command, a change to any other file or outside this folder, or a file other programs run on their own (.git, .vscode, .envrc and the like). The agent may then change this file as it likes: Review and Undo still show and undo each turn.',
      '',
      'Remove it with "Fieldbook: Manage Always-Allow Rules".',
    ].join('\n'),
    action: 'Always allow this file',
  }
}

/** A rule as VS Code's list of them shows it. */
export function ruleLabel(rule: AlwaysAllowRule): { readonly label: string; readonly description: string } {
  const folderName = rule.folder.split(sep).filter((part) => part !== '').at(-1) ?? rule.folder
  const made = rule.created > 0 ? `, since ${new Date(rule.created).toLocaleDateString()}` : ''
  return { label: showControls(rule.path), description: `in ${showControls(folderName)} (${showControls(rule.folder)})${made}` }
}

/** The key under which an approval a rule answered is remembered: its session and its call. */
export function byRuleKey(sessionId: string, callId: string): string {
  return `${sessionId}\n${callId}`
}
