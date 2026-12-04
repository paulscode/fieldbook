import { describe, expect, it } from 'vitest'
import { mention, promptParts, readPrompt } from '../../src/host/sessions/prompt.ts'

describe('a message and its chips, in a prompt and back', () => {
  it('sends the message first, then one part per chip in dsh\'s own mention form', () => {
    const parts = promptParts('Why does this fail?', [
      { kind: 'file', path: 'tests/net.test.ts' },
      { kind: 'selection', path: 'src/retry.ts', lines: { start: 40, end: 62 }, text: 'clearTimeout(timer)', language: 'typescript' },
    ])
    expect(parts).toEqual([
      { type: 'text', text: 'Why does this fail?' },
      { type: 'text', text: '@tests/net.test.ts' },
      { type: 'text', text: '@src/retry.ts#L40-L62\n```typescript\nclearTimeout(timer)\n```' },
    ])
  })

  it('reads the same message and chips back', () => {
    const parts = promptParts('Look at these.', [
      { kind: 'file', path: 'a b/c.ts' },
      { kind: 'selection', path: 'src/x.ts', lines: { start: 3, end: 3 }, text: 'const fence = "```"', language: undefined },
    ])
    expect(readPrompt(parts)).toEqual({
      text: 'Look at these.',
      chips: [
        { kind: 'file', path: 'a b/c.ts' },
        { kind: 'selection', path: 'src/x.ts', lines: { start: 3, end: 3 } },
      ],
    })
    expect(mention('a b/c.ts')).toBe('@"a b/c.ts"')
  })

  it('never takes the message itself, or a part that only starts with a mention, for a chip', () => {
    expect(readPrompt([{ type: 'text', text: '@src/a.ts' }])).toEqual({ text: '@src/a.ts', chips: [] })
    expect(readPrompt([{ type: 'text', text: 'Hi' }, { type: 'text', text: '@src/a.ts and more words' }])).toEqual({ text: 'Hi\n\n@src/a.ts and more words', chips: [] })
  })

  it('shows pictures and files sent with a message as chips', () => {
    expect(readPrompt([{ type: 'text', text: 'This?' }, { type: 'image', attachment: { name: 'shot.png' } }]).chips).toEqual([{ kind: 'image', name: 'shot.png' }])
  })
})
