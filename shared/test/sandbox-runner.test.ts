import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fieldbookPaths } from '../src/paths.ts'
import { FOLDER_LINE, FORWARDER, ONE_BY_ONE_ARGUMENTS, PROXY_SOCKET, PROXY_VARIABLES, sandboxFolders, sandboxRunnerCommand, sandboxRunnerScript, socketFoldersToHide, SOCKETS_TO_HIDE_FOLDER } from '../src/sandbox-runner.ts'
import { socketsFileText } from '../src/agent/install.ts'
import type { SandboxRunnerOptions } from '../src/sandbox-runner.ts'
import { testFolder } from './test-folder.ts'

const PATHS = {
  bwrapPath: '/usr/bin/bwrap',
  ...sandboxFolders(fieldbookPaths({ HOME: '/home/YOU' }, { isPrivateFolder: () => false })),
}

const PATHS_FOLDERS = sandboxFolders(fieldbookPaths({ HOME: '/home/YOU' }, { isPrivateFolder: () => false }))

describe("sandboxFolders: Fieldbook's folders, as the sandbox treats them", () => {
  it('hides the five folders, the run folder with the data folder when it is in it, and keeps Node and dsh readable', () => {
    expect(PATHS).toMatchObject({
      hiddenFolders: ['/home/YOU/.local/share/fieldbook', '/home/YOU/.config/fieldbook', '/home/YOU/.local/state/fieldbook', '/home/YOU/.cache/fieldbook'],
      readableFolders: ['/home/YOU/.local/share/fieldbook/node', '/home/YOU/.local/share/fieldbook/dsh'],
    })
    // In /run, which the script empties whole: no line of its own, so the script is the same as without it.
    const withRuntime = sandboxFolders(fieldbookPaths({ HOME: '/home/YOU', XDG_RUNTIME_DIR: '/run/user/1000' }, { isPrivateFolder: () => true }))
    expect(withRuntime).toEqual(PATHS_FOLDERS)
    const elsewhere = sandboxFolders(fieldbookPaths({ HOME: '/home/YOU', XDG_RUNTIME_DIR: '/var/runtime' }, { isPrivateFolder: () => true }))
    expect(elsewhere.hiddenFolders).toEqual(['/home/YOU/.local/share/fieldbook', '/home/YOU/.config/fieldbook', '/home/YOU/.local/state/fieldbook', '/home/YOU/.cache/fieldbook', '/var/runtime/fieldbook-650282d85dbe9507'])
    expect(sandboxFolders(fieldbookPaths({ FIELDBOOK_HOME: '/srv/fb' }))).toEqual({
      hiddenFolders: ['/srv/fb/data', '/srv/fb/config', '/srv/fb/state', '/srv/fb/cache'],
      readableFolders: ['/srv/fb/data/node', '/srv/fb/data/dsh'],
    })
  })

  it('names the folders as the system does, links followed, so that bwrap can mount on them', () => {
    const real = mkdtempSync(join(tmpdir(), 'fieldbook-real-'))
    const link = `${real}-link`
    symlinkSync(real, link)
    try {
      const folders = sandboxFolders(fieldbookPaths({ FIELDBOOK_HOME: link }))
      expect(folders.hiddenFolders).toEqual(['data', 'config', 'state', 'cache'].map((name) => join(realpathSync(real), name)))
      expect(folders.readableFolders).toEqual([join(realpathSync(real), 'data', 'node'), join(realpathSync(real), 'data', 'dsh')])
    } finally {
      rmSync(link)
      rmSync(real, { recursive: true })
    }
  })

  it('hides a folder once, and none that another one holds, whatever the order', () => {
    // The configuration in the data folder, the cache the same folder as the state.
    const nested = fieldbookPaths({ HOME: '/home/YOU', XDG_CONFIG_HOME: '/home/YOU/.local/share/fieldbook/etc', XDG_CACHE_HOME: '/home/YOU/.local/state' })
    expect(sandboxFolders(nested).hiddenFolders).toEqual(['/home/YOU/.local/share/fieldbook', '/home/YOU/.local/state/fieldbook'])
    // The data folder, which comes first, in the configuration folder.
    const inner = fieldbookPaths({ HOME: '/home/YOU', XDG_DATA_HOME: '/home/YOU/.config/fieldbook/share' })
    expect(sandboxFolders(inner).hiddenFolders).toEqual(['/home/YOU/.config/fieldbook', '/home/YOU/.local/state/fieldbook', '/home/YOU/.cache/fieldbook'])
    expect(() => sandboxRunnerScript({ ...PATHS, ...sandboxFolders(inner), network: 'ask' })).not.toThrow()
  })
})

