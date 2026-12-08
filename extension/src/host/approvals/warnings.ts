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
/** PowerShell cmdlets/aliases whose dynamic command resolution or indirect dispatch cannot be statically bounded. */
const POWERSHELL_UNRESOLVED = /^(get-command|gcm|invoke-expression|iex|invoke-command|icm|invoke-item|ii|start-job|sajb|start-threadjob)$/
/** `-FilePath`, or any prefix PowerShell accepts for it, or its alias `-Path`. */
const POWERSHELL_FILEPATH = /^-(f|fi|fil|file|filep|filepa|filepat|filepath|path)$/i
/** `-File`, or any prefix PowerShell accepts for it (on pwsh / powershell). */
const POWERSHELL_FILE_FLAG = /^-(f|fi|fil|file)$/i
/** `-Command`, or any prefix PowerShell accepts for it (on pwsh / powershell). */
const POWERSHELL_COMMAND_FLAG = /^-(c|co|com|comm|comma|comman|command)$/i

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

/**
 * A path as PowerShell's command line and a changed file are compared: `/` for `\`, without case, without a leading
 * `./`, and without the extension Windows (or PowerShell) adds when the program is named without it.
 */
function powershellWritten(path: string): string {
  return path
    .replace(/\\/g, '/')
    .toLowerCase()
    .replace(/^(\.\/)+/, '')
    .replace(/\.(ps1|bat|cmd|exe|com)$/, '')
}

/** What a PowerShell command line starts: the programs' names, the programs as written, and whether any target is unresolved. */
interface PowerShellRuns {
  readonly names: string[]
  readonly written: string[]
  /**
   * Encoded commands (`-EncodedCommand`), dynamic command resolution (`Get-Command`, variable/subexpression `-FilePath`
   * or `&`/`.` targets), `Invoke-Expression`, or reflective dispatch whose target cannot be determined statically.
   */
  unresolved: boolean
}

/** `-EncodedCommand`, or any prefix PowerShell takes for it (`-e`, `-ec`, `-enc`, …). */
const ENCODED = /^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i

/** Whether a single PowerShell word depends on runtime resolution (variable, splatting, or backtick escape). */
function isDynamicPowerShellWord(word: string): boolean {
  return word === '' || word.includes('$') || word.includes('`') || /^@[A-Za-z_]/.test(word)
}

/**
 * Detect PowerShell dynamic dispatch forms before subexpression delimiters (`(`, `$(`) are split away:
 * call operator `&` (not `&&`) or dot-sourcing `.` with a variable/subexpression/splat/backtick target,
 * `Start-Process` with a subexpression/variable/splat `-FilePath` or positional target, or reflective `.NET` /
 * `$ExecutionContext` / `.Invoke(...)` execution.
 */
