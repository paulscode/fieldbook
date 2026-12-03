// The panel's script. It runs in the webview, with no network and no secrets: it draws what the extension host sends
// and sends back what the person asks for.
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { connectPanel } from './host.ts'
import './panel.css'

const root = document.getElementById('root')
if (root !== null) createRoot(root).render(<App host={connectPanel()} />)
