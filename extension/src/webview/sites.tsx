// The cards of Fieldbook's network proxy (PLAN §4.5, "Ask per site"): a command of a session in this folder wants to
// reach a site the session has not been allowed yet, and waits. Drawn in the dock, above the status line, so that it
// stays in view whatever the conversation shows. As an approval card: neither button takes the focus when it appears,
// a click in its first moments does nothing (useArmed), a double click is one answer (useLatch), and the message box's
// Enter never answers it. "Allow for this session" only asks for VS Code's own dialog, which shows the host's copy.
//
// Below them, "Sites this session": what the open session's commands were allowed or denied, each with "Forget", which
// takes the answer back so that the site is asked about again (a card) the next time a command reaches it. Forgetting
// allows nothing, so it asks for no dialog; allowing is the card's, with its dialog, as the first time.
import { useEffect, useId, useRef, useState } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { AnsweredSiteView, SessionSitesView, SiteQuestionView } from '../shared/model.ts'
import { useArmed, useLatch } from './items.tsx'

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

export function SiteCards({ sites, send }: { sites: readonly SiteQuestionView[]; send: Send }) {
  if (sites.length === 0) return null
  return (
    <div className="site-cards">
      {sites.map((site) => (
        <SiteCard key={site.id} site={site} send={send} />
      ))}
    </div>
  )
}

function SiteCard({ site, send }: { site: SiteQuestionView; send: Send }) {
  const headingId = useId()
  const words = siteWords(site)
  const armed = useArmed(true, JSON.stringify([site.label, site.lan, site.addresses, site.subagent, site.session, site.lookedUp, site.allowedAsInternet]))
  const once = useLatch(site)
  const answer = (allow: boolean): void => {
    if (!armed) return
    once(() => send({ type: 'answerSite', id: site.id, allow }))
  }
  return (
    <div role="group" tabIndex={-1} className={`approval site${site.lan ? ' lan' : ''}`} aria-labelledby={headingId} data-site={site.id}>
      <h3 className="approval-heading" id={headingId}>
        <bdi>{words.title}</bdi>
      </h3>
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

/**
 * "Sites this session": folded by default, one line in the dock; nothing while no site was answered (unless the
 * person just forgot the last one here: the list stays, empty, to keep their place). Once a site forgotten here leaves
 * the host's list, the focus goes to the next row's Forget, or the list's summary when none is left, and "Forgot …"
 * is announced.
 */
export function SessionSites({ view, send, announce }: { view: SessionSitesView | undefined; send: Send; announce: (text: string) => void }) {
  const descriptionId = useId()
  const summary = useRef<HTMLElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const pending = useRef<{ readonly sessionId: string; readonly key: string; readonly index: number; readonly label: string } | undefined>(undefined)
  const [forgotIn, setForgotIn] = useState<string | undefined>(undefined)
  const sites = view?.sites
  useEffect(() => {
    const waiting = pending.current
    if (waiting === undefined) return
    if (view?.sessionId !== waiting.sessionId) {
      pending.current = undefined
      return
    }
    if (sites?.some((site) => site.key === waiting.key) !== false) return
    pending.current = undefined
    announce(`Forgot ${waiting.label}`)
    const buttons = list.current?.querySelectorAll('button') ?? []
    const next = buttons[Math.min(waiting.index, buttons.length - 1)]
    ;(next ?? summary.current)?.focus()
  }, [view, sites, announce])
  if (view === undefined || sites === undefined || (sites.length === 0 && forgotIn !== view.sessionId)) return null
  const words = forgetWords(view.everySite)
  const forget = (site: AnsweredSiteView, index: number): void => {
    pending.current = { sessionId: view.sessionId, key: site.key, index, label: site.label }
    setForgotIn(view.sessionId)
    send({ type: 'forgetSite', sessionId: view.sessionId, key: site.key })
  }
  return (
    <details className="session-sites">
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
