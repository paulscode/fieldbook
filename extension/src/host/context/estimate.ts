// What a chip costs (PLAN §4.7): about how many tokens it adds to the message, and how long the server takes to read
// them. "About" is honest: the model's own count is the server's, after the message is sent; here a token is counted
// as 3.5 characters, which is near what this model's tokenizer makes of code and English (and over, rather than
// under, for most of it).

/** Characters to a token, for an estimate. */
export const CHARS_PER_TOKEN = 3.5

/**
 * The largest file put in the message itself, in tokens (about 21,000 characters). A larger one is named, and the
 * model reads the parts it needs with its own tools.
 */
export const INLINE_TOKENS = 6000

/** The largest file looked at for putting inline: anything larger is named without being read. */
export const INLINE_BYTES = Math.ceil(INLINE_TOKENS * CHARS_PER_TOKEN)

/** From this many tokens on, the message box says what the whole message adds (PLAN §4.7). */
export const LARGE_MESSAGE_TOKENS = 4000

/** About how many tokens a text is. */
export function tokensOf(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

/** About how many tokens a file of this many bytes is. */
export function tokensOfBytes(bytes: number): number {
  return Math.ceil(bytes / CHARS_PER_TOKEN)
}

/** 1,900; 12,400: tokens rounded as an estimate deserves. */
export function roundTokens(tokens: number): string {
  const rounded = tokens < 100 ? Math.max(1, Math.round(tokens / 10) * 10) : tokens < 10_000 ? Math.round(tokens / 100) * 100 : Math.round(tokens / 1000) * 1000
  return rounded.toLocaleString('en-US')
}

/** "10 s", "2 min": how long the server takes to read this many tokens; `undefined` without its speed. */
export function readTime(tokens: number, readsPerSecond: number | undefined): string | undefined {
  if (readsPerSecond === undefined || readsPerSecond <= 0) return undefined
  const seconds = Math.max(1, Math.round(tokens / readsPerSecond))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  return minutes === 1 ? '1 min' : `${minutes} min`
}

/** "about 1,900 tokens · 10 s to read", for something put in the message. */
export function inlineCost(tokens: number, readsPerSecond: number | undefined): string {
  const time = readTime(tokens, readsPerSecond)
  return `about ${roundTokens(tokens)} tokens${time === undefined ? '' : ` · ${time} to read`}`
}

/** For a file named and not sent: what it would cost the model to read it all, which it need not do. */
export function namedCost(tokens: number): { readonly text: string; readonly detail: string } {
  return { text: `named, not sent (about ${roundTokens(tokens)} tokens)`, detail: `Too large to put in the message (about ${roundTokens(tokens)} tokens): it is named, and the model reads the parts it needs.` }
}
