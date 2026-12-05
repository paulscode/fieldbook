// The server's model from the panel (DESIGN-model-choice §2.2–§2.6), through the host: the Model section in the server
// menu, VS Code's own dialog before a switch, the request, and what the panel says of it; the model changed under a
// session; "How to allow it" for a token without the switch.
import { describe, expect, it } from 'vitest'
import { parseHealth, parseStatus } from '@fieldbook/shared'
import type { SwitchAnswer } from '@fieldbook/shared'
import { harness, until } from './host-harness.ts'

const PRESETS = [
  { name: 'speed', model: 'qwen3.8-flash-next:speed', model_id: 'qwen3.8-flash-next', label: 'Flash-Next', context: 262144, running: true, default: true, at_once: 1, can_run: true, kept_ready: 3, speed: { reads_tok_s: 200, writes_tok_s: 48 } },
  { name: 'dense', model: 'qwen3.8-flash-next:dense', model_id: 'qwen3.8-27b', label: 'Dense', context: 262144, running: false, default: false, at_once: 1, can_run: true, kept_ready: 3, speed: { reads_tok_s: 110, writes_tok_s: 27 } },
]

function status(change: { engine?: Record<string, unknown>; you?: Record<string, unknown>; presets?: unknown[] } = {}) {
  return parseStatus({
    server: { version: '0.1.0', features: ['status', 'switch'] },
    engine: { state: 'ready', preset: 'speed', model: 'qwen3.8-flash-next', running_model: 'qwen3.8-flash-next', context: 262144, switch: null, last_switch: null, ...change.engine },
    speed: { reads_tok_s: 200, writes_tok_s: 48 },
    conversations: { at_once: 1, kept_ready: 3 },
    queue: { running: 0 },
    presets: change.presets ?? PRESETS,
    you: { token: { concurrency: null, scopes: ['inference', 'switch'] }, requests: [], may_switch: true, switch_request: null, ...change.you },
  })
}

const DENSE_RUNNING = [{ ...PRESETS[0], running: false }, { ...PRESETS[1], running: true }]

