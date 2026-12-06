// The server's model as a choice (DESIGN-model-choice §2.2–§2.7): the Model section, the dialog before a switch, the
// switch's progress and outcome, the model changed under a session, and a context smaller than the agent counts on.
import { describe, expect, it } from 'vitest'
import { parseStatus } from '@fieldbook/shared'
import { clock, contextGapNotice, modelChangedNotice, modelChoice, refusalWords, switchDialog, switchEnded, switchingText, switchNotice } from '../../src/host/outcrop/models.ts'
import type { ModelChoiceInput } from '../../src/host/outcrop/models.ts'

const SPEED = {
  name: 'speed',
  model: 'qwen3.8-flash-next:speed',
  model_id: 'qwen3.8-flash-next',
  label: 'Flash-Next',
  summary: 'Q2_0 pack, 2.4 bits/weight: the fastest',
  context: 262144,
  running: true,
  default: true,
  at_once: 1,
  can_run: true,
  kept_ready: 3,
  speed: { reads_tok_s: 200, writes_tok_s: 48 },
}
const BALANCED = { ...SPEED, name: 'balanced', model: 'qwen3.8-flash-next:balanced', running: false, default: false, speed: { reads_tok_s: null, writes_tok_s: null } }
const DENSE = {
  name: 'dense',
  model: 'qwen3.8-flash-next:dense',
  model_id: 'qwen3.8-27b',
  label: 'Dense',
  summary: 'Qwen3.8-27B, a dense model',
  context: 262144,
  running: false,
  default: false,
  at_once: 1,
  can_run: true,
  kept_ready: 3,
  speed: { reads_tok_s: 110, writes_tok_s: 27 },
}

/** A two-card server with the model choice, speed running, this token allowed to switch now. */
function status(change: { presets?: unknown[]; you?: Record<string, unknown>; engine?: Record<string, unknown>; [key: string]: unknown } = {}) {
  const { presets, you, engine, ...rest } = change
  return parseStatus({
    server: { version: '0.1.0', features: ['status', 'switch'] },
    engine: { state: 'ready', preset: 'speed', model: 'qwen3.8-flash-next', running_model: 'qwen3.8-flash-next', context: 262144, switch: null, last_switch: null, ...engine },
    speed: { reads_tok_s: 200, writes_tok_s: 48 },
    conversations: { at_once: 1, kept_ready: 3 },
    presets: presets ?? [SPEED, BALANCED, DENSE],
    you: { token: { scopes: ['inference', 'switch'] }, requests: [], may_switch: true, switch_request: null, ...you },
    ...rest,
  })
}

const input = (value: ReturnType<typeof status> | null | undefined, more: Partial<ModelChoiceInput> = {}): ModelChoiceInput => ({ status: value, runningHere: false, consoleKnown: false, now: Date.UTC(2026, 11, 5, 12), ...more })

const DENSE_ABOUT =
  "Steadier on open-ended work: in Fieldbook's test it took far fewer steps there and passed the same tasks. Slower at every step: it reads prompts about 40% slower and writes about half as fast, so a small edit takes 2–3 times as long. Same context (262,144 tokens); keeps about as many conversations ready. Measured on this server: reads about 110 tokens a second, writes about 27."

