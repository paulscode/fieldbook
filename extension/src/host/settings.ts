// The `fieldbook.*` settings (PLAN §4.11) that the host reads, as the host takes them. Anything not valid is the
// default: a hand-edited settings.json cannot make the host misbehave.
import type { SubagentSetting } from '@fieldbook/shared'
import type { Mode } from '../shared/model.ts'
import type { HostSettings } from './host.ts'

/** The modes a setting may name for new sessions. Full access is chosen each time, never by a setting. */
const MODES: readonly Mode[] = ['edit', 'askBeforeEdits', 'plan']

/** Read the settings through a getter like VS Code's `WorkspaceConfiguration.get`. */
export function readSettings(get: (key: string) => unknown): HostSettings {
  const mode = get('defaultMode')
  const showThinking = get('showThinking')
  const flag = (key: string, fallback: boolean): boolean => {
    const value = get(key)
    return typeof value === 'boolean' ? value : fallback
  }
  const home = get('home')
  const notify = get('notify')
  const budget = get('sessionBudgetTokens')
  return {
    defaultMode: MODES.includes(mode as Mode) ? (mode as Mode) : 'edit',
    allowFullAccess: get('allowFullAccess') === true,
    thinking: get('thinking') === 'on',
    attachOpenFile: flag('attachOpenFile', true),
    attachSelection: flag('attachSelection', true),
    saveBeforeTurn: flag('saveBeforeTurn', true),
    sendWithEnter: flag('sendWithEnter', true),
    showThinking: showThinking === 'open' || showThinking === 'hidden' ? showThinking : 'folded',
    home: typeof home === 'string' ? home : '',
    goals: get('goals') === 'on',
    subagents: subagentSetting(get('subagents')),
    workflows: get('workflows') === 'on',
    notify: notify === 'never' || notify === 'always' ? notify : 'whenHidden',
    sessionBudgetTokens: typeof budget === 'number' && Number.isSafeInteger(budget) && budget >= 1000 ? budget : DEFAULT_BUDGET,
    stopOlderCommandsOnNewSession: get('windows.stopOlderCommandsOnNewSession') === true,
    unwatchedFolders: get('windows.unwatchedFolders') === 'renewAfterTurns' ? 'renewAfterTurns' : 'renewBeforeCommands',
  }
}

/** When "Continue in a new session" is suggested, in tokens, unless the settings say otherwise (PLAN §4.8). */
export const DEFAULT_BUDGET = 60_000

/** The most subagents at one time a setting may allow: dsh's own default for `maxActiveSubagents`. */
export const MAX_SUBAGENTS = 8

/** `auto`, `off`, or a whole number of subagents at one time (`"2"` is read as 2; above 8, 8); anything else is `auto`. */
function subagentSetting(value: unknown): SubagentSetting {
  if (value === 'off') return 'off'
  const count = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : undefined
  // dsh's own most, for a number above it.
  return count !== undefined && Number.isSafeInteger(count) && count >= 0 ? Math.min(count, MAX_SUBAGENTS) : 'auto'
}

/**
 * The settings a repository's own `.vscode/settings.json` (or a folder's) may not widen: goals, subagents and workflows
 * let the agent carry on, or start more conversations, by itself. Only the person's own value is read for them.
 */
export const PERSON_ONLY = ['goals', 'subagents', 'workflows'] as const

/**
 * VS Code's proxy setting (`http.proxy`) as it may be shown: its user and password left out, that is everything up to
 * the last `@` (a password may hold an `@`, or a `/`, of its own), with or without a scheme. `undefined` when none is set.
 */
export function proxyShown(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const text = value.trim()
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text)?.[0] ?? ''
  const rest = text.slice(scheme.length)
  const shown = `${scheme}${rest.slice(rest.lastIndexOf('@') + 1)}`
  return shown === scheme ? undefined : shown
}
