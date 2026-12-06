// The extension's entry point. VS Code loads it the first time the panel is shown or one of Fieldbook's commands
// runs (the activation events it infers from package.json), never at start-up: a window that never uses Fieldbook
// costs nothing. Even then, nothing starts until the panel is shown or a command needs the agent.
import * as vscode from 'vscode'
import type { HostMessage } from '../shared/bridge.ts'
import type { Mode } from '../shared/model.ts'
import { noIcons } from '../shared/text.ts'
import { GatewayBackend } from './backend/gateway-backend.ts'
import { methodWithKoffi } from '@fieldbook/shared'
import { openAgent } from './backend/connection.ts'
import { FieldbookHost } from './host.ts'
import type { HostSetup } from './host.ts'
import { linesAround } from './context/problems.ts'
import { findInstall, pathsFor } from './install/find.ts'
import { spawnSetup } from './install/firstrun.ts'
import { PanelBridge, rejectedForLog } from './panel/bridge.ts'
import { FieldbookView, VIEW_ID } from './panel/view.ts'
import { openWalkthrough, problemOf, VsCodeEnvironment } from './vscode-environment.ts'

/** What the extension gives other code: only its own tests, when VS Code runs them. */
export interface FieldbookApi {
  readonly testing?: {
    /** The host now. */
    host(): FieldbookHost
    /** Start the host again with parts of its setup replaced: a stand-in for the agent, say. */
    restart(overrides: Partial<HostSetup>): FieldbookHost
    /** What the panel's page sent and was sent, as the bridge saw it. */
    readonly messages: { readonly sent: HostMessage[]; readonly received: unknown[] }
    /** Whether the panel's view is in sight, as VS Code says. */
    visible(): boolean
    /**
     * "Fieldbook: Show Sessions"' picker while it is open: the session it has active, as VS Code reports it (none until
     * the picker is on the screen).
     */
    sessionsPicker(): { readonly active: string | undefined } | undefined
    /** What the extension remembers under a key for every window (VS Code's global storage), as it reads it now. */
    recall(key: string): string | undefined
    /** The view's badge, as VS Code has it. */
    badge(): { readonly value: number; readonly tooltip: string } | undefined
    /** The messages of the last dialogs Fieldbook raised (VS Code refuses to show them while its tests run). */
    readonly dialogs: readonly string[]
  }
}

let current: { host: FieldbookHost } | undefined

/** "Fieldbook: Show Sessions"' picker while it is open, with the session VS Code says is active in it. */
let sessionsPicker: { readonly active: string | undefined } | undefined

