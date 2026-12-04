// The `fieldbook.*` settings (PLAN §4.11) that the MVP reads, as the host takes them. Anything not valid is the
// default: a hand-edited settings.json cannot make the host misbehave.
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
  }
}
