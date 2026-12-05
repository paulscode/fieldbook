// A command's log file (setup.log, in the state folder): what it printed and what it ran, each run after the last,
// with the token and anything that looks like a secret (the agent's sign-in URL, a bearer token) taken out.
import { closeSync, fchmodSync, writeSync } from 'node:fs'
import { redacted } from './report.ts'
import type { LogSink } from './report.ts'
import { openOwnFileSync } from '@fieldbook/shared'

export class FileLog implements LogSink {
  #fd: number | undefined
  readonly #secrets: string[] = []

  private constructor(fd: number) {
    this.#fd = fd
  }

  /** Open the log for appending: the file mode 0600, its folder 0700 when made here. */
  static open(file: string): FileLog {
    // Not through a link at its name, nor into a file that is not a plain one of this user's (own-folders.ts).
    const fd = openOwnFileSync(file, 'append')
    // The mode given to open() is narrowed by the umask, and an older file keeps its own: this makes it exact.
    fchmodSync(fd, 0o600)
    return new FileLog(fd)
  }

  /** A value never to write, wherever it appears: the token, once it is known. */
  addSecret(secret: string): void {
    if (secret !== '' && !this.#secrets.includes(secret)) this.#secrets.push(secret)
  }

  line(text: string): void {
    if (this.#fd === undefined) return
    try {
      writeSync(this.#fd, `${redacted(text, this.#secrets)}\n`)
    } catch {
      // A log that cannot be written (a full disk) must not stop the command: it stops logging.
      this.close()
    }
  }

  close(): void {
    if (this.#fd === undefined) return
    try {
      closeSync(this.#fd)
    } finally {
      this.#fd = undefined
    }
  }
}
