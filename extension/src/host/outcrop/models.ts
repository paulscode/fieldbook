// The server's model, as a choice (DESIGN-model-choice §2.2–§2.6): the server menu's Model section, the dialog before
// a switch, the switch's progress and outcome, and the notices when the model changed under a session or holds less
// than the agent counts on.
//
// The server runs one model for everyone, so the choice is the server's, never a session's: sessions keep asking for
// the server's own name, and a switch by anyone never fails a turn. Fieldbook only asks the server to switch
// (`POST /v1/outcrop/switch`), where the server lets this computer's token, and says what that costs. Everything here
// comes from the status; a server older than the model choice sends none of it, and then there is no Model section.
import type { OutcropLastSwitch, OutcropPreset, OutcropStatus, OutcropSwitch, OutcropSwitchRequest, SwitchBy } from '@fieldbook/shared'
import type { Action, ModelChoice, ModelOption, PanelNotice } from '../../shared/model.ts'
import { readTime } from '../context/estimate.ts'

/** The models' full names, for the brackets of one that does not run. */
const FULL_NAMES: Readonly<Record<string, string>> = { 'qwen3.8-27b': 'Qwen3.8-27B', 'qwen3.8-flash-next': 'Qwen3.8-Flash-Next' }

/**
 * What each model trades against the other, in Fieldbook's own words (the status's `summary` is the preset's
 * description, not a comparison). From Fieldbook's evaluation on two M6000s: one run per task, so "steadier", never
 * "better" (DESIGN-model-choice §1).
 */
const TRADES: Readonly<Record<string, string>> = {
  'qwen3.8-27b':
    "Steadier on open-ended work: in Fieldbook's test it took far fewer steps there and passed the same tasks. Slower at every step: it reads prompts about 40% slower and writes about half as fast, so a small edit takes 2–3 times as long.",
  'qwen3.8-flash-next':
    "Faster at every step: it reads prompts about 40% faster and writes about twice as fast, so a small edit takes a third to a half of the time. In Fieldbook's test it passed the same tasks, but took more steps on open-ended work.",
}

/** What a model Fieldbook has no words for trades: nothing it can say. */
const NEUTRAL_TRADE = 'Another model this server can run.'

/** Below this many tokens a conversation, agent sessions are summarised often (D9). */
const SMALL_CONTEXT = 65_536

/** The switch's own time when the server has not said one: about 30 s on the two-card servers measured. */
export const USUAL_SWITCH_S = 30

/** One model of the server: its presets, in the status's order. */
interface ModelGroup {
  readonly id: string
  readonly label: string
  readonly presets: readonly OutcropPreset[]
}

/** The server's models, from its presets: none (no Model section) unless the status names two models or more. */
function groups(status: OutcropStatus): ModelGroup[] {
  const found = new Map<string, OutcropPreset[]>()
  for (const preset of status.presets ?? []) {
    if (preset.modelId === null || preset.name === null) continue
    found.set(preset.modelId, [...(found.get(preset.modelId) ?? []), preset])
  }
  return [...found].map(([id, presets]) => ({ id, label: presets.find((preset) => preset.label !== null)?.label ?? id, presets }))
}

/** The preset a switch to this model asks for: the one that runs at boot, else its first (as the server takes a model's ID). */
function targetOf(group: ModelGroup): OutcropPreset | undefined {
  return group.presets.find((preset) => preset.isDefault === true) ?? group.presets[0]
}

export interface ModelChoiceInput {
  readonly status: OutcropStatus | null | undefined
  /** A session of this computer has a turn running. */
  readonly runningHere: boolean
  /** A switch this window asked for is still under way: no second one is offered. */
  readonly switchingHere?: boolean | undefined
  /** Where the server's Outcrop console is, it said: "Open the console" is offered. */
  readonly consoleKnown: boolean
  /** The last refusal of a switch asked from here, for when the server may switch. */
  readonly refusal?: { readonly reason: string | null; readonly retryAt: number | null } | undefined
  /** The progress or outcome of a switch, in words, for under the section. */
  readonly progress?: string | undefined
  /** ms since 1970. */
  readonly now: number
}

/**
 * The server menu's Model section: each model, what runs, what the other trades, and "Switch the server to …" where
 * this computer may. `undefined` (no section) on a server with one model, or one older than the model choice.
 */