describe("the server's model, from the server menu", () => {
  it('shows the Model section where the server has two models, and none on an older one', async () => {
    const h = harness({ status: status() })
    await h.host.start()
    expect(h.host.state.server?.models?.models.map((option) => `${option.label} ${option.running ? 'runs' : 'does not run'}`)).toEqual(['Flash-Next runs', 'Dense does not run'])
    expect(h.host.state.server?.models?.models[1]?.switchTo).toEqual({ preset: 'dense', enabled: true })
    await h.host.dispose()
    const older = harness({ status: parseStatus({ engine: { state: 'ready', preset: 'speed' }, presets: [{ name: 'speed', model: 'qwen3.8-flash-next:speed', running: true }, { name: 'dense', model: 'qwen3.8-flash-next:dense', running: false }] }) })
    await older.host.start()
    expect(older.host.state.server).toBeDefined()
    expect(older.host.state.server?.models).toBeUndefined()
    await older.host.dispose()
  })

  it('asks in VS Code\'s own dialog first, and asks the server nothing when the person says no', async () => {
    const asked: string[] = []
    const h = harness({ status: status(), switchAnswer: async (preset) => (asked.push(preset), { kind: 'started', to: preset, from: 'speed', startedAt: 1794019000, estimateS: 27.5, requestId: 12 }) })
    await h.host.start()
    h.answer = false
    await h.host.act('switchModel', 'dense')
    expect(h.dialogs.at(-1)?.message).toBe('Switch ai-server.local to Dense?')
    expect(h.dialogs.at(-1)?.detail).toContain('This changes the model for everyone using this server, not just this session. It takes about 30 s.')
    expect(h.dialogs.at(-1)?.action).toBe('Switch')
    expect(asked).toEqual([])
    await h.host.dispose()
  })

  it('asks the server once confirmed, says it is asking, then where the switch is, then that it is done', async () => {
    const asked: string[] = []
    const h = harness({ status: status(), switchAnswer: async (preset) => (asked.push(preset), { kind: 'started', to: preset, from: 'speed', startedAt: 1794019000, estimateS: 27.5, requestId: 12 }) })
    await h.host.start()
    h.answer = true
    await h.host.act('switchModel', 'dense')
    expect(asked).toEqual(['dense'])
    const notice = () => h.host.state.notices.find((each) => each.id === 'model-switch')
    expect(notice()?.text).toBe('Asking the server to switch to dense…')
    h.status = status({ engine: { state: 'switching', switch: { to: 'dense', from: 'speed', started_at: 1, estimate_s: 27.5, phase: 'load', by: 'you' } }, you: { may_switch: 'switching', switch_request: { id: 12, to: 'dense', at: 1, state: 'started', reason: null } } })
    h.host.environmentChanged()
    expect(notice()?.text).toBe("Switching the server to dense: loading the model · about 28 s. New requests wait until it's done.")
    expect(h.host.state.server?.models?.progress).toBe(notice()?.text)
    h.status = status({ engine: { preset: 'dense', running_model: 'qwen3.8-27b', last_switch: { to: 'dense', at: Date.now() / 1000, by: 'you', ok: true, error: null } }, presets: DENSE_RUNNING, you: { switch_request: { id: 12, to: 'dense', at: 1, state: 'started', reason: null } } })
    h.host.environmentChanged()
    expect(notice()?.text).toBe("The server now runs dense. This session's next step reads its prompt again on the new model.")
    // A switch back, to a preset the server has given no estimate for: about 30 s.
    h.answer = false
    await h.host.act('switchModel', 'speed')
    expect(h.dialogs.at(-1)?.detail).toContain('It takes about 30 s.')
    await h.host.dispose()
  })

  it("says why the server refused at once, and when it may switch, in the notice and the menu", async () => {
    const retryAt = Date.now() / 1000 + 180
    const answer: SwitchAnswer = { kind: 'refused', status: 409, reason: 'others_recent', message: 'someone else used this server 2 minutes ago', othersLastAt: retryAt - 300, retryAt, retryAfterS: null }
    const h = harness({ status: status(), switchAnswer: async () => answer })
    await h.host.start()
    h.answer = true
    await h.host.act('switchModel', 'dense')
    const notice = h.host.state.notices.find((each) => each.id === 'model-switch')
    expect(notice?.tone).toBe('warning')
    expect(notice?.text).toMatch(/^The server did not switch to dense: someone else has used the server in the last 5 minutes, so it does not switch from under them; it may from about \d\d:\d\d, unless they use it again\./)
    h.status = status({ you: { may_switch: 'others_recent' } })
    h.host.environmentChanged()
    expect(h.host.state.server?.models?.models[1]).toMatchObject({ switchTo: { enabled: false } })
    expect(h.host.state.server?.models?.models[1]?.why).toMatch(/It may switch from about \d\d:\d\d, unless they use it again\.$/)
    await h.host.dispose()
  })

  it('says plainly when the server has no such call, or could not be asked', async () => {
    const old = harness({ status: status(), switchAnswer: async () => ({ kind: 'not-offered' }) })
    await old.host.start()
    old.answer = true
    await old.host.act('switchModel', 'dense')
    expect(old.host.state.notices.find((each) => each.id === 'failed:switch')?.text).toBe('This server cannot be switched from Fieldbook (its Outcrop is older than that). Its owner can switch it in the Outcrop console.')
    await old.host.dispose()
    const down = harness({ status: status(), switchAnswer: async () => Promise.reject(new Error('ai-server.local did not answer.')) })
    await down.host.start()
    down.answer = true
    await down.host.act('switchModel', 'dense')
    expect(down.host.state.notices.find((each) => each.id === 'failed:switch')?.text).toBe('The server was not asked to switch: ai-server.local did not answer.')
    await down.host.dispose()
  })

  it('switches nothing while a turn of this computer runs, nor to a preset the server did not list', async () => {
    const asked: string[] = []
    const h = harness({ status: status(), switchAnswer: async (preset) => (asked.push(preset), { kind: 'not-offered' }) })
    await h.host.start()
    h.answer = true
    await h.host.act('switchModel', 'quality')
    expect(h.dialogs).toEqual([])
    expect(h.host.state.notices.find((each) => each.id === 'failed:switch')?.text).toBe('Fieldbook does not know that model of the server: open the server menu again.')
    h.backend.addSession({ cwd: '/home/you/project', title: 'busy', running: true })
    await h.host.reloadSessions()
    await h.host.act('switchModel', 'dense')
    expect(h.dialogs).toEqual([])
    expect(asked).toEqual([])
    expect(h.host.state.server?.models?.models[1]).toMatchObject({ switchTo: { enabled: false }, why: 'Wait for the running turn to finish, or stop it.' })
    await h.host.dispose()
  })

  it('asks the status when the menu opens, on a server that offers one, also before any turn ran', async () => {
    let asked = 0
    const getStatus = async () => (asked++, status())
    const h = harness({ status: null, health: parseHealth({ status: 'ok', service: 'strata', features: ['status', 'switch'] }), getStatus })
    await h.host.start()
    await h.host.act('serverMenu')
    await until(() => asked === 1, 'the status asked')
    await h.host.dispose()
    const older = harness({ status: null, health: parseHealth({ status: 'ok', service: 'strata', features: ['self-revoke'] }), getStatus })
    await older.host.start()
    await older.host.act('serverMenu')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked).toBe(1)
    await older.host.dispose()
  })

  it('"How to allow it" opens setup in a terminal to pair again asking for the switch', async () => {
    const terminals: string[] = []
    const h = harness({ status: status({ you: { may_switch: 'scope' } }), terminals })
    await h.host.start()
    expect(h.host.state.server?.models?.models[1]?.actions?.map((action) => action.id)).toEqual(['pairForSwitch'])
    await h.host.act('pairForSwitch')
    expect(terminals.at(-1)).toMatch(/setup --pair --allow-switch on$/)
    await h.host.dispose()
  })
})

