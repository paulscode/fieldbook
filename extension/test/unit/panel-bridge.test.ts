import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyPatches } from '../../src/shared/bridge.ts'
import type { HostMessage, Intent } from '../../src/shared/bridge.ts'
import { NO_SESSIONS } from '../../src/shared/model.ts'
import type { PanelState } from '../../src/shared/model.ts'
import { PanelBridge } from '../../src/host/panel/bridge.ts'

const BASE: PanelState = {
  blocker: undefined,
  agent: { state: 'starting', dshVersion: undefined },
  server: undefined,
  status: undefined,
  conversation: undefined,
  composer: { enabled: false, placeholder: '', offered: [], modes: [], newSession: { mode: 'edit', thinking: false, keepGoing: false }, keepGoing: false, goalRounds: 12, costs: [], attach: { images: true, problems: true, changes: true }, meter: { compact: true, continueNew: true } },
  notices: [],
  settings: { sendWithEnter: true, showThinking: 'folded' },
  folder: undefined,
  privacy: [],
  sessions: NO_SESSIONS,
  checkpoints: undefined,
  network: [],
  answeredSites: undefined,
}

/** A panel that keeps what it was sent, as the webview does. */
function fakePanel() {
  const messages: HostMessage[] = []
  let state: PanelState | undefined
  let delivered = true
  return {
    messages,
    get state() {
      return state
    },
    refuse() {
      delivered = false
    },
    post: (message: HostMessage) => {
      if (!delivered) return Promise.resolve(false)
      messages.push(message)
      if (message.type === 'state') state = message.state
      if (message.type === 'patch' && state !== undefined) state = applyPatches(state, message.patches)
      return Promise.resolve(true)
    },
  }
}

describe("the host's end of the bridge", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sends nothing before the page is ready, then the whole state', async () => {
    const panel = fakePanel()
    const bridge = new PanelBridge(BASE, { post: panel.post, onIntent: () => undefined })
    bridge.update({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.5' } })
    await vi.advanceTimersByTimeAsync(100)
    expect(panel.messages).toEqual([])
    bridge.receive({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    expect(panel.messages).toEqual([{ type: 'state', seq: 1, state: { ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.5' } } }])
  })

  it('collects the changes of one batch into one patch', async () => {
    const panel = fakePanel()
    const bridge = new PanelBridge(BASE, { post: panel.post, onIntent: () => undefined })
    bridge.receive({ type: 'ready' })
    for (let n = 0; n < 10; n += 1) bridge.update({ ...BASE, notices: [{ id: 'n', tone: 'info', text: `n${n}`, actions: [] }] })
    await vi.advanceTimersByTimeAsync(39)
    expect(panel.messages).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(panel.messages).toHaveLength(2)
    expect(panel.messages[1]).toMatchObject({ type: 'patch', seq: 2 })
    expect(panel.state).toEqual(bridge.state)
  })

  it('starts again from the whole state when the page is made again, or asks', async () => {
    const panel = fakePanel()
    const bridge = new PanelBridge(BASE, { post: panel.post, onIntent: () => undefined })
    bridge.receive({ type: 'ready' })
    panel.refuse()
    bridge.update({ ...BASE, agent: { state: 'reconnecting', dshVersion: undefined } })
    await vi.advanceTimersByTimeAsync(50)
    expect(bridge.attached).toBe(false)
    const again = fakePanel()
    const second = new PanelBridge(bridge.state, { post: again.post, onIntent: () => undefined })
    second.receive({ type: 'resync' })
    await vi.advanceTimersByTimeAsync(0)
    expect(again.messages[0]).toMatchObject({ type: 'state', state: { agent: { state: 'reconnecting' } } })
  })

  it('hands on the intents it can read, and only those', () => {
    const intents: Intent[] = []
    const rejected: unknown[] = []
    const bridge = new PanelBridge(BASE, { post: () => Promise.resolve(true), onIntent: (intent) => intents.push(intent), onRejected: (message) => rejected.push(message) })
    bridge.receive({ type: 'intent', intent: { type: 'stop' } })
    bridge.receive({ type: 'intent', intent: { type: 'run', command: 'rm -rf ~' } })
    expect(intents).toEqual([{ type: 'stop' }])
    expect(rejected).toHaveLength(1)
  })

  it('sends nothing to a hidden view, and to a page made when it is shown again the whole state first, once', async () => {
    const panel = fakePanel()
    const bridge = new PanelBridge(BASE, { post: panel.post, onIntent: () => undefined })
    bridge.receive({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    bridge.hidden()
    expect(bridge.attached).toBe(false)
    bridge.update({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.5' } })
    await vi.advanceTimersByTimeAsync(100)
    expect(panel.messages.map((message) => message.type)).toEqual(['state'])
    // Shown: the new page loads and says ready; changes meanwhile are not patches it would get before its state.
    bridge.shown()
    bridge.update({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.6' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(panel.messages.map((message) => message.type)).toEqual(['state'])
    bridge.receive({ type: 'ready' })
    bridge.update({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.7' } })
    await vi.advanceTimersByTimeAsync(10_000)
    // The new page's messages: its whole state, then patches, and no second whole state from the wait.
    expect(panel.messages.slice(1).map((message) => message.type)).toEqual(['state', 'patch'])
    expect(panel.state).toEqual({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.7' } })
  })

  it('sends the whole state to a view shown again whose page says nothing (one VS Code kept)', async () => {
    const panel = fakePanel()
    const bridge = new PanelBridge(BASE, { post: panel.post, onIntent: () => undefined, shownWaitMs: 5000 })
    bridge.receive({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    bridge.hidden()
    bridge.update({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.5' } })
    bridge.shown()
    await vi.advanceTimersByTimeAsync(4000)
    expect(panel.messages.map((message) => message.type)).toEqual(['state'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(panel.messages.map((message) => message.type)).toEqual(['state', 'state'])
    expect(panel.state).toEqual({ ...BASE, agent: { state: 'ready', dshVersion: '0.2.2-rc.5' } })
  })

})
