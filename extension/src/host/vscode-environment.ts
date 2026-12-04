// What VS Code does for the host: the folder and whether it is trusted, the settings, the editor's open file and
// selection, files and links, terminals, the status bar.
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import * as vscode from 'vscode'
import type { ContextChip } from '../shared/model.ts'
import type { HostEnvironment, HostSettings } from './host.ts'
import { realPathOf } from './paths.ts'
import { readSettings } from './settings.ts'

/** The most files the "@ File" picker lists. */
const MAX_LISTED = 20_000

/** Where the folder chosen among a workspace's several is remembered (for the workspace). */
const CHOSEN_FOLDER = 'fieldbook.folder'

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
    const roots = this.#roots()
    if (roots.length === 0) return { kind: 'none' }
    if (!vscode.workspace.isTrusted) return { kind: 'untrusted' }
    const [only] = roots
    if (roots.length === 1 && only !== undefined) return { kind: 'ok', path: only.uri.fsPath, several: false }
    // Several folders: the one chosen for this workspace, never simply the first.
    const chosen = this.#chosenRoot()
    return chosen === undefined ? { kind: 'choose', roots: roots.map((root) => root.uri.fsPath) } : { kind: 'ok', path: chosen.uri.fsPath, several: true }
  }

  async chooseFolder(): Promise<boolean> {
    const roots = this.#roots()
    const picked = await vscode.window.showQuickPick(
      roots.map((root) => ({ label: root.name, description: root.uri.fsPath, path: root.uri.fsPath })),
      { title: 'Fieldbook: the folder it works on', placeHolder: 'This workspace has several folders. Fieldbook works on one at a time: which one?', ignoreFocusOut: true },
    )
    if (picked === undefined) return false
    await this.#context.workspaceState.update(CHOSEN_FOLDER, picked.path)
    return true
  }

  /**
   * A quick pick of the folder's files. Left out: what `files.exclude` and `search.exclude` leave out, `node_modules`
   * and `.git`, and every file reached through a symbolic link (its real path is not where it is listed). `.gitignore`
   * is not read: a file it names is listed. The list stops at 20,000 files, and says so.
   */
  async pickFile(): Promise<string | undefined> {
    const folder = this.folder()
    if (folder.kind !== 'ok') return undefined
    const base = vscode.Uri.file(folder.path)
    const excluded = (section: string): string[] => {
      const setting = vscode.workspace.getConfiguration(section, base).get<Record<string, unknown>>('exclude') ?? {}
      return Object.entries(setting).flatMap(([glob, on]) => (on === true ? [glob] : []))
    }
    const globs = [...new Set(['**/node_modules/**', '**/.git/**', ...excluded('files'), ...excluded('search')])]
    const files = await vscode.workspace.findFiles(new vscode.RelativePattern(base, '**/*'), `{${globs.join(',')}}`, MAX_LISTED)
    const realFolder = await realPathOf(folder.path)
    const listed: string[] = []
    for (const uri of files) {
      const path = relative(folder.path, uri.fsPath)
      if (path === '' || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) continue
      // Through a link somewhere on its way: not listed.
      if (realFolder === undefined || (await realPathOf(uri.fsPath)) !== join(realFolder, path)) continue
      listed.push(path)
    }
    const items = listed.sort().map((path) => ({ label: basename(path), description: dirname(path) === '.' ? undefined : dirname(path), path }))
    const cut = files.length >= MAX_LISTED ? ` (only the first ${MAX_LISTED.toLocaleString('en-US')} files found are listed)` : ''
    const picked = await vscode.window.showQuickPick(items, { title: `Fieldbook: attach a file${cut}`, placeHolder: 'A file of this folder, to send with your message', matchOnDescription: true })
    return picked?.path
  }

  /** The workspace's folders on this computer's disk. */
  #roots(): readonly vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((root) => root.uri.scheme === 'file')
  }

  #chosenRoot(): vscode.WorkspaceFolder | undefined {
    const roots = this.#roots()
    if (roots.length === 1) return roots[0]
    const chosen = this.#context.workspaceState.get<unknown>(CHOSEN_FOLDER)
    return roots.find((root) => root.uri.fsPath === chosen)
  }

  settings(): HostSettings {
    const configuration = vscode.workspace.getConfiguration('fieldbook', this.#chosenRoot())
    return readSettings((key) => configuration.get<unknown>(key))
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
    // For every window: a folder opened in another window, or in a workspace of several, reopens its session too.
    await this.#context.globalState.update(key, value)
  }

  recall(key: string): string | undefined {
    const value = this.#context.globalState.get<unknown>(key) ?? this.#context.workspaceState.get<unknown>(key)
    return typeof value === 'string' ? value : undefined
  }

  async openDocument(content: string, language: 'markdown'): Promise<void> {
    const document = await vscode.workspace.openTextDocument({ language, content })
    await vscode.window.showTextDocument(document, { preview: false })
  }

  async openFolderWindow(path: string): Promise<void> {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow: true })
  }

  async openFile(path: string, line?: number, endLine?: number): Promise<void> {
    const options: vscode.TextDocumentShowOptions =
      line === undefined ? { preview: true } : { preview: true, selection: new vscode.Range(line - 1, 0, (endLine ?? line) - 1, 0) }
    await vscode.window.showTextDocument(vscode.Uri.file(path), options)
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    try {
      return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action
    } catch {
      // No dialog could be shown (VS Code refuses dialogs while its tests run): nothing is confirmed.
      return false
    }
  }

  proxy(): string | undefined {
    const value = vscode.workspace.getConfiguration('http').get<unknown>('proxy')
    if (typeof value !== 'string' || value.trim() === '') return undefined
    // A proxy's address can carry a user and a password: never shown.
    return value.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1')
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
