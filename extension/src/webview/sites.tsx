// The cards of Fieldbook's network proxy (PLAN §4.5, "Ask per site"): a command of a session in this folder wants to
// reach a site the session has not been allowed yet, and waits. Drawn in the dock, above the status line, so that it
// stays in view whatever the conversation shows. As an approval card: neither button takes the focus when it appears,
// a click in its first moments does nothing (useArmed), a double click is one answer (useLatch), and the message box's
// Enter never answers it. "Allow for this session" only asks for VS Code's own dialog, which shows the host's copy.
//
// Below them, "Sites this session": what the open session's commands were allowed or denied, each with "Forget", which
// takes the answer back so that the site is asked about again (a card) the next time a command reaches it. Forgetting
// allows nothing, so it asks for no dialog; allowing is the card's, with its dialog, as the first time.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { AnsweredSiteView, PanelNotice, SessionSitesView, SiteQuestionView } from '../shared/model.ts'
import { useArmed, useLatch, useOverflowing } from './items.tsx'

type Send = (intent: Intent) => void

/** The card's words, also for the live region and the tests. */
export function siteWords(site: SiteQuestionView): { readonly title: string; readonly line: string; readonly lan: string | undefined; readonly checked: string | undefined; readonly warning: string } {
  // Another session of this folder than the one shown is named, so that the two cannot be taken for each other.
  const which = site.openSession ? 'this session' : `the session "${site.session}"`
  return {
    title: `Allow ${site.label} for ${which}?`,
    line: site.subagent ? `A command of a subagent of ${which} wants to reach ${site.label}.` : `A command in ${which} wants to reach ${site.label}.`,
    lan: !site.lan
      ? undefined
      : site.allowedAsInternet
        ? `You allowed ${site.label} as a site on the internet; its name now leads into your local network (${site.addresses.join(', ')}). Allow only if ${site.label} is a host of yours.`
        : `It is on your local network (${site.addresses.join(', ')}). Allow it only if you know this computer.`,
    checked: site.lookedUp ? undefined : 'Fieldbook looks the name up only once you allow it, and checks where it leads then.',
    warning: `⚠ Once a site is allowed, ${site.openSession ? "this session's" : "that session's"} commands can send it anything they can read, your files included, until the session ends.`,
  }
}

/**
 * The cards, the first whole: its words scroll on their own where the dock has no room for them all, and its heading
 * and buttons stay in view. The others wait below it, in an area that scrolls, until the first is answered.
 */
