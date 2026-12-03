// What the cards say, drawn by React as the panel draws them (to static markup: no browser, no host).
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ApprovalItem, Item, PanelSettings, ToolItem } from '../../src/shared/model.ts'
import { ItemView } from '../../src/webview/items.tsx'

const SETTINGS: PanelSettings = { sendWithEnter: true, showThinking: 'folded' }
const FOLDER = '/home/you/project'

/** The text a card shows, tags left out. */
function drawn(item: Item, folder: string | undefined = FOLDER): string {
  const markup = renderToStaticMarkup(createElement(ItemView, { item, send: () => undefined, settings: SETTINGS, folder }))
  return markup
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

const APPROVAL: ApprovalItem = {
  kind: 'approval',
  id: 'a:1',
  turn: 1,
  time: 0,
  callId: 'call_1',
  toolName: 'bash',
  subject: 'make install',
  subjectShown: 'make install',
  fullAccess: true,
  runsIn: FOLDER,
  path: undefined,
  outsideFolder: false,
  background: false,
  reason: 'It needs the network.',
  changedFilesItRuns: [],
  state: 'waiting',
  answerable: true,
  confirmation: 'full-access',
}

const COMMAND: ToolItem = {
  kind: 'tool',
  id: 'c:1',
  turn: 1,
  time: 0,
  callId: 'call_1',
  name: 'bash',
  title: '$ make install',
  state: 'running',
  detail: { tool: 'command', command: 'make install', description: undefined, fullAccess: true, runsIn: FOLDER, outsideFolder: false, exitCode: undefined, background: false },
  endedAt: undefined,
  output: undefined,
  outputTruncated: false,
}

describe('where a command runs, on its cards', () => {
  it('names the folder on the approval card, and warns when it is outside the session folder', () => {
    expect(drawn(APPROVAL)).toContain(`In ${FOLDER}`)
    expect(drawn(APPROVAL)).not.toContain('outside this session')
    const elsewhere = drawn({ ...APPROVAL, runsIn: '/home/you', outsideFolder: true, background: true })
    expect(elsewhere).toContain('In /home/you')
    expect(elsewhere).toContain("It runs outside this session's folder")
    expect(elsewhere).toContain('It keeps running in the background once allowed.')
  })

  it('says on the tool card where a command runs when that is not the session folder, and that it runs in the background', () => {
    expect(drawn(COMMAND)).not.toContain(' In ')
    const moved = drawn({ ...COMMAND, detail: { ...COMMAND.detail, runsIn: '/home/you/other', outsideFolder: true, background: true } as ToolItem['detail'] })
    expect(moved).toContain("In /home/you/other: outside this session's folder")
    expect(moved).toContain('in the background')
  })
})
