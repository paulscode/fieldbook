// What the panel works out from the state to draw it: rows, line diffs, what a screen reader is told, numbers in words.
import { describe, expect, it } from 'vitest'
import type { Item, PanelSettings, ToolItem } from '../../src/shared/model.ts'
import { keyAction, modeSwitchCost } from '../../src/webview/Composer.tsx'
import { rowFacts } from '../../src/webview/Sessions.tsx'
import { NO_SESSIONS } from '../../src/shared/model.ts'
import type { PanelState } from '../../src/shared/model.ts'
import { approvalKey } from '../../src/webview/items.tsx'
import { ago, clock, contextMeter, exploredTitle, finishedSentences, lineDiff, rowsOf, speedLine, spoken, statusLead, statusParts, statusWords, tokensShort } from '../../src/webview/view.ts'

const FOLDED: PanelSettings = { sendWithEnter: true, showThinking: 'folded' }

function read(id: string, path: string, turn = 1): ToolItem {
  return { kind: 'tool', id, turn, time: 0, callId: id, name: 'read', title: `Read ${path}`, state: 'done', detail: { tool: 'read', path: `/p/${path}`, lines: undefined }, endedAt: 1, output: undefined, outputTruncated: false, errorCode: undefined, following: false }
}

function search(id: string): ToolItem {
  return { ...read(id, 'x'), name: 'grep', title: 'Search x', detail: { tool: 'search', pattern: 'x', path: undefined, found: 2 } }
}

const text = (id: string, turn = 1): Item => ({ kind: 'text', id, turn, time: 0, text: 'Hi', streaming: false, interrupted: false })
const thought = (id: string, streaming = false): Item => ({ kind: 'thinking', id, turn: 1, time: 0, text: 'Hm', streaming, durationMs: 1000 })

describe('the rows of the conversation', () => {
  it('groups reads and searches that follow one another, across finished thinking, under the first one\'s id', () => {
    const rows = rowsOf([text('a'), read('r1', 'a.ts'), thought('t1'), read('r2', 'b.ts'), search('s1'), text('b')], FOLDED)
    expect(rows.map((row) => [row.kind, row.id])).toEqual([
      ['item', 'a'],
      ['explored', 'r1'],
      ['item', 'b'],
    ])
    const group = rows[1]
    expect(group?.kind === 'explored' ? group.items.map((item) => item.id) : []).toEqual(['r1', 't1', 'r2', 's1'])
  })

  it('leaves a single read alone, keeps thinking after the last read out of the group, and never groups across turns', () => {
    expect(rowsOf([read('r1', 'a.ts'), text('a')], FOLDED).map((row) => row.kind)).toEqual(['item', 'item'])
    expect(rowsOf([read('r1', 'a.ts'), read('r2', 'b.ts'), thought('t1')], FOLDED).map((row) => row.id)).toEqual(['r1', 't1'])
    expect(rowsOf([read('r1', 'a.ts'), read('r2', 'b.ts', 2)], FOLDED).map((row) => row.kind)).toEqual(['item', 'item'])
    expect(rowsOf([read('r1', 'a.ts'), thought('t1', true), read('r2', 'b.ts')], FOLDED).map((row) => row.kind)).toEqual(['item', 'item', 'item'])
  })

  it('leaves thinking out when the setting hides it', () => {
    const rows = rowsOf([read('r1', 'a.ts'), thought('t1'), read('r2', 'b.ts')], { ...FOLDED, showThinking: 'hidden' })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind === 'explored' ? rows[0].items.map((item) => item.id) : []).toEqual(['r1', 'r2'])
  })

  it('names a group as the design does', () => {
    expect(exploredTitle([read('1', 'retry.ts'), read('2', 'net.test.ts')])).toBe('Read retry.ts, net.test.ts')
    expect(exploredTitle(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => read(name, `${name}.ts`)))).toBe('Explored 8 files')
    expect(exploredTitle([read('1', 'a.ts'), read('2', 'a.ts'), search('s')])).toBe('Read a.ts · 1 search')
    expect(exploredTitle([search('1'), search('2'), search('3')])).toBe('Searched 3 times')
  })
})

