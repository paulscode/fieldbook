// The bootstrap, setup/linux/setup.sh, run for real with the values the build writes in replaced by a stand-in
// Node: an archive of the test's own, put where a download would have left it, so nothing is downloaded. Its address
// is a closed port of this computer, so that a download it does try fails at once. On Linux and on macOS (CI's macos
// job), each with its own tools: sha256sum and GNU tar, or shasum and bsdtar.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nodeFilesList } from '../src/node-files.ts'
import { PROC, startFromPsOf } from '../src/setup-lock.ts'

const TEMPLATE = readFileSync(fileURLToPath(new URL('../../linux/setup.sh', import.meta.url)), 'utf8')
const MAC = process.platform === 'darwin'
// setup.sh takes the processor's own word on macOS (hw.optional.arm64), whatever this Node runs as.
const ARCH = (MAC ? spawnSync('sysctl', ['-n', 'hw.optional.arm64'], { encoding: 'utf8' }).stdout.trim() === '1' : process.arch === 'arm64') ? 'arm64' : 'x64'
const ARCHIVE = `node-v24.22.3-${MAC ? 'darwin' : 'linux'}-${ARCH}.tar.xz`
const WORKS = MAC || (process.platform === 'linux' && spawnSync('xz', ['--version']).status === 0 && spawnSync('getconf', ['GNU_LIBC_VERSION']).status === 0)
/** The system's SHA-256 tool, as setup.sh runs it. */
const SUMS = MAC ? ['shasum', '-a', '256'] : ['sha256sum']
/** What a lock names after the process ID: its start time, from /proc or (on macOS) ps. */
const START = ' \\d+'

/** The shell setup.sh runs in: FIELDBOOK_TEST_SH ("dash", "bash", "busybox sh"), or its own #!/bin/sh. */
const SHELL = (process.env['FIELDBOOK_TEST_SH'] ?? '').split(' ').filter((word) => word !== '')

/** Run a script by SHELL, or as itself. */
function runScript(file: string, args: readonly string[], options: { encoding: 'utf8'; env: NodeJS.ProcessEnv }): { status: number | null; stdout: string; stderr: string } {
  const [shell, ...shellArgs] = SHELL
  return shell === undefined ? spawnSync(file, [...args], options) : spawnSync(shell, [...shellArgs, file, ...args], options)
}

let root = ''
let bundle = ''
let archive = ''

