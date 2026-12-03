// The extension's entry point. VS Code loads it the first time the panel is shown or one of Fieldbook's commands
// runs (the activation events it infers from package.json), never at start-up: a window that never uses Fieldbook
// costs nothing.
import * as vscode from 'vscode'
import { FieldbookView, VIEW_ID } from './panel/view.ts'

let disposables: vscode.Disposable[] = []

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Fieldbook', { log: true })
  const status = vscode.window.createStatusBarItem('fieldbook.status', vscode.StatusBarAlignment.Right, 100)
  status.name = 'Fieldbook'
  status.text = '$(book) Fieldbook'
  status.tooltip = 'Fieldbook: show the panel'
  status.command = `${VIEW_ID}.focus`
  status.show()

  const view = new FieldbookView(context.extensionUri, {
    onReady: () => log.info('The panel is ready.'),
    onMessage: () => undefined,
    onGone: () => undefined,
    onVisibility: () => undefined,
  })
  disposables = [
    log,
    status,
    view,
    vscode.window.registerWebviewViewProvider(VIEW_ID, view),
    vscode.commands.registerCommand('fieldbook.showLog', () => log.show()),
    vscode.commands.registerCommand('fieldbook.focus', () => view.reveal()),
  ]
  context.subscriptions.push(...disposables)
}

export function deactivate(): void {
  for (const disposable of disposables.splice(0)) disposable.dispose()
}
