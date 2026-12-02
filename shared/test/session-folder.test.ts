import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fieldbookPaths } from '../src/paths.ts'
import type { PathEnvironment } from '../src/paths.ts'
import { checkSessionFolder } from '../src/session-folder.ts'
import type { SessionFolderProblem } from '../src/session-folder.ts'

const ENV: PathEnvironment = { HOME: '/home/you' }
const PATHS = fieldbookPaths(ENV)

function problem(folder: string, env: PathEnvironment = ENV): SessionFolderProblem | undefined {
  const result = checkSessionFolder(folder, fieldbookPaths(env), env)
  return result.ok ? undefined : result.problem
}

describe('checkSessionFolder', () => {
  it.each([
    '/home/you/projects/app',
    '/home/you/projects/app/',
    '/home/you/projects/./app',
    '/home/you/projects/other/../app',
    '/srv/code/app',
    '/home/you/.local/share/another-app',
    '/home/you/.config/another-app',
    '/home/you2',
    '/home/you/.local/share/fieldbook-old',
    '/tmpfiles/app',
    '/runner/app',
    '/devices/app',
    '/system/app',
    // A removable drive, as Fedora's and Arch's desktops mount it.
    '/run/media/you/USB DRIVE/project',
    '/run/media/you/USB',
    '/home/you/.local/binaries',
    '/var/tmpfiles/app',
  ])('accepts %s', (folder) => {
    expect(checkSessionFolder(folder, PATHS, ENV)).toEqual({ ok: true })
  })

  it.each([
    ['projects/app', 'not-absolute'],
    ['./app', 'not-absolute'],
    ['', 'not-absolute'],
    ['/', 'system-folder'],
    ['/..', 'system-folder'],
    ['/tmp', 'temporary-folder'],
    ['/tmp/', 'temporary-folder'],
    ['/tmp/app', 'temporary-folder'],
    ['/var/tmp', 'temporary-folder'],
    ['/var/tmp/app', 'temporary-folder'],
    ['/run', 'system-folder'],
    ['/run/user/1000/app', 'system-folder'],
    ['/proc/1', 'system-folder'],
    ['/sys', 'system-folder'],
    ['/dev/shm/app', 'system-folder'],
    ['/home/you', 'home-folder'],
    ['/home/you/', 'home-folder'],
    ['/home/you/projects/..', 'home-folder'],
    ['/home', 'home-folder'],
    ['/home/you/.local/share/fieldbook', 'fieldbook-folder'],
    ['/home/you/.local/share/fieldbook/dsh-home', 'fieldbook-folder'],
    ['/home/you/.local/share/fieldbook/run', 'fieldbook-folder'],
    ['/home/you/.local/share', 'fieldbook-folder'],
    ['/home/you/.local', 'fieldbook-folder'],
    ['/home/you/.config', 'fieldbook-folder'],
    ['/home/you/.config/fieldbook', 'fieldbook-folder'],
    ['/home/you/.local/state', 'fieldbook-folder'],
    ['/home/you/.cache', 'fieldbook-folder'],
    ['/home/you/.cache/fieldbook/downloads', 'fieldbook-folder'],
    // The folder of the fieldbook command: a command could put another program in its place.
    ['/home/you/.local/bin', 'fieldbook-folder'],
    ['/home/you/.local/bin/tools', 'fieldbook-folder'],
    ['/run/media', 'system-folder'],
    ['/run/media/you', 'system-folder'],
    ['/run/mediafiles/you/USB', 'system-folder'],
  ] as [string, SessionFolderProblem][])('refuses %j: %s', (folder, expected) => {
    expect(problem(folder)).toBe(expected)
  })

  it("follows where Fieldbook's folders are", () => {
    const moved: PathEnvironment = { HOME: '/home/you', XDG_DATA_HOME: '/srv/data', XDG_CONFIG_HOME: '/srv/config' }
    expect(problem('/srv/data', moved)).toBe('fieldbook-folder')
    expect(problem('/srv', moved)).toBe('fieldbook-folder')
    expect(problem('/srv/config/fieldbook/x', moved)).toBe('fieldbook-folder')
    expect(problem('/home/you/.local/share', moved)).toBeUndefined()
    const together: PathEnvironment = { HOME: '/home/you', FIELDBOOK_HOME: '/opt/fieldbook' }
    expect(problem('/opt', together)).toBe('fieldbook-folder')
    expect(problem('/opt/fieldbook/data/run', together)).toBe('fieldbook-folder')
    expect(problem('/home/you/.local/share', together)).toBeUndefined()
    expect(problem('/home/you', together)).toBe('home-folder')
    expect(problem('/opt/fieldbook/bin', together)).toBe('fieldbook-folder')
    expect(problem('/home/you/.local/bin', together)).toBeUndefined()
  })

  it('without a home folder in the environment, still refuses the rest', () => {
    const env: PathEnvironment = { FIELDBOOK_HOME: '/opt/fieldbook' }
    expect(problem('/home/you', env)).toBeUndefined()
    expect(problem('/opt/fieldbook', env)).toBe('fieldbook-folder')
    expect(problem('/tmp/app', env)).toBe('temporary-folder')
  })

  it('says why, and what to do instead', () => {
    const messages = ['/home/you', '/home', '/home/you/.config', '/home/you/.local/share/fieldbook/dsh-home', '/tmp/app', '/run/app', '/'].map((folder) => {
      const result = checkSessionFolder(folder, PATHS, ENV)
      return result.ok ? '' : result.message
    })
    expect(messages).toEqual([
      "Fieldbook does not open a session in your home folder itself: commands the agent runs may change anything in a session's folder, and here that would include your settings, your keys and Fieldbook's own files. Open the project's own folder instead, for example ~/projects/app.",
      `Fieldbook does not open a session in "/home", which holds your home folder: commands the agent runs may change anything in a session's folder, and here that would include your settings, your keys and Fieldbook's own files. Open the project's own folder instead, for example ~/projects/app.`,
      `"/home/you/.config" holds Fieldbook's own configuration folder (/home/you/.config/fieldbook): commands the agent runs could change it, and with it the sandbox and dsh's configuration. Open the project's own folder instead, for example ~/projects/app.`,
      `"/home/you/.local/share/fieldbook/dsh-home" is in Fieldbook's own data folder (/home/you/.local/share/fieldbook), which commands the agent runs must not be able to change. Open the project's own folder instead, for example ~/projects/app.`,
      'Fieldbook does not open a session in "/tmp/app": /tmp is shared with every program and user of this computer, and what is in it can be deleted at any time. Copy the project into a folder of your own and open that.',
      `"/run/app" is in /run, which holds the system's own files, not projects. Open the project's own folder instead, for example ~/projects/app.`,
      "Fieldbook does not open a session in / (the whole disk): commands the agent runs could write anywhere. Open the project's own folder instead, for example ~/projects/app.",
    ])
  })

  it('writes a folder it refuses on one line, whatever is in its name', () => {
    const result = checkSessionFolder('/tmp/a\nb', PATHS, ENV)
    expect(result.ok ? '' : result.message).toContain('"/tmp/a\\nb"')
  })
})