export function modelChoice(input: ModelChoiceInput): ModelChoice | undefined {
  const status = input.status
  if (status === null || status === undefined) return undefined
  const models = groups(status)
  if (models.length < 2) return undefined
  const runningPreset = status.presets?.find((preset) => preset.running === true)
  const running = models.find((group) => group.presets.includes(runningPreset as OutcropPreset)) ?? models.find((group) => group.id === status.engine.runningModel)
  const options = models.map((group): ModelOption => {
    if (group === running) {
      const preset = runningPreset ?? group.presets[0]
      return { label: group.label, detail: preset?.name ?? status.engine.preset ?? group.id, running: true, about: runningAbout(preset, status), note: atOnceNote(preset) }
    }
    const target = targetOf(group)
    const base = { label: group.label, detail: FULL_NAMES[group.id] ?? group.id, running: false, about: otherAbout(group, target, runningPreset), note: atOnceNote(target) }
    if (target?.name === null || target?.name === undefined) return base
    return { ...base, ...offer(group, target.name, target.canRun, status, input) }
  })
  return { models: options, progress: input.progress }
}

/** The running model: its measured speeds, where the server has them. */
function runningAbout(preset: OutcropPreset | undefined, status: OutcropStatus): string {
  const reads = measured(preset?.speed.readsTokS ?? status.speed.readsTokS)
  const writes = measured(preset?.speed.writesTokS ?? status.speed.writesTokS)
  if (reads !== null && writes !== null) return `Reads about ${figure(reads)} tokens a second, writes about ${figure(writes)}.`
  if (reads !== null) return `Reads about ${figure(reads)} tokens a second.`
  return writes !== null ? `Writes about ${figure(writes)} tokens a second.` : ''
}

/** A model that does not run: what it trades, then its context and how many conversations it keeps, beside what runs. */
function otherAbout(group: ModelGroup, target: OutcropPreset | undefined, running: OutcropPreset | undefined): string {
  const parts: string[] = [TRADES[group.id] ?? NEUTRAL_TRADE]
  const figures: string[] = []
  const context = target?.context ?? null
  if (context !== null) figures.push(context === running?.context ? `Same context (${tokens(context)} tokens)` : `Holds ${tokens(context)} tokens a conversation${running?.context === null || running?.context === undefined ? '' : ` (now ${tokens(running.context)})`}`)
  const kept = target?.keptReady ?? null
  const keptNow = running?.keptReady ?? null
  if (kept !== null) figures.push(keptNow !== null && Math.abs(kept - keptNow) <= 1 ? 'keeps about as many conversations ready' : `keeps about ${kept} ${kept === 1 ? 'conversation' : 'conversations'} ready`)
  if (figures.length > 0) parts.push(`${upperFirst(figures.join('; '))}.`)
  const reads = measured(target?.speed.readsTokS ?? null)
  const writes = measured(target?.speed.writesTokS ?? null)
  if (reads !== null && writes !== null) parts.push(`Measured on this server: reads about ${figure(reads)} tokens a second, writes about ${figure(writes)}.`)
  return parts.join(' ')
}

/** A preset run several conversations at once (dense with four slots): what that gives and costs. Fieldbook never offers it (D12). */
function atOnceNote(preset: OutcropPreset | undefined): string | undefined {
  const atOnce = preset?.atOnce ?? null
  if (atOnce === null || atOnce <= 1) return undefined
  const context = preset?.context ?? null
  const many = `${upperFirst(countWord(atOnce))} conversations at once: subagents run together with the agent`
  if (context === null) return `${many}.`
  if (context >= SMALL_CONTEXT) return `${many}; each conversation holds ${tokens(context)} tokens.`
  return `${many}, but each conversation holds only ${tokens(context)} tokens${atOnce >= 4 ? ' and writes at 9–13 tokens a second' : ''}. Long sessions are summarised often.`
}

