// Reading the fields of a server's answer: a value of the expected type, or null. Never a throw.

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The object, or an empty one, so that reading its fields gives nulls. */
export function record(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {}
}

export function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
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
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null
}

/** A list of objects, each read by `read`. Items that are not objects are left out; anything but a list is null. */
export function objects<T>(value: unknown, read: (item: Record<string, unknown>) => T): T[] | null {
  return Array.isArray(value) ? value.filter(isObject).map(read) : null
}
