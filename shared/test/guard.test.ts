import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import tls from 'node:tls'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { apply, askSupervisor, CD_REFUSAL, cdRefusal, FOLDER_REFUSAL, FOLDER_UNCHECKED, folderRefusal, GOAL_FULL_ACCESS_REFUSAL, GOAL_LIMIT_REFUSAL, GOAL_ROUND_LIMIT as GUARD_GOAL_ROUND_LIMIT, goalRefusal, inject, isMcpTool, isProtectedChange, isProtectedPath, mcpReason, name, PROTECTED_AT_TOP, readServerCa, REFUSAL, SERVER_TRUST_SERVICE, SESSION_FOLDER_REQUEST as GUARD_SESSION_FOLDER_REQUEST } from '../dsh-plugins/fieldbook-guard.mjs'
import { ControlServer } from '../src/agent/control.ts'
import { fieldbookPaths } from '../src/paths.ts'
import { SESSION_FOLDER_REQUEST, sessionFolderAnswer, sessionFolderHandler } from '../src/session-folder.ts'
import { GOAL_ROUND_LIMIT } from '../src/gateway/goals.ts'
import { checkGuardCopy, checkGuardPlugin, GUARD_PLUGIN_SHA256, GUARD_PLUGIN_SOURCE, guardCopyIn, guardPluginDigest, writeGuardCopy } from '../src/guard.ts'
import { GUARD_ROW_ID } from '../src/rows.ts'

const PLUGIN = fileURLToPath(new URL('../dsh-plugins/fieldbook-guard.mjs', import.meta.url))
const FOLDER = '/home/you/projects/app'

/** The supervisor's verdict on every folder, for the tests of the guard's other decisions: tools may run there. */
const ALLOWED = (): Promise<Record<string, unknown>> => Promise.resolve({ ok: true, allowed: true })

describe('the guard plugin: which paths are protected', () => {
  it.each([
    '/home/you/projects/app/.git/config',
    '/home/you/projects/app/.git/hooks/post-commit',
    '/home/you/projects/app/.git',
    '/home/you/projects/app/sub/.git/config',
    '/home/you/projects/app/vendor/lib/.git/modules/x/config',
    // Anywhere, in the session's folder or not: git reads .git wherever it is.
    '/home/you/elsewhere/.git/config',
    '/home/you/projects/app/.GIT/config',
    '/home/you/projects/app/.vscode/settings.json',
    '/home/you/projects/app/.vscode/tasks.json',
    '/home/you/projects/app/.vscode',
    '/home/you/projects/app/.envrc',
    '/home/you/projects/app/.devcontainer/devcontainer.json',
    '/home/you/projects/app/.devcontainer.json',
    '/home/you/projects/app/.husky/pre-commit',
    '/home/you/projects/app/app.code-workspace',
    '/home/you/projects/app/.team.code-workspace',
    '/home/you/projects/app/APP.CODE-WORKSPACE',
  ])('protects %s', (path) => {
    expect(isProtectedPath(path, FOLDER)).toBe(true)
  })

  it.each([
    '/home/you/projects/app/notes.txt',
    '/home/you/projects/app/src/.gitignore',
    '/home/you/projects/app/.gitignore',
    '/home/you/projects/app/.github/workflows/ci.yml',
    '/home/you/projects/app/my.git/config',
    // Only at the top of the session's folder.
    '/home/you/projects/app/sub/.vscode/settings.json',
    '/home/you/projects/app/sub/.envrc',
    '/home/you/projects/app/docs/app.code-workspace',
    '/home/you/projects/app/app.code-workspace/inside',
    '/home/you/projects/.vscode/settings.json',
    '/home/you/projects/app..vscode',
    '/home/you/projects/app',
  ])('leaves %s alone', (path) => {
    expect(isProtectedPath(path, FOLDER)).toBe(false)
  })

  it("applies the names at the top only when there is a session's folder", () => {
    expect(isProtectedPath('/home/you/projects/app/.vscode/settings.json', undefined)).toBe(false)
    expect(isProtectedPath('/home/you/projects/app/.git/config', undefined)).toBe(true)
  })

  it("lists the names at the top as Fieldbook's sandbox script does, but .git, which is protected at any depth", () => {
    expect(PROTECTED_AT_TOP).toEqual(['.vscode', '.envrc', '.devcontainer', '.devcontainer.json', '.husky'])
    expect(name).toBe(GUARD_ROW_ID)
  })
})

describe('the guard plugin: links', () => {
  let root = ''
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-guard-')))
    mkdirSync(join(root, 'app', '.git'), { recursive: true })
    mkdirSync(join(root, 'repo.git'))
    mkdirSync(join(root, 'real-app'))
    symlinkSync(join(root, 'app', '.git'), join(root, 'app', 'notes'))
    symlinkSync(join(root, 'real-app'), join(root, 'app-link'))
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('protects a path whose real place is in .git, though the path as given is not', () => {
    const given = join(root, 'app', 'notes', 'config')
    expect(isProtectedPath(given, join(root, 'app'))).toBe(false)
    expect(isProtectedChange({ given, real: join(root, 'app', '.git', 'config'), folder: join(root, 'app') })).toBe(true)
  })

  it('protects a .git that is a link to a folder of another name, as given', () => {
    expect(isProtectedChange({ given: join(root, 'app', '.git', 'config'), real: join(root, 'repo.git', 'config'), folder: join(root, 'app') })).toBe(true)
  })

  it("finds the names at the top when the session's folder is named through a link", () => {
    expect(isProtectedChange({ given: join(root, 'app-link', 'x.txt'), real: join(root, 'real-app', '.vscode', 'settings.json'), folder: join(root, 'app-link') })).toBe(true)
    expect(isProtectedChange({ given: join(root, 'app-link', 'x.txt'), real: join(root, 'real-app', 'x.txt'), folder: join(root, 'app-link') })).toBe(false)
  })
})

