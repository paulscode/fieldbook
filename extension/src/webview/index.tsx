// The panel's script. It runs in the webview with no secrets and no connection of its own (its policy allows none,
// and it loads no picture): it draws what the extension host sends and sends back what the person asks for.
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { connectPanel } from './host.ts'
import './panel.css'

const root = document.getElementById('root')
if (root !== null) createRoot(root).render(<App host={connectPanel()} />)
