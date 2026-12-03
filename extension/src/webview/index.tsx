// The panel's script. It runs in the webview, with no network and no secrets: it draws what the extension host sends
// and sends back what the person asks for.
import { createRoot } from 'react-dom/client'
import './panel.css'

interface VsCodeApi {
  postMessage(message: unknown): void
}

declare function acquireVsCodeApi(): VsCodeApi

const vscode = acquireVsCodeApi()

function App() {
  return <main className="panel">Fieldbook is starting…</main>
}

const root = document.getElementById('root')
if (root !== null) createRoot(root).render(<App />)
vscode.postMessage({ type: 'ready' })
