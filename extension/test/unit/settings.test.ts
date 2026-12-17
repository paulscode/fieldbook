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
      stopOlderCommandsOnNewSession: false,
      unwatchedFolders: 'renewBeforeCommands',
    })
  })

  it("reads Windows' stop of older commands at a new session, on only when it is true", () => {
    expect(readSettings((key) => ({ 'windows.stopOlderCommandsOnNewSession': true })[key])).toMatchObject({ stopOlderCommandsOnNewSession: true })
    expect(readSettings((key) => ({ 'windows.stopOlderCommandsOnNewSession': 'yes' })[key])).toMatchObject({ stopOlderCommandsOnNewSession: false })
  })

  it("reads Windows' choice for folders it cannot watch: renew after turns only when said so, full protection otherwise", () => {
    expect(readSettings((key) => ({ 'windows.unwatchedFolders': 'renewAfterTurns' })[key])).toMatchObject({ unwatchedFolders: 'renewAfterTurns' })
    expect(readSettings((key) => ({ 'windows.unwatchedFolders': 'later' })[key])).toMatchObject({ unwatchedFolders: 'renewBeforeCommands' })
  })

  it('reads goals, subagents, workflows, notifications and the budget', () => {
    const set: Record<string, unknown> = { goals: 'on', subagents: 2, workflows: 'on', notify: 'always', sessionBudgetTokens: 80_000 }
    expect(readSettings((key) => set[key])).toMatchObject({ goals: true, subagents: 2, workflows: true, notify: 'always', sessionBudgetTokens: 80_000 })
    expect(readSettings((key) => ({ subagents: 'off' })[key])).toMatchObject({ subagents: 'off' })
    expect(readSettings((key) => ({ subagents: '3' })[key])).toMatchObject({ subagents: 3 })
  })

  it('takes a subagent count dsh would not, a budget too small, or an unknown choice for the default', () => {
    for (const subagents of [-1, 2.5, 'many', null]) expect(readSettings((key) => ({ subagents })[key])).toMatchObject({ subagents: 'auto' })
    // Above dsh's own most: that most.
    for (const subagents of [9, '12', 100]) expect(readSettings((key) => ({ subagents })[key])).toMatchObject({ subagents: 8 })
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

describe("the tools Fieldbook's guard asks about, as the panel knows them", () => {
  it('are the same in the guard and the panel', async () => {
    const guard = await import('../../../shared/dsh-plugins/fieldbook-guard.mjs')
    const { isMcpTool } = await import('../../src/host/approvals/web.ts')
    for (const tool of ['mcp__web__web_search', 'mcp__web__open_page', 'mcp__x__y', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'bash', 'write', 'web_search', 'mcp', 'xmcp__a']) {
      expect(isMcpTool(tool), tool).toBe(guard.isMcpTool(tool))
    }
  })
})

describe('a file tool\'s path, resolved as dsh resolves it at the pin', () => {
  it('keeps a ".." as written, expands a leading "~/", and normalizes anything else', async () => {
    const { homedir } = await import('node:os')
    const { isUnclearPath, resolvedPath } = await import('../../src/host/sessions/tools.ts')
    expect(resolvedPath('l/../config', '/p')).toBe('/p/l/../config')
    expect(resolvedPath('/p/a/../b', '/q')).toBe('/p/a/../b')
    expect(resolvedPath('~/x/.bashrc', '/p')).toBe(`${homedir()}/x/.bashrc`)
    expect(resolvedPath('./src//a.ts', '/p')).toBe('/p/src/a.ts')
    expect(resolvedPath('/p/./b', '/q')).toBe('/p/b')
    for (const unclear of ['l/../config', '../x', '~/a', '~', '~other/a']) expect(isUnclearPath(unclear), unclear).toBe(true)
    for (const clear of ['src/a.ts', '/p/a', 'a..b', '.../x']) expect(isUnclearPath(clear), clear).toBe(false)
  })
})

describe("VS Code's proxy setting, as Fieldbook may show it", () => {
  it('never shows a user or a password, an @ in the password included, with or without a scheme', async () => {
    const { proxyShown } = await import('../../src/host/settings.ts')
    expect(proxyShown('http://proxy.example:3128')).toBe('http://proxy.example:3128')
    expect(proxyShown('http://me:secret@proxy.example:3128')).toBe('http://proxy.example:3128')
    expect(proxyShown('http://me:p@ss@word@proxy.example:3128/')).toBe('http://proxy.example:3128/')
    expect(proxyShown('me:p@ss/w@rd@proxy.example:3128')).toBe('proxy.example:3128')
    expect(proxyShown('me:secret@proxy.example')).toBe('proxy.example')
    for (const shown of ['http://me:p@ss@word@proxy.example:3128', 'me:p@ss@proxy.example']) expect(proxyShown(shown)).not.toMatch(/me|p@ss|word|ss@/)
    expect(proxyShown('  ')).toBeUndefined()
    expect(proxyShown(5)).toBeUndefined()
    expect(proxyShown('http://me@')).toBeUndefined()
  })
})