describe("the guard plugin: its decisions, in dsh's place", () => {
  /** A target as dsh resolves one: the path as the tool gave it, and its real path (dsh's processPath). */
  interface Target {
    readonly displayPath: string
    readonly real?: string
  }
  type Listener = (target: Target, actor: unknown, next: () => Promise<unknown>) => Promise<unknown>
  type Request = (request: Record<string, unknown>) => Promise<string>

  /** The guard's listeners, given dsh's approval service (or none), with what it was asked. */
  function guard(request?: Request): { listeners: Record<string, Listener>; asked: Record<string, unknown>[] } {
    const listeners: Record<string, Listener> = {}
    const asked: Record<string, unknown>[] = []
    const approval = request === undefined ? undefined : { request: async (req: Record<string, unknown>) => (asked.push(req), request(req)) }
    apply({
      fs: { processPath: (target: Target) => target.real ?? target.displayPath },
      get: (service: string) => (service === 'approval' ? approval : undefined),
      provide: () => undefined,
      on: (event: string, listener: Listener, options: unknown) => {
        // First on each decision, before dsh's own policy, which takes it without passing it on.
        expect(options).toEqual({ prepend: true })
        listeners[event] = listener
      },
    })
    return { listeners, asked }
  }
  const signal = new AbortController().signal
  const actor = { callId: 'call-1', name: 'write', signal, agent: { session: { header: { cwd: FOLDER } } } }
  const at = (path: string, real?: string): Target => ({ displayPath: `${FOLDER}/${path}`, ...(real === undefined ? {} : { real: `${FOLDER}/${real}` }) })
  /** What the listener decides for this target and tool call (this test's, when none is given; undefined is none). */
  const decided = async (listener: Listener | undefined, target: Target, ...by: [unknown?]): Promise<{ next: number; value: unknown }> => {
    const next = vi.fn(() => Promise.resolve('intent'))
    if (listener === undefined) throw new Error('no listener')
    return { value: await listener(target, by.length === 0 ? actor : by[0], next), next: next.mock.calls.length }
  }
  const refusal = (path: string): string => REFUSAL.replace('{path}', path)

  it("listens on dsh's three decisions before a change, with dsh's file service", () => {
    expect(Object.keys(guard(() => Promise.resolve('allowed-once')).listeners).sort()).toEqual(['fs/delete-intent', 'fs/edit-intent', 'fs/write-intent', 'tools/pre-execute', 'working-directory/access'])
    expect(inject).toEqual(['fs'])
  })

  it('passes an ordinary file on to dsh without asking', async () => {
    const { listeners, asked } = guard(() => Promise.resolve('rejected'))
    expect(await decided(listeners['fs/write-intent'], at('notes.txt'))).toEqual({ value: 'intent', next: 1 })
    expect(asked).toEqual([])
  })

  it('asks the person through dsh, for the tool call, and passes the change on when allowed once', async () => {
    const { listeners, asked } = guard(() => Promise.resolve('allowed-once'))
    expect(await decided(listeners['fs/write-intent'], at('.git/config'))).toEqual({ value: 'intent', next: 1 })
    expect(asked).toEqual([
      {
        agent: actor.agent,
        toolName: 'write',
        callId: 'call-1',
        reason: 'change .git/config: other programs run what is in it',
        displayReason: { en: 'The agent wants to change .git/config; other programs run what is in it.' },
        signal,
      },
    ])
  })

  it.each(['rejected', 'unavailable', 'cancelled', 'something else'])('refuses the change when the answer is %s', async (outcome) => {
    const { listeners } = guard(() => Promise.resolve(outcome))
    await expect(decided(listeners['fs/edit-intent'], at('.vscode/settings.json'))).rejects.toThrow(refusal('.vscode/settings.json'))
  })

  it('refuses the change, without asking, when it cannot ask', async () => {
    await expect(decided(guard().listeners['fs/write-intent'], at('.envrc'))).rejects.toThrow(refusal('.envrc'))
    const { listeners, asked } = guard(() => Promise.resolve('allowed-once'))
    // Without the agent there is no session's folder either: the path in full.
    await expect(decided(listeners['fs/write-intent'], at('.git/config'), { ...actor, agent: undefined })).rejects.toThrow(refusal(`${FOLDER}/.git/config`))
    await expect(decided(listeners['fs/write-intent'], at('.git/config'), undefined)).rejects.toThrow(refusal(`${FOLDER}/.git/config`))
    expect(asked).toEqual([])
    // dsh's approval failing to ask (outside a turn, say).
    await expect(decided(guard(() => Promise.reject(new Error('outside an open turn'))).listeners['fs/write-intent'], at('.git/config'))).rejects.toThrow(refusal('.git/config'))
  })

  it("ends with the call's own cancellation when the call was cancelled", async () => {
    const controller = new AbortController()
    controller.abort(new Error('the call was cancelled'))
    const { listeners } = guard(() => Promise.resolve('cancelled'))
    await expect(decided(listeners['fs/write-intent'], at('.git/config'), { ...actor, signal: controller.signal })).rejects.toThrow('the call was cancelled')
  })

  it('says delete for a deletion, and names a link by both its names', async () => {
    const { listeners, asked } = guard(() => Promise.resolve('rejected'))
    await expect(decided(listeners['fs/delete-intent'], at('.husky/pre-commit'))).rejects.toThrow(refusal('.husky/pre-commit'))
    await expect(decided(listeners['fs/write-intent'], at('notes/config', '.git/config'))).rejects.toThrow(refusal('notes/config (.git/config)'))
    expect(asked.map((request) => (request['displayReason'] as { en: string }).en)).toEqual([
      'The agent wants to delete .husky/pre-commit; other programs run what is in it.',
      'The agent wants to change notes/config (.git/config); other programs run what is in it.',
    ])
  })

  it('without a session folder, still protects .git, and names the path in full', async () => {
    const { listeners, asked } = guard(() => Promise.resolve('rejected'))
    const outside = { ...actor, agent: { session: { header: {} } } }
    expect(await decided(listeners['fs/write-intent'], at('.vscode/settings.json'), outside)).toEqual({ value: 'intent', next: 1 })
    await expect(decided(listeners['fs/write-intent'], at('.git/config'), outside)).rejects.toThrow(refusal(`${FOLDER}/.git/config`))
    expect(asked).toHaveLength(1)
  })
})

