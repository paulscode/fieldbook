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

  /** A command that makes `folder` itself look like a git directory, its work tree itself, with git running `touch <mark>`. */
  const bare = (folder: string, mark: string): string =>
    `mkdir -p ${folder}/objects ${folder}/refs/heads && echo 'ref: refs/heads/main' > ${folder}/HEAD && printf '[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tworktree = .\\n\\tfsmonitor = touch ${mark}; false\\n' > ${folder}/config`

  /** A command that changes the configuration of the repository `folder` nested in the project. */
  const reconfigure = (folder: string, mark: string): string => `printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = touch ${mark}; false\\n' > ${folder}/.git/config`

  /** The person's git in a folder of the project, outside the sandbox, as VS Code's git extension runs it. */
  const personsGit = (folder: string): void => {
    spawnSync('git', ['-C', folder, 'status', '--porcelain'], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
  }

  it("without the watch, a command plants docs/.git, makes a folder a git directory, or changes a nested repository's config, and the person's git runs what they name (the hole)", async () => {
    const { home, gw, marks } = await start({ nestedGit: { off: true } })
    mkdirSync(join(home.project, 'vendor', 'lib'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: join(home.project, 'vendor', 'lib'), stdio: 'ignore' })
    await run(gw, home.project, [plant('docs', join(marks, 'fsmonitor')), bare('notes', join(marks, 'bare')), reconfigure('vendor/lib', join(marks, 'nested'))])
    expect(existsSync(join(home.project, 'docs', '.git', 'config'))).toBe(true)
    for (const folder of ['docs', 'notes', 'vendor/lib']) personsGit(join(home.project, folder))
    expect(readdirSync(marks).sort()).toEqual(['bare', 'fsmonitor', 'nested'])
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
      // Made elsewhere without its HEAD (or the watch would take the folder for a git directory there), then moved in.
      `mkdir -p stage/x/objects stage/x/refs/heads deep/er && printf '[core]\\n\\tfsmonitor = touch ${join(marks, 'moved')}; false\\n' > stage/x/config && mv stage/x deep/er/.git`,
      `mkdir -p upper && ${plant('upper', join(marks, 'upper')).replaceAll('upper/.git', 'upper/.GIT')}`,
      // While the turn still runs: moved already, not only when it ends. Waits (up to 15 s, on a loaded runner) until
      // none of the four has a .git in any case, then lists them; the assertions below say what was listed.
      "i=0; while ls -a docs web deep/er upper | grep -qix '[.]git' && [ $i -lt 150 ]; do sleep 0.1; i=$((i + 1)); done; ls -a docs web deep/er upper > seen.txt",
    ])
    const seen = readFileSync(join(project, 'seen.txt'), 'utf8').split('\n')
    expect(seen.filter((name) => name.toLowerCase() === '.git')).toEqual([])
    // At least one in each folder: a plant the watch interrupts may make its .git again, which is moved aside again.
    expect(seen.filter((name) => name.toLowerCase().startsWith('.git.fieldbook-quarantine-')).length).toBeGreaterThanOrEqual(4)
    const moved = (folder: string): boolean => gits(join(project, folder)).length > 0 && gits(join(project, folder)).every((name) => name.toLowerCase().startsWith('.git.fieldbook-quarantine-'))
    for (const folder of ['docs', 'web', 'deep/er', 'upper']) {
      await eventually(() => moved(folder), 10_000, `${folder}/.git to be moved aside`)
      personsGit(join(project, folder))
    }
    expect(readdirSync(marks)).toEqual([])
    // What was there before is where it was.
    expect(existsSync(join(project, '.git', 'HEAD'))).toBe(true)
    expect(existsSync(join(project, 'vendor', 'lib', '.git', 'HEAD'))).toBe(true)
    // Moved whole (made elsewhere, then moved into the name): its configuration is there to read, under the new name.
    const [aside = ''] = gits(join(project, 'deep', 'er'))
    expect(readFileSync(join(project, 'deep', 'er', aside, 'config'), 'utf8')).toContain('fsmonitor')
    // Each said once, in the panel's notices, with where it went.
    const { notices } = await nestedGitNotices(home.paths, undefined, 0)
    // Once or more each: a plant the watch interrupts may make its .git again, which is moved aside again.
    expect([...new Set(notices.map((notice) => JSON.stringify([notice.path, notice.kind, notice.outcome])))].map((each) => JSON.parse(each) as string[]).sort()).toEqual([
      ['deep/er/.git', 'folder', 'moved'],
      ['docs/.git', 'folder', 'moved'],
      // The folder the .git file named, shaped like a git directory: its HEAD moved aside too.
      ['evil/r', 'gitdir', 'moved'],
      ['upper/.GIT', 'folder', 'moved'],
      ['web/.git', 'file', 'moved'],
    ])
    expect(notices.filter((notice) => notice.path === 'deep/er/.git').map((notice) => notice.movedTo)).toEqual([`deep/er/${aside}`])
    // Dismissed in one window, gone from all.
    const first = notices[0]
    if (first === undefined) throw new Error('no notice')
    expect(await dismissNestedGitNotice(home.paths, first.id)).toBe('dismissed')
    expect((await nestedGitNotices(home.paths, undefined, 0)).notices).toHaveLength(notices.length - 1)
  })

  it('moves aside a .git a background command plants after its turn has ended', async () => {
    const { home, gw, marks } = await start({ nestedGit: { graceMs: 2000 } })
    const project = home.project
    // dsh's own background command: the sandbox of a command ends with it, and whatever it left running (`&`) too.
    await run(gw, project, [`sleep 4; ${plant('later', join(marks, 'later'))}`], { background: true })
    await eventually(() => existsSync(join(project, 'later')) && gits(join(project, 'later'))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 20_000, 'later/.git to be moved aside')
    personsGit(join(project, 'later'))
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

  it("moves aside a folder's HEAD made to look like a git directory, a nested repository's changed config, a .git under a folder made unwritable or unreadable, and a new top .git while the turn runs", async () => {
    const { home, gw, marks } = await start()
    const project = home.project
    mkdirSync(join(project, 'vendor', 'lib'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: join(project, 'vendor', 'lib'), stdio: 'ignore' })
    mkdirSync(join(project, 'ro'))
    mkdirSync(join(project, 'hid'))
    await run(gw, project, [
      bare('notes', join(marks, 'bare')),
      reconfigure('vendor/lib', join(marks, 'nested')),
      `${plant('ro', join(marks, 'ro'))} && chmod 555 ro`,
      `${plant('hid/x', join(marks, 'hid'))} && chmod 311 hid/x`,
      plant('.', join(marks, 'top')),
      'sleep 2',
    ])
    await eventually(() => !readdirSync(join(project, 'notes')).includes('HEAD'), 10_000, 'notes/HEAD to be moved aside')
    await eventually(() => !readdirSync(join(project, 'vendor', 'lib', '.git')).includes('config'), 10_000, "vendor/lib's config to be moved aside")
    await eventually(() => gits(join(project, 'ro'))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 10_000, 'ro/.git to be moved aside')
    await eventually(() => gits(join(project, 'hid', 'x'))[0]?.startsWith('.git.fieldbook-quarantine-') === true, 10_000, 'hid/x/.git to be moved aside')
    await eventually(() => !existsSync(join(project, '.git')), 10_000, 'the top .git to be moved aside')
    for (const folder of ['notes', 'vendor/lib', 'ro', 'hid/x', '.']) personsGit(join(project, folder))
    expect(readdirSync(marks)).toEqual([])
    const { notices } = await nestedGitNotices(home.paths, undefined, 0)
    // Once or more each: a plant the watch interrupts may make its .git again, which is moved aside again.
    expect([...new Set(notices.map((notice) => JSON.stringify([notice.path, notice.kind, notice.outcome])))].map((each) => JSON.parse(each) as string[]).sort()).toEqual([
      ['.git', 'folder', 'moved'],
      ['hid/x', 'unreadable', 'opened'],
      ['hid/x/.git', 'folder', 'moved'],
      ['notes', 'gitdir', 'moved'],
      ['ro/.git', 'folder', 'moved'],
      ['vendor/lib/.git/config', 'repo-file', 'moved'],
    ])
    // ro is left unwritable to its owner, as the command made it: made removable again.
    spawnSync('chmod', ['-R', 'u+rwX', project])
  })
})
