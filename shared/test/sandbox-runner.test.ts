import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sandboxRunnerScript } from '../src/sandbox-runner.ts'
import type { SandboxRunnerOptions } from '../src/sandbox-runner.ts'

const PATHS = {
  bwrapPath: '/usr/bin/bwrap',
  credentialsFile: '/home/YOU/.local/share/fieldbook/dsh-home/.credentials.yaml',
  runDir: '/home/YOU/.local/share/fieldbook/run',
  emptyFile: '/home/YOU/.local/share/fieldbook/empty',
}

describe('sandboxRunnerScript: the text', () => {
  // Set FIELDBOOK_UPDATE_GOLDEN=1 to write these files again after a change that is meant.
  it.each(['ask', 'allow'] as const)('is the script in golden/sandbox-%s.sh', (network) => {
    const file = fileURLToPath(new URL(`./golden/sandbox-${network}.sh`, import.meta.url))
    const script = sandboxRunnerScript({ ...PATHS, network })
    if (process.env['FIELDBOOK_UPDATE_GOLDEN'] === '1') writeFileSync(file, script)
    expect(existsSync(file), `${file} is missing`).toBe(true)
    expect(script).toBe(readFileSync(file, 'utf8'))
  })

  it('is a POSIX sh script whose last step runs bwrap with the arguments it built', () => {
    for (const network of ['ask', 'allow'] as const) {
      const lines = sandboxRunnerScript({ ...PATHS, network }).split('\n')
      expect(lines[0]).toBe('#!/bin/sh')
      expect(lines.at(-2)).toBe(`exec '/usr/bin/bwrap' "$@"`)
      expect(lines.at(-1)).toBe('')
    }
  })

  it('is the same every time for the same paths', () => {
    expect(sandboxRunnerScript({ ...PATHS, network: 'ask' })).toBe(sandboxRunnerScript({ network: 'ask', ...PATHS }))
  })

  it('writes each path as one single-quoted word, whatever is in it', () => {
    const script = sandboxRunnerScript({ ...PATHS, runDir: "/home/y o u/it's $HOME/\"run\"\\`x`", network: 'allow' })
    expect(script).toContain(`--tmpfs '/home/y o u/it'\\''s $HOME/"run"\\\`x\`' --`)
  })

  it.each([
    ['bwrapPath', 'bwrap'],
    ['bwrapPath', './bwrap'],
    ['credentialsFile', 'dsh-home/.credentials.yaml'],
    ['runDir', ''],
    ['emptyFile', '~/empty'],
    ['runDir', '/home/you/run\nexec sh'],
    ['credentialsFile', '/home/you/a\rb'],
    ['emptyFile', '/home/you/a\u0000b'],
  ] as [keyof SandboxRunnerOptions, string][])('refuses %s %j', (name, path) => {
    expect(() => sandboxRunnerScript({ ...PATHS, network: 'ask', [name]: path })).toThrow(`${name} must be an absolute path on one line`)
  })

  it('refuses a network setting it does not know', () => {
    expect(() => sandboxRunnerScript({ ...PATHS, network: 'never' as 'ask' })).toThrow('network must be "ask" or "allow"')
  })
})

