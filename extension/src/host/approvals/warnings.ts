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

/** What .NET's builds run: project, solution and MSBuild files, and the SDK, tool and package sources they use. */
const DOTNET_FILES =
  /\.(csproj|fsproj|vbproj|vcxproj|proj|sln|slnx|props|targets|nuspec)$|(^|\/)(Directory\.Build\.rsp|Directory\.Packages\.props|global\.json|nuget\.config|packages\.config|dotnet-tools\.json)$/i
/** .NET's tests: in a folder or project named for them (`App.Tests/`), or a file so named. */
const DOTNET_TEST_FILES = /(^|\/)[^/]*\.?(tests?|specs?)\/|(tests?|specs?)\.(cs|fs|vb)$/i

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
  { programs: /^(rake|bundle)$/, files: /(^|\/)(Rakefile|Gemfile)$|\.gemspec$/ },
  // .NET: every command of dotnet's that builds evaluates the project's MSBuild files, which run tasks and targets of
  // their own; NuGet's restore does too, and its configuration names where packages (with their build files) come from.
  { programs: /^(dotnet|msbuild|nuget)$/, files: DOTNET_FILES },
  { programs: /^vcpkg$/, files: /(^|\/)(vcpkg(-configuration)?\.json|portfile\.cmake)$|\.cmake$|(^|\/)(ports|overlay-ports|triplets)\// },
  // deno runs its tasks (deno.json, and package.json's scripts) and its own tests.
  { programs: /^deno$/, files: /(^|\/)(deno\.jsonc?|package\.json|import_map\.json)$/ },
  { programs: /^composer$/, files: /(^|\/)composer\.json$/ },
  { programs: /^(mix|iex)$/, files: /(^|\/)mix\.exs$|(^|\/)config\/[^/]+\.exs$/ },
  { programs: /^(sbt|sbtn)$/, files: /\.sbt$|(^|\/)project\/[^/]+\.(scala|sbt)$/ },
  { programs: /^(swift)$/, files: /(^|\/)Package(@swift-[^/]+)?\.swift$|(^|\/)Plugins\// },
  { programs: /^(xcodebuild)$/, files: /\.pbxproj$|\.xcconfig$|\.xcscheme$|(^|\/)Package\.swift$/ },
  { programs: /^(bazel|bazelisk)$/, files: /(^|\/)(BUILD|BUILD\.bazel|WORKSPACE|WORKSPACE\.bazel|WORKSPACE\.bzlmod|MODULE\.bazel|\.bazelrc)$|\.bzl$/ },
  { programs: /^(meson|ninja)$/, files: /(^|\/)(meson\.build|meson_options\.txt|meson\.options|build\.ninja)$/ },
  { programs: /^(ant)$/, files: /(^|\/)build\.xml$/ },
  { programs: /^(lein)$/, files: /(^|\/)project\.clj$/ },
  { programs: /^(cabal|stack)$/, files: /\.cabal$|(^|\/)(Setup\.l?hs|stack\.yaml|package\.yaml|cabal\.project(\.local)?)$/ },
  { programs: /^(rebar3)$/, files: /(^|\/)rebar\.config(\.script)?$/ },
  { programs: /^(task)$/, files: /(^|\/)Taskfile(\.dist)?\.ya?ml$/ },
  // Monorepo runners run package.json's scripts, by their own configuration.
  { programs: /^(turbo|nx|lerna)$/, files: /(^|\/)(package\.json|turbo\.json|nx\.json|project\.json|lerna\.json)$/ },
  // Test runners run the tests and their configuration; package managers run them through a test script.
  { programs: /^(npm|yarn|pnpm|bun|npx|vitest|jest|mocha|playwright|pytest|py\.test|tox|nox|ctest)$/, files: TEST_FILES },
  { programs: /^(npm|yarn|pnpm|bun|npx|vitest|jest|mocha|playwright|pytest|py\.test|tox|nox)$/, files: TEST_CONFIG },
  { programs: /^(go|cargo|deno)$/, files: TEST_FILES },
  { programs: /^(dotnet|vstest\.console)$/, files: DOTNET_TEST_FILES },
  { programs: /^(phpunit|pest|composer)$/, files: /(^|\/)(tests?)\/|Test\.php$|(^|\/)phpunit\.xml(\.dist)?$/ },
  { programs: /^(mix)$/, files: /_test\.exs$|(^|\/)test_helper\.exs$/ },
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
 * PowerShell cmdlets/aliases and Windows programs whose dynamic command resolution or indirect dispatch cannot be
 * statically bounded: WMI's and CIM's process creation, scheduled tasks and jobs, event actions, compiled code
 * (Add-Type), terminals and launchers that take a command line of their own (wt, conhost, runas, forfiles), and what
 * opens a file by its type (explorer, rundll32, mshta).
 */
const POWERSHELL_UNRESOLVED =
  /^(get-command|gcm|invoke-expression|iex|invoke-command|icm|invoke-item|ii|start-job|sajb|start-threadjob|invoke-wmimethod|iwmi|invoke-cimmethod|wmic|schtasks|at|register-scheduledtask|set-scheduledtask|new-scheduledtaskaction|start-scheduledtask|register-scheduledjob|register-objectevent|register-engineevent|register-wmievent|add-type|new-service|wt|wtd|conhost|openconsole|runas|psexec|psexec64|forfiles|explorer|rundll32|mshta)$/
/** POSIX shells on Windows (Git Bash's, WSL's `bash.exe`): `-c` takes a command line, read as bash's. */
const POSIX_SHELLS_ON_WINDOWS = /^(bash|sh|zsh|dash)$/
/** Start-Process's own options that take a value, by the names PowerShell takes a prefix of. */
const START_PROCESS_VALUED = ['argumentlist', 'args', 'credential', 'workingdirectory', 'redirectstandarderror', 'redirectstandardinput', 'redirectstandardoutput', 'verb', 'windowstyle', 'environment']
const START_PROCESS_SWITCHES = ['wait', 'passthru', 'nonewwindow', 'loaduserprofile', 'usenewenvironment']
/** wsl's options that take a value; `-e`, `--exec` and `--` end its options. */
const WSL_VALUED = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type', '--distribution-id'])
/** A shell (or an interpreter) that reads its commands from what is piped into it: `Get-Content x | cmd`. */
const PIPED_INTO_SHELL = /\|\s*(?:&\s*)?['"]?(?:[^\s|;'"]*[\\/])?(?:cmd|pwsh|powershell|bash|sh|zsh|wsl|python[0-9.]*|py|node|ruby|perl|php)(?:\.exe)?['"]?(?=\s|$|[;|)}])/i

