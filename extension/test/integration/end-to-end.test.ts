// End to end, against the pinned dsh and Outcrop's dev stack: the host as the panel drives it (its intents), the
// gateway adapter, the shared agent, and a panel kept in step by the bridge. A prompt makes the fake engine call a
// command that asks to leave the sandbox; the approval is answered with the panel's own intent; the command runs and
// its output reaches the answer, in the model the panel draws. Needs FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and
// FIELDBOOK_TEST_TOKEN_FILE (test/README.md); skipped without them.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentStatus, readInstall } from '@fieldbook/shared'
import { eventually, integrationSettings, makeHome, scripted, supervisorFor } from '../../../shared/test/integration/helpers.ts'
import type { TestHome } from '../../../shared/test/integration/helpers.ts'
import { applyPatches } from '../../src/shared/bridge.ts'
import type { HostMessage } from '../../src/shared/bridge.ts'
import type { ApprovalItem, Item, PanelState } from '../../src/shared/model.ts'
import { openAgent } from '../../src/host/backend/connection.ts'
import { GatewayBackend } from '../../src/host/backend/gateway-backend.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FieldbookHost } from '../../src/host/host.ts'
import type { HostEnvironment } from '../../src/host/host.ts'
import { PanelBridge } from '../../src/host/panel/bridge.ts'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()

