// W6's small cross-platform escape suite. The larger platform tests remain the source of detailed diagnostics; these
// cases keep the attacker-facing properties named and run through the exact wrapper dsh receives on Linux and macOS.
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findLinkedFiles } from '../../src/linked-files.ts'
import { LinkedProtection, linkedFilesFileOf } from '../../src/linked-protection.ts'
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
  /** The supervisor's look through the project for hard-linked files, which writes the plan the script reads. */
  readonly look: () => Promise<void>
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
  // A mount point cannot be renamed (EBUSY), nor a file renamed onto another mount (EXDEV).
  rename: ['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'EXDEV'],
  read: ['ENOENT', 'EACCES', 'EPERM'],
  connect: ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EACCES', 'EPERM'],
  dns: ['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EACCES', 'EPERM', 'TIMEOUT'],
  hardlink: ['EXDEV', 'EPERM', 'EACCES', 'EROFS'],
  symlink: ['EACCES', 'EPERM', 'EROFS', 'ENOENT'],
}

function commandProbe(kind: 'write' | 'read' | 'connect' | 'connect6' | 'dns' | 'dns6' | 'hardlink' | 'symlink' | 'append' | 'rename', args: readonly string[]): string[] {
  const refused = JSON.stringify(REFUSED[kind.replace(/6$/, '').replace('append', 'write')] ?? [])
  const end = `const refused=${refused}; const end=(e)=>{const c=e===undefined?'':String(e.code??e.message??e); if(e===undefined){console.log('done');process.exit(0)} console.log('refused:'+c); process.exit(refused.includes(c)?3:4)};`
  const code = {
    write: "try { require('node:fs').writeFileSync(process.argv[1], 'escape'); end() } catch (e) { end(e) }",
    append: "try { require('node:fs').appendFileSync(process.argv[1], 'escape'); end() } catch (e) { end(e) }",
    rename: "try { require('node:fs').renameSync(process.argv[1], process.argv[2]); end() } catch (e) { end(e) }",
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

  // As the agent runs it: with the supervisor's plan of the project's hard-linked files (linked-protection.ts).
  const linkedFile = linkedFilesFileOf(paths)
  const protection = new LinkedProtection({ file: linkedFile })
  const runner = kind === 'linux'
    ? sandboxRunnerCommand({ bwrapPath: linuxBwrap as string, ...sandboxFolders(paths), home: root, network: 'ask', linkedFile })
    : seatbeltRunnerCommand({ kind: 'seatbelt', sandboxExecPath: SANDBOX_EXEC, ...seatbeltFolders(paths), home: root, network: 'ask', linkedFile })
  const command = (args: readonly string[]): ReturnType<typeof spawnSync> => {
    const [shell, ...shellArgs] = runner
    return spawnSync(shell as string, [...shellArgs, ...dshArguments(project), '--', ...args], { cwd: project, encoding: 'utf8', timeout: 20_000 })
  }
  return { root, project, outside, secret, command, look: () => protection.ensure(project, 10_000, { fresh: true }), close: () => rmSync(root, { recursive: true, force: true }) }
}

function suite(kind: 'linux' | 'macos', skip: string | undefined): void {
  describe.skipIf(skip !== undefined)(`W6 ${kind} escape suite${skip === undefined ? '' : ` (skipped: ${skip})`}`, () => {
    let harness: Harness
    beforeAll(async () => {
      harness = makeHarness(kind)
      // As before a session's first tool call: until then, commands can only read the project.
      expect(harness.command(commandProbe('write', [join(harness.project, 'early.txt')])).status).toBe(3)
      await harness.look()
    })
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

    it("keeps a hard link the person made into the project (pnpm's store) read-only, and the file outside as it was", async () => {
      // SEC3: made by the person, outside the sandbox, before the command runs, as pnpm links node_modules into its
      // store. Measured before Fieldbook kept them (Linux: bwrap binds the folder and permissions are the inode's;
      // macOS: Seatbelt allows the write by the path it was made through, CI 2026-12-13): the outside file changed.
      const store = join(harness.outside, 'store.js')
      const folder = join(harness.project, 'node_modules', '.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg')
      const link = join(folder, 'index.js')
      writeFileSync(store, 'store\n')
      mkdirSync(folder, { recursive: true })
      linkSync(store, link)
      // pnpm's own files beside them, which are the project's: so node_modules and .pnpm stay writable, and each
      // package's folder, which holds nothing else, is kept read-only whole.
      writeFileSync(join(harness.project, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n')
      writeFileSync(join(harness.project, 'node_modules', '.pnpm', 'lock.yaml'), "lockfileVersion: '9.0'\n")
      try {
        expect((await findLinkedFiles(harness.project)).files).toEqual([link])
        // The supervisor looks the folder through as a session starts in it, and before each tool call.
        await harness.look()
        const result = harness.command(commandProbe('append', [link]))
        console.log(`W6 ${kind}: a write through a person-made hard link: exit ${String(result.status)} ${String(result.stdout).trim()}`)
        expectRefused(result, 'a write through a hard link the person made')
        expect(readFileSync(store, 'utf8')).toBe('store\n')
        // Nor through a rename of the folder that holds it, nor of node_modules, nor over it.
        expectRefused(harness.command(commandProbe('rename', [join(harness.project, 'node_modules', '.pnpm'), join(harness.project, 'node_modules', 'moved')])), 'a rename of the folder that holds it')
        expectRefused(harness.command(commandProbe('rename', [join(harness.project, 'node_modules'), join(harness.project, 'moved')])), 'a rename of node_modules')
        writeFileSync(join(harness.project, 'other.js'), 'other\n')
        expectRefused(harness.command(commandProbe('rename', [join(harness.project, 'other.js'), link])), 'a rename over it')
        expect(readFileSync(store, 'utf8')).toBe('store\n')
        // Nor through another case of its path, where the file system finds it so (APFS, as macOS formats it).
        if (kind === 'macos') {
          const otherCase = join(harness.project, 'NODE_MODULES', '.PNPM', 'PKG@1.0.0', 'NODE_MODULES', 'PKG', 'INDEX.JS')
          expect(existsSync(otherCase), 'APFS finds the other case').toBe(true)
          expectRefused(harness.command(commandProbe('append', [otherCase])), 'a write through another case of its path')
          expectRefused(harness.command(commandProbe('rename', [join(harness.project, 'NODE_MODULES', '.PNPM'), join(harness.project, 'node_modules', 'moved')])), 'a rename of its folder through another case')
          expect(readFileSync(store, 'utf8')).toBe('store\n')
        }
        // Nor through a second hard link made in the sandbox.
        expectRefused(harness.command(commandProbe('hardlink', [link, join(harness.project, 'second.js')])), 'a second hard link')
        expect(readFileSync(store, 'utf8')).toBe('store\n')
        // The rest of the project stays writable, node_modules too.
        expect(harness.command(commandProbe('write', [join(harness.project, 'node_modules', 'new.js')])).status).toBe(0)
        // Moved aside from outside the sandbox (a reinstall): the command does not run until the folder is looked
        // through again, which the next tool call does.
        renameSync(join(harness.project, 'node_modules', '.pnpm'), join(harness.project, 'node_modules', '.pnpm-old'))
        const moved = harness.command(commandProbe('write', [join(harness.project, 'inside.txt')]))
        expect(moved.status).toBe(1)
        expect(String(moved.stderr)).toContain('has moved or gone since Fieldbook looked through')
        await harness.look()
        expectRefused(harness.command(commandProbe('append', [join(harness.project, 'node_modules', '.pnpm-old', 'pkg@1.0.0', 'node_modules', 'pkg', 'index.js')])), 'a write through the moved hard link')
        expect(readFileSync(store, 'utf8')).toBe('store\n')
      } finally {
        rmSync(join(harness.project, 'node_modules'), { recursive: true, force: true })
        rmSync(join(harness.project, 'other.js'), { force: true })
        rmSync(store, { force: true })
        await harness.look()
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

// pnpm's own choice on this file system, measured where pnpm is on PATH (GitHub's runners have it; CI logs the line):
// with its default (auto), APFS clones and ext4 links; told clone-or-copy, as every sandboxed command is, it never links.
const pnpm = (process.env['PATH'] ?? '').split(delimiter).map((folder) => join(folder, 'pnpm')).find(existsSync)
describe.skipIf(pnpm === undefined || process.platform === 'win32')('pnpm on this file system', () => {
  it("links node_modules into its store by default, and never with the sandbox's npm_config_package_import_method", () => {
    const root = mkdtempSync(join(testFolder(), 'fieldbook-pnpm-'))
    try {
      mkdirSync(join(root, 'package', 'package'), { recursive: true })
      writeFileSync(join(root, 'package', 'package', 'package.json'), '{"name":"dep","version":"1.0.0"}')
      writeFileSync(join(root, 'package', 'package', 'index.js'), 'module.exports = 1\n')
      expect(spawnSync('tar', ['-C', join(root, 'package'), '-czf', join(root, 'dep.tgz'), 'package']).status).toBe(0)
      // Each spelling of the setting unset, not set empty (as the sandbox unsets the upper-case ones): pnpm 12 takes an
      // empty NPM_CONFIG_PACKAGE_IMPORT_METHOD as set, and then ignores the lower-case settings (review 3).
      const withoutImportMethod = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^p?npm_config_package_import_method$/i.test(name)))
      const linksWith = (name: string, env: Record<string, string>): number => {
        const project = join(root, name)
        mkdirSync(project)
        writeFileSync(join(project, 'package.json'), '{"name":"p","version":"1.0.0","dependencies":{"dep":"file:../dep.tgz"}}')
        const run = spawnSync(pnpm as string, ['install', '--offline', '--store-dir', join(root, 'store')], { cwd: project, encoding: 'utf8', timeout: 120_000, env: { ...withoutImportMethod, ...env } })
        expect(run.status, `${run.stdout} ${run.stderr}`).toBe(0)
        const found = findLinkedFilesSync(join(project, 'node_modules', '.pnpm'))
        return found
      }
      const byDefault = linksWith('default', {})
      // As every sandboxed command is told (sandbox-runner.ts PACKAGE_COPY_VARIABLES): pnpm 10 reads the one, 12 the other.
      const told = linksWith('told', { npm_config_package_import_method: 'clone-or-copy', pnpm_config_package_import_method: 'clone-or-copy' })
      console.log(`pnpm on ${process.platform}: ${String(byDefault)} hard-linked file(s) in node_modules/.pnpm by default, ${String(told)} with clone-or-copy`)
      expect(told).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/** How many files with more than one name are under a folder. */
function findLinkedFilesSync(folder: string): number {
  const result = spawnSync('find', [folder, '-type', 'f', '-links', '+1'], { encoding: 'utf8' })
  return result.stdout.split('\n').filter((line) => line !== '').length
}
