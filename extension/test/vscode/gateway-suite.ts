// The extension in VS Code with its real parts: the gateway adapter, the agent started by a supervisor, the pinned
// dsh, and Outcrop's dev stack, in a throwaway Fieldbook home made as the integration tests make theirs. run.mjs runs
// it when FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE are set. The agent it starts is
// stopped, and its home removed, at the end.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import * as vscode from 'vscode'
import { readInstall, writeInstall } from '@fieldbook/shared'
import { integrationSettings, makeHome, scripted } from '../../../shared/test/integration/helpers.ts'
import type { FieldbookApi } from '../../src/host/extension.ts'
import type { PanelState } from '../../src/shared/model.ts'

async function until(check: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const summaries = (state: PanelState): number => state.conversation?.items.filter((item) => item.kind === 'summary').length ?? 0

/** The entry point @vscode/test-electron calls in the extension host. */
export async function run(): Promise<void> {
  const settings = integrationSettings()
  const node = process.env['FIELDBOOK_TEST_NODE']
  const repository = process.env['FIELDBOOK_REPOSITORY']
  if (settings === undefined || node === undefined || repository === undefined) throw new Error('The gateway suite needs the integration variables, and run.mjs.')
  const home = await makeHome(settings)
  const extension = vscode.extensions.getExtension<FieldbookApi>('paulscode.fieldbook')
  assert.ok(extension)
  const testing = (await extension.activate()).testing
  assert.ok(testing)
  try {
    // The extension host's own program is VS Code's: the agent runs on the Node that runs the tests.
    const record = await readInstall(home.paths.installJson)
    assert.ok(record)
    const version = spawnSync(node, ['--version'], { encoding: 'utf8' }).stdout.trim().replace(/^v/, '')
    await writeInstall(home.paths.installJson, { ...record, node: { path: node, version } })
    const supervisor = { command: node, args: [join(repository, 'shared', 'test', 'integration', 'serve.ts'), '{}'], env: home.env }
    // Everything else as the extension has it: the real adapter (connection, gateway client), the real monitor.
    const host = testing.restart({ paths: () => ({ paths: home.paths, env: home.env }), findInstall: async () => ({ kind: 'ok', record: { ...record, node: { path: node, version } }, supervisor }) })
    await vscode.commands.executeCommand('fieldbook.panel.focus')
    await until(() => host.state.agent.state === 'ready', 'the agent, started and signed in to', 150_000)
    await until(() => host.state.server?.state === 'ok', "the dev stack's /health, asked straight", 30_000)
    console.log('  ✓ the agent started by its supervisor, connected through the gateway, and the server asked')

    await host.handle({ type: 'send', text: 'Say hello.', chips: [], how: 'queue' })
    await until(() => summaries(host.state) === 1, 'the answer', 120_000)
    const items = host.state.conversation?.items ?? []
    assert.deepEqual(
      items.map((item) => item.kind).filter((kind) => kind !== 'thinking'),
      ['user', 'text', 'summary'],
    )
    assert.equal(host.state.status?.phase, 'done')
    console.log('  ✓ a message to the real agent, and its answer drawn')

    await host.handle({ type: 'send', text: `Run it. ${scripted('bash', { description: 'Echo', command: 'echo from-vscode', sandbox_permissions: 'danger-full-access', justification: 'The test asks.' })}`, chips: [], how: 'queue' })
    await until(() => host.state.conversation?.items.some((item) => item.kind === 'approval' && item.answerable) === true, 'the approval card', 120_000)
    const card = host.state.conversation?.items.find((item) => item.kind === 'approval')
    assert.ok(card?.kind === 'approval')
    assert.equal(card.subject, 'echo from-vscode')
    assert.equal(card.confirmation, 'full-access')
    // VS Code refuses dialogs while its tests run: Allow once is not confirmed, so nothing is answered; Deny is.
    await host.handle({ type: 'answerApproval', id: card.id, decision: 'allow-once' })
    assert.equal(host.state.conversation?.items.find((item) => item.id === card.id)?.kind === 'approval' && card.state, 'waiting')
    await host.handle({ type: 'answerApproval', id: card.id, decision: 'deny' })
    await until(() => summaries(host.state) === 2, 'the turn to end', 120_000)
    const denied = host.state.conversation?.items.find((item) => item.id === card.id)
    assert.equal(denied?.kind === 'approval' ? denied.state : undefined, 'denied')
    const tool = host.state.conversation?.items.find((item) => item.kind === 'tool')
    assert.equal(tool?.kind === 'tool' ? tool.state : undefined, 'failed')
    console.log('  ✓ an approval drawn from the real request, refused, and the command not run')
  } finally {
    await testing.host().dispose()
    await home.remove()
  }
  console.log('3 passed, 0 failed')
}
