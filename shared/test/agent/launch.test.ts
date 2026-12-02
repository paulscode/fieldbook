import { describe, expect, it } from 'vitest'
import { agentConfigHash, dshDumpCommand, dshEnvironment, dshWebCommand, readyUrlIn, serverHostName } from '../../src/agent/launch.ts'
import { defaultConfig } from '../../src/config.ts'

const HOMES = { dshHome: '/home/you/.local/share/fieldbook/dsh-home', agentsHome: '/home/you/.local/share/fieldbook/agents-home' }

describe("dsh's environment", () => {
  const person = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/you',
    LANG: 'en_GB.UTF-8',
    HTTPS_PROXY: 'http://proxy.example:3128',
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_HOME: '/home/you/.dsh',
    dsh_profile: 'web',
    DEEPSEEK_API_KEY: 'TESTTEST-not-a-key',
    DEEPSEEK_BASE_URL: 'http://192.0.2.1/',
    DeepSeek_Search_Base_URL: 'http://192.0.2.2/',
    OUTCROP_API_KEY: 'lls_TESTTEST_not_a_token',
    FIELDBOOK_AGENT_STARTED_BY: 'vscode',
    EMPTY: '',
    GONE: undefined,
  }

  it("is the person's own, less every DSH_ and DEEPSEEK_ variable, the token's name and the supervisor's own note, in any letter case", () => {
    const env = dshEnvironment(person, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' })
    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/you',
      LANG: 'en_GB.UTF-8',
      HTTPS_PROXY: 'http://proxy.example:3128',
      EMPTY: '',
      DSH_HOME: HOMES.dshHome,
      DSH_AGENTS_HOME: HOMES.agentsHome,
      DSH_TELEMETRY_MODE: 'DISABLED',
      DSH_TELEMETRY_DISABLED: '1',
      no_proxy: 'your-server.local',
      NO_PROXY: 'your-server.local',
    })
  })

  it("adds the server's host name to no_proxy and NO_PROXY, keeping what each had", () => {
    const env = dshEnvironment({ no_proxy: 'localhost, .corp.example', NO_PROXY: 'localhost' }, { ...HOMES, serverUrl: 'https://YOUR-SERVER.local' })
    expect(env['no_proxy']).toBe('localhost,.corp.example,your-server.local')
    expect(env['NO_PROXY']).toBe('localhost,your-server.local')
  })

  it('starts each from the other when only one is set, so that the lower-case one dsh reads first loses nothing', () => {
    const env = dshEnvironment({ NO_PROXY: 'intranet.example' }, { ...HOMES, serverUrl: 'http://127.0.0.1:18188' })
    expect(env['no_proxy']).toBe('intranet.example,127.0.0.1')
    expect(env['NO_PROXY']).toBe('intranet.example,127.0.0.1')
  })

  it('does not list the host twice', () => {
    const env = dshEnvironment({ no_proxy: 'your-server.local' }, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' })
    expect(env['no_proxy']).toBe('your-server.local')
  })

  it('writes an IPv6 server without its brackets', () => {
    expect(serverHostName('http://[fd00::1]:8080')).toBe('fd00::1')
    expect(dshEnvironment({}, { ...HOMES, serverUrl: 'http://[fd00::1]:8080' })['no_proxy']).toBe('fd00::1')
  })
})

describe("dsh's command line", () => {
  const options = { nodePath: '/opt/node/bin/node', launcher: '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js', patchFile: '/home/you/.config/fieldbook/dsh.patch.yml' }

  it("puts the launcher's flags before the app's, with an absolute patch and port 0", () => {
    expect(dshWebCommand({ ...options, serverUrl: 'http://YOUR-SERVER.local:8080' })).toEqual({
      command: '/opt/node/bin/node',
      args: [options.launcher, 'web', '--patch', options.patchFile, '--no-open', '--port', '0'],
    })
    expect(dshDumpCommand({ ...options, serverUrl: 'http://YOUR-SERVER.local:8080' })).toEqual({
      command: '/opt/node/bin/node',
      args: [options.launcher, 'web', '--patch', options.patchFile, '--dump-config'],
    })
  })

  it("trusts the system's certificates when the server is HTTPS", () => {
    expect(dshWebCommand({ ...options, serverUrl: 'https://YOUR-SERVER.local' }).args.slice(0, 2)).toEqual(['--use-system-ca', options.launcher])
    expect(dshDumpCommand({ ...options, serverUrl: 'https://YOUR-SERVER.local' }).args[0]).toBe('--use-system-ca')
  })
})

describe("dsh's ready line", () => {
  const token = 'TESTTEST_abcdefghijklmnopqrstuvwxyz0123456789-_'

  it('gives the sign-in URL from the line, among other output', () => {
    expect(readyUrlIn(`some warning\ndsh web: http://127.0.0.1:41234/?token=${token}\n`)).toBe(`http://127.0.0.1:41234/?token=${token}`)
    expect(readyUrlIn(`dsh web: http://127.0.0.1:41234/?token=${token}\r\n`)).toBe(`http://127.0.0.1:41234/?token=${token}`)
  })

  it('is not fooled by an address elsewhere, half a line, or another line of dsh web', () => {
    expect(readyUrlIn(`dsh web: http://192.0.2.1:41234/?token=${token}\n`)).toBeUndefined()
    expect(readyUrlIn(`dsh web: http://127.0.0.1:41234/?tok`)).toBeUndefined()
    expect(readyUrlIn('dsh web: opening the default browser; pass --no-open to disable\n')).toBeUndefined()
    expect(readyUrlIn(`log: dsh web: http://127.0.0.1:41234/?token=${token}\n`)).toBeUndefined()
  })
})

describe('agentConfigHash', () => {
  const facts = { config: defaultConfig('YOUR-SERVER.local'), dshVersion: '0.2.2-rc.5', nodeVersion: '24.22.3', patch: '- id: x\n' }

  it('is the same for the same facts, and changes with any of them', () => {
    const base = agentConfigHash(facts)
    expect(agentConfigHash({ ...facts })).toBe(base)
    expect(agentConfigHash({ ...facts, patch: '- id: y\n' })).not.toBe(base)
    expect(agentConfigHash({ ...facts, dshVersion: '0.2.3' })).not.toBe(base)
    expect(agentConfigHash({ ...facts, nodeVersion: '24.0.0' })).not.toBe(base)
    expect(agentConfigHash({ ...facts, config: defaultConfig('OTHER-SERVER.local') })).not.toBe(base)
  })
})
