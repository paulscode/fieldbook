// The panel in a browser, with a scripted host. The page is the extension's own (panelHtml, under its content security
// policy, with a nonce), its script and style sheet are built from src/webview as build.mjs builds them, and they are
// served at addresses shaped like VS Code's. Every other request is refused and recorded. `acquireVsCodeApi` is
// stubbed: what the page posts is kept, and the host's messages are posted to the page as VS Code posts them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { build } from 'esbuild'
import { newNonce, panelHtml } from '../../src/host/panel/html.ts'
import type { HostMessage, PanelMessage, Patch } from '../../src/shared/bridge.ts'
import type { PanelState } from '../../src/shared/model.ts'
import { NOW } from './fixtures.ts'
import type { Theme } from './themes.ts'

const EXTENSION = join(__dirname, '..', '..')

/** Where the built panel and what the tests write go: out/ is not committed. */
export const OUT = process.env['FIELDBOOK_PANEL_OUT'] ?? join(EXTENSION, 'out', 'panel-test')
export const BUILD = join(OUT, 'build')
/** The screenshots, to look at. */
export const SHOTS = process.env['FIELDBOOK_SCREENSHOTS'] ?? join(OUT, 'screenshots')

/** Where the document is. In VS Code it is vscode-webview://…; a route takes http(s) only. */
const PAGE_URL = 'https://webview.invalid/index.html'
/** VS Code's resource origin, as `webview.cspSource` names it at 1.106. */
const CSP_SOURCE = "'self' https://*.vscode-cdn.net"
const RESOURCES = 'https://file%2B.vscode-resource.vscode-cdn.net/extension/dist/'

/** The panel's script and style sheet, as build.mjs makes them for the .vsix (minified), and the page. */
export async function buildPanel(): Promise<void> {
  mkdirSync(BUILD, { recursive: true })
  await build({
    entryPoints: [join(EXTENSION, 'src', 'webview', 'index.tsx')],
    outfile: join(BUILD, 'webview.js'),
    bundle: true,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    legalComments: 'none',
    logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  writeFileSync(join(BUILD, 'index.html'), panelHtml({ cspSource: CSP_SOURCE, scriptUri: `${RESOURCES}webview.js`, styleUri: `${RESOURCES}webview.css`, nonce: newNonce() }))
}

/** The page's side of the stub, and what it records. */
interface PageGlobals {
  __posted: PanelMessage[]
  __violations: string[]
}

export interface Panel {
  readonly page: Page
  /** Requests the page made other than for its own files: there must be none. */
  readonly refused: string[]
  /** The whole state, as the host sends it after `ready`. */
  state(state: PanelState): Promise<void>
  /** Patches, in order after the last message. */
  patch(patches: readonly Patch[]): Promise<void>
  /** A message with a sequence number of one's own (to test a gap). */
  raw(message: HostMessage): Promise<void>
  /** What the page posted to the host. */
  posted(): Promise<PanelMessage[]>
  /** The intents among them. */
  intents(): Promise<unknown[]>
  /** Content security policy violations the page reported. */
  violations(): Promise<string[]>
}

/**
 * The panel's page, with a theme, its clock fixed at NOW (timers still run), and the page's own files served. It
 * waits for the page to say it is ready. With `clock: 'running'` the clock starts at NOW and runs, and a test can move
 * it on (`page.clock.fastForward`): Date.now() and the page's timers with it.
 */
export async function openPanel(page: Page, theme: Theme, options: { reducedMotion?: boolean; clock?: 'fixed' | 'running' } = {}): Promise<Panel> {
  const refused: string[] = []
  await page.route('**/*', async (route) => {
    const url = route.request().url().replace('file+.', 'file%2B.')
    if (url === PAGE_URL) return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: readFileSync(join(BUILD, 'index.html')) })
    if (url === `${RESOURCES}webview.js`) return route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(join(BUILD, 'webview.js')) })
    if (url === `${RESOURCES}webview.css`) return route.fulfill({ status: 200, contentType: 'text/css', body: readFileSync(join(BUILD, 'webview.css')) })
    refused.push(url)
    return route.abort('blockedbyclient')
  })
  await page.addInitScript(
    ({ variables, bodyClass, themeName }) => {
      const globals = window as unknown as PageGlobals
      globals.__posted = []
      globals.__violations = []
      ;(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({ postMessage: (message: unknown) => globals.__posted.push(JSON.parse(JSON.stringify(message)) as PanelMessage) })
      document.addEventListener('securitypolicyviolation', (event) => globals.__violations.push(`${event.violatedDirective}: ${event.blockedURI}`))
      // VS Code sets the theme's variables on <html> and its kind as a class of <body>: here as soon as <html> is
      // there (this script runs before it is), through the style object, which the page's policy allows.
      const observer = new MutationObserver(() => {
        if (document.documentElement === null) return
        observer.disconnect()
        for (const [name, value] of Object.entries(variables)) document.documentElement.style.setProperty(name, value)
      })
      observer.observe(document, { childList: true })
      document.addEventListener('DOMContentLoaded', () => {
        document.body.classList.add(bodyClass)
        document.body.dataset['vscodeThemeKind'] = bodyClass
        document.body.dataset['vscodeThemeName'] = themeName
      })
    },
    { variables: theme.variables, bodyClass: theme.bodyClass, themeName: theme.name },
  )
  await page.emulateMedia({ colorScheme: theme.colorScheme, reducedMotion: options.reducedMotion === true ? 'reduce' : 'no-preference' })
  if (options.clock === 'running') await page.clock.install({ time: NOW })
  else await page.clock.setFixedTime(NOW)
  await page.goto(PAGE_URL)
  await page.waitForFunction(() => (window as unknown as PageGlobals).__posted.some((message) => message.type === 'ready'))
  let seq = 0
  const deliver = (message: HostMessage): Promise<void> => page.evaluate((data) => window.postMessage(data, '*'), JSON.parse(JSON.stringify(message)) as HostMessage)
  const posted = (): Promise<PanelMessage[]> => page.evaluate(() => (window as unknown as PageGlobals).__posted)
  return {
    page,
    refused,
    async state(state) {
      seq += 1
      await deliver({ type: 'state', seq, state })
    },
    async patch(patches) {
      seq += 1
      await deliver({ type: 'patch', seq, patches })
    },
    raw: deliver,
    posted,
    async intents() {
      return (await posted()).filter((message) => message.type === 'intent').map((message) => (message as Extract<PanelMessage, { type: 'intent' }>).intent)
    },
    violations: () => page.evaluate(() => (window as unknown as PageGlobals).__violations),
  }
}

/** Wait for what was drawn to settle: React's render, and the fonts. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

/** The widths of a side bar: a narrow one, and a wide one. */
export const WIDTHS = [
  { name: 'narrow', width: 300, height: 760 },
  { name: 'wide', width: 560, height: 760 },
] as const

/** axe, with WCAG 2.2 A and AA and its best practices: no finding of any impact is allowed. */
export async function axe(page: Page): Promise<string[]> {
  // axe would fetch the style sheets again (its preload), which the page's policy rightly refuses: it is told not to.
  const results = await new AxeBuilder({ page }).options({ preload: false }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze()
  return results.violations.map((violation) => `${violation.id} (${violation.impact ?? 'no impact'}): ${violation.help}: ${violation.nodes.slice(0, 4).map((node) => `${node.target.join(' ')} ${node.failureSummary ?? ''}`.replace(/\s+/g, ' ')).join(' | ')}`)
}
