import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { accessLockFile, accessRecordFile, agentFiles, checkGuardPlugin, defaultConfig, runDirName, fieldbookPaths, makeRunFolder, readInstall, readStoppedOnPurpose, saveConfig, writeInstall, writeToken } from '@fieldbook/shared'
import type { AclBackend, FieldbookPaths } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UNINSTALL_HELP, uninstallDshDir } from '../src/commands/uninstall.ts'
import { UPDATE_HELP } from '../src/commands/update.ts'
import { ACCESS_SKIPPED_BUSY, ACCESS_SKIPPED_FIX, ACCESS_SKIPPED_LOCKED } from '../src/windows-setup.ts'
import { EXIT } from '../src/context.ts'
import { checkDshInstall } from '../src/install-dsh.ts'
import type { Io } from '../src/context.ts'
import { launcherText, PIN_COPY } from '../src/core.ts'
import { main } from '../src/main.ts'
import { dshProjectKey, questionFolder } from '../src/question.ts'
import { ControlRefusal, ControlServer } from '../../../shared/src/agent/control.ts'

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
const REPO_GUARD = fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))
// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'
// A process ID no process has (above Linux's pid_max, and odd, which Windows' never are): a stand-in agent's, gone at once.
const GONE_PID = 4_194_305

let server: Server
let url = ''
let features: string[] = []
const revoked: string[] = []

