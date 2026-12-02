import { describe, expect, it } from 'vitest'
import { DumpError, parseDump } from '../src/dump.ts'
import { JsExpression } from '../src/values.ts'

// Rows as the pinned dsh prints them, with every form its dumps use for an expression.
const SAMPLE = `# == @deepseek-ai/dsh-base
- id: tool-plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager/tools'
  disabled: true
- id: plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager'
  disabled: !!js '!ctx.get(''profileContext'')'
- id: deepseek-account
  name: '@deepseek-ai/dsh-deepseek-account'
  config:
    desktopPlatform: !!js >-
      ctx.get('profileContext')?.name === 'desktop' && ['darwin',
      'win32'].includes(process.platform) ? process.platform : null
# == @deepseek-ai/dsh-base, patched by /fieldbook/dsh.patch.yml
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      outcrop:
        baseURL: http://YOUR-SERVER.local:8080/v1
        defaultInput:
          - text
          - image
        timeoutMs: 7200000
        models:
          - id: qwen3.8-flash-next
            reasoningEfforts:
              'off': null
              high: high
- id: mcp-manager
  name: '@deepseek-ai/dsh-mcp-manager'
  inject:
    - credentials
  config:
    servers: {}
# == @deepseek-ai/dsh-web-app
- id: bash-sandbox
  name: '@deepseek-ai/dsh-bash-sandbox'
  disabled: !!js process.platform === 'win32'
  config:
    timeoutMs: 60000
# == /fieldbook/dsh.patch.yml
- id: preset-fieldbook
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: fieldbook
    plugins:
      - id: planning
        name: cordis:group
        group: true
        isolate:
          planMode: true
        config:
          - id: plan-mode
            name: '@deepseek-ai/dsh-plan-mode'
            config:
              section: >
                You are in plan mode. Stay in plan mode until the user approves
                your plan.


                Explore first.
`

