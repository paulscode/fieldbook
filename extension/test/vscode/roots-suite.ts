// The extension in VS Code with a workspace of two folders (run.mjs opens a .code-workspace): Fieldbook asks which one
// it works on, a new session starts in the folder chosen for it, and nothing attached for one folder goes with a
// session of the other. With a stand-in for the agent; no agent and no server are used.
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import * as vscode from 'vscode'
import type { FieldbookApi } from '../../src/host/extension.ts'
import type { InstallVerdict } from '../../src/host/install/find.ts'
import { FakeBackend } from '../fake-backend.ts'

/** Fieldbook as a person's computer has it once set up: the first run is not shown (the suites use a home of their own). */
const SET_UP = async (): Promise<{ installed: boolean; connected: boolean; recorded: boolean }> => ({ installed: true, connected: true, recorded: true })

const OK: InstallVerdict = {
  kind: 'ok',
  record: { version: 1, node: { path: '/n', version: '24.22.3' }, dsh: { root: '/d', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g' }, sandbox: null },
  supervisor: { command: '/nonexistent/fieldbook', args: ['agent', 'serve'] },
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const fake = new FakeBackend()

const tests: [string, () => Promise<void>][] = [
  [
    'asks which folder it works on, starts a new session in the folder chosen, and keeps each session\'s folder its own',
    async () => {
      const roots = (vscode.workspace.workspaceFolders ?? []).map((root) => root.uri.fsPath)
      assert.equal(roots.length, 2, 'the workspace has two folders')
      const [app = '', docs = ''] = roots
      const extension = vscode.extensions.getExtension<FieldbookApi>('paulscode.fieldbook')
      const api = await extension?.activate()
      const testing = api?.testing
      assert.ok(testing)
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined })
      await vscode.commands.executeCommand('fieldbook.panel.focus')
      const host = testing.host()
      // None chosen yet: the panel says so (VS Code's own picker is shown too; it is dismissed here).
      await until(() => host.state.blocker?.kind === 'choose-folder', 'the question')
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
      // The page asks for the first folder: the panel works there.
      await host.handle({ type: 'newSessionIn', path: app })
      await until(() => host.state.blocker === undefined && host.state.folder?.path === app, 'the first folder')
      assert.deepEqual(host.state.folder?.roots.map((root) => root.path), [app, docs])
      await host.handle({ type: 'send', text: 'In the app.', chips: [], how: 'queue' })
      await until(() => host.state.conversation?.items.some((item) => item.kind === 'summary') === true, 'its answer')
      const first = host.state.conversation?.sessionId
      // A file of the other folder is not attached here; one of this folder is.
      await vscode.commands.executeCommand('fieldbook.addFile', vscode.Uri.file(join(docs, 'notes.md')))
      await until(() => host.state.notices.some((notice) => notice.text.startsWith('Fieldbook attaches only files inside this folder')), 'the refusal')
      await vscode.commands.executeCommand('fieldbook.addFile', vscode.Uri.file(join(app, 'main.js')))
      await until(() => host.state.composer.offered.some((chip) => chip.kind === 'file' && chip.path === 'main.js'), 'the file of this folder')
      const attached = host.state.composer.offered
      // A new session in the other folder: the panel moves there, and app's attachment stays app's.
      await host.handle({ type: 'newSessionIn', path: docs })
      await until(() => host.state.folder?.path === docs && host.state.conversation === undefined, 'the second folder')
      assert.equal(host.state.composer.offered.some((chip) => chip.kind === 'file' && chip.path === 'main.js'), false)
      await host.handle({ type: 'send', text: 'In the docs.', chips: attached, how: 'queue' })
      await until(() => fake.prompts.length === 2, 'the second message')
      assert.deepEqual(fake.prompts[1]?.parts, [{ type: 'text', text: 'In the docs.' }])
      assert.deepEqual(fake.created.map((made) => made.cwd), [app, docs])
      // The first session, in the list, opens in this window, and the panel moves back to its folder.
      await host.handle({ type: 'openSession', id: first ?? '' })
      await until(() => host.state.conversation?.sessionId === first && host.state.folder?.path === app, 'the first session again')
    },
  ],
]

/** The entry point @vscode/test-electron calls in the extension host. */
export async function run(): Promise<void> {
  const failures: string[] = []
  for (const [name, test] of tests) {
    try {
      await test()
      console.log(`  ✓ ${name}`)
    } catch (error) {
      failures.push(name)
      console.log(`  ✗ ${name}\n    ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    }
  }
  console.log(`${tests.length - failures.length} passed, ${failures.length} failed`)
  if (failures.length > 0) throw new Error(`${failures.length} of the extension's tests in VS Code failed: ${failures.join('; ')}`)
}