describe('the Model section', () => {
  it("lists the server's models, grouped: what runs with its speeds, and dense with what it trades, and the switch", () => {
    expect(modelChoice(input(status()))).toEqual({
      models: [
        { label: 'Flash-Next', detail: 'speed', running: true, about: 'Reads about 200 tokens a second, writes about 48.', note: undefined },
        { label: 'Dense', detail: 'Qwen3.8-27B', running: false, about: DENSE_ABOUT, note: undefined, switchTo: { preset: 'dense', enabled: true }, why: undefined },
      ],
      progress: undefined,
    })
  })

  it('is not there on a server with one model, without a status, or older than the model choice', () => {
    expect(modelChoice(input(status({ presets: [SPEED, BALANCED] })))).toBeUndefined()
    expect(modelChoice(input(null))).toBeUndefined()
    expect(modelChoice(input(undefined))).toBeUndefined()
    // Outcrop 0.1.0:4: presets without model_id.
    const older = parseStatus({ engine: { preset: 'speed' }, presets: [{ name: 'speed', model: 'qwen3.8-flash-next:speed', context: 262144, running: true }, { name: 'dense', model: 'qwen3.8-flash-next:dense', context: 262144, running: false }] })
    expect(modelChoice(input(older))).toBeUndefined()
  })

  it('offers Flash-Next while dense runs, by its boot preset, in its own words', () => {
    const choice = modelChoice(input(status({ engine: { preset: 'dense', running_model: 'qwen3.8-27b' }, presets: [{ ...SPEED, running: false }, BALANCED, { ...DENSE, running: true }] })))
    expect(choice?.models[0]).toMatchObject({ label: 'Flash-Next', detail: 'Qwen3.8-Flash-Next', running: false, switchTo: { preset: 'speed', enabled: true } })
    expect(choice?.models[0]?.about).toMatch(/^Faster at every step: it reads prompts about 40% faster and writes about twice as fast/)
    expect(choice?.models[1]).toMatchObject({ label: 'Dense', detail: 'dense', running: true, about: 'Reads about 110 tokens a second, writes about 27.' })
  })

  it('leaves out a speed the server has not measured yet (none, or 0), never "about 0"', () => {
    const unmeasured = (reads: number | null, writes: number | null) => modelChoice(input(status({ speed: { reads_tok_s: reads, writes_tok_s: writes }, presets: [{ ...SPEED, speed: { reads_tok_s: reads, writes_tok_s: writes } }, { ...DENSE, speed: { reads_tok_s: 110, writes_tok_s: 0 } }] })))
    expect(unmeasured(76, null)?.models[0]?.about).toBe('Reads about 76 tokens a second.')
    expect(unmeasured(76, 0)?.models[0]?.about).toBe('Reads about 76 tokens a second.')
    expect(unmeasured(0, 40)?.models[0]?.about).toBe('Writes about 40 tokens a second.')
    expect(unmeasured(0, 0)?.models[0]?.about).toBe('')
    expect(unmeasured(76, 0)?.models[1]?.about).not.toContain('Measured on this server')
  })

  it('says neutral words for a model Fieldbook does not know, and the figures it has', () => {
    const other = { ...DENSE, name: 'coder', model: 'qwen3.8-flash-next:coder', model_id: 'some-coder-9b', label: 'Coder', context: 131072, kept_ready: 6, speed: { reads_tok_s: null, writes_tok_s: null } }
    const choice = modelChoice(input(status({ presets: [SPEED, other] })))
    expect(choice?.models[1]).toMatchObject({ label: 'Coder', detail: 'some-coder-9b', about: 'Another model this server can run. Holds 131,072 tokens a conversation (now 262,144); keeps about 6 conversations ready.' })
  })

  it('describes dense four at once, and never offers it as a choice of its own', () => {
    const four = { ...DENSE, context: 32768, at_once: 4, kept_ready: 6 }
    const choice = modelChoice(input(status({ presets: [SPEED, four] })))
    expect(choice?.models).toHaveLength(2)
    expect(choice?.models[1]?.note).toBe('Four conversations at once: subagents run together with the agent, but each conversation holds only 32,768 tokens and writes at 9–13 tokens a second. Long sessions are summarised often.')
  })

  it.each([
    ['scope', undefined, "This computer may not switch the server's model. Its owner can switch it in the Outcrop console, or allow this computer to: pair it again asking for that (How to allow it), or give its token \"Switch the model\" in the console (Tokens)."],
    ['disabled', undefined, "This server's owner does not let apps switch its model (Apps may switch the model is off). It can be switched in the Outcrop console."],
  ])('says why there is no button: %s', (may, _unused, why) => {
    const option = modelChoice(input(status({ you: { may_switch: may } }), { consoleKnown: true }))?.models[1]
    expect(option?.switchTo).toBeUndefined()
    expect(option?.why).toBe(why)
    expect(option?.actions?.map((action) => action.id)).toEqual(may === 'scope' ? ['pairForSwitch', 'openServerConsole'] : ['openServerConsole'])
  })

  it('offers no console link where the server has not said where its console is', () => {
    expect(modelChoice(input(status({ you: { may_switch: 'scope' } })))?.models[1]?.actions?.map((action) => action.id)).toEqual(['pairForSwitch'])
  })

  it.each([
    ['others_recent', 'Someone else has used this server in the last 5 minutes, so Fieldbook does not switch it from under them. Switch it in the Outcrop console if they agree.'],
    ['busy', 'An answer is running or waiting on the server, and it switches only while nothing runs. It can be asked once that has finished.'],
    ['switching', 'The server is switching already.'],
    ['not_ready', 'The server is not ready: it is starting, or stopped.'],
    ['something_new', 'The server does not let this computer switch its model now (something_new).'],
  ])('disables the button while the server says %s, and says why', (may, why) => {
    expect(modelChoice(input(status({ you: { may_switch: may } }))))
      .toMatchObject({ models: [{ running: true }, { switchTo: { preset: 'dense', enabled: false }, why }] })
  })

  it('says when someone else may stop holding the switch back, from the refusal', () => {
    const now = Date.UTC(2026, 11, 5, 12)
    const retryAt = now / 1000 + 120
    const option = modelChoice(input(status({ you: { may_switch: 'others_recent' } }), { now, refusal: { reason: 'others_recent', retryAt } }))?.models[1]
    expect(option?.why).toContain(`It may switch from about ${clock(retryAt * 1000)}, unless they use it again.`)
  })

  it("disables the button while one of this computer's turns runs", () => {
    expect(modelChoice(input(status(), { runningHere: true }))?.models[1]).toMatchObject({ switchTo: { enabled: false }, why: 'Wait for the running turn to finish, or stop it.' })
  })

  it('offers nothing for a model not on the disk, and says so', () => {
    const missing = modelChoice(input(status({ presets: [SPEED, { ...DENSE, can_run: 'not downloaded' }] })))?.models[1]
    expect(missing?.switchTo).toBeUndefined()
    expect(missing?.why).toBe('Dense is not downloaded on this server.')
    expect(modelChoice(input(status({ presets: [SPEED, { ...DENSE, can_run: "only the boot preset's model is kept" }] })))?.models[1]?.why).toBe("Dense is not on this server: it keeps only the boot preset's model.")
  })

  it('takes a status without may_switch as a server that cannot be switched from here', () => {
    const value = parseStatus({ engine: { preset: 'speed', state: 'ready' }, presets: [SPEED, DENSE], you: {} })
    const option = modelChoice(input(value))?.models[1]
    expect(option?.switchTo).toBeUndefined()
    expect(option?.why).toBe('This server cannot be switched from Fieldbook (its Outcrop is older than that). Its owner can switch it in the Outcrop console.')
  })
})

