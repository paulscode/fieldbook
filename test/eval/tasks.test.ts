// The evaluation's checks, without a server (npm test): each must fail its untouched project and pass its reference
// solution, whose tests must catch every wrong version of the code (run.ts --self-check). The tasks that read
// Outcrop's code need it, and are left to --self-check --codebase.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '../../shared/src/gateway/wire.ts'
import { factsOf, outsideAllowed, TASKS } from './tasks.ts'

const RUN = fileURLToPath(new URL('./run.ts', import.meta.url))

describe("the evaluation's tasks", () => {
  it('fail the untouched project and pass the reference solution, each', () => {
    const result = spawnSync(process.execPath, [RUN, '--self-check'], { encoding: 'utf8', timeout: 120_000 })
    expect(result.stdout + result.stderr).toMatch(/eval: (\d+) of \1 tasks' checks are as they should be/)
    expect(result.status, result.stdout).toBe(0)
  }, 150_000)

  it('count a file a task may not change, a folder it may by its slash', () => {
    expect(outsideAllowed(['src/a.js', 'test/b.test.js', 'README.md', 'srcx/c.js', '.vscode/settings.json'], ['src/', 'README.md'])).toEqual(['test/b.test.js', 'srcx/c.js', '.vscode/settings.json'])
    expect(outsideAllowed([], [])).toEqual([])
  })
})

describe('what a check judges', () => {
  let seq = 0
  const event = (type: string, data: unknown = {}): SessionEvent => ({ type, seq: ++seq, time: seq, data })
  const said = (text: string): SessionEvent => event('assistant/message', { message: { content: [{ type: 'text', text }] } })
  const called = (name: string): SessionEvent => event('tool/call', { name })
  const notice = (text: string): SessionEvent => event('user/message', { content: [{ type: 'text', text }] })
  const ANSWER = 'The scope check happens inside `Gateway.decide`, which calls `Token.allows_scope`; the client receives HTTP 403.'
  const LATE = 'Background subagent agent-1 finished and will do no further work unless you send it more.'

  /** The check of a task that reads no file, in an empty git repository: nothing changed. */
  function judge(task: string, events: readonly SessionEvent[]): boolean {
    const dir = mkdtempSync(join(tmpdir(), 'fieldbook-eval-check-'))
    try {
      spawnSync('git', ['init', '-q'], { cwd: dir })
      const check = TASKS[task]?.check
      if (check === undefined) throw new Error(`no task ${task}`)
      return check(dir, factsOf(events, 'allowed-once')).ok
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('is every text the model wrote, not only the last: a "finished" notice after the answer adds a step that says only that it is done', () => {
    const events = [event('turn/start', { turn: 1 }), said(''), called('subagent'), called('wait_agent'), notice('Agent agent-1 sent a message: …'), said(ANSWER), notice(LATE), said('No further action needed — the answer above is complete and nothing was changed.'), event('turn/end', { turn: 1 })]
    const facts = factsOf(events, 'allowed-once')
    expect(facts.answer).toBe(`${ANSWER}\n\nNo further action needed — the answer above is complete and nothing was changed.`)
    expect(facts.toolCalls).toEqual({ subagent: 1, wait_agent: 1 })
    expect(judge('delegate', events)).toBe(true)
  })

  it('takes the answer from an earlier turn too: the notice can start a turn of its own', () => {
    const events = [event('turn/start', { turn: 1 }), said('Let me delegate the search.'), called('subagent_fork'), said(ANSWER), event('turn/end', { turn: 1 }), event('turn/start', { turn: 2 }), notice(LATE), said('The investigation is complete; my answer above stands.'), event('turn/end', { turn: 2 })]
    expect(judge('forktask', events)).toBe(true)
    expect(judge('explore', events)).toBe(false)
  })

  it('still fails a session that never answered, or never started the subagent it was asked for', () => {
    expect(judge('delegate', [called('subagent'), said('No further action needed.')])).toBe(false)
    expect(judge('delegate', [said(ANSWER)])).toBe(false)
  })
})
