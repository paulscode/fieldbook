// Writing the few forms of YAML that the patch needs.
//
// It is written by hand, rather than left to a library, for two reasons. The bytes are then decided here: the same
// input gives the same file with any version of anything. And the rule for quoting can be stricter than any one
// reader needs: dsh reads the patch with js-yaml, which takes `1_000` for a number where other readers take it for
// text, and older readers take `off` for false. So the only text written bare is a plain word; everything else is
// in double quotes with every unusual character escaped, or, when it is long, in a block where no character has a
// special meaning.
import { JsExpression } from './values.ts'
import type { PatchValue } from './values.ts'

/** Words that some YAML reader takes for a truth value or for nothing. */
const RESERVED_WORDS = new Set(['null', 'true', 'false', 'yes', 'no', 'on', 'off', 'y', 'n'])

/** Text longer than this goes into a block of its own instead of onto one quoted line. */
const LONGEST_QUOTED_LINE = 120

/**
 * Write a list or a mapping as a YAML document.
 * @returns its lines, without line breaks.
 * @throws when a value has no spelling here: a number that is not finite, text with half of a surrogate pair, an
 * empty expression, a list directly inside a list.
 */
export function yamlLines(value: PatchValue): string[] {
  if (!isCollection(value) || isEmpty(value)) throw new Error('yamlLines: the document must be a list or a mapping with something in it')
  return collectionLines(value, 0)
}

type Collection = readonly PatchValue[] | { readonly [key: string]: PatchValue }

function isCollection(value: PatchValue): value is Collection {
  return typeof value === 'object' && value !== null && !(value instanceof JsExpression)
}

function isList(value: Collection): value is readonly PatchValue[] {
  return Array.isArray(value)
}

function isEmpty(value: Collection): boolean {
  return isList(value) ? value.length === 0 : Object.keys(value).length === 0
}

/** The lines of a list or mapping that has something in it, each starting with `indent` spaces. */
function collectionLines(value: Collection, indent: number): string[] {
  const pad = ' '.repeat(indent)
  if (!isList(value)) {
    return Object.entries(value).flatMap(([key, item]) => entryLines(`${pad}${keyText(key)}:`, item, indent))
  }
  return value.flatMap((item) => {
    if (!isCollection(item) || isEmpty(item)) return entryLines(`${pad}-`, item, indent)
    if (isList(item)) throw new Error('yamlLines: a list directly inside a list is not written')
    // A mapping in a list: its first key shares the line of the dash, the others line up under it.
    const [first = '', ...others] = collectionLines(item, indent + 2)
    return [`${pad}- ${first.slice(indent + 2)}`, ...others]
  })
}

/** One value after its key (`prefix` ends with ":") or after its dash (`prefix` ends with "-"). */
function entryLines(prefix: string, value: PatchValue, indent: number): string[] {
  if (value instanceof JsExpression) {
    if (value.source === '' || hasLineBreak(value.source)) throw new Error('yamlLines: an expression must be one line with something in it')
    return [`${prefix} !!js ${quoted(value.source)}`]
  }
  if (isCollection(value)) {
    if (isEmpty(value)) return [`${prefix} ${isList(value) ? '[]' : '{}'}`]
    return [prefix, ...collectionLines(value, indent + 2)]
  }
  if (typeof value === 'string') {
    if ((hasLineBreak(value) || value.length > LONGEST_QUOTED_LINE) && fitsBlock(value)) {
      const body = value.endsWith('\n') ? value.slice(0, -1) : value
      const pad = ' '.repeat(indent + 2)
      // "|" keeps the line break at the end, "|-" says there is none.
      return [`${prefix} ${value.endsWith('\n') ? '|' : '|-'}`, ...body.split('\n').map((line) => (line === '' ? '' : `${pad}${line}`))]
    }
    return [`${prefix} ${isPlainWord(value) ? value : quoted(value)}`]
  }
  if (typeof value === 'number') {
    const text = String(value)
    if (!Number.isFinite(value) || !/^-?[0-9]+(\.[0-9]+)?$/.test(text)) throw new Error('yamlLines: a number must be finite and written with digits only')
    return [`${prefix} ${text}`]
  }
  if (value === null || typeof value === 'boolean') return [`${prefix} ${String(value)}`]
  throw new Error('yamlLines: a value must be text, a number, true, false, null, an expression, a list or a mapping')
}

function keyText(key: string): string {
  if (key === '') throw new Error('yamlLines: a key must not be empty')
  return isPlainWord(key) ? key : quoted(key)
}

/** A word of ASCII letters, digits, "_" and "-" that starts with a letter and is not a reserved word. */
function isPlainWord(text: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(text) && !RESERVED_WORDS.has(text.toLowerCase())
}

function hasLineBreak(text: string): boolean {
  return /[\n\r]/.test(text)
}

/**
 * Whether text can go into a block: lines of letters, digits, punctuation, symbols and ordinary spaces, none ending
 * with a space, the first neither empty nor starting with a space (a reader takes the block's indentation from it),
 * with at most one line break at the end. A later line may start with spaces, as a script's do: the block keeps them.
 */
function fitsBlock(text: string): boolean {
  if (text === '' || text.endsWith('\n\n')) return false
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')
  if (lines[0] === '' || lines[0]?.startsWith(' ')) return false
  return lines.every((line) => /^[ \p{L}\p{M}\p{N}\p{P}\p{S}]*$/u.test(line) && !line.endsWith(' '))
}

/** Text in double quotes. Everything but printable ASCII is escaped, so no reader sees anything but ASCII. */
function quoted(text: string): string {
  let out = '"'
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"' || character === '\\') out += `\\${character}`
    else if (code >= 0x20 && code <= 0x7e) out += character
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code >= 0xd800 && code <= 0xdfff) throw new Error('yamlLines: text with half of a surrogate pair cannot be written')
    else if (code <= 0xff) out += `\\x${hex(code, 2)}`
    else if (code <= 0xffff) out += `\\u${hex(code, 4)}`
    else out += `\\U${hex(code, 8)}`
  }
  return `${out}"`
}

function hex(code: number, digits: number): string {
  return code.toString(16).toUpperCase().padStart(digits, '0')
}