describe('sandboxRunnerScript: the text', () => {
  // Set FIELDBOOK_UPDATE_GOLDEN=1 to write these files again after a change that is meant.
  it.each(['ask', 'allow'] as const)('is the script in golden/sandbox-%s.sh', (network) => {
    const file = fileURLToPath(new URL(`./golden/sandbox-${network}.sh`, import.meta.url))
    const script = sandboxRunnerScript({ ...PATHS, network })
    if (process.env['FIELDBOOK_UPDATE_GOLDEN'] === '1') writeFileSync(file, script)
    expect(existsSync(file), `${file} is missing`).toBe(true)
    expect(script).toBe(readFileSync(file, 'utf8'))
  })

  it('is the script in golden/sandbox-ask-list.sh with the list of sockets it reads at each start, as the agent runs it', () => {
    const file = fileURLToPath(new URL('./golden/sandbox-ask-list.sh', import.meta.url))
    const script = sandboxRunnerScript({ ...PATHS, socketsFile: '/home/YOU/.local/share/fieldbook/hidden-sockets', network: 'ask' })
    if (process.env['FIELDBOOK_UPDATE_GOLDEN'] === '1') writeFileSync(file, script)
    expect(existsSync(file), `${file} is missing`).toBe(true)
    expect(script).toBe(readFileSync(file, 'utf8'))
  })

  it("is a POSIX sh script for dsh's runnerCommand, /bin/sh -c, whose last step runs bwrap with the arguments it built", () => {
    for (const network of ['ask', 'allow'] as const) {
      const script = sandboxRunnerScript({ ...PATHS, network })
      expect(sandboxRunnerCommand({ ...PATHS, network })).toEqual(['/bin/sh', '-c', script, 'fieldbook-sandbox'])
      const lines = script.split('\n')
      expect(lines[0]).toBe("# Fieldbook's sandbox script, generated from its config.json and given to dsh in its patch. dsh runs every")
      expect(lines.at(-2)).toBe(`exec '/usr/bin/bwrap' "$@"`)
      expect(lines.at(-1)).toBe('')
      // Nothing a YAML block could not hold as it is: no tab, no line that ends with a space, a first line with text.
      expect(lines.filter((line) => line.includes('\t') || line.endsWith(' '))).toEqual([])
    }
  })

  it('is the same every time for the same paths', () => {
    expect(sandboxRunnerScript({ ...PATHS, network: 'ask' })).toBe(sandboxRunnerScript({ network: 'ask', ...PATHS }))
  })

  it('writes each path as one single-quoted word, whatever is in it', () => {
    const awkward = "/home/y o u/it's $HOME/\"run\"\\`x`"
    const script = sandboxRunnerScript({ ...PATHS, hiddenFolders: [awkward], readableFolders: [`${awkward}/node`], network: 'allow' })
    expect(script).toContain(`for f in '/home/y o u/it'\\''s $HOME/"run"\\\`x\`'; do`)
    expect(script).toContain(`--ro-bind-try '/home/y o u/it'\\''s $HOME/"run"\\\`x\`/node' '/home/y o u/it'\\''s $HOME/"run"\\\`x\`/node' --`)
  })

  it.each([
    ['bwrapPath', 'bwrap'],
    ['bwrapPath', './bwrap'],
    ['hiddenFolders', ['dsh-home']],
    ['hiddenFolders', ['']],
    ['bwrapPath', '~/bwrap'],
    ['hiddenFolders', ['/home/you/run\nexec sh']],
    ['readableFolders', ['/home/YOU/.local/share/fieldbook/a\rb']],
    ['bwrapPath', '/home/you/a\u0000b'],
    ['home', 'you'],
    ['home', '/home/you\n'],
    ['extraSockets', ['x.sock']],
    ['extraSockets', ['/var/lib/x/socket', '/a\nb']],
  ] as [keyof SandboxRunnerOptions, string | string[]][])('refuses %s %j', (name, path) => {
    expect(() => sandboxRunnerScript({ ...PATHS, network: 'ask', [name]: path })).toThrow(`${name} must be an absolute path on one line`)
  })

  it('refuses a readable folder that is in none of the hidden ones', () => {
    for (const folder of ['/home/YOU/.local/share/fieldbook', '/home/YOU/.local/share/fieldbookx/node', '/opt/node']) {
      expect(() => sandboxRunnerScript({ ...PATHS, readableFolders: [folder], network: 'ask' }), folder).toThrow('each of readableFolders must be in one of hiddenFolders')
    }
  })

  it('refuses a network setting it does not know', () => {
    expect(() => sandboxRunnerScript({ ...PATHS, network: 'never' as 'ask' })).toThrow('network must be "per-site", "every-site", "ask" or "allow"')
  })
})