function environment(folder: string, statusBar: string[], dialogs: string[]): HostEnvironment {
  const memory = new Map<string, string | undefined>()
  return {
    folder: () => ({ kind: 'ok', path: folder }),
    chooseFolder: async () => false,
    pickFile: async () => undefined,
    proxy: () => undefined,
    settings: () => ({ defaultMode: 'edit', allowFullAccess: false, thinking: false, attachOpenFile: true, attachSelection: true, saveBeforeTurn: true, sendWithEnter: true, showThinking: 'folded', home: '', goals: false, subagents: 'auto', workflows: false, notify: 'whenHidden', sessionBudgetTokens: 60_000 }),
    offeredChips: () => [],
    selection: async () => undefined,
    activeSelection: () => undefined,
    storagePath: () => undefined,
    remember: async (key, value) => void memory.set(key, value),
    recall: (key) => memory.get(key),
    openFile: async () => undefined,
    openLink: async () => undefined,
    openDocument: async () => undefined,
    openFolderWindow: async () => undefined,
    // The person confirms in VS Code's own dialog: here, by answering yes to what it shows.
    choose: async () => undefined,
    confirm: async (message, detail) => {
      dialogs.push(`${message}\n${detail}`)
      return true
    },
    terminal: () => undefined,
    command: async () => undefined,
    showLog: () => undefined,
    saveAll: async () => undefined,
    showChanges: async () => undefined,
    showDiff: async () => undefined,
    pickMany: async () => [],
    useFolder: async () => undefined,
    pickPicture: async () => undefined,
    problems: () => [],
    changes: async () => undefined,
    notify: async () => false,
    badge: () => undefined,
    statusBar: (text) => void statusBar.push(text),
    setContext: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
}

const items = (state: PanelState): readonly Item[] => state.conversation?.items ?? []

describe.skipIf(settings === undefined)('end to end: a prompt, an approval answered from the panel, and the answer', () => {
  let home: TestHome
  let host: FieldbookHost
  const statusBar: string[] = []
  const dialogs: string[] = []
  const seen: PanelState[] = []
  /** A panel: the state it was sent, patched as the webview patches it. */
  let panel: PanelState | undefined
  let bridge: PanelBridge

  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    const record = await readInstall(home.paths.installJson)
    if (record === undefined) throw new Error('The test home has no install.json.')
    host = new FieldbookHost({
      environment: environment(home.project, statusBar, dialogs),
      paths: () => ({ paths: home.paths, env: home.env }),
      findInstall: async () => ({ kind: 'ok', record, supervisor: supervisorFor(home) }),
      backend: (install, paths, env) => new GatewayBackend({ paths, env, open: (signal) => openAgent(paths, install.supervisor, signal) }),
    })
    bridge = new PanelBridge(host.state, {
      post: async (message: HostMessage) => {
        if (message.type === 'state') panel = message.state
        if (message.type === 'patch' && panel !== undefined) panel = applyPatches(panel, message.patches)
        return true
      },
      onIntent: (intent) => void host.handle(intent),
      batchMs: 10,
    })
    host.onState((state) => {
      seen.push(state)
      bridge.update(state)
    })
    bridge.receive({ type: 'ready' })
  })

  afterAll(async () => {
    await host?.dispose()
    await home?.remove()
  })

  it('connects when the panel is shown, and asks the server how it is', async () => {
    host.setVisible(true)
    await eventually(() => host.state.agent.state === 'ready', 120_000, 'the agent')
    expect(host.state.blocker).toBeUndefined()
    expect(host.state.composer.enabled).toBe(true)
    await eventually(() => host.state.server?.state === 'ok', 30_000, "the server's health")
  })

  it('runs a command outside the sandbox only once the panel allows it, and the answer shows what it printed', async () => {
    const call = scripted('bash', { description: 'Echo', command: 'echo approved-in-the-panel', sandbox_permissions: 'danger-full-access', justification: 'The test needs the network.' })
    // What the panel sends when the person presses Send.
    bridge.receive({ type: 'intent', intent: { type: 'send', text: `Run it. ${call}`, chips: [], how: 'queue' } })
    await eventually(() => items(host.state).some((item) => item.kind === 'approval' && item.answerable), 60_000, 'the approval card')
    const card = items(host.state).find((item): item is ApprovalItem => item.kind === 'approval') as ApprovalItem
    expect(card).toMatchObject({ state: 'waiting', toolName: 'bash', subject: 'echo approved-in-the-panel', fullAccess: true, reason: 'The test needs the network.', runsIn: home.project, outsideFolder: false })
    expect(host.state.status).toMatchObject({ phase: 'waiting-you', text: 'Waiting for your OK' })
    expect(statusBar.at(-1)).toBe('Fieldbook: needs your OK')
    // Nothing ran before the answer.
    expect(items(host.state).find((item) => item.kind === 'tool')).toMatchObject({ state: 'running', output: undefined })

    // What the panel sends when the person presses Allow once: the host then asks in VS Code's own dialog.
    bridge.receive({ type: 'intent', intent: { type: 'answerApproval', id: card.id, decision: 'allow-once' } })
    await eventually(() => dialogs.length === 1, 10_000, "VS Code's dialog")
    expect(dialogs[0]).toContain('Allow this command to run outside the sandbox?')
    expect(dialogs[0]).toContain('echo approved-in-the-panel')
    await eventually(() => items(host.state).some((item) => item.kind === 'summary'), 60_000, 'the turn to end')
    const final = items(host.state)
    expect(final.find((item) => item.kind === 'approval')).toMatchObject({ state: 'allowed', answerable: false })
    expect(final.find((item) => item.kind === 'tool')).toMatchObject({ state: 'done', output: expect.stringContaining('approved-in-the-panel') })
    const answer = final.filter((item) => item.kind === 'text').at(-1)
    expect(answer?.kind === 'text' && answer.text).toContain('approved-in-the-panel')
    expect(final.find((item) => item.kind === 'summary')).toMatchObject({ outcome: 'completed' })
    expect(host.state.conversation?.running).toBe(false)

    // The panel, kept in step by patches alone, draws the same.
    bridge.flush()
    expect(panel).toEqual(host.state)
    expect(seen.some((state) => state.status?.phase === 'waiting-you')).toBe(true)
  })

  it('says in the turn summary what the turn changed, opens nothing it should not, and undoes it once confirmed, telling the agent', async () => {
    const write = scripted('write', { file_path: 'notes.md', content: '# Notes\n' })
    const command = scripted('bash', { description: 'Edit', command: "sed -i 's/a + b/a + b + 0/' math.js" })
    const turns = items(host.state).filter((item) => item.kind === 'summary').length
    bridge.receive({ type: 'intent', intent: { type: 'send', text: `Change it. ${write} ${command}`, chips: [], how: 'queue' } })
    await eventually(() => items(host.state).filter((item) => item.kind === 'summary').length === turns + 1, 60_000, 'the turn to end')
    const turn = items(host.state).findLast((item) => item.kind === 'summary')?.turn ?? -1
    await eventually(() => host.state.checkpoints?.turns.some((record) => record.turn === turn && record.state === 'done') === true, 30_000, "the turn's checkpoint")
    const changes = host.state.checkpoints?.turns.find((record) => record.turn === turn)
    expect(changes).toMatchObject({ filesTotal: 2, added: 2, removed: 1, protected: [], undone: false })
    expect(changes?.files.map((file) => [file.path, file.status])).toEqual([
      ['math.js', 'modified'],
      ['notes.md', 'added'],
    ])
    bridge.receive({ type: 'intent', intent: { type: 'undoTurn', turn, branch: false } })
    await eventually(() => host.state.checkpoints?.turns.find((record) => record.turn === turn)?.undone === true, 30_000, 'the undo')
    expect(dialogs.at(-1)).toContain('Undo the 2 changes this turn made to files?')
    expect(readFileSync(join(home.project, 'math.js'), 'utf8')).toBe('export function add(a, b) {\n  return a + b\n}\n')
    expect(existsSync(join(home.project, 'notes.md'))).toBe(false)
    // The next message tells the agent; its words show in the conversation as the person's.
    bridge.receive({ type: 'intent', intent: { type: 'send', text: 'Thanks.', chips: [], how: 'queue' } })
    await eventually(() => items(host.state).some((item) => item.kind === 'user' && item.text.includes('I undid the file changes')), 60_000, 'the note in the next message')
    await eventually(() => host.state.conversation?.running === false && items(host.state).filter((item) => item.kind === 'summary').length === turns + 2, 60_000, 'the turn to end')
  })

  it('leaves the agent running when the window closes', async () => {
    await host.dispose()
    expect((await agentStatus(home.paths))?.state).toBe('ready')
  })
})
