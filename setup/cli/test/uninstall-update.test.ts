import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentFiles, defaultConfig, fieldbookPaths, makeRunFolder, readInstall, readStoppedOnPurpose, saveConfig, writeInstall, writeToken } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UNINSTALL_HELP } from '../src/commands/uninstall.ts'
import { UPDATE_HELP } from '../src/commands/update.ts'
import { EXIT } from '../src/context.ts'
import type { Io } from '../src/context.ts'
import { launcherText, PIN_COPY } from '../src/core.ts'
import { main } from '../src/main.ts'
import { dshProjectKey, questionFolder } from '../src/question.ts'
import { ControlServer } from '../../../shared/src/agent/control.ts'

const REPO_PIN = fileURLToPath(new URL('../../../pin', import.meta.url))
const REPO_GUARD = fileURLToPath(new URL('../../../shared/dsh-plugins/fieldbook-guard.mjs', import.meta.url))
// Obviously not real.
const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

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

function io(): Io & { stdout: string; stderr: string } {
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
    interactive: false,
    sharedTerminal: false,
    script: join(root, 'bundle', 'fieldbook.js'),
  }
  return captured
}

/** A Fieldbook home as setup leaves it, with a session of the person's and one of setup's question. */
async function installed(): Promise<void> {
  const node = join(paths.nodeDir('24.22.3'), 'bin', 'node')
  for (const file of [node, join(paths.dshDir('0.2.2-rc.5'), 'package.json'), join(paths.dataDir, 'core', '0.1.0', 'fieldbook.js'), join(paths.stateDir, 'setup.log'), join(paths.cacheDir, 'npm', 'x')]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'x')
  }
  await saveConfig(paths.configJson, defaultConfig(url))
  await writeToken(paths.credentialsFile, TOKEN)
  for (const folder of [join(paths.dshHome, 'sessions', '--home-you-project--', 'session-1'), join(paths.dshHome, 'sessions', dshProjectKey(questionFolder(paths)), 'session-2')]) {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'session.v4.jsonl.zstd'), 'x')
  }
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
async function standInAgent(): Promise<{ stoppedBy: (string | undefined)[]; close: () => Promise<void> }> {
  const seen: (string | undefined)[] = []
  await makeRunFolder(paths.runDir)
  const files = agentFiles(paths)
  const server: ControlServer | 'already-running' = await ControlServer.listen(files.socket, files.socketLock, {
    ping: () => ({ supervisorPid: 4242 }),
    status: () => ({ state: 'ready', supervisorPid: 4242, startedAt: '2026-12-03T10:00:00.000Z', dataDir: paths.dataDir, sessionsRunning: 0, jobsRunning: 0 }),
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
    const out = io()
    expect(await main(['uninstall', '--keep-token'], out)).toBe(EXIT.ok)
    expect(readdirSync(join(root, 'fb'))).toEqual(['data'])
    expect(readdirSync(join(paths.dshHome, 'sessions'))).toEqual(['--home-you-project--'])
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
      expect(await main(['uninstall', '--keep-token'], out)).toBe(EXIT.ok)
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
    expect(await main(['uninstall', '--purge', '--revoke-token'], out)).toBe(EXIT.ok)
    expect(revoked).toEqual([`Bearer ${TOKEN}`])
    expect(out.stdout).toContain('✓ Revoked this computer\'s token on the server ("your-laptop")')
    expect(readdirSync(join(root, 'fb'))).toEqual([])
    expect(out.stdout).toMatch(/None of Fieldbook's files are left\.\n/)
    expect(out.stdout).not.toContain(TOKEN)
  })

  it('removes nothing when the token was to be revoked and the server cannot', async () => {
    await installed()
    const out = io()
    expect(await main(['uninstall', '--revoke-token'], out)).toBe(EXIT.failed)
    expect(out.stdout).toMatch(/✗ The token was not revoked: .* cannot revoke a token at the token's own request\. Nothing was removed\./)
    expect(existsSync(paths.installJson)).toBe(true)
    expect(existsSync(paths.binLink)).toBe(true)
  })

  it('leaves a fieldbook command that is not Fieldbook\'s, and removes nothing with --dry-run', async () => {
    await installed()
    const dry = io()
    expect(await main(['uninstall', '--dry-run', '--keep-token'], dry)).toBe(EXIT.ok)
    expect(dry.stdout).toMatch(/Would remove: .*fb\/bin\/fieldbook, .*fb\/data/)
    expect(existsSync(paths.installJson)).toBe(true)
    writeFileSync(paths.binLink, '#!/bin/sh\necho mine\n')
    const out = io()
    expect(await main(['uninstall', '--purge', '--keep-token'], out)).toBe(EXIT.ok)
    expect(out.stdout).toMatch(/! .*fieldbook is not Fieldbook's, and was left as it is\./)
    expect(readFileSync(paths.binLink, 'utf8')).toBe('#!/bin/sh\necho mine\n')
  })

  it('refuses --revoke-token with --keep-token, and has its help', async () => {
    expect(await main(['uninstall', '--revoke-token', '--keep-token'], io())).toBe(EXIT.usage)
    const help = io()
    expect(await main(['uninstall', '--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(UNINSTALL_HELP)
  })
})

describe('fieldbook update', () => {
  it('says Fieldbook is not set up, with exit code 3', async () => {
    const out = io()
    expect(await main(['update'], out)).toBe(EXIT.notSetUp)
    const help = io()
    expect(await main(['update', '--help'], help)).toBe(EXIT.ok)
    expect(help.stdout).toBe(UPDATE_HELP)
  })

  it('puts back the core, DeepSeek Harness, the command and the patch where they are missing, and then has nothing to do', async () => {
    // A private Node whose npm installs the lockfile's packages as npm ci would, and nothing else of the home.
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
  })
})
