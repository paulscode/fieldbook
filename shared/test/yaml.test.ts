import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { JsExpression } from '../src/values.ts'
import type { PatchValue } from '../src/values.ts'
import { yamlLines } from '../src/yaml.ts'

const expression = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => new JsExpression(source) }

function text(value: PatchValue): string {
  return `${yamlLines(value).join('\n')}\n`
}

/** Read the YAML back the way YAML 1.2 readers do, and the way the stricter old 1.1 readers do. */
function readBack(yaml: string): unknown[] {
  return [parse(yaml, { customTags: [expression] }), parse(yaml, { customTags: [expression], version: '1.1' })]
}

// Text that some YAML reader would take for something else if it were written bare.
const AWKWARD = [
  'true', 'True', 'TRUE', 'false', 'null', 'Null', '~', 'yes', 'Yes', 'no', 'NO', 'on', 'On', 'off', 'OFF', 'y', 'Y', 'n', 'N',
  '0', '1', '-1', '+1', '12345', '1_000', '0x1F', '0o17', '017', '0b101', '1.5', '.5', '+.5', '1e3', '1E-3', '.inf', '-.Inf', '.nan', '.NaN',
  '1:30', '190:20:30', '2026-12-02', '2026-12-02T08:00:00Z',
  '', ' ', ' leading', 'trailing ', 'two  spaces', '-', '- item', '--unshare-net', '?', '? key', ':', 'a: b', 'a:b', ':memory:', 'bwrap: ',
  '#', '# comment', 'a #b', 'a#b', '[a]', '{a: b}', '[', ']', '{', '}', ',', 'a, b',
  '&anchor', '*alias', '!tag', '!!js x', '|', '>', '|-', '%YAML 1.2', '@deepseek-ai/dsh-persona', '`code`', '"quoted"', "'single'", "it's", 'a "b" c',
  '<<', '=', '---', '...', '--- a', 'cordis:group', 'http://YOUR-SERVER.local:8080/v1', 'fieldbook/0.1.0', 'qwen3.8-flash-next',
  'back\\slash', 'C:\\Users\\you', 'tab\there', 'bell\u0007', 'escape\u001b[0m', 'del\u007f', 'nel\u0085', 'nbsp\u00a0x', 'line\u2028sep', 'bom\ufeffx', 'zero\u200bwidth',
  'café', '日本語', 'emoji 😀', 'dash — here', '/home/you/My Files/it\'s here/fieldbook-sandbox',
  'You are a coding agent powered by the {{model}} model.',
]

describe('yamlLines: text', () => {
  it.each(AWKWARD)('writes %j so that every reader gets it back', (value) => {
    for (const read of readBack(text({ key: value }))) expect(read).toEqual({ key: value })
    for (const read of readBack(text([value]))) expect(read).toEqual([value])
  })

  it.each(AWKWARD.filter((value) => value !== ''))('writes %j as a key so that every reader gets it back', (key) => {
    for (const read of readBack(text({ [key]: 1 }))) expect(read).toEqual({ [key]: 1 })
  })

  it('writes only plain words bare', () => {
    for (const value of AWKWARD) {
      const [line = ''] = yamlLines({ key: value })
      const bare = /^key: [A-Za-z][A-Za-z0-9_-]*$/.test(line)
      if (bare) expect(value).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/)
      if (bare) expect(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n']).not.toContain(value.toLowerCase())
    }
    expect(yamlLines({ a: 'plain', b: 'max_tokens', c: 'first-search', d: 'OUTCROP_API_KEY' })).toEqual(['a: plain', 'b: max_tokens', 'c: first-search', 'd: OUTCROP_API_KEY'])
    expect(yamlLines({ off: 'off', on: 'True', n: 'null' })).toEqual(['"off": "off"', '"on": "True"', '"n": "null"'])
  })

  it('escapes everything that is not printable ASCII inside quotes', () => {
    expect(yamlLines({ k: 'a"b\\c\n\r\t\u0000\u001b\u007f\u0085\u00e9\u2028\ufeff😀' })).toEqual(['k: "a\\"b\\\\c\\n\\r\\t\\x00\\x1B\\x7F\\x85\\xE9\\u2028\\uFEFF\\U0001F600"'])
    for (const value of AWKWARD) {
      for (const line of yamlLines({ key: value })) {
        if (line.startsWith('key: "')) expect(line).toMatch(/^[\x20-\x7E]*$/)
      }
    }
  })

  it('survives a few thousand strings made of the characters YAML cares about', () => {
    const alphabet = [...'ab01 :#-?[]{},&*!|>\'"%@`\\~=<._/+', '\n', '\t', '\r', '\u0085', '\u00e9', '\u2014', '\u2028', '😀']
    let seed = 20261202
    const next = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % limit
    }
    for (let round = 0; round < 3000; round += 1) {
      const value = Array.from({ length: next(12) }, () => alphabet[next(alphabet.length)]).join('')
      const key = `k${value}`
      for (const read of readBack(text({ [key]: value, list: [value] }))) expect(read).toEqual({ [key]: value, list: [value] })
    }
  })
})

