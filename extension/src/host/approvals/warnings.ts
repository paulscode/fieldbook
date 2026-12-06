// "This session changed package.json, which this command runs." An approved command runs the project's scripts as
// they are now, whoever wrote them: so the approval card names the files this session changed that the command will
// run. The rules are by the program the command starts; they are a reading of the command line, not a proof, and
// they err on the side of naming a file.
import { basename } from 'node:path'

interface Rule {
  /** A program at the start of a command, or after `&&`, `;`, `|`, `sudo`, `env`, `npx`, … */
  readonly programs: RegExp
  /** The files it runs, by name. */
  readonly files: RegExp
}

const TEST_FILES = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|(^|\/)conftest\.py$/
const TEST_CONFIG = /(^|\/)(vitest|jest|playwright|karma|cypress)\.config\.[cm]?[jt]s$|(^|\/)\.mocharc(\.[a-z]+)?$|(^|\/)(pytest\.ini|tox\.ini|noxfile\.py|setup\.cfg)$/
/**
 * What git runs: its hooks, and what its configuration names (`core.fsmonitor` and `core.hooksPath`, aliases,
 * filters and diff drivers, which `.gitattributes` and `.gitmodules` bring in); and the hook managers it runs through
 * them (husky, pre-commit, lefthook, lint-staged), with their configuration, some of it in package.json.
 */
const GIT_FILES =
  /(^|\/)\.git\/(config|hooks\/[^/]+)$|(^|\/)\.(husky|githooks)\/.+$|(^|\/)\.git(attributes|modules)$|(^|\/)\.pre-commit-(config|hooks)\.ya?ml$|(^|\/)\.?lefthook(-local)?\.ya?ml$|(^|\/)(\.lintstagedrc[^/]*|lint-staged\.config\.[cm]?[jt]s)$|(^|\/)package\.json$/

const RULES: readonly Rule[] = [
  // npm, yarn, pnpm and bun run the scripts of package.json (install runs the lifecycle scripts).
  { programs: /^(npm|npx|yarn|pnpm|pnpx|bun|bunx|corepack)$/, files: /(^|\/)(package\.json|\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs)$/ },
  // Python's installers build and run the project's own packaging.
  { programs: /^(pip|pip3|uv|poetry|pipenv|pdm|hatch)$/, files: /(^|\/)(setup\.py|setup\.cfg|pyproject\.toml|requirements[^/]*\.txt|Pipfile)$/ },
  { programs: /^(make|gmake)$/, files: /(^|\/)(GNUmakefile|[Mm]akefile|[^/]+\.mk)$/ },
  { programs: /^cargo$/, files: /(^|\/)(Cargo\.toml|build\.rs|\.cargo\/config(\.toml)?)$/ },
  { programs: /^go$/, files: /(^|\/)go\.(mod|sum)$|_test\.go$/ },
  { programs: /^(gradle|gradlew|\.\/gradlew)$/, files: /\.gradle(\.kts)?$|(^|\/)gradle\.properties$/ },
  { programs: /^(mvn|mvnw|\.\/mvnw)$/, files: /(^|\/)pom\.xml$/ },
  { programs: /^(docker|podman)$/, files: /(^|\/)(Dockerfile|Containerfile|[^/]*compose[^/]*\.ya?ml)$/ },
  { programs: /^(cmake|ctest)$/, files: /(^|\/)CMakeLists\.txt$|\.cmake$/ },
  { programs: /^(just)$/, files: /(^|\/)[Jj]ustfile$/ },
  { programs: /^(rake|bundle)$/, files: /(^|\/)(Rakefile|Gemfile)$/ },
  // Test runners run the tests and their configuration; package managers run them through a test script.
  { programs: /^(npm|yarn|pnpm|bun|npx|vitest|jest|mocha|playwright|pytest|py\.test|tox|nox|ctest)$/, files: TEST_FILES },
  { programs: /^(npm|yarn|pnpm|bun|npx|vitest|jest|mocha|playwright|pytest|py\.test|tox|nox)$/, files: TEST_CONFIG },
  { programs: /^(go|cargo)$/, files: TEST_FILES },
  { programs: /^(git|pre-commit|husky|lefthook|lint-staged)$/, files: GIT_FILES },
]