/** Whether a word is one of Start-Process's own options that takes a value (`-WorkingDirectory C:\x`). */
function isStartProcessValued(word: string): boolean {
  if (!/^-[a-z]+$/i.test(word)) return false
  const prefix = word.slice(1).toLowerCase()
  if (START_PROCESS_SWITCHES.some((name) => name.startsWith(prefix))) return false
  return START_PROCESS_VALUED.some((name) => name.startsWith(prefix))
}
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
  // Start-Process with an argument list it builds at run time: `-ArgumentList $a`, `(…)`, `@(…)`, anywhere in its line.
  if (/(?:^|[;|&({\n=])\s*(?:start-process|start|saps)(?=\s)[^\n;|&]*?\s(?:\(|\$|@)/i.test(command)) return true
  // Reflective process/scriptblock creation and execution: a static `::Start(` or `::Create(`, and a method on any
  // object that starts or runs something (`$p.Start()` on a Diagnostics.Process, `([wmiclass]'Win32_Process').Create(…)`,
  // a COM shell's `.Run(`, `.ShellExecute(`, `.Exec(`).
  if (/::\s*(?:start|create)\s*\(/i.test(command)) return true
  if (/\.\s*(?:start|create|run|shellexecute|exec|execute)\s*\(/i.test(command)) return true
  if (/\$executioncontext\b|\.invoke(?:script|command|withcontext)?\s*\(/i.test(command)) return true
  // The types and objects that start processes, whatever is then done with them.
  if (/\[\s*(?:system\.)?diagnostics\.process(?:startinfo)?\s*\]|processstartinfo|\[\s*wmi(?:class|searcher)?\s*\]|\bwin32_process\b|\[\s*(?:system\.)?activator\s*\]|\bwscript\.shell\b|\bshell\.application\b|\bschedule\.service\b/i.test(command)) return true
  if (/\bnew-object\b[^\n;|]*(?:-com|process|wmi|management|shell|activator|schedul)/i.test(command)) return true
  // cmd's own run-time changes anywhere on a line that starts cmd (the parts are split before cmd's are read):
  // delayed expansion (`/v`), variables, and `^` escapes.
  if (/\bcmd(?:\.exe)?['"]?\s[^\n]*?(?:\/v\b|%[^%\s]+%|![^!\s]+!|\^)/i.test(command)) return true
  // Commands piped into a shell or an interpreter, which reads them as its own.
  if (PIPED_INTO_SHELL.test(command)) return true
  return false
}

/** programsOf, for PowerShell's command lines. */
function powershellProgramsOf(command: string, depth: number): string[] {
  return powershellRuns(command, depth).names
}

/**
 * What a PowerShell command line runs (`dialect` `cmd`: a command line cmd.exe reads, handed on by `cmd /c`, where
 * `start` is cmd's own, `call` and `@` come before a program, and `^`, `%x%` and `!x!` change it at run time).
 */
function powershellRuns(command: string, depth: number, into: PowerShellRuns = { names: [], written: [], unresolved: false }, dialect: 'pwsh' | 'cmd' = 'pwsh'): PowerShellRuns {
  const { names, written } = into
  if (hasDynamicPowerShellDispatch(command)) into.unresolved = true
  if (dialect === 'cmd' && /\^|%[^%\s]+%|![^!\s]+!/.test(command)) into.unresolved = true
  const add = (program: string): string => {
    const name = powershellName(program)
    names.push(name)
    written.push(powershellWritten(program))
    return name
  }
  // A command line handed on, read in turn; past the deepest level read, its program alone, and what else is in it
  // not known.
  const handOn = (inner: string, innerDialect: 'pwsh' | 'cmd' = 'pwsh'): void => {
    if (depth < 3) powershellRuns(inner, depth + 1, into, innerDialect)
    else {
      into.unresolved = true
      const first = inner.split(/\s+/)[0]
      if (first !== undefined && first !== '') add(first)
    }
  }
  // PowerShell's separators: ; | && || newlines, script blocks and subexpressions; `&` is its call operator.
  for (const part of command.split(/&&|\|\||[;|&\n(){}]|\$\(/)) {
    // Each word, and the word as written (with its quotes: cmd's `start "title"`).
    const raw = part
      .trim()
      // An assignment's `=`, spaced or not (`$x=npm`, `$x = npm`), stands apart.
      .replace(/^(\$[A-Za-z_][A-Za-z0-9_:]*)\s*=\s*/, '$1 = ')
      .split(/\s+/)
      .map((text) => ({ text, word: text.replace(/^['"]+|['"]+$/g, '') }))
      .filter(({ word }) => word !== '')
    const words = raw.map(({ word }) => word)
    let index = 0
    while (index < words.length) {
      const word = (words[index] ?? '').toLowerCase()
      if (POWERSHELL_PREFIXES.has(word) || (dialect === 'cmd' && word === 'call')) {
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
    // cmd's `@` before a program only keeps it from being echoed.
    const program = dialect === 'cmd' ? words[index]?.replace(/^@/, '') : words[index]
    if (program === undefined || program === '') continue
    if (program.includes('`')) into.unresolved = true
    const name = powershellName(program)
    if (name === 'cd' || name === 'set-location' || name === 'sl' || name === 'pushd' || name === 'push-location' || name === 'chdir') continue
    add(program)
    if (POWERSHELL_UNRESOLVED.test(name)) into.unresolved = true
    if (/^python[0-9.]*$|^py$/.test(name) && words[index + 1] === '-m' && words[index + 2] !== undefined) names.push(words[index + 2] ?? '')
    const rest = words.slice(index + 1)
    if (POWERSHELL_SHELLS.test(name) && rest.some((word) => ENCODED.test(word))) into.unresolved = true
    if (dialect === 'cmd' && name === 'start') {
      // cmd's start: its options (`/b`, `/wait`, `/d <folder>`), then a window title if the next word is quoted (or a
      // program whose path has spaces: which of the two cannot be told), then the program and its arguments.
      let at = 0
      while (at < rest.length && /^\//.test(rest[at] ?? '')) at += /^\/(d|node|affinity)$/i.test(rest[at] ?? '') ? 2 : 1
      const first = raw[index + 1 + at]
      if (first === undefined || /^["']/.test(first.text)) into.unresolved = true
      else handOn(rest.slice(at).join(' '), 'cmd')
    } else if (POWERSHELL_START.test(name)) {
      // Start-Process: its -FilePath (or first positional word, past its own options and their values), started with
      // its -ArgumentList (or second positional word), read as a command line of its own: `Start-Process cmd.exe
      // -ArgumentList "/c npm install"` runs npm. The arguments are taken as every other word, quotes and commas
      // dropped (`-ArgumentList '-File','x.ps1'`): Start-Process's own switches among them can only find more.
      const named = rest.findIndex((word) => POWERSHELL_FILEPATH.test(word))
      const splatted = rest.some((word) => /^@[A-Za-z_]/.test(word))
      let startedAt = named !== -1 ? named + 1 : -1
      for (let at = 0; named === -1 && at < rest.length; at += 1) {
        const word = rest[at] ?? ''
        if (isStartProcessValued(word)) at += 1
        else if (!/^-/.test(word)) {
          startedAt = at
          break
        }
      }
      const started = rest[startedAt]
      if (splatted || started === undefined || /^-/.test(started) || isDynamicPowerShellWord(started)) {
        into.unresolved = true
      } else {
        // The -ArgumentList option itself is Start-Process's, not the program's (`saps wsl -Args 'npm install'`).
        const listed = rest.findIndex((word, at) => at !== startedAt && /^-a[a-z]*$/i.test(word) && ['argumentlist', 'args'].some((option) => option.startsWith(word.slice(1).toLowerCase())))
        const others = rest.filter((_, at) => at !== startedAt && at !== named && at !== listed)
        if (others.some(isDynamicPowerShellWord)) into.unresolved = true
        const args = others
          .join(' ')
          .replace(/['",]/g, ' ')
          .trim()
        if (args === '') add(started)
        else handOn(`${started} ${args}`)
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
      // `/c`, `/k` or `/r`, also written against what follows (`/c"npm install"`).
      const flag = rest.findIndex((word) => /^\/[ckr]/i.test(word))
      if (flag !== -1) {
        const glued = (rest[flag] ?? '').slice(2).replace(/^['"]+/, '')
        const inner = [...(glued === '' ? [] : [glued]), ...rest.slice(flag + 1)]
        if (inner.length === 0 || inner.some((word) => isDynamicPowerShellWord(word) || /%[^%\s]+%/.test(word))) into.unresolved = true
        // Handed on as written, quotes kept: cmd's `start "title"` is told by them.
        const gluedText = (raw[index + 1 + flag]?.text ?? '').slice(2)
        const innerText = [gluedText, ...raw.slice(index + 2 + flag).map(({ text }) => text)].join(' ')
        powershellRuns(innerText, depth + 1, into, 'cmd')
      }
    }
    if (name === 'wsl' || POSIX_SHELLS_ON_WINDOWS.test(name)) {
      // What WSL (or a POSIX shell) runs is read as bash reads it: `wsl npm install`, `wsl -e make`, `bash -c "…"`.
      let inner: string[] | undefined
      if (name === 'wsl') {
        for (let at = 0; at < rest.length; at += 1) {
          const word = rest[at] ?? ''
          if (WSL_VALUED.has(word.toLowerCase())) at += 1
          else if (/^(-e|--exec|--)$/i.test(word)) {
            inner = rest.slice(at + 1)
            break
          } else if (/^-/.test(word)) break
          else {
            inner = rest.slice(at)
            break
          }
        }
      } else {
        const flag = rest.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word))
        if (flag !== -1) inner = rest.slice(flag + 1)
      }
      if (inner !== undefined) {
        if (inner.length === 0 || inner.some(isDynamicPowerShellWord)) into.unresolved = true
        for (const found of programsOf(inner.join(' '), depth + 1)) {
          names.push(powershellName(found))
          written.push(powershellWritten(found))
        }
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