describe('parseDump', () => {
  const rows = parseDump(SAMPLE)

  it('reads every row, in order', () => {
    expect(rows.map((row) => row.id)).toEqual(['tool-plugin-manager', 'plugin-manager', 'deepseek-account', 'llm-pi-ai', 'mcp-manager', 'bash-sandbox', 'preset-fieldbook'])
    expect(rows.map((row) => row.name)).toEqual([
      '@deepseek-ai/dsh-plugin-manager/tools',
      '@deepseek-ai/dsh-plugin-manager',
      '@deepseek-ai/dsh-deepseek-account',
      '@deepseek-ai/dsh-llm-pi-ai',
      '@deepseek-ai/dsh-mcp-manager',
      '@deepseek-ai/dsh-bash-sandbox',
      '@deepseek-ai/dsh-agent-preset',
    ])
  })

  it('says where each row comes from', () => {
    expect(rows.map((row) => row.origin)).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-base, patched by /fieldbook/dsh.patch.yml',
      '@deepseek-ai/dsh-base, patched by /fieldbook/dsh.patch.yml',
      '@deepseek-ai/dsh-web-app',
      '/fieldbook/dsh.patch.yml',
    ])
    expect(parseDump("- id: a\n  name: b\n")[0]?.origin).toBeUndefined()
  })

  it('keeps a row that is switched off apart from one that is switched off by a condition', () => {
    expect(rows[0]?.disabled).toBe(true)
    expect(rows[1]?.disabled).toBeInstanceOf(JsExpression)
    expect(rows[1]?.disabled).toEqual(new JsExpression("!ctx.get('profileContext')"))
    expect(rows[5]?.disabled).toEqual(new JsExpression("process.platform === 'win32'"))
    expect(rows[3]?.disabled).toBeUndefined()
  })

  it('reads an expression written over several lines, and does not evaluate it', () => {
    const config = rows[2]?.config as { desktopPlatform: unknown }
    expect(config.desktopPlatform).toBeInstanceOf(JsExpression)
    expect((config.desktopPlatform as JsExpression).source).toBe(
      "ctx.get('profileContext')?.name === 'desktop' && ['darwin', 'win32'].includes(process.platform) ? process.platform : null",
    )
  })

  it('never evaluates an expression', () => {
    const marker = '__fieldbook_dump_test__'
    const parsed = parseDump(`- id: a\n  name: b\n  disabled: !!js globalThis.${marker} = true\n  config:\n    x: !!js process.exit(7)\n`)
    expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined()
    expect(parsed[0]?.disabled).toEqual(new JsExpression(`globalThis.${marker} = true`))
  })

  it('reads configurations as plain values', () => {
    expect(rows[3]?.config).toEqual({
      providers: {
        outcrop: {
          baseURL: 'http://YOUR-SERVER.local:8080/v1',
          defaultInput: ['text', 'image'],
          timeoutMs: 7200000,
          models: [{ id: 'qwen3.8-flash-next', reasoningEfforts: { off: null, high: 'high' } }],
        },
      },
    })
    expect(rows[4]?.config).toEqual({ servers: {} })
    expect(rows[4]?.group).toBeUndefined()
  })

  it('reads folded text as dsh wrote it', () => {
    const preset = rows[6]?.config as { plugins: { group: boolean; config: { config: { section: string } }[] }[] }
    expect(preset.plugins[0]?.group).toBe(true)
    expect(preset.plugins[0]?.config[0]?.config.section).toBe(
      'You are in plan mode. Stay in plan mode until the user approves your plan.\n\nExplore first.\n',
    )
  })

  it('does not take text in quotes for anything else', () => {
    const [row] = parseDump(`- id: 'true'\n  name: "123"\n  disabled: 'true'\n  group: "!!js x"\n  config: '!!js x'\n`)
    expect(row).toEqual({ id: 'true', name: '123', disabled: 'true', group: '!!js x', config: '!!js x', extra: {}, origin: undefined })
  })

  it("keeps a row's other keys, as dsh prints them", () => {
    expect(rows[4]?.extra).toEqual({ inject: ['credentials'] })
    expect(rows[0]?.extra).toEqual({})
    const [row] = parseDump('- id: a\n  name: b\n  inject: [x]\n  isolate:\n    planMode: !!js "true"\n')
    expect(row?.extra).toEqual({ inject: ['x'], isolate: { planMode: new JsExpression('true') } })
  })

  it('reports a row without an id or a name instead of inventing one', () => {
    const parsed = parseDump(`- name: '@example/no-id'\n- id: no-name\n- id: 7\n  name: [a]\n`)
    expect(parsed.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: undefined, name: '@example/no-id' },
      { id: 'no-name', name: undefined },
      { id: undefined, name: undefined },
    ])
  })

  it.each([
    ['nothing', '', /not a list of rows/],
    ['comments only', '# == @deepseek-ai/dsh-base\n', /not a list of rows/],
    ['a mapping', 'id: a\nname: b\n', /not a list of rows/],
    ['a list with a bare value in it', '- id: a\n  name: b\n- just text\n', /Row 2 .* is not a mapping/],
    ['a list with a list in it', '- [a, b]\n', /Row 1 .* is not a mapping/],
    ['broken YAML', '- id: a\n  name: "b\n', /not valid YAML \([A-Z_]+ at line \d+, column \d+/],
    ['a key twice in one row', '- id: a\n  name: b\n  disabled: false\n  disabled: true\n', /not valid YAML \(DUPLICATE_KEY at line 4/],
    ['a tag it does not know', '- id: a\n  name: b\n  disabled: !!python/object true\n', /not valid YAML \(TAG_RESOLVE_FAILED at line 3/],
    ['an expression that is not text', '- id: a\n  name: b\n  disabled: !!js [true]\n', /not valid YAML/],
    ['two documents', '- id: a\n  name: b\n---\n- id: c\n  name: d\n', /not valid YAML \(MULTIPLE_DOCS/],
    ['an alias, which dsh never writes', '- &row\n  id: a\n  name: b\n- *row\n', /repeats a value by a YAML alias/],
    ['a value that refers to itself', '- &row\n  id: a\n  name: b\n  config: *row\n', /repeats a value by a YAML alias/],
  ])('refuses %s', (_name, text, message) => {
    expect(() => parseDump(text)).toThrow(DumpError)
    expect(() => parseDump(text)).toThrow(message)
  })

  it('does not quote the text in an error', () => {
    try {
      parseDump('- id: a\n  name: "lls_TESTTEST_in_a_broken_line\n')
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).not.toContain('TESTTEST')
    }
  })
})

describe('pin/rows-web.json', () => {
  it('is a sorted list of rows with an id and a name each, and no id twice', async () => {
    const { readFile } = await import('node:fs/promises')
    const rows = JSON.parse(await readFile(new URL('../../pin/rows-web.json', import.meta.url), 'utf8')) as { id: string; name: string }[]
    expect(rows.length).toBeGreaterThan(100)
    for (const row of rows) {
      expect(Object.keys(row)).toEqual(['id', 'name'])
      expect(row.id).toMatch(/^[a-z][a-z0-9-]*$/)
      expect(row.name).toMatch(/^@deepseek-ai\/[a-z0-9-]+(\/[a-z0-9-]+)?$/)
    }
    const ids = rows.map((row) => row.id)
    expect(ids).toEqual([...new Set(ids)].sort())
  })
})
