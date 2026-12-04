import { describe, expect, it } from 'vitest'
import { applyPatches, diffConversation, diffState, parseHostMessage, parsePanelMessage, readHostMessage, sameValue } from '../../src/shared/bridge.ts'
import { NO_SESSIONS } from '../../src/shared/model.ts'
import type { Conversation, Item, PanelState, TextItem } from '../../src/shared/model.ts'

function text(id: string, value: string, streaming = true): TextItem {
  return { kind: 'text', id, turn: 1, time: 1000, text: value, streaming, interrupted: false }
}

function conversation(items: readonly Item[], extra: Partial<Conversation> = {}): Conversation {
  return {
    sessionId: 'session-1',
    cwd: '/home/you/project',
    workingDirectory: '/home/you/project',
    title: undefined,
    preset: 'fieldbook',
    mode: 'edit',
    thinking: false,
    running: true,
    todos: undefined,
    items,
    queued: [],
    hasOlder: false,
    context: { window: undefined, used: undefined },
    goal: undefined,
    ...extra,
  }
}

function state(conv: Conversation | undefined, extra: Partial<PanelState> = {}): PanelState {
  return {
    blocker: undefined,
    agent: { state: 'ready', dshVersion: '0.2.2-rc.5' },
    server: undefined,
    status: undefined,
    conversation: conv,
    composer: { enabled: true, placeholder: 'Ask Fieldbook…', offered: [], modes: [], newSession: { mode: 'edit', thinking: false, keepGoing: false }, keepGoing: false, goalRounds: 12, costs: [], attach: { images: true, problems: true, changes: true }, meter: { compact: true, continueNew: true } },
    notices: [],
    settings: { sendWithEnter: true, showThinking: 'folded' },
    folder: undefined,
    privacy: [],
    sessions: NO_SESSIONS,
    checkpoints: undefined,
    network: [],
    answeredSites: undefined,
    ...extra,
  }
}

function roundTrip(before: PanelState, after: PanelState): ReturnType<typeof diffState> {
  const patches = diffState(before, after)
  // Through JSON, as postMessage carries them.
  const carried = JSON.parse(JSON.stringify(patches)) as typeof patches
  expect(sameValue(applyPatches(before, carried), after)).toBe(true)
  // And the page can read every one of them.
  expect(parseHostMessage({ type: 'patch', seq: 2, patches: carried })).toEqual({ type: 'patch', seq: 2, patches: carried })
  return patches
}

describe("the turn summary's Review, Undo and Diff", () => {
  it('carry a turn number, a place in its list, or an item, and nothing else', () => {
    for (const intent of [{ type: 'reviewTurn', turn: 3 }, { type: 'undoTurn', turn: 3, branch: false }, { type: 'undoTurn', turn: 1, branch: true }, { type: 'diffChanged', turn: 2, index: 0 }, { type: 'diffEdit', id: 't:1:1:call_1' }]) {
      expect(parsePanelMessage({ type: 'intent', intent })).toEqual({ type: 'intent', intent })
    }
    for (const intent of [
      { type: 'reviewTurn', turn: -1 },
      { type: 'reviewTurn', turn: 1.5 },
      { type: 'reviewTurn', turn: '1' },
      { type: 'undoTurn', turn: 1 },
      { type: 'undoTurn', turn: 1, branch: 'yes' },
      { type: 'diffChanged', turn: 1, index: -1 },
      { type: 'diffChanged', turn: 1 },
      { type: 'diffEdit', id: 7 },
    ]) {
      expect(parsePanelMessage({ type: 'intent', intent })).toBeUndefined()
    }
  })
})

describe('answers to the agent\'s questions', () => {
  it('carry the choices by their place and any text, checked like every intent', () => {
    const answer = { type: 'answerQuestion', id: 'q:1:1:call_1', answers: [{ id: 'q1', options: [1], text: 'and tests' }] }
    expect(parsePanelMessage({ type: 'intent', intent: answer })).toEqual({ type: 'intent', intent: answer })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'declineQuestion', id: 'q:1:1:call_1' } })).toEqual({ type: 'intent', intent: { type: 'declineQuestion', id: 'q:1:1:call_1' } })
    for (const options of [[-1], [1.5], ['B'], 'B']) expect(parsePanelMessage({ type: 'intent', intent: { ...answer, answers: [{ id: 'q1', options }] } })).toBeUndefined()
    expect(parsePanelMessage({ type: 'intent', intent: { ...answer, answers: [{ id: 'q1', options: [], text: 42 }] } })).toBeUndefined()
  })
})