beforeAll(async () => {
  server = createServer((request, response) => {
    const json = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (request.url === '/health') return json(200, { status: 'ok', service: 'strata', gateway: '0.1.0', features })
    if (request.method === 'DELETE' && request.url === '/v1/outcrop/token') {
      revoked.push(request.headers.authorization ?? '')
      return json(200, { revoked: true, name: 'your-laptop' })
    }
    json(404, {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

let root = ''
let paths: FieldbookPaths
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-remove-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
  features = []
  revoked.length = 0
  mkdirSync(join(root, 'bundle', 'pin'), { recursive: true })
  writeFileSync(join(root, 'bundle', 'fieldbook.js'), '// the core\n')
  for (const name of PIN_COPY) writeFileSync(join(root, 'bundle', 'pin', name), readFileSync(join(REPO_PIN, name)))
  mkdirSync(join(root, 'bundle', 'dsh-plugins'))
  writeFileSync(join(root, 'bundle', 'dsh-plugins', 'fieldbook-guard.mjs'), readFileSync(REPO_GUARD))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function io(answers: boolean[] = []): Io & { stdout: string; stderr: string } {
  const captured = {
    stdout: '',
    stderr: '',
    out: (text: string) => {
      captured.stdout += text
    },
    err: (text: string) => {
      captured.stderr += text
    },
    env: { FIELDBOOK_HOME: join(root, 'fb'), HOME: join(root, 'home'), PATH: process.env['PATH'] },
    cwd: root,
    // With answers, a person at a terminal who gives them, in turn, to the questions asked.
    interactive: answers.length > 0,
    sharedTerminal: false,
    script: join(root, 'bundle', 'fieldbook.js'),
    ...(answers.length > 0
      ? {
          asker: {
            yesNo: (question: string) => {
              captured.stdout += `? ${question}\n`
              return Promise.resolve(answers.shift() ?? false)
            },
            line: () => Promise.reject(new Error('no line expected')),
            hidden: () => Promise.reject(new Error('no secret expected')),
          },
        }
      : {}),
  }
  return captured
}

/** A Fieldbook home as setup leaves it, with a session of the person's and one of setup's question. */
async function installed(): Promise<void> {
  const node = join(paths.nodeDir('24.22.3'), 'bin', 'node')
  for (const file of [node, join(paths.dshDir('0.2.2-rc.5'), 'package.json'), join(paths.dataDir, 'core', '0.1.0', 'fieldbook.js'), join(paths.stateDir, 'setup.log'), join(paths.cacheDir, 'npm', 'x'), join(paths.cacheDir, 'dsh-tarballs', `${'0'.repeat(128)}.tgz`)]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'x')
  }
  await saveConfig(paths.configJson, defaultConfig(url))
  await writeToken(paths.credentialsFile, TOKEN)
  for (const folder of [join(paths.dshHome, 'sessions', '--home-you-project--', 'session-1'), join(paths.dshHome, 'sessions', dshProjectKey(questionFolder(paths)), 'session-2')]) {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'session.v4.jsonl.zstd'), 'x')
  }
  // A folder's undo history (checkpoints), with a git object as git writes it: read-only.
  const object = join(paths.stateDir, 'checkpoints', '8c3eaf76f7683f11d827d398f03632b9', 'repo', 'objects', '4b', '825dc642cb6eb9a060e54bf8d69288fbee4904')
  mkdirSync(dirname(object), { recursive: true })
  writeFileSync(object, 'x', { mode: 0o444 })
  mkdirSync(dirname(paths.binLink), { recursive: true })
  writeFileSync(paths.binLink, launcherText(node, join(paths.dataDir, 'core', '0.1.0', 'fieldbook.js'), join(root, 'fb')))
  await writeInstall(paths.installJson, {
    version: 1,
    node: { path: node, version: '24.22.3' },
    dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' },
    core: { pin: join(root, 'bundle', 'pin'), guard: join(root, 'bundle', 'dsh-plugins', 'fieldbook-guard.mjs') },
    sandbox: null,
    madeFolders: [dirname(paths.binLink)],
  })
}

/**
 * A stand-in for a running agent with no session, on this home's socket: what its `stop` saw of the word that the agent
 * was stopped on purpose, when it was asked to stop.
 */
async function standInAgent(sessionsRunning = 0): Promise<{ stoppedBy: (string | undefined)[]; close: () => Promise<void> }> {
  const seen: (string | undefined)[] = []
  await makeRunFolder(paths.runDir)
  const files = agentFiles(paths)
  const server: ControlServer | 'already-running' = await ControlServer.listen(files.socket, files.socketLock, {
    ping: () => ({ supervisorPid: 4242 }),
    status: () => ({ state: 'ready', supervisorPid: 4242, startedAt: '2026-12-03T10:00:00.000Z', dataDir: paths.dataDir, sessionsRunning, jobsRunning: 0 }),
    stop: async () => {
      seen.push((await readStoppedOnPurpose(paths))?.by)
      setImmediate(() => {
        if (server instanceof ControlServer) void server.close()
      })
      return { stopping: true }
    },
  })
  if (!(server instanceof ControlServer)) throw new Error('a supervisor already listens')
  const listening = server
  return { stoppedBy: seen, close: () => listening.close() }
}

describe("dsh's name for a project's sessions folder", () => {
  // As the pinned dsh named the question's folder in a run of setup (dsh-session-persistence-jsonl, projectKey).
  it('is what the pinned dsh writes for the question folder, and escapes what is not plain', () => {
    expect(dshProjectKey('/home/you/.cache/fieldbook/first-question')).toBe('--home-you-.cache-fieldbook-first-question--')
    expect(dshProjectKey('/home/you/my project//x')).toBe('--home-you-my~0020project-x--')
    expect(dshProjectKey('/')).toBe('--root--')
  })
})

describe('fieldbook uninstall', () => {
  it('removes everything of Fieldbook\'s but the person\'s sessions, and the folders setup made, and says what it kept', async () => {
    await installed()
    // The network proxy's folder, as a supervisor that was killed leaves it.
    mkdirSync(join(paths.dataDir, 'proxy'), { recursive: true })
    writeFileSync(join(paths.dataDir, 'proxy', 'session-1'), '')
    // The folder of the commands' own temp folders, as macOS's sandbox script leaves it.
    mkdirSync(join(paths.dataDir, 'tmp'), { recursive: true })
    // Windows' supervisor's record of the sessions seen in each folder, and the setting the extension writes for it.
    for (const name of ['windows-sessions.json', 'windows-settings.json']) writeFileSync(join(paths.stateDir, name), '{"v":1}')
    const out = io()
    expect(await main(['uninstall', '--keep-token', '--yes'], out)).toBe(EXIT.ok)
    expect(readdirSync(join(root, 'fb'))).toEqual(['data'])
    expect(readdirSync(join(paths.dshHome, 'sessions'))).toEqual(['--home-you-project--'])
    expect(out.stdout).toContain(`Removed the logs, doctor reports and undo history (${paths.stateDir})`)
    expect(readdirSync(paths.dataDir)).toEqual(['dsh-home'])
    expect(readdirSync(paths.dshHome)).toEqual(['sessions'])
    expect(out.stdout).toMatch(/Kept: your sessions, in .*sessions\. fieldbook setup uses them again/)
    expect(out.stdout).toMatch(/This computer's token still works on the server/)
    expect(revoked).toEqual([])
  })

  it('stops a running agent, leaving word first that it was stopped on purpose, so that no window starts it again', async () => {
    await installed()
    const agent = await standInAgent()
    try {
      const out = io()
      expect(await main(['uninstall', '--keep-token', '--yes'], out)).toBe(EXIT.ok)
      expect(agent.stoppedBy).toEqual(['fieldbook uninstall'])
      expect(out.stdout).toContain('✓ Stopped the agent')
    } finally {
      await agent.close().catch(() => undefined)
    }
  })

  it('with --purge, leaves nothing of Fieldbook\'s; and revokes the token first where the server can and it is asked to', async () => {
    await installed()
    features = ['status', 'self-revoke']
    const out = io()
    expect(await main(['uninstall', '--purge', '--revoke-token', '--yes'], out)).toBe(EXIT.ok)
    expect(revoked).toEqual([`Bearer ${TOKEN}`])
    expect(out.stdout).toContain('✓ Revoked this computer\'s token on the server ("your-laptop")')
    expect(readdirSync(join(root, 'fb'))).toEqual([])
    expect(out.stdout).toMatch(/None of Fieldbook's files are left\.\n/)
    expect(out.stdout).not.toContain(TOKEN)
  })

  it('removes nothing when the token was to be revoked and the server cannot', async () => {
    await installed()
    const out = io()
    expect(await main(['uninstall', '--revoke-token', '--yes'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ The token was not revoked: .* cannot revoke a token at the token's own request\. Nothing was removed\./)
    expect(existsSync(paths.installJson)).toBe(true)
    expect(existsSync(paths.binLink)).toBe(true)
  })

  it('leaves a fieldbook command that is not Fieldbook\'s, and removes nothing with --dry-run', async () => {
    await installed()
    const dry = io()
    expect(await main(['uninstall', '--dry-run', '--keep-token'], dry)).toBe(EXIT.ok)
    expect(dry.stdout).toMatch(/Would remove: .*fb\/bin\/fieldbook, .*fb\/data\/core, .*fb\/data\/dsh, .*fb\/data\/dsh-home \(but for the sessions\), /)
    expect(existsSync(paths.installJson)).toBe(true)
    writeFileSync(paths.binLink, '#!/bin/sh\necho mine\n')
    const out = io()
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], out)).toBe(EXIT.ok)
    expect(out.stdout).toMatch(/! .*fieldbook is not Fieldbook's, and was left as it is\./)
    expect(readFileSync(paths.binLink, 'utf8')).toBe('#!/bin/sh\necho mine\n')
  })

  it('asks first, and with no terminal to ask on removes nothing without --yes', async () => {
    await installed()
    const out = io()
    expect(await main(['uninstall', '--keep-token'], out)).toBe(EXIT.usage)
    expect(out.stdout).toMatch(/✗ Uninstall asks before it removes anything, and there is no terminal to ask on, so nothing was removed\.\n {5}Run it with --yes/)
    expect(existsSync(paths.installJson)).toBe(true)
    const no = io([false])
    expect(await main(['uninstall', '--keep-token'], no)).toBe(EXIT.ok)
    expect(no.stdout).toMatch(/\? Remove Fieldbook from this computer\? Your sessions are kept, in .*\nNothing was removed\./)
    expect(existsSync(paths.installJson)).toBe(true)
  })

  it("removes only what Fieldbook names in its folders, and leaves the rest as it is, saying so", async () => {
    await installed()
    // The person's own files beside Fieldbook's, in the folders of a FIELDBOOK_HOME.
    const theirs = [join(paths.dataDir, 'notes.txt'), join(paths.dataDir, 'nodes', 'x'), join(paths.configDir, 'other.json'), join(paths.stateDir, 'mine.log'), join(paths.cacheDir, 'pictures', 'a.png')]
    for (const file of theirs) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'mine')
    }
    const out = io()
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], out)).toBe(EXIT.ok)
    for (const file of theirs) expect(readFileSync(file, 'utf8')).toBe('mine')
    expect(readdirSync(paths.dataDir).sort()).toEqual(['nodes', 'notes.txt'])
    expect(readdirSync(paths.configDir)).toEqual(['other.json'])
    expect(readdirSync(paths.stateDir)).toEqual(['mine.log'])
    expect(readdirSync(paths.cacheDir)).toEqual(['pictures'])
    expect(out.stdout).toMatch(/Left as they are, not being Fieldbook's: .*fb\/data\/nodes, .*fb\/data\/notes\.txt, .*fb\/config\/other\.json/)
    expect(out.stdout).not.toContain("None of Fieldbook's files are left")
  })

  it("removes nothing through a link: a dsh home that leads elsewhere is refused, and what it leads to stays", async () => {
    await installed()
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(join(elsewhere, 'sessions'), { recursive: true })
    writeFileSync(join(elsewhere, 'precious'), 'mine')
    rmSync(paths.dshHome, { recursive: true })
    symlinkSync(elsewhere, paths.dshHome)
    const out = io()
    expect(await main(['uninstall', '--keep-token', '--yes'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ .*fb\/data\/dsh-home is a link, and uninstall removes nothing through a link, so nothing was removed\./)
    expect(readFileSync(join(elsewhere, 'precious'), 'utf8')).toBe('mine')
    expect(existsSync(paths.installJson)).toBe(true)
  })

  it('removes only the folders setup made on the way to its own, whatever install.json lists', async () => {
    await installed()
    const home = join(root, 'home')
    for (const folder of [join(home, '.ssh'), join(home, 'empty')]) mkdirSync(folder, { recursive: true })
    const record = await readInstall(paths.installJson)
    if (record === undefined) throw new Error('no install.json')
    await writeInstall(paths.installJson, { ...record, madeFolders: [join(home, '.ssh'), join(home, 'empty'), home, root, dirname(paths.binLink)] })
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], io())).toBe(EXIT.ok)
    expect(existsSync(join(home, '.ssh'))).toBe(true)
    expect(existsSync(join(home, 'empty'))).toBe(true)
    expect(existsSync(dirname(paths.binLink))).toBe(false)
  })

  it('removes nothing without install.json, unless --clean, and then only what Fieldbook names', async () => {
    await installed()
    rmSync(paths.installJson)
    writeFileSync(join(paths.dataDir, 'notes.txt'), 'mine')
    const out = io()
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ .*install\.json is not there, so uninstall cannot tell that these folders are Fieldbook's\.\n {5}.*fieldbook uninstall --clean/)
    expect(existsSync(paths.nodeFolder)).toBe(true)
    writeFileSync(paths.installJson, '{ not json')
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], io())).toBe(EXIT.failed)
    expect(existsSync(paths.nodeFolder)).toBe(true)
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes', '--clean'], io())).toBe(EXIT.ok)
    expect(readdirSync(paths.dataDir)).toEqual(['notes.txt'])
    // Without install.json, nothing says the folders themselves are Fieldbook's: emptied, they stay.
    expect(readdirSync(paths.configDir)).toEqual([])
  })

  it('revokes nothing, and removes nothing, while a session runs and the person does not want it stopped', async () => {
    await installed()
    features = ['status', 'self-revoke']
    const agent = await standInAgent(1)
    try {
      const out = io([true, false])
      expect(await main(['uninstall', '--revoke-token'], out)).toBe(EXIT.failed)
      expect(out.stdout).toMatch(/\? A session is running in the agent\. Stop it, and its turn\?\n {3}✗ A session is running in the agent, so Fieldbook was not removed\./)
      expect(revoked).toEqual([])
      expect(existsSync(paths.installJson)).toBe(true)
    } finally {
      await agent.close().catch(() => undefined)
    }
  })

  it('with --revoke-token, removes nothing when the token or the server cannot be read; asked, says the token still works', async () => {
    await installed()
    features = ['status', 'self-revoke']
    writeFileSync(paths.configJson, '{ not json')
    const out = io()
    expect(await main(['uninstall', '--revoke-token', '--yes'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ The token was not revoked: config\.json cannot be read, so the server is not known\. Nothing was removed\./)
    expect(existsSync(paths.installJson)).toBe(true)
    const asked = io()
    expect(await main(['uninstall', '--purge', '--yes'], asked)).toBe(EXIT.ok)
    expect(asked.stdout).toMatch(/The token cannot be revoked from here: config\.json cannot be read/)
    expect(asked.stdout).toMatch(/This computer's token still works on the server/)
    expect(revoked).toEqual([])
  })

  it('sends the token to revoke only to the server it was stored for', async () => {
    await installed()
    features = ['status', 'self-revoke']
    writeFileSync(join(paths.dataDir, 'token-for'), 'your-server.local\n')
    const out = io()
    expect(await main(['uninstall', '--revoke-token', '--yes'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ The token was not revoked: this computer's token was stored for http:\/\/your-server\.local, and config\.json names http:\/\/127\.0\.0\.1:\d+\. Nothing was removed\./)
    expect(revoked).toEqual([])
  })

  it("removes the runtime folders an agent of this home noted it used from other terminals, and no other folder", async () => {
    await installed()
    const runtime = join(root, 'runtime')
    mkdirSync(runtime, { mode: 0o700 })
    chmodSync(runtime, 0o700)
    const other = join(runtime, runDirName(paths.dataDir))
    const notOwn = join(root, 'shared-folder', runDirName(paths.dataDir))
    for (const folder of [other, notOwn]) {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'agent.json'), '{}')
    }
    chmodSync(join(root, 'shared-folder'), 0o755)
    writeFileSync(join(paths.dataDir, 'run-folders'), `${other}\n${notOwn}\n`)
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], io())).toBe(EXIT.ok)
    expect(existsSync(other)).toBe(false)
    expect(existsSync(join(notOwn, 'agent.json'))).toBe(true)
  })

  it('says how to remove the AppArmor profile only where setup wrote it', async () => {
    await installed()
    const out = io()
    expect(await main(['uninstall', '--purge', '--keep-token', '--yes'], out)).toBe(EXIT.ok)
    expect(out.stdout).not.toContain('apparmor')
  })

  it('refuses --revoke-token with --keep-token, and has its help', async () => {
    expect(await main(['uninstall', '--revoke-token', '--keep-token'], io())).toBe(EXIT.usage)
    const help = io()
    expect(await main(['uninstall', '--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(UNINSTALL_HELP)
  })
})

describe("the DeepSeek Harness uninstall takes the sandbox's permissions back with (Windows)", () => {
  it("is install.json's; with --clean and no install.json, this Fieldbook's own where it is there and whole", async () => {
    const script = join(root, 'bundle', 'fieldbook.js')
    const record = { version: 1, node: { path: '/n', version: '24.22.3' }, dsh: { root: '/somewhere/dsh', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g.mjs' }, sandbox: null } as const
    expect(await uninstallDshDir(paths, script, record, false)).toBe('/somewhere/dsh')
    expect(await uninstallDshDir(paths, script, undefined, false)).toBeUndefined()
    // --clean: not there, there and not whole, there and whole.
    expect(await uninstallDshDir(paths, script, undefined, true)).toBeUndefined()
    const own = paths.dshDir('0.2.2-rc.5')
    mkdirSync(own, { recursive: true })
    expect(await uninstallDshDir(paths, script, undefined, true)).toBeUndefined()
    const asked: string[] = []
    expect(await uninstallDshDir(paths, script, undefined, true, (dir) => (asked.push(dir), Promise.resolve([])))).toBe(own)
    expect(asked).toEqual([own])
    expect(await uninstallDshDir(paths, script, undefined, true, () => Promise.resolve(['node_modules/x is missing.']))).toBeUndefined()
  })
})

/** A private Node whose npm installs the lockfile's packages as npm ci would, and nothing else of the home: its folder. */
function privateNode(): string {
  const nodeDir = paths.nodeDir('24.22.3')
  mkdirSync(join(nodeDir, 'bin'), { recursive: true })
  symlinkSync(process.execPath, join(nodeDir, 'bin', 'node'))
  mkdirSync(join(nodeDir, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true })
  writeFileSync(
    join(nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    `const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path === '' || entry.optional || entry.link) continue
  mkdirSync(path, { recursive: true })
  writeFileSync(path + '/package.json', JSON.stringify({ version: entry.version, bin: path === 'node_modules/@deepseek-ai/dsh' ? { dsh: 'lib/bin.js' } : undefined }))
}
`,
  )
  return nodeDir
}

describe('fieldbook update', () => {
  it('says Fieldbook is not set up, with exit code 3', async () => {
    const out = io()
    expect(await main(['update'], out)).toBe(EXIT.notSetUp)
    const help = io()
    expect(await main(['update', '--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(UPDATE_HELP)
  })

  it("warns, and says to run setup.sh again, when Node's list of files is gone", async () => {
    const nodeDir = paths.nodeDir('24.22.3')
    mkdirSync(join(nodeDir, 'bin'), { recursive: true })
    symlinkSync(process.execPath, join(nodeDir, 'bin', 'node'))
    await saveConfig(paths.configJson, defaultConfig('YOUR-SERVER.local'))
    await writeInstall(paths.installJson, { version: 1, node: { path: join(nodeDir, 'bin', 'node'), version: '24.22.3' }, dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' }, core: { pin: join(paths.dataDir, 'core', '0.1.0', 'pin'), guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs') }, sandbox: null })
    const out = io()
    await main(['update', '--dry-run'], out)
    expect(out.stdout).toMatch(/! Whether Node 24\.22\.3 is whole cannot be told: it has no list of its files\.\n {5}Run setup\.sh from Fieldbook's release bundle again/)
  })

  it("runs no Node but Fieldbook's own copy, whatever install.json names", async () => {
    await saveConfig(paths.configJson, defaultConfig('YOUR-SERVER.local'))
    await writeInstall(paths.installJson, { version: 1, node: { path: process.execPath, version: '24.22.3' }, dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' }, core: { pin: join(paths.dataDir, 'core', '0.1.0', 'pin'), guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs') }, sandbox: null })
    const out = io()
    expect(await main(['update'], out)).toBe(EXIT.install)
    expect(out.stdout).toMatch(/✗ install\.json names a Node that is not Fieldbook's own copy \(.*\), so update runs nothing with it\.\n {5}Run setup\.sh/)
  })

  it('puts back the core, DeepSeek Harness, the command and the patch where they are missing, and then has nothing to do', async () => {
    const nodeDir = privateNode()
    await saveConfig(paths.configJson, defaultConfig('YOUR-SERVER.local'))
    await writeInstall(paths.installJson, { version: 1, node: { path: join(nodeDir, 'bin', 'node'), version: '24.22.3' }, dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' }, core: { pin: join(paths.dataDir, 'core', '0.1.0', 'pin'), guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs') }, sandbox: null })
    // An agent with no session runs: update stops it, leaving word first that it was stopped on purpose.
    const agent = await standInAgent()
    const out = io()
    try {
      expect(await main(['update'], out)).toBe(EXIT.ok)
    } finally {
      await agent.close().catch(() => undefined)
    }
    expect(agent.stoppedBy).toEqual(['fieldbook update'])
    expect(await readStoppedOnPurpose(paths)).toMatchObject({ by: 'fieldbook update' })
    expect(out.stdout).toContain('VS Code windows do not start it again by themselves')
    expect(out.stdout).toContain("✓ Repaired Fieldbook's core 0.1.0 and its pin files")
    expect(out.stdout).toContain('✓ Repaired DeepSeek Harness 0.2.2-rc.5')
    expect(out.stdout).toMatch(/✓ Repaired the fieldbook command/)
    expect(out.stdout).toContain("✓ Repaired DeepSeek Harness's patch, generated again from config.json")
    expect((await readInstall(paths.installJson))?.core).toEqual({ pin: join(paths.dataDir, 'core', '0.1.0', 'pin'), guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs'), file: join(paths.dataDir, 'core', '0.1.0', 'fieldbook.js'), version: '0.1.0' })
    const again = io()
    expect(await main(['update'], again)).toBe(EXIT.ok)
    expect(again.stdout).toMatch(/Everything is as the pin says; nothing was repaired\.\n$/)
    // A damaged guard is written again, from the module built into the core, as doctor says update does.
    const guard = join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs')
    writeFileSync(guard, 'export default {}\n')
    const repair = io()
    expect(await main(['update'], repair)).toBe(EXIT.ok)
    expect(repair.stdout).toContain("✓ Repaired Fieldbook's core 0.1.0 and its pin files")
    expect(await checkGuardPlugin(guard)).toEqual([])
  })

  /**
   * SEC4: a Fieldbook home set up with Windows' sandbox, its DeepSeek Harness to install again, and a record of the
   * folders' permissions; update run with koffi's calls stood in for: what was asked, in order (the stand-in agent's
   * stops among the permissions' reads and writes, each with whether the access lock was held), and the record before
   * and after. The stand-in agent says no session runs at its looks; at each stop it refuses as busy where
   * `sessionsAtStop` has a session then, and is gone after its stop number `goesAtStop` (until then it is still there,
   * as one started again meanwhile would be).
   */
  async function windowsUpdate(agent: { sessionsAtStop: number[]; goesAtStop?: number } | undefined, { holdLock = false, readAhead = false }: { holdLock?: boolean; readAhead?: boolean } = {}) {
    const nodeDir = privateNode()
    await saveConfig(paths.configJson, defaultConfig('YOUR-SERVER.local'))
    const sandbox = { windowsRunner: join(paths.dataDir, 'windows', 'fieldbook-runner.mjs'), koffi: join(paths.dshDir('0.2.2-rc.5'), 'node_modules', 'koffi'), groupSid: 'S-1-5-21-1-2-3-1009' }
    await writeInstall(paths.installJson, { version: 1, node: { path: join(nodeDir, 'bin', 'node'), version: '24.22.3' }, dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' }, core: { pin: join(paths.dataDir, 'core', '0.1.0', 'pin'), guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs') }, sandbox })
    const record = `${JSON.stringify({ v: 1, projects: [], reads: [] })}\n`
    mkdirSync(paths.stateDir, { recursive: true })
    writeFileSync(accessRecordFile(paths.stateDir), record)
    const asked: string[] = []
    const locked = (): string => (existsSync(accessLockFile(paths.stateDir)) ? 'locked' : 'unlocked')
    let listening: ControlServer | undefined
    if (agent !== undefined) {
      await makeRunFolder(paths.runDir)
      const files = agentFiles(paths)
      let stops = 0
      const server = await ControlServer.listen(files.socket, files.socketLock, {
        ping: () => ({ supervisorPid: GONE_PID }),
        status: () => ({ state: 'ready', supervisorPid: GONE_PID, startedAt: '2026-12-03T10:00:00.000Z', dataDir: paths.dataDir, sessionsRunning: 0, jobsRunning: 0 }),
        stop: async (request) => {
          const busy = (agent.sessionsAtStop[stops] ?? 0) > 0
          stops += 1
          asked.push(`agent stop${request['ifIdle'] === true ? ' if idle' : ''} (${(await readStoppedOnPurpose(paths))?.by ?? 'no word'})${busy ? ': busy' : ''}`)
          if (busy) throw new ControlRefusal('busy', 'A session is running.')
          if (stops === agent.goesAtStop) setImmediate(() => void listening?.close())
          return { stopping: true }
        },
      })
      if (!(server instanceof ControlServer)) throw new Error('a supervisor already listens')
      listening = server
    }
    const backend: AclBackend = {
      read: (path) => {
        asked.push(`read ${path} (${locked()})`)
        return Promise.resolve('D:(A;;FA;;;SY)')
      },
      write: (path) => {
        asked.push(`write ${path} (${locked()})`)
        return Promise.resolve()
      },
    }
    const out = io()
    // Windows PowerShell's answer to the read entry given ahead (windows-setup.ts grantDshReadAhead), where asked for.
    const inherited = '(A;OICIID;FA;;;SY)'
    const runProgram = (_file: string, args: readonly string[]): Promise<{ code: number; stdout: string }> => {
      const encoded = args[args.indexOf('-EncodedCommand') + 1] ?? ''
      const asksAhead = Buffer.from(encoded, 'base64').toString('utf16le').includes('Get-LocalGroup')
      return Promise.resolve(readAhead && asksAhead ? { code: 0, stdout: `sid ${sandbox.groupSid}\r\nbefore D:${inherited}\r\nafter D:AI(A;OICI;0x1200a9;;;${sandbox.groupSid})${inherited}\r\n` } : { code: 1, stdout: '' })
    }
    const update = { ...out, env: { ...out.env, USERPROFILE: 'C:\\Users\\you' }, windowsNative: () => ({ personSid: () => 'S-1-5-21-1-2-3-1001', groupSid: () => sandbox.groupSid, accountSids: () => [], backend: () => backend }), accessLockWaitMs: 300, runProgram }
    // Another process's hold of the access lock, for the whole run: this test's own process, alive, names it.
    if (holdLock) writeFileSync(accessLockFile(paths.stateDir), `${process.pid}\n`)
    // The runner's path is a Windows one (windowsRunnerPath): off Windows, a file of that name in the working folder,
    // which is the test's own meanwhile.
    const cwd = process.cwd()
    process.chdir(root)
    try {
      await main(['update'], update)
    } finally {
      process.chdir(cwd)
      await listening?.close().catch(() => undefined)
    }
    return { asked, stdout: out.stdout, record, recordNow: readFileSync(accessRecordFile(paths.stateDir), 'utf8') }
  }

  it("Windows: gives the sandbox's permissions again only once the agent, stopped before the install and started again since, is stopped again, under the access lock", async () => {
    const { asked, stdout, record, recordNow } = await windowsUpdate({ sessionsAtStop: [0, 0], goesAtStop: 2 })
    // Stopped (as the supervisor decides: if idle) before DeepSeek Harness's install, and again right before the
    // permissions, under the lock; none read or written before, and every one under the lock.
    expect(asked.slice(0, 2)).toEqual(['agent stop if idle (fieldbook update)', 'agent stop if idle (fieldbook update)'])
    expect(asked.slice(2).some((line) => line.startsWith('write '))).toBe(true)
    expect(asked.slice(2).every((line) => !line.startsWith('agent') && line.endsWith('(locked)'))).toBe(true)
    expect(existsSync(accessLockFile(paths.stateDir))).toBe(false)
    expect(recordNow).not.toBe(record)
    expect(stdout).toContain('✓ The sandbox may read DeepSeek Harness again')
  })

  it("Windows: gives the sandbox's permissions again where no agent runs", async () => {
    const { asked, stdout, record, recordNow } = await windowsUpdate(undefined)
    expect(asked.some((line) => line.startsWith('write '))).toBe(true)
    expect(recordNow).not.toBe(record)
    expect(stdout).toContain('✓ The sandbox may read DeepSeek Harness again')
    expect(await readStoppedOnPurpose(paths)).toBeUndefined()
  })

  it('Windows: gives no permission, and leaves the record as it was, where a session began in the agent during the install; and says to run setup again', async () => {
    const { asked, stdout, record, recordNow } = await windowsUpdate({ sessionsAtStop: [0, 1] })
    expect(asked).toEqual(['agent stop if idle (fieldbook update)', 'agent stop if idle (fieldbook update): busy'])
    expect(recordNow).toBe(record)
    expect(stdout).toContain(`! ${ACCESS_SKIPPED_BUSY} Until they are, the sandbox may not read the DeepSeek Harness just installed.`)
    expect(stdout).toContain(ACCESS_SKIPPED_FIX)
    expect(stdout).not.toContain('The sandbox may read DeepSeek Harness again')
  })

  it('Windows: gives no permission where a supervisor is still there once stopped (another, or one that did not go)', async () => {
    const { asked, stdout, record, recordNow } = await windowsUpdate({ sessionsAtStop: [0, 0] })
    expect(asked).toEqual(['agent stop if idle (fieldbook update)', 'agent stop if idle (fieldbook update)'])
    expect(recordNow).toBe(record)
    expect(stdout).toContain(`! ${ACCESS_SKIPPED_BUSY}`)
  })

  it('Windows: gives no permission while another process holds the access lock (a supervisor reading the record, say), and says so', async () => {
    const { asked, stdout, record, recordNow } = await windowsUpdate(undefined, { holdLock: true })
    expect(asked).toEqual([])
    expect(recordNow).toBe(record)
    expect(stdout).toContain(`! ${ACCESS_SKIPPED_LOCKED}`)
    // Left as the other process holds it.
    expect(existsSync(accessLockFile(paths.stateDir))).toBe(true)
  })

  it("Windows: where the read entry was given with the install, records it then, and says the sandbox may read it though the rest waits", async () => {
    const { stdout, record, recordNow } = await windowsUpdate({ sessionsAtStop: [0, 1] }, { readAhead: true })
    expect(recordNow).not.toBe(record)
    expect((JSON.parse(recordNow) as { reads: { path: string; added: string[] }[] }).reads).toEqual([{ path: join(realpathSync(paths.dshFolder), '0.2.2-rc.5'), added: ['(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-1009)'] }])
    expect(stdout).toContain(`! ${ACCESS_SKIPPED_BUSY} The sandbox may read the DeepSeek Harness just installed (its read was given with the install); the rest waits.`)
    expect(stdout).not.toContain('Until they are, the sandbox may not read')
  })

  it('reads every file of DeepSeek Harness, whatever their stats say, and keeps the stats where they are not kept', async () => {
    const nodeDir = privateNode()
    await saveConfig(paths.configJson, defaultConfig('YOUR-SERVER.local'))
    await writeInstall(paths.installJson, { version: 1, node: { path: join(nodeDir, 'bin', 'node'), version: '24.22.3' }, dsh: { root: paths.dshDir('0.2.2-rc.5'), version: '0.2.2-rc.5' }, core: { pin: join(paths.dataDir, 'core', '0.1.0', 'pin'), guard: join(paths.dataDir, 'core', '0.1.0', 'dsh-plugins', 'fieldbook-guard.mjs') }, sandbox: null })
    expect(await main(['update'], io())).toBe(EXIT.ok)
    const root = paths.dshDir('0.2.2-rc.5')
    const stats = join(root, '.fieldbook-stats')
    // An install of an older build: no stats. update reads it all, finds it whole, and keeps them.
    rmSync(stats)
    expect(await main(['update'], io())).toBe(EXIT.ok)
    expect(existsSync(stats)).toBe(true)
    // A change the stats would not show (its line made to say what the file is now): the routine check misses it,
    // update does not.
    const file = join(root, 'node_modules', 'yaml', 'package.json')
    writeFileSync(file, readFileSync(file, 'utf8').replace('{', '{ '))
    const now = statSync(file, { bigint: true })
    writeFileSync(stats, readFileSync(stats, 'utf8').replace(/^.* {2}\.\/node_modules\/yaml\/package\.json$/m, `${now.size} ${now.mtimeNs} ${now.ino} ${now.ctimeNs}  ./node_modules/yaml/package.json`))
    expect(await checkDshInstall(root, join(paths.dataDir, 'core', '0.1.0', 'pin'), '0.2.2-rc.5')).toEqual([])
    const out = io()
    expect(await main(['update'], out)).toBe(EXIT.ok)
    expect(out.stdout).toContain('node_modules/yaml/package.json is not as it was installed.')
    expect(out.stdout).toContain('✓ Repaired DeepSeek Harness 0.2.2-rc.5')
  })
})