/**
 * Words that start another program rather than being one (prefixes, and the shell's own keywords), with the options
 * of each that take a value of their own (`sudo -u me make`, `nice -n 5 make`).
 */
const PREFIXES: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--chdir'],
    doas: ['-u', '-C'],
    env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
    exec: ['-a'],
    time: ['-f', '-o', '--format', '--output'],
    nice: ['-n', '--adjustment'],
    nohup: [],
    command: [],
    builtin: [],
    xargs: ['-n', '-I', '-L', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file'],
    timeout: ['-s', '-k', '--signal', '--kill-after'],
    stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
    ionice: ['-c', '-n', '-p'],
    chrt: [],
    if: [],
    then: [],
    else: [],
    elif: [],
    do: [],
    while: [],
    until: [],
    '!': [],
  }).map(([word, options]) => [word, new Set(options)]),
)

/** Shells, whose `-c` takes a command line of its own. */
const SHELLS = /^(sh|bash|zsh|dash|ksh|mksh|ash|fish)$/

/** The shell a command line is written for: dsh's bash tool, or its pwsh tool (Windows). */
export type CommandShell = 'bash' | 'pwsh'

/** PowerShell's words before a program: `.` (dot-sourcing a script; `&`, its call operator, splits) and keywords. */
const POWERSHELL_PREFIXES: ReadonlySet<string> = new Set(['.', 'if', 'else', 'elseif', 'foreach', 'while', 'do', 'try', 'finally'])

/** PowerShell's own shells: `-c` and `-Command` (or a prefix of it) take a command line. */
const POWERSHELL_SHELLS = /^(pwsh|powershell)$/
/** PowerShell's eval: `iex`, `Invoke-Expression`. */
const POWERSHELL_EVAL = /^(iex|invoke-expression)$/
/** Starting a program by name: Start-Process (or start, saps), whose -FilePath is the program. */
const POWERSHELL_START = /^(start-process|start|saps)$/

/**
 * The programs a command line starts: the first word of each part, past `cd …`, assignments, prefixes and the
 * shell's keywords; and those of the command lines it hands on (`bash -c "…"`, `eval "…"`; in PowerShell `pwsh -c`,
 * `cmd /c`, `iex`, `Start-Process`). Quotes are not followed: a quoted `;` splits too, which can only find more.
 * In PowerShell, names are compared without case and without `.exe`, `.cmd`, `.bat` or `.com` (`npm.cmd` is npm).
 */
