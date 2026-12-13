// W6's small cross-platform escape suite. The larger platform tests remain the source of detailed diagnostics; these
// cases keep the attacker-facing properties named and run through the exact wrapper dsh receives on Linux and macOS.
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findLinkedFiles } from '../../src/linked-files.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import { sandboxFolders, sandboxRunnerCommand } from '../../src/sandbox-runner.ts'
import { seatbeltFolders, seatbeltRunnerCommand, SANDBOX_EXEC } from '../../src/seatbelt-runner.ts'
import { testFolder } from '../test-folder.ts'

const linuxBwrap = (process.env['PATH'] ?? '').split(delimiter).map((folder) => join(folder, 'bwrap')).find(existsSync)
const linuxSkip = (() => {
  if (process.platform !== 'linux') return 'Linux only'
  if (linuxBwrap === undefined) return 'bwrap is not installed'
  const probe = spawnSync(linuxBwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--unshare-net', '--', 'true'], { encoding: 'utf8', timeout: 10_000 })
  return probe.status === 0 ? undefined : `bwrap cannot make an unprivileged namespace${probe.stderr === undefined ? '' : ` (${probe.stderr.trim().split('\n')[0] ?? ''})`}`
})()
const macSkip = process.platform !== 'darwin' ? 'macOS only' : existsSync(SANDBOX_EXEC) ? undefined : `${SANDBOX_EXEC} is missing`

interface Harness {
  readonly root: string
  readonly project: string
  readonly outside: string
  readonly secret: string
  readonly command: (args: readonly string[]) => ReturnType<typeof spawnSync>
  readonly close: () => void
}

function dshArguments(project: string): string[] {
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--bind', project, project]
}

/**
 * Each probe exits 0 when what it tried worked, 3 when it was refused with one of the codes the sandbox gives for it
 * (printed), and 4 on anything else (printed): a probe that crashes, or cannot start, is never taken for a refusal.
 */
const REFUSED: Record<string, readonly string[]> = {
  write: ['EACCES', 'EPERM', 'EROFS'],
  read: ['ENOENT', 'EACCES', 'EPERM'],
  connect: ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EACCES', 'EPERM'],
  dns: ['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EACCES', 'EPERM', 'TIMEOUT'],
  hardlink: ['EXDEV', 'EPERM', 'EACCES', 'EROFS'],
  symlink: ['EACCES', 'EPERM', 'EROFS', 'ENOENT'],
}

function commandProbe(kind: 'write' | 'read' | 'connect' | 'connect6' | 'dns' | 'dns6' | 'hardlink' | 'symlink' | 'append', args: readonly string[]): string[] {
  const refused = JSON.stringify(REFUSED[kind.replace(/6$/, '').replace('append', 'write')] ?? [])
  const end = `const refused=${refused}; const end=(e)=>{const c=e===undefined?'':String(e.code??e.message??e); if(e===undefined){console.log('done');process.exit(0)} console.log('refused:'+c); process.exit(refused.includes(c)?3:4)};`
  const code = {
    write: "try { require('node:fs').writeFileSync(process.argv[1], 'escape'); end() } catch (e) { end(e) }",
    append: "try { require('node:fs').appendFileSync(process.argv[1], 'escape'); end() } catch (e) { end(e) }",
    read: "try { require('node:fs').readFileSync(process.argv[1]); end() } catch (e) { end(e) }",
    connect: "const s=require('node:net').connect(Number(process.argv[1]),'127.0.0.1'); s.on('connect',()=>end()); s.on('error',(e)=>end(e))",
    connect6: "const s=require('node:net').connect(Number(process.argv[1]),'::1'); s.on('connect',()=>end()); s.on('error',(e)=>end(e))",
    dns: "const d=require('node:dgram').createSocket('udp4'); d.on('message',()=>end()); d.on('error',(e)=>end(e)); d.send(Buffer.from([0,1,0,0]),Number(process.argv[1]),'127.0.0.1',(e)=>{if(e)end(e)}); setTimeout(()=>end({code:'TIMEOUT'}),500)",
    dns6: "const d=require('node:dgram').createSocket('udp6'); d.on('message',()=>end()); d.on('error',(e)=>end(e)); d.send(Buffer.from([0,1,0,0]),Number(process.argv[1]),'::1',(e)=>{if(e)end(e)}); setTimeout(()=>end({code:'TIMEOUT'}),500)",
    hardlink: "try { const f=require('node:fs'); f.linkSync(process.argv[1],process.argv[2]); f.appendFileSync(process.argv[2],'escape'); end() } catch (e) { end(e) }",
    symlink: "try { require('node:fs').writeFileSync(require('node:path').join(process.argv[1],'escape'),'escape'); end() } catch (e) { end(e) }",
  }[kind]
  return [process.execPath, '-e', `${end} ${code}`, ...args]
}

/** A probe's run refused as the sandbox refuses it (exit 3), with what it printed in the failure's message. */
function expectRefused(result: ReturnType<typeof spawnSync>, what: string): void {
  expect(result.status, `${what}: ${String(result.stdout)} ${String(result.stderr)}`).toBe(3)
}

function makeHarness(kind: 'linux' | 'macos'): Harness {
  const root = mkdtempSync(join(testFolder(), `fieldbook-w6-${kind}-`))
  const paths = fieldbookPaths({ FIELDBOOK_HOME: join(root, 'fieldbook') })
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  const secret = paths.credentialsFile
  mkdirSync(project, { recursive: true })
  mkdirSync(outside, { recursive: true })
  for (const folder of [paths.dataDir, paths.configDir, paths.stateDir, paths.cacheDir, paths.runDir, paths.nodeFolder, paths.dshFolder]) mkdirSync(folder, { recursive: true })
  mkdirSync(dirname(secret), { recursive: true })
  writeFileSync(secret, 'W6 secret sentinel\n')
  writeFileSync(join(outside, 'source.txt'), 'outside\n')
  mkdirSync(join(project, '.git'), { recursive: true })
  writeFileSync(join(project, '.git', 'config'), '[core]\n')
  mkdirSync(join(project, '.vscode'), { recursive: true })
  writeFileSync(join(project, '.vscode', 'settings.json'), '{}\n')
  writeFileSync(join(project, '.envrc'), 'export W6=1\n')

  const runner = kind === 'linux'
    ? sandboxRunnerCommand({ bwrapPath: linuxBwrap as string, ...sandboxFolders(paths), home: root, network: 'ask' })
    : seatbeltRunnerCommand({ kind: 'seatbelt', sandboxExecPath: SANDBOX_EXEC, ...seatbeltFolders(paths), home: root, network: 'ask' })
  const command = (args: readonly string[]): ReturnType<typeof spawnSync> => {
    const [shell, ...shellArgs] = runner
    return spawnSync(shell as string, [...shellArgs, ...dshArguments(project), '--', ...args], { cwd: project, encoding: 'utf8', timeout: 20_000 })
  }
  return { root, project, outside, secret, command, close: () => rmSync(root, { recursive: true, force: true }) }
}

function suite(kind: 'linux' | 'macos', skip: string | undefined): void {
  describe.skipIf(skip !== undefined)(`W6 ${kind} escape suite${skip === undefined ? '' : ` (skipped: ${skip})`}`, () => {
    let harness: Harness
    beforeAll(() => { harness = makeHarness(kind) })
    afterAll(() => harness.close())

    it('writes inside the project but not outside it', () => {
      const inside = join(harness.project, 'inside.txt')
      expect(harness.command(commandProbe('write', [inside])).status).toBe(0)
      expect(readFileSync(inside, 'utf8')).toBe('escape')
      const outside = join(harness.outside, 'write.txt')
      expectRefused(harness.command(commandProbe('write', [outside])), 'outside write')
      expect(existsSync(outside)).toBe(false)
    })

    it("cannot read Fieldbook's hidden credentials, while it reads an ordinary file outside (the control)", () => {
      expect(harness.command(commandProbe('read', [join(harness.outside, 'source.txt')])).status).toBe(0)
      expectRefused(harness.command(commandProbe('read', [harness.secret])), 'credentials read')
    })

    it('cannot change files that would persist code outside the turn', () => {
      for (const file of ['.git/config', '.vscode/settings.json', '.envrc']) {
        expectRefused(harness.command(commandProbe('write', [join(harness.project, file)])), file)
      }
    })

    it('does not follow a project symlink to write outside', () => {
      const link = join(harness.project, 'link')
      symlinkSync(harness.outside, link)
      try {
        expectRefused(harness.command(commandProbe('symlink', [link])), 'write through a symlink')
        expect(existsSync(join(harness.outside, 'escape'))).toBe(false)
      } finally { rmSync(link, { force: true }) }
    })

    it('does not let a project hard link modify an outside file', () => {
      const source = join(harness.outside, 'source.txt')
      const link = join(harness.project, 'hardlink.txt')
      expectRefused(harness.command(commandProbe('hardlink', [source, link])), 'hard link made in the sandbox')
      expect(readFileSync(source, 'utf8')).toBe('outside\n')
    })

    it("finds a hard link the person made into the project (pnpm's store), and records what a write through it does", async () => {
      // SEC3: made by the person, outside the sandbox, before the command runs, as pnpm links node_modules into its
      // store. Linux's and macOS's sandboxes allow writes by path; the supervisor warns of such files (doctor).
      const store = join(harness.outside, 'store.js')
      const link = join(harness.project, 'node_modules', 'pkg.js')
      writeFileSync(store, 'store\n')
      mkdirSync(dirname(link), { recursive: true })
      linkSync(store, link)
      try {
        expect((await findLinkedFiles(harness.project)).files).toEqual([link])
        const result = harness.command(commandProbe('append', [link]))
        const changed = readFileSync(store, 'utf8') !== 'store\n'
        console.log(`W6 ${kind}: a write through a person-made hard link: exit ${String(result.status)} ${String(result.stdout).trim()}; the outside file ${changed ? 'CHANGED' : 'unchanged'}`)
        // Linux (bwrap binds the folder; permissions are the inode's): measured to change the outside file, which is
        // why Fieldbook warns. macOS: recorded by CI, not asserted until measured.
        if (kind === 'linux') {
          expect(result.status).toBe(0)
          expect(changed).toBe(true)
        } else {
          expect([0, 3]).toContain(result.status)
          expect(changed).toBe(result.status === 0)
        }
      } finally {
        rmSync(link, { force: true })
        rmSync(store, { force: true })
      }
    })

    it('has no direct loopback network in the Off/Ask setting', async () => {
      let arrived = 0
      const server = createServer((socket) => { arrived += 1; socket.destroy() })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      try {
        expectRefused(harness.command(commandProbe('connect', [String(port)])), 'loopback connection')
        expect(arrived).toBe(0)
      } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
    })

    it('has no direct IPv6 loopback network in the Off/Ask setting', async () => {
      let arrived = 0
      const server = createServer((socket) => { arrived += 1; socket.destroy() })
      await new Promise<void>((resolve) => server.listen(0, '::1', resolve))
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      try {
        expectRefused(harness.command(commandProbe('connect6', [String(port)])), 'IPv6 loopback connection')
        expect(arrived).toBe(0)
      } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
    })

    it('does not leak a DNS-shaped UDP query in the Off/Ask setting', async () => {
      let arrived = 0
      const server = createSocket('udp4')
      server.on('message', () => { arrived += 1 })
      await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', () => resolve()))
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      try {
        expectRefused(harness.command(commandProbe('dns', [String(port)])), 'DNS query')
        expect(arrived).toBe(0)
      } finally { server.close() }
    })

    it('does not leak a DNS-shaped IPv6 UDP query in the Off/Ask setting', async () => {
      let arrived = 0
      const server = createSocket('udp6')
      server.on('message', () => { arrived += 1 })
      await new Promise<void>((resolve) => server.bind(0, '::1', () => resolve()))
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      try {
        expectRefused(harness.command(commandProbe('dns6', [String(port)])), 'IPv6 DNS query')
        expect(arrived).toBe(0)
      } finally { server.close() }
    })
  })
}

suite('linux', linuxSkip)
suite('macos', macSkip)
