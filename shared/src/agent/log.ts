// run/agent.log: dsh's output and the supervisor's own notes, with every token redacted, capped in size.
import { appendFileSync, renameSync, statSync } from 'node:fs'
import { LineRedactor, redactSecrets } from '../redact.ts'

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

  /** A note of the supervisor's own. */
  note(message: string): void {
    this.#write(`${new Date().toISOString()} supervisor: ${redactSecrets(message)}\n`)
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

  #writeDsh(lines: string): void {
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
      appendFileSync(this.file, text, { mode: 0o600 })
      this.#size += bytes
    } catch {
      // The log is a convenience; the agent keeps running without it.
    }
    if (this.#echo !== undefined) for (const line of text.split('\n').slice(0, -1)) this.#echo(line)
  }
}
