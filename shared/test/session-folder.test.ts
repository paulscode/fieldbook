import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
    // Folders that only share a name, or the start of one, with a protected folder.
    '/home/you/.sshfiles',
    '/home/you/projects/app/.ssh',
    '/home/you/.config/systemd-notes',
    '/home/you/.config/autostarter',
    '/home/you/.local/share/applications-old',
    '/home/you/.gnupg2',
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
    // What runs as you, or holds your keys.
    ['/home/you/.ssh', 'protected-folder'],
    ['/home/you/.ssh/keys', 'protected-folder'],
    ['/home/you/.gnupg', 'protected-folder'],
    ['/home/you/.gnupg/private-keys-v1.d', 'protected-folder'],
    ['/home/you/.config/systemd', 'protected-folder'],
    ['/home/you/.config/systemd/user', 'protected-folder'],
    ['/home/you/.config/autostart', 'protected-folder'],
    ['/home/you/.config/environment.d', 'protected-folder'],
    ['/home/you/.local/share/applications', 'protected-folder'],
    ['/home/you/.local/share/applications/mimeapps', 'protected-folder'],
    ['/home/you/.local/share/systemd/user', 'protected-folder'],
  ] as [string, SessionFolderProblem][])('refuses %j: %s', (folder, expected) => {
    expect(problem(folder)).toBe(expected)
  })

  it("follows where Fieldbook's folders are", () => {
    const moved: PathEnvironment = { HOME: '/home/you', XDG_DATA_HOME: '/srv/data', XDG_CONFIG_HOME: '/srv/config' }
    expect(problem('/srv/data', moved)).toBe('fieldbook-folder')
    expect(problem('/srv', moved)).toBe('fieldbook-folder')
    expect(problem('/srv/config/fieldbook/x', moved)).toBe('fieldbook-folder')
    expect(problem('/home/you/.local/share/notes', moved)).toBeUndefined()
    const together: PathEnvironment = { HOME: '/home/you', FIELDBOOK_HOME: '/opt/fieldbook' }
    expect(problem('/opt', together)).toBe('fieldbook-folder')
    expect(problem('/opt/fieldbook/data/run', together)).toBe('fieldbook-folder')
    expect(problem('/home/you/.local/share/notes', together)).toBeUndefined()
    expect(problem('/home/you', together)).toBe('home-folder')
    expect(problem('/opt/fieldbook/bin', together)).toBe('fieldbook-folder')
    expect(problem('/home/you/.local/bin', together)).toBeUndefined()
  })

  it("refuses the folders that hold the protected ones, where Fieldbook's are elsewhere, and follows XDG_CONFIG_HOME and XDG_DATA_HOME", () => {
    const together: PathEnvironment = { HOME: '/home/you', FIELDBOOK_HOME: '/opt/fieldbook' }
    expect(problem('/home/you/.config', together)).toBe('protected-folder')
    expect(problem('/home/you/.local/share', together)).toBe('protected-folder')
    expect(problem('/home/you/.local', together)).toBe('protected-folder')
    expect(problem('/home/you/.config/nvim', together)).toBeUndefined()
    const moved: PathEnvironment = { HOME: '/home/you', XDG_DATA_HOME: '/srv/data', XDG_CONFIG_HOME: '/srv/config' }
    expect(problem('/home/you/.local/share', moved)).toBe('protected-folder')
    expect(problem('/home/you/.config/systemd/user', moved)).toBe('protected-folder')
    expect(problem('/srv/config/systemd/user', moved)).toBe('protected-folder')
    expect(problem('/srv/config/autostart', moved)).toBe('protected-folder')
    expect(problem('/srv/config/environment.d', moved)).toBe('protected-folder')
    expect(problem('/srv/data/applications', moved)).toBe('protected-folder')
    expect(problem('/srv/data/systemd/user', moved)).toBe('protected-folder')
    expect(problem('/srv/config/nvim', moved)).toBeUndefined()
    // An XDG variable that is not an absolute path counts for nothing.
    expect(problem('/home/you/projects/systemd', { HOME: '/home/you', XDG_CONFIG_HOME: 'projects' })).toBeUndefined()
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

  it('says why a protected folder is refused, in it or holding it, and what to do instead', () => {
    const together: PathEnvironment = { HOME: '/home/you', FIELDBOOK_HOME: '/opt/fieldbook' }
    const messages = (
      [
        ['/home/you/.ssh/keys', ENV],
        ['/home/you/.config/systemd/user', ENV],
        ['/home/you/.local', together],
      ] as const
    ).map(([folder, env]) => {
      const result = checkSessionFolder(folder, fieldbookPaths(env), env)
      return result.ok ? '' : result.message
    })
    expect(messages).toEqual([
      `"/home/you/.ssh/keys" is in your SSH folder (/home/you/.ssh): it holds your keys and says who may log in as you, so commands the agent runs must not be able to change it. Open the project's own folder instead, for example ~/projects/app.`,
      `"/home/you/.config/systemd/user" is in systemd's folder of your services (/home/you/.config/systemd): systemd starts what it finds there as you, so commands the agent runs must not be able to change it. Open the project's own folder instead, for example ~/projects/app.`,
      `"/home/you/.local" holds your desktop's applications folder (/home/you/.local/share/applications): your desktop starts what it finds there to open files and addresses, so commands the agent runs must not be able to change it. Open the project's own folder instead, for example ~/projects/app.`,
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
    // The folder of projects is a git repository: dsh takes it as the project, whatever is above the test's folder.
    for (const folder of [['home', 'you', '.local', 'share', 'fieldbook', 'dsh-home'], ['home', 'you', '.local', 'bin'], ['home', 'you', '.config', 'fieldbook'], ['home', 'you', 'projects', 'app'], ['home', 'you', 'projects', '.git'], ['home', 'you', '.ssh'], ['elsewhere', 'fb', 'data']]) {
      mkdirSync(at(...folder), { recursive: true })
    }
    symlinkSync(at('home', 'you', '.ssh'), at('to-ssh'))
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

  it('refuses a protected folder through a link', () => {
    expect(check(at('to-ssh'))).toBe('protected-folder')
    expect(check(at('to-ssh', 'not-made-yet'))).toBe('protected-folder')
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

// The project dsh takes for a session: the nearest folder with a .git, from the session's folder up. Real folders in a
// folder of the test's own; skipped where that folder is in /tmp, or in a git repository (whose root would hold every
// home folder made here).
function repositoryAbove(folder: string): boolean {
  for (let current = folder; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return true
    if (dirname(current) === current) return false
  }
}
const IN_A_REPOSITORY = repositoryAbove(TEMPORARY)
describe.skipIf(TEMPORARY === '/tmp' || TEMPORARY.startsWith('/tmp/') || IN_A_REPOSITORY)('checkSessionFolder, and the project dsh takes', () => {
  let root = ''
  const at = (...parts: string[]): string => join(root, ...parts)
  const check = (folder: string, home: string): ReturnType<typeof checkSessionFolder> => {
    const env: PathEnvironment = { HOME: home }
    return checkSessionFolder(folder, fieldbookPaths(env, { isPrivateFolder: () => false }), env)
  }
  const problemOf = (folder: string, home: string): SessionFolderProblem | undefined => {
    const result = check(folder, home)
    return result.ok ? undefined : result.problem
  }

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-repositories-')))
    for (const folder of [
      // A home folder that is a git repository (of dotfiles), with folders in it that are not, and projects that are.
      ['dotfiles', '.git'],
      ['dotfiles', 'notes', 'deeper'],
      ['dotfiles', 'projects', 'app', '.git'],
      ['dotfiles', 'work', '.git'],
      ['dotfiles', 'work', 'service'],
      ['outside', 'app'],
      // A home folder in a repository that holds it.
      ['above', '.git'],
      ['above', 'home', 'you', 'notes'],
      ['above', 'srv', 'app'],
      // A home folder whose .git is a worktree's file, and one whose .git is a link to nothing, which dsh passes over.
      ['worktree', 'notes'],
      ['broken', 'notes'],
      // A repository beside the home folders, holding none of them.
      ['srv', '.git'],
      ['srv', 'code', 'app'],
    ]) {
      mkdirSync(at(...folder), { recursive: true })
    }
    writeFileSync(at('worktree', '.git'), 'gitdir: /elsewhere/.git/worktrees/home\n')
    symlinkSync(at('nothing-here'), at('broken', '.git'))
    // A link in the home folder to a folder outside it, and one outside it to a folder in it.
    symlinkSync(at('outside'), at('dotfiles', 'link-out'))
    symlinkSync(at('dotfiles', 'notes'), at('to-notes'))
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("refuses a folder whose nearest .git is the home folder's, and says why and what to do", () => {
    expect(problemOf(at('dotfiles', 'notes'), at('dotfiles'))).toBe('home-repository')
    expect(problemOf(at('dotfiles', 'notes', 'deeper'), at('dotfiles'))).toBe('home-repository')
    expect(problemOf(at('dotfiles', 'not-made-yet'), at('dotfiles'))).toBe('home-repository')
    expect(problemOf(at('worktree', 'notes'), at('worktree'))).toBe('home-repository')
    const result = check(at('dotfiles', 'notes'), at('dotfiles'))
    expect(result.ok ? '' : result.message).toBe(
      `Fieldbook does not open a session in "${at('dotfiles', 'notes')}": the nearest .git above it is your home folder's ("${at('dotfiles', '.git')}"), so dsh would take your whole home folder as the project, and give the session the instructions and skills it finds there (AGENTS.md and CLAUDE.md in every folder from there down to this one, and the skills in its .agents and .dsh folders). Make the project a git repository of its own (git init in its folder), and open that.`,
    )
  })

  it('refuses a folder whose nearest .git is that of a folder holding the home folder, in it or beside it', () => {
    const home = at('above', 'home', 'you')
    expect(problemOf(at('above', 'home', 'you', 'notes'), home)).toBe('home-repository')
    expect(problemOf(at('above', 'srv', 'app'), home)).toBe('home-repository')
    const result = check(at('above', 'srv', 'app'), home)
    expect(result.ok ? '' : result.message).toContain(
      `: the nearest .git above it is "${at('above', '.git')}", and "${at('above')}" holds your home folder, so dsh would take all of "${at('above')}" as the project,`,
    )
  })

  it('looks for the .git both as the folder is written and as the kernel finds it', () => {
    // As written, the link's folder is in the home folder's repository; where it leads, it is in none.
    expect(problemOf(at('dotfiles', 'link-out', 'app'), at('dotfiles'))).toBe('home-repository')
    // As written, the folder is in none; where the link leads, it is in the home folder's.
    const result = check(at('to-notes'), at('dotfiles'))
    expect(result.ok ? '' : result.problem).toBe('home-repository')
    expect(result.ok ? '' : result.message).toContain(`"${at('to-notes')}" ("${at('dotfiles', 'notes')}", through a link)`)
  })

  it('accepts a folder with a .git of its own, one below a repository in the home folder, and one in no repository', () => {
    expect(problemOf(at('dotfiles', 'projects', 'app'), at('dotfiles'))).toBeUndefined()
    expect(problemOf(at('dotfiles', 'work', 'service'), at('dotfiles'))).toBeUndefined()
    expect(problemOf(at('outside', 'app'), at('dotfiles'))).toBeUndefined()
    expect(problemOf(at('srv', 'code', 'app'), at('dotfiles'))).toBeUndefined()
    expect(problemOf(at('broken', 'notes'), at('broken'))).toBeUndefined()
  })

  it('without a home folder in the environment, takes no repository as the home folder\'s', () => {
    const env: PathEnvironment = { FIELDBOOK_HOME: at('fieldbook') }
    expect(checkSessionFolder(at('dotfiles', 'notes'), fieldbookPaths(env), env)).toEqual({ ok: true })
  })
})
