import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeInstall } from '../../src/agent/install.ts'
import type { InstallRecord } from '../../src/agent/install.ts'
import { checkPlan, checkPlanCopy, checkPlanDump, checkPlanFiles, dumpProgram, NotSetUpError, onlyWarnings, planStart, webProgram, writePlanCopies } from '../../src/agent/plan.ts'
import { defaultConfig, saveConfig } from '../../src/config.ts'
import type { FieldbookConfig } from '../../src/config.ts'
import { generatePatch } from '../../src/patch.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'
import { sandboxFolders } from '../../src/sandbox-runner.ts'
import { parseServerCa, writeServerCa } from '../../src/server-ca.ts'

const PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
const GUARD = fileURLToPath(new URL('../../dsh-plugins/fieldbook-guard.mjs', import.meta.url))
const GOOD_DUMP = fileURLToPath(new URL('../fixtures/dump-good.yml', import.meta.url))

let root = ''
let paths: FieldbookPaths
let dshRoot = ''

/**
 * A stand-in for dsh: install.json's "node" is /bin/sh, and dsh's launcher a shell script, so the dump program runs
 * `sh <launcher> web --patch FILE --dump-config`. It prints what the test asks for.
 */
function fakeDsh(script: string): void {
  writeFileSync(join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), script)
}