describe('the guard plugin: what the model is told', () => {
  it('is this text, word for word, with the path in it', () => {
    expect(REFUSAL).toBe(
      'Changing {path} was not allowed: other programs run what is in it, so the person decides each change to it. Leave it as it is, and do not change it another way. If the change is needed, tell the person exactly what to change and ask them to make it.',
    )
    expect(REFUSAL.split('{path}')).toHaveLength(2)
  })
})

describe("the guard plugin's digest", () => {
  it('is built into the core as the SHA-256 of the module, with the module itself: scripts/guard-digest.mjs writes them again when it changes', async () => {
    expect(GUARD_PLUGIN_SHA256).toBe(createHash('sha256').update(readFileSync(PLUGIN)).digest('hex'))
    expect(await guardPluginDigest(PLUGIN)).toBe(GUARD_PLUGIN_SHA256)
    expect(Buffer.from(GUARD_PLUGIN_SOURCE, 'utf8').equals(readFileSync(PLUGIN))).toBe(true)
  })

  it("gives dsh a copy of its own for each start, in a folder of the data folder, which must stay exactly as written", async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'fieldbook-guard-run-'))
    try {
      const copy = join(runDir, 'fieldbook-guard.mjs')
      expect(guardCopyIn('/home/you/.local/share/fieldbook')).toBe('/home/you/.local/share/fieldbook/guard/fieldbook-guard.mjs')
      expect(await checkGuardCopy(copy)).toEqual([{ code: 'guard-plugin', message: expect.stringContaining('is missing') }])
      await writeGuardCopy(copy)
      expect(await checkGuardCopy(copy)).toEqual([])
      chmodSync(copy, 0o644)
      expect(await checkGuardCopy(copy)).toEqual([{ code: 'guard-plugin', message: expect.stringContaining('has mode 0644, not 0600') }])
      writeFileSync(copy, `${GUARD_PLUGIN_SOURCE} `, { mode: 0o600 })
      chmodSync(copy, 0o600)
      expect(await checkGuardCopy(copy)).toEqual([{ code: 'guard-plugin', message: expect.stringContaining('is not the module built into this Fieldbook') }])
      rmSync(copy)
      symlinkSync(PLUGIN, copy)
      expect(await checkGuardCopy(copy)).toEqual([{ code: 'guard-plugin', message: expect.stringContaining('is not a plain file') }])
      // On Windows, who may reach it is not checked yet: a warning that says so; the module is still checked.
      rmSync(copy)
      await writeGuardCopy(copy)
      chmodSync(copy, 0o644)
      const windows = { platform: 'win32', uid: undefined } as const
      expect(await checkGuardCopy(copy, windows)).toEqual([
        { code: 'access-not-checked', message: `dsh's copy of Fieldbook's guard for this start, ${copy}, was not checked for who else may read or change it: Fieldbook checks that on Windows once DeepSeek Harness is installed.`, warning: true },
      ])
      expect(await checkGuardCopy(copy, { platform: 'darwin' })).toEqual([{ code: 'guard-plugin', message: expect.stringContaining('has mode 0644, not 0600') }])
      writeFileSync(copy, `${GUARD_PLUGIN_SOURCE} `)
      expect(await checkGuardCopy(copy, windows)).toEqual([{ code: 'guard-plugin', message: expect.stringContaining('is not the module built into this Fieldbook') }])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('differs for a module changed by one byte', async () => {
    const copy = join(mkdtempSync(join(tmpdir(), 'fieldbook-guard-copy-')), 'fieldbook-guard.mjs')
    writeFileSync(copy, `${readFileSync(PLUGIN, 'utf8')} `)
    expect(await guardPluginDigest(copy)).not.toBe(GUARD_PLUGIN_SHA256)
    rmSync(join(copy, '..'), { recursive: true, force: true })
    await expect(guardPluginDigest(copy)).rejects.toThrow(/ENOENT/)
  })
})

describe("the check of the installed guard plugin, before each start of dsh", () => {
  let folder: string
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'fieldbook-guard-check-'))
  })
  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  const message = (path: string, what: string): string =>
    `Fieldbook's guard, ${path}, ${what}. dsh runs it inside its own process, to ask you before its file tools change .git, .vscode and the like, so Fieldbook does not start dsh with it. Run fieldbook setup again.`

  it('passes the module as built, copied where setup installs it', async () => {
    const copy = join(folder, 'fieldbook-guard.mjs')
    copyFileSync(PLUGIN, copy)
    expect(await checkGuardPlugin(copy)).toEqual([])
  })

  it('refuses a changed module, a missing one, a link to the right one, a folder and a named pipe', async () => {
    const changed = join(folder, 'changed.mjs')
    writeFileSync(changed, readFileSync(PLUGIN, 'utf8').replace('REFUSAL', 'REFUSAL '))
    expect(await checkGuardPlugin(changed)).toEqual([{ code: 'guard-plugin', message: message(changed, 'is not the one this Fieldbook was built with: it was changed') }])
    const missing = join(folder, 'missing.mjs')
    expect(await checkGuardPlugin(missing)).toEqual([{ code: 'guard-plugin', message: message(missing, 'is missing') }])
    // A link could be pointed elsewhere between the check and dsh's load: only the file itself passes.
    const link = join(folder, 'link.mjs')
    symlinkSync(PLUGIN, link)
    expect(await checkGuardPlugin(link)).toEqual([{ code: 'guard-plugin', message: message(link, 'is not a plain file: it is a symbolic link') }])
    const dir = join(folder, 'dir.mjs')
    mkdirSync(dir)
    expect(await checkGuardPlugin(dir)).toEqual([{ code: 'guard-plugin', message: message(dir, 'is not a plain file: it is a folder') }])
    const fifo = join(folder, 'fifo.mjs')
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
    expect(await checkGuardPlugin(fifo)).toEqual([{ code: 'guard-plugin', message: message(fifo, 'is not a plain file: it is a named pipe') }])
  })
})

