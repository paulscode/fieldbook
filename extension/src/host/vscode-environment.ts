// What VS Code does for the host: the folder and whether it is trusted, the settings, the editor's open file and
// selection, files and links, terminals, the status bar.
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import * as vscode from 'vscode'
import type { ContextChip } from '../shared/model.ts'
import type { Problem } from './context/problems.ts'
import { MAX_IMAGE_BYTES } from './context/images.ts'
import type { HostEnvironment, HostSettings, ReviewFile } from './host.ts'
import { WALKTHROUGH } from './host.ts'
import { windowsSystemProgram } from './install/firstrun.ts'
import { realPathOf } from './paths.ts'
import { PERSON_ONLY, proxyShown, readSettings } from './settings.ts'

/** The most files the "@ File" picker lists. */
const MAX_LISTED = 20_000

/** Where the folder chosen among a workspace's several is remembered (for the workspace). */
const CHOSEN_FOLDER = 'fieldbook.folder'

/** The scheme of a file as it was before a turn: read-only documents whose text the agent's checkpoints give. */
export const BEFORE_SCHEME = 'fieldbook-before'

/** The most documents of files before a turn kept known at once; the oldest are let go. */
const MAX_BEFORE = 2000

export class VsCodeEnvironment implements HostEnvironment {
  readonly #context: vscode.ExtensionContext
  readonly #status: vscode.StatusBarItem
  /** The panel's view, once VS Code has made it (again): its badge. */
  #view: vscode.WebviewView | undefined
  #badge: vscode.ViewBadge | undefined
  readonly log: HostEnvironment['log']
  readonly #showLog: () => void
  /** "Show details" of the first run: an output channel of setup's own words, made when first used. */
  #setupChannel: vscode.OutputChannel | undefined
  readonly setupDetails: NonNullable<HostEnvironment['setupDetails']> = {
    line: (text) => this.#setup().appendLine(text),
    show: () => this.#setup().show(true),
  }

