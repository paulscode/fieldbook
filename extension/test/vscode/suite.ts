// The extension in VS Code itself (run by run.mjs with @vscode/test-electron, under xvfb-run): it activates, its
// view registers in the secondary side bar and its page runs under its content security policy, and a message goes
// from the host to a stand-in for the agent and its answer back to the panel. No agent and no server are used.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { fieldbookPaths, getHealth, methodWithKoffi, shellQuote } from '@fieldbook/shared'
import * as vscode from 'vscode'
import { applyPatches, sameValue } from '../../src/shared/bridge.ts'
import type { HostMessage } from '../../src/shared/bridge.ts'
import type { PanelState } from '../../src/shared/model.ts'
import type { FieldbookApi } from '../../src/host/extension.ts'
import type { InstallVerdict } from '../../src/host/install/find.ts'
import { directFetch } from '../../src/host/outcrop/direct.ts'
import type { SetupChild } from '../../src/host/install/firstrun.ts'
import { windowsSystemProgram } from '../../src/host/install/firstrun.ts'
import { readForMessage } from '../../src/host/context/files.ts'
import { FakeBackend } from '../fake-backend.ts'

const OK: InstallVerdict = {
  kind: 'ok',
  record: { version: 1, node: { path: '/n', version: '24.22.3' }, dsh: { root: '/d', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g' }, sandbox: null },
  supervisor: { command: '/nonexistent/fieldbook', args: ['agent', 'serve'] },
}

/** Fieldbook as a person's computer has it once set up: the first run is not shown (the suites use a home of their own). */
const SET_UP = async (): Promise<{ installed: boolean; connected: boolean; recorded: boolean }> => ({ installed: true, connected: true, recorded: true })

/** A Fieldbook home of a test's own (on Windows it must be in the profile, which USERPROFILE names: the runner's TEMP is). */
function homeOf(home: string): { paths: ReturnType<typeof fieldbookPaths>; env: NodeJS.ProcessEnv } {
  const env = { FIELDBOOK_HOME: home, ...(process.platform === 'win32' ? { USERPROFILE: process.env['USERPROFILE'], LOCALAPPDATA: process.env['LOCALAPPDATA'] } : {}) }
  return { paths: fieldbookPaths(env), env }
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * Write a file VS Code reads by watching it (a folder's .vscode/settings.json), and wait until `check` says it was
 * taken in. A watch on a loaded runner can be slow, or miss a write: the file is written again every 10 s, up to
 * `timeoutMs`, with the same text.
 */
async function writeUntilRead(file: string, text: string, check: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    writeFileSync(file, text)
    try {
      await until(check, what, Math.min(10_000, Math.max(0, deadline - Date.now())))
      return
    } catch (error) {
      if (Date.now() >= deadline) throw error
    }
  }
}

/** What the panel's page has: the last whole state it was sent, with the patches after it applied. */
function panelState(sent: readonly HostMessage[]): PanelState | undefined {
  let state: PanelState | undefined
  for (const message of sent) {
    if (message.type === 'state') state = message.state
    else if (message.type === 'patch' && state !== undefined) state = applyPatches(state, message.patches)
  }
  return state
}

let api: FieldbookApi
const fake = new FakeBackend()

const tests: [string, () => Promise<void>][] = [
  [
    'the extension is there, not active until it is needed, and activates without starting anything',
    async () => {
      const extension = vscode.extensions.getExtension<FieldbookApi>('paulscode.fieldbook')
      assert.ok(extension, 'the extension paulscode.fieldbook is installed')
      // Nothing of Fieldbook's was used yet: VS Code has not loaded it.
      assert.equal(extension.isActive, false)
      api = await extension.activate()
      assert.ok(api.testing, 'the extension gives its tests their hooks in test mode')
      // Activated, it has started nothing: no agent, no connection, no check of the install.
      const state = api.testing.host().state
      assert.equal(state.agent.state, 'off')
      assert.equal(state.blocker, undefined)
      assert.equal(state.server, undefined)
      assert.equal(api.testing.visible(), false)
    },
  ],
  [
    'its commands are registered',
    async () => {
      const commands = await vscode.commands.getCommands(true)
      for (const id of ['fieldbook.focus', 'fieldbook.newSession', 'fieldbook.showSessions', 'fieldbook.sessionsList', 'fieldbook.reopenLastSession', 'fieldbook.stop', 'fieldbook.steer', 'fieldbook.switchMode', 'fieldbook.runDoctor', 'fieldbook.showLog', 'fieldbook.updateAgent', 'fieldbook.statusMenu', 'fieldbook.panel.focus', 'fieldbook.newChat', 'fieldbook.explain', 'fieldbook.manageRules', 'fieldbook.toggleWebSearch', 'fieldbook.showPrivacy', 'fieldbook.connectServer', 'fieldbook.openConsole']) {
        assert.ok(commands.includes(id), `${id} is registered`)
      }
    },
  ],
  [
    'its walkthrough is registered, with commands that exist; it opens from its command, not by itself',
    async () => {
      const extension = vscode.extensions.getExtension('paulscode.fieldbook')
      const manifest = extension?.packageJSON as { contributes: { walkthroughs: { id: string; steps: { id: string; description: string }[] }[] } }
      const walkthrough = manifest.contributes.walkthroughs.find((each) => each.id === 'howItWorks')
      assert.ok(walkthrough, 'the walkthrough is in the manifest VS Code read')
      assert.deepEqual(walkthrough.steps.map((step) => step.id), ['sandbox', 'network', 'status', 'undo'])
      const commands = await vscode.commands.getCommands(true)
      assert.ok(commands.includes('fieldbook.showWalkthrough'), 'fieldbook.showWalkthrough is registered')
      for (const step of walkthrough.steps) {
        for (const match of step.description.matchAll(/\(command:([\w.]+)\)/g)) assert.ok(commands.includes(match[1] ?? ''), `${step.id}: ${match[1] ?? ''} is registered`)
      }
      // Activated, nothing opened it: no editor is open (the profile starts with none).
      const tabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
      assert.equal(tabs().length, 0, `no editor opened by itself: ${tabs().map((tab) => tab.label).join(', ')}`)
      await vscode.commands.executeCommand('fieldbook.showWalkthrough')
      await until(() => tabs().length === 1, "the walkthrough's editor")
      // VS Code's own page of walkthroughs (not a file, nor a webview of Fieldbook's). Which walkthrough it shows is not
      // told to extensions: its tab is "Welcome" whichever it is, Fieldbook's included (seen on the screen under xvfb).
      // The manifest's id, which the command opens, is checked against the extension's id in walkthrough.test.ts.
      const opened = tabs()[0]
      assert.equal(opened?.label, 'Welcome')
      assert.equal(opened?.input, undefined)
      await vscode.commands.executeCommand('workbench.action.closeAllEditors')
    },
  ],
  [
    'its view opens in the secondary side bar, and its page runs and asks for the state',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined })
      await vscode.commands.executeCommand('fieldbook.panel.focus')
      // The page's script ran (under the policy: only a script with the page's nonce runs) and said it is ready.
      await until(() => testing.messages.received.some((message) => (message as { type?: string }).type === 'ready'), "the page's ready")
      await until(() => testing.messages.sent.some((message) => message.type === 'state'), 'the state sent to the page')
      // Showing the panel started the host: it connected to the stand-in for the agent.
      await until(() => fake.state.kind === 'ready', 'the connection')
      // The view is in the secondary side bar: closing that bar hides it, and opening the bar shows it again.
      await until(() => testing.visible(), 'the view in sight')
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar')
      await until(() => !testing.visible(), 'the view hidden with the secondary side bar')
      await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar')
      await until(() => testing.visible(), 'the view shown with the secondary side bar')
    },
  ],
  [
    'a message goes to the agent and its answer comes back to the panel',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      await host.handle({ type: 'send', text: 'Hello from the test', chips: [], how: 'queue' })
      await until(() => host.state.conversation?.items.some((item) => item.kind === 'summary') === true, 'the answer')
      assert.equal(fake.prompts.length, 1)
      assert.deepEqual(fake.prompts[0]?.parts, [{ type: 'text', text: 'Hello from the test' }])
      // The page has what the host has: the whole state once, then patches.
      // (The same data: a patch may leave the keys of an object in another order, which the page does not see.)
      await until(() => sameValue(panelState(testing.messages.sent), host.state), 'the panel to catch up')
      const items = panelState(testing.messages.sent)?.conversation?.items ?? []
      assert.deepEqual(items.map((item) => item.kind), ['user', 'text', 'summary'])
      assert.equal(items[1]?.kind === 'text' ? items[1].text : undefined, 'You said: Hello from the test')
      assert.ok(!testing.messages.received.some((message) => (message as { type?: string }).type === 'resync'), 'the page never lost track of the patches')
    },
  ],
  [
    'an approval shows a card in the panel, and its answer goes back to the agent',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const sessionId = host.state.conversation?.sessionId ?? ''
      fake.askApproval(sessionId, 'npm install')
      await until(() => panelState(testing.messages.sent)?.conversation?.items.some((item) => item.kind === 'approval' && item.answerable) === true, 'the card in the panel')
      const card = host.state.conversation?.items.find((item) => item.kind === 'approval')
      assert.equal(card?.kind === 'approval' ? card.confirmation : undefined, 'full-access')
      // "Allow once" on a card that leaves the sandbox only asks for VS Code's own dialog, which VS Code refuses to
      // show while its tests run: nothing is answered.
      await host.handle({ type: 'answerApproval', id: card?.id ?? '', decision: 'allow-once' })
      assert.equal(fake.answers.length, 0)
      await host.handle({ type: 'answerApproval', id: card?.id ?? '', decision: 'deny' })
      assert.deepEqual(fake.answers.map((answer) => answer.decision), ['rejected'])
    },
  ],
  [
    "a site the network proxy asks about shows a card in the panel; Deny goes back to the agent, Allow only asks for VS Code's dialog",
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const sessionId = host.state.conversation?.sessionId ?? ''
      const folder = host.state.folder?.path
      fake.setSiteQuestions([
        { id: 'q1', sessionId, askingSessionId: sessionId, folder, host: 'registry.npmjs.org', port: 443, label: 'registry.npmjs.org', lan: false, addresses: [], lookedUp: false, allowedAsInternet: false, askedAt: new Date().toISOString() },
      ])
      await until(() => panelState(testing.messages.sent)?.network.some((site) => site.id === 'q1' && site.openSession) === true, 'the card in the panel')
      // VS Code refuses to show its dialog while its tests run: nothing is allowed.
      await host.handle({ type: 'answerSite', id: 'q1', allow: true })
      assert.deepEqual(fake.siteAnswers, [])
      await host.handle({ type: 'answerSite', id: 'q1', allow: false })
      assert.deepEqual(fake.siteAnswers, [{ id: 'q1', allow: false }])
      await until(() => panelState(testing.messages.sent)?.network.length === 0, 'the card to go')
    },
  ],
  [
    "asks the server straight, never through the proxy VS Code is set to use, and says so in the panel",
    async () => {
      const proxied: string[] = []
      const server = createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', service: 'strata' }))
        request.resume()
      })
      const proxy = createServer((request, response) => {
        proxied.push(`${request.method ?? ''} ${request.url ?? ''}`)
        response.writeHead(502).end()
      })
      proxy.on('connect', (request: { url?: string }, socket: { destroy(): void }) => {
        proxied.push(`CONNECT ${request.url ?? ''}`)
        socket.destroy()
      })
      const listen = (one: ReturnType<typeof createServer>): Promise<number> => new Promise((resolve) => one.listen(0, '127.0.0.1', () => resolve((one.address() as AddressInfo).port)))
      const [serverPort, proxyPort] = await Promise.all([listen(server), listen(proxy)])
      const http = vscode.workspace.getConfiguration('http')
      try {
        await http.update('proxy', `http://127.0.0.1:${proxyPort}`, vscode.ConfigurationTarget.Global)
        const health = await getHealth(`http://127.0.0.1:${serverPort}`, { fetch: directFetch, timeoutMs: 5000 })
        assert.equal(health.service, 'strata')
        // VS Code itself may use the proxy meanwhile (its CDN, its marketplace): only a request for the server counts.
        assert.deepEqual(proxied.filter((line) => line.includes(`:${String(serverPort)}`)), [])
        const testing = api.testing
        assert.ok(testing)
        await until(() => testing.host().state.privacy.some((note) => note.startsWith(`VS Code is set to use a proxy (http://127.0.0.1:${proxyPort}).`)), 'the privacy note')
      } finally {
        await http.update('proxy', undefined, vscode.ConfigurationTarget.Global)
        server.close()
        proxy.close()
      }
    },
  ],
  [
    '"@ File" picks a file of the folder in VS Code\'s own picker, and offers it',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      // Files that sort before math.js and are not to be listed: one through a link, one files.exclude leaves out.
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      // (Windows: a file link needs a privilege the person seldom has; the excluded file alone.)
      if (process.platform !== 'win32') symlinkSync(join(workspace, 'math.js'), join(workspace, 'a-linked.js'))
      writeFileSync(join(workspace, 'a-skipped.log'), 'x\n')
      await vscode.workspace.getConfiguration('files').update('exclude', { '**/*.log': true }, vscode.ConfigurationTarget.Global)
      const picking = host.handle({ type: 'pickFile' })
      // The picker lists math.js first: accepting the first item attaches it.
      await new Promise((resolve) => setTimeout(resolve, 1500))
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
      await picking
      await until(() => host.state.composer.offered.some((chip) => chip.kind === 'file' && chip.path === 'math.js'), 'the file offered')
      assert.equal(host.state.composer.offered.some((chip) => chip.kind === 'file' && chip.path.startsWith('a-')), false)
      await vscode.workspace.getConfiguration('files').update('exclude', undefined, vscode.ConfigurationTarget.Global)
    },
  ],
  [
    "the view's ≡ button opens and closes the sessions list, and Show Sessions picks one in VS Code's own picker",
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      const other = fake.addSession({ cwd: workspace, title: 'An earlier session', updatedAt: 1000 })
      await vscode.commands.executeCommand('fieldbook.sessionsList')
      await until(() => panelState(testing.messages.sent)?.sessions.shown === true, 'the list in the panel', 60_000)
      assert.ok(host.state.sessions.rows.some((row) => row.id === other && row.title === 'An earlier session'))
      await vscode.commands.executeCommand('fieldbook.sessionsList')
      await until(() => panelState(testing.messages.sent)?.sessions.shown === false, 'the list closed', 60_000)
      // Newest first: the session open now, then the earlier one. Each step waits for what VS Code reports of the
      // picker: on the screen (an item active), the earlier one active once moved to; then it is accepted.
      // Should the picker close before it has an item active (it did, once, on a loaded machine), it is shown again.
      let showing: Promise<unknown> = Promise.resolve()
      const deadline = Date.now() + 120_000
      for (;;) {
        let settled = false
        showing = Promise.resolve(vscode.commands.executeCommand('fieldbook.showSessions')).finally(() => {
          settled = true
        })
        await until(() => testing.sessionsPicker()?.active !== undefined || settled, 'the picker on the screen', Math.max(1000, deadline - Date.now()))
        if (testing.sessionsPicker()?.active !== undefined) break
        await showing
      }
      await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext')
      await until(() => testing.sessionsPicker()?.active === other, 'the earlier session active in the picker', 60_000)
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
      await showing
      await until(() => host.state.conversation?.sessionId === other, 'the session picked, open', 60_000)
    },
  ],
  [
    'Plan is a mode to choose, a session exported as Markdown opens in an editor, and the folder remembers its session for every window',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      assert.deepEqual(host.state.composer.modes.map((mode) => mode.mode), ['edit', 'askBeforeEdits', 'plan'])
      // A session of this test's own, opened here: whatever the tests before it left open.
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      const sessionId = fake.addSession({ cwd: workspace, title: 'A session to export', updatedAt: 2000 })
      await host.reloadSessions()
      await host.handle({ type: 'openSession', id: sessionId })
      await until(() => host.state.conversation?.sessionId === sessionId, 'the session open', 60_000)
      await host.handle({ type: 'exportSession', id: sessionId })
      await until(() => vscode.window.activeTextEditor?.document.languageId === 'markdown' && vscode.window.activeTextEditor.document.isUntitled, 'the export in an editor', 60_000)
      assert.match(vscode.window.activeTextEditor?.document.getText() ?? '', /^# A session to export\n/)
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor')
      // VS Code's global storage, written by this window, can for a moment read as an earlier write of its own while
      // its main process echoes that one back (seen under load): the restart waits until the session reads as
      // remembered for a whole second.
      const key = `fieldbook.session:${workspace}`
      let since = Date.now()
      await until(() => {
        if (testing.recall(key) !== sessionId) since = Date.now()
        return Date.now() - since >= 1000
      }, 'the session remembered', 60_000)
      // Restarted (another window, as far as the host can tell): the same session opens again.
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined })
      await until(() => testing.host().state.conversation?.sessionId === sessionId, 'the session reopened', 60_000)
    },
  ],
  [
    "Review opens what a turn changed in VS Code's multi-file diff editor, before the turn on the left and the live files on the right; a file's Diff opens it alone",
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      const sessionId = host.state.conversation?.sessionId ?? ''
      // The next turn of the open session: its checkpoint as the agent will give it.
      const turn = (host.state.conversation?.items.findLast((item) => item.kind === 'summary')?.turn ?? 0) + 1
      writeFileSync(join(workspace, 'math.js'), 'export const add = (a, b) => a + b + 0\n')
      fake.checkpointFiles.set(`${turn}:math.js`, 'export const add = (a, b) => a + b\n')
      fake.checkpointFiles.set(`${turn}:gone.txt`, 'it was here\n')
      fake.checkpoints.set(sessionId, [
        {
          sessionId,
          turn,
          state: 'done',
          problem: null,
          message: null,
          startedAt: 1,
          endedAt: 2,
          files: [
            { path: 'math.js', status: 'modified', added: 1, removed: 1, protected: false },
            { path: 'gone.txt', status: 'deleted', added: 0, removed: 1, protected: false },
          ],
          filesTotal: 2,
          added: 1,
          removed: 2,
          protectedFiles: [],
          protectedGit: [],
          newRepos: [],
          skipped: [],
          late: false,
          overlap: null,
          undoneAt: null,
        },
      ])
      await host.handle({ type: 'send', text: 'Change math.js', chips: [], how: 'queue' })
      await until(() => host.state.checkpoints?.turns.some((record) => record.turn === turn && record.state === 'done') === true, 'the checkpoint in the panel')
      const title = `Turn ${turn}: 2 files changed (+1 −2)`
      await host.handle({ type: 'reviewTurn', turn })
      const tabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
      // VS Code adds the count to the title: "(2 files)".
      await until(() => tabs().some((tab) => tab.label.startsWith(title)), 'the multi-file diff editor').catch((error: unknown) => {
        throw new Error(`${String(error)}: tabs ${JSON.stringify(tabs().map((tab) => tab.label))}, notices ${JSON.stringify(host.state.notices.map((notice) => notice.text))}`)
      })
      // Its left side is what the agent's checkpoint held, read through Fieldbook's own read-only documents.
      await until(() => vscode.workspace.textDocuments.some((document) => document.uri.scheme === 'fieldbook-before' && document.getText() === 'export const add = (a, b) => a + b\n'), "math.js before the turn")
      await vscode.commands.executeCommand('workbench.action.closeAllEditors')
      await host.handle({ type: 'diffChanged', turn, index: 0 })
      await until(() => tabs().some((tab) => tab.input instanceof vscode.TabInputTextDiff), 'the diff editor')
      const diff = tabs().find((tab) => tab.input instanceof vscode.TabInputTextDiff)?.input as vscode.TabInputTextDiff
      assert.equal(diff.original.scheme, 'fieldbook-before')
      assert.equal(diff.modified.scheme, 'file')
      assert.equal(diff.modified.fsPath, join(workspace, 'math.js'))
      // The live side is the file itself, still editable.
      const live = await vscode.workspace.openTextDocument(diff.modified)
      assert.equal(live.getText(), 'export const add = (a, b) => a + b + 0\n')
      await vscode.commands.executeCommand('workbench.action.closeAllEditors')
      const commands = await vscode.commands.getCommands(true)
      for (const id of ['fieldbook.reviewChanges', 'fieldbook.undoLastTurn']) assert.ok(commands.includes(id), `${id} is registered`)
    },
  ],
  [
    'the editor\'s and the Explorer\'s menus attach a file and a selection, each with its cost',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined })
      const host = testing.host()
      await until(() => host.state.agent.state === 'ready', 'the host')
      const extension = vscode.extensions.getExtension('paulscode.fieldbook')
      const menus = (extension?.packageJSON as { contributes: { menus: Record<string, { command: string }[]> } }).contributes.menus
      assert.ok(menus['explorer/context']?.some((item) => item.command === 'fieldbook.addFile'), 'Add File in the Explorer')
      for (const id of ['fieldbook.addSelection', 'fieldbook.addFile', 'fieldbook.explain']) assert.ok(menus['editor/context']?.some((item) => item.command === id), `${id} in the editor's menu`)
      const commands = await vscode.commands.getCommands(true)
      for (const id of ['fieldbook.addFile', 'fieldbook.addSelection', 'fieldbook.explain', 'fieldbook.fixProblem', 'fieldbook.mention', 'fieldbook.compact', 'fieldbook.continueInNewSession']) assert.ok(commands.includes(id), `${id} is registered`)
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      const math = vscode.Uri.file(join(workspace, 'math.js'))
      // From the Explorer: the file, which is small, goes in the message.
      await vscode.commands.executeCommand('fieldbook.addFile', math, [math])
      await until(() => host.state.composer.costs.some((cost) => cost.key === 'file:math.js' && cost.inline), 'the file and its cost')
      // A selection: the lines as the editor has them.
      const editor = await vscode.window.showTextDocument(math)
      editor.selection = new vscode.Selection(1, 0, 2, 1)
      await vscode.commands.executeCommand('fieldbook.addSelection')
      await until(() => host.state.composer.offered.some((chip) => chip.kind === 'selection' && chip.path === 'math.js' && chip.lines.start === 2 && chip.lines.end === 3), 'the selection')
      assert.ok(host.state.composer.costs.some((cost) => cost.key === 'selection:2-3:math.js'), 'the selection has its cost')
      await vscode.commands.executeCommand('workbench.action.closeAllEditors')
      // A file outside the folder is refused, and said.
      const outside = join(process.env['FIELDBOOK_TEST_SCRATCH'] ?? tmpdir(), 'outside.txt')
      writeFileSync(outside, 'not the folder\'s\n')
      await vscode.commands.executeCommand('fieldbook.addFile', vscode.Uri.file(outside))
      await until(() => host.state.notices.some((notice) => notice.text.startsWith('Fieldbook attaches only files inside this folder')), 'the refusal')
      assert.ok(!host.state.composer.offered.some((chip) => chip.kind === 'file' && chip.path.includes('outside')))
    },
  ],
  [
    '"Explain" on a selection in the editor opens a chat holding that selection, as selected, and nothing else',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      // It is on the editor's own context menu, for a selection in a file.
      const extension = vscode.extensions.getExtension<FieldbookApi>('paulscode.fieldbook')
      const menus = (extension?.packageJSON as { contributes: { menus: Record<string, { command: string; when?: string }[]> } }).contributes.menus
      assert.deepEqual(menus['editor/context']?.find((item) => item.command === 'fieldbook.explain')?.when, 'editorHasSelection && resourceScheme == file')
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      writeFileSync(join(workspace, 'explain.js'), 'export function add(a, b) {\n  return a + b\n}\n')
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(join(workspace, 'explain.js')))
      editor.selection = new vscode.Selection(1, 2, 1, 14)
      const sent = fake.prompts.length
      await vscode.commands.executeCommand('fieldbook.explain')
      await until(() => fake.prompts.length > sent, 'the chat to be sent the selection')
      assert.deepEqual(fake.created.at(-1), { cwd: workspace, mode: 'askBeforeEdits', preset: 'fieldbook-chat', thinking: false })
      assert.deepEqual(fake.prompts.at(-1)?.parts, [{ type: 'text', text: 'Explain this code.' }, { type: 'text', text: '@explain.js#L2\n```javascript\nreturn a + b\n```' }])
      await until(() => panelState(testing.messages.sent)?.conversation?.preset === 'fieldbook-chat', 'the chat in the panel')
      await vscode.commands.executeCommand('workbench.action.closeAllEditors')
    },
  ],
  [
    "Full access, web search and an always-allow rule are only made in VS Code's own dialog, which VS Code refuses while its tests run: nothing widens",
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const fieldbook = vscode.workspace.getConfiguration('fieldbook')
      // Machine-scoped: a folder's settings cannot offer it, only the person's own.
      const inspected = fieldbook.inspect('allowFullAccess')
      assert.equal(inspected?.defaultValue, false)
      await fieldbook.update('allowFullAccess', true, vscode.ConfigurationTarget.Global)
      try {
        await until(() => host.state.composer.modes.some((mode) => mode.mode === 'fullAccess'), 'Full access offered')
        await host.newSession()
        const modes = fake.modes.length
        const raised = testing.dialogs.length
        await host.handle({ type: 'setMode', mode: 'fullAccess' })
        // The host raised VS Code's own dialog, which VS Code refused to show here: nothing changed.
        assert.deepEqual(testing.dialogs.slice(raised), ['Switch this session to Full access?'])
        assert.equal(fake.modes.length, modes)
        assert.notEqual(host.state.conversation?.mode, 'fullAccess')
        await host.handle({ type: 'setWebSearch', on: true })
        assert.deepEqual(testing.dialogs.slice(raised + 1), ['Turn on web search for new sessions in this folder?'])
        assert.notEqual(host.state.composer.webSearch?.on, true)
      } finally {
        await fieldbook.update('allowFullAccess', undefined, vscode.ConfigurationTarget.Global)
      }
      await until(() => !host.state.composer.modes.some((mode) => mode.mode === 'fullAccess'), 'Full access no longer offered')
      // "Manage Always-Allow Rules" with none says so in the panel.
      await vscode.commands.executeCommand('fieldbook.manageRules')
      await until(() => host.state.notices.some((notice) => notice.text.startsWith('You have no always-allow rules.')), 'the rules notice')
    },
  ],
  [
    '"Fix with Fieldbook" is a quick fix on a problem, and sends the problem and the lines around it',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      // A file of its own: an earlier test changed math.js.
      // Twenty lines, the problem on the tenth: only the seventh to the thirteenth go.
      writeFileSync(join(workspace, 'problem.js'), Array.from({ length: 20 }, (_, index) => `const line${index + 1} = ${index + 1}`).join('\n') + '\n')
      const math = vscode.Uri.file(join(workspace, 'problem.js'))
      const problems = vscode.languages.createDiagnosticCollection('fieldbook-test')
      try {
        const diagnostic = new vscode.Diagnostic(new vscode.Range(9, 2, 9, 8), "'return' is fine, but this is a test problem.", vscode.DiagnosticSeverity.Error)
        diagnostic.source = 'test'
        problems.set(math, [diagnostic])
        await vscode.window.showTextDocument(math)
        // The problem reaches VS Code's markers a moment after it is set: asked until the quick fix is there.
        let fix: vscode.CodeAction | undefined
        let seen: string[] = []
        const deadline = Date.now() + 20_000
        while (fix === undefined && Date.now() < deadline) {
          const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', math, new vscode.Range(9, 2, 9, 8))
          seen = actions.map((action) => action.title)
          fix = actions.find((action) => action.title === 'Fix with Fieldbook')
          if (fix === undefined) await new Promise((resolve) => setTimeout(resolve, 200))
        }
        assert.ok(fix?.command, `the quick fix is offered (offered: ${JSON.stringify(seen)}; problems: ${JSON.stringify(vscode.languages.getDiagnostics(math).map((each) => each.message))}; trusted: ${vscode.workspace.isTrusted})`)
        await vscode.commands.executeCommand(fix.command.command, ...(fix.command.arguments ?? []))
        await until(() => host.state.composer.offered.some((chip) => chip.kind === 'problems' && chip.line === 10), 'the problem attached')
        await until(() => testing.messages.sent.some((message) => message.type === 'draft' && message.text === 'Fix the attached problem.'), 'its words')
        // The problems of the folder, from the message box's menu.
        await host.handle({ type: 'attach', what: 'problems-folder' })
        await until(() => host.state.composer.offered.some((chip) => chip.kind === 'problems' && chip.path === undefined), 'the folder\'s problems')
        const before = fake.prompts.length
        // The problems alone: the open file's own chip (problem.js, whole) is left out here.
        await host.handle({ type: 'send', text: 'Fix the attached problem.', chips: host.state.composer.offered.filter((chip) => chip.kind === 'problems'), how: 'queue' })
        await until(() => fake.prompts.length > before, 'the message')
        const parts = fake.prompts.at(-1)?.parts ?? []
        const sent = parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n---\n')
        assert.ok(sent.includes('A problem VS Code reports in problem.js at line 10, with the lines around it:'), sent)
        assert.ok(sent.includes("- problem.js:10:3 error (test): 'return' is fine, but this is a test problem."), sent)
        // The problem's lines, and no more of the file than the three lines either side.
        for (const line of [7, 10, 13]) assert.ok(sent.includes(`${String(line).padStart(4)}  const line${line} = ${line}`), sent)
        for (const line of [1, 6, 14, 20]) assert.ok(!sent.includes(`const line${line} = ${line}\n`) && !sent.includes(`const line${line} = ${line}\``), sent)
        assert.ok(sent.includes('Problems VS Code reports in this folder:'), sent)
        // The changes: VS Code's Git is off in this profile, and the panel says so.
        await host.handle({ type: 'attach', what: 'changes' })
        await until(() => host.state.notices.some((notice) => notice.text.startsWith("VS Code's Git knows no repository")), 'no repository, said')
      } finally {
        problems.dispose()
        await vscode.commands.executeCommand('workbench.action.closeAllEditors')
      }
    },
  ],
  [
    'counts on the view\'s icon a session that needs you while the panel is hidden',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const sessionId = host.state.conversation?.sessionId ?? ''
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar')
      await until(() => !testing.visible(), 'the panel hidden')
      const eventId = fake.askApproval(sessionId, 'npm test')
      await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar')
      // What needs you is counted (a session finished unread, the chat an earlier test began, may be counted too).
      await until(() => testing.badge()?.tooltip.startsWith('Fieldbook: 1 session needs you') === true, 'the badge')
      const counted = testing.badge()?.value ?? 0
      // Answered in another window: gone here too.
      fake.requestGone(eventId)
      await until(() => (testing.badge()?.value ?? 0) === counted - 1 && testing.badge()?.tooltip.includes('needs you') !== true, 'the badge without it')
    },
  ],
  [
    "a workspace's own settings cannot turn goals, subagents or workflows on: only the person's",
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const host = testing.host()
      const fieldbook = vscode.workspace.getConfiguration('fieldbook')
      // Application-scoped: VS Code takes no workspace value for them.
      for (const key of ['goals', 'subagents', 'workflows']) assert.equal(fieldbook.inspect(key)?.workspaceValue, undefined)
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      mkdirSync(join(workspace, '.vscode'), { recursive: true })
      const settings = join(workspace, '.vscode', 'settings.json')
      try {
        // The folder's own value of an ordinary setting is read: the file has been taken in.
        await writeUntilRead(settings, JSON.stringify({ 'fieldbook.goals': 'on', 'fieldbook.subagents': 4, 'fieldbook.workflows': 'on', 'fieldbook.thinking': 'on' }), () => host.state.composer.newSession.thinking, "the folder's settings read")
        // The three it holds are not: in VS Code's own reading of them, and in the panel's.
        for (const key of ['goals', 'subagents', 'workflows']) assert.equal(vscode.workspace.getConfiguration('fieldbook').inspect(key)?.workspaceValue, undefined)
        assert.equal(host.state.composer.newSession.keepGoing, false)
      } catch (error) {
        writeFileSync(settings, '{}')
        throw error
      }
      await writeUntilRead(settings, '{}', () => !host.state.composer.newSession.thinking, "the folder's settings gone")
    },
  ],
  [
    '"Fieldbook: Run Doctor" runs fieldbook doctor in a terminal: the fieldbook command of the Fieldbook home in use',
    async () => {
      // A Fieldbook home of the test's own, whose fieldbook command only notes that it ran: never the tester's own.
      const home = join(process.env['FIELDBOOK_TEST_SCRATCH'] ?? tmpdir(), 'doctor-home')
      const ran = join(home, 'ran.txt')
      mkdirSync(join(home, 'bin'), { recursive: true })
      // On Windows the command is fieldbook.cmd, which the terminal (Windows PowerShell) runs with its call operator.
      if (process.platform === 'win32') writeFileSync(join(home, 'bin', 'fieldbook.cmd'), `@echo off\r\n>"${ran}" echo %*\r\n`)
      else writeFileSync(join(home, 'bin', 'fieldbook'), `#!/bin/sh\nprintf '%s\\n' "$*" > ${shellQuote(ran)}\n`, { mode: 0o755 })
      const testing = api.testing
      assert.ok(testing)
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined, paths: () => homeOf(home) })
      const before = vscode.window.terminals.length
      await vscode.commands.executeCommand('fieldbook.runDoctor')
      await until(() => vscode.window.terminals.some((terminal) => terminal.name === 'Fieldbook doctor'), 'the terminal')
      assert.equal(vscode.window.terminals.length, before + 1)
      // Written whole, not only made (cmd.exe makes the file, then writes it).
      await until(() => existsSync(ran) && readFileSync(ran, 'utf8').trim() !== '', 'the fieldbook command to run', 30_000)
      assert.equal(readFileSync(ran, 'utf8').replace(/\r\n/g, '\n'), 'doctor\n')
      for (const terminal of vscode.window.terminals) terminal.dispose()
    },
  ],
  [
    "the first run is drawn where Fieldbook is not set up, with the setup the extension carries, and Install runs it with setup's own options",
    async () => {
      const testing = api.testing
      assert.ok(testing)
      // The extension carries the release bundle's setup: setup.sh, the core and its pin. Its help runs, offline.
      const carried = join(vscode.extensions.getExtension('paulscode.fieldbook')?.extensionPath ?? '', 'dist', 'setup')
      for (const file of ['setup.sh', 'setup.ps1', 'setup.cmd', 'fieldbook.js', join('pin', 'pin.json'), join('pin', 'package-lock.json')]) assert.ok(existsSync(join(carried, file)), `dist/setup/${file}`)
      // On Windows, setup.ps1, by Windows PowerShell 5.1, as the first run starts it.
      const help =
        process.platform === 'win32'
          ? spawnSync(windowsSystemProgram(process.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(carried, 'setup.ps1'), '--help'], { encoding: 'utf8', windowsHide: true })
          : spawnSync('/bin/sh', [join(carried, 'setup.sh'), '--help'], { encoding: 'utf8' })
      assert.equal(help.status, 0)
      assert.match(help.stdout, /--install-only/)
      // A stand-in for setup.sh, which ends at once: what Install runs it with.
      const runs: (readonly string[])[] = []
      const spawnSetup = (args: readonly string[]): SetupChild => {
        runs.push(args)
        return { onLine: () => undefined, stop: () => undefined, exited: Promise.resolve(0) }
      }
      const home = join(process.env['FIELDBOOK_TEST_SCRATCH'] ?? tmpdir(), 'first-run-home')
      testing.restart({
        backend: () => fake,
        findInstall: async () => ({ kind: 'not-installed' }),
        monitor: async () => undefined,
        paths: () => homeOf(home),
        spawnSetup,
      })
      await vscode.commands.executeCommand('fieldbook.panel.focus')
      await until(() => panelState(testing.messages.sent)?.firstRun !== undefined, 'the first run in the panel')
      const drawn = panelState(testing.messages.sent)
      assert.equal(drawn?.blocker, undefined)
      assert.equal(drawn?.firstRun?.install.state, 'todo')
      await testing.host().handle({ type: 'setupInstall' })
      assert.deepEqual(runs, [['--install-only', '--yes', '--events']])
      await until(() => panelState(testing.messages.sent)?.firstRun?.install.state === 'done', 'the install ticked in the panel')
      // Where the prompts go is asked in VS Code's own dialog before any connection, which VS Code refuses while its
      // tests run, so nothing runs.
      await testing.host().handle({ type: 'setupConnect', server: 'your-server.local', network: 'every-site', webSearch: false })
      assert.equal(runs.length, 1)
      assert.ok(testing.dialogs.some((dialog) => dialog === 'Send your prompts and code to your-server.local?'), 'the dialog was asked for')
    },
  ],
  [
    'its two keys are contributed (Cmd on macOS), each limited by a when clause and never in a terminal: the panel, and a new session while the panel is shown',
    async () => {
      const extension = vscode.extensions.getExtension('paulscode.fieldbook')
      const manifest = extension?.packageJSON as { contributes: { keybindings: { command: string; key: string; when?: string; mac?: string }[]; menus: Record<string, { command: string; when?: string }[]> } }
      assert.deepEqual(manifest.contributes.keybindings, [
        { command: 'fieldbook.focus', key: 'ctrl+k b', mac: 'cmd+k b', when: '!inQuickOpen && !terminalFocus' },
        { command: 'fieldbook.newSession', key: 'ctrl+k n', mac: 'cmd+k n', when: 'view.fieldbook.panel.visible && !inQuickOpen && !terminalFocus' },
      ])
      const commands = await vscode.commands.getCommands(true)
      for (const binding of manifest.contributes.keybindings) assert.ok(commands.includes(binding.command), `${binding.command} is registered`)
      // The two new commands are in the palette (nothing hides them there).
      const hidden = (manifest.contributes.menus['commandPalette'] ?? []).filter((item) => item.when === 'false').map((item) => item.command)
      for (const id of ['fieldbook.connectServer', 'fieldbook.openConsole']) assert.ok(!hidden.includes(id), `${id} is in the palette`)
    },
  ],
  [
    '"Connect to a Server" opens the first run at its Connect step, where Fieldbook is connected, and runs nothing; "Keep using" leaves it',
    async () => {
      const testing = api.testing
      assert.ok(testing)
      const runs: (readonly string[])[] = []
      const spawnSetup = (args: readonly string[]): SetupChild => {
        runs.push(args)
        return { onLine: () => undefined, stop: () => undefined, exited: Promise.resolve(0) }
      }
      const home = join(process.env['FIELDBOOK_TEST_SCRATCH'] ?? tmpdir(), 'connect-home')
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined, spawnSetup, paths: () => homeOf(home) })
      await vscode.commands.executeCommand('fieldbook.connectServer')
      // Drawn as this host has it: offered to be left, which a first run begun unconnected (an earlier test's) is not.
      await until(() => panelState(testing.messages.sent)?.firstRun?.leave !== undefined, 'the first run at its Connect step')
      const drawn = panelState(testing.messages.sent)?.firstRun
      assert.equal(drawn?.install.state, 'done')
      assert.equal(drawn?.connect.state, 'todo')
      assert.deepEqual(runs, [])
      await testing.host().handle({ type: 'setupLeave' })
      await until(() => panelState(testing.messages.sent)?.firstRun === undefined, 'the first run left')
      // "Open Outcrop Console" with no server configured here: VS Code's own dialog (refused in tests), nothing opened.
      await vscode.commands.executeCommand('fieldbook.openConsole')
      assert.ok(testing.dialogs.includes('Fieldbook is not connected to a server yet.'), 'the dialog was asked for')
    },
  ],
  [
    "Privacy is in the view's menu and the palette, and opens the privacy panel with what was read and checked",
    async () => {
      const extension = vscode.extensions.getExtension('paulscode.fieldbook')
      const manifest = extension?.packageJSON as { contributes: { menus: Record<string, { command: string; when?: string; group?: string }[]> } }
      const entry = manifest.contributes.menus['view/title']?.find((item) => item.command === 'fieldbook.showPrivacy')
      assert.ok(entry, "Privacy is in the view's menu")
      assert.equal(entry.when, 'view == fieldbook.panel')
      // Not a button of the title: in its "…" menu.
      assert.ok(entry.group !== undefined && !entry.group.startsWith('navigation'))
      const testing = api.testing
      assert.ok(testing)
      // A Fieldbook home of the test's own, not set up: never the tester's own configuration.
      const home = join(process.env['FIELDBOOK_TEST_SCRATCH'] ?? tmpdir(), 'privacy-home')
      testing.restart({ backend: () => fake, findInstall: async () => OK, exists: SET_UP, monitor: async () => undefined, paths: () => homeOf(home) })
      await vscode.commands.executeCommand('fieldbook.showPrivacy')
      await until(() => panelState(testing.messages.sent)?.privacyPanel?.checkedAt !== undefined, 'the privacy panel drawn')
      const drawn = panelState(testing.messages.sent)?.privacyPanel
      assert.ok(drawn)
      // Not set up: said in the lines, and the check could not run; nothing claims "off".
      assert.equal(drawn.check, 'not-run')
      assert.equal(drawn.lines.find((line) => line.id === 'model')?.value, 'not configured')
      assert.equal(drawn.lines.find((line) => line.id === 'reports')?.value, 'not confirmed')
      assert.deepEqual(drawn.lines.map((line) => line.label), ['The model', 'Web search', 'Agent commands', "The agent's tools", 'Reports to DeepSeek', 'Session upload to DeepSeek', 'Other model providers', 'This extension'])
      await testing.host().handle({ type: 'showPrivacy', show: false })
      await until(() => panelState(testing.messages.sent)?.privacyPanel === undefined, 'the privacy panel closed')
    },
  ],
]

// Windows: koffi, the native module Fieldbook's attach uses (and the privacy check's file-access reader), in VS Code's
// own extension host (Electron's Node, not Fieldbook's), from the folder CI's windows job unpacked at the pinned
// version (scripts/test-koffi.mjs): it loads, binds Windows' calls, and a file of the folder is read through them.
if (process.platform === 'win32') {
  tests.push([
    "koffi loads in VS Code's extension host, and a file of the folder is read through Windows' handle-relative calls",
    async () => {
      const folder = process.env['FIELDBOOK_TEST_KOFFI'] ?? ''
      assert.ok(folder !== '', 'FIELDBOOK_TEST_KOFFI names the koffi folder')
      const method = methodWithKoffi(folder)
      assert.equal(method.kind, 'nt')
      const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
      const read = await readForMessage(workspace, 'math.js', undefined, method)
      assert.deepEqual(read, { kind: 'text', text: readFileSync(join(workspace, 'math.js'), 'utf8'), bytes: readFileSync(join(workspace, 'math.js')).length })
      console.log(`    (koffi in ${process.versions['electron'] === undefined ? 'Node' : `Electron ${process.versions['electron']}`}, ${process.arch})`)
    },
  ])
}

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