describe('one switch at a time, by the server\'s clock', () => {
  it('offers no second switch while the first is under way, and keeps saying where the first is', async () => {
    const asked: string[] = []
    const h = harness({ status: status(), switchAnswer: async (preset) => (asked.push(preset), { kind: 'started', to: preset, from: 'speed', startedAt: 1794019000, estimateS: 27.5, requestId: 12 }) })
    await h.host.start()
    h.answer = true
    await h.host.act('switchModel', 'dense')
    h.status = status({ engine: { state: 'switching', switch: { to: 'dense', from: 'speed', started_at: 1794019000, estimate_s: 27.5, phase: 'drain', by: 'you' } }, you: { may_switch: 'switching', switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'taken', reason: null } } })
    h.host.environmentChanged()
    expect(h.host.state.server?.models?.models[1]).toMatchObject({ switchTo: { enabled: false }, why: 'The switch asked from here is still under way.' })
    const dialogs = h.dialogs.length
    await h.host.act('switchModel', 'dense')
    expect(h.dialogs).toHaveLength(dialogs)
    expect(asked).toEqual(['dense'])
    expect(h.host.state.notices.find((each) => each.id === 'model-switch')?.text).toMatch(/^Switching the server to dense: letting a running answer finish/)
    await h.host.dispose()
  })

  it('takes a 202 without details as started, and the 202 lost no track of an earlier refusal until it came', async () => {
    let answer: SwitchAnswer = { kind: 'refused', status: 409, reason: 'busy', message: null, othersLastAt: null, retryAt: null, retryAfterS: null }
    const h = harness({ status: status(), switchAnswer: async () => answer })
    await h.host.start()
    h.answer = true
    await h.host.act('switchModel', 'dense')
    expect(h.host.state.notices.find((each) => each.id === 'model-switch')?.text).toBe('The server did not switch to dense: an answer was running or waiting on the server. Ask again once it has finished.')
    answer = { kind: 'started', to: null, from: null, startedAt: null, estimateS: null, requestId: null }
    await h.host.act('switchModel', 'dense')
    expect(h.host.state.notices.find((each) => each.id === 'model-switch')?.text).toBe('Asking the server to switch to dense…')
    expect(h.host.state.notices.find((each) => each.id === 'failed:switch')).toBeUndefined()
    await h.host.dispose()
  })

  it("sees the switch done by the server's clock, however far this computer's is off", async () => {
    // The server took it at 1794019000 by its own clock, which is far behind this computer's.
    const h = harness({ status: status(), switchAnswer: async (preset) => ({ kind: 'started', to: preset, from: 'speed', startedAt: 1794019000, estimateS: null, requestId: 12 }) })
    await h.host.start()
    h.answer = true
    await h.host.act('switchModel', 'dense')
    h.status = status({ engine: { preset: 'dense', last_switch: { to: 'dense', at: 1794019031, by: 'you', ok: true, error: null } }, presets: DENSE_RUNNING, you: { switch_request: { id: 12, to: 'dense', at: 1794019000, state: 'started', reason: null } } })
    h.host.environmentChanged()
    expect(h.host.state.notices.find((each) => each.id === 'model-switch')?.text).toBe("The server now runs dense. This session's next step reads its prompt again on the new model.")
    // An earlier switch to dense, by the server's clock, is not this one.
    h.status = status({ engine: { preset: 'dense', last_switch: { to: 'dense', at: 1794018000, by: 'you', ok: true, error: null } }, presets: DENSE_RUNNING })
    h.host.environmentChanged()
    expect(h.host.state.notices.find((each) => each.id === 'model-switch')?.text).toBe('Asking the server to switch to dense…')
    await h.host.dispose()
  })
})

describe('the model changed under a session', () => {
  it("says the session continues on the model someone else switched to, and nothing before it changed", async () => {
    const h = harness({ status: status() })
    await h.host.start()
    await h.host.newSession()
    await h.host.handle({ type: 'send', text: 'Hello', chips: [], how: 'queue' })
    expect(h.host.state.notices.find((each) => each.id === 'model-changed')).toBeUndefined()
    h.status = status({ engine: { preset: 'dense', running_model: 'qwen3.8-27b', last_switch: { to: 'dense', at: Date.now() / 1000, by: 'another app', ok: true, error: null } }, presets: DENSE_RUNNING })
    h.host.environmentChanged()
    expect(h.host.state.notices.find((each) => each.id === 'model-changed')?.text).toMatch(/^This session continues on dense \(Qwen3\.8-27B\): the server switched at \d\d:\d\d \(another app\)\. Its prompt is read again/)
    await h.host.dispose()
  })
})