describe("a session's thinking", () => {
  it('is turned on or off, and nothing else', () => {
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'setThinking', on: true } })).toEqual({ type: 'intent', intent: { type: 'setThinking', on: true } })
    for (const on of ['true', 1, undefined, null]) expect(parsePanelMessage({ type: 'intent', intent: { type: 'setThinking', on } })).toBeUndefined()
  })
})

describe('the file picker', () => {
  it('is asked for with nothing else', () => {
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'pickFile' } })).toEqual({ type: 'intent', intent: { type: 'pickFile' } })
  })
})

describe('a button that says what it acts on', () => {
  it('carries its target, checked like every intent', () => {
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'action', action: 'openSession', target: 'session-1' } })).toEqual({ type: 'intent', intent: { type: 'action', action: 'openSession', target: 'session-1' } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'action', action: 'chooseFolder' } })).toEqual({ type: 'intent', intent: { type: 'action', action: 'chooseFolder' } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'action', action: 'openSession', target: 42 } })).toBeUndefined()
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'action', action: 'openSession', target: 'x'.repeat(201) } })).toBeUndefined()
  })
})

describe('patches between host and panel', () => {
  it('carry every field of the state: the folder chosen, and what the configuration means for privacy', () => {
    const before = state(undefined)
    const after = state(undefined, { folder: { path: '/home/you/b', name: 'b', several: true, roots: [] }, privacy: ['VS Code is set to use a proxy.'] })
    const patches = roundTrip(before, after)
    expect(patches.map((patch) => (patch.op === 'set' ? patch.key : patch.op))).toEqual(['folder', 'privacy'])
  })

  it('sends nothing when nothing changed, even when the host made new objects', () => {
    const a = state(conversation([text('a', 'Hello')]))
    const b = state(conversation([text('a', 'Hello')]))
    expect(diffState(a, b)).toEqual([])
  })

  it('grows a streaming text by appending only what is new', () => {
    const a = state(conversation([text('a', 'Hel')]))
    const b = state(conversation([text('a', 'Hello, wor')]))
    expect(roundTrip(a, b)).toEqual([{ op: 'append', id: 'a', text: 'lo, wor' }])
  })

  it('replaces an item whose other fields changed with its text', () => {
    const a = state(conversation([text('a', 'Hello')]))
    const b = state(conversation([text('a', 'Hello, world', false)]))
    expect(roundTrip(a, b)).toEqual([{ op: 'upsert', item: text('a', 'Hello, world', false), index: 0 }])
  })

  it('inserts, removes and moves items to where the host has them', () => {
    const a = state(conversation([text('a', '1'), text('b', '2'), text('c', '3'), text('d', '4')]))
    const b = state(conversation([text('c', '3'), text('x', 'new'), text('a', '1'), text('d', '4+')]))
    const patches = roundTrip(a, b)
    expect(patches).toContainEqual({ op: 'remove', id: 'b' })
    expect(patches).toContainEqual({ op: 'append', id: 'd', text: '+' })
  })

  it('round-trips random edits', () => {
    let seed = 7
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed % n
    }
    let current = state(conversation([]))
    for (let round = 0; round < 300; round += 1) {
      const items = [...(current.conversation?.items ?? [])] as TextItem[]
      const change = random(5)
      if (change === 0 || items.length === 0) items.splice(random(items.length + 1), 0, text(`i${round}`, `t${round}`))
      else if (change === 1) items.splice(random(items.length), 1)
      else if (change === 2) {
        const at = random(items.length)
        const item = items[at] as TextItem
        items[at] = { ...item, text: `${item.text}+${round}` }
      } else if (change === 3) {
        const [moved] = items.splice(random(items.length), 1)
        if (moved !== undefined) items.splice(random(items.length + 1), 0, moved)
      } else {
        const at = random(items.length)
        const item = items[at] as TextItem
        items[at] = { ...item, streaming: !item.streaming }
      }
      const next = state(conversation(items, { running: random(2) === 0, title: random(3) === 0 ? `T${round}` : undefined }), {
        status: random(2) === 0 ? undefined : { phase: 'writing', text: 'Writing', since: round, progress: undefined, note: undefined, tone: 'info', actions: [] },
      })
      roundTrip(current, next)
      current = next
    }
  })

  it('replaces the conversation whole when the session changes', () => {
    const a = state(conversation([text('a', 'x')]))
    const b = state(conversation([text('a', 'x')], { sessionId: 'session-2' }))
    expect(roundTrip(a, b)).toEqual([{ op: 'conversation', value: b.conversation }])
    expect(roundTrip(b, state(undefined))).toEqual([{ op: 'conversation', value: undefined }])
  })

  it("sends the conversation's own fields without its items", () => {
    const a = state(conversation([text('a', 'x')]))
    const b = state(conversation([text('a', 'x')], { running: false, title: 'Fix the test' }))
    const [patch] = roundTrip(a, b)
    expect(patch?.op).toBe('meta')
    expect(patch !== undefined && 'value' in patch && patch.value !== undefined && 'items' in patch.value).toBe(false)
  })
})

