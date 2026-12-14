// The macOS sandbox script (seatbelt-runner.ts): its text, and what it hands sandbox-exec, run by this system's sh with
// a stand-in for sandbox-exec that prints what it was given. The profile's enforcement needs macOS itself:
// test/integration/seatbelt.test.ts, which CI runs on a macOS runner.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fieldbookPaths } from '../src/paths.ts'
import { anyCase, isSeatbeltRunner, MKTEMP_SHIM, protectedRule, sandboxTempFolder, seatbeltFolders, seatbeltPaths, seatbeltProfileRules, seatbeltRunnerCommand, seatbeltRunnerScript } from '../src/seatbelt-runner.ts'
import type { SeatbeltRunnerOptions } from '../src/seatbelt-runner.ts'
import { testFolder } from './test-folder.ts'

const HOME_PATHS = fieldbookPaths({ HOME: '/Users/YOU' }, { isPrivateFolder: () => false })
const OPTIONS: SeatbeltRunnerOptions = { kind: 'seatbelt', sandboxExecPath: '/usr/bin/sandbox-exec', ...seatbeltFolders(HOME_PATHS), network: 'ask' }

describe("seatbeltFolders: Fieldbook's folders, as the profile treats them", () => {
  it('hides the five folders (the run folder wherever it is), keeps Node and dsh readable, and puts the temp folders in the data folder', () => {
    expect(seatbeltFolders(HOME_PATHS)).toEqual({
      hiddenFolders: ['/Users/YOU/.local/share/fieldbook', '/Users/YOU/.config/fieldbook', '/Users/YOU/.local/state/fieldbook', '/Users/YOU/.cache/fieldbook'],
      readableFolders: ['/Users/YOU/.local/share/fieldbook/node', '/Users/YOU/.local/share/fieldbook/dsh'],
      tempFolder: '/Users/YOU/.local/share/fieldbook/tmp',
    })
    // A runtime folder outside the data folder (in /tmp, say, which Linux's script empties whole) is hidden on its own
    // here. A folder that is not there, so that no link on the way is followed: /tmp is a link to /private/tmp on macOS.
    const inTmp = fieldbookPaths({ HOME: '/Users/YOU', XDG_RUNTIME_DIR: '/no-such-folder/rt' }, { isPrivateFolder: () => true })
    expect(inTmp.runDir.startsWith('/no-such-folder/rt/fieldbook-')).toBe(true)
    expect(seatbeltFolders(inTmp).hiddenFolders).toContain(inTmp.runDir)
    expect(seatbeltFolders(fieldbookPaths({ FIELDBOOK_HOME: '/srv/fb' }))).toEqual({
      hiddenFolders: ['/srv/fb/data', '/srv/fb/config', '/srv/fb/state', '/srv/fb/cache'],
      readableFolders: ['/srv/fb/data/node', '/srv/fb/data/dsh'],
      tempFolder: '/srv/fb/data/tmp',
    })
    expect(sandboxTempFolder({ dataDir: '/x' })).toBe('/x/tmp')
  })

  it('names the folders as the system does, links followed: Seatbelt compares resolved paths', () => {
    const real = mkdtempSync(join(testFolder(), 'fieldbook-real-'))
    const link = `${real}-link`
    symlinkSync(real, link)
    try {
      const folders = seatbeltFolders(fieldbookPaths({ FIELDBOOK_HOME: link }))
      expect(folders.hiddenFolders).toEqual(['data', 'config', 'state', 'cache'].map((name) => join(real, name)))
      expect(folders.tempFolder).toBe(join(real, 'data', 'tmp'))
    } finally {
      rmSync(link)
      rmSync(real, { recursive: true })
    }
  })
})

