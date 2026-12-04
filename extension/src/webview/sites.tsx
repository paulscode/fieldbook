// The cards of Fieldbook's network proxy (PLAN §4.5, "Ask per site"): a command of a session in this folder wants to
// reach a site the session has not been allowed yet, and waits. Drawn in the dock, above the status line, so that it
// stays in view whatever the conversation shows. As an approval card: neither button takes the focus when it appears,
// a click in its first moments does nothing (useArmed), a double click is one answer (useLatch), and the message box's
// Enter never answers it. "Allow for this session" only asks for VS Code's own dialog, which shows the host's copy.
import { useId } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { SiteQuestionView } from '../shared/model.ts'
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
