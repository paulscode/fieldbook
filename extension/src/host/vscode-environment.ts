// What VS Code does for the host: the folder and whether it is trusted, the settings, the editor's open file and
// selection, files and links, terminals, the status bar.
import { relative, isAbsolute } from 'node:path'
import * as vscode from 'vscode'
import type { ContextChip, Mode } from '../shared/model.ts'
import type { HostEnvironment, HostSettings } from './host.ts'

const MODES: readonly Mode[] = ['edit', 'askBeforeEdits']

/** Read the `fieldbook.*` settings, for a folder; anything not valid is the default. */
export function readSettings(configuration: Pick<vscode.WorkspaceConfiguration, 'get'>): HostSettings {
  const mode = configuration.get<string>('defaultMode')
  const showThinking = configuration.get<string>('showThinking')
  const flag = (key: string, fallback: boolean): boolean => {
    const value = configuration.get<unknown>(key)
    return typeof value === 'boolean' ? value : fallback
  }
  const home = configuration.get<unknown>('home')
  return {
    defaultMode: MODES.includes(mode as Mode) ? (mode as Mode) : 'edit',
    thinking: configuration.get<string>('thinking') === 'on',
    attachOpenFile: flag('attachOpenFile', true),
    attachSelection: flag('attachSelection', true),
    saveBeforeTurn: flag('saveBeforeTurn', true),
    sendWithEnter: flag('sendWithEnter', true),
    showThinking: showThinking === 'open' || showThinking === 'hidden' ? showThinking : 'folded',
    home: typeof home === 'string' ? home : '',
  }
}

export class VsCodeEnvironment implements HostEnvironment {
  readonly #context: vscode.ExtensionContext
  readonly #status: vscode.StatusBarItem
  readonly log: HostEnvironment['log']
  readonly #showLog: () => void

  constructor(context: vscode.ExtensionContext, status: vscode.StatusBarItem, log: vscode.LogOutputChannel) {
    this.#context = context
    this.#status = status
    this.#showLog = () => log.show()
    this.log = { info: (line) => log.info(line), warn: (line) => log.warn(line), error: (line) => log.error(line) }
  }

  folder(): ReturnType<HostEnvironment['folder']> {
    const first = vscode.workspace.workspaceFolders?.[0]
    if (first === undefined || first.uri.scheme !== 'file') return { kind: 'none' }
    if (!vscode.workspace.isTrusted) return { kind: 'untrusted' }
    return { kind: 'ok', path: first.uri.fsPath }
  }

  settings(): HostSettings {
    return readSettings(vscode.workspace.getConfiguration('fieldbook', vscode.workspace.workspaceFolders?.[0]))
  }

  offeredChips(): readonly ContextChip[] {
    const folder = this.folder()
    const editor = vscode.window.activeTextEditor
    if (folder.kind !== 'ok' || editor === undefined || editor.document.uri.scheme !== 'file') return []
    const path = relative(folder.path, editor.document.uri.fsPath)
    if (path === '' || path.startsWith('..') || isAbsolute(path)) return []
    const settings = this.settings()
    const chips: ContextChip[] = []
    const selection = editor.selection
    if (settings.attachSelection && !selection.isEmpty) {
      const end = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1
      chips.push({ kind: 'selection', path, lines: { start: selection.start.line + 1, end } })
    } else if (settings.attachOpenFile) {
      chips.push({ kind: 'file', path })
    }
    return chips
  }

  async selection(path: string, lines: { readonly start: number; readonly end: number }): Promise<{ text: string; language: string | undefined } | undefined> {
    const folder = this.folder()
    if (folder.kind !== 'ok') return undefined
    const uri = vscode.Uri.joinPath(vscode.Uri.file(folder.path), path)
    const document = await vscode.workspace.openTextDocument(uri)
    const last = Math.min(lines.end, document.lineCount)
    if (lines.start > last) return undefined
    const range = new vscode.Range(lines.start - 1, 0, last - 1, document.lineAt(last - 1).text.length)
    return { text: document.getText(range), language: document.languageId }
  }

  async remember(key: string, value: string | undefined): Promise<void> {
    await this.#context.workspaceState.update(key, value)
  }

  recall(key: string): string | undefined {
    const value = this.#context.workspaceState.get<unknown>(key)
    return typeof value === 'string' ? value : undefined
  }

  async openFile(path: string, line?: number, endLine?: number): Promise<void> {
    const options: vscode.TextDocumentShowOptions =
      line === undefined ? { preview: true } : { preview: true, selection: new vscode.Range(line - 1, 0, (endLine ?? line) - 1, 0) }
    await vscode.window.showTextDocument(vscode.Uri.file(path), options)
  }

  async openLink(href: string): Promise<void> {
    // VS Code asks the person before it opens a link to a site they have not trusted.
    await vscode.env.openExternal(vscode.Uri.parse(href, true))
  }

  terminal(name: string, text: string, run: boolean, env: Readonly<Record<string, string>>): void {
    const folder = this.folder()
    const terminal = vscode.window.createTerminal({ name, env: { ...env }, ...(folder.kind === 'ok' ? { cwd: folder.path } : {}) })
    terminal.show()
    terminal.sendText(text, run)
  }

  async command(id: 'openFolder' | 'manageTrust'): Promise<void> {
    await vscode.commands.executeCommand(id === 'openFolder' ? 'workbench.action.files.openFolder' : 'workbench.trust.manage')
  }

  showLog(): void {
    this.#showLog()
  }

  async saveAll(): Promise<void> {
    await vscode.workspace.saveAll(false)
  }

  statusBar(text: string, tooltip: string, attention: boolean): void {
    this.#status.text = `$(book) ${text}`
    this.#status.tooltip = tooltip
    this.#status.backgroundColor = attention ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
  }

  setContext(key: string, value: boolean): void {
    void vscode.commands.executeCommand('setContext', key, value)
  }
}