// Real folders and links, in a folder of the test's own. Skipped where that folder is in /tmp, which is refused.
const TEMPORARY = realpathSync(tmpdir())
describe.skipIf(TEMPORARY === '/tmp' || TEMPORARY.startsWith('/tmp/'))('checkSessionFolder, through links', () => {
  let root = ''
  // A home folder with Fieldbook's folders in it, a project beside them, and links to each.
  const at = (...parts: string[]): string => join(root, ...parts)
  const env = (): PathEnvironment => ({ HOME: at('home', 'you') })
  const check = (folder: string, environment = env()): SessionFolderProblem | undefined => {
    const result = checkSessionFolder(folder, fieldbookPaths(environment, { isPrivateFolder: () => false }), environment)
    return result.ok ? undefined : result.problem
  }

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-folders-')))
    for (const folder of [['home', 'you', '.local', 'share', 'fieldbook', 'dsh-home'], ['home', 'you', '.local', 'bin'], ['home', 'you', '.config', 'fieldbook'], ['home', 'you', 'projects', 'app'], ['elsewhere', 'fb', 'data']]) {
      mkdirSync(at(...folder), { recursive: true })
    }
    symlinkSync(at('home', 'you'), at('to-home'))
    symlinkSync(at('home', 'you', '.local', 'share', 'fieldbook'), at('to-data'))
    symlinkSync(at('home', 'you', '.local', 'bin'), at('to-bin'))
    symlinkSync(at('home', 'you', 'projects'), at('to-projects'))
    symlinkSync(at('home'), at('to-homes'))
    symlinkSync('/tmp', at('to-tmp'))
    symlinkSync('/run', at('to-run'))
    symlinkSync(at('home', 'you'), at('home-as-a-link'))
    symlinkSync(at('elsewhere', 'fb'), at('fb-as-a-link'))
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('accepts a project, written as it is or through a link to a folder of projects', () => {
    expect(check(at('home', 'you', 'projects', 'app'))).toBeUndefined()
    expect(check(at('to-projects', 'app'))).toBeUndefined()
    expect(check(at('to-projects', 'not-made-yet'))).toBeUndefined()
  })

  it('refuses the home folder, and a folder that holds it, through a link', () => {
    expect(check(at('to-home'))).toBe('home-folder')
    expect(check(at('to-homes'))).toBe('home-folder')
  })

  it("refuses Fieldbook's folders and the command's, through a link, even in a part not made yet", () => {
    expect(check(at('to-data'))).toBe('fieldbook-folder')
    expect(check(at('to-data', 'dsh-home'))).toBe('fieldbook-folder')
    expect(check(at('to-data', 'not-made-yet', 'deeper'))).toBe('fieldbook-folder')
    expect(check(at('to-bin'))).toBe('fieldbook-folder')
  })

  it('refuses the folders of the system through a link', () => {
    expect(check(at('to-tmp', 'app'))).toBe('temporary-folder')
    expect(check(at('to-run', 'user'))).toBe('system-folder')
    const result = checkSessionFolder(at('to-tmp', 'app'), fieldbookPaths(env(), { isPrivateFolder: () => false }), env())
    expect(result.ok ? '' : result.message).toContain(`"${at('to-tmp', 'app')}" ("/tmp/app", through a link)`)
  })

  it('refuses the home folder and Fieldbook\'s when the environment names them through a link', () => {
    const linkedHome: PathEnvironment = { HOME: at('home-as-a-link') }
    expect(check(at('home', 'you'), linkedHome)).toBe('home-folder')
    expect(check(at('home', 'you', '.config', 'fieldbook'), linkedHome)).toBe('fieldbook-folder')
    const linkedFieldbook: PathEnvironment = { HOME: at('home', 'you'), FIELDBOOK_HOME: at('fb-as-a-link') }
    expect(check(at('elsewhere', 'fb', 'data'), linkedFieldbook)).toBe('fieldbook-folder')
    expect(check(at('elsewhere'), linkedFieldbook)).toBe('fieldbook-folder')
  })
})