function hasDynamicPowerShellDispatch(command: string): boolean {
  // Call operator `&` (never `&&`) followed by a subexpression, variable, splat, or interpolated/backtick-escaped token.
  if (/(?<!&)&(?!&)\s*(?:\(|\$\(|\$|@|['"][^'"]*[$`]|[^\s;|&()'"]*[$`])/.test(command)) return true
  // Dot-sourcing `.` at command position followed by a dynamic target.
  if (/(?:^|[;|&({\n=])\s*\.\s+(?:\(|\$\(|\$|@|['"][^'"]*[$`]|[^\s;|&()'"]*[$`])/.test(command)) return true
  // Start-Process (or aliases) with a dynamic -FilePath value or positional subexpression/variable/splat.
  if (/\b(?:start-process|start|saps)\b[^\n;|&]*\s-(?:f|fi|fil|file|filep|filepa|filepat|filepath|path)\s+(?:\(|\$\(|\$|@|['"][^'"]*[$`]|[^\s;|&()'"]*[$`])/i.test(command)) return true
  if (/\b(?:start-process|start|saps)\s+(?:\(|\$\(|\$|@|['"][^'"]*[$`]|[^\s;|&()'"]*[$`])/i.test(command)) return true
  // Reflective process/scriptblock creation and execution.
  if (/::\s*(?:start|create)\s*\(/i.test(command)) return true
  if (/\$executioncontext\b|\.invoke(?:script|command|withcontext)?\s*\(/i.test(command)) return true
  return false
}

/** programsOf, for PowerShell's command lines. */
function powershellProgramsOf(command: string, depth: number): string[] {
  return powershellRuns(command, depth).names
}

function powershellRuns(command: string, depth: number, into: PowerShellRuns = { names: [], written: [], unresolved: false }): PowerShellRuns {
  const { names, written } = into
  if (hasDynamicPowerShellDispatch(command)) into.unresolved = true
  const add = (program: string): string => {
    const name = powershellName(program)
    names.push(name)
    written.push(powershellWritten(program))
    return name
  }
  // PowerShell's separators: ; | && || newlines, script blocks and subexpressions; `&` is its call operator.
  for (const part of command.split(/&&|\|\||[;|&\n(){}]|\$\(/)) {
    const words = part
      .trim()
      // An assignment's `=`, spaced or not (`$x=npm`, `$x = npm`), stands apart.
      .replace(/^(\$[A-Za-z_][A-Za-z0-9_:]*)\s*=\s*/, '$1 = ')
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
    if (program.includes('`')) into.unresolved = true
    const name = powershellName(program)
    if (name === 'cd' || name === 'set-location' || name === 'sl' || name === 'pushd' || name === 'push-location') continue
    add(program)
    if (POWERSHELL_UNRESOLVED.test(name)) into.unresolved = true
    if (/^python[0-9.]*$|^py$/.test(name) && words[index + 1] === '-m' && words[index + 2] !== undefined) names.push(words[index + 2] ?? '')
    const rest = words.slice(index + 1)
    if (POWERSHELL_SHELLS.test(name) && rest.some((word) => ENCODED.test(word))) into.unresolved = true
    if (POWERSHELL_START.test(name)) {
      const named = rest.findIndex((word) => POWERSHELL_FILEPATH.test(word))
      const splatted = rest.some((word) => /^@[A-Za-z_]/.test(word))
      const started = named !== -1 ? rest[named + 1] : rest.find((word) => !/^-/.test(word))
      if (splatted || started === undefined || /^-/.test(started) || isDynamicPowerShellWord(started)) {
        into.unresolved = true
      } else {
        add(started)
      }
    }
    if (depth >= 3) continue
    if (POWERSHELL_EVAL.test(name)) powershellRuns(rest.filter((word) => !/^-/.test(word)).join(' '), depth + 1, into)
    if (POWERSHELL_SHELLS.test(name)) {
      const flag = rest.findIndex((word) => POWERSHELL_COMMAND_FLAG.test(word))
      if (flag !== -1) {
        const inner = rest.slice(flag + 1)
        if (inner.length === 0 || inner.some(isDynamicPowerShellWord)) into.unresolved = true
        powershellRuns(inner.join(' '), depth + 1, into)
      }
      const fileFlag = rest.findIndex((word) => POWERSHELL_FILE_FLAG.test(word))
      if (fileFlag !== -1) {
        const fileArg = rest[fileFlag + 1]
        if (fileArg === undefined || /^-/.test(fileArg) || isDynamicPowerShellWord(fileArg)) into.unresolved = true
        else add(fileArg)
      }
    }
    if (name === 'cmd') {
      const flag = rest.findIndex((word) => /^\/[ck]$/i.test(word))
      if (flag !== -1) {
        const inner = rest.slice(flag + 1)
        if (inner.length === 0 || inner.some((word) => isDynamicPowerShellWord(word) || /%[^%\s]+%/.test(word))) into.unresolved = true
        powershellRuns(inner.join(' '), depth + 1, into)
      }
    }
  }
  return into
}

/** The rules, without case: for PowerShell's command lines (Windows' names have none). */
const RULES_ANY_CASE: readonly Rule[] = RULES.map((rule) => ({ programs: new RegExp(rule.programs.source, 'i'), files: new RegExp(rule.files.source, 'i') }))

/**
 * The files of `changed` that the command runs, by the rules above, or because the command names them (a script
 * run by path: `./build.sh`, `python tools/gen.py`; in PowerShell `& .\build.ps1`, `. .\env.ps1`, `.\build`).
 * PowerShell's are compared with either slash, without case, by whole path components, and a script named without its
 * extension counts (`.\build` runs build.ps1). Encoded commands (`pwsh -EncodedCommand`) and dynamic/unresolved
 * dispatch (`Get-Command`, `Invoke-Expression`, variable or subexpression `-FilePath` / `&` / `.` targets) cannot be
 * bounded statically: every changed file is named then.
 * @param changed - paths relative to the session's folder (or absolute ones), as the session's tools reported them.
 * @param shell - the shell the command is for.
 */
export function changedFilesItRuns(command: string, changed: Iterable<string>, shell: CommandShell = 'bash'): string[] {
  if (shell === 'pwsh') return powershellFilesItRuns(command, changed)
  const programs = programsOf(command)
  const found = new Set<string>()
  for (const path of changed) {
    const normal = path.replace(/^\.\//, '')
    const named = commandNames(command, normal)
    const byRule = RULES.some((rule) => programs.some((program) => rule.programs.test(program)) && rule.files.test(normal))
    if (named || byRule) found.add(path)
  }
  return [...found].sort()
}

/** changedFilesItRuns, for PowerShell's command lines. */
function powershellFilesItRuns(command: string, changed: Iterable<string>): string[] {
  const runs = powershellRuns(command, 0)
  const all = [...changed]
  if (runs.unresolved) return [...new Set(all)].sort()
  const line = command.replace(/\\/g, '/').toLowerCase()
  const found = new Set<string>()
  for (const path of all) {
    const normal = path.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
    const lower = normal.toLowerCase()
    const asWritten = runs.written.some((program) => program === powershellWritten(normal) || program.endsWith(`/${powershellWritten(normal)}`))
    const named = componentNames(line, lower)
    const byRule = RULES_ANY_CASE.some((rule) => runs.names.some((program) => rule.programs.test(program)) && rule.files.test(normal))
    if (asWritten || named || byRule) found.add(path)
  }
  return [...found].sort()
}

/** A path in a PowerShell command line by whole components: `.\data.ps1` does not name `a.ps1`. */
function componentNames(line: string, path: string): boolean {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const edge = `(^|[\\s/'"=(,;&|])`
  const end = `($|[\\s/'";|&),])`
  if (new RegExp(`${edge}${escape(path)}${end}`).test(line)) return true
  const name = basename(path)
  if (!/\.[A-Za-z0-9]+$/.test(name)) return false
  return new RegExp(`${edge}${escape(name)}${end}`).test(line)
}

/** Whether the command names the file: as written, or by its name alone when that is distinctive. */
function commandNames(command: string, path: string): boolean {
  if (command.includes(path)) return true
  const name = basename(path)
  if (!/\.[A-Za-z0-9]+$/.test(name)) return false
  return new RegExp(`(^|[\\s/'"=])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s'";|&)])`).test(command)
}
