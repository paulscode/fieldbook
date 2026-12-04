import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fieldbookPaths, isOwnRunDir, runDirName } from '../src/paths.ts'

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
      configJson: '/home/you/.config/fieldbook/config.json',
      patchFile: '/home/you/.config/fieldbook/dsh.patch.yml',
      binLink: '/home/you/.local/bin/fieldbook',
      nodeFolder: '/home/you/.local/share/fieldbook/node',
      dshFolder: '/home/you/.local/share/fieldbook/dsh',
    })
    expect(paths.nodeDir('24.22.3')).toBe('/home/you/.local/share/fieldbook/node/24.22.3')
    expect(paths.dshDir('0.2.2-rc.5')).toBe('/home/you/.local/share/fieldbook/dsh/0.2.2-rc.5')
    // The server's authority, in a file named after the start of its fingerprint.
    expect(paths.serverCa('C9:42:28:26:CD:EF:70:29:A3:D7:1E:0C:F3:57:97:E3:93:EF:28:75:FF:A7:53:75:9C:DC:9B:7A:1E:4C:D7:96')).toBe('/home/you/.config/fieldbook/server-ca-c9422826cdef7029.pem')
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
      runDir: '/run/user/1000/fieldbook-75ddc95322152a48',
      agentJson: '/run/user/1000/fieldbook-75ddc95322152a48/agent.json',
      clientsDir: '/run/user/1000/fieldbook-75ddc95322152a48/clients',
      agentLog: '/home/you/.local/state/fieldbook/agent.log',
    })
  })

  it('names the runtime folder after the data folder, so that two homes sharing XDG_RUNTIME_DIR do not share it', () => {
    // The first 16 hex digits of the SHA-256 of the data folder, as written.
    expect(runDirName('/home/you/.local/share/fieldbook')).toBe('fieldbook-75ddc95322152a48')
    const env = { HOME: '/home/you', XDG_RUNTIME_DIR: '/run/user/1000' }
    const first = fieldbookPaths(env, { isPrivateFolder: () => true })
    const second = fieldbookPaths({ ...env, XDG_DATA_HOME: '/data' }, { isPrivateFolder: () => true })
    expect(second.runDir).toBe('/run/user/1000/fieldbook-51146dd631bb554b')
    expect(second.runDir).not.toBe(first.runDir)
    // The configuration and state folders do not change it: the data folder is the home.
    expect(fieldbookPaths({ ...env, XDG_CONFIG_HOME: '/etc/you', XDG_STATE_HOME: '/state' }, { isPrivateFolder: () => true }).runDir).toBe(first.runDir)
  })

  it("tells this home's runtime folders, whatever the XDG_RUNTIME_DIR, from any other folder", () => {
    const paths = fieldbookPaths({ HOME: '/home/you' })
    const options = { uid: 1000, isPrivateFolder: (folder: string) => folder === '/var/run-of-mine' }
    for (const folder of ['/home/you/.local/share/fieldbook/run', '/run/user/1000/fieldbook-75ddc95322152a48', '/var/run-of-mine/fieldbook-75ddc95322152a48']) {
      expect(isOwnRunDir(paths, folder, options)).toBe(true)
    }
    // In the runtime folder this process uses, wherever that is.
    const elsewhere = fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: '/elsewhere' }, { isPrivateFolder: () => true })
    expect(isOwnRunDir(elsewhere, '/elsewhere/fieldbook-75ddc95322152a48', options)).toBe(true)
    for (const folder of [
      // The right name, in a folder that is no runtime folder of the person's: not theirs alone, or not there.
      '/elsewhere/fieldbook-75ddc95322152a48',
      '/home/you/projects/fieldbook-75ddc95322152a48',
      '/run/user/1001/fieldbook-75ddc95322152a48',
      '/run/user/1000/fieldbook',
      '/run/user/1000/fieldbook-51146dd631bb554b',
      '/data/fieldbook/run',
      'run/user/fieldbook-75ddc95322152a48',
      '/run/user/1000/fieldbook-75ddc95322152a48/',
      '/run/user/1000/../fieldbook-75ddc95322152a48',
      '/home/you/.local/share/fieldbook/run/inner',
    ]) {
      expect(isOwnRunDir(paths, folder, options)).toBe(false)
    }
  })

  it("falls back to the Fieldbook home when the runtime folder is not the person's own, or not absolute", () => {
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: '/run/user/1000' }, { isPrivateFolder: () => false }).runDir).toBe('/home/you/.local/share/fieldbook/run')
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: 'run/user' }, { isPrivateFolder: () => true }).runDir).toBe('/home/you/.local/share/fieldbook/run')
    // The default check looks at the folder: one that does not exist is not usable.
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: '/nonexistent/runtime' }).runDir).toBe('/home/you/.local/share/fieldbook/run')
  })

  it('does not follow a link: an XDG_RUNTIME_DIR that is a link to a private folder is not used', () => {
    const root = mkdtempSync(join(tmpdir(), 'fieldbook-paths-'))
    try {
      const real = join(root, 'real')
      mkdirSync(real, { mode: 0o700 })
      chmodSync(real, 0o700)
      symlinkSync(real, join(root, 'link'))
      expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: real }).runDir).toBe(join(real, 'fieldbook-75ddc95322152a48'))
      expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: join(root, 'link') }).runDir).toBe('/home/you/.local/share/fieldbook/run')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('uses the real runtime folder when it qualifies', () => {
    const runtime = process.env['XDG_RUNTIME_DIR']
    if (runtime === undefined || process.getuid === undefined) return
    const status = statSync(runtime)
    const usable = status.uid === process.getuid() && (status.mode & 0o777) === 0o700
    expect(fieldbookPaths({ HOME: '/home/you', XDG_RUNTIME_DIR: runtime }).runDir).toBe(usable ? `${runtime}/fieldbook-75ddc95322152a48` : '/home/you/.local/share/fieldbook/run')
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
      paths.serverCa('00:11'),
    ]
    expect(everyPath).toHaveLength(21)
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