/** The switch button, or why not, for a model that does not run. */
function offer(group: ModelGroup, preset: string, canRun: true | string | null, status: OutcropStatus, input: ModelChoiceInput): Pick<ModelOption, 'switchTo' | 'why' | 'actions'> {
  const consoleAction: Action[] = input.consoleKnown ? [{ id: 'openServerConsole', label: 'Open the console' }] : []
  if (typeof canRun === 'string') return { why: notRunnable(group.label, canRun) }
  const may = status.you.maySwitch
  const button = (enabled: boolean, why?: string): Pick<ModelOption, 'switchTo' | 'why' | 'actions'> => ({ switchTo: { preset, enabled }, why })
  if (may === null) return { why: 'This server cannot be switched from Fieldbook (its Outcrop is older than that). Its owner can switch it in the Outcrop console.', actions: consoleAction }
  if (may === 'scope') {
    return {
      why: 'This computer may not switch the server\'s model. Its owner can switch it in the Outcrop console, or allow this computer to: pair it again asking for that (How to allow it), or give its token "Switch the model" in the console (Tokens).',
      actions: [{ id: 'pairForSwitch', label: 'How to allow it' }, ...consoleAction],
    }
  }
  if (may === 'disabled') return { why: "This server's owner does not let apps switch its model (Apps may switch the model is off). It can be switched in the Outcrop console.", actions: consoleAction }
  if (input.switchingHere === true) return button(false, 'The switch asked from here is still under way.')
  if (input.runningHere) return button(false, 'Wait for the running turn to finish, or stop it.')
  if (may === true) return button(true)
  if (may === 'others_recent') {
    const retryAt = input.refusal?.reason === 'others_recent' ? input.refusal.retryAt : null
    const when = retryAt === null || retryAt * 1000 <= input.now ? '' : ` It may switch from about ${clock(retryAt * 1000)}, unless they use it again.`
    return { ...button(false, `Someone else has used this server in the last 5 minutes, so Fieldbook does not switch it from under them. Switch it in the Outcrop console if they agree.${when}`), actions: consoleAction }
  }
  if (may === 'busy') return button(false, 'An answer is running or waiting on the server, and it switches only while nothing runs. It can be asked once that has finished.')
  if (may === 'switching') return button(false, 'The server is switching already.')
  if (may === 'not_ready') return button(false, 'The server is not ready: it is starting, or stopped.')
  return button(false, `The server does not let this computer switch its model now (${may}).`)
}

function notRunnable(label: string, why: string): string {
  if (why === 'not downloaded') return `${label} is not downloaded on this server.`
  if (why === "only the boot preset's model is kept") return `${label} is not on this server: it keeps only the boot preset's model.`
  return `${label} cannot run on this server now: ${why}.`
}

// --- The dialog before a switch ---

export interface SwitchDialogInput {
  readonly host: string
  readonly label: string
  /** The preset that runs now, and the one the server starts with. */
  readonly runningPreset: string | null
  readonly bootPreset: string | null
  /** About how long the switch takes, in seconds, where the server said before. */
  readonly estimateS: number | undefined
  /** The open session's size, and how fast the new model reads, for what its next step costs. */
  readonly tokens: number | undefined
  readonly readsPerSecond: number | undefined
}

/** VS Code's modal dialog before a switch: it changes the model for everyone, and what that costs. */
export function switchDialog(input: SwitchDialogInput): { readonly message: string; readonly detail: string; readonly action: string } {
  const seconds = Math.max(1, Math.round(input.estimateS ?? USUAL_SWITCH_S))
  const time = input.tokens === undefined || input.tokens <= 0 ? undefined : readTime(input.tokens, input.readsPerSecond)
  const reread = `Every conversation's prompt is then read again on the new model${time === undefined ? '' : ` (this session: about ${time})`}.`
  const back =
    input.runningPreset === null
      ? 'It stays so until someone switches it again, or the server restarts.'
      : input.bootPreset === null || input.bootPreset === input.runningPreset
        ? `The server goes back to ${input.runningPreset} only when someone switches it back, or when it restarts.`
        : `The server goes back to ${input.runningPreset} only when someone switches it back; when it restarts, it starts ${input.bootPreset}.`
  return {
    message: `Switch ${input.host} to ${input.label}?`,
    detail: `This changes the model for everyone using this server, not just this session. It takes about ${seconds} s. The server switches only while no answer is running or waiting and nobody else has used it in the last 5 minutes: it stops no one's answer, and gives up if someone starts one meanwhile. ${reread} ${back}`,
    action: 'Switch',
  }
}

// --- While it switches, and after ---

/** A switch asked from here: what for, and when. */
export interface AskedSwitch {
  readonly preset: string
  /**
   * When the server took it, by the server's own clock (the 202's `started_at`, seconds since 1970): compared only
   * with the server's own times. Null when it did not say: then only the request's ID ties the outcome to it.
   */
  readonly at: number | null
  readonly requestId: number | null
}

const PHASE_WORDS: Readonly<Record<string, string>> = {
  waiting: "waiting for the server's console to take it",
  plan: 'getting ready',
  hold: 'holding new requests',
  drain: 'letting a running answer finish',
  stop: 'stopping the model that ran',
  start: 'starting the new model',
  load: 'loading the model',
  ready: 'almost ready',
  restore: 'it failed, and the model that ran starts again',
}

const BY_WORDS: Readonly<Record<SwitchBy, string>> = { you: '', 'another app': ' (another app)', 'the server': " (the server's owner)" }