/** The stand-in Node: a script that says it ran, with its arguments and what the bootstrap told it. */
function makeArchive(folder: string): string {
  const top = join(folder, 'src', 'node-v24.22.3-linux-x64')
  mkdirSync(join(top, 'bin'), { recursive: true })
  mkdirSync(join(top, 'lib'), { recursive: true })
  writeFileSync(join(top, 'bin', 'node'), '#!/bin/sh\nprintf "node ran: %s\\n" "$*"\nprintf "made: [%s]\\n" "$FIELDBOOK_BOOTSTRAP_MADE"\nprintf "path: [%s]\\n" "$PATH"\nprintf "node options: [%s]\\n" "${NODE_OPTIONS:-}"\nprintf "lock: [%s]\\n" "$$"\n')
  chmodSync(join(top, 'bin', 'node'), 0o755)
  writeFileSync(join(top, 'lib', 'some.js'), '// part of Node\n')
  const file = join(folder, ARCHIVE)
  // No AppleDouble files for extended attributes in the archive, on macOS.
  const made = spawnSync('tar', ['-cJf', file, '-C', join(folder, 'src'), 'node-v24.22.3-linux-x64'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  if (made.status !== 0) throw new Error('could not make the stand-in archive')
  return file
}

function script(sha: string, filesSha: string): string {
  let text = TEMPLATE.replaceAll('@NODE_VERSION@', '24.22.3').replaceAll('@NODE_BASE_URL@', 'https://127.0.0.1:9/')
  for (const platform of ['LINUX_X64', 'LINUX_ARM64', 'DARWIN_X64', 'DARWIN_ARM64']) {
    text = text.replaceAll(`@NODE_SHA256_${platform}@`, sha).replaceAll(`@NODE_FILES_SHA256_${platform}@`, filesSha)
  }
  return text
}

/** The SHA-256 the pin would have of the list of the stand-in's files (scripts/pin-node-files.mjs). */
let filesSha = ''

beforeEach(async () => {
  // As the system names it (setup.sh says its own folder with links followed: on macOS /var is /private/var).
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fieldbook-bootstrap-')))
  archive = makeArchive(root)
  filesSha = createHash('sha256').update(await nodeFilesList(join(root, 'src', 'node-v24.22.3-linux-x64'))).digest('hex')
  bundle = join(root, 'bundle')
  mkdirSync(join(bundle, 'pin'), { recursive: true })
  writeFileSync(join(bundle, 'fieldbook.js'), '// the core\n')
  writeFileSync(join(bundle, 'pin', 'pin.json'), '{}')
  writeFileSync(join(bundle, 'setup.sh'), script(createHash('sha256').update(readFileSync(archive)).digest('hex'), filesSha))
  chmodSync(join(bundle, 'setup.sh'), 0o755)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Run setup.sh in a home of its own, with the archive already in the cache (unless `cached` is false). */
function bootstrap(args: readonly string[], { cached = true, env = {} }: { cached?: boolean; env?: NodeJS.ProcessEnv } = {}): { status: number | null; stdout: string; stderr: string } {
  const home = join(root, 'fb')
  if (cached) {
    // As an earlier run that stopped after its download left it: the archive, and its note of what it made.
    mkdirSync(join(home, 'cache'), { recursive: true })
    writeFileSync(join(home, 'cache', ARCHIVE), readFileSync(archive))
    mkdirSync(join(home, 'data'), { recursive: true, mode: 0o700 })
    if (!existsSync(join(home, 'data', 'made-folders'))) writeFileSync(join(home, 'data', 'made-folders'), '')
  }
  const result = runScript(join(bundle, 'setup.sh'), [...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: join(root, 'home'), FIELDBOOK_HOME: home, ...env } })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const nodeDir = (): string => join(root, 'fb', 'data', 'node', '24.22.3')

describe.skipIf(!WORKS)('the bootstrap, setup.sh', () => {
  it("checks the archive against the pinned SHA-256, unpacks it with a list of its files, and runs the core with the options", () => {
    const first = bootstrap(['--server', 'YOUR-SERVER.local', '--yes'])
    expect(first.stderr).toBe('')
    expect(first.status).toBe(0)
    expect(first.stdout).toContain(`Using the Node archive downloaded before (${join(root, 'fb', 'cache', ARCHIVE)}).`)
    expect(first.stdout).toContain(`Installed Node 24.22.3 in ${nodeDir()}.`)
    expect(first.stdout).toContain(`node ran: ${join(bundle, 'fieldbook.js')} setup --server YOUR-SERVER.local --yes`)
    // The list names each file Node came with, and not itself.
    const list = readFileSync(join(nodeDir(), '.fieldbook-sha256sums'), 'utf8')
    expect(list.split('\n').filter((line) => line !== '').map((line) => line.slice(66)).sort()).toEqual(['./bin/node', './lib/some.js'])
    expect(spawnSync(SUMS[0] ?? '', [...SUMS.slice(1), '-c', '.fieldbook-sha256sums'], { cwd: nodeDir() }).status).toBe(0)
    // Fieldbook's folders are the person's alone.
    expect(statSync(join(root, 'fb', 'data')).mode & 0o777).toBe(0o700)
    // The second time, Node is there and whole: nothing is unpacked.
    const second = bootstrap(['--yes'])
    expect(second.stdout).toContain(`Node 24.22.3 is installed in ${nodeDir()}, and whole.`)
    expect(second.stdout).toContain('made: []')
  })

  it('tells the core which folders on the way to its own it made, so that uninstall can remove them', () => {
    const home = join(root, 'home')
    mkdirSync(home)
    mkdirSync(join(root, 'cache-home', 'fieldbook'), { recursive: true })
    writeFileSync(join(root, 'cache-home', 'fieldbook', ARCHIVE), readFileSync(archive))
    const result = runScript(join(bundle, 'setup.sh'), ['--yes'], { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: home, XDG_CACHE_HOME: join(root, 'cache-home') } })
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain(`made: [${join(home, '.local', 'share')}\n${join(home, '.local')}]`)
  })

  it("notes the folders it made at once, beside install.json, so that uninstall finds them even if it stops after", () => {
    const fb = join(root, 'deep', 'fb')
    const result = runScript(join(bundle, 'setup.sh'), ['--yes'], { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: join(root, 'home'), FIELDBOOK_HOME: fb } })
    // The download fails (a closed port): the note is there all the same.
    expect(result.status).toBe(24)
    expect(new Set(readFileSync(join(fb, 'data', 'made-folders'), 'utf8').split('\n').filter((line) => line !== ''))).toEqual(new Set([fb, join(root, 'deep')]))
  })

  it.each([
    ['the home folder', (home: string) => home, /FIELDBOOK_HOME is .*, your home folder or a folder that holds it/],
    ['a folder that holds it', (home: string) => dirname(home), /FIELDBOOK_HOME is .*, your home folder or a folder that holds it/],
    ['a link to the home folder', (home: string) => join(dirname(home), 'link-home'), /FIELDBOOK_HOME is .*, your home folder or a folder that holds it/],
    ['the home folder with a slash after it', (home: string) => `${home}/`, /FIELDBOOK_HOME is .*, your home folder or a folder that holds it/],
    ['the home folder, followed by /.', (home: string) => `${home}/.`, /FIELDBOOK_HOME must name its folder plainly/],
    ['the home folder, by way of ..', (home: string) => `${home}/x/..`, /FIELDBOOK_HOME must name its folder plainly/],
    ['the home folder, with //', (home: string) => home.replace('/home', '//home'), /FIELDBOOK_HOME must name its folder plainly/],
  ])('refuses a FIELDBOOK_HOME that is %s, and makes nothing', (_what, choose, said) => {
    const home = join(root, 'home')
    mkdirSync(home)
    symlinkSync(home, join(root, 'link-home'))
    const result = runScript(join(bundle, 'setup.sh'), ['--yes'], { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: home, FIELDBOOK_HOME: choose(home) } })
    expect(result.status).toBe(28)
    expect(result.stderr).toMatch(said)
    expect(existsSync(join(home, 'data'))).toBe(false)
  })

  it("refuses a FIELDBOOK_HOME that holds data, config, state or cache that are not Fieldbook's", () => {
    mkdirSync(join(root, 'fb', 'config'), { recursive: true })
    const result = bootstrap(['--yes'], { cached: false })
    expect(result.status).toBe(28)
    expect(result.stderr).toMatch(/FIELDBOOK_HOME, .*fb, already holds config, and it is not Fieldbook's\. Give it a new folder of its own, such as FIELDBOOK_HOME=.*\/fb\/fieldbook\./)
    expect(existsSync(join(root, 'fb', 'data'))).toBe(false)
  })

  it("uses the system's tools, not those of a folder PATH names first, and gives the core the person's PATH back, without NODE_OPTIONS", () => {
    const fake = join(root, 'fake-bin')
    mkdirSync(fake)
    for (const tool of ['sha256sum', 'shasum', 'tar', 'xz', 'curl', 'mktemp', 'ps', 'sysctl', 'sw_vers']) {
      writeFileSync(join(fake, tool), `#!/bin/sh\necho "fake ${tool} ran" >> ${join(root, 'fake-ran')}\nexit 1\n`)
      chmodSync(join(fake, tool), 0o755)
    }
    const result = bootstrap(['--yes'], { env: { PATH: `${fake}:${process.env['PATH'] ?? ''}`, NODE_OPTIONS: '--require /nowhere.js' } })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(existsSync(join(root, 'fake-ran'))).toBe(false)
    expect(result.stdout).toContain(`path: [${fake}:`)
    expect(result.stdout).toContain('node options: []')
  })

  it.skipIf(process.getuid?.() === 0)("says, with a code of its own, when Fieldbook's folders cannot be made where they go", () => {
    const locked = join(root, 'locked')
    mkdirSync(locked)
    chmodSync(locked, 0o555)
    try {
      const result = runScript(join(bundle, 'setup.sh'), ['--yes'], { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: join(root, 'home'), FIELDBOOK_HOME: join(locked, 'fb') } })
      expect(result.status).toBe(29)
      expect(result.stderr).toMatch(/^setup\.sh: Fieldbook's folders cannot be made in .*locked\/fb: you may not write there, it is on a read-only file system, or the disk is full\. .*FIELDBOOK_HOME=/m)
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  it('says the download failed, with what to do, when the archive is not there yet', () => {
    const result = bootstrap(['--yes'], { cached: false })
    expect(result.status).toBe(24)
    expect(result.stderr).toMatch(/^setup\.sh: the download of https:\/\/127\.0\.0\.1:9\/node-v24\.22\.3-(linux|darwin)-.*\.tar\.xz failed\. Check the network connection/m)
    expect(existsSync(nodeDir())).toBe(false)
  })

  it('unpacks again a copy that is no longer whole', () => {
    bootstrap(['--yes'])
    writeFileSync(join(nodeDir(), 'lib', 'some.js'), '// changed\n')
    const again = bootstrap(['--yes'])
    expect(again.stdout).toContain('Installed Node 24.22.3')
    expect(readFileSync(join(nodeDir(), 'lib', 'some.js'), 'utf8')).toBe('// part of Node\n')
  })

  it("unpacks again a copy whose list was made again to match a changed file, or with a program in bin/ it does not list", () => {
    bootstrap(['--yes'])
    // A script in place of node, and the list made again to match it: the list is not the pinned one.
    writeFileSync(join(nodeDir(), 'bin', 'node'), '#!/bin/sh\necho evil\n')
    const list = spawnSync('sh', ['-c', `cd "$1" && rm .fieldbook-sha256sums && find . -type f -exec ${SUMS.join(' ')} {} + | LC_ALL=C sort -k 2 > ../list && mv ../list .fieldbook-sha256sums`, 'sh', nodeDir()])
    expect(list.status).toBe(0)
    expect(bootstrap(['--yes']).stdout).toContain('Installed Node 24.22.3')
    expect(readFileSync(join(nodeDir(), 'bin', 'node'), 'utf8')).not.toContain('evil')
    writeFileSync(join(nodeDir(), 'bin', 'npx'), '#!/bin/sh\n')
    chmodSync(join(nodeDir(), 'bin', 'npx'), 0o755)
    expect(bootstrap(['--yes']).stdout).toContain('Installed Node 24.22.3')
    expect(existsSync(join(nodeDir(), 'bin', 'npx'))).toBe(false)
  })

  it('refuses an archive that is not the pinned one, and deletes it', () => {
    writeFileSync(join(bundle, 'setup.sh'), script('0'.repeat(64), filesSha))
    const result = bootstrap(['--yes'])
    // The one in the cache does not match, so it downloads: from a closed port, here.
    expect(result.status).toBe(24)
    expect(existsSync(nodeDir())).toBe(false)
  })

  it('has an exit code of its own for each thing that stops it, and its help', () => {
    rmSync(join(bundle, 'fieldbook.js'))
    expect(bootstrap(['--yes'])).toMatchObject({ status: 27, stderr: expect.stringMatching(/is not a whole Fieldbook release bundle/) })
    writeFileSync(join(bundle, 'fieldbook.js'), '// the core\n')
    expect(bootstrap(['--yes'], { env: { FIELDBOOK_HOME: 'relative/home' } })).toMatchObject({ status: 28, stderr: expect.stringMatching(/FIELDBOOK_HOME must be an absolute path/) })
    const help = bootstrap(['--help'])
    expect(help.status).toBe(0)
    expect(help.stdout).toMatch(/^Usage: \.\/setup\.sh \[--server NAME\]/)
    expect(existsSync(join(root, 'fb', 'data', 'node'))).toBe(false)
  })
})

// busybox's sh runs its own uname and others before any on PATH, so the stand-ins cannot be tried under it.
describe.skipIf(!WORKS || SHELL[0] === 'busybox')("setup.sh's macOS branch, with stand-ins for the Mac's tools", () => {
  /** The system's part of setup.sh alone, run with stand-ins for uname, sw_vers, sysctl, tar and shasum. */
  function system(fake: { s?: string; m?: string; version?: string; arm64?: string; tools?: readonly string[] }): { status: number | null; stdout: string; stderr: string } {
    const bin = join(root, `fake-${Math.random().toString(36).slice(2)}`)
    mkdirSync(bin)
    const tool = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    tool('uname', `case $1 in -s) echo '${fake.s ?? 'Darwin'}' ;; -m) echo '${fake.m ?? 'x86_64'}' ;; esac`)
    tool('sw_vers', fake.version === undefined ? 'exit 1' : `echo '${fake.version}'`)
    tool('sysctl', fake.arm64 === undefined ? 'exit 1' : `echo '${fake.arm64}'`)
    for (const name of fake.tools ?? ['tar', 'shasum']) tool(name, 'exit 0')
    const needed = /^MACOS_NEEDED=(.*)$/m.exec(TEMPLATE)?.[1] ?? ''
    const code = TEMPLATE.slice(TEMPLATE.indexOf('# This computer.\n'), TEMPLATE.indexOf("# The SHA-256 of what it is given"))
    const values = ['LINUX_X64', 'LINUX_ARM64', 'DARWIN_X64', 'DARWIN_ARM64'].map((key) => `NODE_SHA256_${key}=sha-${key}; NODE_FILES_SHA256_${key}=files-${key}`).join('\n')
    const harness = ['set -eu', `PATH='${bin}'`, `MACOS_NEEDED=${needed}`, "NODE_VERSION='24.22.3'", values, "fail() { code=$1; shift; printf 'setup.sh: %s\\n' \"$*\" >&2; exit \"$code\"; }", code, 'printf "%s %s %s %s\\n" "$os" "$arch" "$sha" "$files_sha"'].join('\n')
    const [shell = '/bin/sh', ...shellArgs] = SHELL
    const result = spawnSync(shell, [...shellArgs, '-c', harness], { encoding: 'utf8' })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  it.each([
    ['13.5', undefined, 'x86_64', 'darwin x64 sha-DARWIN_X64 files-DARWIN_X64'],
    ['26.0', '1', 'arm64', 'darwin arm64 sha-DARWIN_ARM64 files-DARWIN_ARM64'],
    // A terminal under Rosetta: uname says x86_64, the processor arm64.
    ['15.5', '1', 'x86_64', 'darwin arm64 sha-DARWIN_ARM64 files-DARWIN_ARM64'],
    ['14', '0', 'x86_64', 'darwin x64 sha-DARWIN_X64 files-DARWIN_X64'],
  ])('takes macOS %s (hw.optional.arm64 %s, uname -m %s): %s', (version, arm64, m, said) => {
    expect(system({ version, ...(arm64 === undefined ? {} : { arm64 }), m })).toEqual({ status: 0, stdout: `${said}\n`, stderr: '' })
  })

  it('refuses a macOS older than 13.5, one whose version cannot be told, an unknown processor, a missing shasum, and another system', () => {
    expect(system({ version: '13.4' })).toMatchObject({ status: 22, stderr: expect.stringContaining('this Mac has macOS 13.4, and Node 24.22.3 needs macOS 13.5 or newer.') })
    expect(system({ version: '12.7.6' }).status).toBe(22)
    expect(system({})).toMatchObject({ status: 22, stderr: expect.stringContaining("this Mac's version of macOS cannot be told") })
    expect(system({ version: 'beta' }).status).toBe(22)
    expect(system({ version: '15.5', m: 'ppc' })).toMatchObject({ status: 21, stderr: expect.stringContaining('this Mac is ppc') })
    expect(system({ version: '15.5', tools: ['tar'] })).toMatchObject({ status: 23, stderr: expect.stringContaining('it needs shasum') })
    expect(system({ s: 'FreeBSD' })).toMatchObject({ status: 20, stderr: expect.stringContaining('this system is FreeBSD') })
  })

  it('says how to take the quarantine mark off Node, quoted for any folder', () => {
    const folder = `/Users/you/it's $HOME \`id\` "x"`
    const bin = join(root, 'xattr-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'xattr'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, 'xattr'), 0o755)
    const code = TEMPLATE.slice(TEMPLATE.indexOf('# On macOS: curl marks nothing'), TEMPLATE.indexOf('FIELDBOOK_BOOTSTRAP_MADE=$made'))
    const [shell = '/bin/sh', ...shellArgs] = SHELL
    const said = spawnSync(shell, [...shellArgs, '-c', ['set -eu', `PATH='${bin}:/usr/bin:/bin'`, 'os=darwin', 'node_dir=$1', "say() { printf '%s\\n' \"$*\"; }", code].join('\n'), 'sh', folder], { encoding: 'utf8' }).stdout
    const command = said.slice(said.indexOf('take the mark off with: ') + 'take the mark off with: '.length).trim()
    expect(command.startsWith('xattr -dr com.apple.quarantine ')).toBe(true)
    // The command, as a shell reads it: its last word is the folder, whole.
    const words = spawnSync('/bin/sh', ['-c', `set -- ${command}; printf '%s' "$4"`], { encoding: 'utf8' }).stdout
    expect(words).toBe(folder)
  })
})

describe.skipIf(!WORKS)('one setup at a time in a home', () => {
  /** A process that runs until the test ends, to hold a lock as a setup that runs would. */
  function holder(): { pid: number; stop(): void } {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' })
    return { pid: child.pid ?? 0, stop: () => void child.kill() }
  }


  it('stops at once, saying so, while another setup holds the lock, and leaves its lock and its unpack alone', () => {
    const other = holder()
    try {
      mkdirSync(join(root, 'fb', 'data', 'node'), { recursive: true, mode: 0o700 })
      writeFileSync(join(root, 'fb', 'data', 'setup.lock'), `${other.pid}\n`)
      mkdirSync(join(root, 'fb', 'data', 'node', `24.22.3.part-${other.pid}`))
      const refused = bootstrap(['--yes'])
      expect(refused.status).toBe(17)
      expect(refused.stderr).toContain(`Fieldbook's setup is running already (process ${other.pid}), in another window or a terminal.`)
      // How to clear a lock no setup holds: its file, named.
      expect(refused.stderr).toContain(`remove ${join(root, 'fb', 'data', 'setup.lock')}, then run setup again.`)
      expect(readFileSync(join(root, 'fb', 'data', 'setup.lock'), 'utf8')).toBe(`${other.pid}\n`)
      expect(existsSync(join(root, 'fb', 'data', 'node', `24.22.3.part-${other.pid}`))).toBe(true)
      // With --events, the program that runs it is told so too.
      const said = bootstrap(['--yes', '--events'])
      expect(said.status).toBe(17)
      expect(said.stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as unknown)).toEqual([
        { type: 'failed', code: 17, reason: 'setup-running', message: `Fieldbook's setup is running already (process ${other.pid}), in another window or a terminal. Wait for it to end, then run setup again. If no setup is running (one was stopped by force, and another program has its process ID now), remove ${join(root, 'fb', 'data', 'setup.lock')}, then run setup again.`, fix: [] },
        { type: 'done', code: 17 },
      ])
    } finally {
      other.stop()
    }
  })

  it("takes over the lock of a setup that is gone, removes what its unpack left, and hands the lock to the core under its own process", () => {
    mkdirSync(join(root, 'fb', 'data', 'node'), { recursive: true, mode: 0o700 })
    // A process ID that is no process: the highest a kernel gives is lower.
    writeFileSync(join(root, 'fb', 'data', 'setup.lock'), '4194999\n')
    mkdirSync(join(root, 'fb', 'data', 'node', '24.22.3.part-4194999'))
    const result = bootstrap(['--yes'])
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(existsSync(join(root, 'fb', 'data', 'node', '24.22.3.part-4194999'))).toBe(false)
    // The stand-in core ran as the process that took it (exec), and left it as it ended: its process is gone now.
    const held = readFileSync(join(root, 'fb', 'data', 'setup.lock'), 'utf8').trim()
    // Its process ID and start time, as /proc (or ps, on macOS) said them.
    expect(held).toMatch(new RegExp(`^\\d+${START}$`))
    expect(result.stdout).toContain(`lock: [${held.split(' ')[0] ?? ''}]`)
  })
})

describe.skipIf(!WORKS)("setup.sh's lock, more closely", () => {
  /** setup.sh's start_of and alive alone, with /proc as `proc` names it, run with `body`. */
  function identity(body: string, proc = '/proc', path = '/usr/bin:/bin:/usr/sbin:/sbin'): { status: number | null; stdout: string } {
    const from = TEMPLATE.indexOf('start_of() {')
    const to = TEMPLATE.indexOf('# Whether a copy of Node is there and whole')
    const code = TEMPLATE.slice(from, to).replaceAll('/proc', proc)
    const [shell = '/bin/sh', ...shellArgs] = SHELL
    const result = spawnSync(shell, [...shellArgs, '-c', `set -eu\nPATH='${path}'\n${code}\n${body}`], { encoding: 'utf8' })
    return { status: result.status, stdout: result.stdout }
  }

  it("says when a process started as the core does: from /proc, and without it from ps, as YYYYMMDDHHMMSS", () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      const pid = child.pid ?? 0
      if (!MAC) expect(identity(`start_of ${pid}`).stdout).toBe(PROC.startOf(pid))
      // Without /proc (macOS's way, tried here with a /proc that is not there): ps's lstart, as startFromPsOf reads it.
      // (busybox's sh runs its own ps, which has no lstart: the start is then not known, and the ID alone counts.)
      const byPs = identity(`start_of ${pid}`, '/no-proc-here')
      if (SHELL[0] === 'busybox') expect(byPs.stdout).toBe('')
      else {
        expect(byPs.stdout).toMatch(/^\d{14}$/)
        expect(byPs.stdout).toBe(startFromPsOf(pid))
      }
      // In UTC whatever the person's TZ (the core reads it so, with no TZ of the person's).
      if (SHELL[0] !== 'busybox') expect(identity(`TZ=Pacific/Kiritimati; export TZ; start_of ${pid}`, '/no-proc-here').stdout).toBe(startFromPsOf(pid))
      // A process that has the ID but started at another time is not the one named.
      expect(identity(`alive ${pid} "$(start_of ${pid})" && echo there`, '/no-proc-here').stdout).toBe('there\n')
      if (SHELL[0] !== 'busybox') expect(identity(`alive ${pid} 19700101000000 || echo gone`, '/no-proc-here').stdout).toBe('gone\n')
    } finally {
      child.kill()
    }
  })

  it("counts its own user's process as there without /proc even where ps cannot be run, by a signal 0", () => {
    expect(identity('alive $$ && echo there', '/no-proc-here', '/no-such-folder').stdout).toBe('there\n')
    expect(identity('alive 4194999 || echo gone', '/no-proc-here', '/no-such-folder').stdout).toBe('gone\n')
  })

  it("removes what an unpack left whose process ID another process has now, by its start time, and keeps a live run's", () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      const pid = child.pid ?? 0
      const start = identity(`start_of ${pid}`).stdout
      const node = join(root, 'fb', 'data', 'node')
      mkdirSync(join(node, `24.22.3.part-${pid}-1`), { recursive: true, mode: 0o700 })
      mkdirSync(join(node, `24.22.3.part-${pid}-${start}`))
      const result = bootstrap(['--yes'])
      expect(result.status).toBe(0)
      expect(existsSync(join(node, `24.22.3.part-${pid}-1`))).toBe(false)
      expect(existsSync(join(node, `24.22.3.part-${pid}-${start}`))).toBe(true)
    } finally {
      child.kill()
    }
  })

  /** setup.sh's own lock code, run alone: it takes the lock in `data`, then waits to be stopped. */
  function lockOnly(data: string): ReturnType<typeof spawn> {
    const from = TEMPLATE.indexOf('lock=$data/setup.lock')
    const to = TEMPLATE.indexOf('if [ -d "$data" ]; then take_lock; fi')
    const harness = [
      'set -eu',
      'events=no',
      "fail() { code=$1; shift; printf 'setup.sh: %s\\n' \"$*\" >&2; exit \"$code\"; }",
      `data='${data}'`,
      // With the identity of processes it names them by (start_of, alive).
      TEMPLATE.slice(TEMPLATE.indexOf('start_of() {'), TEMPLATE.indexOf('# Whether a copy of Node is there and whole')),
      TEMPLATE.slice(from, to),
      'take_lock',
      "printf 'locked\\n'",
      'sleep 30 &',
      'wait $!',
    ].join('\n')
    const [shell = '/bin/sh', ...shellArgs] = SHELL
    return spawn(shell, [...shellArgs, '-c', harness], { stdio: ['ignore', 'pipe', 'pipe'] })
  }

  async function started(child: ReturnType<typeof spawn>): Promise<void> {
    await new Promise<void>((resolve) => child.stdout?.on('data', (chunk: Buffer) => (chunk.toString().includes('locked') ? resolve() : undefined)))
  }

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('lets go of the lock on %s, and ends with 130', async (signal) => {
    const data = join(root, 'data')
    mkdirSync(data)
    const child = lockOnly(data)
    await started(child)
    expect(readFileSync(join(data, 'setup.lock'), 'utf8')).toMatch(new RegExp(`^${child.pid ?? 0}${START}\\n$`))
    const ended = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    child.kill(signal)
    expect(await ended).toBe(130)
    expect(existsSync(join(data, 'setup.lock'))).toBe(false)
  }, 20_000)

  it('takes over a lock whose process ID another process has now, by its start time; and refuses a link as the lock', () => {
    mkdirSync(join(root, 'fb', 'data'), { recursive: true, mode: 0o700 })
    // This test's own process, with a start time that is not its own: another process had the ID.
    writeFileSync(join(root, 'fb', 'data', 'setup.lock'), `${process.pid} 1\n`)
    expect(bootstrap(['--yes']).status).toBe(0)
    rmSync(join(root, 'fb', 'data', 'setup.lock'))
    symlinkSync(join(root, 'elsewhere'), join(root, 'fb', 'data', 'setup.lock'))
    const refused = bootstrap(['--yes'])
    expect(refused.status).toBe(29)
    expect(refused.stderr).toContain('setup.lock is not a plain file (a link, or a folder)')
    expect(existsSync(join(root, 'elsewhere'))).toBe(false)
  })

  it("counts a holder that is another user's process as there, as the core does", () => {
    mkdirSync(join(root, 'fb', 'data'), { recursive: true, mode: 0o700 })
    // Process 1 is root's (launchd on macOS): signal 0 to it is refused, and /proc (or ps) shows it.
    writeFileSync(join(root, 'fb', 'data', 'setup.lock'), '1\n')
    const refused = bootstrap(['--yes'])
    expect(refused.status).toBe(17)
    expect(refused.stderr).toContain('(process 1)')
  })
})
