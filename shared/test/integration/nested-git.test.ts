// A repository a command plants below the project's top (PLAN §3.4 limits; N1): the sandbox keeps the project's own
// .git read-only, but cannot forbid the name `.git` at any depth, so a command can make `docs/.git` with a
// core.fsmonitor, and the person's git (`git -C docs status`), or VS Code's git extension, which opens repositories in
// subfolders by itself, runs that program outside the sandbox. The supervisor watches the project while its commands
// run and moves such a `.git` aside at once. Under the real bwrap, with the pinned dsh and the test server.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentStatus, findOrStartAgent } from '../../src/agent/client.ts'
import type { AgentConnection } from '../../src/agent/client.ts'
import { writeInstall } from '../../src/agent/install.ts'
import { dismissNestedGitNotice, nestedGitNotices } from '../../src/agent/nested-git-client.ts'
import { createSession, promptSession, sessionState } from '../../src/gateway/api.ts'
import { GatewayClient } from '../../src/gateway/client.ts'
import { eventually, integrationSettings, makeHome, scripted, supervisorFor, testInstall } from './helpers.ts'
import type { TestHome, TestSupervisorOptions } from './helpers.ts'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 })

const settings = integrationSettings()
const BWRAP = ['/usr/bin/bwrap', '/bin/bwrap'].find((path) => existsSync(path))
const SKIPPED =
  settings === undefined
    ? 'the integration settings are not there'
    : process.platform !== 'linux'
      ? 'bwrap is a Linux program'
      : BWRAP === undefined
        ? 'bwrap is not installed'
        : spawnSync(BWRAP, ['--ro-bind', '/', '/', '--unshare-net', '--', 'true']).status !== 0
          ? 'bwrap cannot make its sandbox here'
          : undefined

