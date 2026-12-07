// What `fieldbook setup --events` tells the program that runs it (the VS Code extension's first run, PLAN §4.3), one
// JSON object a line on stdout, while the words a person reads go to stderr: the step it is at, each line it says,
// the pairing code to show, the fingerprint to compare, what it found, and how it ended. Every text in an event is one
// setup also says to a person, passed through safeText; nothing secret is ever in one (the token, the pairing's poll
// secret). The program decides nothing from words: only from the events' own fields.
import { safeText } from '@fieldbook/shared'
import type { CommandsNetwork } from '@fieldbook/shared'

export type SetupEvent =
  /** A numbered step begins (the same numbers as the exit codes': 1 is 10, 2 is 11, …). */
  | { readonly type: 'step'; readonly step: number; readonly title: string }
  /** A line setup says: marked done, to look at or failed, or a note. */
  | { readonly type: 'line'; readonly mark: 'ok' | 'warn' | 'fail' | 'note'; readonly text: string }
  /** npm is still installing DeepSeek Harness, this many seconds in. */
  | { readonly type: 'installing'; readonly seconds: number }
  /**
   * The code to approve in the Outcrop console, the name the computer asks under, what it asks for, and when the
   * request ends (ms since 1970, by this computer's clock).
   */
  | { readonly type: 'pairing'; readonly host: string; readonly code: string; readonly name: string; readonly wants: readonly string[]; readonly expiresAt: number }
  /** The console approved: the token's name there, and its scopes. The token itself is never in an event. */
  | { readonly type: 'paired'; readonly name: string; readonly scopes: readonly string[] }
  /**
   * The server offers HTTPS with a certificate authority of its own whose fingerprint only the person can confirm (it
   * is not limited to the server, or nothing else vouches for it), and there is no terminal to compare it on: setup
   * stopped. Run again with --ca-sha256 once the person has compared it, or with --http.
   */
  | { readonly type: 'compare'; readonly host: string; readonly sha256: string; readonly limited: boolean }
  /** The server as config.json names it now, and the model it reports. */
  | { readonly type: 'server'; readonly url: string; readonly model: string; readonly context: number }
  /** The server accepts the token: what it is called there, and what it may use, where the server says. */
  | { readonly type: 'token'; readonly name: string | null; readonly scopes: readonly string[] | null }
  /** Windows: setup is about to start its one step as an administrator, for which Windows asks (UAC) (`asking`); it made the sandbox's accounts, which stay whatever follows (`done`). */
  | { readonly type: 'administrator'; readonly state: 'asking' | 'done' }
  /**
   * What the sandbox can do here (step 1). `again` (Windows): it is not set up for a reason that can change (the
   * administrator's prompt answered no or not in time, a step that failed), so running setup again may set it up.
   */
  | { readonly type: 'sandbox'; readonly ok: boolean; readonly headline: string; readonly again?: true }
  /** "Commands and the network" as config.json has it now, and the person's own choice, where they made one. */
  | { readonly type: 'network'; readonly setting: CommandsNetwork; readonly chosen: string | null }
  /** Web search for the agent (config.json's options.webSearch) as written. */
  | { readonly type: 'web'; readonly on: boolean }
  /** The privacy check of dsh's configuration passed. */
  | { readonly type: 'privacy'; readonly ok: true }
  /** The first question: answered in this many seconds, on this preset; or not asked, because a session runs. */
  | { readonly type: 'answered'; readonly seconds: number; readonly preset: string | null }
  | { readonly type: 'question-skipped'; readonly why: 'session-running' }
  /**
   * A step failed: its exit code, what happened, and what to do; for a pairing that ended without a token, which end:
   * not open on the server, rejected in the console, or the request ended (it ran out of time, or the server forgot it);
   * or that another setup runs in this home (exit code 17), or that a session runs in the agent and setup would change
   * what it runs (18).
   */
  | { readonly type: 'failed'; readonly code: number; readonly message: string; readonly fix: readonly string[]; readonly reason?: 'pairing-closed' | 'pairing-rejected' | 'pairing-ended' | 'setup-running' | 'agent-busy' }
  /** Setup ended, with this exit code. */
  | { readonly type: 'done'; readonly code: number }

export type EventSink = (event: SetupEvent) => void

/** No program listens: a person's run of setup. */
export const NO_EVENTS: EventSink = () => undefined

/**
 * A sink that writes each event as one line of JSON. Strings are made safe to show (no character a terminal or a page
 * acts on, no line break) before they go.
 */
export function jsonLines(write: (text: string) => void): EventSink {
  return (event) => {
    write(`${JSON.stringify(event, (_key, value: unknown) => (typeof value === 'string' ? safeText(value) : value))}\n`)
  }
}
