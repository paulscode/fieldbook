// run/agent.log: dsh's output and the supervisor's own notes, with every token redacted, and every value it is told
// to hide (the secret dsh signs its sign-in cookies with), capped in size.
import { closeSync, renameSync, statSync, writeSync } from 'node:fs'
import { openOwnFileSync } from '../own-folders.ts'
import { LineRedactor, REDACTED, redactSecrets } from '../redact.ts'

/** The shortest value {@link AgentLog.hide} takes: hiding a shorter one could blank out ordinary words. */
const SHORTEST_HIDDEN = 16

export interface AgentLogOptions {
  /** The log is moved to `<file>.1` (replacing the one before) when it would grow past this. 5 MB when left out. */
  readonly maxBytes?: number
  /** Also hand each line to this, for a supervisor run in a terminal. */
  readonly echo?: ((line: string) => void) | undefined
}

/**
 * Appends lines to the log. Writes are synchronous: the supervisor writes little, and its notes keep their order
 * with dsh's output. A write that fails (a full disk) is dropped rather than stop the agent.
 */
export class AgentLog {
  readonly file: string
  readonly #maxBytes: number
  readonly #echo: ((line: string) => void) | undefined
  readonly #dsh = new LineRedactor()
  /** Values never written: {@link hide}. */
  readonly #hidden = new Set<string>()
  /** The newest of dsh's output, redacted, for the checks that read it. */
  #tail = ''
  #size: number

  constructor(file: string, options: AgentLogOptions = {}) {
    this.file = file
    this.#maxBytes = options.maxBytes ?? 5 * 1024 * 1024
    this.#echo = options.echo
    try {
      this.#size = statSync(file).size
    } catch {
      this.#size = 0
    }
  }

  /**
   * Never write this value: from now on, wherever it is in dsh's output or in a note, {@link REDACTED} is written
   * instead, and the tail has it so too. For a secret known only by its value, such as the one dsh signs its sign-in
   * cookies with. A value of fewer than 16 characters, or with a line break in it, is not taken: dsh's output is
   * looked at a whole line at a time.
   */
  hide(value: string): void {
    if (value.length >= SHORTEST_HIDDEN && !value.includes('\n')) this.#hidden.add(value)
  }

  /** A note of the supervisor's own. */
  note(message: string): void {
    this.#write(`${new Date().toISOString()} supervisor: ${this.#withoutHidden(redactSecrets(message))}\n`)
  }

  /** Output of dsh, in chunks as they come; written a whole line at a time once redacted. */
  dshOutput(chunk: string): void {
    this.#writeDsh(this.#dsh.push(chunk))
  }

  /** Write what is left of dsh's last line. */
  flushDsh(): void {
    const rest = this.#dsh.flush()
    if (rest !== '') this.#writeDsh(`${rest}\n`)
  }

  /** dsh's output since the last {@link clearTail}, redacted (the last 64 KB of it). */
  get tail(): string {
    return this.#tail
  }

  clearTail(): void {
    this.#tail = ''
  }

  /** The text with every hidden value in it replaced. */
  #withoutHidden(text: string): string {
    let result = text
    for (const value of this.#hidden) result = result.replaceAll(value, REDACTED)
    return result
  }

  /** Whole lines of dsh's, already redacted of tokens. */
  #writeDsh(redacted: string): void {
    const lines = this.#withoutHidden(redacted)
    if (lines === '') return
    this.#tail = (this.#tail + lines).slice(-64 * 1024)
    const stamp = new Date().toISOString()
    this.#write(
      lines
        .split('\n')
        .slice(0, -1)
        .map((line) => `${stamp} dsh: ${line}\n`)
        .join(''),
    )
  }

  #write(text: string): void {
    const bytes = Buffer.byteLength(text)
    try {
      if (this.#size > 0 && this.#size + bytes > this.#maxBytes) {
        renameSync(this.file, `${this.file}.1`)
        this.#size = 0
      }
      // Not through a link at its name, nor into a file that is not a plain one of this user's (own-folders.ts).
      const fd = openOwnFileSync(this.file, 'append')
      try {
        writeSync(fd, text)
      } finally {
        closeSync(fd)
      }
      this.#size += bytes
    } catch {
      // The log is a convenience; the agent keeps running without it.
    }
    if (this.#echo !== undefined) for (const line of text.split('\n').slice(0, -1)) this.#echo(line)
  }
}
