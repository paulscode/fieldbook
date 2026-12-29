// The CI workflow and its actions, read as GitHub reads them: every step that pipes one command into another runs
// with bash's pipefail, so that a failure on the left of the pipe (`vitest | tee log`) fails the step (GitHub's
// default shell for a step that names none is `bash -e {0}`, without it; `shell: bash` is `bash -eo pipefail {0}`);
// every action is pinned by its commit; every input an expression names is declared; no script has an expression in it.
// And the release workflow: it starts only on a tag or by hand, a dry run by default; each job has only the permissions
// it needs; the jobs that build hold no credential, and those that hold one build nothing and check what they fetch;
// nothing is published but by the jobs that wait for the environment "release", and the GitHub release is a draft.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const ROOT = fileURLToPath(new URL('../../.github/', import.meta.url))

interface Step {
  readonly id?: string
  readonly 'working-directory'?: string
  readonly name?: string
  readonly run?: string
  readonly shell?: string
  readonly uses?: string
  readonly env?: Record<string, string>
  readonly with?: Record<string, unknown>
}

interface Input {
  readonly type?: string
  readonly default?: unknown
}

interface Job {
  readonly if?: string
  readonly 'continue-on-error'?: string | boolean
  readonly 'runs-on'?: string
  readonly needs?: string[]
  readonly uses?: string
  readonly with?: Record<string, unknown>
  readonly environment?: string
  readonly permissions?: Record<string, string>
  readonly defaults?: { readonly run?: { readonly shell?: string } }
  readonly steps?: Step[]
}

interface Workflow {
  readonly on: {
    readonly push?: { readonly branches?: string[]; readonly tags?: string[] }
    readonly workflow_dispatch?: { readonly inputs?: Record<string, Input> }
    readonly workflow_call?: { readonly inputs?: Record<string, Input> }
  } & Record<string, unknown>
  readonly permissions?: Record<string, string>
  readonly defaults?: { readonly run?: { readonly shell?: string } }
  readonly jobs: Record<string, Job>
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
    // PowerShell's pipes are not bash's: GitHub runs a pwsh step with $ErrorActionPreference = 'stop', so a command that
    // fails anywhere in a pipeline stops the step.
    .filter((step) => !['bash', 'pwsh'].includes(step.shell ?? inherited ?? '') && !SETS_PIPEFAIL.test(step.run ?? ''))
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
    expect(withoutPipefail([{ run: 'Get-Content a | Add-Content b', shell: 'pwsh' }], 'job', undefined)).toEqual([])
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
    const reusable = workflows().flatMap(([, workflow]) => Object.values(workflow.jobs).flatMap((job) => (job.uses === undefined ? [] : [job.uses])))
    expect(reusable.filter((uses) => !uses.startsWith('./.github/workflows/'))).toEqual([])
    for (const [file, workflow, text] of workflows()) {
      const declared = [...Object.keys(workflow.on.workflow_dispatch?.inputs ?? {}), ...Object.keys(workflow.on.workflow_call?.inputs ?? {})]
      const named = [...new Set([...text.matchAll(/inputs\.([A-Za-z0-9_]+)/g)].map((found) => found[1] ?? ''))]
      expect(named.filter((input) => !declared.includes(input)), file).toEqual([])
    }
    for (const [name, action, text] of actions()) {
      const named = [...new Set([...text.matchAll(/inputs\.([A-Za-z0-9_]+)/g)].map((found) => found[1] ?? ''))]
      expect(named.filter((input) => !Object.keys(action.inputs ?? {}).includes(input)), name).toEqual([])
    }
  })

  it('puts no expression into a script, where its value would be read as shell (each comes in through env)', () => {
    const steps = [...workflows().flatMap(([file, workflow]) => Object.entries(workflow.jobs).flatMap(([name, job]) => (job.steps ?? []).map((step) => [`${file} ${name}`, step] as const))), ...actions().flatMap(([name, action]) => (action.runs.steps ?? []).map((step) => [`action ${name}`, step] as const))]
    expect(steps.filter(([, step]) => step.run?.includes('${{')).map(([where, step]) => `${where}: ${step.name ?? step.run ?? ''}`)).toEqual([])
  })
})