describe('the profile', () => {
  it('names a name in any case, with what a regular expression treats specially escaped', () => {
    expect(anyCase('.git')).toBe('\\.[Gg][Ii][Tt]')
    expect(anyCase('.code-workspace')).toBe('\\.[Cc][Oo][Dd][Ee]\\-[Ww][Oo][Rr][Kk][Ss][Pp][Aa][Cc][Ee]')
  })

  it('denies everything it does not allow, reads all but the hidden folders, and gives the network only with "allow"', () => {
    const rules = seatbeltProfileRules(OPTIONS)
    expect(rules.head.slice(0, 2)).toEqual(['(version 1)', '(deny default)'])
    // Every read, then no terminal but its own: never another of the person's, nor a new pseudo-terminal.
    expect(rules.head.slice(-3)).toEqual(['(allow file-read*)', '(deny file-read* (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/pty") (literal "/dev/ptmx"))', '(allow file-read* file-write* file-ioctl (literal "/dev/tty"))'])
    expect(rules.head.join('\n')).not.toMatch(/network|lsopen|appleevent|SecurityServer|launchservices|pasteboard|pseudo-tty|ttys\[0-9\]\+\$"\)\)\s*$/)
    // Nothing of other processes: their information (proc_pidpath), their arguments and environment (KERN_PROCARGS2).
    expect(rules.head).toEqual(expect.arrayContaining(['(deny process-info*)', '(allow process-info* (target same-sandbox))', '(allow signal (target same-sandbox))', '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))']))
    expect(rules.head.indexOf('(deny process-info*)')).toBeLessThan(rules.head.indexOf('(allow process-info* (target same-sandbox))'))
    expect(rules.head.indexOf('(allow sysctl-read)')).toBeLessThan(rules.head.indexOf('(deny sysctl-read (sysctl-name-prefix "kern.procargs"))'))
    expect(rules.folders).toEqual([
      '(deny file-read* file-write* (subpath (param "H0")) (subpath (param "H1")) (subpath (param "H2")) (subpath (param "H3")))',
      // /Users, /Users/YOU, ~/.local, ~/.local/share, ~/.local/state, ~/.config, ~/.cache: none may be moved or removed.
      '(deny file-write* (literal (param "A0")) (literal (param "A1")) (literal (param "A2")) (literal (param "A3")) (literal (param "A4")) (literal (param "A5")) (literal (param "A6")))',
      '(allow file-read-metadata (literal (param "M0")) (literal (param "M1")))',
      '(allow file-read* (subpath (param "N0")) (subpath (param "N1")))',
      '(allow file-read* file-write* (subpath (param "TMP")))',
      '(allow file-read* (subpath (param "BIN")))',
    ])
    expect(seatbeltPaths(OPTIONS)).toEqual({
      hidden: ['/Users/YOU/.local/share/fieldbook', '/Users/YOU/.config/fieldbook', '/Users/YOU/.local/state/fieldbook', '/Users/YOU/.cache/fieldbook'],
      readable: ['/Users/YOU/.local/share/fieldbook/node', '/Users/YOU/.local/share/fieldbook/dsh'],
      above: ['/Users/YOU/.local/share', '/Users/YOU/.local', '/Users/YOU', '/Users', '/Users/YOU/.config', '/Users/YOU/.local/state', '/Users/YOU/.cache'],
      onTheWay: ['/Users/YOU/.local/share/fieldbook', '/Users/YOU/.local/share/fieldbook/tmp'],
    })
    expect(rules.network).toEqual([])
    expect(seatbeltProfileRules({ ...OPTIONS, network: 'per-site' }).network).toEqual([])
    expect(seatbeltProfileRules({ ...OPTIONS, network: 'allow' }).network.join('\n')).toMatch(/\(allow network-outbound \(remote ip "\*:\*"\)\)[\s\S]*mDNSResponder[\s\S]*trustd/)
    expect(seatbeltProfileRules({ ...OPTIONS, network: 'allow' }).network.join('\n')).not.toMatch(/unix-socket \(path-regex|subpath/)
  })

  it('protects .git at any depth and the editor and tool files at the top, in any case', () => {
    expect(protectedRule(0)).toBe(
      '(deny file-write* (require-all (subpath (param "W0")) (regex #"/\\.[Gg][Ii][Tt](/|$)"))' +
        ' (regex (string-append "^" (param "E0") #"/(\\.[Vv][Ss][Cc][Oo][Dd][Ee]|\\.[Ee][Nn][Vv][Rr][Cc]|\\.[Dd][Ee][Vv][Cc][Oo][Nn][Tt][Aa][Ii][Nn][Ee][Rr]|\\.[Dd][Ee][Vv][Cc][Oo][Nn][Tt][Aa][Ii][Nn][Ee][Rr]\\.[Jj][Ss][Oo][Nn]|\\.[Hh][Uu][Ss][Kk][Yy])(/|$)"))' +
        ' (regex (string-append "^" (param "E0") #"/[^/]*\\.[Cc][Oo][Dd][Ee]\\-[Ww][Oo][Rr][Kk][Ss][Pp][Aa][Cc][Ee]$")))',
    )
  })
})

describe("the profile's rule for .git at any depth (N1)", () => {
  // The rule's own regular expression, as Seatbelt has it: the same in JavaScript's syntax.
  const source = /\(regex #"([^"]+)"\)\)/.exec(protectedRule(0))?.[1] ?? ''
  const rule = new RegExp(source)

  it('refuses a .git made, or moved into the name, at any depth and in any case, and what is in one', () => {
    expect(source).toBe('/\\.[Gg][Ii][Tt](/|$)')
    for (const path of ['/p/.git', '/p/docs/.git', '/p/a/b/c/.GIT', '/p/web/.Git', '/p/docs/.git/config', '/p/x/.git/hooks/pre-commit']) expect(rule.test(path), path).toBe(true)
  })

  it('leaves names that only begin with .git, and the folder a .git is moved aside to', () => {
    for (const path of ['/p/.gitignore', '/p/docs/.gitattributes', '/p/.github/workflows/ci.yml', '/p/docs/.git.fieldbook-quarantine-20261205T171850Z-0a1b2c3d/config', '/p/git/x']) expect(rule.test(path), path).toBe(false)
  })
})

describe('seatbeltRunnerScript: the text', () => {
  it('is run as /bin/sh -c <script> fieldbook-sandbox, and the same for the same options', () => {
    for (const network of ['ask', 'allow', 'per-site', 'every-site'] as const) {
      const options = { ...OPTIONS, network, proxy: { portsDir: '/Users/YOU/.local/share/fieldbook/proxy' } }
      const script = seatbeltRunnerScript(options)
      expect(seatbeltRunnerCommand(options)).toEqual(['/bin/sh', '-c', script, 'fieldbook-sandbox'])
      expect(seatbeltRunnerScript({ ...options })).toBe(script)
      const run = spawnSync('/bin/sh', ['-n', '-c', script])
      expect(run.status, network).toBe(0)
    }
    expect(isSeatbeltRunner(OPTIONS)).toBe(true)
    expect(isSeatbeltRunner({ bwrapPath: '/usr/bin/bwrap' })).toBe(false)
  })

  it.each([
    ['sandboxExecPath', 'sandbox-exec'],
    ['tempFolder', 'tmp'],
    ['tempFolder', '/Users/YOU/a\nb'],
  ] as const)('refuses %s %j', (name, path) => {
    expect(() => seatbeltRunnerScript({ ...OPTIONS, [name]: path })).toThrow(`${name} must be an absolute path on one line`)
  })

  it('refuses folders outside the hidden ones, no hidden folders, an unknown setting, and a proxy setting without its folder', () => {
    expect(() => seatbeltRunnerScript({ ...OPTIONS, readableFolders: ['/opt/node'] })).toThrow('each of readableFolders must be in one of hiddenFolders')
    expect(() => seatbeltRunnerScript({ ...OPTIONS, tempFolder: '/tmp/fb' })).toThrow('tempFolder must be in one of hiddenFolders')
    expect(() => seatbeltRunnerScript({ ...OPTIONS, hiddenFolders: [], readableFolders: [], tempFolder: '/x' })).toThrow('hiddenFolders must name')
    expect(() => seatbeltRunnerScript({ ...OPTIONS, network: 'never' as 'ask' })).toThrow('network must be')
    expect(() => seatbeltRunnerScript({ ...OPTIONS, network: 'per-site' })).toThrow('need the folder of the proxy ports')
  })
})

describe('seatbeltRunnerScript: run by sh, with a stand-in for sandbox-exec', () => {
  let root = ''
  const awkward = (): string => join(root, `it's a "dir" with $HOME and \\ and *`)
  const fake = (): string => join(awkward(), "sandbox 'exec")
  const options = (more: Partial<SeatbeltRunnerOptions> = {}): SeatbeltRunnerOptions => ({
    kind: 'seatbelt',
    sandboxExecPath: fake(),
    hiddenFolders: [join(awkward(), 'data'), join(awkward(), 'state $x')],
    readableFolders: [join(awkward(), 'data', 'node')],
    tempFolder: join(awkward(), 'data', 'tmp'),
    network: 'ask',
    getconfPath: getconf(),
    ...more,
  })
  /** A stand-in for getconf: the per-user temp folder FAKE_USER_TEMP names, with a slash at its end, as macOS's. */
  const getconf = (): string => join(awkward(), 'get conf')
  const ports = (): string => join(awkward(), 'data', 'proxy')
  beforeAll(() => {
    root = mkdtempSync(join(testFolder(), 'fieldbook-seatbelt-'))
    mkdirSync(join(awkward(), 'data', 'proxy'), { recursive: true })
    mkdirSync(join(awkward(), 'state $x'))
    writeFileSync(
      fake(),
      [
        '#!/bin/sh',
        "for a do printf '%s\\0' \"$a\"; done",
        "printf 'TMPDIR=%s\\0' \"${TMPDIR-}\"",
        'if [ -d "${TMPDIR-}" ]; then printf \'TMPDIR-there\\0\'; fi',
        "printf 'SSH_AUTH_SOCK=%s\\0' \"${SSH_AUTH_SOCK-unset}\"",
        "printf 'HTTP_PROXY=%s\\0' \"${HTTP_PROXY-unset}\"",
        "printf 'NO_PROXY=%s\\0' \"${NO_PROXY-unset}\"",
        "printf 'PATH=%s\\0' \"${PATH-unset}\"",
        "printf 'xcrun_db=%s\\0' \"${xcrun_db-unset}\"",
        "printf 'npm_config_package_import_method=%s\\0' \"${npm_config_package_import_method-unset}\"",
        "printf 'pnpm_config_package_import_method=%s\\0' \"${pnpm_config_package_import_method-unset}\"",
        "printf 'UV_LINK_MODE=%s\\0' \"${UV_LINK_MODE-unset}\"",
        "printf 'PNPM_CONFIG_PACKAGE_IMPORT_METHOD=%s\\0' \"${PNPM_CONFIG_PACKAGE_IMPORT_METHOD-unset}\"",
        'if [ -L "${xcrun_db-}" ]; then printf \'XCRUN_COPY=link\\0\'; elif [ -f "${xcrun_db-}" ]; then printf \'XCRUN_COPY=%s\\0\' "$(cat "$xcrun_db")"; fi',
        "fds=''",
        'for f in /dev/fd/*; do n=${f##*/}; if [ -e "$f" ]; then fds="$fds $n"; fi; done',
        "printf 'FDS=%s\\0' \"$fds\"",
        'exit ${FAKE_EXIT:-0}',
        '',
      ].join('\n'),
    )
    chmodSync(fake(), 0o755)
    writeFileSync(getconf(), ['#!/bin/sh', '[ "$1" = DARWIN_USER_TEMP_DIR ] && [ -n "${FAKE_USER_TEMP-}" ] || exit 1', 'printf \'%s/\\n\' "$FAKE_USER_TEMP"', ''].join('\n'))
    chmodSync(getconf(), 0o755)
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  interface Ran {
    readonly status: number | null
    readonly stderr: string
    /** sandbox-exec's arguments before the command: the profile, and the parameters by name. */
    readonly profile: string
    readonly parameters: Record<string, string>
    readonly command: string[]
    readonly env: Record<string, string>
    readonly flags: string[]
  }

  function run(args: readonly string[], more: Partial<SeatbeltRunnerOptions> = {}, env: Record<string, string | undefined> = {}): Ran {
    const [shell = '', ...rest] = seatbeltRunnerCommand(options(more))
    const result = spawnSync(shell, [...rest, ...args], { encoding: 'utf8', timeout: 10_000, env: { PATH: '/usr/bin:/bin', SSH_AUTH_SOCK: '/agent.sock', ...env } })
    const printed = result.stdout === '' ? [] : result.stdout.split('\0').slice(0, -1)
    const parameters: Record<string, string> = {}
    let profile = ''
    let at = 0
    for (; at < printed.length && printed[at] !== '--'; at += 1) {
      if (printed[at] === '-p') profile = printed[(at += 1)] ?? ''
      else if (printed[at] === '-D') {
        const value = printed[(at += 1)] ?? ''
        parameters[value.slice(0, value.indexOf('='))] = value.slice(value.indexOf('=') + 1)
      }
    }
    const rest2 = printed.slice(at + 1)
    const tail = rest2.findIndex((word) => word.startsWith('TMPDIR='))
    const command = tail < 0 ? rest2 : rest2.slice(0, tail)
    const after = tail < 0 ? [] : rest2.slice(tail)
    const envOut: Record<string, string> = {}
    const flags: string[] = []
    for (const line of after) {
      if (line.includes('=')) envOut[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1)
      else flags.push(line)
    }
    return { status: result.status, stderr: result.stderr, profile, parameters, command, env: envOut, flags }
  }

  const DSH_RO = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  const dshWrite = (...roots: string[]): string[] => [...DSH_RO, '--tmpfs', '/tmp', ...roots.flatMap((folder) => ['--bind', folder, folder])]
  const COMMAND = ['sh', '-c', 'echo "$@"', 'x', '--', '', "it's", 'two\nlines', '$HOME', '*', '"quoted"', '--bind', '/tmp', '/tmp']

  it("hands sandbox-exec the profile, each path as a parameter, and the command as it was, in a temp folder of the command's own", () => {
    const project = '/Users/YOU/my project (1)'
    const result = run([...dshWrite(project), '--', ...COMMAND])
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.command).toEqual(COMMAND)
    expect(result.parameters).toMatchObject({
      H0: join(awkward(), 'data'),
      H1: join(awkward(), 'state $x'),
      N0: join(awkward(), 'data', 'node'),
      W0: project,
      E0: '/Users/YOU/my project \\(1\\)',
    })
    expect(result.parameters['TMP']?.startsWith(`${join(awkward(), 'data', 'tmp')}/`)).toBe(true)
    expect(result.env['TMPDIR']).toBe(result.parameters['TMP'])
    expect(result.flags).toContain('TMPDIR-there')
    // xcrun's cache, in it (there is none to copy here, unless this is a Mac).
    expect(result.env['xcrun_db']).toBe(`${result.parameters['TMP']}/xcrun_db`)
    // Removed when the command ended.
    expect(readdirSync(join(awkward(), 'data', 'tmp'))).toEqual([])
    expect(result.profile).toContain('(allow file-write* (subpath (param "W0")))')
    expect(result.profile).toContain(protectedRule(0))
    expect(result.profile.indexOf('(param "W0")))')).toBeLessThan(result.profile.indexOf('(param "H0")'))
    expect(result.profile.indexOf(protectedRule(0))).toBeGreaterThan(result.profile.indexOf('(param "TMP")'))
    expect(result.profile).not.toMatch(/network/)
    expect(result.profile).not.toContain(project)
    expect(result.env['SSH_AUTH_SOCK']).toBe('unset')
    expect(result.env['HTTP_PROXY']).toBe('unset')
  })

  it("runs no command that could write in the home folder, one that holds it, or one of Fieldbook's folders or one that holds it, by what each folder is", () => {
    const home = join(awkward(), 'home')
    mkdirSync(join(home, 'projects', 'app'), { recursive: true })
    const link = join(root, 'to-home')
    symlinkSync(home, link)
    const refused = (from: string, holds: string): string =>
      `fieldbook-sandbox: commands would be able to write in ${from}, which is or holds ${holds} (the home folder, or a folder of Fieldbook itself), so the command was not run: open a session in the folder of the project itself\n`
    for (const [folder, holds] of [
      [home, home],
      [link, home],
      [awkward(), home],
      [join(awkward(), 'data'), join(awkward(), 'data')],
    ] as const) {
      const result = run([...dshWrite(folder), '--', 'true'], { home })
      expect(result.status, folder).toBe(1)
      expect(result.stderr).toBe(refused(folder, holds))
      expect(result.command).toEqual([])
    }
    // Without the home folder given, Fieldbook's folders still: the folder that holds them.
    expect(run([...dshWrite(awkward()), '--', 'true']).stderr).toBe(refused(awkward(), join(awkward(), 'data')))
    // A project in the home folder, by any path, runs.
    expect(run([...dshWrite(join(home, 'projects', 'app')), '--', 'true'], { home }).status).toBe(0)
    expect(run([...dshWrite(join(link, 'projects', 'app')), '--', 'true'], { home }).status).toBe(0)
  })

  it('runs no command that could write in the per-user temp folder or one that holds it, whose xcrun cache programs outside the sandbox trust', () => {
    const temp = join(root, 'var', 'folders', 'xy', 'T')
    mkdirSync(join(temp, 'project'), { recursive: true })
    writeFileSync(join(temp, 'xcrun_db'), 'cache')
    const link = join(root, 'to-T')
    symlinkSync(temp, link)
    const env = { FAKE_USER_TEMP: temp }
    for (const folder of [temp, link, join(root, 'var', 'folders'), join(root, 'var')]) {
      const result = run([...dshWrite(folder), '--', 'true'], {}, env)
      expect(result.status, folder).toBe(1)
      expect(result.stderr).toBe(`fieldbook-sandbox: commands would be able to write in ${folder}, which is or holds ${temp} (the per-user temp folder, whose xcrun cache programs outside the sandbox trust), so the command was not run: open a session in the folder of the project itself\n`)
      expect(result.command).toEqual([])
      expect(result.env['XCRUN_COPY']).toBeUndefined()
    }
    // A folder in it runs, and so does one elsewhere; each gets a copy of the cache.
    for (const folder of [join(temp, 'project'), '/p/one']) {
      const result = run([...dshWrite(folder), '--', 'true'], {}, env)
      expect(result.status, folder).toBe(0)
      expect(result.env['xcrun_db']).toBe(`${result.parameters['TMP']}/xcrun_db`)
      expect(result.env['XCRUN_COPY']).toBe('cache')
    }
    // Its cache a link (to a hidden file, say): no copy, and nothing read through it.
    rmSync(join(temp, 'xcrun_db'))
    writeFileSync(join(awkward(), 'data', 'secret'), 'secret')
    symlinkSync(join(awkward(), 'data', 'secret'), join(temp, 'xcrun_db'))
    const linked = run([...dshWrite('/p/one'), '--', 'true'], {}, env)
    expect(linked.status).toBe(0)
    expect(linked.env['XCRUN_COPY']).toBeUndefined()
    rmSync(join(temp, 'xcrun_db'))
    rmSync(join(awkward(), 'data', 'secret'))
    // No per-user temp folder (not a Mac, or getconf says nothing): no copy, xcrun_db still the command's own.
    const none = run([...dshWrite('/p/one'), '--', 'true'])
    expect(none.status).toBe(0)
    expect(none.env['XCRUN_COPY']).toBeUndefined()
    expect(none.env['xcrun_db']).toBe(`${none.parameters['TMP']}/xcrun_db`)
  })

  it('escapes every character a regular expression treats specially in a folder, for its top', () => {
    const project = '/a.b/c(d)[e]{f}+g*h?i|j^k$l\\m'
    expect(run([...dshWrite(project), '--', 'true']).parameters['E0']).toBe('/a\\.b/c\\(d\\)\\[e\\]\\{f\\}\\+g\\*h\\?i\\|j\\^k\\$l\\\\m')
  })

  it('makes a rule for each folder dsh lets commands write in, and none in its read-only modes', () => {
    const two = run([...dshWrite('/p/one', '/p/two'), '--', 'true'])
    expect(two.parameters).toMatchObject({ W0: '/p/one', W1: '/p/two', E0: '/p/one', E1: '/p/two' })
    expect(two.profile).toContain(protectedRule(1))
    const readOnly = run([...DSH_RO, '--', 'true'])
    expect(readOnly.status).toBe(0)
    expect(readOnly.parameters['W0']).toBeUndefined()
    expect(readOnly.profile).not.toMatch(/param "W/)
    expect(readOnly.parameters['TMP']).toBeDefined()
  })

  it('gives the profile the folders on the way to its hidden ones, and the hidden ones on the way to its readable ones', () => {
    const result = run([...dshWrite('/p'), '--', 'true'])
    const paths = seatbeltPaths(options())
    for (const [letter, list] of [['H', paths.hidden], ['N', paths.readable], ['A', paths.above], ['M', paths.onTheWay]] as const) {
      list.forEach((path, index) => expect(result.parameters[`${letter}${String(index)}`], `${letter}${String(index)}`).toBe(path))
    }
    expect(paths.above).toContain(awkward())
    expect(paths.onTheWay).toEqual([join(awkward(), 'data'), join(awkward(), 'data', 'tmp')])
  })

  it('takes a slash off the end of a folder dsh names, so that its top-of-folder rules hold', () => {
    const result = run([...DSH_RO, '--bind', '/p/q//', '/p/q//', '--', 'true'])
    expect(result.status).toBe(0)
    expect(result.parameters).toMatchObject({ W0: '/p/q', E0: '/p/q' })
  })

  it("gives the command its own mktemp, read-only, first on its PATH, which makes files in the command's temp folder", () => {
    const result = run([...dshWrite('/p'), '--', 'true'], {}, { PATH: '/usr/bin:/bin' })
    expect(result.parameters['BIN']).toBe(`${result.parameters['TMP'] ?? ''}-bin`)
    expect(result.env['PATH']).toBe(`${result.parameters['BIN'] ?? ''}:/usr/bin:/bin`)
    expect(readdirSync(join(awkward(), 'data', 'tmp'))).toEqual([])
    // The shim itself, run here with this system's mktemp: in TMPDIR when given no template or folder.
    const bin = mkdtempSync(join(root, 'shim-'))
    writeFileSync(join(bin, 'mktemp'), `${MKTEMP_SHIM.join('\n')}\n`, { mode: 0o755 })
    const temp = mkdtempSync(join(root, 'tmpdir-'))
    // (-t takes a prefix on macOS; GNU's mktemp, here on Linux, reads it otherwise.)
    for (const args of [[], ['-d'], ['-q'], ...(process.platform === 'darwin' ? [['-t', 'x']] : [])]) {
      const made = spawnSync(join(bin, 'mktemp'), args, { encoding: 'utf8', env: { TMPDIR: temp, PATH: '/usr/bin:/bin' } })
      expect(made.status, args.join(' ')).toBe(0)
      expect(made.stdout.startsWith(`${temp}/`), `${args.join(' ')}: ${made.stdout}`).toBe(true)
    }
    const explicit = spawnSync(join(bin, 'mktemp'), [join(root, 'own.XXXX')], { encoding: 'utf8', env: { TMPDIR: temp } })
    expect(explicit.stdout.startsWith(join(root, 'own.'))).toBe(true)
  })

  it.each([
    ['/ as a writable folder', [...DSH_RO, '--bind', '/', '/', '--', 'true']],
    ['a folder with // in it', [...DSH_RO, '--bind', '/p//q', '/p//q', '--', 'true']],
    ['a folder with .. in it', [...DSH_RO, '--bind', '/p/../q', '/p/../q', '--', 'true']],
    ['a folder ending in /.', [...DSH_RO, '--bind', '/p/.', '/p/.', '--', 'true']],
    ['no "--"', [...dshWrite('/p'), 'true']],
    ['an option it does not know', [...DSH_RO, '--unshare-net', '--', 'true']],
    ['options in another order', ['--dev', '/dev', '--ro-bind', '/', '/', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--', 'true']],
    ['a folder bound elsewhere', [...DSH_RO, '--bind', '/p', '/q', '--', 'true']],
    ['a relative folder', [...DSH_RO, '--bind', 'p', 'p', '--', 'true']],
    ['a folder with a line break', [...DSH_RO, '--bind', '/p\nq', '/p\nq', '--', 'true']],
    ['no command', [...dshWrite('/p'), '--']],
    ["dsh's own options left out", [...DSH_RO.slice(0, 3), '--bind', '/p', '/p', '--', 'true']],
  ])('runs nothing with %s', (_what, args) => {
    const result = run(args)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/^fieldbook-sandbox: .*, so the command was not run\n$/)
    expect(result.stderr).not.toMatch(/\n./)
    expect(result.command).toEqual([])
  })

  it("passes the command's exit code on, and removes its temp folder", () => {
    const result = run([...dshWrite('/p'), '--', 'false'], {}, { FAKE_EXIT: '3' })
    expect(result.status).toBe(3)
    expect(readdirSync(join(awkward(), 'data', 'tmp'))).toEqual([])
  })

  it('makes no temp folder where its folder is a link, and runs nothing', () => {
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    const link = join(awkward(), 'state $x', 'tmp')
    symlinkSync(elsewhere, link)
    try {
      const result = run([...dshWrite('/p'), '--', 'true'], { tempFolder: link })
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/temp folders cannot be made/)
      expect(readdirSync(elsewhere)).toEqual([])
    } finally {
      rmSync(link)
    }
  })

  it('closes every descriptor it was given but 0, 1, 2 and 7, those above 9 too', () => {
    const file = join(root, 'secret')
    writeFileSync(file, 'x')
    const [shell = '', ...rest] = seatbeltRunnerCommand(options())
    // Given at 5 and 12, and dsh's 7, to the script.
    const result = spawnSync('/bin/bash', ['-c', 'exec 5<"$1" 12<"$1" 7</dev/null; shift; exec "$@"', 'x', file, shell, ...rest, ...dshWrite('/p'), '--', 'true'], { encoding: 'utf8', timeout: 10_000, env: { PATH: '/usr/bin:/bin' } })
    expect(result.status).toBe(0)
    const fds = /FDS=([^\0]*)/.exec(result.stdout)?.[1]?.trim().split(' ') ?? []
    expect(fds).toContain('7')
    expect(fds).not.toContain('5')
    expect(fds).not.toContain('12')
  })

  describe('with the proxy ("Ask per site" and "Every site")', () => {
    const proxied = (network: 'per-site' | 'every-site' = 'per-site'): Partial<SeatbeltRunnerOptions> => ({ network, proxy: { portsDir: ports() } })
    const SECRET = '0123456789abcdef'.repeat(4)
    beforeAll(() => {
      writeFileSync(join(ports(), 'session-1'), `41234 ${SECRET}\n`)
      writeFileSync(join(ports(), 'zero'), `0 ${SECRET}\n`)
      writeFileSync(join(ports(), 'big'), `65536 ${SECRET}\n`)
      writeFileSync(join(ports(), 'words'), `12a ${SECRET}\n`)
      writeFileSync(join(ports(), 'no-line-end'), `4321 ${SECRET}`)
      writeFileSync(join(ports(), 'no-secret'), '41234\n')
      writeFileSync(join(ports(), 'short-secret'), '41234 abcdef\n')
      writeFileSync(join(ports(), 'upper-secret'), `41234 ${SECRET.toUpperCase()}\n`)
      symlinkSync('session-1', join(ports(), 'linked'))
    })

    it("allows the session's port alone, and names it in the command's proxy variables", () => {
      for (const network of ['per-site', 'every-site'] as const) {
        const result = run([...dshWrite('/p'), '--', 'true'], proxied(network), { DSH_SESSION_ID: 'session-1', HTTP_PROXY: 'http://person:8080' })
        expect(result.status).toBe(0)
        expect(result.parameters['PORT']).toBe('41234')
        expect(result.profile).toContain('(allow network-outbound (remote ip (string-append "localhost:" (param "PORT"))))')
        // With the session's secret, which the proxy asks each request for.
        expect(result.env).toMatchObject({ HTTP_PROXY: `http://fieldbook:${SECRET}@127.0.0.1:41234`, NO_PROXY: 'localhost,127.0.0.1,::1' })
        expect(result.stderr).toBe('')
      }
      expect(run([...dshWrite('/p'), '--', 'true'], proxied(), { DSH_SESSION_ID: 'no-line-end' }).parameters['PORT']).toBe('4321')
    })

    it.each([['session-2'], ['zero'], ['big'], ['words'], ['linked'], ['no-secret'], ['short-secret'], ['upper-secret'], ['../proxy/session-1'], [''], ['a'.repeat(65)]])('gives a command of session %j no network, and says so', (sessionId) => {
      const result = run([...dshWrite('/p'), '--', 'true'], proxied(), { DSH_SESSION_ID: sessionId })
      expect(result.status).toBe(0)
      expect(result.parameters['PORT']).toBeUndefined()
      expect(result.profile).not.toMatch(/network/)
      expect(result.env['HTTP_PROXY']).toBe('unset')
      expect(result.stderr).toBe("fieldbook-sandbox: Fieldbook's network proxy is not open for this session yet, so this command has no network\n")
    })
  })

  it('with "allow", the network rules, and no proxy', () => {
    const result = run([...dshWrite('/p'), '--', 'true'], { network: 'allow' }, { DSH_SESSION_ID: 'session-1' })
    expect(result.profile).toContain('(allow network-outbound (remote ip "*:*"))')
    expect(result.parameters['PORT']).toBeUndefined()
  })

  describe("with the supervisor's plan of the hard-linked files (linked-protection.ts)", () => {
    const plan = (): string => join(awkward(), 'data', 'linked-files')
    function project(name: string): { project: string; pin: string; whole: string; file: string } {
      const folder = join(awkward(), name)
      mkdirSync(join(folder, 'node_modules', '.pnpm', 'pkg'), { recursive: true })
      writeFileSync(join(folder, 'node_modules', '.pnpm', 'pkg', 'index.js'), '')
      return { project: folder, pin: join(folder, 'node_modules'), whole: join(folder, 'node_modules', '.pnpm'), file: join(folder, 'node_modules', '.pnpm', 'pkg', 'index.js') }
    }

    it('tells pnpm (10 to 12) and uv to clone or copy packages, never to hard-link them', () => {
      const result = run([...dshWrite('/p'), '--', 'true'], {}, { NPM_CONFIG_PACKAGE_IMPORT_METHOD: 'hardlink', PNPM_CONFIG_PACKAGE_IMPORT_METHOD: 'hardlink', UV_LINK_MODE: 'hardlink' })
      expect(result.env).toMatchObject({ npm_config_package_import_method: 'clone-or-copy', pnpm_config_package_import_method: 'clone-or-copy', UV_LINK_MODE: 'copy', PNPM_CONFIG_PACKAGE_IMPORT_METHOD: 'unset' })
    })

    it("allows no write in a folder it has no plan for, or whose plan says it cannot be kept, and says why", () => {
      const { project: folder } = project('no plan')
      rmSync(plan(), { force: true })
      const result = run([...dshWrite(folder), '--', 'true'], { linkedFile: plan() })
      expect(result.status).toBe(0)
      expect(result.profile).not.toContain('(allow file-write* (subpath (param "W0")))')
      expect(result.stderr).toBe(`fieldbook-sandbox: commands can only read ${folder} for now, not write in it: Fieldbook has not yet looked through it for files that are also somewhere else (hard links, such as pnpm's node_modules), which it keeps commands from changing: it does before the next tool call\n`)
      writeFileSync(plan(), `folder ${folder}\nrefuse it is too big\n`)
      const refused = run([...dshWrite(folder), '--', 'true'], { linkedFile: plan() })
      expect(refused.profile).not.toContain('(param "W0")))')
      expect(refused.stderr).toBe(`fieldbook-sandbox: commands can only read ${folder} for now, not write in it: it is too big\n`)
    })

    it('denies every write to each path of the plan, a folder whole, after the writes it allows', () => {
      const { project: folder, pin, whole, file } = project('planned')
      writeFileSync(plan(), `folder /elsewhere\nok\npin /elsewhere/x\nfolder ${folder}\nok\npin ${pin}\ndir ${whole}\nfile ${file}\n`)
      const result = run([...dshWrite(folder), '--', 'true'], { linkedFile: plan() })
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.parameters).toMatchObject({ L0: pin, L1: whole, L2: file })
      const rule = '(deny file-write* (literal (param "L0")) (subpath (param "L1")) (literal (param "L2")))'
      expect(result.profile).toContain(rule)
      expect(result.profile.indexOf(rule)).toBeGreaterThan(result.profile.indexOf('(allow file-write* (subpath (param "W0")))'))
      expect(result.profile.indexOf(rule)).toBeGreaterThan(result.profile.indexOf(protectedRule(0)))
      expect(result.profile).not.toContain(folder)
    })

    it('runs no command where a path of the plan is gone, is a link now, or is not in the folder', () => {
      const { project: folder, pin, whole } = project('moved')
      for (const path of [join(folder, 'gone'), '/etc/passwd']) {
        writeFileSync(plan(), `folder ${folder}\nok\npin ${pin}\nfile ${path}\n`)
        const result = run([...dshWrite(folder), '--', 'true'], { linkedFile: plan() })
        expect(result.status, path).toBe(1)
        expect(result.command).toEqual([])
        expect(result.stderr).toContain(`fieldbook-sandbox: ${path}, which Fieldbook keeps read-only`)
      }
      renameSync(whole, `${whole}-old`)
      symlinkSync(`${whole}-old`, whole)
      writeFileSync(plan(), `folder ${folder}\nok\ndir ${whole}\n`)
      expect(run([...dshWrite(folder), '--', 'true'], { linkedFile: plan() }).status).toBe(1)
      // Its temp folder went with it.
      expect(readdirSync(join(awkward(), 'data', 'tmp'))).toEqual([])
    })
  })

  it.skipIf(!existsSync('/usr/bin/sed'))('needs nothing from PATH', () => {
    const result = run([...dshWrite('/p'), '--', 'true'], {}, { PATH: '/nowhere' })
    expect(result.status).toBe(0)
    expect(result.parameters['E0']).toBe('/p')
  })
})
