// The CI workflow and its actions, read as GitHub reads them: every step that pipes one command into another runs
// with bash's pipefail, so that a failure on the left of the pipe (`vitest | tee log`) fails the step (GitHub's
// default shell for a step that names none is `bash -e {0}`, without it; `shell: bash` is `bash -eo pipefail {0}`);
// every action is pinned by its commit; every input an expression names is declared.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const ROOT = fileURLToPath(new URL('../../.github/', import.meta.url))

interface Step {
  readonly name?: string
  readonly run?: string
  readonly shell?: string
  readonly uses?: string
}

interface Workflow {
  readonly on: { readonly workflow_dispatch?: { readonly inputs?: Record<string, unknown> } }
  readonly defaults?: { readonly run?: { readonly shell?: string } }
  readonly jobs: Record<string, { readonly if?: string; readonly defaults?: { readonly run?: { readonly shell?: string } }; readonly steps?: Step[] }>
}

const workflows = (): [string, Workflow, string][] =>
  readdirSync(`${ROOT}workflows`)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => {
      const text = readFileSync(`${ROOT}workflows/${name}`, 'utf8')
      return [name, parse(text) as Workflow, text]
    })
const actions = (): [string, { runs: { steps?: Step[] }; inputs?: Record<string, unknown> }, string][] =>
  readdirSync(`${ROOT}actions`).map((name) => {
    const text = readFileSync(`${ROOT}actions/${name}/action.yml`, 'utf8')
    return [name, parse(text) as { runs: { steps?: Step[] }; inputs?: Record<string, unknown> }, text]
  })

/** Whether a script pipes one command into another, its quoted strings and comments aside. */
export function pipes(script: string): boolean {
  return script
    .split('\n')
    .map((line) => line.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""').replace(/(^|\s)#.*$/, ''))
    .some((line) => /(^|[^|])\|(?!\|)/.test(line))
}

const SETS_PIPEFAIL = /^\s*set\s+-[a-z]*o\s+pipefail\b|^\s*set\s+-o\s+pipefail\b/m

/** The steps that pipe and do not run with pipefail, by where they are. */
function withoutPipefail(steps: readonly Step[], where: string, inherited: string | undefined): string[] {
  return steps
    .filter((step) => step.run !== undefined && pipes(step.run))
    .filter((step) => (step.shell ?? inherited) !== 'bash' && !SETS_PIPEFAIL.test(step.run ?? ''))
    .map((step) => `${where}: ${step.name ?? step.run?.split('\n')[0] ?? ''}`)
}

describe('the CI workflow', () => {
  it('finds a pipe, and not in || or in a quoted string', () => {
    expect(pipes('npx vitest run 2>&1 | tee log')).toBe(true)
    expect(pipes('a || b')).toBe(false)
    expect(pipes("echo 'a | b'")).toBe(false)
    expect(pipes('x # a | b')).toBe(false)
    expect(withoutPipefail([{ run: 'a | tee b' }], 'job', undefined)).toEqual(['job: a | tee b'])
    expect(withoutPipefail([{ run: 'a | tee b', shell: 'bash' }], 'job', undefined)).toEqual([])
    expect(withoutPipefail([{ run: 'set -euo pipefail\na | tee b' }], 'job', undefined)).toEqual([])
    expect(withoutPipefail([{ run: 'a | tee b' }], 'job', 'bash')).toEqual([])
  })

  it('runs every step that pipes with pipefail, in the workflows and the actions', () => {
    const problems: string[] = []
    for (const [file, workflow] of workflows()) {
      for (const [name, job] of Object.entries(workflow.jobs)) problems.push(...withoutPipefail(job.steps ?? [], `${file} ${name}`, job.defaults?.run?.shell ?? workflow.defaults?.run?.shell))
    }
    for (const [name, action] of actions()) problems.push(...withoutPipefail(action.runs.steps ?? [], `action ${name}`, undefined))
    expect(problems).toEqual([])
  })

  it('pins every action it uses by its commit, and names only inputs it declares', () => {
    const steps = [...workflows().flatMap(([, workflow]) => Object.values(workflow.jobs).flatMap((job) => job.steps ?? [])), ...actions().flatMap(([, action]) => action.runs.steps ?? [])]
    const unpinned = steps.map((step) => step.uses).filter((uses): uses is string => uses !== undefined && !uses.startsWith('./') && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(uses))
    expect(unpinned).toEqual([])
    for (const [file, workflow, text] of workflows()) {
      const declared = Object.keys(workflow.on.workflow_dispatch?.inputs ?? {})
      const named = [...new Set([...text.matchAll(/inputs\.([A-Za-z0-9_]+)/g)].map((found) => found[1] ?? ''))]
      expect(named.filter((input) => !declared.includes(input)), file).toEqual([])
    }
    for (const [name, action, text] of actions()) {
      const named = [...new Set([...text.matchAll(/inputs\.([A-Za-z0-9_]+)/g)].map((found) => found[1] ?? ''))]
      expect(named.filter((input) => !Object.keys(action.inputs ?? {}).includes(input)), name).toEqual([])
    }
  })
})
