import { describe, expect, it } from 'vitest'
import { detailOf, lineChanges, partialString, shownPath, titleOf, toolKind } from '../../src/host/sessions/tools.ts'

describe('tool calls, for their cards', () => {
  it("knows dsh's tools by name, and web tools by a part of it", () => {
    expect(['bash', 'read', 'read_image', 'edit', 'write', 'grep', 'glob', 'job_output', 'todo_write', 'outcrop__web_search', 'subagent'].map(toolKind)).toEqual([
      'command', 'read', 'read', 'edit', 'edit', 'search', 'search', 'job', 'todo', 'web', 'other',
    ])
  })

  it('titles each call in a line', () => {
    const cwd = '/home/you/project'
    expect(titleOf('bash', detailOf('bash', { command: 'npm test -- net.test.ts\necho done' }, ''), cwd, 'running')).toBe('$ npm test -- net.test.ts …')
    expect(titleOf('read', detailOf('read', { file_path: '/home/you/project/src/a.ts', offset: 40, limit: 23 }, ''), cwd, 'done')).toBe('Read src/a.ts:40–62')
    expect(titleOf('edit', detailOf('edit', { file_path: 'src/a.ts' }, ''), cwd, 'running')).toBe('Editing src/a.ts')
    expect(titleOf('edit', detailOf('edit', { file_path: 'src/a.ts' }, ''), cwd, 'failed')).toBe('Could not edit src/a.ts')
    expect(titleOf('grep', detailOf('grep', { pattern: 'retry' }, ''), cwd, 'done')).toBe('Searched for "retry"')
    expect(titleOf('subagent', detailOf('subagent', undefined, '{"description":"Trace the gateway"}'), cwd, 'done')).toBe('Started a subagent: Trace the gateway')
  })

  it('reads what it can of arguments still being written', () => {
    expect(partialString('{"description":"Run","command":"npm te', 'command')).toBe('npm te')
    expect(partialString('{"command":"echo \\"hi', 'command')).toBe('echo "hi')
    expect(partialString('{"description":"Run"', 'command')).toBeUndefined()
    expect(detailOf('bash', undefined, '{"command":"npm te')).toMatchObject({ tool: 'command', command: 'npm te' })
  })

  it('counts changed lines the way a diff does', () => {
    expect(lineChanges('a\nb\nc', 'a\nB\nc\nd')).toEqual({ added: 2, removed: 1 })
    expect(lineChanges('', 'x\ny')).toEqual({ added: 2, removed: 0 })
    expect(lineChanges('same', 'same')).toEqual({ added: 0, removed: 0 })
  })

  it('shows paths inside the folder relative to it, and others whole', () => {
    expect(shownPath('/home/you/project/src/a.ts', '/home/you/project')).toBe('src/a.ts')
    expect(shownPath('/etc/hosts', '/home/you/project')).toBe('/etc/hosts')
    expect(shownPath('/home/you/projectX/a.ts', '/home/you/project')).toBe('/home/you/projectX/a.ts')
  })
})
