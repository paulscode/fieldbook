// The privacy panel (PLAN §4.10): where your work goes, as this computer's configuration and the lockdown check say
// it now, each line as the host made it from what it read and checked. "Check again" asks the host to read and check
// again; while it does, the lines stay, marked as being checked, and a check that failed is said above them.
import { useEffect, useRef } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { PrivacyLine, PrivacyView } from '../shared/model.ts'

const TONE_MARKS: Readonly<Record<PrivacyLine['tone'], string>> = { plain: '', warning: '⚠', error: '✕' }
const TONE_WORDS: Readonly<Record<PrivacyLine['tone'], string>> = { plain: '', warning: 'Worth a look: ', error: 'Not confirmed: ' }

/** When it was last checked: "today 14:02", or the date. */
export function checkedWhen(at: number, now: number): string {
  const when = new Date(at)
  const time = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  return new Date(now).toDateString() === when.toDateString() ? `today ${time}` : `${when.toLocaleDateString()} ${time}`
}

export function Privacy({ view, send }: { view: PrivacyView; send: (intent: Intent) => void }) {
  // Opened, it starts at its heading for the keyboard and a screen reader, unless the focus is somewhere already.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const active = document.activeElement
    if (active === null || active === document.body) heading.current?.focus()
  }, [])
  const outcome =
    view.check === 'passed'
      ? 'The privacy check passed: nothing is configured to leave your network.'
      : view.check === 'failed'
        ? "The privacy check failed: Fieldbook won't start the agent until it passes. It found:"
        : view.check === 'not-run'
          ? 'The privacy check could not run:'
          : undefined
  return (
    <main
      className="panel privacy-panel"
      aria-busy={view.checking}
      onKeyDown={(event) => {
        // Esc closes it, as it closes the sessions list and the panel's menus.
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        send({ type: 'showPrivacy', show: false })
      }}
    >
      <header className="privacy-head">
        <h1 ref={heading} tabIndex={-1}>
          Where your work goes
        </h1>
        <button type="button" className="secondary" aria-keyshortcuts="Escape" onClick={() => send({ type: 'showPrivacy', show: false })}>
          Close
        </button>
      </header>
      <p className="muted">What this computer is configured to do, read from Fieldbook’s files and checked as the agent checks before it starts: not a promise.</p>
      {outcome !== undefined ? (
        <div className={`privacy-outcome ${view.check === 'passed' ? 'passed' : 'failed'}`} role={view.check === 'passed' ? undefined : 'alert'}>
          <p>{outcome}</p>
          {view.findings.length > 0 ? (
            <ul className="privacy-findings">
              {view.findings.map((finding, index) => (
                <li key={index}>{view.check === 'passed' ? `Worth a look: ${finding}` : finding}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {view.lines.length === 0 ? <p className="muted">{view.checking ? 'Reading the configuration and checking it…' : 'Not checked yet.'}</p> : null}
      <dl className="privacy-lines">
        {view.lines.map((line) => (
          <div key={line.id} className={`privacy-line ${line.tone}`}>
            <dt>{line.label}</dt>
            <dd>
              {TONE_MARKS[line.tone] === '' ? null : (
                <span className="tone-mark" aria-hidden="true">
                  {TONE_MARKS[line.tone]}
                </span>
              )}
              <span className="visually-hidden">{TONE_WORDS[line.tone]}</span>
              <span className="privacy-value">{line.value}</span>
              {line.detail !== undefined ? <span className="privacy-detail muted">{line.detail}</span> : null}
            </dd>
          </div>
        ))}
        {view.forget !== undefined ? (
          <div className="privacy-line forget">
            <dt>This folder</dt>
            <dd>
              <span className="privacy-detail muted">
                {view.forget.grant === 'covers' ? (
                  <>
                    Fieldbook’s sandbox may write in <bdi>{view.forget.folder}</bdi>
                    {view.forget.through !== undefined && view.forget.through.toLowerCase() !== view.forget.folder.toLowerCase() ? (
                      <>
                        {' '}
                        (given through <bdi>{view.forget.through}</bdi>, which holds it)
                      </>
                    ) : null}{' '}
                    while Fieldbook is installed. Forgetting the folder takes that back now; the next session here gives it again.
                  </>
                ) : view.forget.grant === 'inside' ? (
                  'Fieldbook’s sandbox was given folders inside this one. Forgetting the folder takes that back now.'
                ) : view.forget.grant === 'none' ? (
                  'Fieldbook’s sandbox has not been given this folder: no session has run in it, or it was forgotten.'
                ) : (
                  'Fieldbook’s record of what its sandbox was given could not be read here. Where a session has run in this folder, its sandbox may write in it; forgetting the folder takes that back.'
                )}
              </span>{' '}
              {view.forget.grant === 'none' ? null : (
                <button type="button" className="secondary" aria-disabled={view.forget.working} onClick={() => (view.forget?.working === true ? undefined : send({ type: 'action', action: 'forgetFolder' }))}>
                  {view.forget.working ? 'Forgetting…' : 'Forget this folder'}
                </button>
              )}
            </dd>
          </div>
        ) : null}
        <div className="privacy-line checked">
          <dt>Last checked</dt>
          <dd>
            <span role="status" aria-live="polite">
              {view.checking ? 'checking now…' : view.checkedAt === undefined ? 'not yet' : checkedWhen(view.checkedAt, Date.now())}
            </span>{' '}
            {/* Not disabled while it checks (the focus would be lost from it): it asks nothing more meanwhile. */}
            <button type="button" className="secondary" aria-disabled={view.checking} onClick={() => (view.checking ? undefined : send({ type: 'action', action: 'checkPrivacy' }))}>
              Check again
            </button>
          </dd>
        </div>
      </dl>
    </main>
  )
}
