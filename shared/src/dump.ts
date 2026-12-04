// Reading what `dsh web --patch FILE --dump-config` prints: the configuration dsh would start with, composed from
// its own bundles, its home folder and the patch, without starting anything.
//
// The dump is a YAML list of rows. Between runs of rows dsh prints a comment, `# == <where these rows come from>`.
// A value may carry dsh's tag `!!js`: an expression dsh would evaluate at start. Here such a value becomes a
// JsExpression and is never evaluated.
import { isNode, isSeq, parseDocument, visit } from 'yaml'
import type { ScalarTag, YAMLError } from 'yaml'
import { isMapping, JsExpression } from './values.ts'
import type { DumpValue } from './values.ts'

/** One row of dsh's configuration: a plugin dsh would load, unless the row is switched off. */
export interface DumpRow {
  /** The row's id. `undefined` when the row has none, or one that is not text. */
  readonly id: string | undefined
  /** The package or module the row loads. `undefined` when the row names none. */
  readonly name: string | undefined
  /** `true` when the row is switched off for certain. An expression here is a condition, not a fact. */
  readonly disabled: DumpValue | undefined
  /** Set on a row that holds other rows. dsh runs such a row even when it is marked as switched off. */
  readonly group: DumpValue | undefined
  readonly config: DumpValue | undefined
  /** Every other key of the row, as dsh prints it (`inject`, for one). */
  readonly extra: { readonly [key: string]: DumpValue }
  /** Where the row comes from, as dsh prints it above the row: a bundle, a patch file, or both. */
  readonly origin: string | undefined
}

/** The keys a DumpRow has fields of its own for. */
const ROW_FIELDS = new Set(['id', 'name', 'disabled', 'group', 'config'])

/**
 * A row's fields from its mapping in the dump. Also for the rows inside a group, which the dump prints as the
 * group's configuration.
 */
export function dumpRow(value: { readonly [key: string]: DumpValue }, origin: string | undefined): DumpRow {
  return {
    id: typeof value['id'] === 'string' ? value['id'] : undefined,
    name: typeof value['name'] === 'string' ? value['name'] : undefined,
    disabled: value['disabled'],
    group: value['group'],
    config: value['config'],
    extra: Object.fromEntries(Object.entries(value).filter(([key]) => !ROW_FIELDS.has(key))),
    origin,
  }
}

/** The text is not a dump this code can read. */
export class DumpError extends Error {
  override name = 'DumpError'
}

/** dsh's `!!js`. The yaml package would otherwise warn about a tag it does not know and hand back plain text. */
const JS_EXPRESSION: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (source) => new JsExpression(source),
}

/**
 * Parse a dump into its rows, in order.
 * @throws DumpError when the text is not valid YAML, has a tag other than `!!js`, repeats a key within a mapping,
 * or is not a list of mappings. Nothing is guessed: a dump that cannot be read in full is not read at all.
 */
export function parseDump(text: string): DumpRow[] {
  return parseDumpMappings(text).map(({ mapping, origin }) => dumpRow(mapping, origin))
}

/**
 * Parse a dump into its rows' mappings, exactly as they are written (a `name` that is not text stays what it is), each
 * with where it comes from: for a check that must see what dumpRow leaves out.
 * @throws DumpError as parseDump does.
 */
export function parseDumpMappings(text: string): { readonly mapping: { readonly [key: string]: DumpValue }; readonly origin: string | undefined }[] {
  const document = parseDocument(text, {
    customTags: [JS_EXPRESSION],
    merge: false,
    prettyErrors: true,
    schema: 'core',
    strict: true,
    uniqueKeys: true,
    version: '1.2',
  })
  const problems = [...document.errors, ...document.warnings]
  if (problems.length > 0) throw new DumpError(`DeepSeek Harness's configuration dump is not valid YAML (${problems.slice(0, 3).map(whereAndWhat).join('; ')}).`)
  const list = document.contents
  if (!isSeq(list)) throw new DumpError("DeepSeek Harness's configuration dump is not a list of rows.")
  // dsh writes its dump without aliases (`*name`). One would make the same value appear in two rows, and one that
  // refers to itself would make a value with no end.
  let alias = false
  visit(document, {
    Alias() {
      alias = true
      return visit.BREAK
    },
  })
  if (alias) throw new DumpError("DeepSeek Harness's configuration dump repeats a value by a YAML alias (*name), which it never writes.")

  let values: unknown
  try {
    values = document.toJS({ maxAliasCount: 0 })
  } catch {
    throw new DumpError("DeepSeek Harness's configuration dump could not be read.")
  }
  // dsh's comments, each with the place in the text where it stands.
  const origins = [...text.matchAll(/^# == (.*)$/gm)].map((match) => ({ offset: match.index ?? 0, label: match[1] ?? '' }))

  return (values as unknown[]).map((value, index) => {
    if (!isMapping(value)) throw new DumpError(`Row ${index + 1} of DeepSeek Harness's configuration dump is not a mapping.`)
    const node = list.items[index]
    const start = isNode(node) && node.range ? node.range[0] : 0
    return { mapping: value, origin: origins.findLast((origin) => origin.offset < start)?.label }
  })
}

/** A YAML problem by code and position, without the parser's own message, which quotes the text. */
function whereAndWhat(problem: YAMLError): string {
  const at = problem.linePos?.[0]
  return at === undefined ? problem.code : `${problem.code} at line ${at.line}, column ${at.col}`
}