describe('what the host sends is checked before the page applies it', () => {
  const carried = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

  it("reads every state of the panel's fixtures, and the focus", async () => {
    const { FIXTURES } = await import('../panel/fixtures.ts')
    for (const each of FIXTURES) expect(parseHostMessage(carried({ type: 'state', seq: 1, state: each.state })), each.name).toBeDefined()
    expect(parseHostMessage({ type: 'focus' })).toEqual({ type: 'focus' })
  })

  it('refuses a state, or a patch, that does not have the shape of the model', () => {
    const good = state(conversation([text('x', 'Hi')]))
    expect(parseHostMessage(carried({ type: 'state', seq: 1, state: good }))).toBeDefined()
    const site = { id: 'q1', label: 'registry.npmjs.org', host: 'registry.npmjs.org', port: 443, lan: false, addresses: ['104.16.0.1'], subagent: false, openSession: true, session: 'A session', lookedUp: true, allowedAsInternet: false }
    expect(parseHostMessage(carried({ type: 'patch', seq: 2, patches: [{ op: 'set', key: 'network', value: [site] }] }))).toBeDefined()
    const bad: unknown[] = [
      { type: 'state', seq: 1, state: { nonsense: true } },
      { type: 'state', seq: -1, state: good },
      { type: 'state', seq: 1, state: { ...good, notices: [{ id: 'n', tone: 'loud', text: 'Hi', actions: [] }] } },
      { type: 'state', seq: 1, state: { ...good, conversation: { ...good.conversation, items: [{ kind: 'text', id: 'x', text: 'Hi' }] } } },
      { type: 'state', seq: 1, state: { ...good, conversation: { ...good.conversation, items: [{ kind: 'nonsense', id: 'x', turn: 1, time: 0 }] } } },
      { type: 'patch', seq: 2, patches: [{ op: 'set', key: 'nonsense', value: 1 }] },
      { type: 'patch', seq: 2, patches: [{ op: 'set', key: 'network', value: [{ id: 'q1', label: 'x', host: 'x', port: '443', lan: false, addresses: [], subagent: false, openSession: false, session: 'x', lookedUp: true, allowedAsInternet: false }] }] },
      { type: 'patch', seq: 2, patches: [{ op: 'set', key: 'network', value: undefined }] },
      { type: 'patch', seq: 2, patches: [{ op: 'set', key: 'settings', value: { sendWithEnter: 'yes', showThinking: 'folded' } }] },
      { type: 'patch', seq: 2, patches: [{ op: 'upsert', item: text('x', 'Hi'), index: -1 }] },
      { type: 'patch', seq: 2, patches: [{ op: 'append', id: 'x', text: 3 }] },
      { type: 'patch', seq: 2, patches: [{ op: 'meta', value: { sessionId: 'session-1' } }] },
      { type: 'patch', seq: 2, patches: [{ op: 'nonsense' }] },
      { type: 'patch', seq: 2, patches: 'all of them' },
      { type: 'nonsense' },
      null,
    ]
    for (const message of bad) expect(parseHostMessage(carried(message)), JSON.stringify(message)).toBeUndefined()
  })
})

describe('where a message of the host does not have the shape of the model', () => {
  it('is named by its fields and places alone, never by what was there', () => {
    const good = state(conversation([text('x', 'Hi')]))
    const at = (message: unknown) => {
      const read = readHostMessage(JSON.parse(JSON.stringify(message)))
      return 'problem' in read ? read.problem : undefined
    }
    expect(at({ type: 'state', seq: 1, state: good })).toBeUndefined()
    expect(at({ type: 'state', seq: 1, state: { ...good, conversation: { ...good.conversation, items: [text('x', 'Hi'), { ...text('y', 'SECRET'), streaming: 'SECRET' }] } } })).toBe('state.conversation.items[1].streaming')
    expect(at({ type: 'state', seq: 1, state: { ...good, conversation: { ...good.conversation, items: [{ kind: 'SECRET', id: 'x' }] } } })).toBe('state.conversation.items[0].kind')
    expect(at({ type: 'patch', seq: 2, patches: [{ op: 'append', id: 'x', text: 'a' }, { op: 'set', key: 'settings', value: { sendWithEnter: 'SECRET', showThinking: 'folded' } }] })).toBe('patches[1].value(settings).sendWithEnter')
    expect(at({ type: 'patch', seq: 2, patches: [{ op: 'SECRET' }] })).toBe('patches[0].op')
    expect(at({ type: 'state', seq: -1, state: good })).toBe('seq')
  })

  it('reaches the host as an intent it reads like any other', () => {
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'unreadable', where: 'patches[1].value(settings).sendWithEnter' } })).toEqual({ type: 'intent', intent: { type: 'unreadable', where: 'patches[1].value(settings).sendWithEnter' } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'unreadable', where: 'a "quoted" value' } })).toBeUndefined()
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'unreadable', where: 'x'.repeat(301) } })).toBeUndefined()
  })
})