function install(sandbox: InstallRecord['sandbox']): Promise<void> {
  return writeInstall(paths.installJson, { version: 1, node: { path: '/bin/sh', version: '24.22.3' }, dsh: { root: dshRoot, version: '0.2.2-rc.5' }, core: { pin: PIN, guard: GUARD }, sandbox })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-plan-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
  dshRoot = join(root, 'dsh')
  const packageDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(join(packageDir, 'lib'), { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5', bin: { dsh: 'lib/bin.js' } }))
  fakeDsh('exit 0\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const ENV = { HOME: '/home/you', PATH: '/usr/bin:/bin', DSH_PERMISSION_MODE: 'danger-full-access' }

describe('planStart', () => {
  it('says Fieldbook is not set up without install.json or config.json', async () => {
    await expect(planStart({ paths, appVersion: '0.1.0', env: ENV })).rejects.toThrow(NotSetUpError)
    await install(null)
    await expect(planStart({ paths, appVersion: '0.1.0', env: ENV })).rejects.toThrow(/config\.json does not exist\. Run fieldbook setup\./)
  })

  it('generates the patch from config.json, with the sandbox script for its setting of the network where bwrap works', async () => {
    const config: FieldbookConfig = defaultConfig('YOUR-SERVER.local')
    await saveConfig(paths.configJson, config)
    await install({ bwrap: '/usr/bin/bwrap', extraSockets: ['/var/lib/x/socket'] })
    // Whatever the patch file holds, the plan's comes from config.json.
    mkdirSync(paths.configDir, { recursive: true })
    writeFileSync(paths.patchFile, '- {id: llm-deepseek, disabled: false}\n')
    const plan = await planStart({ paths, appVersion: '0.1.0', env: ENV })
    // "Ask per site", the default: with the proxy's folder, and the Node that runs dsh for its forwarder.
    const sandbox = { bwrapPath: '/usr/bin/bwrap', ...sandboxFolders(paths), home: '/home/you', socketsFile: join(paths.dataDir, 'hidden-sockets'), linkedFile: join(paths.dataDir, 'linked-files'), proxy: { socketsDir: join(paths.dataDir, 'proxy'), nodePath: plan.nodePath } }
    expect(plan.sandbox).toEqual(sandbox)
    // The guard dsh loads is its own copy, in the data folder; the one installed with the core is checked.
    expect(plan.patch).toBe(generatePatch(config, { appVersion: '0.1.0', sandboxRunner: sandbox, guardPlugin: join(paths.dataDir, 'guard', 'fieldbook-guard.mjs') }))
    expect(plan).toMatchObject({ guardPlugin: join(paths.dataDir, 'guard', 'fieldbook-guard.mjs'), guardSource: GUARD })
    expect(plan.sockets).toEqual(['/var/lib/x/socket'])
    // Sockets added to install.json change nothing in the patch, nor the agent's configuration: the script reads them.
    await install({ bwrap: '/usr/bin/bwrap', extraSockets: ['/var/lib/x/socket', '/srv/new.sock'] })
    expect((await planStart({ paths, appVersion: '0.1.0', env: ENV })).configHash).toBe(plan.configHash)
    await install({ bwrap: '/usr/bin/bwrap', extraSockets: ['/var/lib/x/socket'] })
    // The same from a terminal whose runtime folder is another (in /run): the patch, and so the agent's configuration.
    const elsewhere = await planStart({ paths: { ...paths, runDir: '/run/user/1000/fieldbook-0123456789abcdef' }, appVersion: '0.1.0', env: ENV })
    expect(elsewhere.patch).toBe(plan.patch)
    expect(elsewhere.configHash).toBe(plan.configHash)
    expect(plan.providerBaseUrl).toBe('http://YOUR-SERVER.local:8080/v1')
    expect(plan).toMatchObject({ dshVersion: '0.2.2-rc.5', nodeVersion: '24.22.3', nodePath: '/bin/sh', cwd: paths.runDir })
    // dsh's environment: nothing that reconfigures it, and Fieldbook's own settings.
    expect(plan.dshEnv['DSH_PERMISSION_MODE']).toBeUndefined()
    expect(plan.dshEnv).toMatchObject({ DSH_HOME: paths.dshHome, DSH_AGENTS_HOME: paths.agentsHome, no_proxy: 'your-server.local' })
    expect(plan.environment.removed).toEqual(['DSH_PERMISSION_MODE'])
    // The script failed with "allow" here: dsh's own sandbox with that setting.
    await saveConfig(paths.configJson, { ...config, options: { ...config.options, commandsNetwork: 'allow' } })
    await install({ bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: { allow: 'bwrap: no' } })
    const allow = await planStart({ paths, appVersion: '0.1.0', env: ENV })
    expect(allow.sandbox).toBeUndefined()
    expect(allow.configHash).not.toBe(plan.configHash)
  })

  it('runs dsh from the runtime folder, with the copy of the patch it is given', async () => {
    await saveConfig(paths.configJson, defaultConfig('https://YOUR-SERVER.local'))
    await install(null)
    const plan = await planStart({ paths, appVersion: '0.1.0', env: ENV })
    const launcher = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    expect(dumpProgram(plan, '/run/copy.yml')).toMatchObject({ command: '/bin/sh', args: ['--use-system-ca', launcher, 'web', '--patch', '/run/copy.yml', '--dump-config'], cwd: paths.runDir })
    expect(webProgram(plan, '/run/copy.yml').args).toEqual(['--use-system-ca', launcher, 'web', '--patch', '/run/copy.yml', '--no-open', '--port', '0'])
  })
})

describe('the checks of a plan', () => {
  async function plan(): Promise<Awaited<ReturnType<typeof planStart>>> {
    await saveConfig(paths.configJson, defaultConfig('YOUR-SERVER.local'))
    await install(null)
    mkdirSync(paths.runDir, { recursive: true })
    return planStart({ paths, appVersion: '0.1.0', env: ENV })
  }

  it("checks dsh's own account of what it would start with: the dump, here one made for the sandbox script", async () => {
    const made = await plan()
    fakeDsh(`cat '${GOOD_DUMP}'\n`)
    const checked = await checkPlanDump(made, join(root, 'copy.yml'))
    expect(checked.dumpFailed).toBe(false)
    // The good dump carries a sandbox script that this plan, without bwrap, does not state.
    expect(checked.result.ok).toBe(false)
    expect(checked.result.findings.map((finding) => finding.code)).toContain('sandbox-runner')
  })

  it('says when dsh could not make its dump, with what it printed and no token', async () => {
    const made = await plan()
    fakeDsh("echo 'cannot read lls_TESTTEST_0123456789 here' >&2\nexit 3\n")
    const checked = await checkPlanDump(made, join(root, 'copy.yml'))
    expect(checked.dumpFailed).toBe(true)
    expect(checked.result.findings).toEqual([{ code: 'dump-failed', message: 'dsh --dump-config ended with exit code 3: cannot read <hidden> here' }])
  })

  it("refuses a .env in the folder dsh starts in before it asks dsh for anything", async () => {
    const made = await plan()
    fakeDsh(`echo ran > '${join(root, 'ran')}'\n`)
    writeFileSync(join(paths.runDir, '.env'), 'DSH_PERMISSION_MODE=danger-full-access\n')
    expect((await checkPlanFiles(paths, made)).findings.map((finding) => finding.code)).toEqual(['env-file'])
    const checked = await checkPlan(paths, made, join(root, 'copy.yml'))
    expect(checked.result.ok).toBe(false)
    expect(checked.result.findings.map((finding) => finding.code)).toEqual(['env-file'])
    expect(() => readFileSync(join(root, 'ran'))).toThrow()
  })
})

describe.skipIf(spawnSync('openssl', ['version']).status !== 0)("the server's certificate authority in a plan", () => {
  /** A throwaway authority, as config.json would name it, written where the plan looks for it. */
  async function withAuthority(): Promise<{ sha256: string; file: string }> {
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(root, 'ca.key'), '-out', join(root, 'ca.pem'), '-days', '2', '-subj', '/CN=throwaway authority', '-addext', 'basicConstraints=critical,CA:TRUE'])
    expect(made.status).toBe(0)
    const ca = parseServerCa(readFileSync(join(root, 'ca.pem'), 'utf8'))
    const url = 'https://YOUR-SERVER.local:8443'
    await saveConfig(paths.configJson, { ...defaultConfig(url), server: { url, caSha256: ca.sha256 } })
    await writeServerCa(paths.serverCa(ca.sha256), ca)
    await install(null)
    mkdirSync(paths.runDir, { recursive: true })
    return { sha256: ca.sha256, file: paths.serverCa(ca.sha256) }
  }

  it("names the file config.json names to the guard's row, never in dsh's environment, and counts it in the plan", async () => {
    const { sha256, file } = await withAuthority()
    const plan = await planStart({ paths, appVersion: '0.1.0', env: { ...ENV, NODE_EXTRA_CA_CERTS: '/tmp/theirs.pem' } })
    expect(plan.serverCa).toEqual({ file, sha256 })
    expect(Object.keys(plan.dshEnv).filter((name) => name.toUpperCase() === 'NODE_EXTRA_CA_CERTS')).toEqual([])
    expect(Object.values(plan.dshEnv).filter((value) => value.includes(file) || value.includes('server-ca'))).toEqual([])
    expect(plan.environment.removed).toContain('NODE_EXTRA_CA_CERTS')
    expect(plan.patch).toContain(['    - id: fieldbook-guard', `      name: "${plan.guardPlugin}"`, '      config:', '        serverCa:', `          file: "${file}"`, `          sha256: "${sha256}"`].join('\n'))
    // Another certificate in its place changes the plan's fingerprint, so a running agent is restarted.
    const before = plan.configHash
    writeFileSync(file, readFileSync(GUARD).subarray(0, 10))
    expect((await planStart({ paths, appVersion: '0.1.0', env: ENV })).configHash).not.toBe(before)
  })

  it('refuses to start dsh with a file that others may change, or that is not the one config.json names, before dsh runs', async () => {
    const { file } = await withAuthority()
    const plan = await planStart({ paths, appVersion: '0.1.0', env: ENV })
    fakeDsh(`echo ran > '${join(root, 'ran')}'\n`)
    await writePlanCopies(plan, join(paths.runDir, 'copy.yml'))
    expect(await checkPlanCopy(plan, join(paths.runDir, 'copy.yml'))).toEqual([])
    chmodSync(file, 0o644)
    const open = await checkPlan(paths, plan, join(paths.runDir, 'copy.yml'))
    expect(open.result.ok).toBe(false)
    expect(open.result.findings.map((finding) => finding.code)).toEqual(['server-ca-mode'])
    chmodSync(file, 0o600)
    writeFileSync(file, readFileSync(join(root, 'ca.pem'), 'utf8').replace('MII', 'MIJ'), { mode: 0o600 })
    expect((await checkPlanCopy(plan, join(paths.runDir, 'copy.yml'))).map((finding) => finding.code)).toEqual([expect.stringMatching(/^server-ca-(changed|unreadable)$/)])
    expect(() => readFileSync(join(root, 'ran'))).toThrow()
  })

  it("on Windows, warns that who may reach the copies, their folders and the authority was not checked, and does not stop the start for it", async () => {
    const { file } = await withAuthority()
    const plan = await planStart({ paths, appVersion: '0.1.0', env: ENV })
    const copy = join(paths.runDir, 'copy.yml')
    await writePlanCopies(plan, copy)
    // As Windows reports any file another account may reach, or not: the mode means nothing there.
    for (const opened of [file, copy, plan.guardPlugin]) chmodSync(opened, 0o666)
    expect((await checkPlanCopy(plan, copy)).map((finding) => finding.code)).toContain('patch-copy')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const findings = await checkPlanCopy(plan, copy)
      expect(findings.map((finding) => [finding.code, finding.warning])).toEqual(Array.from({ length: 5 }, () => ['access-not-checked', true]))
      expect(findings.map((finding) => finding.message).join('\n')).toContain(`${file}, the server's certificate authority, was not checked`)
      expect(onlyWarnings(findings)).toBe(true)
      // What is in them is still checked: a changed copy stops the start.
      writeFileSync(copy, `${plan.patch}# more\n`)
      expect(onlyWarnings(await checkPlanCopy(plan, copy))).toBe(false)
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform)
    }
    expect(process.platform).toBe('linux')
  })
})
