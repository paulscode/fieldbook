import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentEnvironment, findInstall, pathsFor, supervisorCommand } from '../../src/host/install/find.ts'
import { checkVersion, compareVersions, SUPPORTED_DSH_VERSIONS } from '../../src/host/install/versions.ts'

describe('the dsh versions this extension works with', () => {
  it('is the pin it was built from', () => {
    expect(SUPPORTED_DSH_VERSIONS).toEqual(['0.2.2-rc.5'])
  })

  it('orders versions as semantic versions, pre-releases before their release', () => {
    const sorted = ['0.2.3-alpha.3', '0.2.2', '0.2.2-rc.10', '0.2.2-rc.5', '0.2.1', '0.2.2-rc.9', '0.10.0'].sort(compareVersions)
    expect(sorted).toEqual(['0.2.1', '0.2.2-rc.5', '0.2.2-rc.9', '0.2.2-rc.10', '0.2.2', '0.2.3-alpha.3', '0.10.0'])
    expect(compareVersions('0.2.2-rc.5', 'v0.2.2-rc.5')).toBe(0)
    expect(compareVersions('nonsense', '0.2.2')).toBeNaN()
  })

  it('says whether an installed version is the one, an older one, or an untested one', () => {
    expect(checkVersion('0.2.2-rc.5')).toEqual({ kind: 'supported' })
    expect(checkVersion('0.2.2-rc.4')).toEqual({ kind: 'older', installed: '0.2.2-rc.4', wanted: '0.2.2-rc.5' })
    expect(checkVersion('0.2.1')).toEqual({ kind: 'older', installed: '0.2.1', wanted: '0.2.2-rc.5' })
    expect(checkVersion('0.2.3-alpha.3')).toEqual({ kind: 'untested', installed: '0.2.3-alpha.3', wanted: '0.2.2-rc.5' })
    expect(checkVersion('latest')).toEqual({ kind: 'untested', installed: 'latest', wanted: '0.2.2-rc.5' })
  })
})

describe('finding the install', () => {
  let root: string | undefined
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
    root = undefined
  })

  function home(): { paths: ReturnType<typeof pathsFor>['paths']; env: NodeJS.ProcessEnv } {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-install-'))
    return pathsFor({ HOME: join(root, 'home') }, root)
  }

  function install(paths: ReturnType<typeof pathsFor>['paths'], version: string, core: object = { pin: '/x/pin', guard: '/x/core/dsh-plugins/fieldbook-guard.mjs' }): void {
    mkdirSync(dirname(paths.installJson), { recursive: true })
    writeFileSync(paths.installJson, JSON.stringify({ version: 1, node: { path: '/usr/bin/node', version: '24.22.3' }, dsh: { root: '/x/dsh', version }, core, sandbox: null }))
  }

  it('says when setup has not been run', async () => {
    const { paths, env } = home()
    expect(await findInstall(paths, env)).toEqual({ kind: 'not-installed' })
  })

  it('says when the agent needs an update, or is one this extension does not know', async () => {
    const { paths, env } = home()
    install(paths, '0.2.2-rc.3')
    expect(await findInstall(paths, env)).toEqual({ kind: 'needs-update', installed: '0.2.2-rc.3', wanted: '0.2.2-rc.5' })
    install(paths, '0.3.0')
    expect(await findInstall(paths, env)).toMatchObject({ kind: 'untested', installed: '0.3.0' })
  })

  it('says what is wrong with an install it cannot use', async () => {
    const { paths, env } = home()
    mkdirSync(dirname(paths.installJson), { recursive: true })
    writeFileSync(paths.installJson, '{not json')
    expect(await findInstall(paths, env)).toMatchObject({ kind: 'broken', message: expect.stringContaining('Run fieldbook setup again') })
    // From a setup before the guard plugin: setup again installs it.
    install(paths, '0.2.2-rc.5', { pin: '/x/pin' })
    expect(await findInstall(paths, env)).toEqual({ kind: 'broken', message: `${paths.installJson} does not say where Fieldbook's guard is. Run fieldbook setup again.` })
    install(paths, '0.2.2-rc.5')
    expect(await findInstall(paths, env)).toMatchObject({ kind: 'broken', message: expect.stringContaining("Fieldbook's command is missing") })
  })

  it("starts the agent with the fieldbook command setup installed, in the person's environment", async () => {
    const { paths, env } = home()
    install(paths, '0.2.2-rc.5')
    mkdirSync(dirname(paths.binLink), { recursive: true })
    writeFileSync(paths.binLink, '#!/bin/sh\n')
    chmodSync(paths.binLink, 0o755)
    const found = await findInstall(paths, env)
    expect(found).toMatchObject({ kind: 'ok', supervisor: { command: paths.binLink, args: ['agent', 'serve'] } })
    expect(found.kind === 'ok' && found.supervisor.env?.['FIELDBOOK_HOME']).toBe(root)
  })

  it("on Windows starts the agent with Fieldbook's node.exe through agent launch, never the .cmd, without Node's trust variables", async () => {
    const { paths, env } = home()
    const core = join(root ?? '', 'core', 'fieldbook.js')
    const node = join(root ?? '', 'node.exe')
    mkdirSync(dirname(paths.installJson), { recursive: true })
    writeFileSync(paths.installJson, JSON.stringify({ version: 1, node: { path: node, version: '24.22.3' }, dsh: { root: '/x/dsh', version: '0.2.2-rc.5' }, core: { pin: '/x/pin', guard: '/x/g.mjs', file: core, version: '0.1.0' }, sandbox: null }))
    mkdirSync(dirname(paths.binLink), { recursive: true })
    writeFileSync(paths.binLink, '@echo off\r\n')
    // node.exe and the core are needed as well as the command.
    expect(await findInstall(paths, env, 'win32')).toMatchObject({ kind: 'broken', message: expect.stringContaining(node) })
    writeFileSync(node, '')
    mkdirSync(dirname(core), { recursive: true })
    writeFileSync(core, '')
    const found = await findInstall(paths, { ...env, NODE_OPTIONS: '--require x', node_extra_ca_certs: '/x.pem', VSCODE_PID: '1' }, 'win32')
    expect(found).toMatchObject({ kind: 'ok', supervisor: { command: node, args: [core, 'agent', 'launch'], launcher: true } })
    const passed = found.kind === 'ok' ? (found.supervisor.env ?? {}) : {}
    expect(Object.keys(passed).filter((name) => /^(node_options|node_extra_ca_certs|vscode_pid)$/i.test(name))).toEqual([])
    expect(passed['FIELDBOOK_HOME']).toBe(root)
  })

  it("leaves VS Code's own variables out of the agent's environment", () => {
    const env = agentEnvironment({ PATH: '/usr/bin', HOME: '/home/you', VSCODE_IPC_HOOK_CLI: '/run/user/1000/vscode.sock', ELECTRON_RUN_AS_NODE: '1', VSCODE_PID: '42', FIELDBOOK_AGENT_STARTED_BY: 'cli' })
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/you' })
    expect(supervisorCommand(pathsFor({ HOME: '/home/you' }, '').paths, { HOME: '/home/you' }).command).toBe('/home/you/.local/bin/fieldbook')
  })
})
