// The first run (PLAN §4.3): the panel is the setup guide. It shows the steps still needed (install the agent, connect
// the server, check), each with where it stands, then how it works here. Everything it says comes from the host: the
// code and the name to approve come from the pairing the host's setup asked for. The page keeps nothing secret: the
// token typed into the hidden field is read from the field when it is sent, sent to the host, and the field emptied;
// it is never in the page's state.
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { Intent } from '../shared/bridge.ts'
import type { CheckLine, FirstRunStepState, FirstRunView, NetworkChoice, SetupProblem } from '../shared/model.ts'
import { actionIntent } from './status.tsx'

/** "Commands and the network", as setup offers it, with its default first. */
export const NETWORK_CHOICES: readonly { readonly value: NetworkChoice; readonly label: string; readonly about: string }[] = [
  { value: 'per-site', label: 'Ask per site (recommended)', about: "Commands reach the network only through Fieldbook's proxy, which asks you the first time a session reaches each site." },
  { value: 'every-site', label: 'Every site', about: 'Commands reach every site on the internet without asking. Choosing it is confirmed in VS Code’s own dialog.' },
  { value: 'ask', label: 'Off', about: 'Commands have no network: one that needs it asks to run outside the sandbox.' },
]

const MARKS: Readonly<Record<FirstRunStepState, string>> = { todo: '', running: '…', done: '✓', failed: '✕' }
const STATE_WORDS: Readonly<Record<FirstRunStepState, string>> = { todo: 'to do', running: 'in progress', done: 'done', failed: 'failed' }
const LINE_MARKS: Readonly<Record<CheckLine['mark'], string>> = { ok: '✓', warn: '!', fail: '✕' }
const LINE_WORDS: Readonly<Record<CheckLine['mark'], string>> = { ok: 'Done:', warn: 'Worth a look:', fail: 'Failed:' }