  #setup(): vscode.OutputChannel {
    if (this.#setupChannel === undefined) {
      this.#setupChannel = vscode.window.createOutputChannel('Fieldbook Setup')
      this.#context.subscriptions.push(this.#setupChannel)
    }
    return this.#setupChannel
  }

  /** What each `fieldbook-before:` document holds, by its query: read from the agent when VS Code asks. */
  readonly #before = new Map<string, () => Promise<Uint8Array | undefined>>()
  #nextBefore = 0

  constructor(context: vscode.ExtensionContext, status: vscode.StatusBarItem, log: vscode.LogOutputChannel) {
    this.#context = context
    this.#status = status
    this.#showLog = () => log.show()
    this.log = { info: (line) => log.info(line), warn: (line) => log.warn(line), error: (line) => log.error(line) }
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, {
        provideTextDocumentContent: async (uri) => {
          const read = this.#before.get(uri.query)
          if (read === undefined) return ''
          try {
            const bytes = await read()
            return bytes === undefined ? '' : new TextDecoder().decode(bytes)
          } catch (error) {
            this.log.warn(`A file as it was before the turn could not be read: ${error instanceof Error ? error.message : String(error)}`)
            return ''
          }
        },
      }),
    )
  }

  /** A read-only document holding what `read` gives, named by the file's label (its path in the folder). */
  #beforeUri(label: string, read: () => Promise<Uint8Array | undefined>): vscode.Uri {
    const id = `b${(this.#nextBefore += 1)}`
    this.#before.set(id, read)
    for (const old of this.#before.keys()) {
      if (this.#before.size <= MAX_BEFORE) break
      this.#before.delete(old)
    }
    return vscode.Uri.from({ scheme: BEFORE_SCHEME, path: `/${label}`, query: id })
  }

  /** The two sides of a file's diff: before the turn, and the file now (an empty document when it is gone). */
  #sides(file: ReviewFile): [vscode.Uri, vscode.Uri] {
    const before = this.#beforeUri(file.label, file.before)
    const note = file.note
    const now =
      note !== undefined
        ? this.#beforeUri(`${file.label} (a link)`, async () => new TextEncoder().encode(`${note}\n`))
        : file.exists
          ? vscode.Uri.file(file.path)
          : this.#beforeUri(`${file.label} (removed)`, async () => undefined)
    return [before, now]
  }

  async showChanges(title: string, files: readonly ReviewFile[]): Promise<void> {
    await vscode.commands.executeCommand(
      'vscode.changes',
      title,
      files.map((file) => [vscode.Uri.file(file.path), ...this.#sides(file)]),
    )
  }

  async showDiff(title: string, file: ReviewFile): Promise<void> {
    const [before, now] = this.#sides(file)
    await vscode.commands.executeCommand('vscode.diff', before, now, title)
  }

  async pickMany(title: string, placeholder: string, items: readonly { readonly label: string; readonly description: string }[]): Promise<number[] | undefined> {
    const picked = await vscode.window.showQuickPick(
      items.map((item, index) => ({ label: item.label, description: item.description, picked: false, index })),
      { title, placeHolder: placeholder, canPickMany: true, ignoreFocusOut: true },
    )
    return picked?.map((item) => item.index)
  }

  folder(): ReturnType<HostEnvironment['folder']> {
    const roots = this.#roots()
    if (roots.length === 0) return { kind: 'none' }
    if (!vscode.workspace.isTrusted) return { kind: 'untrusted' }
    const [only] = roots
    if (roots.length === 1 && only !== undefined) return { kind: 'ok', path: only.uri.fsPath, several: false }
    // Several folders: the one chosen for this workspace, never simply the first.
    const chosen = this.#chosenRoot()
    const paths = roots.map((root) => root.uri.fsPath)
    return chosen === undefined ? { kind: 'choose', roots: paths } : { kind: 'ok', path: chosen.uri.fsPath, several: true, roots: paths }
  }

  async useFolder(path: string): Promise<void> {
    if (!this.#roots().some((root) => root.uri.fsPath === path)) return
    await this.#context.workspaceState.update(CHOSEN_FOLDER, path)
  }

  async pickPicture(): Promise<{ readonly name: string; readonly bytes: Uint8Array } | undefined> {
    const [uri] =
      (await vscode.window.showOpenDialog({ title: 'Fieldbook: attach a picture', canSelectMany: false, canSelectFolders: false, filters: { Pictures: ['png', 'jpg', 'jpeg', 'webp', 'gif'] } })) ?? []
    if (uri === undefined) return undefined
    const status = await vscode.workspace.fs.stat(uri)
    // Too large: not read at all; the host says why.
    if (status.size > MAX_IMAGE_BYTES) return { name: basename(uri.fsPath), bytes: new Uint8Array(MAX_IMAGE_BYTES + 1) }
    return { name: basename(uri.fsPath), bytes: await vscode.workspace.fs.readFile(uri) }
  }

  problems(): readonly Problem[] {
    return vscode.languages.getDiagnostics().flatMap(([uri, diagnostics]) => (uri.scheme !== 'file' ? [] : diagnostics.map((diagnostic) => problemOf(uri.fsPath, diagnostic))))
  }

  async changes(folder: string): Promise<{ readonly prefix: string; readonly changed: readonly string[]; readonly untracked: readonly string[]; diff(path: string): Promise<string> } | undefined> {
    // VS Code's own Git, which runs git in the repository anyway: Fieldbook runs none of its own there.
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git')
    if (extension === undefined) return undefined
    let repository: GitRepository | null
    try {
      // VS Code's Git turned off (git.enabled), or without git: no repository, as far as Fieldbook is concerned.
      const git = (extension.isActive ? extension.exports : await extension.activate()).getAPI(1)
      repository = git.getRepository(vscode.Uri.file(folder)) ?? (await git.openRepository?.(vscode.Uri.file(folder))) ?? null
    } catch (error) {
      this.log.warn(`VS Code's Git could not be asked for the changes: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    if (repository === null) return undefined
    const root = repository.rootUri.fsPath
    const prefix = relative(root, folder).split(sep).join('/')
    if (prefix === '..' || prefix.startsWith('../') || isAbsolute(prefix)) return undefined
    const named = (uri: vscode.Uri): string => relative(root, uri.fsPath).split(sep).join('/')
    const changed = (await repository.diffWithHEAD()).map((change) => named(change.uri))
    const untracked = (repository.state.untrackedChanges ?? repository.state.workingTreeChanges.filter((change) => change.status === UNTRACKED)).map((change) => named(change.uri))
    return { prefix, changed, untracked, diff: (path) => repository.diffWithHEAD(join(root, ...path.split('/'))) }
  }

  async notify(text: string): Promise<boolean> {
    return (await vscode.window.showInformationMessage(text, 'Show')) === 'Show'
  }

  badge(count: number, tooltip: string): void {
    this.#badge = count > 0 ? { value: count, tooltip } : undefined
    if (this.#view !== undefined) this.#view.badge = this.#badge
  }

  /** The badge on the view, as set: for the tests. */
  get viewBadge(): vscode.ViewBadge | undefined {
    return this.#view?.badge
  }

  /** VS Code made the panel's view (again): the badge goes on it. */
  attachView(view: vscode.WebviewView): void {
    this.#view = view
    view.badge = this.#badge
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
    // Goals, subagents and workflows: the person's own value only (their settings, not the workspace's or a folder's).
    return readSettings((key) => ((PERSON_ONLY as readonly string[]).includes(key) ? configuration.inspect<unknown>(key)?.globalValue : configuration.get<unknown>(key)))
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

  activeSelection(): ReturnType<HostEnvironment['activeSelection']> {
    const editor = vscode.window.activeTextEditor
    if (editor === undefined || editor.document.uri.scheme !== 'file' || editor.selection.isEmpty) return undefined
    const selection = editor.selection
    // As selected, to the character: what the person chose, and no more.
    return {
      path: editor.document.uri.fsPath,
      lines: { start: selection.start.line + 1, end: selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1 },
      text: editor.document.getText(selection),
      language: editor.document.languageId,
    }
  }

  storagePath(): string | undefined {
    return this.#context.globalStorageUri.scheme === 'file' ? this.#context.globalStorageUri.fsPath : undefined
  }

  async selection(path: string, lines: { readonly start: number; readonly end: number }): Promise<{ text: string; language: string | undefined } | undefined> {
    const folder = this.folder()
    if (folder.kind !== 'ok') return undefined
    const uri = vscode.Uri.joinPath(vscode.Uri.file(folder.path), path)
    // Only a document the editor has open (the selection's own): its text as the person sees it. Nothing is read from
    // the disk here, where a folder on the way could be swapped for a link meanwhile.
    const document = vscode.workspace.textDocuments.find((open) => open.uri.scheme === 'file' && open.uri.fsPath === uri.fsPath)
    if (document === undefined) return undefined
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

  /** The last dialogs raised, by their message: for the extension's own tests in VS Code, which refuses to show them. */
  readonly dialogs: string[] = []

  #raised(message: string): void {
    this.dialogs.push(message)
    this.dialogs.splice(0, Math.max(0, this.dialogs.length - 50))
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    this.#raised(message)
    try {
      return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action
    } catch {
      // No dialog could be shown (VS Code refuses dialogs while its tests run): nothing is confirmed.
      return false
    }
  }

  async choose(message: string, detail: string, actions: readonly string[]): Promise<number | undefined> {
    this.#raised(message)
    try {
      const chosen = await vscode.window.showWarningMessage(message, { modal: true, detail }, ...actions)
      const index = chosen === undefined ? -1 : actions.indexOf(chosen)
      return index === -1 ? undefined : index
    } catch {
      // No dialog could be shown (VS Code refuses dialogs while its tests run): nothing is chosen.
      return undefined
    }
  }

  proxy(): string | undefined {
    // A proxy's address can carry a user and a password: never shown (proxyShown).
    return proxyShown(vscode.workspace.getConfiguration('http').get<unknown>('proxy'))
  }

  async openLink(href: string): Promise<void> {
    // VS Code asks the person before it opens a link to a site they have not trusted.
    await vscode.env.openExternal(vscode.Uri.parse(href, true))
  }

  terminal(name: string, text: string, run: boolean, env: Readonly<Record<string, string>>): void {
    const folder = this.folder()
    // Windows: Windows PowerShell, whatever the person's default terminal is (cmd, Git Bash): the text is its (terminal-text.ts).
    const shell = process.platform === 'win32' ? { shellPath: windowsSystemProgram(process.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe') } : {}
    const terminal = vscode.window.createTerminal({ name, env: { ...env }, ...shell, ...(folder.kind === 'ok' ? { cwd: folder.path } : {}) })
    terminal.show()
    terminal.sendText(text, run)
  }

  async command(id: 'openFolder' | 'manageTrust' | 'showPanel' | 'walkthrough'): Promise<void> {
    if (id === 'walkthrough') await openWalkthrough()
    else await vscode.commands.executeCommand(id === 'openFolder' ? 'workbench.action.files.openFolder' : id === 'manageTrust' ? 'workbench.trust.manage' : 'fieldbook.panel.focus')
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

const SEVERITIES: Readonly<Record<number, Problem['severity']>> = { 0: 'error', 1: 'warning', 2: 'info', 3: 'hint' }

/** A problem as VS Code reports it, for the host. */
export function problemOf(path: string, diagnostic: vscode.Diagnostic): Problem {
  const code = diagnostic.code
  return {
    path,
    line: diagnostic.range.start.line + 1,
    column: diagnostic.range.start.character + 1,
    severity: SEVERITIES[diagnostic.severity] ?? 'info',
    message: diagnostic.message,
    source: diagnostic.source,
    code: code === undefined ? undefined : typeof code === 'object' ? String(code.value) : String(code),
  }
}

/** What Fieldbook uses of VS Code's Git extension's API (its `git.d.ts`, version 1). */
interface GitExtension {
  getAPI(version: 1): {
    getRepository(uri: vscode.Uri): GitRepository | null
    openRepository?(uri: vscode.Uri): Promise<GitRepository | null>
  }
}

interface GitRepository {
  readonly rootUri: vscode.Uri
  readonly state: {
    readonly workingTreeChanges: readonly { readonly uri: vscode.Uri; readonly status: number }[]
    readonly untrackedChanges?: readonly { readonly uri: vscode.Uri; readonly status: number }[]
  }
  /** The files that differ from HEAD (staged or not). */
  diffWithHEAD(): Promise<readonly { readonly uri: vscode.Uri }[]>
  /** `git diff HEAD -- <path>`. */
  diffWithHEAD(path: string): Promise<string>
}

/** Git's status of a new file it does not track, in VS Code's Git API. */
const UNTRACKED = 7

/**
 * Open "How Fieldbook works", VS Code's own walkthrough (package.json's `walkthroughs`): from the first run's Start and
 * from the palette only, beside the editor, never by itself at start-up.
 */
export async function openWalkthrough(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH, false)
}
