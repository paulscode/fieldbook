import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { fieldbookPaths } from '@fieldbook/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  apparmorCommands,
  apparmorParser,
  apparmorProfile,
  apparmorRestrictsNamespaces,
  canAsk,
  checkSandbox,
  describeSandbox,
  dshBwrapArguments,
  findBwrap,
  vanishedSocket,
  sandboxRecordOf,
  socketsToKeep,
  systemBwrap,
} from '../src/sandbox.ts'
import type { SandboxFinding } from '../src/sandbox.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-sandbox-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const WORKS: SandboxFinding = { kind: 'works', bwrap: '/usr/bin/bwrap', version: '0.9.0', extraSockets: ['/var/lib/x/socket'], socketsComplete: true, unusable: {}, detail: undefined }

/** A stand-in for bwrap: a script that answers --version and otherwise runs `onRun` (sh) with bwrap's arguments. */
function fakeBwrap(onRun: string): string {
  const file = join(root, 'bwrap')
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'bubblewrap 0.4.0'; exit 0; fi\n${onRun}\n`)
  chmodSync(file, 0o755)
  return file
}

describe('the sockets kept in install.json after a search', () => {
  it("are what a whole search found; what one that ran out of time found, with the list before; and, for setup, never fewer than before", () => {
    const before = ['/var/lib/a/socket', '/srv/b.sock']
    expect(socketsToKeep(before, { sockets: ['/srv/b.sock', '/mnt/c.sock'], complete: true })).toEqual(['/mnt/c.sock', '/srv/b.sock'])
    expect(socketsToKeep(before, { sockets: ['/mnt/c.sock'], complete: false })).toEqual(['/mnt/c.sock', '/srv/b.sock', '/var/lib/a/socket'])
    expect(socketsToKeep(before, { sockets: ['/srv/b.sock'], complete: true }, { keep: true })).toEqual(['/srv/b.sock', '/var/lib/a/socket'])
  })
})

describe('a failed try of the sandbox script', () => {
  it('says nothing of the setting only where the socket bwrap names went meanwhile', () => {
    const gone = (): boolean => false
    const there = (): boolean => true
    // Went: not there now, or bwrap could not find it.
    expect(vanishedSocket("bwrap: Can't bind mount /oldroot/dev/null on /newroot/srv/app/x.sock: Operation not permitted", ['/srv/app/x.sock'], '/home/you', gone)).toBe(true)
    expect(vanishedSocket("bwrap: Can't create file at /home/you/.ssh/cm-x: No such file or directory", [], '/home/you', there)).toBe(true)
    expect(vanishedSocket("bwrap: Can't mkdir parents for /home/you/.ssh/cm/abc: No such file", [], '/home/you', there)).toBe(true)
    expect(vanishedSocket("bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/you/.ssh/cm-y: Operation not permitted", [], '/home/you', gone)).toBe(true)
    expect(vanishedSocket("bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/you/.ssh/cm-y: Operation not permitted", [], '/home/you', there)).toBe(false)
    // Still there, failing again: bubblewrap 0.4, which cannot mount a file over a socket. It counts.
    expect(vanishedSocket("bwrap: Can't bind mount /oldroot/dev/null on /newroot/srv/app/x.sock: Not a directory", ['/srv/app/x.sock'], '/home/you', there)).toBe(false)
    // Another failure, naming no socket it hides.
    expect(vanishedSocket('bwrap: No permissions to create new namespace', ['/srv/app/x.sock'], '/home/you', gone)).toBe(false)
    expect(vanishedSocket("bwrap: Can't find source path /usr/lib/x: No such file or directory", ['/srv/app/x.sock'], '/home/you', gone)).toBe(false)
  })
})

describe('which bwrap is used', () => {
  it("is the system's only: never one that PATH names, nor one that anyone but root may change", () => {
    const own = fakeBwrap('exit 0')
    // A bwrap of the person's, first on PATH: not taken.
    const found = findBwrap({ PATH: `${root}:/usr/bin:/bin` })
    expect(found).not.toBe(own)
    if (found !== undefined) expect(found.startsWith(root)).toBe(false)
    // Owned by the person, it is not the system's; owned by "root" (the person, here), in a folder only they may write, it is.
    expect(systemBwrap(own)).toBe(false)
    chmodSync(root, 0o755)
    expect(systemBwrap(own, { rootUid: process.getuid?.() ?? 0 })).toBe(true)
    chmodSync(own, 0o775)
    expect(systemBwrap(own, { rootUid: process.getuid?.() ?? 0 })).toBe(false)
    chmodSync(own, 0o755)
    chmodSync(root, 0o777)
    expect(systemBwrap(own, { rootUid: process.getuid?.() ?? 0 })).toBe(false)
    chmodSync(root, 0o700)
  })
})

describe('the arguments the sandbox is tried with', () => {
  it("are dsh's own for workspace-write, as dsh 0.2.2-rc.5 builds them", () => {
    expect(dshBwrapArguments('/p')).toEqual(['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', '/p', '/p'])
  })
})

describe('checkSandbox', () => {
  const paths = (): ReturnType<typeof fieldbookPaths> => fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fb') })
  const env = (): NodeJS.ProcessEnv => ({ HOME: join(root, 'home'), PATH: '/usr/bin:/bin' })

  it('says bwrap is missing when there is none', async () => {
    expect(await checkSandbox({ paths: paths(), env: env(), bwrap: null })).toMatchObject({ kind: 'bwrap-missing', bwrap: undefined })
  })

  it("says why bwrap cannot make its sandbox, in bwrap's own words, and whether AppArmor is why", async () => {
    const bwrap = fakeBwrap("echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1")
    const found = await checkSandbox({ paths: paths(), env: env(), bwrap })
    expect(found).toMatchObject({ kind: apparmorRestrictsNamespaces() ? 'apparmor' : 'refused', bwrap, version: '0.4.0', detail: 'bwrap: setting up uid map: Permission denied' })
  })

  it('runs the script the patch would carry, in both settings, and records the one that fails (bubblewrap 0.4 and "allow")', async () => {
    mkdirSync(join(root, 'home'))
    // Like bubblewrap 0.4: anything with the network kept works; with it, a file mounted over a socket does not.
    const bwrap = fakeBwrap(`case " $* " in *" --unshare-net "*) exit 0 ;; esac\necho "bwrap: Can't create file at /run/x.sock: No such file or directory" >&2\nexit 1`)
    const found = await checkSandbox({ paths: paths(), env: env(), bwrap, socketTimeMs: 2000 })
    expect(found.kind).toBe('works')
    // This stand-in runs no command, so the proxy's try hears nothing back through it: those settings fail too, and
    // say so (the real proxy is tried under the real bwrap in the integration tests).
    const unheard = "the command in the sandbox could not reach Fieldbook's proxy (exit code 0)"
    expect(found.unusable).toEqual({ allow: "bwrap: Can't create file at /run/x.sock: No such file or directory", 'per-site': unheard, 'every-site': unheard })
    expect(canAsk(found)).toBe(true)
    expect(sandboxRecordOf(found, 'x')).toEqual({ sandbox: { bwrap, extraSockets: found.extraSockets, unusable: found.unusable }, sandboxProblem: undefined })
  })

  it('records a setting where a command could append to the hard-linked file the plan keeps read-only', async () => {
    mkdirSync(join(root, 'home'))
    // A stand-in that runs the command with no mounts at all: the file the try's plan names stays writable.
    const bwrap = fakeBwrap('while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"')
    const found = await checkSandbox({ paths: paths(), env: env(), bwrap, socketTimeMs: 2000 })
    const wrote = 'a command in the sandbox could change a file that is also somewhere else (a hard link): the read-only mount did not hold'
    expect(found.unusable).toMatchObject({ ask: wrote, allow: wrote })
    expect(found.kind).toBe('script')
  })

  it('tries the script with many sockets found, as the agent runs it: the list in a file, not written into the script', async () => {
    mkdirSync(join(root, 'home'))
    // 1,500 sockets in a folder of their own, each in a folder below it: written into the script, they made it, one
    // argument of /bin/sh, longer than the kernel takes (E2BIG), and every setting failed. Not under /tmp, where the
    // search never looks (CI's temporary folder is there): in node_modules/.cache of this repository.
    const cache = fileURLToPath(new URL('../../../node_modules/.cache/', import.meta.url))
    mkdirSync(cache, { recursive: true })
    const folder = mkdtempSync(join(cache, 'fbs-'))
    const servers: Server[] = []
    try {
      for (let i = 0; i < 1500; i += 1) {
        mkdirSync(join(folder, `s${String(i).padStart(6, '0')}`))
        const listening = createServer()
        servers.push(listening)
        await new Promise<void>((resolve) => listening.listen(join(folder, `s${String(i).padStart(6, '0')}`, 's'), resolve))
      }
      const bwrap = fakeBwrap('exit 0')
      const found = await checkSandbox({ paths: paths(), env: env(), bwrap, socketTimeMs: 10_000, socketRoots: [folder] })
      expect(found.extraSockets).toHaveLength(1500)
      expect(found.kind).toBe('works')
      expect(found.unusable.ask).toBeUndefined()
      expect(found.unusable.allow).toBeUndefined()
    } finally {
      await Promise.all(servers.map((listening) => new Promise((resolve) => listening.close(resolve))))
      rmSync(folder, { recursive: true, force: true })
    }
  }, 60_000)

  it('says the script is not usable when it fails in both settings', async () => {
    mkdirSync(join(root, 'home'))
    const bwrap = fakeBwrap(`case " $* " in *" --tmpfs /run "*) echo 'bwrap: no' >&2; exit 1 ;; esac\nexit 0`)
    const found = await checkSandbox({ paths: paths(), env: env(), bwrap, socketTimeMs: 2000 })
    expect(found).toMatchObject({ kind: 'script', unusable: { ask: 'bwrap: no', allow: 'bwrap: no', 'per-site': 'bwrap: no', 'every-site': 'bwrap: no' } })
    expect(canAsk(found)).toBe(false)
    expect(sandboxRecordOf(found, 'what was found')).toEqual({ sandbox: null, sandboxProblem: { kind: 'script', message: 'what was found' } })
  })
})

describe('what a finding means, in words', () => {
  it('says the sandbox works, and what "Allowed" would lose where bubblewrap cannot run its script', () => {
    expect(describeSandbox(WORKS, undefined)).toEqual({
      ok: true,
      headline: "The sandbox works (bubblewrap 0.9.0): commands the agent runs write only in the project folder, cannot see Fieldbook's files or your desktop session, and have no network of their own: only what \"Commands and the network\" gives them.",
      lines: [],
    })
    const noProxy = describeSandbox({ ...WORKS, unusable: { 'per-site': 'bwrap: y', 'every-site': 'bwrap: y' } }, undefined)
    expect(noProxy.lines).toEqual(['This computer\'s sandbox cannot give commands Fieldbook\'s proxy (bwrap: y), so "Commands and the network" is "Off" here: a command that needs the network asks to run outside the sandbox.'])
    const old = describeSandbox({ ...WORKS, version: '0.4.0', unusable: { allow: 'bwrap: x' } }, undefined)
    expect(old.ok).toBe(true)
    expect(old.lines.join(' ')).toMatch(/"Allowed", this bwrap cannot run Fieldbook's script \(bwrap: x\)/)
  })

  it('does not say commands cannot see the desktop where they keep the network', () => {
    const allowOnly = describeSandbox({ ...WORKS, unusable: { ask: 'bwrap: no network namespace' } }, undefined)
    expect([allowOnly.headline, ...allowOnly.lines].join(' ')).not.toMatch(/cannot see [^.;]*desktop/)
    expect(allowOnly.lines.join(' ')).toMatch(/can reach your desktop's X11 server, through its abstract socket/)
  })

  it('shows the AppArmor profile, the two commands, what the fix costs, and --fix-sandbox', () => {
    const words = describeSandbox({ ...WORKS, kind: 'apparmor', unusable: {}, detail: 'bwrap: setting up uid map: Permission denied' }, 'sudo apt install bubblewrap')
    expect(words.ok).toBe(false)
    expect(words.headline).toMatch(/AppArmor stops bwrap/)
    const text = words.lines.join('\n')
    expect(text).toContain('profile bwrap /usr/bin/bwrap flags=(unconfined) {')
    expect(text).toMatch(/sudo \/(usr\/)?sbin\/apparmor_parser -r \/etc\/apparmor\.d\/bwrap/)
    expect(text).toMatch(/What it costs: any program on this computer can then make a user namespace through bwrap/)
    expect(text).toContain('fieldbook setup --fix-sandbox')
    expect(text).toMatch(/"Commands and the network" is "Allowed"/)
    expect(text).toMatch(/read Fieldbook's token/)
  })

  it('names the package to install when bwrap is missing, and what refused or failed means', () => {
    const missing = describeSandbox({ ...WORKS, kind: 'bwrap-missing', bwrap: undefined, version: undefined }, 'sudo dnf install bubblewrap')
    expect(missing.headline).toMatch(/bubblewrap, is not installed/)
    expect(missing.lines.join('\n')).toContain('sudo dnf install bubblewrap')
    expect(describeSandbox({ ...WORKS, kind: 'bwrap-missing', bwrap: undefined }, undefined).lines.join('\n')).toContain("install the package bubblewrap with your system's package manager")
    expect(describeSandbox({ ...WORKS, kind: 'refused', detail: 'bwrap: No permissions to create new namespace' }, undefined).headline).toBe(
      'The sandbox cannot start: bwrap (bubblewrap 0.9.0) cannot make its sandbox here (bwrap: No permissions to create new namespace).',
    )
    expect(describeSandbox({ ...WORKS, kind: 'works', unusable: { ask: 'bwrap: net' } }, undefined)).toMatchObject({ ok: false, headline: expect.stringMatching(/cannot keep commands off the network here: bwrap: net/) })
  })
})

describe('the AppArmor profile', () => {
  it('is the one Ubuntu documents for bwrap, for the bwrap at its real path', () => {
    expect(apparmorProfile('/usr/bin/bwrap')).toBe(
      'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n\n  include if exists <local/bwrap>\n}\n',
    )
    expect(() => apparmorProfile('/opt/my bwrap/bwrap')).toThrow(/cannot be written into an AppArmor profile/)
    expect(apparmorCommands()).toEqual(['sudo /usr/bin/tee /etc/apparmor.d/bwrap > /dev/null    (with the profile above as its input)', `sudo ${apparmorParser()} -r /etc/apparmor.d/bwrap`])
    // The system's own programs, never by a name PATH would find.
    expect(apparmorParser(() => true)).toBe('/usr/sbin/apparmor_parser')
    expect(apparmorParser((path) => path === '/sbin/apparmor_parser')).toBe('/sbin/apparmor_parser')
  })

})