export function programsOf(command: string, depth = 0, shell: CommandShell = 'bash'): string[] {
  if (shell === 'pwsh') return powershellProgramsOf(command, depth)
  const programs: string[] = []
  for (const part of command.split(/&&|\|\||[;|&\n(){}]|\$\(|`/)) {
    const words = part
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^['"]+|['"]+$/g, ''))
      .filter((word) => word !== '')
    let index = 0
    let prefix: string | undefined
    while (index < words.length) {
      // A backslash before a word only stops an alias from being used: `\git` runs git.
      const word = (words[index] ?? '').replace(/^\\/, '')
      const options = PREFIXES.get(word)
      if (options !== undefined) {
        prefix = word
        index += 1
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        index += 1
        continue
      }
      if (/^-/.test(word)) {
        // An option of the prefix that takes a value: the value goes with it (`-n 5`, `-u me`).
        index += prefix !== undefined && PREFIXES.get(prefix)?.has(word) === true ? 2 : 1
        continue
      }
      // timeout's duration comes before the program.
      if (prefix === 'timeout' && /^\d/.test(word)) {
        index += 1
        prefix = undefined
        continue
      }
      break
    }
    const program = words[index]?.replace(/^\\/, '')
    if (program === undefined || program === 'cd' || program === 'fi' || program === 'done' || program === 'esac') continue
    const name = basename(program)
    programs.push(name)
    // `python -m pip`, `python -m pytest`: the module is the program.
    if (/^python[0-9.]*$/.test(name) && words[index + 1] === '-m' && words[index + 2] !== undefined) programs.push(words[index + 2] ?? '')
    if (depth >= 3) continue
    // A command line handed on: what `bash -c` and `eval` run.
    if (name === 'eval') programs.push(...programsOf(words.slice(index + 1).join(' '), depth + 1))
    if (SHELLS.test(name)) {
      const flag = words.findIndex((word, at) => at > index && /^-[A-Za-z]*c[A-Za-z]*$/.test(word))
      if (flag !== -1) programs.push(...programsOf(words.slice(flag + 1).join(' '), depth + 1))
    }
  }
  return programs
}

/** A program's name as PowerShell finds it: its last part, without case, without the extensions Windows runs. */
function powershellName(program: string): string {
  return basename(program.replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com)$/, '')
}

/** programsOf, for PowerShell's command lines. */
function powershellProgramsOf(command: string, depth: number): string[] {
  const programs: string[] = []
  // PowerShell's separators: ; | && || newlines, script blocks and subexpressions; `&` is its call operator.
  for (const part of command.split(/&&|\|\||[;|&\n(){}]|\$\(/)) {
    const words = part
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^['"]+|['"]+$/g, ''))
      .filter((word) => word !== '')
    let index = 0
    while (index < words.length) {
      const word = (words[index] ?? '').toLowerCase()
      if (POWERSHELL_PREFIXES.has(word)) {
        index += 1
        continue
      }
      // An assignment's left side (`$x = …`): what follows is the program.
      if (/^\$[A-Za-z_][A-Za-z0-9_:]*$/.test(word) && words[index + 1] === '=') {
        index += 2
        continue
      }
      break
    }
    const program = words[index]
    if (program === undefined) continue
    const name = powershellName(program)
    if (name === 'cd' || name === 'set-location' || name === 'sl' || name === 'pushd' || name === 'push-location') continue
    programs.push(name)
    if (/^python[0-9.]*$|^py$/.test(name) && words[index + 1] === '-m' && words[index + 2] !== undefined) programs.push(words[index + 2] ?? '')
    if (depth >= 3) continue
    const rest = words.slice(index + 1)
    if (POWERSHELL_EVAL.test(name)) programs.push(...powershellProgramsOf(rest.filter((word) => !/^-/.test(word)).join(' '), depth + 1))
    if (POWERSHELL_SHELLS.test(name)) {
      const flag = rest.findIndex((word) => /^-(c|co|com|comm|comma|comman|command)$/i.test(word))
      if (flag !== -1) programs.push(...powershellProgramsOf(rest.slice(flag + 1).join(' '), depth + 1))
    }
    if (name === 'cmd') {
      const flag = rest.findIndex((word) => /^\/[ck]$/i.test(word))
      if (flag !== -1) programs.push(...powershellProgramsOf(rest.slice(flag + 1).join(' '), depth + 1))
    }
    if (POWERSHELL_START.test(name)) {
      const named = rest.findIndex((word) => /^-(filepath|fi|path)$/i.test(word))
      const started = named !== -1 ? rest[named + 1] : rest.find((word) => !/^-/.test(word))
      if (started !== undefined) programs.push(powershellName(started))
    }
  }
  return programs
}

/**
 * The files of `changed` that the command runs, by the rules above, or because the command names them (a script
 * run by path: `./build.sh`, `python tools/gen.py`; in PowerShell `& .\build.ps1`, `. .\env.ps1`).
 * @param changed - paths relative to the session's folder (or absolute ones), as the session's tools reported them.
 * @param shell - the shell the command is for: PowerShell's paths are compared with either slash, and without case.
 */
export function changedFilesItRuns(command: string, changed: Iterable<string>, shell: CommandShell = 'bash'): string[] {
  const programs = programsOf(command, 0, shell)
  const windows = shell === 'pwsh'
  const line = windows ? command.replace(/\\/g, '/').toLowerCase() : command
  const found = new Set<string>()
  for (const path of changed) {
    const normal = (windows ? path.replace(/\\/g, '/') : path).replace(/^\.\//, '')
    const named = commandNames(line, windows ? normal.toLowerCase() : normal)
    const byRule = RULES.some((rule) => programs.some((program) => rule.programs.test(program)) && rule.files.test(normal))
    if (named || byRule) found.add(path)
  }
  return [...found].sort()
}

/** Whether the command names the file: as written, or by its name alone when that is distinctive. */
function commandNames(command: string, path: string): boolean {
  if (command.includes(path)) return true
  const name = basename(path)
  if (!/\.[A-Za-z0-9]+$/.test(name)) return false
  return new RegExp(`(^|[\\s/'"=])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s'";|&)])`).test(command)
}