describe('a change, line by line', () => {
  it('marks what was removed and added, and keeps what stayed', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toEqual([
      { op: 'same', text: 'a' },
      { op: 'removed', text: 'b' },
      { op: 'added', text: 'B' },
      { op: 'same', text: 'c' },
      { op: 'added', text: 'd' },
    ])
    expect(lineDiff('', 'new')).toEqual([{ op: 'added', text: 'new' }])
  })

  it('shows all of the old, then all of the new, when a side is very long', () => {
    const long = Array.from({ length: 500 }, (_, index) => `line ${index}`).join('\n')
    const lines = lineDiff(long, 'x')
    expect(lines).toHaveLength(501)
    expect(lines.at(-1)).toEqual({ op: 'added', text: 'x' })
  })
})

describe('what a screen reader is told of an answer being written', () => {
  it('is its finished sentences, not a word that merely has a dot in it', () => {
    expect(finishedSentences('Use retry.ts for it. Then 3.5 is', 0, false)).toEqual({ said: 'Use retry.ts for it.', upTo: 20 })
    expect(finishedSentences('Use retry.ts for it. Then 3.5 is', 20, false)).toEqual({ said: '', upTo: 20 })
    expect(finishedSentences('Use retry.ts for it. Then 3.5 is fine', 20, true)).toEqual({ said: 'Then 3.5 is fine', upTo: 37 })
  })

  it('leaves out the marks of Markdown', () => {
    expect(spoken('## Fixed\n\nThe **timer** is cleared in `finally`. See [retry.ts](src/retry.ts).')).toBe('Fixed The timer is cleared in finally . See retry.ts.')
  })
})

describe('the status line', () => {
  it('draws what is between backticks as code, whole, with its hidden characters named', () => {
    expect(statusParts('Running `npm test`')).toEqual({ before: 'Running ', code: 'npm test', after: '' })
    expect(statusParts('Running `echo `date``')).toEqual({ before: 'Running ', code: 'echo `date`', after: '' })
    expect(statusParts('Running `rm \u202Ex`')).toEqual({ before: 'Running ', code: 'rm ⟨U+202E⟩x', after: '' })
    expect(statusParts("Waiting for a subagent: \u202Ereading")).toEqual({ before: 'Waiting for a subagent: ⟨U+202E⟩reading', code: undefined, after: '' })
    expect(statusWords('Running `npm test`')).toBe('Running npm test')
  })

  it('is announced again when its lead words change, not when its numbers move', () => {
    expect(statusLead('Reading the prompt: about 12,400 of 20,100 tokens')).toBe(statusLead('Reading the prompt: about 15,000 of 20,100 tokens'))
    expect(statusLead('Reading the prompt: about 12,400 of 20,100 tokens')).not.toBe(statusLead('The server is reading this conversation again: about 9,000 of 31,000 tokens'))
    expect(statusLead("Can't reach ai-server.local. Trying again in 10 s")).toBe(statusLead("Can't reach ai-server.local. Trying again in 9 s"))
    expect(statusLead('Writing · 38 tokens a second')).toBe(statusLead('Writing'))
  })
})

describe('the keys', () => {
  it('of the message box are what its buttons say, with "send with Enter" on and off', () => {
    const key = (extra: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }>) => ({ key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra })
    expect(keyAction(key({}), true)).toBe('send')
    expect(keyAction(key({ ctrlKey: true }), true)).toBe('steer')
    expect(keyAction(key({ metaKey: true }), true)).toBe('steer')
    expect(keyAction(key({ shiftKey: true }), true)).toBeUndefined()
    expect(keyAction(key({}), false)).toBeUndefined()
    expect(keyAction(key({ ctrlKey: true }), false)).toBe('send')
    expect(keyAction(key({ ctrlKey: true, shiftKey: true }), false)).toBe('steer')
    expect(keyAction(key({ altKey: true }), true)).toBeUndefined()
  })

  it("of an approval go by the letter typed, and by the key's place only when no plain letter was typed", () => {
    expect(approvalKey({ key: 'a', code: 'KeyA' })).toBe('a')
    expect(approvalKey({ key: 'D', code: 'KeyD' })).toBe('d')
    expect(approvalKey({ key: 'q', code: 'KeyA' })).toBeUndefined()
    expect(approvalKey({ key: 'e', code: 'KeyD' })).toBeUndefined()
    expect(approvalKey({ key: 'a', code: 'KeyQ' })).toBe('a')
    expect(approvalKey({ key: 'å', code: 'KeyA' })).toBe('a')
    expect(approvalKey({ key: '∂', code: 'KeyD' })).toBe('d')
  })
})

