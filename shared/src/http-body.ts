// Reading the body of an HTTP answer up to a size. A server can send more than fits in memory, or a small compressed
// body that grows past it once fetch has undone the compression: what is bounded here is the body as fetch hands it
// over, after decompression.

/** An answer's body was larger than the reader takes. */
export class BodyTooLarge extends Error {
  override name = 'BodyTooLarge'
  /** The most the reader took, in bytes. */
  readonly limit: number

  constructor(limit: number) {
    super(`The answer is larger than ${sizeText(limit)}.`)
    this.limit = limit
  }
}

/**
 * The body of `response` as text, decoded as `response.text()` decodes it (UTF-8), but read only up to `maxBytes`.
 * The bytes are counted as fetch hands them over, after it has undone any Content-Encoding, so a body is bounded by
 * its size in memory, not by its size on the wire.
 * @throws BodyTooLarge once the body passes `maxBytes`; the rest is not read, and the transfer is stopped. A failure
 * while reading (the request's signal, a broken connection) is thrown as it is.
 */
export async function readBody(response: { readonly body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw new BodyTooLarge(maxBytes)
      chunks.push(value)
    }
  } catch (error) {
    // Stops the transfer, and the decompression with it.
    await reader.cancel().catch(() => undefined)
    throw error
  }
  return new TextDecoder().decode(Buffer.concat(chunks, size))
}

/** A size for a message: `64 KiB`, `32 MiB`, `100 bytes`. */
export function sizeText(bytes: number): string {
  const mib = 1024 * 1024
  if (bytes >= mib && bytes % mib === 0) return `${bytes / mib} MiB`
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`
  return `${bytes} bytes`
}
