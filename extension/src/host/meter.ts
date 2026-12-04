// The context meter is about time as well as space (PLAN §4.8): past a soft budget the panel suggests "Continue in a
// new session", which asks the model for a summary and starts a fresh session from it; and "Compact now" (dsh's own
// compaction, between turns) says what it costs before it starts.
import type { PromptPart } from '@fieldbook/shared'
import type { PanelNotice } from '../shared/model.ts'
import { showControls } from '../shared/text.ts'
import { readTime, roundTokens } from './context/estimate.ts'

/** What Fieldbook asks the agent for, to continue in a new session: its own words, sent as the person's message. */
export const HANDOFF_REQUEST =
  'Fieldbook will continue this work in a new session, which starts from what you write now. Write a summary for it: the goal, what was done and where things stand (the files changed, the decisions taken, what failed and why), and what is left to do, with the files and commands that matter. Write only the summary, and change nothing.'

/** Fieldbook's own line before the summary a new session starts from. */
export const HANDOFF_PROMPT = 'Continue the work of an earlier session. Its agent summarised it as below, when I chose to continue in a new session.'

/**
 * The prompt a session continued from another starts with: Fieldbook's line, then the agent's summary quoted line by
 * line, named as the agent's. The person wrote none of its words: they are never sent as theirs.
 */
export function handoffPrompt(summary: string): PromptPart[] {
  // Every line break a reader of Markdown takes for one is a line of the quote, so that none of the summary stands outside it.
  const quoted = showControls(summary.replace(/\r\n|[\r\v\f\u0085\u2028\u2029]/g, '\n').replace(/\t/g, '  '))
    .trim()
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n')
  return [{ type: 'text', text: `${HANDOFF_PROMPT}\n\nThe earlier agent's summary, as it wrote it:\n\n${quoted}` }]
}

/** "about 4 min": how long the server takes to read so many tokens again, when its speed is known. */
function rereadWords(tokens: number, readsPerSecond: number | undefined): string {
  const time = readTime(tokens, readsPerSecond)
  return time === undefined ? '' : `, about ${time} to read again`
}

/** The budget hint (PLAN §4.8, §4.12): the session is long, and starting fresh will be faster. */
export function budgetNotice(used: number, readsPerSecond: number | undefined, canCompact: boolean, canContinue = true): PanelNotice {
  return {
    id: 'budget',
    tone: 'info',
    text: `This session is long (about ${roundTokens(used)} tokens${rereadWords(used, readsPerSecond)} whenever the server has forgotten it). Starting fresh will be faster.`,
    actions: [...(canContinue ? [{ id: 'continueNew' as const, label: 'Continue in a new session' }] : []), ...(canCompact ? [{ id: 'compactNow' as const, label: 'Compact now' }] : []), { id: 'dismissBudget', label: 'Not now' }],
  }
}

/** VS Code's dialog before "Compact now": what it costs here, before it starts (PLAN §3.4). */
export function compactDialog(used: number | undefined, readsPerSecond: number | undefined): { readonly message: string; readonly detail: string; readonly action: string } {
  const size = used === undefined ? 'the conversation' : `the conversation (about ${roundTokens(used)} tokens${rereadWords(used, readsPerSecond)})`
  return {
    message: 'Compact this conversation now?',
    detail: [
      `The server reads ${size} and writes a summary of it, which can take a few minutes; the session then goes on from the summary and its newest part, which the server reads again.`,
      'The agent loses the middle of long tool results it read before (it reads them again when it needs them). The agent also compacts by itself when a session nears the model\'s limit.',
    ].join('\n\n'),
    action: 'Compact now',
  }
}

/** What the panel says while the agent writes the summary a new session will start from. */
export const HANDOFF_WAITING = 'The agent is writing a summary of this session; a new session starts from it once the turn ends.'