describe('the dialog before a switch', () => {
  it("says it is everyone's model, how long it takes, and what this session's next step costs", () => {
    expect(switchDialog({ host: 'ai-server.local', label: 'Dense', runningPreset: 'speed', bootPreset: 'speed', estimateS: undefined, tokens: 26_000, readsPerSecond: 110 })).toEqual({
      message: 'Switch ai-server.local to Dense?',
      detail:
        "This changes the model for everyone using this server, not just this session. It takes about 30 s. The server switches only while no answer is running or waiting and nobody else has used it in the last 5 minutes: it stops no one's answer, and gives up if someone starts one meanwhile. Every conversation's prompt is then read again on the new model (this session: about 4 min). The server goes back to speed only when someone switches it back, or when it restarts.",
      action: 'Switch',
    })
  })

  it("takes the server's estimate where it gave one, and leaves the session's time out without a size or a speed", () => {
    const dialog = switchDialog({ host: 'ai-server.local', label: 'Flash-Next', runningPreset: 'dense', bootPreset: 'speed', estimateS: 37.6, tokens: undefined, readsPerSecond: undefined })
    expect(dialog.detail).toContain('It takes about 38 s.')
    expect(dialog.detail).toContain("Every conversation's prompt is then read again on the new model. ")
    expect(dialog.detail).toContain('The server goes back to dense only when someone switches it back; when it restarts, it starts speed.')
    expect(switchDialog({ host: 'h', label: 'Dense', runningPreset: 'speed', bootPreset: 'speed', estimateS: undefined, tokens: 40_000, readsPerSecond: undefined }).detail).not.toContain('this session:')
  })
})

