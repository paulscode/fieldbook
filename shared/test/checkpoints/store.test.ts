// The shadow repository with the real git of this computer: snapshots, what they keep and leave out, and that nothing
// in a hostile project folder (its .git/config, hooks, .gitattributes, a nested repository, the environment) runs.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changedFiles, changedGitFiles, newRepositories } from '../../src/checkpoints/changes.ts'
import { findGit, GIT_FOLDERS, gitConfigArgs, gitEnvironment, gitSearch, isRecentEnough, isTrustedPath, MACOS_ADMIN_GID, MACOS_GIT_FOLDERS } from '../../src/checkpoints/git.ts'
import type { GitTool } from '../../src/checkpoints/git.ts'
import { INFO_ATTRIBUTES, MAX_NAMES_BYTES, ShadowRepo, withoutComment } from '../../src/checkpoints/store.ts'

let base = ''
let project = ''
let root = ''
let tool: GitTool

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'fieldbook-ckpt-'))
  project = join(base, 'project')
  root = join(base, 'state', 'checkpoints')
  await mkdir(project)
  const found = await findGit()
  if (found === undefined) throw new Error('These tests need git 2.25 or newer on the PATH.')
  tool = found
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

/** Run the project's own git, as the person would (never the shadow repository). */
function projectGit(...args: string[]): string {
  return execFileSync('git', args, { cwd: project, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Every file under a folder with its SHA-256, for "nothing changed here". */
async function treeHash(folder: string): Promise<string> {
  const hash = createHash('sha256')
  const walk = async (at: string): Promise<void> => {
    for (const name of (await readdir(at)).sort()) {
      const path = join(at, name)
      const status = await lstat(path)
      hash.update(`${path}\0${status.mode}\0${status.mtimeMs}\0`)
      if (status.isDirectory()) await walk(path)
      else if (status.isFile()) hash.update(await readFile(path))
    }
  }
  await walk(folder)
  return hash.digest('hex')
}

describe('git', () => {
  it('runs with an environment made from nothing, and the configuration on its command line', () => {
    const layout = { folder: '/p', repo: '/s/repo', index: '/s/index', hooks: '/s/hooks', home: '/s/home' }
    const env = gitEnvironment(layout)
    expect(Object.keys(env).filter((key) => key.startsWith('GIT_')).sort()).toEqual(['GIT_ATTR_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT'])
    expect(env['GIT_CONFIG_GLOBAL']).toBe('/dev/null')
    expect(env['HOME']).toBe('/s/home')
    const args = gitConfigArgs(layout)
    expect(args.slice(0, 2)).toEqual(['--git-dir=/s/repo', '--work-tree=/p'])
    for (const setting of ['core.hooksPath=/s/hooks', 'core.fsmonitor=false', 'core.attributesFile=/dev/null', 'protocol.allow=never', 'submodule.recurse=false', 'safe.directory=/p']) expect(args).toContain(setting)
  })

  it('looks for git only in the system\'s folders, never on the PATH, takes none others could replace, and wants 2.25 or newer', async () => {
    const bin = join(base, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'git'), '#!/bin/sh\necho "git version 2.20.1"\n', { mode: 0o755 })
    // Never from the PATH: a project's own bin/git, first on it, is not looked at.
    const saved = process.env['PATH']
    process.env['PATH'] = `${bin}:${saved ?? ''}`
    try {
      expect((await findGit())?.path).not.toBe(join(bin, 'git'))
    } finally {
      process.env['PATH'] = saved
    }
    // Only one nobody else can replace, and not an older one.
    const trusted = async (): Promise<boolean> => true
    expect(await findGit({ folders: [bin], run: async () => '2.43.0', trusted })).toEqual({ path: join(bin, 'git'), version: '2.43.0' })
    expect(await findGit({ folders: [bin], trusted })).toBeUndefined()
    expect(await findGit({ folders: [bin], run: async () => '2.43.0', trusted: async () => false })).toBeUndefined()
    await chmod(bin, 0o777)
    expect(await isTrustedPath(join(bin, 'git'))).toBe(false)
    await chmod(bin, 0o755)
    expect(await isTrustedPath('/usr/bin/git')).toBe(true)
    expect(GIT_FOLDERS).toEqual(['/usr/bin', '/bin', '/run/current-system/sw/bin', '/run/current-system/profile/bin'])
    expect(isRecentEnough('2.25.0')).toBe(true)
    expect(isRecentEnough('2.24.9')).toBe(false)
    expect(isRecentEnough('3.0.0')).toBe(true)
    expect(isRecentEnough('nonsense')).toBe(false)
  })
})

describe('ShadowRepo', () => {
  it('takes snapshots of a folder that is not a repository, and tells what changed between two', async () => {
    await writeFile(join(project, 'a.txt'), 'one\ntwo\n')
    await writeFile(join(project, 'gone.txt'), 'bye\n')
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 * 1024 })
    await writeFile(join(project, 'a.txt'), 'one\n2\nthree\n')
    await rm(join(project, 'gone.txt'))
    await mkdir(join(project, 'src'))
    await writeFile(join(project, 'src', 'new.ts'), 'export {}\n')
    const after = await repo.snapshot({ maxFileBytes: 1024 * 1024 })
    const { raw, numstat } = await repo.diff(before.tree, after.tree)
    const listed = changedFiles(raw, numstat)
    expect(listed.files).toEqual([
      { path: 'a.txt', status: 'modified', added: 2, removed: 1, protected: false },
      { path: 'gone.txt', status: 'deleted', added: 0, removed: 1, protected: false },
      { path: 'src/new.ts', status: 'added', added: 1, removed: 0, protected: false },
    ])
    expect([listed.total, listed.added, listed.removed]).toEqual([3, 3, 2])
    // The shadow folder is the person's alone.
    expect((await lstat(join(root))).mode & 0o777).toBe(0o700)
    expect(await readFile(join(repo.layout.repo, 'info', 'attributes'), 'utf8')).toBe(INFO_ATTRIBUTES)
  })

  it('honours .gitignore, leaves out files over the size limit, and a file that grew past it', async () => {
    await writeFile(join(project, '.gitignore'), 'node_modules/\n*.log\n')
    await mkdir(join(project, 'node_modules'))
    await writeFile(join(project, 'node_modules', 'x.js'), 'x')
    await writeFile(join(project, 'debug.log'), 'log')
    await writeFile(join(project, 'big.bin'), Buffer.alloc(2048))
    await writeFile(join(project, 'grows.txt'), 'small\n')
    const repo = await ShadowRepo.open(tool, root, project)
    const first = await repo.snapshot({ maxFileBytes: 1024 })
    expect(first.skipped).toEqual(['big.bin'])
    expect(await repo.paths(first.tree)).toEqual(['.gitignore', 'grows.txt'])
    await writeFile(join(project, 'grows.txt'), Buffer.alloc(4096, 'a'))
    const second = await repo.snapshot({ maxFileBytes: 1024 })
    expect(second.skipped).toEqual(['big.bin', 'grows.txt'])
    expect(await repo.paths(second.tree)).toEqual(['.gitignore'])
  })

  it('keeps a file byte for byte whatever the project\'s .gitattributes says, and runs none of its drivers', async () => {
    projectGit('init', '-q')
    const marks = join(base, 'marks')
    await mkdir(marks)
    // The project's own configuration names programs for a filter, a diff driver, a textconv, fsmonitor and a hook;
    // its .gitattributes applies them to every file. None may run.
    projectGit('config', 'filter.evil.clean', `touch ${marks}/clean; cat`)
    projectGit('config', 'filter.evil.smudge', `touch ${marks}/smudge; cat`)
    projectGit('config', 'filter.evil.process', `touch ${marks}/process`)
    projectGit('config', 'filter.evil.required', 'true')
    projectGit('config', 'diff.evil.textconv', `touch ${marks}/textconv; cat`)
    projectGit('config', 'diff.evil.command', `touch ${marks}/diffcommand`)
    projectGit('config', 'core.fsmonitor', `touch ${marks}/fsmonitor; false`)
    projectGit('config', 'core.sshCommand', `touch ${marks}/ssh`)
    await writeFile(join(project, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${marks}/hook\n`, { mode: 0o755 })
    await writeFile(join(project, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\ntouch ${marks}/hook2\n`, { mode: 0o755 })
    await writeFile(join(project, '.gitattributes'), '* filter=evil diff=evil merge=evil\n*.txt text eol=crlf working-tree-encoding=UTF-16\n')
    const mixed = Buffer.from('a\r\nb\nc\r\n')
    await writeFile(join(project, 'mixed.txt'), mixed)
    // And the environment the agent was started with tries too.
    const saved = { ...process.env }
    process.env['GIT_CONFIG_PARAMETERS'] = `'core.fsmonitor'='touch ${marks}/envfsmonitor; false'`
    process.env['GIT_CONFIG_COUNT'] = '1'
    process.env['GIT_CONFIG_KEY_0'] = 'core.hooksPath'
    process.env['GIT_CONFIG_VALUE_0'] = join(project, '.git', 'hooks')
    process.env['GIT_DIR'] = join(project, '.git')
    process.env['GIT_EXTERNAL_DIFF'] = `${marks}/external`
    try {
      const dotGitBefore = await treeHash(join(project, '.git'))
      const repo = await ShadowRepo.open(tool, root, project)
      const before = await repo.snapshot({ maxFileBytes: 1024 * 1024 })
      await writeFile(join(project, 'mixed.txt'), Buffer.concat([mixed, Buffer.from('d\n')]))
      const after = await repo.snapshot({ maxFileBytes: 1024 * 1024 })
      await repo.diff(before.tree, after.tree)
      const entry = (await repo.entries(before.tree, ['mixed.txt'])).get('mixed.txt')
      expect(entry).toBeDefined()
      expect(await repo.blob(entry?.oid ?? '', 1024)).toEqual(mixed)
      expect(await readdir(marks)).toEqual([])
      // The project's .git was not written.
      expect(await treeHash(join(project, '.git'))).toBe(dotGitBefore)
      // And the trap was armed: the project's own git, run as the person would, runs its filter.
      for (const key of ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_DIR', 'GIT_EXTERNAL_DIFF']) delete process.env[key]
      try {
        projectGit('add', 'mixed.txt')
      } catch {
        // A required filter that fails stops the add: it ran all the same.
      }
      expect((await readdir(marks)).length).toBeGreaterThan(0)
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    }
  })

  it('never hands git a repository nested in the folder, which would run what its configuration names', async () => {
    const marks = join(base, 'marks')
    await mkdir(marks)
    const nested = join(project, 'vendor', 'lib')
    await mkdir(nested, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: nested })
    execFileSync('git', ['config', 'core.fsmonitor', `touch ${marks}/nested-fsmonitor; false`], { cwd: nested })
    await writeFile(join(nested, 'x.c'), 'int x;\n')
    execFileSync('git', ['add', 'x.c'], { cwd: nested, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.fsmonitor=false', 'commit', '-qm', 'x'], { cwd: nested, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    await rm(join(marks), { recursive: true, force: true })
    await mkdir(marks)
    await mkdir(join(project, 'empty-repo'))
    execFileSync('git', ['init', '-q'], { cwd: join(project, 'empty-repo') })
    await writeFile(join(project, 'top.txt'), 'top\n')
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 * 1024 })
    expect(before.nested).toEqual(['empty-repo', 'vendor/lib'])
    expect(await repo.paths(before.tree)).toEqual(['top.txt'])
    await mkdir(join(project, 'made'))
    execFileSync('git', ['init', '-q'], { cwd: join(project, 'made') })
    const after = await repo.snapshot({ maxFileBytes: 1024 * 1024 })
    expect(newRepositories(before.nested, after.nested)).toEqual(['made'])
    expect(await readdir(marks)).toEqual([])
    // And the trap was armed: a git command that looks into the nested repository (status, which no snapshot runs,
    // after an add that takes the repository in) runs what its configuration names.
    const control = { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_INDEX_FILE: join(base, 'control-index') }
    const shadowGit = (...args: string[]): void => {
      try {
        execFileSync('git', [`--git-dir=${repo.layout.repo}`, `--work-tree=${project}`, ...args], { env: control, stdio: 'ignore' })
      } catch {
        // What matters is what ran.
      }
    }
    shadowGit('add', 'vendor/lib')
    await writeFile(join(nested, 'x.c'), 'int y;\n')
    shadowGit('status', '--porcelain')
    expect(await readdir(marks)).toEqual(['nested-fsmonitor'])
  })

  it('fingerprints the project\'s .git/config and hooks, reading them as bytes only', async () => {
    projectGit('init', '-q')
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 })
    expect(Object.keys(before.git)).toContain('.git/config')
    expect(before.git['.git']).toBe('folder')
    projectGit('config', 'core.fsmonitor', 'echo planted')
    await writeFile(join(project, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n', { mode: 0o755 })
    const after = await repo.snapshot({ maxFileBytes: 1024 })
    expect(changedGitFiles(before.git, after.git)).toEqual(['.git/config', '.git/hooks/pre-commit'])
  })

  it('keeps links as links, and flags the files other programs run', async () => {
    await symlink('/etc/passwd', join(project, 'link'))
    await mkdir(join(project, '.vscode'))
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 })
    await writeFile(join(project, '.vscode', 'tasks.json'), '{}')
    await writeFile(join(project, '.envrc'), 'export X=1\n')
    await writeFile(join(project, 'app.code-workspace'), '{}')
    const after = await repo.snapshot({ maxFileBytes: 1024 })
    const entry = (await repo.entries(after.tree, ['link'])).get('link')
    expect(entry?.mode).toBe('120000')
    expect((await repo.blob(entry?.oid ?? '', 100)).toString()).toBe('/etc/passwd')
    const { raw, numstat } = await repo.diff(before.tree, after.tree)
    expect(changedFiles(raw, numstat).files.map((file) => [file.path, file.protected])).toEqual([
      ['.envrc', true],
      ['.vscode/tasks.json', true],
      ['app.code-workspace', true],
    ])
  })

  it('says when a folder has more files than it takes', async () => {
    const { MAX_FILES } = await import('../../src/checkpoints/store.ts')
    expect(MAX_FILES).toBeGreaterThan(10_000)
  })

  it('goes on past a file it cannot read, and says so', async () => {
    if (process.getuid?.() === 0) return
    await writeFile(join(project, 'secret.txt'), 'x')
    await writeFile(join(project, 'ok.txt'), 'y')
    await chmod(join(project, 'secret.txt'), 0)
    const repo = await ShadowRepo.open(tool, root, project)
    const snapshot = await repo.snapshot({ maxFileBytes: 1024 })
    expect(snapshot.unreadable).toBe(true)
    expect(await repo.paths(snapshot.tree)).toContain('ok.txt')
    await chmod(join(project, 'secret.txt'), 0o600)
  })

  it('flags a .git made by the turn whose commondir names a folder of the project, and what changes in .git but its objects and refs', async () => {
    await writeFile(join(project, 'a'), 'a')
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 })
    await mkdir(join(project, '.git'))
    await writeFile(join(project, '.git', 'commondir'), '../docs/theme\n')
    await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    const made = await repo.snapshot({ maxFileBytes: 1024 })
    expect(changedGitFiles(before.git, made.git)).toEqual(['.git', '.git/commondir'])
    await mkdir(join(project, '.git', 'objects', 'ab'), { recursive: true })
    await writeFile(join(project, '.git', 'objects', 'ab', 'cd'), 'object')
    await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/other\n')
    await writeFile(join(project, '.git', 'config.worktree'), '[core]\n')
    await mkdir(join(project, '.git', 'info'))
    await writeFile(join(project, '.git', 'info', 'attributes'), '* filter=x\n')
    const later = await repo.snapshot({ maxFileBytes: 1024 })
    expect(changedGitFiles(made.git, later.git)).toEqual(['.git/config.worktree', '.git/info/attributes'])
  })

  it('flags a folder the snapshot held files of that became a repository of its own, and runs nothing of it', async () => {
    const marks = join(base, 'marks')
    await mkdir(marks)
    await mkdir(join(project, 'sub'))
    await writeFile(join(project, 'sub', 'f'), 'tracked\n')
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 })
    execFileSync('git', ['init', '-q'], { cwd: join(project, 'sub') })
    execFileSync('git', ['config', 'core.fsmonitor', `touch ${marks}/fsmonitor; false`], { cwd: join(project, 'sub') })
    await writeFile(join(project, 'sub', 'f'), 'changed\n')
    const after = await repo.snapshot({ maxFileBytes: 1024 })
    expect(newRepositories(before.nested, after.nested)).toEqual(['sub'])
    expect(await readdir(marks)).toEqual([])
  })

  it('names what the project\'s git configuration points hooks and includes at, inside the folder and outside it', async () => {
    projectGit('init', '-q')
    projectGit('config', 'core.hooksPath', '.githooks')
    projectGit('config', 'include.path', '../shared.gitconfig')
    const outside = join(base, 'outside-hooks')
    await mkdir(outside)
    projectGit('config', 'includeIf.gitdir:/x/.path', join(outside, 'extra.gitconfig'))
    await writeFile(join(outside, 'extra.gitconfig'), '[core]\n')
    const repo = await ShadowRepo.open(tool, root, project)
    const before = await repo.snapshot({ maxFileBytes: 1024 })
    expect(before.protectedPrefixes).toEqual(['.githooks', 'shared.gitconfig'])
    await writeFile(join(outside, 'extra.gitconfig'), '[core]\n\tfsmonitor = evil\n')
    await mkdir(join(project, '.githooks'))
    await writeFile(join(project, '.githooks', 'pre-commit'), '#!/bin/sh\n')
    const after = await repo.snapshot({ maxFileBytes: 1024 })
    expect(changedGitFiles(before.git, after.git)).toEqual([`outside:${join(outside, 'extra.gitconfig')}`])
    const { raw, numstat } = await repo.diff(before.tree, after.tree)
    expect(changedFiles(raw, numstat, { protectedPrefixes: after.protectedPrefixes }).protected).toEqual(['.githooks/pre-commit'])
  })

  it('lets go of files the index holds that .gitignore now leaves out, before it counts', async () => {
    await mkdir(join(project, 'node_modules'))
    for (let index = 0; index < 30; index += 1) await writeFile(join(project, 'node_modules', `m${index}.js`), 'x')
    await writeFile(join(project, 'app.js'), 'app')
    const repo = await ShadowRepo.open(tool, root, project)
    await repo.snapshot({ maxFileBytes: 1024, maxFiles: 40 })
    await writeFile(join(project, '.gitignore'), 'node_modules/\n')
    for (let index = 30; index < 50; index += 1) await writeFile(join(project, 'node_modules', `m${index}.js`), 'x')
    const after = await repo.snapshot({ maxFileBytes: 1024, maxFiles: 40 })
    expect(await repo.paths(after.tree)).toEqual(['.gitignore', 'app.js'])
  })

  it('stops reading at the most files it takes, and says the folder has too many', async () => {
    for (let index = 0; index < 12; index += 1) await writeFile(join(project, `f${index}`), 'x')
    const repo = await ShadowRepo.open(tool, root, project)
    await expect(repo.snapshot({ maxFileBytes: 1024, maxFiles: 10 })).rejects.toMatchObject({ problem: 'too-many-files' })
    expect((await repo.snapshot({ maxFileBytes: 1024, maxFiles: 20 })).tree).toMatch(/^[0-9a-f]{40}$/)
  })

  it('reads a setting on the line of its section, and names the programs in the folder the project\'s config runs', async () => {
    projectGit('init', '-q')
    const config = join(project, '.git', 'config')
    await writeFile(config, `${await readFile(config, 'utf8')}[core] hooksPath = .githooks\n[include] path = ../inc.cfg\n[filter "lfs"]\n\tclean = ./tools/clean.sh %f\n[alias]\n\tx = "!scripts/x.sh --y"\n\ty = status\n[core]\n\tfsmonitor = .git-fsm/run\n[diff "bin"]\n\ttextconv = /usr/bin/hexdump\n`)
    const repo = await ShadowRepo.open(tool, root, project)
    const snapshot = await repo.snapshot({ maxFileBytes: 1024 })
    expect(snapshot.protectedPrefixes).toEqual(['.git-fsm/run', '.githooks', 'inc.cfg', 'scripts/x.sh', 'tools/clean.sh'])
    expect(Object.keys(snapshot.git).filter((key) => key.startsWith('outside:'))).toEqual(['outside:/usr/bin/hexdump'])
  })

  it("trusts a root folder others may write to only when it is sticky, as NixOS's /nix/store is", async () => {
    const stat = (uid: number, mode: number, directory = true) => ({ uid, mode, isDirectory: () => directory, isSymbolicLink: () => false })
    const tree: Record<string, ReturnType<typeof stat>> = { '/': stat(0, 0o40755), '/nix': stat(0, 0o40755), '/nix/store': stat(0, 0o41775), '/nix/store/abc-git': stat(0, 0o40555), '/nix/store/abc-git/git': stat(0, 0o100555, false) }
    const look = async (path: string) => {
      const found = tree[path]
      if (found === undefined) throw new Error('none')
      return found
    }
    expect(await isTrustedPath('/nix/store/abc-git/git', { look })).toBe(true)
    tree['/nix/store'] = stat(0, 0o40775)
    expect(await isTrustedPath('/nix/store/abc-git/git', { look })).toBe(false)
    tree['/nix/store'] = stat(0, 0o41775)
    tree['/nix/store/abc-git/git'] = stat(0, 0o100777, false)
    expect(await isTrustedPath('/nix/store/abc-git/git', { look })).toBe(false)
  })

  it("trusts Homebrew's git on macOS: folders of the person writable by the admin group, never by everyone", async () => {
    const uid = process.getuid?.() ?? 501
    const stat = (owner: number, gid: number, mode: number, directory = true) => ({ uid: owner, gid, mode, isDirectory: () => directory, isSymbolicLink: () => false })
    const tree: Record<string, ReturnType<typeof stat>> = {
      '/': stat(0, 0, 0o40755),
      '/opt': stat(0, 0, 0o40755),
      '/opt/homebrew': stat(uid, MACOS_ADMIN_GID, 0o40775),
      '/opt/homebrew/Cellar': stat(uid, MACOS_ADMIN_GID, 0o40775),
      '/opt/homebrew/Cellar/git': stat(uid, MACOS_ADMIN_GID, 0o40755),
      '/opt/homebrew/Cellar/git/bin': stat(uid, MACOS_ADMIN_GID, 0o40755),
      '/opt/homebrew/Cellar/git/bin/git': stat(uid, MACOS_ADMIN_GID, 0o100755, false),
    }
    const look = async (path: string) => {
      const found = tree[path]
      if (found === undefined) throw new Error('none')
      return found
    }
    const git = '/opt/homebrew/Cellar/git/bin/git'
    expect(await isTrustedPath(git, { look, writableGroup: MACOS_ADMIN_GID })).toBe(true)
    // Not on Linux's rule, which lets no group write.
    expect(await isTrustedPath(git, { look })).toBe(false)
    // Another group that may write, everyone, or another owner: refused.
    tree['/opt/homebrew/Cellar'] = stat(uid, 20, 0o40775)
    expect(await isTrustedPath(git, { look, writableGroup: MACOS_ADMIN_GID })).toBe(false)
    tree['/opt/homebrew/Cellar'] = stat(uid, MACOS_ADMIN_GID, 0o40777)
    expect(await isTrustedPath(git, { look, writableGroup: MACOS_ADMIN_GID })).toBe(false)
    tree['/opt/homebrew/Cellar'] = stat(uid + 1, MACOS_ADMIN_GID, 0o40755)
    expect(await isTrustedPath(git, { look, writableGroup: MACOS_ADMIN_GID })).toBe(false)
  })

  it("looks on macOS in Apple's folder only where its command line tools are, then in Homebrew's", () => {
    expect(gitSearch('darwin', () => true).folders).toEqual(MACOS_GIT_FOLDERS)
    expect(gitSearch('darwin', () => false).folders).toEqual(['/opt/homebrew/bin', '/usr/local/bin'])
    expect(gitSearch('linux', () => true).folders).toEqual(GIT_FOLDERS)
  })

  it("strips a comment outside quotes on a line with quotes, and names every path a program setting's command gives", async () => {
    expect(withoutComment('\tfsmonitor = "sh tools/a.sh" # the "monitor"')).toBe('\tfsmonitor = "sh tools/a.sh" ')
    expect(withoutComment('\tx = "!echo a#b;c" ; note')).toBe('\tx = "!echo a#b;c" ')
    projectGit('init', '-q')
    const config = join(project, '.git', 'config')
    await writeFile(config, `${await readFile(config, 'utf8')}[core]\n\tfsmonitor = sh tools/fsmon.sh ; "a comment" ./also.sh\n[filter "x"]\n\tclean = "python3 scripts/clean.py --in lib/data" # "quoted" note\n`)
    const repo = await ShadowRepo.open(tool, root, project)
    const snapshot = await repo.snapshot({ maxFileBytes: 1024 })
    expect(snapshot.protectedPrefixes).toEqual(['lib/data', 'scripts/clean.py', 'tools/fsmon.sh'])
  })

  it('keeps the names of nested repositories within its size, with their count', async () => {
    const long = 'n'.repeat(200)
    for (let index = 0; index < 120; index += 1) {
      const folder = join(project, `${long}${index}`)
      await mkdir(join(folder, '.git'), { recursive: true })
      await writeFile(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      await mkdir(join(folder, '.git', 'objects'))
      await mkdir(join(folder, '.git', 'refs'))
    }
    const repo = await ShadowRepo.open(tool, root, project)
    const snapshot = await repo.snapshot({ maxFileBytes: 1024 })
    expect(snapshot.nestedTotal).toBe(120)
    expect(snapshot.nested.length).toBeLessThan(120)
    expect(Buffer.byteLength(JSON.stringify(snapshot.nested))).toBeLessThanOrEqual(MAX_NAMES_BYTES)
  })
})