describe('numbers in words', () => {
  it('says the clock, tokens and the context as the design does', () => {
    expect(clock(18_000)).toBe('0:18')
    expect(clock(3_725_000)).toBe('1:02:05')
    expect(tokensShort(47_000)).toBe('47K')
    expect(tokensShort(1500)).toBe('1.5K')
    expect(contextMeter(47_000, 262_144, 196)).toEqual({ percent: 18, text: '47K of 262K tokens · about 4 min to re-read if the server forgets this conversation' })
    expect(contextMeter(47_000, 262_144, undefined)?.text).toBe('47K of 262K tokens')
    expect(contextMeter(undefined, 262_144, 196)).toBeUndefined()
    expect(speedLine({ host: 'h', state: 'ok', preset: undefined, readsPerSecond: 196, checkedAt: undefined })).toBe('Your server reads about 200 tokens a second. Short, specific requests work best.')
    expect(speedLine(undefined)).toBeUndefined()
  })
})

describe('the sessions list, in words', () => {
  const NOW = Date.UTC(2026, 11, 3, 12)
  it('says when, as people do', () => {
    expect(ago(NOW - 20_000, NOW)).toBe('just now')
    expect(ago(NOW - 12 * 60_000, NOW)).toBe('12 min ago')
    expect(ago(NOW - 3 * 3_600_000, NOW)).toBe('3 h ago')
    expect(ago(NOW - 26 * 3_600_000, NOW)).toBe('yesterday')
    expect(ago(NOW - 4 * 86_400_000, NOW)).toBe('4 days ago')
    expect(ago(Date.UTC(2026, 10, 1), NOW)).toBe('2026-11-01')
    expect(ago(NOW + 5000, NOW)).toBe('just now')
  })

  it("says each session's facts in a line: status, when, unread, archived, its folder when every folder is shown", () => {
    const row = { id: 'a', title: 'A', editTitle: 'A', folderName: 'other', inFolder: false, status: 'waiting' as const, updatedAt: NOW - 12 * 60_000, unread: true, current: false, archived: true, parentId: undefined }
    expect(rowFacts(row, NOW, true)).toBe('needs you · 12 min ago · unread · archived · in other')
    expect(rowFacts({ ...row, status: 'running', unread: false, archived: false }, NOW, false)).toBe('running')
  })
})

describe('a switch into or out of Plan mode', () => {
  const state = (mode: 'edit' | 'plan', items: number, used: number | undefined): PanelState =>
    ({
      server: { host: 'h', state: 'ok', preset: undefined, readsPerSecond: 200, checkedAt: undefined },
      conversation: { sessionId: 's', cwd: '/p', workingDirectory: '/p', title: undefined, preset: undefined, mode, thinking: false, running: false, todos: undefined, items: Array.from({ length: items }, (_, index) => ({ kind: 'notice', id: `n${index}`, turn: 1, time: 0, notice: 'mode', tone: 'info', text: 'x', detail: undefined })), queued: [], hasOlder: false, context: { window: 262_144, used } },
      sessions: NO_SESSIONS,
      checkpoints: undefined,
    }) as unknown as PanelState

  it('says what it costs before it happens, only with a conversation to read again, and only to or from Plan', () => {
    expect(modeSwitchCost(state('edit', 3, 24_000), 'plan')).toBe('Plan mode makes the server read this conversation again at the next step: about 2 min.')
    expect(modeSwitchCost(state('plan', 3, 24_000), 'edit')).toBe('Leaving plan mode makes the server read this conversation again at the next step: about 2 min.')
    expect(modeSwitchCost(state('plan', 3, undefined), 'edit')).toBe('Leaving plan mode makes the server read this conversation again at the next step.')
    expect(modeSwitchCost(state('edit', 3, 24_000), 'askBeforeEdits')).toBeUndefined()
    expect(modeSwitchCost(state('edit', 0, 24_000), 'plan')).toBeUndefined()
    expect(modeSwitchCost(state('plan', 3, 24_000), 'plan')).toBeUndefined()
  })
})
