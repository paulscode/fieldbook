// Reading the fields of a server's answer: a value of the expected type, or null. Never a throw. Text from a server is
// data: what reaches a terminal or a log from it never carries a character a terminal acts on (safeText).

/** Control characters, C0 and C1, which a terminal acts on rather than shows (the cursor, the title, the screen). */
// eslint-disable-next-line no-control-regex -- these are the characters to find
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g

/** The same, but for the line break, which text of Fieldbook's own may hold. */
// eslint-disable-next-line no-control-regex -- these are the characters to find
const CONTROLS_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g

/** The marks that change the direction of text: a terminal reorders the text around them. */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * Text as a terminal or a log may be given it: control characters (C0 and C1) left out, but the line break where
 * `newlines` keeps it, and each mark that changes the direction of text written out as `<U+202E>`.
 */
export function safeText(value: string, { newlines = false }: { newlines?: boolean } = {}): string {
  return value.replace(newlines ? CONTROLS_BUT_NEWLINE : CONTROLS, '').replace(BIDI, (char) => `<U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`)
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The object, or an empty one, so that reading its fields gives nulls. */
export function record(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {}
}

/** A text field: made safe to show (safeText), as every text a server sends is. */
export function text(value: unknown): string | null {
  return typeof value === 'string' ? safeText(value) : null
}

export function flag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

/** A count: a whole number, 0 or more. */
export function wholeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** An amount: a finite number, 0 or more (seconds, tokens a second, a time). */
export function amount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** A list of text. Items that are not text are left out; anything but a list is null. */
export function strings(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map((item) => safeText(item)) : null
}

/** A list of objects, each read by `read`. Items that are not objects are left out; anything but a list is null. */
export function objects<T>(value: unknown, read: (item: Record<string, unknown>) => T): T[] | null {
  return Array.isArray(value) ? value.filter(isObject).map(read) : null
}