describe('yamlLines: long text', () => {
  const sentence = 'Commands run in a sandbox with no network access. When a command needs the network, run it again with sandbox_permissions set to "danger-full-access".'

  it('puts a long line into a block, with no escaping', () => {
    expect(yamlLines({ suffix: sentence })).toEqual(['suffix: |-', `  ${sentence}`])
    for (const read of readBack(text({ suffix: sentence }))) expect(read).toEqual({ suffix: sentence })
  })

  it('puts paragraphs into a block and keeps the line break at the end', () => {
    const paragraphs = `First — with a dash.\n\nSecond: with a # sign, a - dash and a "quote".\n`
    expect(yamlLines({ a: { section: paragraphs } })).toEqual(['a:', '  section: |', '    First — with a dash.', '', '    Second: with a # sign, a - dash and a "quote".'])
    for (const read of readBack(text({ a: { section: paragraphs } }))) expect(read).toEqual({ a: { section: paragraphs } })
    for (const read of readBack(text([paragraphs, 'x']))) expect(read).toEqual([paragraphs, 'x'])
  })

  it('keeps the spaces a later line starts with, as a script has them', () => {
    const script = '#!/bin/sh\nfor a do\n  case $a in\n    --) break ;;\n  esac\n\ndone\n'
    expect(yamlLines({ script })).toEqual(['script: |', '  #!/bin/sh', '  for a do', '    case $a in', '      --) break ;;', '    esac', '', '  done'])
    for (const read of readBack(text({ script }))) expect(read).toEqual({ script })
    // As the patch has it: a list of the arguments of a command, in a mapping.
    for (const read of readBack(text({ runnerCommand: ['/bin/sh', '-c', script, 'x'] }))) expect(read).toEqual({ runnerCommand: ['/bin/sh', '-c', script, 'x'] })
  })

  it('keeps a short line on one line', () => {
    expect(yamlLines({ prefix: 'You are a coding agent powered by the {{model}} model.' })).toEqual(['prefix: "You are a coding agent powered by the {{model}} model."'])
  })

  it.each([
    ['a first line that starts with a space', ' first\nsecond'],
    ['a line that ends with a space', 'first \nsecond'],
    ['a first line that is empty', '\nsecond'],
    ['two line breaks at the end', 'first\n\n'],
    ['a tab', 'first\n\tsecond'],
    ['a carriage return', 'first\r\nsecond'],
    ['a control character', `first\n\u0007second`],
    ['a separator character', `first\n\u2028second`],
    ['a byte-order mark', `first\n\ufeffsecond`],
    ['only a line break', '\n'],
  ])('writes text with %s in quotes instead, and every reader gets it back', (_name, value) => {
    const lines = yamlLines({ key: value })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^key: "[\x20-\x7E]*"$/)
    for (const read of readBack(text({ key: value }))) expect(read).toEqual({ key: value })
  })
})

describe('yamlLines: everything else', () => {
  it('writes numbers, truth values, nothing, and empty lists and mappings', () => {
    expect(yamlLines({ a: 0, b: 7200000, c: -3, d: 0.08, e: true, f: false, g: null, h: [], i: {} })).toEqual(['a: 0', 'b: 7200000', 'c: -3', 'd: 0.08', 'e: true', 'f: false', 'g: null', 'h: []', 'i: {}'])
  })

  it('writes an expression with dsh\'s tag, quoted', () => {
    const value = { disabled: new JsExpression("process.platform === 'win32'"), list: [new JsExpression('process.cwd()')] }
    expect(yamlLines(value)).toEqual(['disabled: !!js "process.platform === \'win32\'"', 'list:', '  - !!js "process.cwd()"'])
    for (const read of readBack(text(value))) expect(read).toEqual(value)
  })

  it('nests mappings and lists the way dsh\'s own files do', () => {
    const rows: PatchValue = [
      { id: 'a', config: { list: ['x', 'y'], map: { k: 1 } } },
      { insert: [{ id: 'b', name: '@x/y', config: { plugins: [{ id: 'c', name: 'cordis:group', group: true, config: [{ id: 'd', name: 'e' }] }] } }] },
    ]
    expect(yamlLines(rows)).toEqual([
      '- id: a',
      '  config:',
      '    list:',
      '      - x',
      '      - "y"',
      '    map:',
      '      k: 1',
      '- insert:',
      '    - id: b',
      '      name: "@x/y"',
      '      config:',
      '        plugins:',
      '          - id: c',
      '            name: "cordis:group"',
      '            group: true',
      '            config:',
      '              - id: d',
      '                name: e',
    ])
    for (const read of readBack(text(rows))) expect(read).toEqual(rows)
  })

  it('writes a mapping in a list whose first value is itself nested', () => {
    const rows: PatchValue = [{ config: { a: 1 }, id: 'x' }, { list: ['p'], id: 'z' }, { block: 'one\ntwo\n', id: 'w' }]
    expect(yamlLines(rows)).toEqual(['- config:', '    a: 1', '  id: x', '- list:', '    - p', '  id: z', '- block: |', '    one', '    two', '  id: w'])
    for (const read of readBack(text(rows))) expect(read).toEqual(rows)
  })

  it.each([
    ['a number that is not finite', { a: Number.NaN }],
    ['infinity', { a: Number.POSITIVE_INFINITY }],
    ['a number too large to write with digits', { a: 1e21 }],
    ['a number too small to write with digits', { a: 1e-7 }],
    ['a list directly inside a list', [['a']]],
    ['an empty key', { '': 1 }],
    ['half of a surrogate pair', { a: 'x\ud83dy' }],
    ['an empty expression', { a: new JsExpression('') }],
    ['an expression of two lines', { a: new JsExpression('a\nb') }],
    ['an empty document', []],
    ['a single value as the document', 'text'],
    ['a value that is not YAML', { a: undefined as unknown as PatchValue }],
  ])('refuses %s', (_name, value) => {
    expect(() => yamlLines(value as PatchValue)).toThrow(/^yamlLines: /)
  })
})
