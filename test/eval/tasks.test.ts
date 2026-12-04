// The evaluation's checks, without a server (npm test): each must fail its untouched project and pass its reference
// solution, whose tests must catch every wrong version of the code (run.ts --self-check). The tasks that read
// Outcrop's code need it, and are left to --self-check --codebase.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { outsideAllowed } from './tasks.ts'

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
