// The panel as VS Code shows it: a webview view in its own container in the secondary side bar. The page is made
// again whenever VS Code makes the view again (it is not kept while hidden), and asks the host for everything it
// shows once its script runs.
import * as vscode from 'vscode'
import { newNonce, panelHtml } from './html.ts'

export const VIEW_ID = 'fieldbook.panel'

/** Where the panel's messages go, and when it is there and visible. */
export interface PanelConnection {
  /** The page's script is running and asks for the state. */
  onReady(post: (message: unknown) => Thenable<boolean>): void
  /** A message from the page. */
  onMessage(message: unknown): void
  /** The page went away (the view was closed, or VS Code made it again). */
  onGone(): void
  onVisibility(visible: boolean): void
  /** VS Code made the view: for its badge. */
  onView?(view: vscode.WebviewView): void
}

export class FieldbookView implements vscode.WebviewViewProvider, vscode.Disposable {
  #view: vscode.WebviewView | undefined
  readonly #subscriptions: vscode.Disposable[] = []
  readonly #extensionUri: vscode.Uri
  readonly #connection: PanelConnection

  constructor(extensionUri: vscode.Uri, connection: PanelConnection) {
    this.#extensionUri = extensionUri
    this.#connection = connection
  }

  get visible(): boolean {
    return this.#view?.visible === true
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.#view = view
    this.#connection.onView?.(view)
    const dist = vscode.Uri.joinPath(this.#extensionUri, 'dist')
    const media = vscode.Uri.joinPath(this.#extensionUri, 'media')
    view.webview.options = { enableScripts: true, enableForms: false, enableCommandUris: false, localResourceRoots: [dist, media] }
    view.webview.html = panelHtml({
      cspSource: view.webview.cspSource,
      scriptUri: view.webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js')).toString(),
      styleUri: view.webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css')).toString(),
      nonce: newNonce(),
    })
    const post = (message: unknown): Thenable<boolean> => view.webview.postMessage(message)
    const listeners = [
      view.webview.onDidReceiveMessage((message: unknown) => {
        if (isReady(message)) this.#connection.onReady(post)
        else this.#connection.onMessage(message)
      }),
      view.onDidChangeVisibility(() => this.#connection.onVisibility(view.visible)),
      view.onDidDispose(() => {
        for (const listener of listeners) listener.dispose()
        if (this.#view === view) this.#view = undefined
        this.#connection.onGone()
        this.#connection.onVisibility(false)
      }),
    ]
    this.#subscriptions.push(...listeners)
    this.#connection.onVisibility(view.visible)
  }

  /** Bring the panel into view. */
  async reveal(): Promise<void> {
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`)
  }

  dispose(): void {
    for (const subscription of this.#subscriptions.splice(0)) subscription.dispose()
  }
}

function isReady(message: unknown): boolean {
  return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'ready'
}