export function activate(context: vscode.ExtensionContext): FieldbookApi {
  const log = vscode.window.createOutputChannel('Fieldbook', { log: true })
  const status = vscode.window.createStatusBarItem('fieldbook.status', vscode.StatusBarAlignment.Right, 100)
  status.name = 'Fieldbook'
  status.text = '$(book) Fieldbook'
  status.tooltip = 'Fieldbook'
  status.command = 'fieldbook.statusMenu'
  status.show()
  const environment = new VsCodeEnvironment(context, status, log)
  const defaults: HostSetup = {
    environment,
    paths: (home) => pathsFor(process.env, home),
    findInstall,
    backend: (install, paths, env) => new GatewayBackend({ paths, env, open: (signal) => openAgent(paths, install.supervisor, signal), log: (line) => log.info(line) }),
    // Fieldbook's setup as the extension carries it (dist/setup/, the release bundle's), for the first run in the panel.
    spawnSetup: spawnSetup(vscode.Uri.joinPath(context.extensionUri, 'dist', 'setup', 'setup.sh').fsPath),
    // VS Code's tests on Windows (CI's vscode-windows job) have no install to take koffi from: the folder that job
    // unpacked it into (scripts/test-koffi.mjs), named by FIELDBOOK_TEST_KOFFI, in test mode only.
    ...(context.extensionMode === vscode.ExtensionMode.Test && (process.env['FIELDBOOK_TEST_KOFFI'] ?? '') !== '' ? { noFollow: async () => methodWithKoffi(process.env['FIELDBOOK_TEST_KOFFI'] ?? '') } : {}),
  }
  const testing = context.extensionMode === vscode.ExtensionMode.Test
  const messages = { sent: [] as HostMessage[], received: [] as unknown[] }

  let post: ((message: HostMessage) => Thenable<boolean>) | undefined
  let visible = false
  const state = { host: new FieldbookHost(defaults) }
  current = state
  const bridge = new PanelBridge(state.host.state, {
    post: (message) => {
      if (testing) messages.sent.push(message)
      return post === undefined ? Promise.resolve(false) : post(message)
    },
    onIntent: (intent) => void state.host.handle(intent),
    onRejected: (message) => log.warn(`The panel sent something Fieldbook does not act on: ${rejectedForLog(message)}`),
  })
  let unsubscribe = state.host.onState((next) => bridge.update(next))
  let unsubscribeDraft = state.host.onDraft((text) => bridge.draft(text))

  const view = new FieldbookView(context.extensionUri, {
    onReady: (send) => {
      post = send
      if (testing) messages.received.push({ type: 'ready' })
      bridge.receive({ type: 'ready' })
    },
    onMessage: (message) => {
      if (testing) messages.received.push(message)
      bridge.receive(message)
    },
    onGone: () => {
      post = undefined
      bridge.detach()
    },
    onVisibility: (shown) => {
      visible = shown
      // Hidden, the page is gone (VS Code destroys a view's page it does not keep, and this one is not kept): nothing
      // is sent to it until it says ready again. Patches sent meanwhile would reach the new page before its whole
      // state, when it loads, and it would have to ask for that state again (a resync). Shown, it is sent the whole
      // state at once, in case VS Code kept the page after all: a new page takes it as its first state.
      if (!shown) bridge.detach()
      else if (post !== undefined && !bridge.attached) bridge.receive({ type: 'ready' })
      state.host.setVisible(shown)
    },
    onView: (made) => environment.attachView(made),
  })

  const reveal = async (): Promise<void> => {
    await view.reveal()
  }
  const changed = (): void => state.host.environmentChanged()

  context.subscriptions.push(
    log,
    status,
    view,
    vscode.window.registerWebviewViewProvider(VIEW_ID, view),
    vscode.commands.registerCommand('fieldbook.focus', async () => {
      await reveal()
      bridge.focus()
    }),
    vscode.commands.registerCommand('fieldbook.newSession', async () => {
      await reveal()
      await state.host.handle({ type: 'action', action: 'newSession' })
    }),
    vscode.commands.registerCommand('fieldbook.newChat', async () => {
      await reveal()
      await state.host.handle({ type: 'action', action: 'newChat' })
    }),
    // On a selection in the editor: a new chat with that selection in it, and nothing else.
    vscode.commands.registerCommand('fieldbook.explain', async () => {
      await reveal()
      await state.host.explain()
    }),
    vscode.commands.registerCommand('fieldbook.manageRules', () => state.host.manageRules()),
    vscode.commands.registerCommand('fieldbook.toggleWebSearch', async () => {
      await reveal()
      await state.host.start()
      await state.host.handle({ type: 'setWebSearch', on: state.host.state.composer.webSearch?.on !== true })
    }),
    vscode.commands.registerCommand('fieldbook.stop', () => state.host.handle({ type: 'stop' })),
    // "Fieldbook: Steer": what the message box holds goes into the running turn, as its Steer button sends it.
    vscode.commands.registerCommand('fieldbook.steer', async () => {
      await reveal()
      bridge.steer()
    }),
    vscode.commands.registerCommand('fieldbook.reopenLastSession', async () => {
      await reveal()
      await state.host.reopenLastSession()
    }),
    // The view's ≡ button: the list in the panel, opened or closed.
    vscode.commands.registerCommand('fieldbook.sessionsList', async () => {
      await reveal()
      await state.host.handle({ type: 'showSessions', show: !state.host.state.sessions.shown })
    }),
    vscode.commands.registerCommand('fieldbook.showSessions', async () => {
      // VS Code's own picker of this folder's sessions, which a screen reader knows well; the panel's list has the rest.
      await reveal()
      await state.host.reloadSessions()
      const words: Readonly<Record<string, string>> = { running: 'running', waiting: 'needs you', finished: 'finished', failed: 'failed', new: 'not started' }
      const items = state.host.state.sessions.rows
        .filter((row) => row.inFolder && row.parentId === undefined)
        .map((row) => ({
          // The title is the model's words: an icon it names ($(…)) is shown as the text it is, never drawn.
          label: `${row.current ? '$(arrow-right) ' : ''}${noIcons(row.title)}`,
          description: [words[row.status] ?? row.status, row.unread ? 'unread' : '', row.archived ? 'archived' : '', row.current ? 'open here' : ''].filter((word) => word !== '').join(' · '),
          detail: row.updatedAt === undefined ? undefined : new Date(row.updatedAt).toLocaleString(),
          id: row.id,
        }))
      const picker = vscode.window.createQuickPick<(typeof items)[number]>()
      picker.title = 'Fieldbook: the sessions of this folder'
      picker.placeholder = 'Type to find a session by its title'
      picker.matchOnDescription = true
      // The panel is revealed just before: its taking the focus as it shows must not close the picker.
      picker.ignoreFocusOut = true
      picker.items = items
      const picked = await new Promise<(typeof items)[number] | undefined>((resolve) => {
        picker.onDidAccept(() => resolve(picker.selectedItems[0] ?? picker.activeItems[0]))
        picker.onDidHide(() => resolve(undefined))
        // What the picker shows as active, as VS Code reports it: known once it is on the screen. For the tests.
        picker.onDidChangeActive((active) => {
          sessionsPicker = { active: active[0]?.id }
        })
        sessionsPicker = { active: undefined }
        picker.show()
      })
      sessionsPicker = undefined
      picker.dispose()
      if (picked !== undefined) await state.host.handle({ type: 'openSession', id: picked.id })
    }),
    vscode.commands.registerCommand('fieldbook.switchMode', async () => {
      const picked = await vscode.window.showQuickPick(
        state.host.state.composer.modes.map((mode) => ({ label: mode.label, detail: mode.description, mode: mode.mode })),
        { title: 'Fieldbook: the mode of the open session' },
      )
      if (picked !== undefined) await state.host.handle({ type: 'setMode', mode: picked.mode satisfies Mode })
    }),
    // Giving context from the editor and the Explorer (PLAN §4.7): each attaches to the next message, sending nothing.
    vscode.commands.registerCommand('fieldbook.addFile', async (target?: unknown, targets?: unknown) => {
      const uris = (Array.isArray(targets) ? targets : [target ?? vscode.window.activeTextEditor?.document.uri]).filter((uri): uri is vscode.Uri => uri instanceof vscode.Uri && uri.scheme === 'file')
      await reveal()
      for (const uri of uris.slice(0, 20)) await state.host.attachFile(uri.fsPath)
    }),
    vscode.commands.registerCommand('fieldbook.addSelection', async () => {
      const selected = editorSelection()
      if (selected === undefined) return
      await reveal()
      await state.host.attachSelection(selected.path, selected.lines)
    }),
    // From the quick fix: the file, and where its problem starts and what it says (plain values, which VS Code carries
    // as they are), found again among the problems VS Code reports there; or a Diagnostic itself.
    vscode.commands.registerCommand('fieldbook.fixProblem', async (uri?: unknown, problem?: unknown, character?: unknown, said?: unknown) => {
      if (!(uri instanceof vscode.Uri) || uri.scheme !== 'file') return
      const diagnostic =
        problem instanceof vscode.Diagnostic
          ? problem
          : vscode.languages.getDiagnostics(uri).find((each) => each.range.start.line === problem && each.range.start.character === character && each.message === said)
      if (diagnostic === undefined) return
      // The lines as the editor has them open; a file not open is not read from the disk here: the problem goes alone.
      const document = vscode.workspace.textDocuments.find((open) => open.uri.scheme === 'file' && open.uri.fsPath === uri.fsPath)
      const line = diagnostic.range.start.line + 1
      const around = document === undefined ? { start: line, end: line - 1 } : linesAround(line, document.lineCount)
      const lines: string[] = []
      for (let at = around.start; at <= around.end; at += 1) lines.push(document?.lineAt(at - 1).text ?? '')
      await reveal()
      await state.host.fixProblem(problemOf(uri.fsPath, diagnostic), around.start, lines, document?.languageId)
      bridge.focus()
    }),
    vscode.commands.registerCommand('fieldbook.mention', async () => {
      const choices = [
        { label: 'A file of this folder…', what: 'file' as const },
        { label: 'The problems in the open file', what: 'problems-file' as const },
        { label: 'The problems in this folder', what: 'problems-folder' as const },
        { label: 'The uncommitted changes', what: 'changes' as const },
        { label: 'A picture…', what: 'picture' as const },
      ]
      const picked = await vscode.window.showQuickPick(choices, { title: 'Fieldbook: attach to the next message' })
      if (picked === undefined) return
      await reveal()
      await state.host.handle(picked.what === 'file' ? { type: 'pickFile' } : { type: 'attach', what: picked.what })
    }),
    // "Fix with Fieldbook" on a problem VS Code reports: the quick fix sends the problem and the lines around it.
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      {
        provideCodeActions: (document, range, context) => {
          if (!vscode.workspace.isTrusted) return []
          // The problems VS Code gives with the request; or, when it gives none, those it reports on these lines.
          const given = context.diagnostics.length > 0 ? context.diagnostics : vscode.languages.getDiagnostics(document.uri).filter((diagnostic) => diagnostic.range.intersection(range) !== undefined)
          return given.slice(0, 3).map((diagnostic) => {
            const action = new vscode.CodeAction('Fix with Fieldbook', vscode.CodeActionKind.QuickFix)
            action.diagnostics = [diagnostic]
            action.command = { command: 'fieldbook.fixProblem', title: 'Fix with Fieldbook', arguments: [document.uri, diagnostic.range.start.line, diagnostic.range.start.character, diagnostic.message] }
            return action
          })
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
    vscode.commands.registerCommand('fieldbook.compact', () => state.host.compactNow()),
    vscode.commands.registerCommand('fieldbook.continueInNewSession', async () => {
      await reveal()
      await state.host.continueInNewSession()
    }),
    vscode.commands.registerCommand('fieldbook.reviewChanges', () => state.host.reviewLast()),
    vscode.commands.registerCommand('fieldbook.undoLastTurn', () => state.host.undoLast()),
    vscode.commands.registerCommand('fieldbook.runDoctor', () => state.host.runDoctor()),
    // "Privacy", in the view's menu and the palette: what this computer is configured to do, as read and checked now.
    vscode.commands.registerCommand('fieldbook.showPrivacy', async () => {
      await reveal()
      await state.host.showPrivacy(true)
    }),
    // "How Fieldbook Works": the walkthrough of what differs from Claude Code (the sandbox, the status line, undo).
    vscode.commands.registerCommand('fieldbook.showWalkthrough', () => openWalkthrough()),
    vscode.commands.registerCommand('fieldbook.showLog', () => log.show()),
    // "Connect to a Server": the first run at its Connect step, in the panel; its server dialog asks before it connects.
    vscode.commands.registerCommand('fieldbook.connectServer', async () => {
      await reveal()
      await state.host.connectToServer()
    }),
    // "Open Outcrop Console": where the server's /health says it is, or the server's own page, said to be a guess.
    vscode.commands.registerCommand('fieldbook.openConsole', () => state.host.openConsole()),
    vscode.commands.registerCommand('fieldbook.updateAgent', () => state.host.handle({ type: 'action', action: 'update' })),
    vscode.commands.registerCommand('fieldbook.statusMenu', async () => {
      const choices = [
        { label: 'Show Fieldbook', run: reveal },
        { label: 'Run Doctor', run: async () => state.host.runDoctor() },
        {
          label: 'Privacy',
          run: async () => {
            await reveal()
            await state.host.showPrivacy(true)
          },
        },
        { label: 'Manage Always-Allow Rules', run: () => state.host.manageRules() },
        {
          label: 'Connect to a Server',
          run: async () => {
            await reveal()
            await state.host.connectToServer()
          },
        },
        { label: 'Open Outcrop Console', run: () => state.host.openConsole() },
        { label: 'Show Log', run: async () => log.show() },
      ]
      const picked = await vscode.window.showQuickPick(choices, { title: `Fieldbook: ${state.host.state.status?.text ?? state.host.state.blocker?.title ?? 'idle'}` })
      await picked?.run()
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('fieldbook') || event.affectsConfiguration('http.proxy')) changed()
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(changed),
    vscode.workspace.onDidChangeWorkspaceFolders(changed),
    vscode.window.onDidChangeActiveTextEditor(changed),
    vscode.window.onDidChangeTextEditorSelection(changed),
    { dispose: () => unsubscribe() },
    { dispose: () => unsubscribeDraft() },
  )

  if (!testing) return {}
  return {
    testing: {
      host: () => state.host,
      restart: (overrides) => {
        unsubscribe()
        unsubscribeDraft()
        void state.host.dispose()
        state.host = new FieldbookHost({ ...defaults, ...overrides })
        unsubscribe = state.host.onState((next) => bridge.update(next))
        unsubscribeDraft = state.host.onDraft((text) => bridge.draft(text))
        state.host.setVisible(visible)
        bridge.update(state.host.state)
        return state.host
      },
      messages,
      visible: () => visible,
      sessionsPicker: () => sessionsPicker,
      recall: (key) => environment.recall(key),
      badge: () => environment.viewBadge,
      dialogs: environment.dialogs,
    },
  }
}

/** The active editor's selection: its file and its lines (1-based, a last line left at its start not counted). */
function editorSelection(): { readonly path: string; readonly lines: { readonly start: number; readonly end: number } } | undefined {
  const editor = vscode.window.activeTextEditor
  if (editor === undefined || editor.document.uri.scheme !== 'file' || editor.selection.isEmpty) return undefined
  const selection = editor.selection
  const end = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1
  return { path: editor.document.uri.fsPath, lines: { start: selection.start.line + 1, end } }
}

/** The window is closing: the connection goes, and the agent keeps running for the other windows and its turns. */
export async function deactivate(): Promise<void> {
  await current?.host.dispose()
  current = undefined
}