/** The clock, each second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** "9:41", minutes and seconds. */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function FirstRun({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const installed = view.install.state === 'done'
  return (
    <main className="panel first-run">
      <header className="first-run-head">
        <h1>Welcome to Fieldbook</h1>
        <p className="muted">A coding agent in this side bar, answered by your own Outcrop server.</p>
      </header>
      {view.leave !== undefined && !view.ready ? (
        <div className="first-run-leave">
          <p className="muted">Nothing changes until another server is connected below.</p>
          <div className="actions">
            <button type="button" className="secondary" onClick={() => send({ type: 'setupLeave' })}>
              {view.leave === '' ? 'Keep the server Fieldbook uses' : <>Keep using <bdi>{view.leave}</bdi></>}
            </button>
          </div>
        </div>
      ) : null}
      <ol className="steps">
        <Step number={1} title="Install the agent" state={view.install.state}>
          <InstallStep view={view} send={send} />
        </Step>
        <Step number={2} title="Connect your server" state={view.connect.state} disabled={!installed}>
          <ConnectStep view={view} send={send} />
        </Step>
        <Step number={3} title="Check" state={view.check.state} disabled={view.connect.state !== 'done' && view.check.state === 'todo'}>
          <CheckStep view={view} send={send} />
        </Step>
      </ol>
      {view.ready ? <HowItWorks works={view.works} send={send} /> : null}
      <FirstRunAnnouncer view={view} />
    </main>
  )
}

function Step({ number, title, state, disabled = false, children }: { number: number; title: string; state: FirstRunStepState; disabled?: boolean; children: ReactNode }) {
  return (
    <li className={`step step-${state}${disabled ? ' step-later' : ''}`} aria-current={state === 'running' ? 'step' : undefined}>
      <h2 className="step-title">
        <span className="step-number" aria-hidden="true">
          {MARKS[state] === '' ? number : MARKS[state]}
        </span>
        <span>
          {title}
          <span className="visually-hidden">{`, step ${number} of 3, ${STATE_WORDS[state]}`}</span>
        </span>
      </h2>
      <div className="step-body">{children}</div>
    </li>
  )
}

function Problem({ problem, send, children }: { problem: SetupProblem; send: (intent: Intent) => void; children?: ReactNode }) {
  return (
    <div className="setup-problem" role="alert">
      <p>{problem.text}</p>
      {problem.fix.length > 0 ? (
        <ul className="setup-fix">
          {problem.fix.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
      <div className="actions">
        {children}
        {problem.actions.map((action) => (
          <button key={action.id} type="button" className="secondary" onClick={() => send(actionIntent(action))}>
            {action.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function InstallStep({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const install = view.install
  const now = useNow(install.state === 'running')
  if (install.state === 'done') {
    const installed = <p className="muted">{install.already ? 'Installed already: Fieldbook’s setup has been run on this computer.' : 'Installed.'}</p>
    // Installed without Fieldbook's sandbox (Windows): why, and Set up the sandbox where that can change; and how a run
    // after the install (Set up the sandbox) ended, where it did not end well.
    if (install.sandbox === undefined && install.problem === undefined) return installed
    return (
      <>
        {installed}
        {install.problem !== undefined ? <Problem problem={install.problem} send={send} /> : null}
        {install.sandbox !== undefined ? <Problem problem={install.sandbox} send={send} /> : null}
      </>
    )
  }
  const where = install.where
  const about = (
    <p className="muted">
      DeepSeek Harness, an open-source coding agent, is installed into <bdi>{where.data}</bdi>. Fieldbook’s settings go in <bdi>{where.config}</bdi> and a <code>fieldbook</code> command at{' '}
      <bdi>{where.command}</bdi>. Nothing else is touched. DeepSeek Harness takes {where.size}.
    </p>
  )
  if (install.state === 'running') {
    const progress = install.progress
    return (
      <>
        {about}
        {progress !== undefined ? <progress className="setup-progress" value={progress.done} max={progress.total} aria-label="How far the install is" /> : null}
        <p>
          {install.doing ?? 'Installing'}
          {install.since !== undefined ? <span className="muted"> · {clock(now - install.since)}</span> : null}
        </p>
        <div className="actions">
          <button type="button" className="secondary" onClick={() => send({ type: 'setupCancel' })}>
            Cancel
          </button>
          <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'showSetupDetails' })}>
            Show details
          </button>
        </div>
      </>
    )
  }
  if (install.state === 'failed' && install.problem !== undefined) {
    return (
      <>
        {about}
        <Problem problem={install.problem} send={send}>
          <button type="button" onClick={() => send({ type: 'setupRetry', step: 'install' })}>
            Try again
          </button>
        </Problem>
      </>
    )
  }
  return (
    <>
      {about}
      {install.problem !== undefined ? <p className="muted">{install.problem.text}</p> : null}
      <div className="actions">
        <button type="button" onClick={() => send({ type: 'setupInstall' })}>
          Install
        </button>
      </div>
    </>
  )
}

function ConnectStep({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const connect = view.connect
  if (view.install.state !== 'done') return <p className="muted">Once the agent is installed: your Outcrop server’s name, and how Fieldbook connects to it.</p>
  if (connect.state === 'done') return <p className="muted">Connected to {connect.server === undefined ? 'your server' : <bdi>{new URL(connect.server).hostname}</bdi>}.</p>
  if (connect.state === 'running' && connect.pairing !== undefined) return <Pairing view={view} send={send} />
  if (connect.state === 'running') {
    return (
      <>
        <p>{connect.doing ?? 'Connecting'}</p>
        <div className="actions">
          <button type="button" className="secondary" onClick={() => send({ type: 'setupCancel' })}>
            Cancel
          </button>
          <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'showSetupDetails' })}>
            Show details
          </button>
        </div>
      </>
    )
  }
  if (connect.how === 'paste') return <PasteToken view={view} send={send} />
  return <ConnectForm view={view} send={send} />
}

function ConnectForm({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const connect = view.connect
  const [server, setServer] = useState(connect.server === undefined ? '' : new URL(connect.server).host)
  const [network, setNetwork] = useState<NetworkChoice>(connect.network)
  const [webSearch, setWebSearch] = useState(connect.webSearch)
  const [allowSwitch, setAllowSwitch] = useState(connect.allowSwitch === true)
  const submit = (): void => {
    if (server.trim() === '') return
    send({ type: 'setupConnect', server: server.trim(), network, webSearch, ...(allowSwitch ? { allowSwitch } : {}) })
  }
  // No <form>: the page has none, so nothing can navigate it. Enter in the field connects, as a form's would.
  return (
    <div className="connect-form" role="group" aria-label="Connect your server">
      {connect.state === 'failed' && connect.problem !== undefined ? (
        <Problem problem={connect.problem} send={send}>
          {connect.server !== undefined ? (
            <button type="button" onClick={() => send({ type: 'setupRetry', step: 'connect' })}>
              Try again
            </button>
          ) : null}
        </Problem>
      ) : connect.problem !== undefined ? (
        <p className="muted">{connect.problem.text}</p>
      ) : null}
      <label className="field">
        <span>Its name or address</span>
        <input type="text" value={server} onChange={(event) => setServer(event.target.value)} onKeyDown={(event) => onEnter(event, submit)} placeholder="YOUR-SERVER.local" spellCheck={false} autoComplete="off" aria-describedby="server-about pairing-about" />
      </label>
      <p id="server-about" className="muted">
        The name in the address of its Outcrop console.
      </p>
      <p id="pairing-about" className="muted">
        First open pairing there: Connect → Pair a device (or the Fieldbook tile) → Open pairing.
      </p>
      <fieldset className="choices">
        <legend>Commands and the network</legend>
        {NETWORK_CHOICES.map((choice) => (
          <label key={choice.value} className="choice">
            <input type="radio" name="network" value={choice.value} checked={network === choice.value} onChange={() => setNetwork(choice.value)} />
            <span>
              {choice.label}
              <span className="muted choice-about"> {choice.about}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="choice">
        <input type="checkbox" checked={webSearch} onChange={(event) => setWebSearch(event.target.checked)} />
        <span>
          Web search
          <span className="muted choice-about"> Off unless you turn it on. On, your server’s web tools can be turned on folder by folder; pairing asks for them too. Choosing it is confirmed in VS Code’s own dialog.</span>
        </span>
      </label>
      <label className="choice">
        <input type="checkbox" checked={allowSwitch} onChange={(event) => setAllowSwitch(event.target.checked)} />
        <span>
          Allow this computer to switch the server’s model
          <span className="muted choice-about"> Off unless you turn it on. On, pairing asks the server that this computer may switch its model, for everyone using it, from the server menu; the console’s approver can leave that out, and the server’s owner must allow apps to switch.</span>
        </span>
      </label>
      <div className="actions">
        <button type="button" disabled={server.trim() === ''} onClick={submit}>
          Connect
        </button>
      </div>
    </div>
  )
}

/** Enter in a field does what its step's button does. */
function onEnter(event: KeyboardEvent<HTMLInputElement>, then: () => void): void {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
  event.preventDefault()
  then()
}

function Pairing({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const pairing = view.connect.pairing
  const now = useNow(pairing !== undefined)
  if (pairing === undefined) return null
  const left = pairing.expiresAt - now
  return (
    <div className="pairing">
      <p>Approve this computer in your Outcrop console</p>
      <dl className="pairing-facts">
        <div>
          <dt>Code</dt>
          <dd>
            <code className="pairing-code">{pairing.code}</code>
          </dd>
        </div>
        <div>
          <dt>Name</dt>
          <dd>
            <bdi>{pairing.name}</bdi>
          </dd>
        </div>
      </dl>
      <p className="muted">
        In the console, on Connect → Pair a device (or the Fieldbook tile), click Approve…, then type the code’s last four characters. It asks to use {pairing.web ? 'the model and the web tools' : 'the model'}{pairing.switch === true ? ', and to switch the server’s model' : ''}.
      </p>
      <p>{left > 0 ? <>Waiting for approval… {clock(left)} left</> : 'The request has ended: it was not approved in time.'}</p>
      <p className="muted">“Open the server’s page” opens the server’s own address, which may be its console.</p>
      <div className="actions">
        <button type="button" onClick={() => send({ type: 'action', action: 'openConsole' })}>
          Open the server’s page
        </button>
        <button type="button" className="secondary" onClick={() => send({ type: 'setupCancel' })}>
          Cancel
        </button>
      </div>
      <p>
        <button type="button" className="link" onClick={() => send({ type: 'setupPaste' })}>
          Paste a token instead
        </button>
      </p>
    </div>
  )
}

function PasteToken({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const field = useRef<HTMLInputElement>(null)
  const [empty, setEmpty] = useState(true)
  const connect = view.connect
  const submit = (): void => {
    const input = field.current
    if (input === null || input.value.trim() === '') return
    // Read from the field, sent, and the field emptied: the page keeps no copy.
    send({ type: 'setupToken', token: input.value.trim() })
    input.value = ''
    setEmpty(true)
  }
  return (
    <div className="connect-form" role="group" aria-label="Paste a token">
      {connect.problem !== undefined ? <p className="muted">{connect.problem.text}</p> : null}
      <p>
        Paste a token made in {connect.server === undefined ? 'your' : <bdi>{new URL(connect.server).hostname}</bdi>}’s Outcrop console, on its Connect page{' '}
        <button type="button" className="link" onClick={() => send({ type: 'action', action: 'openConsole' })}>
          (open the server’s page, which may be its console)
        </button>
        .
      </p>
      <label className="field">
        <span>Token</span>
        <input ref={field} type="password" autoComplete="off" spellCheck={false} aria-describedby="token-about" onChange={(event) => setEmpty(event.target.value.trim() === '')} onKeyDown={(event) => onEnter(event, submit)} />
      </label>
      <p id="token-about" className="muted">
        It is not shown, and goes only to this computer’s credentials file, readable by you alone.
      </p>
      <div className="actions">
        <button type="button" disabled={empty} onClick={submit}>
          Connect
        </button>
        <button type="button" className="secondary" onClick={() => send({ type: 'setupChange' })}>
          Back
        </button>
      </div>
    </div>
  )
}

function CheckStep({ view, send }: { view: FirstRunView; send: (intent: Intent) => void }) {
  const check = view.check
  if (check.state === 'todo') return <p className="muted">Once connected: what works, in plain words.</p>
  return (
    <>
      <ul className="check-lines">
        {check.lines.map((line, index) => (
          <li key={index} className={`check-line ${line.mark}`}>
            <span className="tone-mark" aria-hidden="true">
              {LINE_MARKS[line.mark]}
            </span>
            <span className="visually-hidden">{LINE_WORDS[line.mark]} </span>
            {line.text}
          </li>
        ))}
      </ul>
      {check.state === 'running' ? (
        <>
          <p className="muted">Checking…</p>
          <div className="actions">
            <button type="button" className="secondary" onClick={() => send({ type: 'setupCancel' })}>
              Cancel
            </button>
            <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'showSetupDetails' })}>
              Show details
            </button>
          </div>
        </>
      ) : null}
      {check.state === 'failed' ? (
        <div className="actions">
          <button type="button" onClick={() => send({ type: 'setupRetry', step: 'connect' })}>
            Try again
          </button>
          <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'runDoctor' })}>
            Run doctor
          </button>
          <button type="button" className="secondary" onClick={() => send({ type: 'action', action: 'showSetupDetails' })}>
            Show details
          </button>
        </div>
      ) : null}
    </>
  )
}

/** The one screen on how it works here, because it differs from Claude Code (PLAN §4.3). */
export function howItWorks(works: FirstRunView['works']): string {
  if (works !== undefined && !works.sandbox) {
    return "Fieldbook works inside DeepSeek Harness's own sandbox here, because this system's stronger one cannot start. It can read your files and run commands. It can change files only in this folder; to change anything outside it, it has to ask you first. Its commands can use the network without asking, reach your desktop session and read Fieldbook's token: fieldbook doctor says how to change that. What a turn changed can be undone."
  }
  const network =
    works?.network === 'every-site'
      ? 'Its commands reach every site on the internet without asking, as you chose; hosts on your own network are asked about.'
      : works?.network === 'ask'
        ? 'Its commands have no network: one that needs it asks you first, to run outside the sandbox.'
        : works?.network === 'allow'
          ? 'Its commands can use the network without asking.'
          : 'Its commands ask you before they reach each new site on the network.'
  return `Fieldbook works inside a sandbox. It can read your files and run commands. It can change files only in this folder; to change anything outside it, it has to ask you first. ${network} What a turn changed can be undone.`
}

function HowItWorks({ works, send }: { works: FirstRunView['works']; send: (intent: Intent) => void }) {
  return (
    <section className="how-it-works" aria-labelledby="how-it-works">
      <h2 id="how-it-works">How it works here</h2>
      <p>{howItWorks(works)}</p>
      <p className="muted">
        The sandbox does not hide files from reading, and what the agent writes in the project can be run later by other programs. DeepSeek Harness describes its sandbox as not security-audited: use Fieldbook for
        your own projects, and for code you would run yourself. “Privacy”, in the panel’s menu, says what this computer is configured to do.
      </p>
      <div className="actions">
        <button type="button" onClick={() => send({ type: 'setupFinish' })}>
          Start
        </button>
      </div>
    </section>
  )
}

/**
 * Said once each: every step's state when the first run is drawn, then only what changed (a step's state, the code to
 * approve as it comes, everything set up), not the steps that did not. The countdown is not read out.
 */
function FirstRunAnnouncer({ view }: { view: FirstRunView }) {
  const parts = [
    `Install the agent: ${STATE_WORDS[view.install.state]}.`,
    `Connect your server: ${STATE_WORDS[view.connect.state]}.`,
    view.connect.pairing === undefined ? '' : `Approve this computer in your Outcrop console. Code ${view.connect.pairing.code.split('').join(' ')}.`,
    `Check: ${STATE_WORDS[view.check.state]}.`,
    view.ready ? 'Everything is set up.' : '',
  ]
  const key = parts.join('\u0000')
  const [said, setSaid] = useState({ text: '', count: 0 })
  const last = useRef<readonly string[] | undefined>(undefined)
  const now = useRef(parts)
  now.current = parts
  useEffect(() => {
    const before = last.current
    const after = now.current
    last.current = after
    const changed = after.filter((part, index) => part !== '' && (before === undefined || before[index] !== part))
    if (changed.length > 0) setSaid((was) => ({ text: changed.join(' '), count: was.count + 1 }))
  }, [key])
  return (
    <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
      {said.text === '' ? null : <span key={said.count}>{said.text}</span>}
    </div>
  )
}