// The script run by the system's sh, with a stand-in for bwrap that prints the arguments it is given, each followed
// by a NUL. This needs no bwrap and starts nothing else; the real sandbox is tried in the integration tests.
describe.skipIf(process.platform === 'win32')('sandboxRunnerScript: run by sh', () => {
  let root = ''
  // Folder and file names that a careless script would split, expand or end early.
  const awkward = (): string => join(root, `it's a "dir" with $HOME and \\ and *`)
  const paths = (): Omit<SandboxRunnerOptions, 'network'> => ({
    bwrapPath: join(awkward(), "b'w rap"),
    credentialsFile: join(awkward(), 'dsh home', '.credentials.yaml'),
    runDir: join(awkward(), "run 'folder'"),
    emptyFile: join(awkward(), 'empty $file'),
  })
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'fieldbook-runner-'))
    mkdirSync(awkward())
    writeFileSync(paths().bwrapPath, "#!/bin/sh\nprintf '%s\\0' \"$@\"\n")
    chmodSync(paths().bwrapPath, 0o755)
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function run(network: 'ask' | 'allow', args: readonly string[]): { status: number | null; args: string[]; stderr: string } {
    const script = join(root, `fieldbook-sandbox-${network}`)
    writeFileSync(script, sandboxRunnerScript({ ...paths(), network }))
    chmodSync(script, 0o755)
    // Run the way dsh runs it: the script itself is the program.
    const result = spawnSync(script, args, { encoding: 'utf8' })
    const printed = result.stdout === '' ? [] : result.stdout.split('\0').slice(0, -1)
    return { status: result.status, args: printed, stderr: result.stderr }
  }

  // dsh's bwrap arguments for a project folder, as dsh-sandbox-local builds them, with a folder name that has spaces.
  const DSH = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', '/home/YOU/my project', '/home/YOU/my project']
  // A command whose own arguments include a second "--", an empty one, and characters the shell would act on.
  const COMMAND = ['sh', '-c', 'echo "$@"', 'x', '--', '', "it's", 'two\nlines', '$HOME', '*', '"quoted"', '--bind', '/tmp', '/tmp']
  const UNSET = ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'GPG_AGENT_INFO'].flatMap((name) => ['--unsetenv', name])
  const ASK = [...UNSET, '--new-session', '--unshare-ipc', '--tmpfs', '/tmp', '--tmpfs', '/run', '--unshare-net']
  const ALLOW = [...UNSET, '--new-session', '--unshare-ipc', '--tmpfs', '/tmp', '--tmpfs', '/run/user']
  // With "allow", an empty file over each service socket that exists on this computer.
  const sockets = (): string[] =>
    ['/run/docker.sock', '/run/containerd/containerd.sock', '/run/podman/podman.sock', '/run/snapd.socket', '/run/snapd-snap.socket', '/run/dbus/system_bus_socket']
      .filter((socket) => existsSync(socket) && statSync(socket).isSocket())
      .flatMap((socket) => ['--ro-bind', paths().emptyFile, socket])
  const hides = (): string[] => ['--ro-bind', paths().emptyFile, paths().credentialsFile, '--tmpfs', paths().runDir, '--']
  // In a folder dsh lets commands write in, the files other programs run code from, read-only where they exist.
  const protect = (from: string, to = from): string[] =>
    ['.git/config', '.git/hooks', '.git/modules', '.vscode', '.envrc', '.devcontainer'].flatMap((file) => ['--ro-bind-try', `${from}/${file}`, `${to}/${file}`])
  const PROJECT = '/home/YOU/my project'

  it('with "ask", puts its own arguments just before the first "--", and passes everything else as it was', () => {
    const result = run('ask', [...DSH, '--', ...COMMAND])
    expect(result).toEqual({ status: 0, args: [...DSH, ...ASK, ...protect(PROJECT), ...hides(), ...COMMAND], stderr: '' })
  })

  it('with "allow", the same without --unshare-net and with only /run/user empty, and the service sockets hidden', () => {
    const result = run('allow', [...DSH, '--', ...COMMAND])
    expect(result).toEqual({ status: 0, args: [...DSH, ...ALLOW, ...sockets(), ...protect(PROJECT), ...hides(), ...COMMAND], stderr: '' })
  })

  it("makes dsh's mounts into a folder it empties again after emptying it, with dsh's own option, and no others", () => {
    const mounts = ['--bind', '/tmp/a project', '/tmp/a project', '--ro-bind-try', '/run/user/1000/x', '/run/user/1000/x', '--bind', '/run/y', '/run/y', '--bind-try', '/home/YOU/z', '/home/YOU/z', '--ro-bind', '/tmp', '/tmp']
    const again = ['--bind', '/tmp/a project', '/tmp/a project', '--ro-bind-try', '/run/user/1000/x', '/run/user/1000/x']
    const protectedFiles = [...protect('/tmp/a project'), ...protect('/run/y'), ...protect('/home/YOU/z')]
    expect(run('ask', [...mounts, '--', 'true']).args).toEqual([...mounts, ...ASK, ...again, '--bind', '/run/y', '/run/y', '--ro-bind', '/tmp', '/tmp', ...protectedFiles, ...hides(), 'true'])
    expect(run('allow', [...mounts, '--', 'true']).args).toEqual([...mounts, ...ALLOW, ...sockets(), ...again, '--ro-bind', '/tmp', '/tmp', ...protectedFiles, ...hides(), 'true'])
  })

  it('keeps the protected files read-only in every folder commands may write in, and in no other', () => {
    const mounts = ['--ro-bind', '/', '/', '--bind', '/home/YOU/a', '/home/YOU/a', '--ro-bind', '/home/YOU/b', '/home/YOU/b', '--dev-bind', '/home/YOU/c', '/elsewhere/c']
    expect(run('ask', [...mounts, '--', 'true']).args).toEqual([...mounts, ...ASK, ...protect('/home/YOU/a'), ...protect('/home/YOU/c', '/elsewhere/c'), ...hides(), 'true'])
  })

  it('adds its arguments once, before the first "--" only', () => {
    expect(run('ask', ['--', '--', '--']).args).toEqual([...ASK, ...hides(), '--', '--'])
  })

  it('runs nothing when there is no "--" to put its arguments before', () => {
    for (const args of [[], DSH, ['--bind', '/a', '/a', 'true']]) {
      const result = run('ask', args)
      expect(result).toEqual({ status: 1, args: [], stderr: 'fieldbook-sandbox: no "--" in the arguments, so the command was not run\n' })
    }
  })
})
