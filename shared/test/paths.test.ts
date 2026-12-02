import { statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fieldbookPaths } from '../src/paths.ts'

describe('fieldbookPaths', () => {
  it('follows the XDG defaults under the home folder', () => {
    const paths = fieldbookPaths({ HOME: '/home/you' })
    expect(paths).toMatchObject({
      dataDir: '/home/you/.local/share/fieldbook',
      configDir: '/home/you/.config/fieldbook',
      stateDir: '/home/you/.local/state/fieldbook',
      cacheDir: '/home/you/.cache/fieldbook',
      installJson: '/home/you/.local/share/fieldbook/install.json',
      dshHome: '/home/you/.local/share/fieldbook/dsh-home',
      credentialsFile: '/home/you/.local/share/fieldbook/dsh-home/.credentials.yaml',
      profilePackageJson: '/home/you/.local/share/fieldbook/dsh-home/profiles/web/package.json',
      agentsHome: '/home/you/.local/share/fieldbook/agents-home',
      runDir: '/home/you/.local/share/fieldbook/run',
      agentJson: '/home/you/.local/share/fieldbook/run/agent.json',
      clientsDir: '/home/you/.local/share/fieldbook/run/clients',
      agentLog: '/home/you/.local/state/fieldbook/agent.log',
      sandboxRunner: '/home/you/.local/share/fieldbook/bin/fieldbook-sandbox',
      emptyFile: '/home/you/.local/share/fieldbook/empty',
      configJson: '/home/you/.config/fieldbook/config.json',
      patchFile: '/home/you/.config/fieldbook/dsh.patch.yml',
      binLink: '/home/you/.local/bin/fieldbook',
      nodeFolder: '/home/you/.local/share/fieldbook/node',
      dshFolder: '/home/you/.local/share/fieldbook/dsh',
    })
    expect(paths.nodeDir('24.22.3')).toBe('/home/you/.local/share/fieldbook/node/24.22.3')
    expect(paths.dshDir('0.2.2-rc.5')).toBe('/home/you/.local/share/fieldbook/dsh/0.2.2-rc.5')
  })

  it('honours each XDG variable', () => {
    const paths = fieldbookPaths({
      HOME: '/home/you',
      XDG_DATA_HOME: '/data',
      XDG_CONFIG_HOME: '/etc/you',
      XDG_STATE_HOME: '/state',
      XDG_CACHE_HOME: '/cache',
    })
    expect(paths.dataDir).toBe('/data/fieldbook')
    expect(paths.configJson).toBe('/etc/you/fieldbook/config.json')
    expect(paths.stateDir).toBe('/state/fieldbook')
    expect(paths.cacheDir).toBe('/cache/fieldbook')
    expect(paths.credentialsFile).toBe('/data/fieldbook/dsh-home/.credentials.yaml')
    // The command is not an XDG folder: it stays in the home folder.
    expect(paths.binLink).toBe('/home/you/.local/bin/fieldbook')
  })

  it("keeps the running agent's files in the runtime folder when it is the person's own", () => {
    const asked: string[] = []
    const paths = fieldbookPaths(
      { HOME: '/home/you', XDG_RUNTIME_DIR: '/run/user/1000' },
      {
        isPrivateFolder: (folder) => {
          asked.push(folder)
          return true
        },
      },
    )
    expect(asked).toEqual(['/run/user/1000'])
    expect(paths).toMatchObject({
      runDir: '/run/user/1000/fieldbook',
      agentJson: '/run/user/1000/fieldbook/agent.json',
      clientsDir: '/run/user/1000/fieldbook/clients',
      agentLog: '/home/you/.local/state/fieldbook/agent.log',
    })
  })

  it("falls back to the Fieldbook home when the runtime folder is not the person's own, or not absolute", () => {
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: '/run/user/1000' }, { isPrivateFolder: () => false }).runDir).toBe('/home/you/.local/share/fieldbook/run')
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: 'run/user' }, { isPrivateFolder: () => true }).runDir).toBe('/home/you/.local/share/fieldbook/run')
    // The default check looks at the folder: one that does not exist is not usable.
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: '/nonexistent/runtime' }).runDir).toBe('/home/you/.local/share/fieldbook/run')
  })

  it('uses the real runtime folder when it qualifies', () => {
    const runtime = process.env['XDG_RUNTIME_DIR']
    if (runtime === undefined || process.getuid === undefined) return
    const status = statSync(runtime)
    const usable = status.uid === process.getuid() && (status.mode & 0o777) === 0o700
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: runtime }).runDir).toBe(usable ? `${runtime}/fieldbook` : '/home/you/.local/share/fieldbook/run')
  })

  it('ignores an XDG variable that is empty or not an absolute path', () => {
    const paths = fieldbookPaths({ HOME: '/home/you', XDG_DATA_HOME: 'relative/data', XDG_CONFIG_HOME: '' })
    expect(paths.dataDir).toBe('/home/you/.local/share/fieldbook')
    expect(paths.configDir).toBe('/home/you/.config/fieldbook')
  })

  it('puts everything under FIELDBOOK_HOME when it is set', () => {
    const paths = fieldbookPaths({ HOME: '/home/you', XDG_DATA_HOME: '/data', XDG_RUNTIME_DIR: '/run/user/1000', FIELDBOOK_HOME: '/tmp/fb' }, { isPrivateFolder: () => true })
    expect(paths.dataDir).toBe('/tmp/fb/data')
    expect(paths.configDir).toBe('/tmp/fb/config')
    expect(paths.stateDir).toBe('/tmp/fb/state')
    expect(paths.cacheDir).toBe('/tmp/fb/cache')
    expect(paths.binLink).toBe('/tmp/fb/bin/fieldbook')
    const everyPath = [
      ...Object.values(paths).filter((value): value is string => typeof value === 'string'),
      paths.nodeDir('24.22.3'),
      paths.dshDir('0.2.2-rc.5'),
    ]
    expect(everyPath).toHaveLength(22)
    for (const path of everyPath) expect(path.startsWith('/tmp/fb/')).toBe(true)
  })

  it('does not need a home folder when FIELDBOOK_HOME is set', () => {
    expect(fieldbookPaths({ FIELDBOOK_HOME: '/tmp/fb' }).patchFile).toBe('/tmp/fb/config/dsh.patch.yml')
  })

  it('treats an empty FIELDBOOK_HOME as not set', () => {
    expect(fieldbookPaths({ HOME: '/home/you', FIELDBOOK_HOME: '' }).dataDir).toBe('/home/you/.local/share/fieldbook')
  })

  it('refuses a FIELDBOOK_HOME that is not absolute', () => {
    expect(() => fieldbookPaths({ HOME: '/home/you', FIELDBOOK_HOME: 'fb' })).toThrow(/FIELDBOOK_HOME must be an absolute path/)
  })

  it('says so when the home folder is not known', () => {
    expect(() => fieldbookPaths({})).toThrow(/home folder/)
    expect(() => fieldbookPaths({ HOME: '' })).toThrow(/home folder/)
    expect(() => fieldbookPaths({ HOME: 'you' })).toThrow(/home folder/)
  })

  it('refuses a version that could name another folder', () => {
    const paths = fieldbookPaths({ HOME: '/home/you' })
    for (const version of ['', '..', '../x', '1/2', '.hidden', '1 2', '1\n']) {
      expect(() => paths.nodeDir(version)).toThrow(/is not a version number/)
      expect(() => paths.dshDir(version)).toThrow(/is not a version number/)
    }
  })
})