export function SiteCards({ sites, send }: { sites: readonly SiteQuestionView[]; send: Send }) {
  const box = useRef<HTMLDivElement>(null)
  useLeastHeight(box, sites.length === 0 ? '' : JSON.stringify(sites))
  const [first, ...rest] = sites
  if (first === undefined) return null
  return (
    <div className="site-cards" ref={box}>
      <SiteCard key={first.id} site={first} send={send} />
      {rest.length > 0 ? (
        <div className="site-more" role="group" aria-label={rest.length === 1 ? 'One more site waits' : `${rest.length} more sites wait`}>
          {rest.map((site) => (
            <SiteCard key={site.id} site={site} send={send} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function SiteCard({ site, send }: { site: SiteQuestionView; send: Send }) {
  const headingId = useId()
  const words = siteWords(site)
  const armed = useArmed(true, JSON.stringify([site.label, site.lan, site.addresses, site.subagent, site.session, site.lookedUp, site.allowedAsInternet]))
  const once = useLatch(site)
  const body = useRef<HTMLDivElement>(null)
  const overflowing = useOverflowing(body)
  const answer = (allow: boolean): void => {
    if (!armed) return
    once(() => send({ type: 'answerSite', id: site.id, allow }))
  }
  return (
    <div role="group" tabIndex={-1} className={`approval site${site.lan ? ' lan' : ''}`} aria-labelledby={headingId} data-site={site.id}>
      <h3 className="approval-heading" id={headingId}>
        <bdi>{words.title}</bdi>
      </h3>
      {/* Its words scroll on their own where the dock has no room for them all, so that its buttons stay in view. */}
      <div ref={body} className="site-words" {...(overflowing ? { role: 'group', tabIndex: 0, 'aria-label': 'What it asks, and what allowing it means' } : {})}>
        <div className="approval-where">
          <bdi>{words.line}</bdi>
        </div>
        {words.lan !== undefined ? (
          <div className="approval-changed">
            <bdi>{words.lan}</bdi>
          </div>
        ) : null}
        {words.checked !== undefined ? <div className="muted">{words.checked}</div> : null}
        <div className="approval-warning">{words.warning}</div>
      </div>
      <div className="approval-actions">
        <button type="button" title="VS Code asks you to confirm" onClick={() => answer(true)}>
          Allow for this session
        </button>
        <button type="button" className="secondary" onClick={() => answer(false)}>
          Deny
        </button>
      </div>
    </div>
  )
}

/**
 * The least the first card, and the cards' area, may be given: the first card's heading, buttons and the first two
 * lines of its words (or all of them, when they are fewer), and two lines of the cards after it; but never more than
 * the dock has room for beside what else it must show whole (the status line, the message box and its rows), so that
 * the page never scrolls and the message box and Stop stay in view. Where the room is less, the card scrolls as a whole
 * instead. CSS alone cannot say it: a scrolling area's content counts in full towards what holds it. Looked at again
 * whenever the cards, their words or anything in the dock changes size.
 */
function useLeastHeight(box: RefObject<HTMLDivElement | null>, key: string): void {
  useLayoutEffect(() => {
    const cards = box.current
    if (key === '' || cards === null) return
    const px = (value: string): number => Number.parseFloat(value) || 0
    const least = (element: Element): number => px(getComputedStyle(element).minHeight)
    const look = (): void => {
      const card = cards.querySelector<HTMLElement>(':scope > .site')
      const words = card?.querySelector<HTMLElement>(':scope > .site-words')
      if (card === null || card === undefined || words === null || words === undefined) return
      const more = cards.querySelector<HTMLElement>(':scope > .site-more')
      const gap = px(getComputedStyle(cards).rowGap)
      // What the card holds, each as tall as it is but its words, and its own gaps, padding and border.
      const style = getComputedStyle(card)
      const parts = [...card.children].map((child) => (child === words ? Math.min(words.scrollHeight, least(words)) : (child as HTMLElement).offsetHeight))
      const edges = px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth)
      const whole = Math.ceil(parts.reduce((sum, part) => sum + part, 0) + px(style.rowGap) * Math.max(0, parts.length - 1) + edges)
      const below = more === null ? 0 : Math.ceil(gap + Math.min(more.scrollHeight, least(more)))
      // The dock's room: its own limit, less its padding, its gaps and what its other parts need (those that give way
      // down to their own least, the others whole).
      const dock = cards.parentElement
      let room = Infinity
      if (dock !== null) {
        const outer = getComputedStyle(dock)
        const others = [...dock.children].filter((child) => child !== cards && getComputedStyle(child).position !== 'absolute') as HTMLElement[]
        const need = others.reduce((sum, child) => sum + (child.matches('.todos, .session-sites') ? least(child) : child.scrollHeight), 0)
        const limit = outer.maxHeight === 'none' ? Infinity : px(outer.maxHeight)
        room = Math.max(0, Math.floor(limit - px(outer.paddingTop) - px(outer.paddingBottom) - px(outer.borderTopWidth) - px(outer.borderBottomWidth) - px(outer.rowGap) * others.length - need))
      }
      // However little the room, the card keeps its buttons' row whole: its heading and words then scroll above them.
      const actions = card.querySelector<HTMLElement>(':scope > .approval-actions')
      const floor = Math.ceil((actions?.offsetHeight ?? 0) + edges)
      const first = Math.max(floor, Math.min(whole, room - below))
      const all = Math.max(first, Math.min(whole + below, room))
      if (card.style.minHeight !== `${first}px`) card.style.minHeight = `${first}px`
      if (cards.style.minHeight !== `${all}px`) cards.style.minHeight = `${all}px`
    }
    look()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(look)
    observer.observe(cards)
    for (const element of cards.querySelectorAll(':scope > .site, :scope > .site > *, :scope > .site > .site-words > *, :scope > .site-more')) observer.observe(element)
    if (cards.parentElement !== null) for (const element of [cards.parentElement, ...cards.parentElement.children]) if (element !== cards) observer.observe(element)
    return () => observer.disconnect()
  }, [box, key])
}

/** What a site of "Sites this session" was answered, in words. */
export function answeredWords(site: AnsweredSiteView): string {
  if (site.answer === 'denied') return 'Denied'
  if (site.lanAddresses.length === 0) return 'Allowed'
  const addresses = site.lanAddresses.join(', ')
  return site.internet ? `Allowed, and on your local network at ${addresses}` : `Allowed on your local network at ${addresses}`
}

/** What forgetting means under the setting: the list's note, and each Forget button's description. */
export function forgetWords(everySite: boolean): { readonly note: string; readonly button: string } {
  return everySite
    ? {
        note: 'Forget an answer to take it back. With Every site, a site on the internet then goes through without asking; one on your local network is asked about again. Forgetting a site allowed also closes the connections open to it.',
        button: 'With Every site, a site on the internet then goes through without asking.',
      }
    : {
        note: 'Forget an answer to be asked again the next time a command reaches the site. Forgetting a site allowed also closes the connections open to it.',
        button: 'Asked again the next time a command reaches it.',
      }
}

/** A Forget clicked, until the host's list no longer has its site: then the focus moves on, and it is announced. */
interface Pending {
  readonly sessionId: string
  readonly key: string
  readonly index: number
  readonly label: string
  readonly at: number
  /** The notices of a Forget that failed, as they were at the click (forgetNotices). */
  readonly notices: string
}

/** How long a Forget clicked is waited on: a list that changes later moves nothing, and announces nothing. */
export const FORGET_WAIT_MS = 5000

/** The notices that say a Forget failed (the host's `site-forget`, and the failed action's), as one string to compare. */
function forgetNotices(notices: readonly PanelNotice[]): string {
  return JSON.stringify(notices.filter((notice) => notice.id === 'site-forget' || notice.id === 'failed:forgetSite').map((notice) => [notice.id, notice.text]))
}

/**
 * "Sites this session": folded by default, one line in the dock; nothing while no site was answered (unless the
 * person just forgot the last one here: the list stays, empty, to keep their place). Once a site forgotten here leaves
 * the host's list, "Forgot …" is announced, and the focus goes to the next row's Forget, or the list's summary when
 * none is left: only while the focus is still in the list (or was lost with the row), and only within FORGET_WAIT_MS of
 * the click. A Forget that failed (a notice says so) is not waited on.
 */
export function SessionSites({ view, notices, send, announce }: { view: SessionSitesView | undefined; notices: readonly PanelNotice[]; send: Send; announce: (text: string) => void }) {
  const descriptionId = useId()
  const box = useRef<HTMLDetailsElement>(null)
  const summary = useRef<HTMLElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const pending = useRef<Pending | undefined>(undefined)
  const [forgotIn, setForgotIn] = useState<string | undefined>(undefined)
  const sites = view?.sites
  // A Forget that failed (its notice, new since the click) is not waited on any more.
  useEffect(() => {
    if (pending.current !== undefined && forgetNotices(notices) !== pending.current.notices) pending.current = undefined
  }, [notices])
  useEffect(() => {
    const waiting = pending.current
    if (waiting === undefined) return
    if (view?.sessionId !== waiting.sessionId || Date.now() - waiting.at > FORGET_WAIT_MS) {
      pending.current = undefined
      return
    }
    if (sites?.some((site) => site.key === waiting.key) !== false) return
    pending.current = undefined
    announce(`Forgot ${waiting.label}`)
    // Only where the person still is: in the list, or nowhere (the button they pressed went with its row).
    const active = document.activeElement
    if (active !== null && active !== document.body && box.current?.contains(active) !== true) return
    const buttons = list.current?.querySelectorAll('button') ?? []
    const next = buttons[Math.min(waiting.index, buttons.length - 1)]
    ;(next ?? summary.current)?.focus()
  }, [view, sites, announce])
  if (view === undefined || sites === undefined || (sites.length === 0 && forgotIn !== view.sessionId)) return null
  const words = forgetWords(view.everySite)
  const forget = (site: AnsweredSiteView, index: number): void => {
    pending.current = { sessionId: view.sessionId, key: site.key, index, label: site.label, at: Date.now(), notices: forgetNotices(notices) }
    setForgotIn(view.sessionId)
    send({ type: 'forgetSite', sessionId: view.sessionId, key: site.key })
  }
  return (
    <details className="session-sites" ref={box}>
      <summary ref={summary}>Sites this session ({sites.length})</summary>
      <p className="muted session-sites-note">{words.note}</p>
      <span id={descriptionId} hidden>
        {words.button}
      </span>
      {sites.length === 0 ? <p className="muted session-sites-note">No site is answered in this session now.</p> : null}
      <ul ref={list}>
        {sites.map((site, index) => (
          <li key={site.key} className={`session-site ${site.answer}`}>
            <span className="session-site-what">
              <bdi className="session-site-label">{site.label}</bdi> <span className="session-site-answer">{answeredWords(site)}</span>
            </span>
            <button type="button" className="link" aria-label={`Forget ${site.label}`} aria-describedby={descriptionId} title={words.button} onClick={() => forget(site, index)}>
              Forget
            </button>
          </li>
        ))}
      </ul>
    </details>
  )
}
