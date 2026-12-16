// What setup, doctor, update and uninstall print: numbered steps, and under them one line per finding, marked as done
// (✓), to look at (!) or failed (✗), with what to do on the lines after it. Every line also goes to the command's log,
// when it has one, with secrets taken out. No line carries a character a terminal acts on (safeText): some of what is
// said comes from the server, or from a file.
import { redactSecrets, safeText } from '@fieldbook/shared'
import type { Io } from './context.ts'
import { NO_EVENTS } from './events.ts'
import type { EventSink } from './events.ts'

/** Done, to look at, failed; or `info`: worth knowing, nothing wrong (doctor's note of what still runs, say). */
export type Mark = 'ok' | 'warn' | 'fail' | 'info'

const SYMBOLS: Readonly<Record<Mark, string>> = { ok: '✓', warn: '!', fail: '✗', info: 'i' }

/** ANSI colours for the marks: green, yellow, red, cyan. */
const COLOURS: Readonly<Record<Mark, string>> = { ok: '\u001b[32m', warn: '\u001b[33m', fail: '\u001b[31m', info: '\u001b[36m' }
const RESET = '\u001b[0m'

/** A place that keeps a copy of what is printed: setup.log. */
export interface LogSink {
  line(text: string): void
}

export class Report {
  readonly #io: Io
  readonly #log: LogSink | undefined
  readonly #colour: boolean
  readonly #events: EventSink

  /** @param events - where the steps, marks and notes go as events too (setup --events), besides the words. */
  constructor(io: Io, log?: LogSink, events: EventSink = NO_EVENTS) {
    this.#io = io
    this.#log = log
    this.#colour = io.colour === true
    this.#events = events
  }

  /** A step's heading: "1. This computer", with an empty line before it. */
  step(number: number, title: string): void {
    this.#print(`\n${number}. ${title}`)
    this.#events({ type: 'step', step: number, title })
  }

  /** A line of its own, unmarked: a heading, or the last word. */
  say(text: string): void {
    this.#print(text)
  }

  ok(text: string, ...more: readonly string[]): void {
    this.#marked('ok', text, more)
  }

  warn(text: string, ...more: readonly string[]): void {
    this.#marked('warn', text, more)
  }

  fail(text: string, ...more: readonly string[]): void {
    this.#marked('fail', text, more)
  }

  mark(mark: Mark, text: string, ...more: readonly string[]): void {
    this.#marked(mark, text, more)
  }

  /** Lines that belong to the finding above, indented under its text. */
  more(...lines: readonly string[]): void {
    for (const line of lines.flatMap((entry) => entry.split('\n'))) this.#print(line === '' ? '' : `     ${line}`)
  }

  /** Something done or found on the way, indented like a finding but unmarked. */
  note(text: string): void {
    this.#print(`   ${text}`)
    this.#events({ type: 'line', mark: 'note', text: safeText(text) })
  }

  /** Only to the log: what the person does not need to read, but a report of a problem does. */
  detail(text: string): void {
    for (const line of safeText(text, { newlines: true }).split('\n')) this.#log?.line(`   | ${line}`)
  }

  #marked(mark: Mark, text: string, more: readonly string[]): void {
    const symbol = this.#colour ? `${COLOURS[mark]}${SYMBOLS[mark]}${RESET}` : SYMBOLS[mark]
    const [first = '', ...rest] = safeText(text, { newlines: true }).split('\n')
    this.#io.out(`   ${symbol} ${first}\n`)
    this.#log?.line(`   ${SYMBOLS[mark]} ${first}`)
    this.#events({ type: 'line', mark: mark === 'info' ? 'note' : mark, text: first })
    this.more(...rest, ...more)
  }

  #print(raw: string): void {
    const text = safeText(raw, { newlines: true })
    this.#io.out(`${text}\n`)
    for (const line of text.split('\n')) this.#log?.line(line)
  }
}

/** A log that keeps nothing: for --dry-run, which writes nothing. */
export const NO_LOG: LogSink = { line: () => undefined }

/** A path as the person would type it: `~/...` inside their home folder. */
export function tilde(path: string, env: NodeJS.ProcessEnv): string {
  const home = env['HOME']
  if (home === undefined || home === '' || home === '/') return path
  return path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** Text for a log or a report: the known secrets, and anything that looks like one, taken out. */
export function redacted(text: string, secrets: readonly string[]): string {
  let result = redactSecrets(text)
  for (const secret of secrets) if (secret.length >= 8) result = result.split(secret).join('<hidden>')
  return result
}