describe("what the panel sends is checked before the host acts on it", () => {
  it('reads every intent it knows', () => {
    expect(parsePanelMessage({ type: 'ready' })).toEqual({ type: 'ready' })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'send', text: 'Fix it', how: 'queue', chips: [{ kind: 'file', path: 'src/a.ts' }] } })).toEqual({
      type: 'intent',
      intent: { type: 'send', text: 'Fix it', how: 'queue', chips: [{ kind: 'file', path: 'src/a.ts' }] },
    })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'answerApproval', id: 'call_1', decision: 'allow-once' } })?.type).toBe('intent')
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'answerSite', id: 'q1', allow: true } })).toEqual({ type: 'intent', intent: { type: 'answerSite', id: 'q1', allow: true } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'answerSite', id: 'q1', allow: false } })).toEqual({ type: 'intent', intent: { type: 'answerSite', id: 'q1', allow: false } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'forgetSite', sessionId: 's1', key: 'registry.npmjs.org:443' } })).toEqual({ type: 'intent', intent: { type: 'forgetSite', sessionId: 's1', key: 'registry.npmjs.org:443' } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'openFile', path: 'src/a.ts', line: 3 } })).toEqual({ type: 'intent', intent: { type: 'openFile', path: 'src/a.ts', line: 3 } })
  })

  it('refuses anything else', () => {
    for (const bad of [
      null,
      'ready',
      { type: 'other' },
      { type: 'intent', intent: { type: 'send', text: 1, how: 'queue', chips: [] } },
      { type: 'intent', intent: { type: 'send', text: 'x', how: 'now', chips: [] } },
      { type: 'intent', intent: { type: 'send', text: 'x', how: 'queue', chips: [{ kind: 'selection', path: 'a', lines: { start: 3, end: 1 } }] } },
      { type: 'intent', intent: { type: 'answerApproval', id: 'x', decision: 'always' } },
      { type: 'intent', intent: { type: 'answerSite', id: 'q1', allow: 'yes' } },
      { type: 'intent', intent: { type: 'answerSite', id: 'q1' } },
      { type: 'intent', intent: { type: 'answerSite', id: '', allow: true } },
      { type: 'intent', intent: { type: 'answerSite', id: 'x'.repeat(10_000), allow: true } },
      { type: 'intent', intent: { type: 'forgetSite', sessionId: 's1', key: '' } },
      { type: 'intent', intent: { type: 'forgetSite', sessionId: 's1', key: 443 } },
      { type: 'intent', intent: { type: 'forgetSite', sessionId: 's1', key: 'x'.repeat(10_000) } },
      { type: 'intent', intent: { type: 'forgetSite', key: 'registry.npmjs.org:443' } },
      { type: 'intent', intent: { type: 'forgetSite', sessionId: '', key: 'registry.npmjs.org:443' } },
      { type: 'intent', intent: { type: 'newSession', mode: 'yolo', thinking: false } },
      { type: 'intent', intent: { type: 'openFile', path: '', line: 1 } },
      { type: 'intent', intent: { type: 'openFile', path: 'a', line: 0 } },
      { type: 'intent', intent: { type: 'action', action: 'rm -rf' } },
    ]) {
      expect(parsePanelMessage(bad)).toBeUndefined()
    }
  })
})

