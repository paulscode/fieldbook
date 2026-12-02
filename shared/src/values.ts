// The values that go into dsh's configuration and come back out of its dump.

/**
 * A JavaScript expression that dsh evaluates when it starts: `!!js ...` in its YAML.
 *
 * Fieldbook writes two of dsh's own expressions back into the patch and compares the ones it finds in a dump. It
 * never evaluates one. Being a class of its own keeps an expression apart from every ordinary value: no string and
 * no mapping can be mistaken for one, and so a row that dsh would switch off only by a condition is never read as
 * switched off.
 */
export class JsExpression {
  readonly source: string

  constructor(source: string) {
    this.source = source
  }
}

/** A value in the generated patch. */
export type PatchValue = string | number | boolean | null | JsExpression | readonly PatchValue[] | { readonly [key: string]: PatchValue }

/** A value read from dsh's dump: the same shapes, found rather than chosen. */
export type DumpValue = string | number | boolean | null | JsExpression | DumpValue[] | { [key: string]: DumpValue }

/** A mapping, as opposed to a list, an expression or a single value. */
export function isMapping(value: unknown): value is { [key: string]: DumpValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof JsExpression)
}

/**
 * Whether two values are the same: single values identical, expressions with the same source, lists equal item by
 * item in order, mappings with the same keys (in any order) and the same value under each.
 */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left instanceof JsExpression || right instanceof JsExpression) {
    return left instanceof JsExpression && right instanceof JsExpression && left.source === right.source
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => sameValue(item, right[index]))
  }
  if (isMapping(left) && isMapping(right)) {
    const keys = Object.keys(left)
    if (keys.length !== Object.keys(right).length) return false
    return keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
  }
  return left === right
}