/**
 * "Switching the server to dense (another app): loading the model · about 30 s": the status line while requests wait
 * for a switch, and the switch's notice. `undefined` without the switch's details (an older server): the caller says
 * its own words.
 */
export function switchingText(status: OutcropStatus | null | undefined): string | undefined {
  const running = status?.engine.switch
  if (running === null || running === undefined) return undefined
  return describeSwitch(running)
}

function describeSwitch(running: OutcropSwitch): string {
  const by = running.by === null ? '' : BY_WORDS[running.by]
  const phase = running.phase === null ? undefined : PHASE_WORDS[running.phase]
  const estimate = running.estimateS === null ? '' : ` · about ${Math.max(1, Math.round(running.estimateS))} s`
  return `Switching the server to ${running.to}${by}${phase === undefined ? '' : `: ${phase}`}${estimate}`
}

/** The refusal's reason, in words: after "The server did not switch to dense: ". */
export function refusalWords(reason: string | null, message: string | null, retryAt: number | null): string {
  switch (reason) {
    case 'scope':
      return "this computer's token may not switch the server's model."
    case 'disabled':
      return "the server's owner does not let apps switch its model (Apps may switch the model is off)."
    case 'busy':
      return 'an answer was running or waiting on the server. Ask again once it has finished.'
    case 'others_recent':
      return `someone else has used the server in the last 5 minutes, so it does not switch from under them${retryAt === null ? '' : `; it may from about ${clock(retryAt * 1000)}, unless they use it again`}. The Outcrop console can switch it if they agree.`
    case 'switching':
      return 'another switch is under way.'
    case 'not_ready':
      return 'the server is not ready: it is starting, or stopped.'
    case 'same':
      return 'it runs that already.'
    case 'not_downloaded':
      return 'its model is not downloaded on the server.'
    case 'boot_only':
      return "the server keeps only the boot preset's model."
    case 'low_ram':
      return "the model would not fit in the server's free memory now."
    case 'gateway':
      return "the server's console could not reach its gateway. Nothing changed."
    case 'rate':
      return 'the server allows one switch a minute. Ask again in a minute.'
    case 'unavailable':
      return 'the server cannot write its database now. Ask again shortly.'
    case 'unknown':
      return 'the server does not know that preset.'
    default:
      return message === null ? 'the server did not say why.' : `${message.replace(/\.?\s*$/, '')}.`
  }
}

export interface SwitchNoticeInput {
  readonly status: OutcropStatus | null | undefined
  readonly asked: AskedSwitch | undefined
  /** The open session's size, for what its next step costs on the new model. */
  readonly tokens: number | undefined
}

/** Whether the switch asked from here has ended, one way or another, as the status says. */
export function switchEnded(status: OutcropStatus | null | undefined, asked: AskedSwitch): boolean {
  const state = requestOf(status, asked)?.state
  return state === 'refused' || state === 'failed' || state === 'expired' || (status?.engine.switch === null && lastOf(status, asked) !== undefined)
}

/**
 * The switch's notice (§2.5): anyone's switch while it runs; then how the one asked from here ended: done, refused
 * (with the reason), failed (the server runs what it ran), or never taken.
 */
export function switchNotice(input: SwitchNoticeInput): PanelNotice | undefined {
  const { status, asked } = input
  const running = status?.engine.switch
  if (running !== null && running !== undefined) return notice('info', `${describeSwitch(running)}. New requests wait until it's done.`)
  if (asked === undefined) return undefined
  const request = requestOf(status, asked)
  const last = lastOf(status, asked)
  if (request?.state === 'refused') return notice('warning', `The server did not switch to ${asked.preset}: ${refusalWords(request.reason, null, null)}`)
  if (request?.state === 'expired') return notice('warning', `The server did not take the request to switch to ${asked.preset}: its console did not answer within 30 seconds. Nothing changed.`)
  if (request?.state === 'failed' || last?.ok === false) {
    const error = last?.error ?? null
    const now = status?.engine.preset ?? null
    const runsAgain = error !== null && /runs again|did not start again/.test(error)
    const tail = runsAgain || now === null || now === asked.preset ? '' : ` The server runs ${now}.`
    return notice('warning', `The switch to ${asked.preset} failed: ${error === null ? 'the server did not say why' : error.replace(/\.?\s*$/, '')}.${tail}`)
  }
  if (last !== undefined) {
    const preset = status?.presets?.find((candidate) => candidate.name === asked.preset)
    const time = input.tokens === undefined || input.tokens <= 0 ? undefined : readTime(input.tokens, preset?.speed.readsTokS ?? undefined)
    return notice('info', `The server now runs ${asked.preset}. This session's next step reads its prompt again on the new model${time === undefined ? '' : ` (about ${time})`}.`)
  }
  return notice('info', `Asking the server to switch to ${asked.preset}…`)
}

