// The privacy panel's lines (PLAN §4.10): each from what config.json, install.json and the lockdown check say, a
// public server address and plain HTTP in amber, and a check that failed or could not run said in every line it
// covers, never an "off" left from before.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, fieldbookPaths } from '@fieldbook/shared'
import type { AccessRecord, FieldbookConfig, InstallRecord } from '@fieldbook/shared'
import { describe, expect, it } from 'vitest'
import { addressReach, offersForget, privacyLines, privacyView, runPrivacyCheck, windowsGrantOf } from '../../src/host/privacy.ts'
import type { PrivacyFacts } from '../../src/host/privacy.ts'

const INSTALL: InstallRecord = { version: 1, node: { path: '/n', version: '24.22.3' }, dsh: { root: '/d', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g' }, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [] } }

function config(url: string, options: Partial<FieldbookConfig['options']> = {}, caSha256?: string): FieldbookConfig {
  const base = defaultConfig(url)
  return { ...base, server: caSha256 === undefined ? base.server : { ...base.server, caSha256 }, options: { ...base.options, ...options } }
}

function facts(extra: Partial<PrivacyFacts> = {}): PrivacyFacts {
  return {
    config: config('https://your-server.local:8443', {}, 'AB:CD'),
    configProblem: undefined,
    install: INSTALL,
    installedAt: Date.UTC(2026, 11, 3),
    paths: fieldbookPaths({ FIELDBOOK_HOME: '/home/you/fb' }),
    address: { kind: 'private', why: 'your network' },
    check: { state: 'passed', findings: [] },
    webFolders: 0,
    webHere: false,
    fullAccessOffered: false,
    vscodeProxy: undefined,
    platform: 'linux',
    ...extra,
  }
}

const line = (all: ReturnType<typeof privacyLines>, id: string) => all.find((each) => each.id === id)

describe('the privacy panel', () => {
  it('reports each line from the configuration and a check that passed', () => {
    const lines = privacyLines(facts())
    expect(lines.map((each) => [each.label, each.value, each.tone])).toEqual([
      ['The model', 'your-server.local (your network) · HTTPS', 'plain'],
      ['Web search', 'off', 'plain'],
      ['Agent commands', "ask before each new site · cannot read Fieldbook's token or reach your desktop session", 'plain'],
      ["The agent's tools", 'can read any file you can, and change files in this folder', 'plain'],
      ['Reports to DeepSeek', 'off', 'plain'],
      ['Session upload to DeepSeek', 'off', 'plain'],
      ['Other model providers', 'none', 'plain'],
      ['This extension', 'talks only to your server and to the agent on this computer', 'plain'],
    ])
    expect(line(lines, 'reports')?.detail).toMatch(/^Checked: /)
    expect(line(lines, 'extension')?.detail).toBe('Installing and updating also download from nodejs.org and registry.npmjs.org.')
  })

  it('names plain HTTP, with what it means and how to switch, and a public address in amber', () => {
    const plain = line(privacyLines(facts({ config: config('http://your-server.local:8080') })), 'model')
    expect(plain).toMatchObject({ value: 'your-server.local (your network) · plain HTTP', tone: 'warning' })
    expect(plain?.detail).toMatch(/unencrypted.*To switch to HTTPS, run fieldbook setup in a terminal/)
    const outside = line(privacyLines(facts({ address: { kind: 'public', addresses: ['203.0.114.7'] } })), 'model')
    expect(outside).toMatchObject({ value: 'your-server.local (not a private address: 203.0.114.7) · HTTPS', tone: 'warning' })
    expect(outside?.detail).toContain("The server's address is on the internet, not your own network")
  })

  it('says web search, where its queries go, and the network setting actually chosen, with the sandbox as it is', () => {
    const web = line(privacyLines(facts({ config: config('https://s.local', { webSearch: true }), webFolders: 2, webHere: true })), 'web')
    expect(web).toMatchObject({ value: 'on for 2 folders (this one among them) · through your Outcrop server, to the search engines', tone: 'warning' })
    expect(line(privacyLines(facts({ config: config('https://s.local'), webFolders: 1 })), 'web')?.value).toBe("on for 1 folder (not this one), and off in Fieldbook's agent: no session gets the web tools")
    const commands = (options: Partial<FieldbookConfig['options']>, install: InstallRecord = INSTALL) => line(privacyLines(facts({ config: config('https://s.local', options), install })), 'commands')
    expect(commands({ commandsNetwork: 'every-site' })).toMatchObject({ value: expect.stringMatching(/^reach every site on the internet without asking/), tone: 'warning' })
    expect(commands({ commandsNetwork: 'ask' })?.value).toMatch(/^no network · /)
    expect(commands({ commandsNetwork: 'allow' })).toMatchObject({ value: "can use the network, and reach your desktop session · cannot read Fieldbook's token or reach your desktop session", tone: 'warning' })
    expect(commands({ commandsNetwork: 'ask' })?.detail).toContain('As setup found the sandbox on 2026-12-03.')
    // A setting the script failed with, and no fallback: dsh's own sandbox, said as no sandbox of Fieldbook's.
    expect(commands({ commandsNetwork: 'ask' }, { ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: { ask: 'bwrap: no' } } })).toMatchObject({ value: "can use the network, reach your desktop session and read Fieldbook's token", tone: 'warning' })
    // A proxy setting this sandbox cannot give falls back to no network, as the agent does.
    expect(commands({ commandsNetwork: 'per-site' }, { ...INSTALL, sandbox: { bwrap: '/usr/bin/bwrap', extraSockets: [], unusable: { 'per-site': 'old bwrap' } } })?.value).toMatch(/^no network · /)
    const none = commands({ commandsNetwork: 'per-site' }, { ...INSTALL, sandbox: null, sandboxProblem: { kind: 'apparmor', message: 'AppArmor stops bwrap' } })
    expect(none).toMatchObject({ value: "can use the network, reach your desktop session and read Fieldbook's token", tone: 'warning' })
    expect(none?.detail).toContain('(AppArmor stops bwrap)')
  })

  it("says on macOS what its sandbox keeps commands from, with Fieldbook's profile or without it", () => {
    const MAC: InstallRecord = { ...INSTALL, sandbox: { seatbelt: '/usr/bin/sandbox-exec' } }
    const commands = (options: Partial<FieldbookConfig['options']>, install: InstallRecord = MAC) => line(privacyLines(facts({ config: config('https://s.local', options), install, platform: 'darwin', paths: fieldbookPaths({ FIELDBOOK_HOME: '/Users/you/fb' }) })), 'commands')
    const hidden = "cannot read Fieldbook's token or reach other programs (macOS sandbox)"
    expect(commands({ commandsNetwork: 'per-site' })).toMatchObject({ value: `ask before each new site · ${hidden}`, tone: 'plain' })
    expect(commands({ commandsNetwork: 'ask' })).toMatchObject({ value: `ask before using the network · ${hidden}`, tone: 'plain' })
    expect(commands({ commandsNetwork: 'allow' })).toMatchObject({ value: `can use the network · ${hidden}`, tone: 'warning' })
    expect(commands({ commandsNetwork: 'every-site' })).toMatchObject({ value: `reach every site on the internet without asking · ${hidden}`, tone: 'warning' })
    expect(commands({ commandsNetwork: 'per-site' }, { ...MAC, sandbox: { seatbelt: '/usr/bin/sandbox-exec', unusable: { 'per-site': 'x' } } })?.value).toBe(`ask before using the network · ${hidden}`)
    const none = commands({ commandsNetwork: 'ask' }, { ...MAC, sandbox: null, sandboxProblem: { kind: 'refused', message: 'no sandbox-exec' } })
    expect(none).toMatchObject({ value: "can use the network, reach other programs on this Mac and read Fieldbook's token", tone: 'warning' })
    expect(none?.detail).toContain("macOS's sandbox did not hold Fieldbook's profile here (no sandbox-exec)")
    for (const each of [commands({ commandsNetwork: 'allow' }), none]) expect(each?.value).not.toMatch(/desktop session/)
    // Local servers: only "Allowed" reaches them, and the other settings say so.
    for (const network of ['ask', 'per-site', 'every-site'] as const) expect(commands({ commandsNetwork: network })?.detail).toContain('They cannot reach servers on this Mac either')
    expect(commands({ commandsNetwork: 'allow' })?.detail).not.toContain('cannot reach servers')
  })

  it("says on Windows that commands run as the sandbox's account, off the network but for the proxy, or that the sandbox is not set up", () => {
    const WIN: InstallRecord = { ...INSTALL, node: { path: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3\\node.exe', version: '24.22.3' }, sandbox: { windowsRunner: 'C:\\r.mjs', koffi: 'C:\\k', groupSid: 'S-1-5-21-1-2-3-1001' } }
    const paths = fieldbookPaths({ LOCALAPPDATA: 'C:\\Users\\you\\AppData\\Local', USERPROFILE: 'C:\\Users\\you' }, { platform: 'win32' })
    const commands = (options: Partial<FieldbookConfig['options']>, install: InstallRecord = WIN) => line(privacyLines(facts({ config: config('https://s.local', options), install, platform: 'win32', paths })), 'commands')
    const who = "run as fieldbook-sandbox, an account of their own, at Low integrity: they cannot read your profile, Fieldbook's token among it"
    expect(commands({ commandsNetwork: 'per-site' })).toMatchObject({ value: `ask before each new site · ${who}`, tone: 'plain' })
    expect(commands({ commandsNetwork: 'per-site' })?.detail).toContain("Windows' filters keep that account off the network but for Fieldbook's proxy")
    expect(commands({ commandsNetwork: 'ask' })).toMatchObject({ value: `no network · ${who}`, tone: 'plain' })
    expect(commands({ commandsNetwork: 'every-site' })).toMatchObject({ value: `reach every site on the internet without asking · ${who}`, tone: 'warning' })
    expect(commands({ commandsNetwork: 'allow' })).toMatchObject({ value: `can use the network · ${who}`, tone: 'warning' })
    // What stays in each folder a session runs in, and how it is taken back.
    expect(commands({ commandsNetwork: 'ask' })?.detail).toContain('forgetting the folder, takes it back')
    const none = commands({ commandsNetwork: 'per-site' }, { ...WIN, sandbox: null, sandboxProblem: { kind: 'refused', message: 'you said no to setting up the sandbox now' } })
    expect(none).toMatchObject({ value: "can use the network, and read every file you can, Fieldbook's token among them", tone: 'warning' })
    expect(none?.detail).toContain('(you said no to setting up the sandbox now)')
    expect(none?.detail).toContain('Windows asks an administrator once')
    for (const each of [commands({ commandsNetwork: 'allow' }), none]) expect(each?.value).not.toMatch(/desktop session/)
  })

  it('offers "Forget this folder" on Windows with its sandbox and a folder open, and nowhere else', () => {
    const WIN: InstallRecord = { ...INSTALL, sandbox: { windowsRunner: 'C:\\r.mjs', koffi: 'C:\\k', groupSid: 'S-1-5-21-1-2-3-1001' } }
    expect(offersForget(facts({ install: WIN, platform: 'win32' }), 'C:\\p')).toBe(true)
    expect(offersForget(facts({ install: WIN, platform: 'win32' }), undefined)).toBe(false)
    expect(offersForget(facts({ install: { ...WIN, sandbox: null }, platform: 'win32' }), 'C:\\p')).toBe(false)
    expect(offersForget(facts({ platform: 'linux' }), '/p')).toBe(false)
    expect(privacyView(facts({ install: WIN, platform: 'win32' }), 1, false, { folder: 'C:\\p', working: false, grant: 'covers' }).forget).toEqual({ folder: 'C:\\p', working: false, grant: 'covers' })
    expect(privacyView(facts(), 1, false).forget).toBeUndefined()
  })

  it("reads from the record of the folders' permissions whether the sandbox may write in the open folder", () => {
    const project = (folder: string, real = folder) => ({ folder, real }) as unknown as AccessRecord['projects'][number]
    const record = (...projects: AccessRecord['projects']): AccessRecord => ({ v: 1, projects, reads: [] })
    expect(windowsGrantOf(record(project('C:\\Users\\you\\work')), ['c:\\users\\YOU\\work\\app'])).toEqual({ kind: 'covers', through: 'C:\\Users\\you\\work' })
    expect(windowsGrantOf(record(project('C:\\Users\\you\\work\\')), ['C:\\Users\\you\\work'])).toMatchObject({ kind: 'covers' })
    // The open folder by a short name; the record by Windows' long one.
    expect(windowsGrantOf(record(project('C:\\Users\\you\\A long name')), ['C:\\Users\\you\\ALONGN~1', 'C:\\Users\\you\\A long name'])).toMatchObject({ kind: 'covers' })
    expect(windowsGrantOf(record(project('C:\\Users\\you\\work\\app'), project('C:\\Users\\you\\work\\lib')), ['C:\\Users\\you\\work'])).toEqual({ kind: 'inside', count: 2 })
    expect(windowsGrantOf(record(project('C:\\Users\\you\\workshop')), ['C:\\Users\\you\\work'])).toEqual({ kind: 'none' })
    expect(windowsGrantOf(record(), ['C:\\p'])).toEqual({ kind: 'none' })
  })

  it('says, in every line the check covers, that a check that failed does not vouch for it, and what it found', () => {
    const failed = facts({ check: { state: 'failed', findings: [{ code: 'row-enabled', row: 'session-telemetry-otel', message: 'session-telemetry-otel is on.' }] } })
    const lines = privacyLines(failed)
    expect(line(lines, 'upload')).toMatchObject({ value: 'not as Fieldbook set it', detail: 'session-telemetry-otel is on.', tone: 'error' })
    expect(line(lines, 'reports')).toMatchObject({ value: 'not confirmed', tone: 'error' })
    expect(line(lines, 'providers')).toMatchObject({ value: 'not confirmed', tone: 'error' })
    expect(privacyView(failed, 5, false)).toMatchObject({ check: 'failed', findings: ['session-telemetry-otel is on.'], checkedAt: 5 })
    const other = privacyLines(facts({ check: { state: 'failed', findings: [{ code: 'provider-not-only-outcrop', row: 'llm-pi-ai', message: 'Another provider: openai.' }] } }))
    expect(line(other, 'providers')).toMatchObject({ value: 'not as Fieldbook set it', detail: 'Another provider: openai.' })
    const notRun = privacyLines(facts({ check: { state: 'not-run', why: 'DeepSeek Harness is not installed for Fieldbook yet.' } }))
    for (const id of ['reports', 'upload', 'providers']) expect(line(notRun, id)).toMatchObject({ value: 'not confirmed', detail: 'The privacy check could not run: DeepSeek Harness is not installed for Fieldbook yet.', tone: 'error' })
  })

  it('says when Fieldbook is not set up, and Full access and VS Code\'s proxy where they are so', () => {
    const lines = privacyLines(facts({ config: undefined, install: undefined, address: undefined, check: { state: 'not-run', why: 'not set up' }, fullAccessOffered: true, vscodeProxy: 'http://proxy.example:3128' }))
    expect(line(lines, 'model')).toMatchObject({ value: 'not configured', tone: 'error' })
    expect(line(lines, 'commands')).toMatchObject({ value: 'not configured', tone: 'error' })
    expect(line(lines, 'tools')?.tone).toBe('warning')
    expect(line(lines, 'extension')?.detail).toContain('VS Code is set to use a proxy (http://proxy.example:3128); Fieldbook does not use it for your server.')
  })

  it('tells where the server\'s name leads: a private address, this computer, the internet, or a .local name', async () => {
    expect(await addressReach('192.168.1.20')).toEqual({ kind: 'private', why: 'your network' })
    expect(await addressReach('127.0.0.1')).toEqual({ kind: 'this-computer' })
    expect(await addressReach('[fd00::5]')).toEqual({ kind: 'private', why: 'your network' })
    expect(await addressReach('8.8.4.4')).toEqual({ kind: 'public', addresses: ['8.8.4.4'] })
    expect(await addressReach('ai.example', async () => ['10.0.0.2', '93.184.216.34'])).toEqual({ kind: 'public', addresses: ['93.184.216.34'] })
    expect(await addressReach('ai-server.local', async () => [])).toEqual({ kind: 'private', why: 'a .local name, on your network' })
    expect(await addressReach('ai.example', async () => Promise.reject(new Error('no')))).toEqual({ kind: 'unknown', why: 'its name could not be looked up here' })
    // A link-local, metadata or documentation address is no network of the person's: said, and in amber.
    expect(await addressReach('169.254.169.254')).toEqual({ kind: 'unknown', why: "it leads to a link-local address (where clouds' metadata services answer): 169.254.169.254" })
    expect(await addressReach('ai.example', async () => ['192.0.2.7'])).toMatchObject({ kind: 'unknown' })
    expect(line(privacyLines(facts({ address: { kind: 'unknown', why: 'it leads to a reserved address: 240.0.0.1' } })), 'model')?.tone).toBe('warning')
  })

  it('says the check could not run where Fieldbook is not installed, and starts nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fieldbook-privacy-'))
    try {
      const check = await runPrivacyCheck(fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') }), {})
      expect(check).toEqual({ state: 'not-run', why: 'DeepSeek Harness is not installed for Fieldbook yet. Run fieldbook setup.' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
