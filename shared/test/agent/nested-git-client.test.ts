import { describe, expect, it } from 'vitest'
import { parseNestedGitNotice, watchNestedGitNotices } from '../../src/agent/nested-git-client.ts'
import type { NestedGitNotice } from '../../src/agent/nested-git-guard.ts'
import { fieldbookPaths } from '../../src/paths.ts'

const NOTICE: NestedGitNotice = { id: 'n1', folder: '/home/you/p', path: 'docs/.git', kind: 'folder', outcome: 'moved', movedTo: 'docs/.git.fieldbook-quarantine-x', at: '2026-12-05T17:18:50.000Z' }

describe('parseNestedGitNotice', () => {
  it('takes a notice as the supervisor sends it, and nothing else', () => {
    expect(parseNestedGitNotice(JSON.parse(JSON.stringify(NOTICE)))).toEqual(NOTICE)
    expect(parseNestedGitNotice({ ...NOTICE, outcome: 'left', movedTo: undefined, why: 'No safe way.' })).toEqual({ ...Object.fromEntries(Object.entries(NOTICE).filter(([key]) => key !== 'movedTo')), outcome: 'left', why: 'No safe way.' })
    expect(parseNestedGitNotice({ ...NOTICE, kind: 'unreadable', outcome: 'opened', movedTo: undefined })).toMatchObject({ kind: 'unreadable', outcome: 'opened' })
    for (const bad of [null, 'x', { ...NOTICE, id: '' }, { ...NOTICE, kind: 'pipe' }, { ...NOTICE, outcome: 'deleted' }, { ...NOTICE, movedTo: undefined }, { ...NOTICE, folder: 3 }]) {
      expect(parseNestedGitNotice(bad)).toBeUndefined()
    }
  })
})

describe('watchNestedGitNotices', () => {
  const paths = fieldbookPaths({ FIELDBOOK_HOME: '/nowhere' })

  it('says the notices each time they change, asking again with the version it had', async () => {
    const asked: ({ version: number; instance: string } | undefined)[] = []
    const answers = [
      { version: 1, instance: 'a', notices: [NOTICE] },
      { version: 1, instance: 'a', notices: [NOTICE] },
      { version: 2, instance: 'a', notices: [] },
    ]
    const seen: (readonly NestedGitNotice[])[] = []
    let stop: () => void = () => undefined
    const done = new Promise<void>((resolve) => {
      stop = watchNestedGitNotices(paths, {
        onNotices: (notices) => {
          seen.push(notices)
          if (notices.length === 0) resolve()
        },
        ask: async (_paths, after) => {
          asked.push(after)
          return answers.shift() ?? new Promise(() => undefined)
        },
      })
    })
    await done
    stop()
    expect(seen).toEqual([[NOTICE], []])
    expect(asked.slice(0, 3)).toEqual([undefined, { version: 1, instance: 'a' }, { version: 1, instance: 'a' }])
  })

  it('asks a supervisor from before the watch, or one that cannot be asked, again only after a while', async () => {
    let calls = 0
    const stop = watchNestedGitNotices(paths, {
      onNotices: () => undefined,
      retryMs: 10_000,
      ask: async () => {
        calls += 1
        if (calls === 1) return { version: -1, instance: '', notices: [] }
        throw new Error('not running')
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    stop()
    expect(calls).toBe(1)
  })
})