describe('while the server switches, and after', () => {
  const asked = { preset: 'dense', at: 1794019000, requestId: 12 }
  const switching = (phase: string, by = 'you') => status({ engine: { state: 'switching', switch: { to: 'dense', from: 'speed', started_at: 1794019001, estimate_s: 27.5, phase, by } } })

  it("says where the switch is, by whom, and about how long, from the server's own word", () => {
    expect(switchingText(switching('load'))).toBe('Switching the server to dense: loading the model · about 28 s')
    expect(switchingText(switching('drain', 'another app'))).toBe('Switching the server to dense (another app): letting a running answer finish · about 28 s')
    expect(switchingText(status())).toBeUndefined()
    expect(switchNotice({ status: switching('hold', 'the server'), asked: undefined, tokens: undefined })).toEqual({
      id: 'model-switch',
      tone: 'info',
      text: "Switching the server to dense (the server's owner): holding new requests · about 28 s. New requests wait until it's done.",
      actions: [],
    })
  })

  it('says it is asking until the console takes it', () => {
    expect(switchNotice({ status: status({ you: { switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'waiting', reason: null } } }), asked, tokens: undefined })?.text).toBe('Asking the server to switch to dense…')
  })

  it("says it is done, and what this session's next step costs on the new model", () => {
    const done = status({
      engine: { preset: 'dense', running_model: 'qwen3.8-27b', last_switch: { to: 'dense', at: 1794019030, by: 'you', ok: true, error: null } },
      presets: [{ ...SPEED, running: false }, BALANCED, { ...DENSE, running: true }],
      you: { switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'started', reason: null } },
    })
    expect(switchNotice({ status: done, asked, tokens: 26_000 })).toEqual({ id: 'model-switch', tone: 'info', text: "The server now runs dense. This session's next step reads its prompt again on the new model (about 4 min).", actions: [] })
    expect(switchEnded(done, asked)).toBe(true)
  })

  it.each([
    ['others_recent', 'someone else has used the server in the last 5 minutes, so it does not switch from under them. The Outcrop console can switch it if they agree.'],
    ['busy', 'an answer was running or waiting on the server. Ask again once it has finished.'],
    ['low_ram', "the model would not fit in the server's free memory now."],
    ['gateway', "the server's console could not reach its gateway. Nothing changed."],
    ['switching', 'another switch is under way.'],
  ])('says the console refused it when it took it: %s', (reason, words) => {
    const refused = status({ you: { switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'refused', reason } } })
    expect(switchNotice({ status: refused, asked, tokens: undefined })).toEqual({ id: 'model-switch', tone: 'warning', text: `The server did not switch to dense: ${words}`, actions: [] })
    expect(switchEnded(refused, asked)).toBe(true)
  })

  it('says a switch that failed, and that the preset that ran runs again', () => {
    const failed = status({
      engine: { last_switch: { to: 'dense', at: 1794019040, by: 'you', ok: false, error: 'dense did not load in 600 s: speed runs again' } },
      you: { switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'failed', reason: 'failed' } },
    })
    expect(switchNotice({ status: failed, asked, tokens: undefined })?.text).toBe('The switch to dense failed: dense did not load in 600 s: speed runs again.')
    const unsaid = status({ engine: { last_switch: { to: 'dense', at: 1794019040, by: 'you', ok: false, error: null } } })
    expect(switchNotice({ status: unsaid, asked, tokens: undefined })?.text).toBe('The switch to dense failed: the server did not say why. The server runs speed.')
  })

  it('says a request the console never took changed nothing', () => {
    const expired = status({ you: { switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'expired', reason: 'console' } } })
    expect(switchNotice({ status: expired, asked, tokens: undefined })?.text).toBe('The server did not take the request to switch to dense: its console did not answer within 30 seconds. Nothing changed.')
  })

  it("does not take someone else's switch, or an older one, for the one asked from here", () => {
    const other = status({ engine: { preset: 'dense', last_switch: { to: 'dense', at: 1794019030, by: 'another app', ok: true, error: null } } })
    expect(switchNotice({ status: other, asked, tokens: undefined })?.text).toBe('Asking the server to switch to dense…')
    const older = status({ engine: { preset: 'dense', last_switch: { to: 'dense', at: 1794010000, by: 'you', ok: true, error: null } } })
    expect(switchEnded(older, asked)).toBe(false)
  })

  it('says each refusal of the call itself in words, with the server\'s message for a reason it does not know', () => {
    expect(refusalWords('scope', null, null)).toBe("this computer's token may not switch the server's model.")
    expect(refusalWords('rate', null, null)).toBe('the server allows one switch a minute. Ask again in a minute.')
    expect(refusalWords('others_recent', null, 1794019180)).toContain(`; it may from about ${clock(1794019180 * 1000)}, unless they use it again.`)
    expect(refusalWords('brand_new', 'The moon is in the wrong phase', null)).toBe('The moon is in the wrong phase.')
    expect(refusalWords(null, null, null)).toBe('the server did not say why.')
  })
})