describe("the macOS job", () => {
  const ci = workflows().find(([name]) => name === 'ci.yml')?.[1] as Workflow
  const macos = ci.jobs['macos']

  it("runs with the light jobs on macOS, and the profile's enforcement tests may not skip themselves there", () => {
    expect(macos?.['runs-on']).toBe('macos-latest')
    expect(macos?.if).toBe(ci.jobs['checks']?.if?.replace('inputs.light', 'inputs.macos'))
    expect((macos as Job & { env?: Record<string, string> }).env).toEqual({ FIELDBOOK_REQUIRE_SEATBELT: '1' })
    const scripts = (macos?.steps ?? []).map((step) => step.run ?? '').join('\n')
    expect(scripts).toContain('test -x /usr/bin/sandbox-exec')
    expect(scripts).toMatch(/npx vitest run [^\n]*shared\/test\/seatbelt-runner\.test\.ts[^\n]*setup\/cli\/test\/seatbelt\.test\.ts/)
    expect(scripts).toContain('npx vitest run --config test/vitest.integration.config.ts shared/test/integration/seatbelt.test.ts')
    // Undo and attaching through macOS's handle-relative calls, with koffi checked against the pin, required.
    expect(scripts).toContain('npx vitest run shared/test/held/held.test.ts')
    expect((macos?.steps ?? []).find((step) => (step.run ?? '').includes('scripts/test-koffi.mjs'))?.env).toEqual({ FIELDBOOK_REQUIRE_KOFFI: '1' })
    expect((macos?.steps ?? []).map((step) => step.uses)).toContain('./.github/actions/pinned-node')
    // The trustd experiment informs a decision and fails nothing.
    const experiment = (macos?.steps ?? []).find((step) => step.run === 'node scripts/macos-trustd-experiment.mjs') as (Step & { 'continue-on-error'?: boolean; if?: string }) | undefined
    expect(experiment?.['continue-on-error']).toBe(true)
    expect(experiment?.if).toBe('${{ !cancelled() }}')
  })

  it('is needed by the gate on a push, and when ticked', () => {
    const gate = (ci.jobs['gate']?.steps ?? [])[0]
    expect(gate?.run).toContain("push) required='checks panel changes macos windows vscode-windows' ;;")
    expect(gate?.run).toContain('if [ "$MACOS" = true ]; then required="$required macos"; fi')
    expect(gate?.env?.['MACOS']).toBe('${{ inputs.macos }}')
    expect(ci.on.workflow_dispatch?.inputs?.['macos']).toEqual(expect.objectContaining({ type: 'boolean', default: true }))
  })

  it('has a Windows job the gate needs on a push and when ticked, as the macOS one', () => {
    const gate = (ci.jobs['gate']?.steps ?? [])[0]
    expect(ci.jobs['windows']?.['runs-on']).toBe('windows-latest')
    expect(ci.jobs['gate']?.needs).toContain('windows')
    expect(gate?.run).toContain('if [ "$WINDOWS" = true ]; then required="$required windows"; fi')
    expect(gate?.env?.['WINDOWS']).toBe('${{ inputs.windows }}')
    expect(ci.on.workflow_dispatch?.inputs?.['windows']).toEqual(expect.objectContaining({ type: 'boolean', default: true }))
  })

  it("runs the end-to-end tests of setup where the changes job says, each saying it ran; Windows' install alone on a runner of its own", () => {
    const e2eStep = (job: string) => (ci.jobs[job]?.steps ?? []).find((step) => step.id === 'e2e') as (Step & { if?: string }) | undefined
    for (const job of ['windows', 'macos']) {
      expect(ci.jobs[job]?.needs, job).toEqual('changes')
      expect((ci.jobs[job] as Job & { outputs?: Record<string, string> }).outputs?.['e2e'], job).toBe('${{ steps.e2e.outputs.ran }}')
      expect(e2eStep(job)?.if, job).toContain("needs.changes.outputs.e2e == 'true'")
    }
    expect(e2eStep('windows')?.run).toContain('./test/windows/run.ps1 -Part $env:PART ')
    // Every step on one runner in a release's run (inputs.required), steps 1 to 6 elsewhere, on two runners (live and
    // renewal, each with its own setup); each leg says it ran, by its part's own name (the legs' outputs are merged).
    const windowsJob = ci.jobs['windows'] as Job & { outputs?: Record<string, string>; strategy?: { 'fail-fast'?: boolean; matrix?: Record<string, string> } }
    // Only the live leg where the end-to-end tests do not run (no second runner for nothing).
    expect(windowsJob.strategy?.matrix?.['part']).toBe(`\${{ fromJSON(inputs.required && '["all"]' || (needs.changes.outputs.e2e == 'true' && '["live", "renewal"]' || '["live"]')) }}`)
    expect(windowsJob.strategy?.['fail-fast']).toBe(false)
    // A release's run waits the supervisor's real timers (-RealTimers): the two-minute backoff between renewals for moves out runs there.
    expect(e2eStep('windows')?.env).toEqual({ PART: '${{ matrix.part }}', REAL_TIMERS: "${{ inputs.required && 'true' || '' }}" })
    expect(e2eStep('windows')?.run).toContain(`if ($env:REAL_TIMERS -eq 'true') { $timers['RealTimers'] = $true }`)
    expect(e2eStep('windows')?.run).toContain('./test/windows/run.ps1 -Part $env:PART @timers ')
    expect(e2eStep('windows')?.run).toContain(`if ($code -eq 0) { 'ran=true', "part=$env:PART", "$env:PART=true" | Add-Content -LiteralPath $env:GITHUB_OUTPUT }`)
    expect(windowsJob.outputs?.['part']).toBe('${{ steps.e2e.outputs.part }}')
    expect(windowsJob.outputs?.['live']).toBe('${{ steps.e2e.outputs.live }}')
    expect(windowsJob.outputs?.['renewal']).toBe('${{ steps.e2e.outputs.renewal }}')
    expect(e2eStep('macos')?.run).toMatch(/test\/macos\/run\.sh [^]*\n\s*echo "ran=true" >> "\$GITHUB_OUTPUT"/)
    const installOnly = ci.jobs['windows-install-only']
    expect(installOnly?.['runs-on']).toBe('windows-latest')
    expect(installOnly?.if).toMatch(/^needs\.changes\.outputs\.e2e == 'true' && !inputs\.required && \(/)
    expect((installOnly?.steps ?? []).map((step) => step.run ?? '').join('\n')).toContain('./test/windows/run.ps1 -Part install-only ')
    // Defender's exclusions (CI only), before any npm or setup work, in each Windows job.
    for (const job of ['windows', 'windows-install-only', 'vscode-windows']) {
      const uses = (ci.jobs[job]?.steps ?? []).map((step) => step.uses ?? step.run ?? '')
      expect(uses.indexOf('./.github/actions/windows-runner'), job).toBeGreaterThan(-1)
      expect(uses.indexOf('./.github/actions/windows-runner'), job).toBeLessThan(uses.findIndex((each) => each.includes('npm ci')))
    }
  })
})

describe('the release workflow', () => {
  const all = Object.fromEntries(workflows().map(([name, workflow, text]) => [name, { workflow, text }]))
  const release = all['release.yml']?.workflow as Workflow
  const ci = all['ci.yml']?.workflow as Workflow
  const CREDENTIALED = ['draft', 'marketplace', 'open-vsx']
  const ON_A_TAG_NOT_DRY = "github.ref_type == 'tag' && (github.event_name == 'push' || inputs.dry_run == false)"
  const steps = (name: string): Step[] => release.jobs[name]?.steps ?? []
  const scripts = (name: string): string => steps(name).map((step) => step.run ?? '').join('\n')

  it('starts on a v* tag, or by hand as a dry run unless unticked, and on nothing else', () => {
    expect(Object.keys(release.on).sort()).toEqual(['push', 'workflow_dispatch'])
    expect(release.on.push).toEqual({ tags: ['v*'] })
    expect(release.on.workflow_dispatch?.inputs).toEqual({ dry_run: expect.objectContaining({ type: 'boolean', default: true }) as unknown })
  })

  it('first checks that the environment "release" has required reviewers and lets only v* tags deploy', () => {
    const script = scripts('settings')
    expect(script).toContain('repos/$GH_REPO/environments/release')
    expect(script).toContain('"required_reviewers"')
    expect(script).toContain('custom_branch_policies == true')
    expect(script).toContain('"$policies" != "tag v*"')
    for (const name of CREDENTIALED) expect(release.jobs[name]?.needs, name).toContain('settings')
    // Only reported in a dry run by hand; enforced on a tag, and in a run by hand that may publish.
    expect(release.jobs['settings']?.['continue-on-error']).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}")
    for (const [name, job] of Object.entries(release.jobs)) if (name !== 'settings') expect(job['continue-on-error'], name).toBeUndefined()
  })

  it('runs the whole of ci.yml as its gate, after the artifacts, and ci.yml has a job that fails when one it needs did not run', () => {
    const gate = release.jobs['ci']
    expect(gate?.uses).toBe('./.github/workflows/ci.yml')
    expect(gate?.needs).toEqual(['artifacts'])
    expect(gate?.with).toEqual({ light: true, integration: true, privacy: true, dsh_pin_gate: false, vscode: true, setup_matrix: true, arm64: false, macos: true, windows: true, required: 'checks panel integration privacy setup-matrix macos windows dsh-install-compare vscode-windows' })
    const callInputs = ci.on.workflow_call?.inputs ?? {}
    expect(Object.keys(gate?.with ?? {}).filter((input) => !(input in callInputs))).toEqual([])
    const { required, ...same } = callInputs
    expect(required).toEqual(expect.objectContaining({ type: 'string', default: '' }))
    expect(same).toEqual(ci.on.workflow_dispatch?.inputs)
    expect(String(gate?.with?.['required']).split(' ').filter((job) => !(job in ci.jobs))).toEqual([])
    expect(ci.on.push?.tags).toBeUndefined()
    const ciGate = ci.jobs['gate']
    expect(ciGate?.if).toBe("${{ !cancelled() && (github.event_name != 'pull_request' || contains(needs.*.result, 'success') || contains(needs.*.result, 'failure')) }}")
    expect([...(ciGate?.needs ?? [])].sort()).toEqual(Object.keys(ci.jobs).filter((job) => job !== 'gate').sort())
    expect(all['ci.yml']?.text).toMatch(/^ {2}group: \$\{\{ github\.workflow \}\}-ci-/m)
    expect(release.jobs['draft']?.needs).toEqual(['settings', 'artifacts', 'rebuild', 'ci'])
  })

  // The gate's own script, run with bash as GitHub runs it: a failed or cancelled job fails it, and so does a job the
  // run needs that did not succeed (a push needs vscode-windows since it was green twice on main's pushes).
  it('fails on any failed job, and on a needed job that did not succeed', () => {
    const step = (ci.jobs['gate']?.steps ?? [])[0]
    const gate = (results: Record<string, string | { result: string; outputs: Record<string, string> }>, environment: Record<string, string>) =>
      spawnSync('bash', ['-eo', 'pipefail', '-c', String(step?.run)], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', RESULTS: JSON.stringify(Object.fromEntries(Object.entries(results).map(([job, result]) => [job, typeof result === 'string' ? { result, outputs: {} } : result]))), ...environment },
      }).status
    const light = { checks: 'success', panel: 'success', changes: { result: 'success', outputs: { e2e: 'false' } }, macos: 'success', windows: 'success' }
    expect(gate({ ...light, 'vscode-windows': 'success' }, { EVENT: 'push' })).toBe(0)
    expect(gate({ ...light, 'vscode-windows': 'failure' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...light, 'vscode-windows': 'skipped' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...light, windows: 'failure', 'vscode-windows': 'success' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...light, 'vscode-windows': 'failure' }, { EVENT: 'push', REQUIRED: 'checks windows vscode-windows' })).toBe(1)
    // (A release's run needs the end-to-end test of setup too: windows saying it ran every step.)
    expect(gate({ ...light, windows: { result: 'success', outputs: { e2e: 'true', part: 'all' } }, 'vscode-windows': 'success' }, { EVENT: 'push', REQUIRED: 'checks windows vscode-windows' })).toBe(0)
    expect(gate({ ...light, 'vscode-windows': 'success' }, { EVENT: 'push', REQUIRED: 'checks windows vscode-windows' })).toBe(1)
    // Run workflow: vscode-windows is needed only with windows and vscode both ticked; a failure fails it regardless.
    expect(gate({ checks: 'success', panel: 'success', 'vscode-windows': 'skipped' }, { EVENT: 'workflow_dispatch', LIGHT: 'true' })).toBe(0)
    expect(gate({ ...light, vscode: 'success', 'vscode-windows': 'skipped' }, { EVENT: 'workflow_dispatch', LIGHT: 'true', WINDOWS: 'true', VSCODE: 'true' })).toBe(1)
    expect(gate({ checks: 'success', panel: 'success', 'vscode-windows': 'failure' }, { EVENT: 'workflow_dispatch', LIGHT: 'true' })).toBe(1)
  })

  // The end-to-end tests of setup (windows' and macos' last steps, windows-install-only): where the changes job says
  // they are not needed, their skipping is by design; where it says they are, or on a release or Run workflow, each
  // must have run.
  it('needs the end-to-end tests of setup where the changes job, a release or Run workflow says so, and only there', () => {
    const step = (ci.jobs['gate']?.steps ?? [])[0]
    type Result = string | { result: string; outputs: Record<string, string> }
    const gate = (results: Record<string, Result>, environment: Record<string, string>) =>
      spawnSync('bash', ['-eo', 'pipefail', '-c', String(step?.run)], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', RESULTS: JSON.stringify(Object.fromEntries(Object.entries(results).map(([job, result]) => [job, typeof result === 'string' ? { result, outputs: {} } : result]))), ...environment },
      }).status
    const ran = { result: 'success', outputs: { e2e: 'true' } }
    // windows' two legs (live and renewal), each saying it ran.
    const windowsRan = { result: 'success', outputs: { e2e: 'true', part: 'renewal', live: 'true', renewal: 'true' } }
    const changes = (e2e: string): Result => ({ result: 'success', outputs: { e2e } })
    const base = { checks: 'success', panel: 'success', 'vscode-windows': 'success' }
    // A branch's push that changed nothing setup or the sandbox runs: the end-to-end steps skipped, install-only too.
    const skipped = { ...base, changes: changes('false'), macos: 'success', windows: 'success', 'windows-install-only': 'skipped' }
    expect(gate(skipped, { EVENT: 'push' })).toBe(0)
    // ... but changes itself is needed: not run, or failed, the push does not pass.
    expect(gate({ ...skipped, changes: 'skipped' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...skipped, changes: 'failure', windows: 'skipped', macos: 'skipped' }, { EVENT: 'push' })).toBe(1)
    // A branch that changed setup/ (or a push to main: changes says true there whatever changed): all three needed.
    const needed = { ...base, changes: changes('true'), macos: ran, windows: windowsRan, 'windows-install-only': 'success', 'dsh-install-compare': 'success' }
    expect(gate(needed, { EVENT: 'push' })).toBe(0)
    // Fieldbook's installer against npm ci runs, and is needed, where the end-to-end tests are.
    expect(gate({ ...needed, 'dsh-install-compare': 'skipped' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, 'dsh-install-compare': 'failure' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...skipped, 'dsh-install-compare': 'skipped' }, { EVENT: 'push' })).toBe(0)
    // Each of windows' legs must say it ran its part.
    expect(gate({ ...needed, windows: ran }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, windows: { result: 'success', outputs: { e2e: 'true', part: 'live', live: 'true' } } }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, windows: { result: 'success', outputs: { e2e: 'true', part: 'renewal', renewal: 'true' } } }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, 'windows-install-only': 'skipped' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, windows: 'success' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, macos: 'success' }, { EVENT: 'push' })).toBe(1)
    expect(gate({ ...needed, 'windows-install-only': 'failure' }, { EVENT: 'push' })).toBe(1)
    // A release: needed whatever changes said, by the jobs release.yml names and by the end-to-end steps' outputs;
    // windows runs every step on its runner (uninstall, then the install alone again: part all), install-only not.
    const releaseNeeds = String(release.jobs['ci']?.with?.['required'])
    const releaseRun = { ...base, changes: changes('true'), macos: ran, windows: { result: 'success', outputs: { e2e: 'true', part: 'all' } }, 'windows-install-only': 'skipped', 'dsh-install-compare': 'success', integration: 'success', privacy: 'success', 'setup-matrix': 'success' }
    expect(gate(releaseRun, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(0)
    expect(gate({ ...releaseRun, 'dsh-install-compare': 'skipped' }, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(1)
    expect(gate({ ...releaseRun, changes: changes('false') }, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(0)
    expect(gate({ ...releaseRun, changes: changes('false'), windows: 'success' }, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(1)
    expect(gate({ ...releaseRun, windows: ran }, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(1)
    expect(gate({ ...releaseRun, windows: { result: 'success', outputs: { e2e: 'true', part: 'setup' } } }, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(1)
    expect(gate({ ...releaseRun, changes: changes('false'), macos: 'success' }, { EVENT: 'push', REQUIRED: releaseNeeds })).toBe(1)
    // Run workflow with windows ticked: always needed.
    const dispatch = { checks: 'success', panel: 'success', changes: changes('true'), windows: windowsRan, 'windows-install-only': 'success', 'dsh-install-compare': 'success' }
    expect(gate(dispatch, { EVENT: 'workflow_dispatch', LIGHT: 'true', WINDOWS: 'true' })).toBe(0)
    expect(gate({ ...dispatch, 'dsh-install-compare': 'skipped' }, { EVENT: 'workflow_dispatch', LIGHT: 'true', WINDOWS: 'true' })).toBe(1)
    // The pin gate needs it, whatever else is ticked.
    const pinGate = { checks: 'success', panel: 'success', integration: 'success', privacy: 'success', 'dsh-install-compare': 'success' }
    expect(gate(pinGate, { EVENT: 'workflow_dispatch', LIGHT: 'true', PIN_GATE: 'true' })).toBe(0)
    expect(gate({ ...pinGate, 'dsh-install-compare': 'skipped' }, { EVENT: 'workflow_dispatch', LIGHT: 'true', PIN_GATE: 'true' })).toBe(1)
    expect(gate({ ...dispatch, 'windows-install-only': 'skipped' }, { EVENT: 'workflow_dispatch', LIGHT: 'true', WINDOWS: 'true' })).toBe(1)
    expect(gate({ ...dispatch, windows: 'success' }, { EVENT: 'workflow_dispatch', LIGHT: 'true', WINDOWS: 'true' })).toBe(1)
    // ... and without it, neither windows job.
    expect(gate({ checks: 'success', panel: 'success' }, { EVENT: 'workflow_dispatch', LIGHT: 'true' })).toBe(0)
  })

  // The changes job's own script, in a repository of its own: which pushes need the end-to-end tests.
  it('says the end-to-end tests are needed on main, a tag, a release and Run workflow, and on a branch that changed anything but the safe paths', () => {
    const step = (ci.jobs['changes']?.steps ?? []).find((each) => each.id === 'changes')
    const repo = mkdtempSync(join(tmpdir(), 'ci-changes-'))
    const git = (...args: string[]) => {
      const done = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' })
      if (done.status !== 0) throw new Error(done.stderr)
    }
    const commit = (file: string) => {
      mkdirSync(dirname(join(repo, file)), { recursive: true })
      writeFileSync(join(repo, file), `${file}\n`)
      git('add', '.')
      git('commit', '-q', '-m', file)
    }
    try {
      git('init', '-q', '-b', 'main')
      commit('README.md')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      const changes = (environment: Record<string, string>): string => {
        const output = `${repo}.output`
        writeFileSync(output, '')
        const done = spawnSync('bash', ['-eo', 'pipefail', '-c', String(step?.run)], { cwd: repo, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', GITHUB_OUTPUT: output, EVENT: 'push', REF: 'refs/heads/topic', BASE_REF: '', REQUIRED: '', ...environment } })
        if (done.status !== 0) return `failed: ${done.stderr}`
        return readFileSync(output, 'utf8').trim()
      }
      git('checkout', '-q', '-b', 'topic')
      commit('docs/guide.md')
      commit('docs/l\u00e9xico \u65e5\u672c.md')
      commit('extension/src/webview/panel.ts')
      commit('extension/test/vscode/suite.ts')
      commit('test/vm/run.sh')
      commit('CHANGELOG.md')
      // A docs-only (or panel-only) branch: skipped by design.
      expect(changes({})).toBe('e2e=false')
      expect(changes({ REF: 'refs/heads/main' })).toBe('e2e=true')
      expect(changes({ REF: 'refs/tags/v1.0.0' })).toBe('e2e=true')
      expect(changes({ REQUIRED: 'checks windows' })).toBe('e2e=true')
      expect(changes({ EVENT: 'workflow_dispatch' })).toBe('e2e=true')
      // A pull request, against its base.
      expect(changes({ EVENT: 'pull_request', REF: 'refs/pull/1/merge', BASE_REF: 'main' })).toBe('e2e=false')
      // Any commit of the branch since it left main counts, not only the last.
      commit('setup/cli/src/commands/setup.ts')
      commit('README.md.extra')
      expect(changes({})).toBe('e2e=true')
      expect(changes({ EVENT: 'pull_request', REF: 'refs/pull/1/merge', BASE_REF: 'main' })).toBe('e2e=true')
      // Anything outside the safe list runs them: what setup is made of, and anything new or unlisted.
      for (const file of ['shared/src/paths.ts', 'pin/pin.json', 'scripts/setup-folder.mjs', 'test/windows/run.ps1', 'test/macos/run.sh', '.github/workflows/ci.yml', '.github/actions/windows-runner/action.yml', 'extension/src/host/install/firstrun.ts', 'extension/src/shared/model.ts', 'package-lock.json', '.gitattributes', 'THIRD_PARTY_NOTICES.md', 'LICENSE', 'new-top-level.txt', 'docs.txt', 'extension/package.json', 'shared/src/r\u00e9sum\u00e9 \u65e5\u672c.ts']) {
        git('checkout', '-q', '-B', 'other', 'main')
        commit(file)
        expect(changes({}), file).toBe('e2e=true')
      }
      // A rename out of a listed path into a safe one: the path it left counts.
      git('checkout', '-q', '-B', 'other', 'main')
      commit('setup/cli/src/note.ts')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      mkdirSync(join(repo, 'docs'), { recursive: true })
      git('mv', 'setup/cli/src/note.ts', 'docs/note.md')
      git('commit', '-q', '-m', 'move')
      expect(changes({})).toBe('e2e=true')
      // Many changed files: still an answer (no early-closed pipe under pipefail).
      git('checkout', '-q', '-B', 'many', 'origin/main')
      mkdirSync(join(repo, 'setup', 'many'), { recursive: true })
      for (let i = 0; i < 3000; i += 1) writeFileSync(join(repo, 'setup', 'many', `f${i}.ts`), `${i}\n`)
      git('add', '.')
      git('commit', '-q', '-m', 'many')
      expect(changes({})).toBe('e2e=true')
      // Without main's history, it fails (and the gate with it) rather than say false.
      git('update-ref', '-d', 'refs/remotes/origin/main')
      expect(changes({})).toMatch(/^failed/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(`${repo}.output`, { force: true })
    }
  })

  it('gives each job only the permissions it needs', () => {
    expect(release.permissions).toEqual({})
    expect(Object.fromEntries(Object.entries(release.jobs).map(([name, job]) => [name, job.permissions]))).toEqual({
      settings: { actions: 'read' },
      artifacts: { contents: 'read' },
      rebuild: { contents: 'read' },
      ci: { contents: 'read' },
      draft: { actions: 'read', contents: 'write' },
      marketplace: { actions: 'read', 'id-token': 'write' },
      'open-vsx': { actions: 'read' },
    })
    expect(ci.permissions).toEqual({ contents: 'read' })
    for (const job of Object.values(ci.jobs)) expect(job.permissions).toBeUndefined()
  })

  it('builds only in jobs without a credential, and twice on two runners', () => {
    for (const name of ['settings', 'artifacts', 'rebuild']) {
      expect(release.jobs[name]?.environment, name).toBeUndefined()
      expect(Object.values(release.jobs[name]?.permissions ?? {}).filter((level) => level !== 'read'), name).toEqual([])
      expect(steps(name).flatMap((step) => Object.values(step.env ?? {})).filter((value) => /secrets\.|github\.token/.test(value) && name !== 'settings'), name).toEqual([])
    }
    expect(scripts('artifacts')).toMatch(/^npm run release:artifacts$/m)
    expect(scripts('rebuild')).toContain('npm run release:artifacts -- --once')
    expect(scripts('rebuild')).toContain('cmp "$RUNNER_TEMP/SHA256SUMS" dist/release/SHA256SUMS')
  })

  it('builds nothing where it holds a credential: it fetches the files, checks them first, and installs only vsce or ovsx', () => {
    for (const name of CREDENTIALED) {
      const first = steps(name)[0]
      expect(first?.run, name).toContain('actions/artifacts/$id/zip')
      expect(first?.run, name).toContain('sha256sum -c SHA256SUMS')
      expect(first?.env?.['SUMS'], name).toBe('${{ needs.artifacts.outputs.sums }}')
      const script = scripts(name)
      expect(script, name).not.toMatch(/release:artifacts|npm run|npm install|npx|build|GITHUB_ENV|GITHUB_PATH|NODE_OPTIONS/)
      for (const line of script.split('\n').filter((text) => /\bnpm ci\b/.test(text))) expect(line, name).toMatch(/^\s*PATH="\$RUNNER_TEMP\/node\/current\/bin:\$PATH" npm ci --ignore-scripts$/)
      for (const step of steps(name).filter((each) => each.run?.includes('npm ci'))) expect(step.run, name).toMatch(/cd "\$RUNNER_TEMP\/(vsce|ovsx)"/)
      expect(steps(name).map((step) => step.uses).filter((uses): uses is string => uses !== undefined && !uses.startsWith('actions/checkout@')), name).toEqual([])
    }
  })

  it('makes a draft, publishes only on a tag and not in a dry run, and only after the environment "release" is approved', () => {
    for (const name of CREDENTIALED) expect(release.jobs[name]?.if, name).toBe(ON_A_TAG_NOT_DRY)
    for (const name of ['settings', 'artifacts', 'rebuild', 'ci']) expect(release.jobs[name]?.if, name).toBeUndefined()
    for (const name of ['marketplace', 'open-vsx']) {
      expect(release.jobs[name]?.environment, name).toBe('release')
      expect(release.jobs[name]?.needs, name).toEqual(['settings', 'artifacts', 'draft'])
    }
    for (const name of ['settings', 'artifacts', 'rebuild', 'ci', 'draft']) expect(release.jobs[name]?.environment, name).toBeUndefined()
    expect(scripts('draft')).toMatch(/gh release create "\$TAG" --draft /)
    const everything = Object.keys(release.jobs).map(scripts).join('\n')
    expect(everything).not.toMatch(/gh release (edit|publish)|--draft=false|--latest/)
    expect(everything.match(/vsce" publish/g)).toHaveLength(1)
    expect(scripts('marketplace')).toContain('vsce" publish --oidc')
    expect(everything.match(/ovsx" publish/g)).toHaveLength(1)
    expect(scripts('open-vsx')).toContain('ovsx" publish')
    for (const name of ['marketplace', 'open-vsx']) {
      const publishing = steps(name).find((step) => /(vsce|ovsx)" publish/.test(step.run ?? ''))
      expect(publishing?.['working-directory'], name).toBe('${{ runner.temp }}/release')
    }
  })

  it('reads one secret, OVSX_TOKEN, in the Open VSX job only, through its environment', () => {
    const text = all['release.yml']?.text ?? ''
    expect([...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((found) => found[1])).toEqual(['OVSX_TOKEN'])
    const where = Object.entries(release.jobs).flatMap(([name, job]) => (job.steps ?? []).flatMap((step) => Object.entries(step.env ?? {}).filter(([, value]) => value.includes('secrets.')).map(([key]) => `${name} ${key}`)))
    expect(where).toEqual(['open-vsx OVSX_PAT'])
    expect(all['ci.yml']?.text).not.toMatch(/secrets\./)
  })

  it('checks the tag against the version, with the changelog dated, on a tag', () => {
    const version = steps('artifacts').find((step) => step.id === 'version')
    expect(version?.run).toContain('node scripts/version.mjs --release')
    expect(version?.run).toContain('"$REF_NAME" != "v$version"')
  })

  it.each(['vsce', 'ovsx'])('installs %s at an exact version, each package with its integrity', (tool) => {
    const folder = fileURLToPath(new URL(`../../scripts/${tool}/`, import.meta.url))
    const manifest = JSON.parse(readFileSync(`${folder}package.json`, 'utf8')) as { private?: boolean; dependencies?: Record<string, string> }
    expect(manifest.private).toBe(true)
    const name = tool === 'vsce' ? '@vscode/vsce' : 'ovsx'
    if (!existsSync(`${folder}package-lock.json`)) {
      // ovsx's is not made yet (it needs the registry): the Open VSX job refuses to publish until it is (RELEASING.md).
      expect(tool).toBe('ovsx')
      expect(manifest.dependencies ?? {}).toEqual({})
      return
    }
    expect(manifest.dependencies?.[name]).toMatch(/^\d+\.\d+\.\d+$/)
    if (tool === 'vsce') {
      const extension = JSON.parse(readFileSync(fileURLToPath(new URL('../../extension/package.json', import.meta.url)), 'utf8')) as { devDependencies: Record<string, string> }
      expect(manifest.dependencies?.[name]).toBe(extension.devDependencies['@vscode/vsce'])
    }
    const lock = JSON.parse(readFileSync(`${folder}package-lock.json`, 'utf8')) as { packages: Record<string, { version?: string; integrity?: string; resolved?: string }> }
    expect(lock.packages[`node_modules/${name}`]?.version).toBe(manifest.dependencies?.[name])
    const loose = Object.entries(lock.packages).filter(([path, entry]) => path !== '' && !(entry.integrity?.startsWith('sha512-') && entry.resolved?.startsWith('https://registry.npmjs.org/')))
    expect(loose.map(([path]) => path)).toEqual([])
  })
})