describe('the intents of the sessions list, plans and waiting messages', () => {
  const read = (intent: unknown): unknown => parsePanelMessage({ type: 'intent', intent })

  it('reads each, with exactly its fields', () => {
    const good: unknown[] = [
      { type: 'answerPlan', id: 'p:1:1:call_1', decision: 'newSession' },
      { type: 'answerPlan', id: 'p:1:1:call_1', decision: 'here' },
      { type: 'answerPlan', id: 'p:1:1:call_1', decision: 'keepPlanning', feedback: 'Add a rollback.' },
      { type: 'editQueued', id: 'm1', text: 'Then run it twice.' },
      { type: 'removeQueued', id: 'm1' },
      { type: 'steerQueued', id: 'm1' },
      { type: 'showSessions', show: true },
      { type: 'sessionFilter', allFolders: true, archived: false },
      { type: 'searchSessions', query: 'retry timer' },
      { type: 'searchSessions', query: '' },
      { type: 'openSession', id: 'session-1' },
      { type: 'renameSession', id: 'session-1', title: 'Retry, fixed' },
      { type: 'branchSession', id: 'session-1' },
      { type: 'branchSession', id: 'session-1', at: 's:3' },
      { type: 'exportSession', id: 'session-1' },
      { type: 'archiveSession', id: 'session-1', archived: true },
      { type: 'deleteSession', id: 'session-1' },
    ]
    for (const intent of good) expect(read(intent)).toEqual({ type: 'intent', intent })
  })

  it('refuses what is not one: a decision it does not know, words for a plan sent anywhere but back, empty titles and edits, long searches', () => {
    for (const bad of [
      { type: 'answerPlan', id: 'p:1', decision: 'approve' },
      { type: 'answerPlan', id: 'p:1', decision: 'here', feedback: 'do it' },
      { type: 'answerPlan', id: '', decision: 'here' },
      { type: 'answerPlan', id: 'p:1', decision: 'keepPlanning', feedback: 3 },
      { type: 'editQueued', id: 'm1', text: '   ' },
      { type: 'editQueued', id: 'm1' },
      { type: 'removeQueued' },
      { type: 'showSessions', show: 'yes' },
      { type: 'sessionFilter', allFolders: true },
      { type: 'searchSessions', query: 'x'.repeat(501) },
      { type: 'renameSession', id: 'session-1', title: ' ' },
      { type: 'renameSession', id: 'session-1', title: 'x'.repeat(4097) },
      { type: 'branchSession', id: 'session-1', at: 3 },
      { type: 'archiveSession', id: 'session-1' },
      { type: 'deleteSession', id: '' },
      { type: 'openSession', id: 'x'.repeat(5000) },
    ]) {
      expect(read(bad)).toBeUndefined()
    }
  })
})

describe('diffConversation', () => {
  it('is empty for the same conversation', () => {
    const c = conversation([text('a', 'x')])
    expect(diffConversation(c, c)).toEqual([])
  })
})

describe('words given back to the message box', () => {
  it('are read as the host sends them, and refused when they are not text', () => {
    expect(readHostMessage({ type: 'draft', text: 'Go on.' })).toEqual({ message: { type: 'draft', text: 'Go on.' } })
    expect(readHostMessage({ type: 'draft', text: 3 })).toEqual({ problem: 'text' })
  })
})

describe('the intents of chats, rules and web search', () => {
  const read = (intent: unknown): unknown => parsePanelMessage({ type: 'intent', intent })

  it('reads each, with exactly its fields', () => {
    for (const intent of [
      { type: 'newChat', thinking: false },
      { type: 'newChat', thinking: true },
      { type: 'alwaysAllow', id: 'a:1:1:call_1' },
      { type: 'setWebSearch', on: true },
      { type: 'setWebSearch', on: false },
      { type: 'action', action: 'leaveFullAccess' },
      { type: 'action', action: 'restartAgent' },
      { type: 'action', action: 'manageRules' },
      { type: 'action', action: 'newChat' },
    ]) {
      expect(read(intent)).toEqual({ type: 'intent', intent })
    }
    // Fields it does not know are not carried to the host.
    expect(read({ type: 'alwaysAllow', id: 'a:1', path: '/etc/passwd', mode: 'fullAccess' })).toEqual({ type: 'intent', intent: { type: 'alwaysAllow', id: 'a:1' } })
    expect(read({ type: 'setWebSearch', on: true, folder: '/elsewhere' })).toEqual({ type: 'intent', intent: { type: 'setWebSearch', on: true } })
  })

  it('refuses what is not one: a rule without its item, web search that is not on or off, a chat with a mode', () => {
    for (const bad of [
      { type: 'alwaysAllow' },
      { type: 'alwaysAllow', id: '' },
      { type: 'alwaysAllow', id: 'x'.repeat(5000) },
      { type: 'setWebSearch', on: 'yes' },
      { type: 'setWebSearch' },
      { type: 'newChat' },
      { type: 'newChat', thinking: 'off' },
      { type: 'answerApproval', id: 'a:1', decision: 'always-allow' },
    ]) {
      expect(read(bad), JSON.stringify(bad)).toBeUndefined()
    }
  })
})