describe('the model under an open session', () => {
  const dense = status({
    engine: { preset: 'dense', running_model: 'qwen3.8-27b', last_switch: { to: 'dense', at: Date.UTC(2026, 11, 5, 14, 2) / 1000, by: 'another app', ok: true, error: null } },
    presets: [{ ...SPEED, running: false }, BALANCED, { ...DENSE, running: true }],
  })

  it('says the session continues on another model, who switched it and when, and what its next prompt costs', () => {
    expect(modelChangedNotice(dense, 'speed', 26_000)).toEqual({
      id: 'model-changed',
      tone: 'info',
      text: `This session continues on dense (Qwen3.8-27B): the server switched at ${clock(Date.UTC(2026, 11, 5, 14, 2))} (another app). Its prompt is read again: about 4 min.`,
      actions: [],
    })
  })

  it('says nothing while the model is the same, before the session ran, or while the server does not say', () => {
    expect(modelChangedNotice(dense, 'dense', 26_000)).toBeUndefined()
    expect(modelChangedNotice(dense, undefined, 26_000)).toBeUndefined()
    expect(modelChangedNotice(null, 'speed', 26_000)).toBeUndefined()
    expect(modelChangedNotice(status({ engine: { state: 'switching', preset: 'dense' } }), 'speed', 26_000)).toBeUndefined()
  })

  it('says it from an older server too, from the preset alone', () => {
    const older = parseStatus({ engine: { state: 'ready', preset: 'balanced' }, speed: { reads_tok_s: 300 } })
    expect(modelChangedNotice(older, 'speed', 30_000)?.text).toBe('This session continues on balanced: the server switched. Its prompt is read again: about 2 min.')
  })
})

describe('a context smaller than the agent counts on', () => {
  it("says so for dense four at once, and how to mend it", () => {
    const four = status({ engine: { preset: 'dense', context: 32768 }, presets: [{ ...SPEED, running: false }, { ...DENSE, running: true, at_once: 4, context: 32768 }] })
    expect(contextGapNotice(four, 262144)).toEqual({
      id: 'context-gap',
      tone: 'warning',
      text: "This server now holds 32,768 tokens a conversation, and Fieldbook's agent counts on 262,144: sessions past 32,768 tokens fail. Ask the server's owner to set \"Dense model: conversations at once\" back to one, or run fieldbook setup again, so that the agent summarises in time.",
      actions: [],
    })
  })

  it('says only to run setup again for another server, and nothing while the context is enough or unknown', () => {
    const small = status({ engine: { context: 131072 } })
    expect(contextGapNotice(small, 262144)?.text).toBe("This server now holds 131,072 tokens a conversation, and Fieldbook's agent counts on 262,144: sessions past 131,072 tokens fail. Run fieldbook setup again, so that the agent summarises in time.")
    expect(contextGapNotice(status(), 262144)).toBeUndefined()
    expect(contextGapNotice(status(), 131072)).toBeUndefined()
    expect(contextGapNotice(small, undefined)).toBeUndefined()
    expect(contextGapNotice(null, 262144)).toBeUndefined()
  })
})