// The script run as dsh runs it, by /bin/sh -c, with a stand-in for bwrap that prints the arguments it is given, each followed
// by a NUL; for a descriptor given as a path, /proc/self/fd/N, it adds "=" and the file the descriptor is open on.
// This needs no bwrap and starts nothing else; the real sandbox is tried in the integration tests.
describe.skipIf(process.platform !== 'linux')('sandboxRunnerScript: run by sh', () => {
  let root = ''
  // Folder and file names that a careless script would split, expand or end early.
  const awkward = (): string => join(root, `it's a "dir" with $HOME and \\ and *`)
  // Fieldbook's folders: three that are there, one that is not (it is left out), and Node's copy in the first.
  const paths = (): Omit<SandboxRunnerOptions, 'network'> => ({
    bwrapPath: join(awkward(), "b'w rap"),
    hiddenFolders: [join(awkward(), 'data'), join(awkward(), "run 'folder'"), join(awkward(), 'not made'), join(awkward(), 'state $x')],
    readableFolders: [join(awkward(), 'data', 'node')],
  })
  beforeAll(() => {
    // As the kernel names it, which is how the script and the stand-in see the folders in it.
    root = mkdtempSync(join(testFolder(), 'fieldbook-runner-'))
    mkdirSync(awkward())
    for (const folder of [join(awkward(), 'data'), join(awkward(), "run 'folder'"), join(awkward(), 'state $x')]) mkdirSync(folder)
    writeFileSync(
      paths().bwrapPath,
      [
        '#!/bin/sh',
        'for a do',
        '  case $a in',
        '    /proc/self/fd/[0-9]) printf \'%s=%s\\0\' "$a" "$(readlink "/proc/$$/fd/${a#/proc/self/fd/}")" ;;',
        "    *) printf '%s\\0' \"$a\" ;;",
        '  esac',
        'done',
        '',
      ].join('\n'),
    )
    chmodSync(paths().bwrapPath, 0o755)
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function run(network: SandboxRunnerOptions['network'], args: readonly string[], more: Partial<SandboxRunnerOptions> = {}, env: Record<string, string | undefined> = process.env): { status: number | null; args: string[]; stderr: string } {
    // As dsh runs it: runnerCommand, then bwrap's arguments, "--" and the command.
    const [shell = '', ...rest] = sandboxRunnerCommand({ ...paths(), ...more, network })
    const result = spawnSync(shell, [...rest, ...args], { encoding: 'utf8', timeout: 10_000, env })
    const printed = result.stdout === '' ? [] : result.stdout.split('\0').slice(0, -1)
    return { status: result.status, args: printed, stderr: result.stderr }
  }

  // dsh's bwrap arguments for a project folder, as dsh-sandbox-local builds them, with a folder name that has spaces.
  const DSH = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', '/home/YOU/my project', '/home/YOU/my project']
  // A command whose own arguments include a second "--", an empty one, and characters the shell would act on.
  const COMMAND = ['sh', '-c', 'echo "$@"', 'x', '--', '', "it's", 'two\nlines', '$HOME', '*', '"quoted"', '--bind', '/tmp', '/tmp']
  const UNSET = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO', 'NODE_EXTRA_CA_CERTS'].flatMap((name) => ['--unsetenv', name])
  // With /run empty, the folders NixOS and Guix System keep their programs in, again, where they exist.
  const SYSTEM_PROGRAMS = ['/run/current-system', '/run/wrappers', '/run/setuid-programs', '/run/opengl-driver'].flatMap((folder) => ['--ro-bind-try', folder, folder])
  // pnpm told to clone or copy packages, never to hard-link them to its store (the other case of the name taken away).
  const PNPM = [
    ...['NPM_CONFIG_PACKAGE_IMPORT_METHOD', 'PNPM_CONFIG_PACKAGE_IMPORT_METHOD'].flatMap((name) => ['--unsetenv', name]),
    ...['--setenv', 'npm_config_package_import_method', 'clone-or-copy', '--setenv', 'pnpm_config_package_import_method', 'clone-or-copy', '--setenv', 'UV_LINK_MODE', 'copy'],
  ]
  const ASK = [...UNSET, '--new-session', '--unshare-ipc', '--tmpfs', '/tmp', '--tmpfs', '/run', ...PNPM, ...SYSTEM_PROGRAMS, '--unshare-net']
  // With "allow", what name lookups take in /run, and the file /etc/resolv.conf leads to on this computer when that is there.
  const resolvConf = existsSync('/etc/resolv.conf') ? realpathSync('/etc/resolv.conf') : ''
  const ALLOW = [
    ...UNSET,
    '--new-session',
    '--unshare-ipc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
    ...PNPM,
    ...SYSTEM_PROGRAMS,
    ...['/run/systemd/resolve', '/run/avahi-daemon/socket'].flatMap((folder) => ['--ro-bind-try', folder, folder]),
    ...(resolvConf.startsWith('/run/') ? ['--ro-bind-try', resolvConf, resolvConf] : []),
  ]
  // The sockets of the built-in list that this computer has (none, on most), /dev/null over each.
  const serviceSockets = (): string[] =>
    ['/var/snap/lxd/common/lxd/unix.socket', '/var/lib/incus/unix.socket', '/var/guix/daemon-socket/socket']
      .filter((path) => existsSync(path) && statSync(path).isSocket())
      .flatMap((socket) => ['--ro-bind', '/dev/null', socket])
  // Then Fieldbook's folders that are there, empty, and Node's copy readable.
  const hides = (): string[] => [...serviceSockets(), ...folders()]
  const folders = (): string[] => [
    ...['data', "run 'folder'", 'state $x'].flatMap((folder) => ['--tmpfs', join(awkward(), folder)]),
    '--ro-bind-try',
    join(awkward(), 'data', 'node'),
    join(awkward(), 'data', 'node'),
    '--',
  ]
  /** The mounts that keep `names` of folder `from` read-only at `to`, from descriptors 3, 4, 5, 6, 8 and 9 in turn. */
  const kept = (from: string, to: string, names: readonly string[], first = 0): string[] =>
    names.flatMap((name, index) => ['--ro-bind', `/proc/self/fd/${[3, 4, 5, 6, 8, 9][first + index]}=${from}/${name}`, `${to}/${name}`])
  /** The program the command is started through when descriptors were opened: it closes them, then runs it. */
  const closing = (...descriptors: number[]): string[] => ['/bin/sh', '-c', `exec${descriptors.map((fd) => ` ${fd}<&-`).join('')}; exec "$@"`, 'fieldbook-sandbox']
  /** A folder under the test's own, with these files (ending in "/": folders) in it. */
  function folder(name: string, entries: readonly string[]): string {
    const path = join(awkward(), name)
    mkdirSync(path)
    for (const entry of entries) {
      if (entry.endsWith('/')) mkdirSync(join(path, entry))
      else writeFileSync(join(path, entry), '')
    }
    return path
  }

  it('with "ask", puts its own arguments just before the first "--", and passes everything else as it was', () => {
    const result = run('ask', [...DSH, '--', ...COMMAND])
    expect(result).toEqual({ status: 0, args: [...DSH, ...ASK, ...hides(), ...COMMAND], stderr: '' })
  })

  it('with "allow", the same without --unshare-net, and with what name lookups take in /run', () => {
    const result = run('allow', [...DSH, '--', ...COMMAND])
    expect(result).toEqual({ status: 0, args: [...DSH, ...ALLOW, ...hides(), ...COMMAND], stderr: '' })
  })

  it("makes dsh's mounts into a folder it empties again after emptying it, with dsh's own option, and no others", () => {
    const mounts = ['--bind', '/tmp/a project', '/tmp/a project', '--ro-bind-try', '/run/user/1000/x', '/run/user/1000/x', '--bind', '/run/y', '/run/y', '--bind-try', '/home/YOU/z', '/home/YOU/z', '--ro-bind', '/tmp', '/tmp']
    const again = ['--bind', '/tmp/a project', '/tmp/a project', '--ro-bind-try', '/run/user/1000/x', '/run/user/1000/x']
    for (const [network, ours] of [['ask', ASK], ['allow', ALLOW]] as const) {
      expect(run(network, [...mounts, '--', 'true']).args, network).toEqual([...mounts, ...ours, ...again, '--bind', '/run/y', '/run/y', '--ro-bind', '/tmp', '/tmp', ...hides(), 'true'])
    }
  })

  it('keeps the protected files read-only in every folder commands may write in, from descriptors it then closes', () => {
    const everything = ['.git/', '.vscode/', '.envrc', '.devcontainer/', '.devcontainer.json', '.husky/']
    const a = folder('a', ['.git/', '.envrc', 'src/'])
    const b = folder('b', everything)
    const c = folder('c', ['.git', '.vscode/', 'README.md'])
    const mounts = ['--ro-bind', '/', '/', '--bind', a, a, '--ro-bind', b, b, '--dev-bind', c, '/elsewhere/c']
    expect(run('ask', [...mounts, '--', ...COMMAND])).toEqual({
      status: 0,
      args: [...mounts, ...ASK, ...kept(a, a, ['.git', '.envrc']), ...kept(c, '/elsewhere/c', ['.git', '.vscode'], 2), ...hides(), ...closing(3, 4, 5, 6), ...COMMAND],
      stderr: '',
    })
  })

  it('keeps all six names and the workspace files at the top of the folder, skipping descriptor 7, and refuses a seventh', () => {
    const project = folder('six', ['.git/', '.vscode/', '.envrc', '.devcontainer/', '.devcontainer.json', 'my app.code-workspace', 'deeper/', 'deeper/x.code-workspace', 'a.code-workspace.bak'])
    const mounts = ['--bind', project, project]
    expect(run('allow', [...mounts, '--', 'true'])).toEqual({
      status: 0,
      args: [...mounts, ...ALLOW, ...kept(project, project, ['.git', '.vscode', '.envrc', '.devcontainer', '.devcontainer.json', 'my app.code-workspace']), ...hides(), ...closing(3, 4, 5, 6, 8, 9), 'true'],
      stderr: '',
    })
    writeFileSync(join(project, '.hidden.code-workspace'), '')
    expect(run('allow', [...mounts, '--', 'true'])).toEqual({
      status: 1,
      args: [],
      stderr: 'fieldbook-sandbox: the project has more than 6 files and folders to keep read-only (.git, .vscode, .code-workspace files and the like), so the command was not run\n',
    })
  })

  it('mounts nothing for a name that is a symbolic link, wherever it leads, nor for one that is missing', () => {
    const project = folder('links', ['.git/', 'inside/'])
    symlinkSync('inside', join(project, '.vscode'))
    symlinkSync(join(root, '..'), join(project, '.devcontainer'))
    symlinkSync('../../../../../../../../../../run', join(project, '.husky'))
    symlinkSync('missing', join(project, '.envrc'))
    symlinkSync('.git', join(project, 'loop.code-workspace'))
    const mounts = ['--bind', project, project]
    expect(run('ask', [...mounts, '--', 'true']).args).toEqual([...mounts, ...ASK, ...kept(project, project, ['.git']), ...hides(), ...closing(3), 'true'])
  })

  it('finds the files of a folder that dsh names through a link, and mounts them where dsh mounted the folder', () => {
    const project = folder('real', ['.git/'])
    const named = join(root, 'a link to it')
    symlinkSync(project, named)
    expect(run('ask', ['--bind', named, '/project', '--', 'true']).args).toEqual(['--bind', named, '/project', ...ASK, ...kept(project, '/project', ['.git']), ...hides(), ...closing(3), 'true'])
  })

  it("puts /dev/null over each socket it is to hide that is a socket now: the services', Docker Desktop's at home, those found", async () => {
    // Short paths: a socket's must fit in about 108 bytes.
    const home = join(root, 'h')
    const found = join(root, 's', 'found.sock')
    const notASocket = join(root, 's', 'plain')
    mkdirSync(join(home, '.docker', 'run'), { recursive: true })
    mkdirSync(join(root, 's'))
    const servers = [createServer(), createServer()]
    await Promise.all(servers.map((server, index) => new Promise<void>((resolve) => server.listen([join(home, '.docker', 'run', 'docker.sock'), found][index], resolve))))
    writeFileSync(notASocket, '')
    try {
      const hidden = [join(home, '.docker', 'run', 'docker.sock'), found].flatMap((socket) => ['--ro-bind', '/dev/null', socket])
      const result = run('allow', ['--', 'true'], { home, extraSockets: [found, notASocket, join(root, 's', 'missing.sock'), found] })
      expect(result).toEqual({ status: 0, args: [...ALLOW, ...serviceSockets(), ...hidden, ...folders(), 'true'], stderr: '' })
      // Without a home folder, Docker Desktop's are not looked for.
      expect(run('ask', ['--', 'true'], { extraSockets: [found] }).args).toEqual([...ASK, ...serviceSockets(), '--ro-bind', '/dev/null', found, ...folders(), 'true'])
    } finally {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    }
  })

  it('leaves a named pipe alone rather than wait on it', () => {
    const project = folder('pipe', ['.git/'])
    const made = spawnSync('mkfifo', [join(project, '.envrc')])
    expect(made.status).toBe(0)
    expect(run('ask', ['--bind', project, project, '--', 'true']).args).toEqual(['--bind', project, project, ...ASK, ...kept(project, project, ['.git']), ...hides(), ...closing(3), 'true'])
  })

  it("runs no command that could write in the home folder, one that holds it, or one of Fieldbook's folders or one that holds it, however dsh names it", () => {
    // Fieldbook's folders in a home folder, as on a person's computer: ~/.cache is not there yet.
    const home = join(awkward(), 'home')
    for (const path of ['.config/fieldbook', '.local/share/fieldbook/node', '.local/state', 'projects/app']) mkdirSync(join(home, path), { recursive: true })
    const own = { home, hiddenFolders: [join(home, '.config', 'fieldbook/'), join(home, '.local', 'share', 'fieldbook'), join(home, '.cache', 'fieldbook')], readableFolders: [join(home, '.local', 'share', 'fieldbook', 'node')] }
    const refused = (from: string, holds: string): { status: number; args: string[]; stderr: string } => ({
      status: 1,
      args: [],
      stderr: `fieldbook-sandbox: commands would be able to write in ${from}, which is or holds ${holds} (the home folder, or a folder of Fieldbook itself), so the command was not run: open a session in the folder of the project itself\n`,
    })
    const link = join(root, 'home-link')
    symlinkSync(home, link)
    // The home folder itself, as written, with a slash at the end, through a link, mounted elsewhere; and one above it.
    expect(run('ask', ['--bind', home, home, '--', 'true'], own)).toEqual(refused(home, home))
    expect(run('ask', ['--bind', `${link}/`, '/elsewhere/home', '--', 'true'], own)).toEqual(refused(`${link}/`, home))
    expect(run('ask', ['--ro-bind', '/', '/', '--bind', dirname(home), dirname(home), '--', 'true'], own)).toEqual(refused(dirname(home), home))
    // A folder that holds one of Fieldbook's, or is one, or holds the way to one that is not there yet (~/.cache).
    expect(run('ask', ['--bind', join(home, '.config'), join(home, '.config'), '--', 'true'], own)).toEqual(refused(join(home, '.config'), join(home, '.config', 'fieldbook')))
    expect(run('ask', ['--bind', join(home, '.local'), join(home, '.local'), '--', 'true'], own)).toEqual(refused(join(home, '.local'), join(home, '.local', 'share', 'fieldbook')))
    expect(run('ask', ['--bind', join(home, '.config', 'fieldbook'), '/x', '--', 'true'], own)).toEqual(refused(join(home, '.config', 'fieldbook'), join(home, '.config', 'fieldbook')))
    mkdirSync(join(home, '.cache'))
    expect(run('ask', ['--dev-bind', join(home, '.cache'), join(home, '.cache'), '--', 'true'], own)).toEqual(refused(join(home, '.cache'), join(home, '.cache', 'fieldbook')))
    // Read-only, the same folders are no matter; and a project in the home folder, by any path, runs.
    expect(run('ask', ['--ro-bind', home, home, '--', 'true'], own).status).toBe(0)
    expect(run('ask', ['--bind', join(home, 'projects', 'app'), join(home, 'projects', 'app'), '--', 'true'], own).status).toBe(0)
    expect(run('ask', ['--bind', join(link, 'projects', 'app'), '/p', '--', 'true'], own).status).toBe(0)
  })

  it("mounts each folder on the way to the proxy's folder that is in a folder commands may write in on itself, first", () => {
    // The proxy's folder outside Fieldbook's hidden ones, in the project: it and the folders on the way to it are kept in place.
    const project = join(awkward(), 'proxy-pins')
    const sockets = join(project, 'proxy', 'sockets')
    mkdirSync(sockets, { recursive: true })
    const proxied = run('per-site', ['--bind', project, project, '--', 'true'], { proxy: { socketsDir: `${sockets}/`, nodePath: '/usr/bin/node' } })
    expect(proxied.status).toBe(0)
    expect(proxied.args.slice(0, 3 + ASK.length + 6)).toEqual(['--bind', project, project, ...ASK, '--bind', sockets, sockets, '--bind', join(project, 'proxy'), join(project, 'proxy')])
  })

  it('keeps in place the folders of the sockets it hides that are in a folder commands may write in, before it hides them, links followed', async () => {
    // A project with a socket of the list in a folder whose name the shell would split or expand, and a socket named
    // by Fieldbook (an extra one) in ./.docker/run and another through a link of the person's, kept in place where it
    // leads. Short names: a socket's path must fit in 108 bytes.
    const project = join(root, 'sh')
    const listed = join(project, 'a b', '*', 's')
    const docker = join(project, '.docker', 'run', 'docker.sock')
    const linked = join(project, 'lnk', 'e.sock')
    for (const folder of [dirname(listed), dirname(docker), join(project, 'real-s')]) mkdirSync(folder, { recursive: true })
    symlinkSync('real-s', join(project, 'lnk'))
    const list = join(root, 'socket-list')
    writeFileSync(list, `${listed}\n`)
    const servers = [createServer(), createServer(), createServer()]
    await Promise.all(servers.map((server, index) => new Promise<void>((resolve) => server.listen([docker, listed, linked][index], resolve))))
    try {
      const result = run('ask', ['--bind', project, project, '--', 'true'], { socketsFile: list, extraSockets: [docker, linked], hiddenFolders: [], readableFolders: [] })
      expect(result.status).toBe(0)
      const pins = ['.docker', '.docker/run', 'real-s', 'a b/*', 'a b'].map((folder) => ['--bind', join(project, folder), join(project, folder)])
      const at = (words: readonly string[]): number => result.args.findIndex((_, index) => words.every((word, offset) => result.args[index + offset] === word))
      for (const pin of pins) expect(at(pin), pin.join(' ')).toBeGreaterThan(2)
      const hidden = [at(['--ro-bind', '/dev/null', docker]), at(['--ro-bind', '/dev/null', listed]), at(['--ro-bind', '/dev/null', join(project, 'real-s', 'e.sock')])]
      for (const index of hidden) expect(index).toBeGreaterThan(Math.max(...pins.map(at)))
      expect(result.args.filter((word) => word === '--bind')).toHaveLength(pins.length + 1)
    } finally {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    }
  })

  it("runs no command where one of Fieldbook's folders, or the way to it, is a link that was not there when the script was made", () => {
    const home = join(awkward(), 'linked home')
    mkdirSync(join(home, 'decoy', 'fieldbook'), { recursive: true })
    const own = { hiddenFolders: [join(home, '.config', 'fieldbook')], readableFolders: [] }
    // Not there at all: nothing to hide, and the command runs.
    expect(run('ask', ['--', 'true'], own).status).toBe(0)
    symlinkSync('decoy', join(home, '.config'))
    expect(run('ask', ['--', 'true'], own)).toEqual({
      status: 1,
      args: [],
      stderr: `fieldbook-sandbox: ${join(home, '.config', 'fieldbook')} is reached through a link that was not there when the agent started, so the command was not run. A command the agent ran may have made it, to show Fieldbook's own files to commands, or you may have: if it was you, start the agent again; if not, remove the link\n`,
    })
    // A link to nothing at all, the same.
    rmSync(join(home, '.config'))
    symlinkSync('nowhere', join(home, '.config'))
    expect(run('ask', ['--', 'true'], own).stderr).toContain(`${join(home, '.config')} is reached through a link`)
  })

  it('adds its arguments once, before the first "--" only', () => {
    expect(run('ask', ['--', '--', '--']).args).toEqual([...ASK, ...hides(), '--', '--'])
  })

  describe("with the supervisor's plan of the hard-linked files (linked-protection.ts)", () => {
    const plan = (): string => join(awkward(), 'data', 'linked-files')
    const NOT_LOOKED = "Fieldbook has not yet looked through it for files that are also somewhere else (hard links, such as pnpm's node_modules), which it keeps commands from changing: it does before the next tool call"
    /** A project with a package's folder of hard-linked files, as pnpm lays them out. */
    function pnpmProject(name: string): { project: string; pin: string; kept: string; file: string } {
      const project = folder(name, ['.git/', 'node_modules/', 'node_modules/.pnpm/', 'node_modules/.pnpm/pkg/'])
      writeFileSync(join(project, 'node_modules', '.pnpm', 'pkg', 'index.js'), '')
      return { project, pin: join(project, 'node_modules'), kept: join(project, 'node_modules', '.pnpm'), file: join(project, 'node_modules', '.pnpm', 'pkg', 'index.js') }
    }
    const more = (): Partial<SandboxRunnerOptions> => ({ linkedFile: plan() })

    it('mounts a folder it has no plan for read-only, and says why; and one whose plan says it cannot be kept, with the plan\'s why', () => {
      const { project } = pnpmProject('no plan')
      rmSync(plan(), { force: true })
      const mounts = ['--ro-bind', '/', '/', '--bind', project, project]
      // No .git kept read-only on its own: the whole folder is.
      expect(run('ask', [...mounts, '--', 'true'], more())).toEqual({
        status: 0,
        args: ['--ro-bind', '/', '/', '--ro-bind', project, project, ...ASK, ...hides(), 'true'],
        stderr: `fieldbook-sandbox: commands can only read ${project} for now, not write in it: ${NOT_LOOKED}\n`,
      })
      // A plan for another folder only, and a plan that is a link, are none.
      writeFileSync(plan(), `folder ${project}x\nok\n`)
      expect(run('ask', [...mounts, '--', 'true'], more()).args).toContain('--ro-bind')
      expect(run('ask', [...mounts, '--', 'true'], more()).args).not.toContain('--bind')
      writeFileSync(join(awkward(), 'elsewhere'), `folder ${project}\nok\n`)
      rmSync(plan())
      symlinkSync(join(awkward(), 'elsewhere'), plan())
      expect(run('ask', [...mounts, '--', 'true'], more()).args).not.toContain('--bind')
      rmSync(plan())
      writeFileSync(plan(), `folder ${project}\nrefuse it is too big\n`)
      expect(run('ask', ['--bind-try', project, project, '--', 'true'], more())).toEqual({
        status: 0,
        args: ['--ro-bind-try', project, project, ...ASK, ...hides(), 'true'],
        stderr: `fieldbook-sandbox: commands can only read ${project} for now, not write in it: it is too big\n`,
      })
    })

    it('mounts each folder on the way on itself first, then each file and folder of the plan read-only, where dsh mounts the folder', () => {
      const { project, pin, kept: whole, file } = pnpmProject('planned')
      writeFileSync(plan(), `# a comment\nfolder /elsewhere\nok\npin /elsewhere/x\nfolder ${project}\nok\npin ${pin}\ndir ${whole}\nfile ${file}\nfolder /other\nrefuse no\n`)
      const mounts = ['--ro-bind', '/', '/', '--bind', project, project]
      expect(run('ask', [...mounts, '--', 'true'], more())).toEqual({
        status: 0,
        args: [...mounts, ...ASK, '--bind', pin, pin, '--ro-bind', whole, whole, '--ro-bind', file, file, ...kept(project, project, ['.git']), ...hides(), ...closing(3), 'true'],
        stderr: '',
      })
      // dsh's folder mounted at another path: each where it is in that one.
      expect(run('ask', ['--bind', project, '/work', '--', 'true'], more()).args).toEqual([
        '--bind',
        project,
        '/work',
        ...ASK,
        '--bind',
        pin,
        '/work/node_modules',
        '--ro-bind',
        whole,
        '/work/node_modules/.pnpm',
        '--ro-bind',
        file,
        '/work/node_modules/.pnpm/pkg/index.js',
        ...kept(project, '/work', ['.git']),
        ...hides(),
        ...closing(3),
        'true',
      ])
      // An empty plan: nothing more to mount.
      writeFileSync(plan(), `folder ${project}\nok\n`)
      expect(run('ask', [...mounts, '--', 'true'], more()).args).toEqual([...mounts, ...ASK, ...kept(project, project, ['.git']), ...hides(), ...closing(3), 'true'])
    })

    it('runs no command where a path of the plan is gone, is a link now, or is not in the folder', () => {
      const { project, pin, kept: whole } = pnpmProject('moved')
      const mounts = ['--bind', project, project]
      const moved = (path: string): string =>
        `fieldbook-sandbox: ${path}, which Fieldbook keeps read-only (a file that is also somewhere else, a folder of such files, or a folder on the way to one), has moved or gone since Fieldbook looked through ${project}, so the command was not run: Fieldbook looks again before the next tool call, so try it again\n`
      for (const path of [join(project, 'gone'), '/etc/passwd', `${project}x/a`]) {
        writeFileSync(plan(), `folder ${project}\nok\npin ${pin}\nfile ${path}\n`)
        expect(run('ask', [...mounts, '--', 'true'], more()), path).toEqual({ status: 1, args: [], stderr: moved(path) })
      }
      renameSync(whole, `${whole}-old`)
      symlinkSync(`${whole}-old`, whole)
      writeFileSync(plan(), `folder ${project}\nok\npin ${pin}\ndir ${whole}\n`)
      expect(run('ask', [...mounts, '--', 'true'], more())).toEqual({ status: 1, args: [], stderr: moved(whole) })
    })
  })

  describe('with the proxy ("Ask per site" and "Every site")', () => {
    // Short enough for a socket's path, with a quote and a space in it.
    let socketsDir = ''
    const sockets = (): string => socketsDir
    const NODE = '/opt/fieldbook node/bin/node'
    const proxy = (): Partial<SandboxRunnerOptions> => ({ proxy: { socketsDir: sockets(), nodePath: NODE } })
    const VARIABLES = PROXY_VARIABLES.flatMap(([name, value]) => ['--setenv', name, value])
    const FORWARDING = ['/bin/sh', '-c', `exec; r=$(NODE_OPTIONS= NODE_USE_ENV_PROXY= "$1" -e "$2" ${PROXY_SOCKET} </dev/null 2>/dev/null 7>&- &); shift 2; if [ "$r" != ready ]; then echo "fieldbook-sandbox: Fieldbook's network proxy could not start in the sandbox, so this command has no network" >&2; fi; exec "$@"`, 'fieldbook-sandbox', NODE, FORWARDER]
    const servers: ReturnType<typeof createServer>[] = []
    beforeAll(async () => {
      socketsDir = join(mkdtempSync(join(testFolder(), 'fbp-')), "p 'x")
      mkdirSync(sockets(), { recursive: true })
      for (const name of ['session-1', 'other']) {
        const server = createServer()
        await new Promise<void>((resolve, reject) => server.once('error', reject).listen(join(sockets(), name), resolve))
        servers.push(server)
      }
      writeFileSync(join(sockets(), 'plain-file'), '')
      symlinkSync(join(sockets(), 'other'), join(sockets(), 'linked'))
    })
    afterAll(async () => {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
      rmSync(join(socketsDir, '..'), { recursive: true, force: true })
    })
    const env = (sessionId: string | undefined): Record<string, string | undefined> => ({ PATH: process.env['PATH'], ...(sessionId === undefined ? {} : { DSH_SESSION_ID: sessionId }) })

    it.each(['per-site', 'every-site'] as const)('with %s, mounts the socket of the session dsh names, sets the proxy variables, and starts the forwarder before the command', (network) => {
      const result = run(network, ['--', 'curl', 'https://example.com'], proxy(), env('session-1'))
      expect(result.stderr).toBe('')
      const head = folders().slice(0, -1)
      expect(result.args).toEqual([...ASK, ...hides().slice(0, -(head.length + 1)), ...head, '--ro-bind', join(sockets(), 'session-1'), PROXY_SOCKET, ...VARIABLES, '--', ...FORWARDING, 'curl', 'https://example.com'])
    })

    it.each([
      ['no session ID', undefined, ''],
      ['a session ID with a slash', '../other', ''],
      ['a session ID with a dot', 'a.b', ''],
      ['a session ID too long', 'x'.repeat(65), 'not open'],
      ['a session whose socket is not there', 'nobody', 'not open'],
      ['a session whose socket is a link', 'linked', 'not open'],
      ['a session whose "socket" is a plain file', 'plain-file', 'not open'],
    ])('with %s, runs the command with no network and no proxy', (_name, sessionId, said) => {
      const result = run('per-site', ['--', 'true'], proxy(), env(sessionId))
      expect(result.args).toEqual([...ASK, ...hides(), 'true'])
      expect(result.args).not.toContain(PROXY_SOCKET)
      if (said === '') expect(result.stderr).toBe('')
      else expect(result.stderr).toMatch(/network proxy is not open for this session yet, so this command has no network/)
    })

    it('closes the descriptors of protected files before it starts the forwarder', () => {
      const project = folder('proxied', ['.git/'])
      const result = run('per-site', ['--bind', project, project, '--', 'true'], proxy(), env('session-1'))
      expect(result.args.slice(result.args.indexOf('--') + 1, result.args.indexOf('--') + 3)).toEqual(['/bin/sh', '-c'])
      expect(result.args[result.args.indexOf('--') + 3]).toMatch(/^exec 3<&-; r=\$\(/)
    })

    it('refuses to be made without the proxy folder and Node', () => {
      expect(() => sandboxRunnerScript({ ...paths(), network: 'per-site' })).toThrow(/need the proxy folder/)
      expect(() => sandboxRunnerScript({ ...paths(), network: 'every-site', proxy: { socketsDir: 'relative', nodePath: NODE } })).toThrow(/proxy must be an absolute path/)
    })
  })

  it('runs nothing when there is no "--" to put its arguments before', () => {
    for (const args of [[], DSH, ['--bind', '/a', '/a', 'true']]) {
      const result = run('ask', args)
      expect(result).toEqual({ status: 1, args: [], stderr: 'fieldbook-sandbox: no "--" in the arguments, so the command was not run\n' })
    }
  })
})

describe('the folders a long list of sockets is hidden by', () => {
  const each = (folder: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${folder}/${i}/s`)

  it('are none while the sockets fit in bwrap\'s arguments one by one, however they lie', () => {
    expect(socketFoldersToHide(each('/srv/sockets', ONE_BY_ONE_ARGUMENTS / 3))).toEqual([])
    expect(socketFoldersToHide([...Array.from({ length: 300 }, (_, i) => `/mnt/data/d${i}/s.sock`), ...each('/mnt/data/x', 16)])).toEqual([])
    expect(socketsFileText(['/srv/a.sock'])).toBe('/srv/a.sock\n')
  })

  it('are, for a long one, the folders with the most of them, only until the rest fits, never one above a folder that would do', () => {
    const tmp = each('/mnt/data/tmp', 2500)
    const deep = each('/home/you/.cache/app/sockets', SOCKETS_TO_HIDE_FOLDER)
    const scattered = Array.from({ length: SOCKETS_TO_HIDE_FOLDER - 1 }, (_, i) => `/home/you/p${i}/s.sock`)
    const top = Array.from({ length: SOCKETS_TO_HIDE_FOLDER }, (_, i) => `/srv${i}/s.sock`)
    // /mnt/data/tmp alone brings the rest within bounds: not /mnt/data above it, nor the small folder in the home.
    expect(socketFoldersToHide([...tmp, ...deep, ...scattered, ...top])).toEqual(['/mnt/data/tmp'])
    // Two large folders side by side: both, and not their common folder, which holds no socket of its own left.
    expect(socketFoldersToHide([...each('/mnt/data/a', 2500), ...each('/mnt/data/b', 2500)])).toEqual(['/mnt/data/a', '/mnt/data/b'])
    // Spread too thin to fold (no folder but the top's with 16): nothing is chosen, rather than the top of the disk.
    expect(socketFoldersToHide(Array.from({ length: 2500 }, (_, i) => `/d${i}/s.sock`))).toEqual([])
  })

  it('are written after the sockets, on lines of their own that an older script reads past', () => {
    const text = socketsFileText(each('/mnt/data/tmp', 2500))
    expect(text.endsWith(`/mnt/data/tmp/2499/s\n${FOLDER_LINE}/mnt/data/tmp\n`)).toBe(true)
    expect(text.split('\n').filter((line) => line !== '' && !line.startsWith('/'))).toEqual([`${FOLDER_LINE}/mnt/data/tmp`])
  })
})