function requestOf(status: OutcropStatus | null | undefined, asked: AskedSwitch): OutcropSwitchRequest | undefined {
  const request = status?.you.switchRequest ?? null
  if (request === null) return undefined
  if (asked.requestId !== null ? request.id === asked.requestId : request.to === asked.preset) return request
  return undefined
}

/** The last switch, when it is the one asked from here (to that preset, by this token, since it was asked). */
function lastOf(status: OutcropStatus | null | undefined, asked: AskedSwitch): OutcropLastSwitch | undefined {
  const last = status?.engine.lastSwitch ?? null
  if (last === null || last.to !== asked.preset || last.by !== 'you') return undefined
  // Both by the server's clock: this computer's may be minutes off.
  if (asked.at !== null && last.at !== null) return last.at >= asked.at - 1 ? last : undefined
  // No time to compare: only when the server says this request went ahead.
  const state = requestOf(status, asked)?.state
  return state === 'started' || state === 'failed' ? last : undefined
}

function notice(tone: PanelNotice['tone'], text: string): PanelNotice {
  return { id: 'model-switch', tone, text, actions: [] }
}

// --- The model under an open session ---

/**
 * "This session continues on dense (Qwen3.8-27B): the server switched at 14:02 (another app). Its prompt is read again:
 * about 4 min." (§2.6), when the preset that runs is not the one the session last ran on. Nothing for a session that
 * has not run yet, or a server that does not say.
 */
export function modelChangedNotice(status: OutcropStatus | null | undefined, lastPreset: string | undefined, tokens: number | undefined): PanelNotice | undefined {
  const now = status?.engine.preset ?? null
  if (lastPreset === undefined || now === null || now === lastPreset || status?.engine.state !== 'ready') return undefined
  const preset = status.presets?.find((candidate) => candidate.name === now)
  const model = preset?.modelId ?? status.engine.runningModel
  const name = model === null ? '' : ` (${FULL_NAMES[model] ?? model})`
  const last = status.engine.lastSwitch
  const when = last !== null && last.to === now && last.at !== null ? ` at ${clock(last.at * 1000)}` : ''
  const by = last !== null && last.to === now && last.by !== null ? ({ you: ' (from this computer)', 'another app': ' (another app)', 'the server': " (the server's owner)" } as const)[last.by] : ''
  const time = tokens === undefined || tokens <= 0 ? undefined : readTime(tokens, preset?.speed.readsTokS ?? status.speed.readsTokS ?? undefined)
  const reread = `Its prompt is read again${time === undefined ? '' : `: about ${time}`}.`
  return { id: 'model-changed', tone: 'info', text: `This session continues on ${now}${name}: the server switched${when}${by}. ${reread}`, actions: [] }
}

/**
 * The server holds fewer tokens a conversation than the agent counts on (§2.7): a dense preset run four at once holds
 * 32,768, and the agent, set up for 262,144, does not summarise in time. Said before the session reaches it.
 */
export function contextGapNotice(status: OutcropStatus | null | undefined, window: number | undefined): PanelNotice | undefined {
  const context = status?.engine.context ?? null
  if (context === null || window === undefined || context >= window || status?.engine.state !== 'ready') return undefined
  const running = status.presets?.find((preset) => preset.running === true)
  const slots = running?.atOnce !== null && running?.atOnce !== undefined && running.atOnce > 1 && running.modelId === 'qwen3.8-27b'
  const ask = slots ? ' Ask the server\'s owner to set "Dense model: conversations at once" back to one, or' : ''
  return {
    id: 'context-gap',
    tone: 'warning',
    text: `This server now holds ${tokens(context)} tokens a conversation, and Fieldbook's agent counts on ${tokens(window)}: sessions past ${tokens(context)} tokens fail.${ask}${slots ? ' run' : ' Run'} fieldbook setup again, so that the agent summarises in time.`,
    actions: [],
  }
}

// --- Words ---

function tokens(count: number): string {
  return count.toLocaleString('en-US')
}

/** A speed as the status gives it (two significant figures): whole. */
/** A speed the server has measured; none, or one that rounds to 0, is not measured yet and is left out rather than said as "about 0". */
function measured(speed: number | null): number | null {
  return speed === null || Math.round(speed) <= 0 ? null : speed
}

function figure(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function countWord(n: number): string {
  return ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][n] ?? String(n)
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** 14:07, on this computer's clock. */
export function clock(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
