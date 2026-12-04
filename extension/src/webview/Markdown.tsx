// What the model writes, drawn as Markdown: through a sanitizer first (rehype-sanitize), as Outcrop's console does.
// HTML the model writes (a block, a tag, a comment) is never drawn as HTML, and never dropped unseen either: it is
// shown as the text it is, so that nothing the model wrote is hidden from the person. A link is drawn without an address the page could follow (VS Code's webview opens
// an `<a href>` by itself): it is a span the person clicks, which asks the host. The host opens a web link only once
// the person has seen its whole address in VS Code's own dialog, and a file link (`src/retry.ts#L24`) in the editor,
// only when the file really is inside the folder. No picture is drawn: an image is shown as a line naming it, since an
// image's address is a well-known way to leak text (and the sanitizer would keep only http and https ones anyway).
// The model's headings are kept below the level of the cards' own (`ModelHeading`).
import type { KeyboardEvent, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import type { Intent } from '../shared/bridge.ts'
import { showControls } from '../shared/text.ts'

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

/** A node of the HTML tree react-markdown makes, as far as {@link rawAsText} reads it. */
interface HtmlNode {
  type: string
  value?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HtmlNode[]
}

/**
 * Raw HTML in the tree (react-markdown passes it on as `raw` nodes, which the sanitizer would drop without a trace),
 * turned into text: a block of it on lines of its own, inline HTML where it stands.
 */
export function rawAsText() {
  const walk = (node: HtmlNode, block: boolean): void => {
    const children = node.children
    if (children === undefined) return
    children.forEach((child, index) => {
      if (child.type !== 'raw') {
        walk(child, false)
        return
      }
      const text: HtmlNode = { type: 'text', value: child.value ?? '' }
      children[index] = block ? { type: 'element', tagName: 'pre', properties: {}, children: [text] } : text
    })
  }
  return (tree: HtmlNode): void => walk(tree, true)
}

/**
 * A heading the model wrote. Fieldbook's cards have theirs at level 3 ("The agent wants to run a command outside the
 * sandbox"); the model's are put below them, at 4 to 6, so that in the list of headings a screen reader gives, what the
 * model wrote cannot stand among the cards.
 */
function ModelHeading({ level, children }: { level: number; children: ReactNode }) {
  return (
    <div role="heading" aria-level={Math.min(6, level + 3)} className="md-heading">
      {children}
    </div>
  )
}

/** A node of the Markdown tree remark makes, as far as {@link revealTargets} reads it. */
interface MdNode {
  type: string
  url?: string
  title?: string | null
  label?: string | null
  identifier?: string
  value?: string
  children?: MdNode[]
}

/**
 * Everything a reader would not see, shown where it is: each link's and picture's target (and title) after it, and
 * each reference definition (`[note]: https://… "words"`), which Markdown never draws, on a line of its own. For what
 * the person is asked to approve (a plan), where words hidden in a link's target would otherwise go unread. Each is
 * drawn as code, with its hidden characters named.
 */
export function revealTargets() {
  const shown = (url: string | undefined, title: string | null | undefined): string => showControls(`${url ?? ''}${title === undefined || title === null || title === '' ? '' : ` "${title}"`}`)
  const walk = (node: MdNode): void => {
    const children = node.children
    if (children === undefined) return
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index] as MdNode
      if (child.type === 'definition') {
        children[index] = { type: 'paragraph', children: [{ type: 'inlineCode', value: `[${showControls(child.label ?? child.identifier ?? '')}]: ${shown(child.url, child.title)}` }] }
        continue
      }
      walk(child)
      if (child.type === 'link' || child.type === 'image') {
        children.splice(index + 1, 0, { type: 'text', value: ' ' }, { type: 'inlineCode', value: `⟨${shown(child.url, child.title)}⟩` })
        index += 2
      }
    }
  }
  return (tree: MdNode): void => walk(tree)
}

export function Markdown({ text, send, reveal = false }: { text: string; send: (intent: Intent) => void; reveal?: boolean }) {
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
    img({ alt }): ReactNode {
      return <span className="muted">[picture: {alt === undefined || alt === '' ? 'not loaded' : alt}]</span>
    },
    h1: ({ children }) => <ModelHeading level={1}>{children}</ModelHeading>,
    h2: ({ children }) => <ModelHeading level={2}>{children}</ModelHeading>,
    h3: ({ children }) => <ModelHeading level={3}>{children}</ModelHeading>,
    h4: ({ children }) => <ModelHeading level={4}>{children}</ModelHeading>,
    h5: ({ children }) => <ModelHeading level={5}>{children}</ModelHeading>,
    h6: ({ children }) => <ModelHeading level={6}>{children}</ModelHeading>,
  }
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={reveal ? [remarkGfm, revealTargets] : [remarkGfm]} rehypePlugins={[rawAsText, rehypeSanitize]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
