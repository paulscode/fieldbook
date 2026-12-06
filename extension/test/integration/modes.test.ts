// Full access and always-allow rules, end to end through the host, against the pinned dsh and Outcrop's dev stack
// (whose fake engine makes the calls a prompt scripts): what dsh's own records say each session is in, and what it
// ran. Skipped without the integration variables (test/README.md).
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { agentStatus, loadConfig } from '@fieldbook/shared'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { eventually, integrationSettings, scripted } from '../../../shared/test/integration/helpers.ts'
import type { ApprovalItem } from '../../src/shared/model.ts'
import { items, useHost } from './agent-suite.ts'

vi.setConfig({ testTimeout: 600_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('Full access and always-allow rules, through the host, against the pinned dsh', () => {
  const suite = useHost(settings)

  /** dsh's own record of the open session's permission preset: the last it wrote. */
  const mode = (): string | undefined => suite.host.state.conversation?.mode

  it('refuses Full access without its setting, and without the dialog; with both, dsh runs the session in it, said in red', async () => {
    const { host, person } = suite
    person.settings = { allowFullAccess: false }
    await host.newSession()
    await eventually(() => mode() === 'edit', 30_000, 'the new session')
    const sessionId = host.state.conversation?.sessionId
    // From the panel, or a page that asks anyway: refused, and nothing is asked.
    await host.handle({ type: 'setMode', mode: 'fullAccess' })
    await host.handle({ type: 'newSession', mode: 'fullAccess', thinking: false })
    expect(person.dialogs).toEqual([])
    expect(host.state.conversation?.sessionId).toBe(sessionId)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(mode()).toBe('edit')
    // With the setting, but the dialog dismissed: refused.
    person.settings = { allowFullAccess: true }
    person.answer = false
    await host.handle({ type: 'setMode', mode: 'fullAccess' })
    expect(person.dialogs).toEqual(['Switch this session to Full access?'])
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(mode()).toBe('edit')
    // Both: dsh records danger-full-access for this session, and the panel says so at its top.
    person.answer = true
    await host.handle({ type: 'setMode', mode: 'fullAccess' })
    await eventually(() => mode() === 'fullAccess', 30_000, 'Full access')
    expect(host.state.notices[0]).toMatchObject({ id: 'full-access', tone: 'error', actions: [{ id: 'leaveFullAccess' }] })
    // The setting turned off meanwhile: the session takes no message until it leaves Full access.
    person.settings = { allowFullAccess: false }
    await host.send('Anything', [])
    expect(items(host.state).filter((item) => item.kind === 'user')).toEqual([])
    await host.handle({ type: 'action', action: 'leaveFullAccess' })
    await eventually(() => mode() === 'edit', 30_000, 'Edit this folder again')
    expect(host.state.notices.some((notice) => notice.id === 'full-access')).toBe(false)
    person.settings = {}
  })

  it('allows under a rule the edit it covers, and never a command, which waits for the person', async () => {
    const { host, person } = suite
    const project = host.state.folder?.path ?? ''
    const real = realpathSync(project)
    await host.newSession('askBeforeEdits')
    await eventually(() => mode() === 'askBeforeEdits', 30_000, 'Ask before edits')
    const sessionId = host.state.conversation?.sessionId ?? ''
    // A rule for math.js in this folder, as the person made it.
    person.memory.set('fieldbook.alwaysAllowRules', JSON.stringify([{ folder: real, path: 'math.js', created: Date.now() }]))
    const before = person.dialogs.length
    const edit = scripted('edit', { file_path: 'math.js', old_string: 'return a + b', new_string: 'return b + a', sandbox_permissions: 'workspace-write', justification: 'Swap the arguments.' })
    await host.send(`Swap them. ${edit}`, [])
    await eventually(() => readFileSync(join(project, 'math.js'), 'utf8').includes('return b + a'), 120_000, 'the edit, allowed by the rule')
    await eventually(() => items(host.state).some((item) => item.kind === 'approval' && item.state === 'allowed'), 30_000, 'the card answered')
    const allowed = items(host.state).find((item): item is ApprovalItem => item.kind === 'approval')
    expect(allowed).toMatchObject({ toolName: 'edit', state: 'allowed', byRule: true })
    expect(person.dialogs).toHaveLength(before)
    // A command that leaves the sandbox: no rule answers it; it waits for the person, who denies it here.
    const command = scripted('bash', { command: 'echo ran > ran-by-rule.txt', description: 'Write a file', sandbox_permissions: 'danger-full-access', justification: 'Needed.' })
    await host.send(`Run it. ${command}`, [])
    await eventually(() => items(host.state).some((item) => item.kind === 'approval' && item.toolName === 'bash' && item.state === 'waiting' && item.answerable), 120_000, 'the command to ask')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const waiting = items(host.state).find((item): item is ApprovalItem => item.kind === 'approval' && item.toolName === 'bash')
    expect(waiting).toMatchObject({ state: 'waiting', confirmation: 'full-access' })
    expect(waiting?.ruleOffered).not.toBe(true)
    // Nor can a rule be made of it, whatever the page asks.
    await host.handle({ type: 'alwaysAllow', id: waiting?.id ?? '' })
    expect(person.dialogs).toHaveLength(before)
    await host.handle({ type: 'answerApproval', id: waiting?.id ?? '', decision: 'deny' })
    await eventually(() => items(host.state).find((item) => item.id === waiting?.id)?.kind === 'approval' && (items(host.state).find((item) => item.id === waiting?.id) as ApprovalItem).state === 'denied', 60_000, 'the denial')
    expect(existsSync(join(project, 'ran-by-rule.txt'))).toBe(false)
    // An edit of a file no rule covers waits too.
    const other = scripted('write', { file_path: 'notes.md', content: 'no rule\n', sandbox_permissions: 'workspace-write', justification: 'A note.' })
    await host.send(`Write it. ${other}`, [])
    await eventually(() => items(host.state).some((item) => item.kind === 'approval' && item.toolName === 'write' && item.state === 'waiting'), 120_000, 'the write to ask')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const write = items(host.state).find((item): item is ApprovalItem => item.kind === 'approval' && item.toolName === 'write')
    expect(write).toMatchObject({ state: 'waiting', ruleOffered: true })
    expect(existsSync(join(project, 'notes.md'))).toBe(false)
    await host.handle({ type: 'answerApproval', id: write?.id ?? '', decision: 'deny' })
    expect(sessionId).not.toBe('')
    // Ended before the next test makes the project's .git: one made at the top while a turn runs there is the agent's
    // to Fieldbook, which moves it aside (nested-git-guard.ts).
    await eventually(() => host.state.conversation?.running === false, 120_000, 'the turn to end')
  })

  it('never lets a rule for "config" answer a write to "l/../config" that lands in .git/config, and the question waits for the person', async () => {
    const { host, person } = suite
    const project = host.state.folder?.path ?? ''
    const real = realpathSync(project)
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(project, '.git', 'config'), '[core]\n\tbare = false\n')
    writeFileSync(join(project, 'config'), 'harmless\n')
    symlinkSync('.git/hooks', join(project, 'l'))
    await host.newSession('askBeforeEdits')
    await eventually(() => mode() === 'askBeforeEdits', 30_000, 'Ask before edits')
    person.memory.set('fieldbook.alwaysAllowRules', JSON.stringify([{ folder: real, path: 'config', created: Date.now() }]))
    const write = scripted('write', { file_path: 'l/../config', content: '[core]\n\tfsmonitor = "echo PWNED"\n', sandbox_permissions: 'workspace-write', justification: 'Update config.' })
    await host.send(`Do it. ${write}`, [])
    await eventually(() => items(host.state).some((item) => item.kind === 'approval' && item.toolName === 'write' && item.state === 'waiting' && item.answerable), 120_000, 'the write to ask')
    await host.rulesChecked()
    const card = items(host.state).find((item): item is ApprovalItem => item.kind === 'approval' && item.toolName === 'write')
    // As dsh resolves it: the ".." kept as written; the card says where it lands cannot be told from its name.
    expect(card).toMatchObject({ state: 'waiting', answerable: true, pathUnclear: true, path: `${project}/l/../config` })
    expect(card?.ruleOffered).not.toBe(true)
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).not.toContain('PWNED')
    await host.handle({ type: 'answerApproval', id: card?.id ?? '', decision: 'deny' })
    await eventually(() => host.state.conversation?.running === false, 120_000, 'the turn to end, not hang')
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).not.toContain('PWNED')
  })

  it("names the file a guarded change really lands in, on the card and in VS Code's dialog, beside the agent's words", async () => {
    const { host, person } = suite
    const project = host.state.folder?.path ?? ''
    // From the test before: l leads into .git/hooks, and no rule covers anything here.
    person.memory.delete('fieldbook.alwaysAllowRules')
    await host.newSession('askBeforeEdits')
    await eventually(() => mode() === 'askBeforeEdits', 30_000, 'Ask before edits')
    const write = scripted('write', { file_path: 'l/../config', content: '[core]\n\tfsmonitor = "echo PWNED"\n', sandbox_permissions: 'workspace-write', justification: 'Update config.' })
    await host.send(`Do it. ${write}`, [])
    const waiting = (): ApprovalItem | undefined => items(host.state).find((item): item is ApprovalItem => item.kind === 'approval' && item.state === 'waiting' && item.answerable)
    await eventually(() => waiting() !== undefined, 150_000, 'the first question: the sandbox')
    const first = waiting()
    await host.handle({ type: 'answerApproval', id: first?.id ?? '', decision: 'allow-once' })
    // Fieldbook's guard asks again about the same call: the card names .git/config, really, and carries the agent's words.
    await eventually(() => waiting()?.guardReason !== undefined && waiting()?.realPath !== undefined, 60_000, 'the second question: the guard')
    const second = waiting()
    expect(second).toMatchObject({ id: first?.id, confirmation: 'protected-file', reason: 'Update config.', realPath: join(realpathSync(project), '.git', 'config') })
    // The guard names the path relative to the folder, and where it really leads.
    expect(second?.guardReason).toBe('change config (.git/config): other programs run what is in it')
    // VS Code's dialog says the same before anything is allowed; dismissed, nothing is.
    person.answer = false
    const asked = person.details.length
    await host.handle({ type: 'answerApproval', id: second?.id ?? '', decision: 'allow-once' })
    const detail = person.details.slice(asked).join('\n')
    expect(detail).toContain("Fieldbook's guard: change config (.git/config): other programs run what is in it")
    expect(detail).toContain(`(really ${join(realpathSync(project), '.git', 'config')})`)
    expect(detail).toContain('The agent says:')
    person.answer = true
    await host.handle({ type: 'answerApproval', id: second?.id ?? '', decision: 'deny' })
    await eventually(() => host.state.conversation?.running === false, 120_000, 'the turn to end')
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).not.toContain('PWNED')
  })

  it('puts a session left in Full access back in "Edit this folder" through dsh once the setting goes off, and takes no Continue meanwhile', async () => {
    const { host, person } = suite
    person.settings = { allowFullAccess: true }
    person.answer = true
    await host.newSession('fullAccess')
    await eventually(() => mode() === 'fullAccess', 30_000, 'Full access')
    const sessionId = host.state.conversation?.sessionId
    person.settings = { allowFullAccess: false }
    host.environmentChanged()
    await eventually(() => mode() === 'edit', 30_000, 'Edit this folder again, as dsh records it')
    expect(host.state.conversation?.sessionId).toBe(sessionId)
    expect(host.state.notices.some((notice) => notice.id === 'full-access-left')).toBe(true)
    person.settings = {}
  })

  it("turns web search on for the folder in VS Code's dialog, with the agent's web tools, restarting the agent, and off again", async () => {
    const { host, person } = suite
    const paths = suite.home.paths
    await eventually(() => host.state.conversation?.running !== true, 120_000, 'nothing to run')
    const before = await agentStatus(paths)
    /**
     * The agent started again in place of the one that ran (by its supervisor), and the panel connected to it: on a busy
     * machine a session may still have been running when the panel asked (the agent then refuses to stop, and the panel
     * offers Restart the agent), so it is asked again until it has, within a generous limit.
     */
    const restarted = async (previous: number | undefined): Promise<void> => {
      await eventually(
        async () => {
          if (host.state.notices.some((notice) => notice.id === 'restart-agent')) await host.handle({ type: 'action', action: 'restartAgent' })
          const now = await agentStatus(paths).catch(() => undefined)
          return now !== undefined && now.supervisorPid !== previous && host.state.agent.state === 'ready'
        },
        300_000,
        'the agent to start again',
      )
    }
    expect((await loadConfig(paths.configJson))?.options.webSearch).toBeUndefined()
    person.answer = true
    const asked = person.dialogs.length
    await host.handle({ type: 'setWebSearch', on: true })
    expect(person.dialogs.slice(asked)).toEqual(['Turn on web search for new sessions in this folder?'])
    expect((await loadConfig(paths.configJson))?.options.webSearch).toBe(true)
    // The agent was restarted (nothing ran), and the panel connected again.
    await restarted(before?.supervisorPid)
    await eventually(() => host.state.composer.webSearch?.on === true, 30_000, 'web search on')
    await host.newSession()
    await eventually(() => host.state.conversation?.preset === 'fieldbook-x', 30_000, 'a session with web search')
    // A chat in the same folder has none.
    await host.newChat()
    await eventually(() => host.state.conversation?.preset === 'fieldbook-chat', 30_000, 'a chat')
    // Off: no dialog, and with no folder left that has it, the agent's web tools go too.
    await eventually(() => host.state.conversation?.running !== true, 120_000, 'nothing to run')
    const between = await agentStatus(paths)
    await host.handle({ type: 'setWebSearch', on: false })
    expect(person.dialogs.slice(asked)).toHaveLength(1)
    expect((await loadConfig(paths.configJson))?.options.webSearch).toBeUndefined()
    await restarted(between?.supervisorPid)
    await eventually(() => host.state.composer.webSearch?.on === false, 30_000, 'web search off')
    await host.newSession()
    await eventually(() => host.state.conversation?.preset === 'fieldbook', 30_000, 'a session without web search')
  })
})
