// Keeping secrets out of messages and logs.
//
// dsh prints its sign-in URL with the launch token in it (`dsh web: http://127.0.0.1:<port>/?token=...`), and its
// sign-in cookie is as good as that token; an Outcrop token (`lls_...`) is the person's own key to the server.
// Anything that could carry one of them is passed through redactSecrets before it reaches an error message, a log
// line or a thrown value.
//
// The text can come from a program or a server Fieldbook does not control, so redactSecrets takes time in proportion
// to the text whatever it holds: it reads at most REDACT_LIMIT characters, and no pattern reads a stretch of the text
// more than a bounded number of times.

/** What stands in for a secret. */
export const REDACTED = '<hidden>'

/**
 * The most of a text redactSecrets reads: 1 MiB (1,048,576 characters), as much as the longest line a
 * {@link LineRedactor} keeps. The rest is left out of what it returns, replaced by a note of how many characters
 * that was, so nothing past it is shown, secret or not.
 */
export const REDACT_LIMIT = 1024 * 1024

// Each pattern knows a secret by what comes before it, then takes the secret as one greedy run that nothing follows:
// once that run has its first character the match cannot fail, so it never goes back over it. A run that must be
// followed by something (the cookie's name, before its "=") is bounded, because a name can hold the start of the next
// cookie: unbounded, every "dsh-auth-" in a text made of them was read to the end of the text again, and one line of
// 1 MiB took 90 s. The spaces after "Bearer" cannot hold the next "Bearer", so they are read once.
const PATTERNS: readonly [RegExp, string][] = [
  // dsh's launch token, in a URL or anywhere else.
  [/(token=)[^\s&#"'<>]+/gi, `$1${REDACTED}`],
  // dsh's sign-in cookie: `dsh-auth-<SHA-256 of the address, base64url: 43 characters>=<signed value>`.
  [/(dsh-auth-[A-Za-z0-9_-]{0,64}=)[^;\s"'<>]+/g, `$1${REDACTED}`],
  // A token in an Authorization header.
  [/(Bearer\s+)[^\s"'<>]+/gi, `$1${REDACTED}`],
  // An Outcrop token, wherever it is: they start with "lls_".
  [/\blls_[A-Za-z0-9_-]+/g, REDACTED],
]

/**
 * The text with every launch token, sign-in cookie, bearer token and Outcrop token replaced by {@link REDACTED}.
 *
 * Of a text longer than `max` characters ({@link REDACT_LIMIT} when left out, and never more), only the first `max`
 * are kept, followed by a note of how many more were left out. A secret that the cut goes through keeps the part each
 * pattern knows it by, so the part of it that is kept is still replaced.
 */
export function redactSecrets(text: string, max = REDACT_LIMIT): string {
  const limit = Math.min(max, REDACT_LIMIT)
  let result = text.length > limit ? text.slice(0, limit) : text
  for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement)
  return text.length > limit ? `${result}… [${text.length - limit} more characters left out]` : result
}

/**
 * The end of a text, redacted: at most its last `max` characters (and the note before them), cut before it is
 * redacted, since redactSecrets keeps only the start of a text longer than REDACT_LIMIT. The cut never leaves part of a
 * secret without what it is known by: what is kept starts at the start of a line, the line the cut goes through left
 * out, and the next one too while the text before ends with "Bearer" (the one pattern whose secret may follow on the
 * next line). A text no longer than `max` is redacted whole; one whose last `max` characters hold no line break
 * keeps nothing but the note.
 */
export function redactedTail(text: string, max: number): string {
  if (text.length <= max) return redactSecrets(text)
  // The first line break at or after the character before the last `max`: what follows it starts a line.
  let lineBreak = text.indexOf('\n', text.length - max - 1)
  let start: number
  for (;;) {
    if (lineBreak === -1 || lineBreak >= text.length - 1) return `[${text.length} characters left out]`
    start = lineBreak + 1
    if (!/bearer\s*$/i.test(text.slice(Math.max(0, start - 64), start))) break
    lineBreak = text.indexOf('\n', start)
  }
  return `[${start} characters left out]\n${redactSecrets(text.slice(start))}`
}

/**
 * Redacts a stream of text line by line, so that a secret split across two chunks is still caught whole.
 *
 * Complete lines come out at once; the rest of a line waits for its end. A line longer than `maxLineLength` is left
 * out, with a note in its place: cutting it anywhere could cut a secret in two, and then neither half would be
 * recognised. `maxLineLength` is at most {@link REDACT_LIMIT}, and that when left out.
 */
export class LineRedactor {
  #pending = ''
  #dropping = false
  readonly #maxLineLength: number

  constructor(maxLineLength = REDACT_LIMIT) {
    this.#maxLineLength = Math.min(maxLineLength, REDACT_LIMIT)
  }

  /** @returns the redacted text that is ready, possibly empty. Lines keep their line breaks. */
  push(chunk: string): string {
    let ready = ''
    let rest = chunk
    for (;;) {
      const lineBreak = rest.indexOf('\n')
      if (lineBreak === -1) break
      const line = this.#pending + rest.slice(0, lineBreak)
      rest = rest.slice(lineBreak + 1)
      this.#pending = ''
      if (this.#dropping) {
        this.#dropping = false
        continue
      }
      ready += line.length > this.#maxLineLength ? this.#leftOut() : `${redactSecrets(line)}\n`
    }
    if (this.#dropping) return ready
    this.#pending += rest
    if (this.#pending.length > this.#maxLineLength) {
      this.#pending = ''
      this.#dropping = true
      ready += this.#leftOut()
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

  #leftOut(): string {
    return `[a line longer than ${this.#maxLineLength} characters was left out]\n`
  }
}
