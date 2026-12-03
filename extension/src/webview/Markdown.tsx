// What the model writes, drawn as Markdown: through a sanitizer first (rehype-sanitize; raw HTML is not drawn at
// all), as Outcrop's console does. A link is drawn without an address the page could follow (VS Code's webview opens
// an `<a href>` by itself): it is a span the person clicks, which asks the host. The host opens a web link only once
// the person has seen its whole address in VS Code's own dialog, and a file link (`src/retry.ts#L24`) in the editor,
// only when the file really is inside the folder. A picture loads only when it is already in the page (`data:`): an
// image pointing at another site never loads, since that is a way to leak text through its address.
import type { KeyboardEvent, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import type { Intent } from '../shared/bridge.ts'

/** A file link's target: a path, and lines from `#L24` or `#L24-L30`. */
export function fileTarget(href: string): { path: string; line?: number; endLine?: number } | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return undefined
  const [rawPath, fragment] = href.split('#', 2)
  let path: string
  try {
    path = decodeURIComponent(rawPath ?? '')
  } catch {
    return undefined
  }
  if (path === '') return undefined
  const lines = /^L(\d+)(?:-L?(\d+))?$/.exec(fragment ?? '')
  if (lines === null) return { path }
  const line = Number(lines[1])
  return lines[2] === undefined ? { path, line } : { path, line, endLine: Number(lines[2]) }
}

export function Markdown({ text, send }: { text: string; send: (intent: Intent) => void }) {
  const open = (href: string): void => {
    if (/^https?:\/\//i.test(href)) {
      send({ type: 'openLink', href })
      return
    }
    const target = fileTarget(href)
    if (target !== undefined) send({ type: 'openFile', ...target })
  }
  const components: Components = {
    a({ href, children }): ReactNode {
      const usable = href !== undefined && (/^https?:\/\//i.test(href) || fileTarget(href) !== undefined)
      if (!usable) return <span title={href}>{children}</span>
      // No `href`: nothing but this handler opens it, and it only asks the host.
      return (
        <span
          role="link"
          tabIndex={0}
          className="link"
          title={href}
          onClick={() => open(href)}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            open(href)
          }}
        >
          {children}
        </span>
      )
    },
    img({ src, alt }): ReactNode {
      if (typeof src === 'string' && src.startsWith('data:image/')) return <img src={src} alt={alt ?? ''} />
      return <span className="muted">[picture: {alt === undefined || alt === '' ? 'not loaded' : alt}]</span>
    },
  }
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]} components={components} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  )
}
