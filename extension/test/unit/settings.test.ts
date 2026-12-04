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
    })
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

describe('the presets the panel knows by name, as the shared core defines them', () => {
  it('names the chat preset and the presets with web search exactly as @fieldbook/shared does', async () => {
    const shared = await import('@fieldbook/shared')
    const { CHAT_PRESET, hasWebTools, isChat } = await import('../../src/shared/model.ts')
    expect(CHAT_PRESET).toBe(shared.CHAT_PRESET_ID)
    for (const id of shared.ALL_PRESET_IDS) {
      expect(isChat(id), id).toBe(id === shared.CHAT_PRESET_ID)
      expect(hasWebTools(id), id).toBe(shared.presetHasWeb(id))
    }
    for (const other of [undefined, '', 'standard', 'fieldbook-wx']) expect(hasWebTools(other) || isChat(other)).toBe(false)
  })
})
