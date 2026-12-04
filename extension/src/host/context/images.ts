// Pictures (PLAN §4.7): pasted or dropped into the message box, or chosen in VS Code's own file dialog. The page has
// no files of its own: what it sends is what the person pasted or dropped. The host takes only a picture in one of the
// four kinds the model reads (PNG, JPEG, WebP, GIF), known by its first bytes rather than by what it says it is, and
// not larger than MAX_IMAGE_BYTES; dsh checks it again, makes it at most 2048 pixels a side, and stores it.
import { showControls } from '../../shared/text.ts'

/** The largest picture taken, in bytes. dsh takes up to 50 MiB, and sends at most about 1 MiB of each to the server. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024

/** The most pictures waiting to go with one message. */
export const MAX_IMAGES = 8

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** The picture's kind, from its first bytes; `undefined` when it is none of the four. */
export function imageType(bytes: Uint8Array): ImageType | undefined {
  const starts = (...values: number[]): boolean => values.every((value, index) => bytes[index] === value)
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return undefined
}

/** A picture as the host keeps it until the message goes: its bytes in base64, as dsh takes them. */
export interface Picture {
  readonly name: string
  readonly mediaType: ImageType
  readonly data: string
  readonly bytes: number
}

/**
 * A picture the host takes, or why not.
 * @param name - its file name, as given: only its last part is kept, its hidden characters named.
 */
export function takePicture(name: string, bytes: Uint8Array): Picture | { readonly refused: string } {
  if (bytes.length === 0) return { refused: 'The picture is empty.' }
  if (bytes.length > MAX_IMAGE_BYTES) return { refused: `The picture is ${megabytes(bytes.length)}; Fieldbook takes pictures up to ${megabytes(MAX_IMAGE_BYTES)}.` }
  const mediaType = imageType(bytes)
  if (mediaType === undefined) return { refused: 'That is not a PNG, JPEG, WebP or GIF picture, which are what the model reads.' }
  return { name: pictureName(name, mediaType), mediaType, data: Buffer.from(bytes).toString('base64'), bytes: bytes.length }
}

/** A picture's name: its last part, at most 80 characters, hidden characters named; one of its kind's when it has none. */
export function pictureName(name: string, mediaType: ImageType): string {
  const last = (name.split(/[\\/]/).pop() ?? '').replace(/\s+/g, ' ').trim()
  const shown = showControls(last.length > 80 ? `${last.slice(0, 79)}…` : last)
  return shown === '' ? `pasted.${mediaType.slice('image/'.length).replace('jpeg', 'jpg')}` : shown
}

/** A picture's size in words: "1.2 MB", "340 KB". */
export function megabytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}
