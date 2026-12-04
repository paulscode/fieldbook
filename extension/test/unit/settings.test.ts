import { describe, expect, it } from 'vitest'
import { readSettings } from '../../src/host/settings.ts'

describe("the extension's settings", () => {
  it('has the defaults of PLAN §4.11: Edit this folder, thinking off, the chips on, Enter sends', () => {
    expect(readSettings(() => undefined)).toEqual({
      defaultMode: 'edit',
      allowFullAccess: false,
      thinking: false,
      attachOpenFile: true,
      attachSelection: true,
      saveBeforeTurn: true,
      sendWithEnter: true,
      showThinking: 'folded',
      home: '',
      goals: false,
      subagents: 'auto',
      workflows: false,
      notify: 'whenHidden',
      sessionBudgetTokens: 60_000,
    })
  })

  it('reads goals, subagents, workflows, notifications and the budget', () => {
    const set: Record<string, unknown> = { goals: 'on', subagents: 2, workflows: 'on', notify: 'always', sessionBudgetTokens: 80_000 }
    expect(readSettings((key) => set[key])).toMatchObject({ goals: true, subagents: 2, workflows: true, notify: 'always', sessionBudgetTokens: 80_000 })
    expect(readSettings((key) => ({ subagents: 'off' })[key])).toMatchObject({ subagents: 'off' })
    expect(readSettings((key) => ({ subagents: '3' })[key])).toMatchObject({ subagents: 3 })
  })

  it('takes a subagent count dsh would not, a budget too small, or an unknown choice for the default', () => {
    for (const subagents of [-1, 9, 2.5, 'many', '12', null]) expect(readSettings((key) => ({ subagents })[key])).toMatchObject({ subagents: 'auto' })
    for (const sessionBudgetTokens of [0, 999, 1.5, '60000']) expect(readSettings((key) => ({ sessionBudgetTokens })[key])).toMatchObject({ sessionBudgetTokens: 60_000 })
    expect(readSettings((key) => ({ notify: 'loud', goals: true, workflows: true })[key])).toMatchObject({ notify: 'whenHidden', goals: false, workflows: false })
  })

  it('reads what is set', () => {
    const set: Record<string, unknown> = { defaultMode: 'askBeforeEdits', thinking: 'on', attachSelection: false, sendWithEnter: false, showThinking: 'hidden', home: '/home/you/fb' }
    expect(readSettings((key) => set[key])).toMatchObject({ defaultMode: 'askBeforeEdits', thinking: true, attachSelection: false, sendWithEnter: false, showThinking: 'hidden', home: '/home/you/fb' })
  })

  it('takes anything not valid for the default, so no mode the MVP does not offer comes in', () => {
    const set: Record<string, unknown> = { defaultMode: 'fullAccess', allowFullAccess: 'yes', thinking: true, attachOpenFile: 'yes', showThinking: 'loud', home: 42 }
    expect(readSettings((key) => set[key])).toMatchObject({ defaultMode: 'edit', allowFullAccess: false, thinking: false, attachOpenFile: true, showThinking: 'folded', home: '' })
  })
})
