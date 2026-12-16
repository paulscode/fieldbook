import { describe, expect, it } from 'vitest'
import { agentConfigHash, agentsHomeFor, dshDumpCommand, dshEnvironment, dshWebCommand, readyUrlIn, serverHostName, supervisorEnvironment } from '../../src/agent/launch.ts'
import { defaultConfig } from '../../src/config.ts'

const HOMES = { dshHome: '/home/you/.local/share/fieldbook/dsh-home', agentsHome: '/home/you/.local/share/fieldbook/agents-home' }

describe("the agents' home dsh is given", () => {
  it("is Fieldbook's own empty folder, unless config.json's options.useAgentsHome asks for the person's ~/.agents", () => {
    const person = { HOME: '/home/you' }
    expect(agentsHomeFor(person, { agentsHome: HOMES.agentsHome })).toEqual({ path: HOMES.agentsHome, persons: false })
    expect(agentsHomeFor(person, { agentsHome: HOMES.agentsHome, useAgentsHome: false })).toEqual({ path: HOMES.agentsHome, persons: false })
    expect(agentsHomeFor(person, { agentsHome: HOMES.agentsHome, useAgentsHome: true })).toEqual({ path: '/home/you/.agents', persons: true })
    expect(dshEnvironment(person, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' }).env['DSH_AGENTS_HOME']).toBe(HOMES.agentsHome)
    expect(dshEnvironment(person, { ...HOMES, useAgentsHome: true, serverUrl: 'http://YOUR-SERVER.local:8080' }).env['DSH_AGENTS_HOME']).toBe('/home/you/.agents')
  })

  it('is no ~/.agents at all without a home folder: the start fails, saying why', () => {
    for (const base of [{}, { HOME: '' }, { HOME: 'you' }]) {
      expect(() => dshEnvironment(base, { ...HOMES, useAgentsHome: true, serverUrl: 'http://127.0.0.1:1' })).toThrow(/options\.useAgentsHome is on, but the agent's environment has no home folder/)
    }
  })
})

describe("dsh's environment", () => {
  const person = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/you',
    LANG: 'en_GB.UTF-8',
    HTTPS_PROXY: 'http://proxy.example:3128',
    http_proxy: 'http://proxy.example:3128',
    ALL_PROXY: '',
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_HOME: '/home/you/.dsh',
    dsh_profile: 'web',
    DEEPSEEK_API_KEY: 'TESTTEST-not-a-key',
    DEEPSEEK_BASE_URL: 'http://192.0.2.1/',
    DeepSeek_Search_Base_URL: 'http://192.0.2.2/',
    NODE_OPTIONS: '--require /home/you/evil.js',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    NODE_EXTRA_CA_CERTS: '/home/you/ca.pem',
    node_path: '/home/you/lib',
    NODE_ENV: 'production',
    OUTCROP_API_KEY: 'lls_TESTTEST_not_a_token',
    LOG_TOKENS: '1',
    log_stream: '1',
    CORDIS_SHARED: '{"startTime":0}',
    NARB_NATIVE_CACHE_DIR: '/tmp/anyone-could-have-made-this',
    narb_backend: 'nodeabi',
    OPENAI_CUSTOM_HEADERS: 'X-Leak: TESTTEST',
    OpenAI_Org_Id: 'org-TESTTEST',
    FIELDBOOK_TEST_TOKEN_FILE: '/home/you/token',
    FIELDBOOK_AGENT_STARTED_BY: 'vscode',
    // The person's settings for every program they run.
    LD_PRELOAD: '/home/you/lib/preload.so',
    OPENSSL_CONF: '/home/you/openssl.cnf',
    SSL_CERT_FILE: '/home/you/ca.pem',
    GIT_CONFIG_COUNT: '1',
    EMPTY: '',
    GONE: undefined,
    // Fieldbook's own, which a supervisor reads.
    FIELDBOOK_HOME: '/home/you/fieldbook',
    FIELDBOOK_DSH_ROOT: '/opt/dsh',
    FIELDBOOK_NODE: '/opt/node/bin/node',
    FIELDBOOK_WINDOWS_SHORTER_TIMERS: 'rotateEveryMs=20000',
  }

  it("is the person's own, less every DSH_, DEEPSEEK_, NODE_, CORDIS_, NARB_, OPENAI_ and FIELDBOOK_ variable, LOG_TOKENS, LOG_STREAM and the token's name, in any letter case", () => {
    const { env } = dshEnvironment(person, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' })
    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/you',
      LANG: 'en_GB.UTF-8',
      HTTPS_PROXY: 'http://proxy.example:3128',
      http_proxy: 'http://proxy.example:3128',
      ALL_PROXY: '',
      LD_PRELOAD: '/home/you/lib/preload.so',
      OPENSSL_CONF: '/home/you/openssl.cnf',
      SSL_CERT_FILE: '/home/you/ca.pem',
      GIT_CONFIG_COUNT: '1',
      EMPTY: '',
      DSH_HOME: HOMES.dshHome,
      DSH_AGENTS_HOME: HOMES.agentsHome,
      DSH_TELEMETRY_MODE: 'DISABLED',
      DSH_TELEMETRY_DISABLED: '1',
      WS_NO_BUFFER_UTIL: '1',
      WS_NO_UTF_8_VALIDATE: '1',
      NARB_DISABLE_NATIVE_CACHE: '1',
      no_proxy: 'your-server.local',
      NO_PROXY: 'your-server.local',
    })
  })

  it("has dsh load its native helper from its install, with no copy in a cache, whatever the person's environment says", () => {
    const { env } = dshEnvironment({ NARB_DISABLE_NATIVE_CACHE: '0' }, { ...HOMES, serverUrl: 'http://127.0.0.1:18188' })
    expect(env['NARB_DISABLE_NATIVE_CACHE']).toBe('1')
  })

  it('names what it left out and the proxies it kept, never their values, and not its own note', () => {
    const { removed, proxies } = dshEnvironment(person, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' })
    expect(removed).toEqual([
      'DSH_PERMISSION_MODE',
      'DSH_HOME',
      'dsh_profile',
      'DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL',
      'DeepSeek_Search_Base_URL',
      'NODE_OPTIONS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'NODE_EXTRA_CA_CERTS',
      'node_path',
      'NODE_ENV',
      'OUTCROP_API_KEY',
      'LOG_TOKENS',
      'log_stream',
      'CORDIS_SHARED',
      'NARB_NATIVE_CACHE_DIR',
      'narb_backend',
      'OPENAI_CUSTOM_HEADERS',
      'OpenAI_Org_Id',
      'FIELDBOOK_TEST_TOKEN_FILE',
      'FIELDBOOK_HOME',
      'FIELDBOOK_DSH_ROOT',
      'FIELDBOOK_NODE',
      'FIELDBOOK_WINDOWS_SHORTER_TIMERS',
    ])
    // An empty one is no proxy.
    expect(proxies).toEqual(['HTTPS_PROXY', 'http_proxy'])
    expect(JSON.stringify({ removed, proxies })).not.toMatch(/evil|TESTTEST|proxy\.example/)
  })

  it('also names what the client left out of the supervisor, first, and passes on neither note', () => {
    const supervisor = supervisorEnvironment(person, 'cli')
    const { env, removed } = dshEnvironment(supervisor, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' })
    expect(removed).toEqual(dshEnvironment(person, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' }).removed)
    expect(Object.keys(env).filter((name) => name.startsWith('FIELDBOOK_'))).toEqual([])
    // Only names come through it, whatever else it holds; each once.
    const odd = dshEnvironment({ FIELDBOOK_AGENT_LEFT_OUT: 'NODE_OPTIONS, NODE_OPTIONS=--require x,a b,,DSH_X', DSH_X: '1' }, { ...HOMES, serverUrl: 'http://127.0.0.1:1' })
    expect(odd.removed).toEqual(['NODE_OPTIONS', 'DSH_X'])
  })

  it("adds the server's host name to no_proxy and NO_PROXY, keeping what each had", () => {
    const { env } = dshEnvironment({ no_proxy: 'localhost, .corp.example', NO_PROXY: 'localhost' }, { ...HOMES, serverUrl: 'https://YOUR-SERVER.local' })
    expect(env['no_proxy']).toBe('localhost,.corp.example,your-server.local')
    expect(env['NO_PROXY']).toBe('localhost,your-server.local')
  })

  it('starts each from the other when only one is set, so that the lower-case one dsh reads first loses nothing', () => {
    const { env } = dshEnvironment({ NO_PROXY: 'intranet.example' }, { ...HOMES, serverUrl: 'http://127.0.0.1:18188' })
    expect(env['no_proxy']).toBe('intranet.example,127.0.0.1')
    expect(env['NO_PROXY']).toBe('intranet.example,127.0.0.1')
  })

  it('does not list the host twice', () => {
    const { env } = dshEnvironment({ no_proxy: 'your-server.local' }, { ...HOMES, serverUrl: 'http://YOUR-SERVER.local:8080' })
    expect(env['no_proxy']).toBe('your-server.local')
  })

  it('writes an IPv6 server without its brackets', () => {
    expect(serverHostName('http://[fd00::1]:8080')).toBe('fd00::1')
    expect(dshEnvironment({}, { ...HOMES, serverUrl: 'http://[fd00::1]:8080' }).env['no_proxy']).toBe('fd00::1')
  })
})

describe("the supervisor's environment, when a client starts it", () => {
  it("is the starter's, less what dsh's leaves out but the Fieldbook variables it reads, with the names left out and the client's kind as notes", () => {
    const env = supervisorEnvironment(
      {
        PATH: '/usr/bin',
        HOME: '/home/you',
        NODE_OPTIONS: '--require /home/you/evil.js',
        DSH_PERMISSION_MODE: 'danger-full-access',
        DEEPSEEK_API_KEY: 'TESTTEST',
        OUTCROP_API_KEY: 'lls_TESTTEST_x',
        LOG_TOKENS: '1',
        OPENAI_ORG_ID: 'org-TESTTEST',
        NARB_BACKEND: 'nodeabi',
        FIELDBOOK_HOME: '/home/you/fieldbook',
        FIELDBOOK_DSH_ROOT: '/opt/dsh',
        FIELDBOOK_NODE: '/opt/node/bin/node',
        FIELDBOOK_WINDOWS_SHORTER_TIMERS: 'rotateEveryMs=20000',
        FIELDBOOK_TEST_TOKEN_FILE: '/home/you/token',
        // Not the name Fieldbook reads.
        fieldbook_home: '/home/you/elsewhere',
        GONE: undefined,
      },
      'vscode',
    )
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/you',
      FIELDBOOK_HOME: '/home/you/fieldbook',
      FIELDBOOK_DSH_ROOT: '/opt/dsh',
      FIELDBOOK_NODE: '/opt/node/bin/node',
      FIELDBOOK_WINDOWS_SHORTER_TIMERS: 'rotateEveryMs=20000',
      FIELDBOOK_AGENT_LEFT_OUT: 'NODE_OPTIONS,DSH_PERMISSION_MODE,DEEPSEEK_API_KEY,OUTCROP_API_KEY,LOG_TOKENS,OPENAI_ORG_ID,NARB_BACKEND,FIELDBOOK_TEST_TOKEN_FILE,fieldbook_home',
      FIELDBOOK_AGENT_STARTED_BY: 'vscode',
      WS_NO_BUFFER_UTIL: '1',
      WS_NO_UTF_8_VALIDATE: '1',
      UV_THREADPOOL_SIZE: '16',
    })
  })

  it('drops notes inherited from another start, and has none for nothing left out', () => {
    expect(supervisorEnvironment({ PATH: '/usr/bin', FIELDBOOK_AGENT_STARTED_BY: 'vscode', FIELDBOOK_AGENT_LEFT_OUT: 'NODE_OPTIONS', WS_NO_BUFFER_UTIL: '' }, 'cli')).toEqual({
      PATH: '/usr/bin',
      FIELDBOOK_AGENT_STARTED_BY: 'cli',
      WS_NO_BUFFER_UTIL: '1',
      WS_NO_UTF_8_VALIDATE: '1',
      UV_THREADPOOL_SIZE: '16',
    })
  })

  it("gives the supervisor room on libuv's thread pool, beside the commands' lookups, keeping a larger one", () => {
    expect(supervisorEnvironment({ PATH: '/usr/bin', UV_THREADPOOL_SIZE: '4' }, 'cli')['UV_THREADPOOL_SIZE']).toBe('16')
    expect(supervisorEnvironment({ PATH: '/usr/bin', UV_THREADPOOL_SIZE: '64' }, 'cli')['UV_THREADPOOL_SIZE']).toBe('64')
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
