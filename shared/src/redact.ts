// Keeping secrets out of messages and logs.
//
// dsh prints its sign-in URL with the launch token in it (`dsh web: http://127.0.0.1:<port>/?token=...`), and its
// sign-in cookie is as good as that token; an Outcrop token (`lls_...`) is the person's own key to the server.
// Anything that could carry one of them is passed through redactSecrets before it reaches an error message, a log
// line or a thrown value.

/** What stands in for a secret. */
export const REDACTED = '<hidden>'

const PATTERNS: readonly [RegExp, string][] = [
  // dsh's launch token, in a URL or anywhere else.
  [/(token=)[^\s&#"'<>]+/gi, `$1${REDACTED}`],
  // dsh's sign-in cookie: `dsh-auth-<hash of the address>=<signed value>`.
  [/(dsh-auth-[A-Za-z0-9_-]*=)[^;\s"'<>]+/g, `$1${REDACTED}`],
  // A token in an Authorization header.
  [/(Bearer\s+)[^\s"'<>]+/gi, `$1${REDACTED}`],
  // An Outcrop token, wherever it is: they start with "lls_".
  [/\blls_[A-Za-z0-9_-]+/g, REDACTED],
]

/** The text with every launch token, sign-in cookie, bearer token and Outcrop token replaced by {@link REDACTED}. */
export function redactSecrets(text: string): string {
  let result = text
  for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement)
  return result
}

/**
 * Redacts a stream of text line by line, so that a secret split across two chunks is still caught whole.
 *
 * Complete lines come out at once; the rest of a line waits for its end. A line that grows past `maxLineLength`
 * without ending is left out, with a note in its place: cutting it anywhere could cut a secret in two, and then
 * neither half would be recognised.
 */
export class LineRedactor {
  #pending = ''
  #dropping = false
  readonly #maxLineLength: number

  constructor(maxLineLength = 1024 * 1024) {
    this.#maxLineLength = maxLineLength
  }

  /** @returns the redacted text that is ready, possibly empty. Lines keep their line breaks. */
  push(chunk: string): string {
    let ready = ''
    let rest = chunk
    for (;;) {
      const lineBreak = rest.indexOf('\n')
      if (lineBreak === -1) break
      const line = this.#pending + rest.slice(0, lineBreak + 1)
      rest = rest.slice(lineBreak + 1)
      this.#pending = ''
      if (this.#dropping) {
        this.#dropping = false
        continue
      }
      ready += redactSecrets(line)
    }
    if (this.#dropping) return ready
    this.#pending += rest
    if (this.#pending.length > this.#maxLineLength) {
      this.#pending = ''
      this.#dropping = true
      ready += `[a line longer than ${this.#maxLineLength} characters was left out]\n`
    }
    return ready
  }

  /** @returns whatever is still waiting, redacted; the redactor is then empty. */
  flush(): string {
    const rest = this.#dropping ? '' : redactSecrets(this.#pending)
    this.#pending = ''
    this.#dropping = false
    return rest
  }
}