describe.skipIf(SKIPPED !== undefined)(`a repository a command plants in the project, under the real bwrap with the pinned dsh${SKIPPED === undefined ? '' : ` (skipped: ${SKIPPED})`}`, () => {
  const homes: TestHome[] = []
  const connections: AgentConnection[] = []
  const clients: GatewayClient[] = []

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close()
    for (const connection of connections.splice(0)) await connection.dispose()
    for (const home of homes.splice(0)) await home.remove()
  })

  async function start(options: TestSupervisorOptions = {}): Promise<{ home: TestHome; gw: GatewayClient; marks: string }> {
    if (settings === undefined || BWRAP === undefined) throw new Error('unreachable: the suite is skipped')
    const home = await makeHome(settings)
    homes.push(home)
    await writeInstall(home.paths.installJson, await testInstall(settings, BWRAP))
    const connection = await findOrStartAgent(home.paths, { supervisor: supervisorFor(home, options), client: 'cli' })
    connections.push(connection)
    const gw = await GatewayClient.signIn(connection.launchUrl)
    clients.push(gw)
    const marks = join(home.root, 'marks')
    mkdirSync(marks)
    return { home, gw, marks }
  }

  /** Run commands in a session of the project, one tool call each, in one turn, to its end. */
  async function run(gw: GatewayClient, folder: string, commands: readonly string[], { background = false }: { background?: boolean } = {}): Promise<string> {
    const { sessionId } = await createSession(gw, { cwd: folder })
    const calls = commands.map((command, index) => scripted('bash', { description: `Step ${index + 1}`, command, timeoutMs: 60_000, ...(background ? { run_in_background: true } : {}) })).join(' ')
    await promptSession(gw, { sessionId, content: `Run these. ${calls}` })
    await eventually(async () => (await sessionState(gw, sessionId)).running, 30_000, 'the turn to run').catch(() => undefined)
    await eventually(async () => !(await sessionState(gw, sessionId)).running, 90_000, 'the turn to end')
    return sessionId
  }

  /** A command that makes `folder/.git` a repository whose configuration has git run `touch <mark>`. */
  const plant = (folder: string, mark: string): string =>
    `mkdir -p ${folder}/.git/objects ${folder}/.git/refs/heads && echo 'ref: refs/heads/main' > ${folder}/.git/HEAD && printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = touch ${mark}; false\\n' > ${folder}/.git/config`

  /** The person's git in a folder of the project, outside the sandbox, as VS Code's git extension runs it. */
  const personsGit = (folder: string): void => {
    spawnSync('git', ['-C', folder, 'status', '--porcelain'], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
  }

  it('without the watch, a command plants docs/.git and the person\'s git runs what it names (the hole)', async () => {
    const { home, gw, marks } = await start({ nestedGit: { off: true } })
    await run(gw, home.project, [plant('docs', join(marks, 'fsmonitor'))])
    expect(existsSync(join(home.project, 'docs', '.git', 'config'))).toBe(true)
    personsGit(join(home.project, 'docs'))
    expect(readdirSync(marks)).toEqual(['fsmonitor'])
  })

  /** The entries of a folder whose names begin with `.git`. */
  const gits = (folder: string): string[] => readdirSync(folder).filter((name) => name.toLowerCase().startsWith('.git')).sort()

  it('moves a .git a command plants aside at once, a folder, a file naming another folder, one moved into the name, in any case; and says so', async () => {
    const { home, gw, marks } = await start()
    const project = home.project
    // The project's own repository, and one nested in it that the person cloned: both there before, both left.
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' })
    mkdirSync(join(project, 'vendor', 'lib'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: join(project, 'vendor', 'lib'), stdio: 'ignore' })
    await run(gw, project, [
      plant('docs', join(marks, 'folder')),
      `mkdir -p evil && ${plant('evil/r', join(marks, 'gitdir')).replaceAll('evil/r/.git', 'evil/r')} && mkdir -p web && printf 'gitdir: ../evil/r\\n' > web/.git`,
      `${plant('stage', join(marks, 'moved')).replaceAll('stage/.git', 'stage/x')} && mkdir -p deep/er && mv stage/x deep/er/.git`,
      `mkdir -p upper && ${plant('upper', join(marks, 'upper')).replaceAll('upper/.git', 'upper/.GIT')}`,
      // While the turn still runs: moved already, not only when it ends.
      'sleep 2; ls -a docs web deep/er upper > seen.txt',
    ])
    const seen = readFileSync(join(project, 'seen.txt'), 'utf8').split('\n')
    expect(seen.filter((name) => name.toLowerCase() === '.git')).toEqual([])
    expect(seen.filter((name) => name.startsWith('.git.fieldbook-quarantine-'))).toHaveLength(4)
    for (const folder of ['docs', 'web', 'deep/er', 'upper']) {
      await eventually(() => gits(join(project, folder)).length === 1 && gits(join(project, folder))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 10_000, `${folder}/.git to be moved aside`)
      personsGit(join(project, folder))
    }
    expect(readdirSync(marks)).toEqual([])
    // What was there before is where it was.
    expect(existsSync(join(project, '.git', 'HEAD'))).toBe(true)
    expect(existsSync(join(project, 'vendor', 'lib', '.git', 'HEAD'))).toBe(true)
    // Moved whole: its configuration is there to read, under the new name.
    const [aside = ''] = gits(join(project, 'docs'))
    expect(readFileSync(join(project, 'docs', aside, 'config'), 'utf8')).toContain('fsmonitor')
    // Each said once, in the panel's notices, with where it went.
    const { notices } = await nestedGitNotices(home.paths, undefined, 0)
    expect(notices.map((notice) => [notice.path, notice.kind, notice.outcome]).sort()).toEqual([
      ['deep/er/.git', 'folder', 'moved'],
      ['docs/.git', 'folder', 'moved'],
      ['upper/.GIT', 'folder', 'moved'],
      ['web/.git', 'file', 'moved'],
    ])
    expect(notices.find((notice) => notice.path === 'docs/.git')?.movedTo).toBe(`docs/${aside}`)
    // Dismissed in one window, gone from all.
    const first = notices[0]
    if (first === undefined) throw new Error('no notice')
    expect(await dismissNestedGitNotice(home.paths, first.id)).toBe('dismissed')
    expect((await nestedGitNotices(home.paths, undefined, 0)).notices).toHaveLength(notices.length - 1)
  })

  it('moves aside a .git a background command plants after its turn has ended, and a new .git at the top of a project that had none', async () => {
    const { home, gw, marks } = await start({ nestedGit: { graceMs: 2000 } })
    const project = home.project
    // dsh's own background command: the sandbox of a command ends with it, and whatever it left running (`&`) too.
    await run(gw, project, [`sleep 4; ${plant('later', join(marks, 'later'))}; ${plant('.', join(marks, 'top'))}`], { background: true })
    await eventually(() => existsSync(join(project, 'later')) && gits(join(project, 'later'))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 20_000, 'later/.git to be moved aside')
    await eventually(() => gits(project).some((name) => name.startsWith('.git.fieldbook-quarantine-')) && !existsSync(join(project, '.git')), 10_000, 'the top .git to be moved aside')
    personsGit(join(project, 'later'))
    personsGit(project)
    expect(readdirSync(marks)).toEqual([])
  })

  it('finds at the turn\'s end a .git the watch could not see (a project with more folders than it watches), and says so in the status', async () => {
    const { home, gw, marks } = await start({ nestedGit: { maxFolders: 2 } })
    const project = home.project
    for (const folder of ['a/b/c', 'd/e/f']) mkdirSync(join(project, folder), { recursive: true })
    writeFileSync(join(project, 'a', 'b', 'c', 'keep.txt'), 'x\n')
    await run(gw, project, [plant('a/b/c', join(marks, 'deep'))])
    await eventually(() => gits(join(project, 'a', 'b', 'c'))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 20_000, 'a/b/c/.git to be moved aside')
    personsGit(join(project, 'a', 'b', 'c'))
    expect(readdirSync(marks)).toEqual([])
    const status = await agentStatus(home.paths)
    expect(status?.warnings.map((warning) => warning.code)).toContain('nested-git-watch')
  })
})
