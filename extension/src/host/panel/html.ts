// The panel's page: one script and one style sheet from the extension's own folder, under a content security policy.
// The policy runs only the script with the page's nonce, allows no connection of any kind, and takes styles, fonts and
// images only from VS Code's resource origin (`webview.cspSource`: "'self' https://*.vscode-cdn.net" at 1.106, which
// serves the files of the folders the view allows, the extension's dist/ and media/). Everything the panel shows comes
// from the extension host by message; it draws no image (Markdown.tsx), so an image's address cannot leak text.
import { randomBytes } from 'node:crypto'

export interface PanelPage {
  /**
   * VS Code's source expression for the webview's resources (`webview.cspSource`): "'self' https://*.vscode-cdn.net"
   * at 1.106, the origin through which the webview loads the files of its `localResourceRoots`.
   */
  readonly cspSource: string
  /** The script's address, as `webview.asWebviewUri` gives it. */
  readonly scriptUri: string
  /** The style sheet's address, likewise. */
  readonly styleUri: string
  /** A new one for every page: only a script carrying it runs. */
  readonly nonce: string
}

/** A nonce for one page: 24 random bytes, base64url, which a CSP nonce source accepts as it is. */
export function newNonce(): string {
  return randomBytes(24).toString('base64url')
}

/**
 * The policy: nothing by default; scripts only by nonce; styles, fonts and images only from VS Code's resource origin;
 * no connections of any kind; no frames, forms or base URL.
 */
export function contentSecurityPolicy(cspSource: string, nonce: string): string {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(nonce)) throw new Error('A nonce is at least 16 base64url characters.')
  // VS Code's own source list ("'self' https://*.vscode-cdn.net" at 1.106) may hold quoted keywords; nothing in it
  // may end the directive or start another policy.
  if (/[;,\r\n"]/.test(cspSource) || cspSource.trim() === '') throw new Error('The webview gave a source expression this page cannot use.')
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${cspSource}`,
    `font-src ${cspSource}`,
    `img-src ${cspSource}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')
}

/** The whole page. */
export function panelHtml(page: PanelPage): string {
  const policy = contentSecurityPolicy(page.cspSource, page.nonce)
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${attribute(policy)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<link rel="stylesheet" href="${attribute(page.styleUri)}">`,
    '<title>Fieldbook</title>',
    '</head>',
    '<body>',
    '<div id="root"></div>',
    `<script nonce="${attribute(page.nonce)}" src="${attribute(page.scriptUri)}"></script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

function attribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
