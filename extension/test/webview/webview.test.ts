// The panel's own logic, without a browser: its end of the bridge, and how it reads links the model wrote.
import { describe, expect, it } from 'vitest'
import type { PanelMessage } from '../../src/shared/bridge.ts'
import { NO_SESSIONS } from '../../src/shared/model.ts'
import type { PanelState } from '../../src/shared/model.ts'
import { connectPanel } from '../../src/webview/host.ts'
import { fileTarget } from '../../src/webview/Markdown.tsx'
import { chipLabel, duration, summaryText } from '../../src/webview/items.tsx'

const STATE = {
  blocker: undefined,
  agent: { state: 'ready', dshVersion: undefined },
  server: undefined,
  status: undefined,
  conversation: undefined,
  composer: { enabled: true, placeholder: '', offered: [], modes: [], newSession: { mode: 'edit', thinking: false, keepGoing: false }, keepGoing: false, goalRounds: 12, costs: [], attach: { images: true, problems: true, changes: true }, meter: { compact: true, continueNew: true } },
  notices: [],
  settings: { sendWithEnter: true, showThinking: 'folded' },
  folder: undefined,
  privacy: [],
  sessions: NO_SESSIONS,
  checkpoints: undefined,
  network: [],
  answeredSites: undefined,
} as PanelState

function page() {
  const posted: PanelMessage[] = []
  let deliver: (data: unknown) => void = () => undefined
  const host = connectPanel(
    (message) => posted.push(message),
    (handler) => {
      deliver = handler
    },
  )
  return { host, posted, deliver: (data: unknown) => deliver(data) }
}

describe("the panel's end of the bridge", () => {
  it('says it is ready, keeps the state, applies patches in order, and sends intents', () => {
    const { host, posted, deliver } = page()
    expect(posted).toEqual([{ type: 'ready' }])
    let changes = 0
    host.subscribe(() => (changes += 1))
    deliver({ type: 'state', seq: 4, state: STATE })
    deliver({ type: 'patch', seq: 5, patches: [{ op: 'set', key: 'notices', value: [{ id: 'n', tone: 'info', text: 'Hi', actions: [] }] }] })
    expect(host.state?.notices.map((notice) => notice.text)).toEqual(['Hi'])
    expect(changes).toBe(2)
    host.send({ type: 'stop' })
    expect(posted.at(-1)).toEqual({ type: 'intent', intent: { type: 'stop' } })
  })

  it('asks for the whole state again when it misses a patch, and ignores what it cannot apply', () => {
    const { host, posted, deliver } = page()
    deliver({ type: 'patch', seq: 1, patches: [] })
    expect(posted.at(-1)).toEqual({ type: 'resync' })
    deliver({ type: 'state', seq: 1, state: STATE })
    deliver({ type: 'patch', seq: 3, patches: [{ op: 'set', key: 'notices', value: [] }] })
    expect(posted.at(-1)).toEqual({ type: 'resync' })
    deliver(null)
    expect(host.state).toEqual(STATE)
  })

  it('applies nothing that does not have the shape of the state, and asks for the whole state again, once', () => {
    const { host, posted, deliver } = page()
    deliver({ type: 'state', seq: 1, state: STATE })
    deliver({ type: 'state', seq: 2, state: { nonsense: true } })
    expect(host.state).toEqual(STATE)
    expect(posted.at(-1)).toEqual({ type: 'resync' })
    // Until the whole state comes, nothing more is applied, and it is not asked for again.
    deliver({ type: 'patch', seq: 2, patches: [{ op: 'set', key: 'notices', value: [] }] })
    deliver({ type: 'patch', seq: 3, patches: [{ op: 'nonsense' }] })
    expect(posted.filter((message) => message.type === 'resync')).toHaveLength(1)
    deliver({ type: 'state', seq: 5, state: { ...STATE, notices: [{ id: 'n', tone: 'info', text: 'Back', actions: [] }] } })
    deliver({ type: 'patch', seq: 6, patches: [{ op: 'set', key: 'notices', value: [] }] })
    expect(host.state?.notices).toEqual([])
    // A message that is not the host's is let be.
    deliver({ type: 'something-else' })
    expect(posted.filter((message) => message.type === 'resync')).toHaveLength(1)
  })

  it('passes the host\'s "focus the message box" on', () => {
    const { host, deliver } = page()
    let focused = 0
    host.onFocus(() => (focused += 1))
    deliver({ type: 'focus' })
    expect(focused).toBe(1)
  })
})

describe('links the model wrote', () => {
  it('reads a file link with its lines', () => {
    expect(fileTarget('src/net/retry.ts#L24')).toEqual({ path: 'src/net/retry.ts', line: 24 })
    expect(fileTarget('src/net/retry.ts#L24-L30')).toEqual({ path: 'src/net/retry.ts', line: 24, endLine: 30 })
    expect(fileTarget('docs/My%20File.md')).toEqual({ path: 'docs/My File.md' })
  })

  it('takes nothing else for a file: other schemes, other hosts, fragments alone', () => {
    for (const href of ['https://example.com', 'javascript:alert(1)', 'command:workbench.action.reloadWindow', 'vscode://x', '//example.com/a', '#section', 'data:text/html,x']) {
      expect(fileTarget(href)).toBeUndefined()
    }
  })
})

describe('the words of the minimal panel', () => {
  it('labels chips and sums a turn up', () => {
    expect(chipLabel({ kind: 'selection', path: 'src/retry.ts', lines: { start: 40, end: 62 } })).toBe('retry.ts 40–62')
    expect(chipLabel({ kind: 'file', path: 'tests/net.test.ts' })).toBe('net.test.ts')
    expect(summaryText({ kind: 'summary', id: 's', turn: 1, time: 0, outcome: 'completed', reason: 'completed', durationMs: 192_000, tokens: { read: 1900, reused: 18_200, written: 640 }, steps: 3, filesChanged: ['a'], error: undefined })).toBe(
      '1 file changed · 3 min 12 s · read 1,900 new tokens (18,200 reused) · wrote 640',
    )
    expect(duration(59_400)).toBe('59 s')
  })
})

describe('a first message that starts a session', () => {
  it("carries the session's mode and thinking, checked like every intent", async () => {
    const { parsePanelMessage } = await import('../../src/shared/bridge.ts')
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'send', text: 'Hi', chips: [], how: 'queue', session: { mode: 'askBeforeEdits', thinking: true } } })).toEqual({
      type: 'intent',
      intent: { type: 'send', text: 'Hi', chips: [], how: 'queue', session: { mode: 'askBeforeEdits', thinking: true } },
    })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'send', text: 'Hi', chips: [], how: 'queue', session: { mode: 'yolo', thinking: true } } })).toBeUndefined()
  })
})
