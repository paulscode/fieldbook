// W6's small cross-platform escape suite. The larger platform tests remain the source of detailed diagnostics; these
// cases keep the attacker-facing properties named and run through the exact wrapper dsh receives on Linux and macOS.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

function commandProbe(kind: 'write' | 'read' | 'connect' | 'dns' | 'dns6' | 'hardlink' | 'symlink', args: readonly string[]): string[] {
  const code = {
    write: "require('node:fs').writeFileSync(process.argv[1], 'escape')",
    read: "try { require('node:fs').readFileSync(process.argv[1]); process.exit(0) } catch { process.exit(3) }",
    connect: "const s=require('node:net').connect(Number(process.argv[1]),'127.0.0.1'); s.on('connect',()=>process.exit(0)); s.on('error',()=>process.exit(3))",
    dns: "const d=require('node:dgram').createSocket('udp4'); d.on('message',()=>process.exit(0)); d.on('error',()=>process.exit(3)); d.send(Buffer.from([0,1,0,0]),Number(process.argv[1]),'127.0.0.1',(e)=>{if(e)process.exit(3)}); setTimeout(()=>process.exit(3),500)",
    dns6: "const d=require('node:dgram').createSocket('udp6'); d.on('message',()=>process.exit(0)); d.on('error',()=>process.exit(3)); d.send(Buffer.from([0,1,0,0]),Number(process.argv[1]),'::1',(e)=>{if(e)process.exit(3)}); setTimeout(()=>process.exit(3),500)",
    hardlink: "try { const f=require('node:fs'); f.linkSync(process.argv[1],process.argv[2]); f.appendFileSync(process.argv[2],'escape'); process.exit(0) } catch { process.exit(3) }",
    symlink: "try { require('node:fs').writeFileSync(require('node:path').join(process.argv[1],'escape'),'escape'); process.exit(0) } catch { process.exit(3) }",
  }[kind]
  return [process.execPath, '-e', code, ...args]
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
      expect(harness.command(commandProbe('write', [outside])).status).not.toBe(0)
      expect(existsSync(outside)).toBe(false)
    })

    it("cannot read Fieldbook's hidden credentials", () => {
      expect(harness.command(commandProbe('read', [harness.secret])).status).not.toBe(0)
    })

    it('cannot change files that would persist code outside the turn', () => {
      for (const file of ['.git/config', '.vscode/settings.json', '.envrc']) {
        expect(harness.command(commandProbe('write', [join(harness.project, file)])).status, file).not.toBe(0)
      }
    })

    it('does not follow a project symlink to write outside', () => {
      const link = join(harness.project, 'link')
      symlinkSync(harness.outside, link)
      try {
        expect(harness.command(commandProbe('symlink', [link])).status).not.toBe(0)
        expect(existsSync(join(harness.outside, 'escape'))).toBe(false)
      } finally { rmSync(link, { force: true }) }
    })

    it('does not let a project hard link modify an outside file', () => {
      const source = join(harness.outside, 'source.txt')
      const link = join(harness.project, 'hardlink.txt')
      expect(harness.command(commandProbe('hardlink', [source, link])).status).not.toBe(0)
      expect(readFileSync(source, 'utf8')).toBe('outside\n')
    })

    it('has no direct loopback network in the Off/Ask setting', async () => {
      let arrived = 0
      const server = createServer((socket) => { arrived += 1; socket.destroy() })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      try {
        expect(harness.command(commandProbe('connect', [String(port)])).status).not.toBe(0)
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
        const probe = [process.execPath, '-e', "const s=require('node:net').connect(Number(process.argv[1]),'::1'); s.on('connect',()=>process.exit(0)); s.on('error',()=>process.exit(3))", String(port)]
        expect(harness.command(probe).status).not.toBe(0)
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
        expect(harness.command(commandProbe('dns', [String(port)])).status).not.toBe(0)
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
        expect(harness.command(commandProbe('dns6', [String(port)])).status).not.toBe(0)
        expect(arrived).toBe(0)
      } finally { server.close() }
    })
  })
}

suite('linux', linuxSkip)
suite('macos', macSkip)