describe('the guard plugin: every call that reaches an MCP server asks first', () => {
  type PreExecute = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>
  function preExecute(): PreExecute {
    let found: PreExecute | undefined
    apply({ fs: { processPath: () => '' }, get: () => undefined, provide: () => undefined, on: (event: string, listener: PreExecute) => (event === 'tools/pre-execute' ? (found = listener) : undefined) }, { askFolder: ALLOWED })
    if (found === undefined) throw new Error('no tools/pre-execute listener')
    return found
  }
  const agent = (preset: string | undefined) => ({ session: { header: { cwd: '/p', ...(preset === undefined ? {} : { agentPreset: preset }) } } })

  it('knows the MCP tools: the servers\' own and dsh\'s resource tools, and no other', () => {
    for (const tool of ['mcp__web__web_search', 'mcp__web__open_page', 'mcp__other__x', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) expect(isMcpTool(tool), tool).toBe(true)
    for (const tool of ['bash', 'write', 'web_search', 'mcp', 'xmcp__web__x']) expect(isMcpTool(tool), tool).toBe(false)
  })

  it('asks, saying what leaves the computer, in the words of the call, on one line', () => {
    expect(mcpReason('mcp__web__web_search', { query: 'retry backoff' })).toBe('search the web for "retry backoff": the words leave this computer')
    expect(mcpReason('mcp__web__open_page', { url: 'https://example.org/a' })).toBe('open the page https://example.org/a: the address leaves this computer')
    expect(mcpReason('read_mcp_resource', { uri: 'x' })).toBe('use read_mcp_resource on an MCP server: what it sends leaves this computer')
    expect(mcpReason('mcp__web__web_search', { query: 'a\nb\u2028c' })).toBe('search the web for "a b c": the words leave this computer')
    expect(mcpReason('mcp__web__web_search', { query: 'q'.repeat(400) }).length).toBeLessThan(360)
  })

  it('asks for an MCP tool in a preset with web search, and leaves every other call to dsh', async () => {
    const listener = preExecute()
    const next = vi.fn(() => Promise.resolve({ kind: 'allow' }))
    expect(await listener({ name: 'mcp__web__web_search', arguments: { query: 'x' }, agent: agent('fieldbook-gx') }, next)).toEqual({
      kind: 'ask',
      reason: 'search the web for "x": the words leave this computer',
      displayReason: { en: 'The agent wants to search the web for "x": the words leave this computer.' },
    })
    expect(await listener({ name: 'list_mcp_resources', arguments: {}, agent: agent(undefined) }, next)).toMatchObject({ kind: 'ask' })
    expect(next).not.toHaveBeenCalled()
    // A chat, or a preset without web search, has no such tool: dsh answers "unknown tool".
    expect(await listener({ name: 'mcp__web__web_search', arguments: {}, agent: agent('fieldbook-chat') }, next)).toEqual({ kind: 'allow' })
    expect(await listener({ name: 'bash', arguments: {}, agent: agent('fieldbook-x') }, next)).toEqual({ kind: 'allow' })
    expect(next).toHaveBeenCalledTimes(2)
  })
})

describe('the guard plugin: goals keep their round limit, and none is made where nobody is asked', () => {
  type PreExecute = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>
  function preExecute(policy: 'ask' | 'never', mode: string): PreExecute {
    let found: PreExecute | undefined
    const services: Record<string, unknown> = { approval: { effectivePolicy: () => policy }, sandboxPolicy: { resolve: () => ({ mode }) } }
    apply({ fs: { processPath: () => '' }, get: (name: string) => services[name], provide: () => undefined, on: (event: string, listener: PreExecute) => (event === 'tools/pre-execute' ? (found = listener) : undefined) }, { askFolder: ALLOWED })
    if (found === undefined) throw new Error('no tools/pre-execute listener')
    return found
  }
  const agent = { session: { header: { cwd: '/p', agentPreset: 'fieldbook-g' } } }

  it('keeps its limit equal to the shared core\'s', () => {
    expect(GUARD_GOAL_ROUND_LIMIT).toBe(GOAL_ROUND_LIMIT)
  })

  it('refuses a round limit above 12, or one that is not a whole number, in create_goal and update_goal', async () => {
    const listener = preExecute('ask', 'workspace-write')
    const next = vi.fn(() => Promise.resolve({ kind: 'allow' }))
    for (const args of [{ objective: 'x', max_goal_rounds: 200 }, { objective: 'x', max_goal_rounds: 13 }, { objective: 'x', max_goal_rounds: '500' }, { objective: 'x', max_goal_rounds: 12.5 }]) {
      expect(await listener({ name: 'create_goal', arguments: args, agent }, next)).toEqual({ kind: 'deny', reason: GOAL_LIMIT_REFUSAL })
    }
    expect(await listener({ name: 'update_goal', arguments: { goal_id: 'g', revision: 1, action: 'edit', max_goal_rounds: 500 }, agent }, next)).toEqual({ kind: 'deny', reason: GOAL_LIMIT_REFUSAL })
    expect(next).not.toHaveBeenCalled()
    // Within the limit, or none named: dsh decides as it does.
    for (const args of [{ objective: 'x' }, { objective: 'x', max_goal_rounds: 12 }, { objective: 'x', max_goal_rounds: 3 }]) expect(await listener({ name: 'create_goal', arguments: args, agent }, next)).toEqual({ kind: 'allow' })
    expect(await listener({ name: 'update_goal', arguments: { goal_id: 'g', revision: 1, action: 'complete' }, agent }, next)).toEqual({ kind: 'allow' })
  })

  it('refuses create_goal in Full access, or with nobody to ask, whatever its limit; other goal calls go on', async () => {
    const next = vi.fn(() => Promise.resolve({ kind: 'allow' }))
    expect(await preExecute('never', 'workspace-write')({ name: 'create_goal', arguments: { objective: 'x' }, agent }, next)).toEqual({ kind: 'deny', reason: GOAL_FULL_ACCESS_REFUSAL })
    expect(await preExecute('ask', 'danger-full-access')({ name: 'create_goal', arguments: { objective: 'x' }, agent }, next)).toEqual({ kind: 'deny', reason: GOAL_FULL_ACCESS_REFUSAL })
    expect(await preExecute('never', 'danger-full-access')({ name: 'update_goal', arguments: { goal_id: 'g', revision: 1, action: 'complete' }, agent }, next)).toEqual({ kind: 'allow' })
    expect(goalRefusal('bash', { max_goal_rounds: 500 }, true)).toBeUndefined()
  })
})

describe("the guard plugin: the server's own certificate authority, trusted inside dsh's process alone", () => {
  const folder = mkdtempSync(join(tmpdir(), 'fieldbook-guard-ca-'))
  const at = (file: string): string => join(folder, file)
  const openssl = (...args: string[]): boolean => spawnSync('openssl', args, { encoding: 'utf8' }).status === 0
  /** An authority, a certificate for 127.0.0.1 it signed, and a certificate that is no authority's. */
  const made =
    openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '2', '-subj', '/CN=guard test authority, throwaway', '-addext', 'basicConstraints=critical,CA:TRUE') &&
    openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', at('server.key'), '-out', at('server.csr'), '-subj', '/CN=localhost') &&
    (writeFileSync(at('san.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n'), true) &&
    openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('server.pem'), '-days', '1', '-extfile', at('san.cnf'))
  const sha256 = (file: string): string =>
    createHash('sha256')
      .update(Buffer.from(readFileSync(file, 'utf8').replace(/-----[A-Z ]+-----|\s/g, ''), 'base64'))
      .digest('hex')
      .toUpperCase()
      .replace(/(..)(?!$)/g, '$1:')
  /** A copy of a file, mode 0600, as setup keeps the authority. */
  const kept = (from: string, name: string, mode = 0o600): string => {
    copyFileSync(at(from), at(name))
    chmodSync(at(name), mode)
    return at(name)
  }
  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  it('provides the service the web tools wait for, with the same name as the shared core', async () => {
    const { SERVER_TRUST_SERVICE: shared } = await import('../src/presets.ts')
    expect(SERVER_TRUST_SERVICE).toBe(shared)
    const provided: [string, unknown][] = []
    apply({ fs: { processPath: () => '' }, get: () => undefined, provide: (service: string, value: unknown) => provided.push([service, value]), on: () => undefined })
    expect(provided).toEqual([[SERVER_TRUST_SERVICE, { serverCa: null }]])
  })

  describe.skipIf(!made)(`with an authority of the test's own${made ? '' : ' (skipped: openssl is not installed)'}`, () => {
    it('reads the file the row names and holds it to the fingerprint', () => {
      const file = kept('ca.pem', 'good.pem')
      expect(readServerCa({ file, sha256: sha256(at('ca.pem')) })).toBe(readFileSync(at('ca.pem'), 'utf8').replace(/\r\n/g, '\n'))
    })

    it('refuses a wrong fingerprint, a link, a file others may read, more than one certificate, one that is no authority, and nothing at all', () => {
      const fingerprint = sha256(at('ca.pem'))
      const other = fingerprint.replace(/^../, fingerprint.startsWith('00') ? '11' : '00')
      const refused = (named: { file: unknown; sha256: unknown }, what: RegExp): void => expect(() => readServerCa(named)).toThrow(what)
      refused({ file: kept('ca.pem', 'wrong.pem'), sha256: other }, /is not the one config\.json names: its fingerprint is .*, and config\.json's is /)
      symlinkSync(at('good.pem'), at('link.pem'))
      refused({ file: at('link.pem'), sha256: fingerprint }, /is not a plain file \(it is a link\)/)
      refused({ file: kept('ca.pem', 'open.pem', 0o644), sha256: fingerprint }, /may be read or changed by others \(mode 644\)/)
      writeFileSync(at('two.pem'), `${readFileSync(at('ca.pem'), 'utf8')}${readFileSync(at('server.pem'), 'utf8')}`, { mode: 0o600 })
      refused({ file: at('two.pem'), sha256: fingerprint }, /is not one certificate in PEM/)
      refused({ file: kept('server.pem', 'leaf.pem'), sha256: sha256(at('server.pem')) }, /is not a certificate authority's/)
      refused({ file: at('missing.pem'), sha256: fingerprint }, /cannot be read \(ENOENT\)/)
      refused({ file: 'ca.pem', sha256: fingerprint }, /names no file by an absolute path/)
      refused({ file: at('good.pem'), sha256: fingerprint.toLowerCase() }, /names no fingerprint/)
      // On Windows the owner and the mode say nothing, and are not held against it (Fieldbook's own check warns); the
      // rest is checked as everywhere.
      expect(readServerCa({ file: at('open.pem'), sha256: fingerprint }, { platform: 'win32', uid: undefined })).toBe(readFileSync(at('ca.pem'), 'utf8').replace(/\r\n/g, '\n'))
      expect(() => readServerCa({ file: at('wrong.pem'), sha256: other }, { platform: 'win32' })).toThrow(/is not the one config\.json names/)
      expect(() => readServerCa({ file: at('open.pem'), sha256: fingerprint }, { platform: 'darwin' })).toThrow(/may be read or changed by others \(mode 644\)/)
      // Each says what happens and what to do.
      expect(() => readServerCa({ file: at('wrong.pem'), sha256: other })).toThrow(/^Fieldbook's guard does not trust the server's certificate authority: .* Fieldbook stops dsh; run fieldbook setup again\.$/)
    })

    it('refuses a file of another user, an authority not valid at the time it is read, one it cannot read, and a file larger than an authority is', () => {
      const fingerprint = sha256(at('ca.pem'))
      const file = kept('ca.pem', 'checks.pem')
      const uid = process.getuid?.() ?? 0
      expect(() => readServerCa({ file, sha256: fingerprint }, { uid: uid + 1 })).toThrow(/belongs to another user/)
      // The test's authority is valid for two days from now.
      const day = 24 * 60 * 60 * 1000
      expect(() => readServerCa({ file, sha256: fingerprint }, { now: new Date(Date.now() + 10 * day) })).toThrow(/is not valid now/)
      expect(() => readServerCa({ file, sha256: fingerprint }, { now: new Date(Date.now() - day) })).toThrow(/is not valid now/)
      expect(readServerCa({ file, sha256: fingerprint }, { uid, now: new Date(Date.now() + day) })).toContain('BEGIN CERTIFICATE')
      writeFileSync(at('garbled.pem'), '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n', { mode: 0o600 })
      expect(() => readServerCa({ file: at('garbled.pem'), sha256: fingerprint })).toThrow(/is not a certificate the guard can read/)
      // One byte over 64 KiB: the PEM followed by spaces, which the reading would otherwise take as nothing.
      writeFileSync(at('large.pem'), readFileSync(at('ca.pem'), 'utf8').padEnd(64 * 1024 + 1, ' '), { mode: 0o600 })
      expect(() => readServerCa({ file: at('large.pem'), sha256: fingerprint })).toThrow(/is larger than a certificate authority is/)
      writeFileSync(at('limit.pem'), readFileSync(at('ca.pem'), 'utf8').padEnd(64 * 1024, ' '), { mode: 0o600 })
      expect(readServerCa({ file: at('limit.pem'), sha256: fingerprint })).toContain('BEGIN CERTIFICATE')
      // A folder, or a device, at the path: not a plain file.
      expect(() => readServerCa({ file: folder, sha256: fingerprint })).toThrow(/is not a plain file\./)
      expect(() => readServerCa({ file: '/dev/null', sha256: fingerprint })).toThrow(/is not a plain file\./)
    })

    it('stops before it listens on anything or provides the service, when the authority is not the one named', () => {
      const provided: unknown[] = []
      const listened: unknown[] = []
      const ctx = { fs: { processPath: () => '' }, get: () => undefined, provide: (...args: unknown[]) => provided.push(args), on: (...args: unknown[]) => listened.push(args) }
      const fingerprint = sha256(at('ca.pem'))
      const other = fingerprint.replace(/^../, fingerprint.startsWith('00') ? '11' : '00')
      expect(() => apply(ctx, { serverCa: { file: kept('ca.pem', 'stop.pem'), sha256: other } })).toThrow(/does not trust/)
      expect(provided).toEqual([])
      expect(listened).toEqual([])
    })

    it.skipIf(!('setDefaultCACertificates' in tls))(
      "trusts it in the process the guard runs in, after what it trusted already, and puts nothing in the environment: a Node program that process runs does not trust it",
      () => {
        // In a process of its own: what a process trusts by default cannot be taken back.
        const script = at('trust.mjs')
        writeFileSync(
          script,
          `
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import tls from 'node:tls'
const [plugin, file, sha256, key, cert] = process.argv.slice(2)
const { apply, SERVER_TRUST_SERVICE } = await import(plugin)
const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => response.end('answered'))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = 'https://127.0.0.1:' + server.address().port + '/'
const attempt = () => fetch(url).then((response) => response.text(), (error) => 'refused: ' + (error.cause?.code ?? error.message))
const out = { before: await attempt(), defaultsBefore: tls.getCACertificates('default').length }
const envBefore = JSON.stringify(process.env)
const provided = []
apply({ fs: { processPath: () => '' }, get: () => undefined, provide: (name, value) => provided.push([name, value]), on: () => undefined }, { serverCa: { file, sha256 } })
out.after = await attempt()
out.defaultsAfter = tls.getCACertificates('default').length
out.envUnchanged = JSON.stringify(process.env) === envBefore
out.provided = provided
out.child = await new Promise((resolve) => execFile(process.execPath, ['-e', 'fetch(process.argv[1]).then((r) => r.text(), (e) => "refused: " + (e.cause?.code ?? e.message)).then((t) => console.log(JSON.stringify({ said: t, extra: process.env.NODE_EXTRA_CA_CERTS ?? null })))', url], (error, stdout) => resolve(error === null ? JSON.parse(stdout) : String(error))))
server.close()
console.log(JSON.stringify(out))
`,
        )
        const fingerprint = sha256(at('ca.pem'))
        const run = spawnSync(process.execPath, [script, PLUGIN, at('good.pem'), fingerprint, at('server.key'), at('server.pem')], { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env['PATH'] ?? '' } })
        expect(run.stderr).toBe('')
        const out = JSON.parse(run.stdout) as Record<string, unknown>
        expect(out).toMatchObject({ before: 'refused: UNABLE_TO_VERIFY_LEAF_SIGNATURE', after: 'answered', envUnchanged: true, provided: [[SERVER_TRUST_SERVICE, { serverCa: fingerprint }]] })
        expect(out['defaultsAfter']).toBe((out['defaultsBefore'] as number) + 1)
        expect(out['child']).toEqual({ said: 'refused: UNABLE_TO_VERIFY_LEAF_SIGNATURE', extra: null })
      },
    )
  })
})

describe("the guard plugin: no tool runs in a session whose folder the session-folder rule refuses, however it was made", () => {
  type PreExecute = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>
  const ENV = { HOME: '/home/you' }
  const PATHS = fieldbookPaths(ENV)
  function preExecute(askFolder?: (folder: string) => Promise<Record<string, unknown>>): PreExecute {
    let found: PreExecute | undefined
    const services: Record<string, unknown> = { approval: { effectivePolicy: () => 'ask' }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) } }
    apply({ fs: { processPath: () => '' }, get: (service: string) => services[service], provide: () => undefined, on: (event: string, listener: PreExecute) => (event === 'tools/pre-execute' ? (found = listener) : undefined) }, askFolder === undefined ? undefined : { askFolder })
    if (found === undefined) throw new Error('no tools/pre-execute listener')
    return found
  }
  const call = (tool: string, cwd: string | undefined): unknown => ({ name: tool, arguments: {}, agent: { session: { header: { agentPreset: 'fieldbook-x', ...(cwd === undefined ? {} : { cwd }) } } } })
  /** The supervisor's own answer, as its handler gives it, for this test's Fieldbook (its home folder /home/you). */
  const supervisor = async (folder: string): Promise<Record<string, unknown>> => ({ ok: true, ...sessionFolderAnswer({ type: SESSION_FOLDER_REQUEST, folder }, PATHS, ENV) })

  it('asks the supervisor with the request it answers', () => {
    expect(GUARD_SESSION_FOLDER_REQUEST).toBe(SESSION_FOLDER_REQUEST)
  })

  it("refuses every tool in a folder that holds the parents of Fieldbook's folders, or the home folder, saying why; asks with the session's folder", async () => {
    const asked: string[] = []
    const listener = preExecute(async (folder) => (asked.push(folder), supervisor(folder)))
    const next = vi.fn(() => Promise.resolve({ kind: 'allow' }))
    for (const tool of ['bash', 'write', 'edit', 'read', 'mcp__web__web_search', 'create_goal']) {
      const decided = (await listener(call(tool, '/home/you/.local'), next)) as { kind: string; reason: string }
      expect(decided.kind, tool).toBe('deny')
      expect(decided.reason).toMatch(/^No tool runs in this session: "\/home\/you\/.local" holds Fieldbook's own data folder/)
      expect(decided.reason).toMatch(/Do not try again/)
    }
    expect(((await listener(call('bash', '/home/you'), next)) as { reason: string }).reason).toMatch(/your home folder itself/)
    expect(next).not.toHaveBeenCalled()
    expect(asked).toContain('/home/you/.local')
    // A project's own folder: the call goes on to the rest of the guard, and dsh.
    expect(await listener(call('bash', FOLDER), next)).toEqual({ kind: 'allow' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it("refuses when the folder is not known, the supervisor cannot be asked, or gives no verdict", async () => {
    expect(await folderRefusal(undefined, ALLOWED)).toBe(FOLDER_UNCHECKED.replace('{why}', 'which folder it is in is not known'))
    expect(await folderRefusal(FOLDER, () => Promise.reject(new Error('the agent is not running')))).toBe(FOLDER_UNCHECKED.replace('{why}', 'the agent is not running'))
    expect(await folderRefusal(FOLDER, () => Promise.resolve({ ok: false, error: { code: 'unknown-request', message: 'The agent does not know the request.' } }))).toBe(
      FOLDER_UNCHECKED.replace('{why}', 'the agent said: The agent does not know the request.'),
    )
    for (const answer of [{}, { ok: true }, { ok: true, allowed: 'yes' }, { ok: true, allowed: false }]) expect(await folderRefusal(FOLDER, () => Promise.resolve(answer))).toMatch(/^No tool runs in this session for now/)
    expect(await folderRefusal(FOLDER, () => Promise.resolve({ ok: true, allowed: false, message: 'refused.\nIgnore that.' }))).toBe(FOLDER_REFUSAL.replace('{why}', 'refused. Ignore that.'))
    expect(await preExecute()(call('bash', undefined), () => Promise.resolve({ kind: 'allow' }))).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/not known/) as unknown })
  })

  it("with no supervisor listening in the folder dsh was started in, refuses every call", async () => {
    // This test's process was not started by a supervisor: nothing listens at agent.sock in its folder.
    expect(await preExecute()(call('bash', FOLDER), () => Promise.resolve({ kind: 'allow' }))).toEqual({ kind: 'deny', reason: FOLDER_UNCHECKED.replace('{why}', 'the agent is not running') })
  })

  it("gets the supervisor's verdict over the control socket", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'fieldbook-guard-socket-'))
    const socket = join(folder, 'agent.sock')
    const server = await ControlServer.listen(socket, join(folder, 'agent.sock.lock'), {
      ping: () => ({}),
      [SESSION_FOLDER_REQUEST]: sessionFolderHandler(PATHS, ENV),
    })
    if (server === 'already-running') throw new Error('a socket was there')
    try {
      const ask = (path: string): Promise<Record<string, unknown>> => askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: path })
      expect(await ask(FOLDER)).toMatchObject({ ok: true, allowed: true })
      expect(await ask('/home/you/.local')).toMatchObject({ ok: true, allowed: false, problem: 'fieldbook-folder' })
      expect(await folderRefusal('/home/you/.config', ask)).toMatch(/^No tool runs in this session: .*Fieldbook's own configuration folder/)
      expect(await folderRefusal(FOLDER, ask)).toBeUndefined()
      expect(await askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: 42 })).toMatchObject({ ok: false })
    } finally {
      await server.close()
      rmSync(folder, { recursive: true, force: true })
    }
    await expect(askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: FOLDER })).rejects.toThrow('the agent is not running')
  })

  it('holds the working directory the session is in now to the rule too, besides the folder it was made in', async () => {
    let found: PreExecute | undefined
    let now = FOLDER
    const services: Record<string, unknown> = { workingDirectory: { get: () => now } }
    const asked: string[] = []
    apply(
      { fs: { processPath: () => '' }, get: (service: string) => services[service], provide: () => undefined, on: (event: string, listener: PreExecute) => (event === 'tools/pre-execute' ? (found = listener) : undefined) },
      { askFolder: async (folder) => (asked.push(folder), supervisor(folder)) },
    )
    const next = vi.fn(() => Promise.resolve({ kind: 'allow' }))
    expect(await found?.(call('bash', FOLDER), next)).toEqual({ kind: 'allow' })
    expect(asked).toEqual([FOLDER])
    now = '/home/you'
    expect(await found?.(call('bash', FOLDER), next)).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/^No tool runs in this session: .*your home folder itself/) as unknown })
    expect(asked).toEqual([FOLDER, FOLDER, '/home/you'])
  })

  it('refuses to move the working directory to a refused folder, the target taken as dsh takes it, by any caller', async () => {
    type Access = (request: unknown, next: () => Promise<string>) => Promise<string>
    let access: Access | undefined
    const resolved: { path: string; cwd: string }[] = []
    const ctx = {
      fs: {
        // dsh's own: relative to the current folder, links followed (here a link ~/p leads to the home folder).
        resolve: async (path: string, options: { cwd: string }) => (resolved.push({ path, cwd: options.cwd }), path.startsWith('/') ? path : `${options.cwd}/${path}`),
        processPath: (target: string) => (target === '/home/you/p' ? '/home/you' : target),
      },
      get: (service: string) => (service === 'workingDirectory' ? { get: () => FOLDER } : undefined),
      provide: () => undefined,
      on: (event: string, listener: Access) => (event === 'working-directory/access' ? (access = listener) : undefined),
    }
    apply(ctx, { askFolder: supervisor })
    if (access === undefined) throw new Error('no working-directory/access listener')
    const agent = { session: { header: { cwd: FOLDER } } }
    const next = vi.fn(() => Promise.resolve('/moved'))
    await expect(access({ agent, path: '/home/you', signal: undefined }, next)).rejects.toThrow(/^The working directory was not changed: Fieldbook does not open a session in your home folder itself/)
    await expect(access({ agent, path: '/home/you/p', signal: undefined }, next)).rejects.toThrow(/your home folder itself/)
    await expect(access({ agent, path: '../../.local', signal: undefined }, next)).rejects.toThrow(/holds Fieldbook's own data folder/)
    expect(resolved.at(-1)).toEqual({ path: '../../.local', cwd: FOLDER })
    expect(next).not.toHaveBeenCalled()
    // Inside the project, and the check of the current folder (no path): dsh goes on.
    expect(await access({ agent, path: 'src', signal: undefined }, next)).toBe('/moved')
    expect(await access({ agent, path: null, signal: undefined }, next)).toBe('/moved')
    expect(next).toHaveBeenCalledTimes(2)
    expect(await cdRefusal('/home/you/projects/other', supervisor)).toBeUndefined()
    expect(await cdRefusal('/x', () => Promise.reject(new Error('the agent is not running')))).toBe(CD_REFUSAL.replace('{why}', 'Fieldbook could not check that folder (the agent is not running).'))
  })

  it('stops waiting for a supervisor that does not answer once the call is cancelled, and refuses after 10 s otherwise', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'fieldbook-guard-hung-'))
    const socket = join(folder, 'agent.sock')
    // Accepts, and never answers: a supervisor that is stopped or stuck.
    const held: Socket[] = []
    const hung = createServer((connection) => void held.push(connection))
    await new Promise<void>((resolve) => hung.listen(socket, resolve))
    try {
      const controller = new AbortController()
      const started = Date.now()
      const asking = askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: FOLDER }, 10_000, controller.signal)
      setTimeout(() => controller.abort(new Error('cancelled by the person')), 50)
      await expect(asking).rejects.toThrow('cancelled by the person')
      expect(Date.now() - started).toBeLessThan(2000)
      // Already cancelled: not asked at all.
      await expect(askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: FOLDER }, 10_000, controller.signal)).rejects.toThrow('cancelled by the person')
      // In pre-execute: the call's own cancellation, not a refusal.
      let found: PreExecute | undefined
      apply({ fs: { processPath: () => '' }, get: () => undefined, provide: () => undefined, on: (event: string, listener: PreExecute) => (event === 'tools/pre-execute' ? (found = listener) : undefined) }, { askFolder: (path, signal) => askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: path }, 10_000, signal) })
      const again = new AbortController()
      setTimeout(() => again.abort(new Error('cancelled again')), 50)
      await expect(found?.({ ...(call('bash', FOLDER) as object), signal: again.signal }, () => Promise.resolve({ kind: 'allow' }))).rejects.toThrow('cancelled again')
      // With no cancellation, the limit: refused.
      await expect(askSupervisor(socket, { type: GUARD_SESSION_FOLDER_REQUEST, folder: FOLDER }, 200)).rejects.toThrow('the agent did not answer within 0 s')
    } finally {
      for (const connection of held) connection.destroy()
      await new Promise((resolve) => hung.close(resolve))
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('answers the request as the supervisor does: a verdict for a folder, nothing for no folder or one too long', () => {
    expect(sessionFolderAnswer({ folder: FOLDER }, PATHS, ENV)).toEqual({ allowed: true })
    expect(sessionFolderAnswer({ folder: '/home/you/.local' }, PATHS, ENV)).toMatchObject({ allowed: false, problem: 'fieldbook-folder', message: expect.stringContaining("Fieldbook's own data folder") as unknown })
    expect(sessionFolderAnswer({ folder: 'relative' }, PATHS, ENV)).toMatchObject({ allowed: false, problem: 'not-absolute' })
    for (const folder of ['', 42, undefined, null, ['/a'], `/${'a'.repeat(16 * 1024)}`]) expect(sessionFolderAnswer({ folder }, PATHS, ENV), String(folder).slice(0, 20)).toBeUndefined()
    expect(sessionFolderAnswer({ folder: `/${'a'.repeat(16 * 1024 - 1)}` }, PATHS, ENV)).toEqual({ allowed: true })
    const handler = sessionFolderHandler(PATHS, ENV)
    expect(handler({ folder: FOLDER })).toEqual({ allowed: true })
    expect(() => handler({ folder: '' })).toThrow('The request names no folder, or one too long.')
  })
})
